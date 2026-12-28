/**
 * The DSH-base bridge surface: the subagent progress stream and read-only `/btw`
 * side-question runner.
 *
 * `@deepseek-ai/dsh-subagent` provides a `subagents` Cordis service that emits
 * `subagent/start` and `subagent/end` for each child run it launches, and each child
 * session emits the ordinary `session/event`s (`step/start`, `tool/call`, ...) under its
 * own session id. This module folds that into one normalized `dsh-tui/subagent-progress`
 * stream, so the TUI can draw a live lane for a running `subagent` tool call without
 * knowing anything about the service.
 *
 * `dst/btw` and `dst/btw-cancel` run an ephemeral, in-memory, read-only forked agent
 * off the live session's completed turns (without writing to disk or mutating the parent
 * transcript), relaying its tool calls on `dsh-tui/subagent-progress` and returning the
 * assistant's final answer. `dst/skills` and `dst/mcp` expose bounded read-only views of
 * the mounted DSH skill registry and MCP server manager (no file reads, no config secrets).
 * `dst/subagent-cancel` interrupts one live child through `ctx.subagents.interrupt`,
 * `dst/subagents` lists the active session's durable descendants with live status and
 * bounded timing/token stats, while `dst/jobs` and `dst/job-kill` expose bounded, redacted
 * views of `ctx.jobs` and request cancellation of one owned job.
 *
 * Kept apart from `./plugin.ts` (and free of any dsh import) so it can be tested
 * against a fake Cordis context: the plugin hands in its own `ctx` and only wires the
 * subscription when the `subagents` service is actually mounted. A profile that does not
 * mount it (Flare) gets no listener and no advertised channel.
 */
import { randomUUID } from 'node:crypto'
import type { ContextMcpServer, ContextSkill } from '../core/context.js'
import { BRIDGE_METHODS } from '../core/bridge-contract.js'
import { environmentSecretValues, redactSecrets } from '../core/redact.js'
import {
  boundText, hasFunction, MAX_SKILLS, normalizeSkillSummary, readMcpFallbackServers, readMcpServers, serviceOf,
  skillLookupFor,
} from './context.js'

/** One normalized subagent-progress event, as the TUI's DST profile consumes it. */
export interface SubagentProgressEvent {
  /** The active root session of the child's subagent tree. */
  sessionId: string
  /** The durable direct creator session id (`SubagentRunInfo.parentSessionId`). */
  parentSessionId?: string
  /** The child session's id (`SubagentRunInfo.id`). */
  childId: string
  /** Durable child session id accepted by `dst/subagent-cancel` (equal to `childId`). */
  targetSessionId: string
  /** The runner's run id (`SubagentRunInfo.runId`). */
  runId: string
  /** The subagent provider/agent name, when the runner reported one. */
  provider?: string
  /** Depth below the root (direct children are 1), when known. */
  depth?: number
  /** Whether this activation owns a local Agent, when the runner reported it. */
  local?: boolean
  /** Canonical model-facing name/path, once known (catalog event or live names). */
  name?: string
  /** Full slash-separated name path when known. */
  path?: string
  /** Durable creation label (`description`), once known. */
  label?: string
  /** Durable child mode (`continuable`, `one-shot`, `external`, `unknown`). */
  mode?: string
  phase: 'start' | 'step' | 'tool' | 'tool-end' | 'end' | 'catalog' | 'status' | 'message'
  /** `phase: 'tool'` — the tool the child called (`tool-end`: the tool that finished). */
  tool?: string
  /** `phase: 'tool'` — its arguments on one compact line. */
  summary?: string
  /** `phase: 'status'` — the child Agent's live lifecycle state. */
  status?: 'running' | 'idle'
  /** `phase: 'message'` — a bounded excerpt of the latest assistant text. */
  text?: string
  /** `phase: 'tool-end'` — the call reported a failure (relayed so a lane can pin it). */
  failed?: boolean
  /** `phase: 'end'` — why the run stopped. */
  stopReason?: string
  /** `phase: 'end'` — how long the child ran. */
  durationMs?: number
  /** `phase: 'end'` — a bounded excerpt of the closing assistant message. */
  lastAssistantText?: string
}

/** Characters kept of a subagent tool call's argument summary. */
const ARG_SUMMARY_LIMIT = 120
/** Characters kept of a subagent tool-call step summary. */
const SUBAGENT_EVENT_ARG_LIMIT = 120
/** Characters kept of a live assistant-message excerpt. */
const SUBAGENT_MESSAGE_LIMIT = 160
/** Characters kept of a closing assistant message excerpt. */
const SUBAGENT_END_TEXT_LIMIT = 400
/** Bounds for the `dst/subagents` snapshot. */
export const MAX_DST_SUBAGENTS = 100
export const MAX_DST_SUBAGENT_DEPTH = 8
/** Timeout for `ctx.subagents.listDescendants`. */
const SUBAGENT_LIST_TIMEOUT_MS = 15_000
/** Timeout for one cold projection-cache/observation enrichment. */
const SUBAGENT_ENRICH_TIMEOUT_MS = 2_000
/** Cold-child enrichment attempts per snapshot (bounded so a large history stays cheap). */
const MAX_COLD_SUBAGENT_ENRICH = 20
const MAX_SUBAGENT_ID = 160
const MAX_SUBAGENT_NAME = 160
const MAX_SUBAGENT_LABEL = 160
const MAX_SUBAGENT_PATH = 240
const MAX_SUBAGENT_MODE = 32
const MAX_SUBAGENT_PROVIDER = 64

const SUBAGENT_OSC_SEQUENCE = /(?:\u001B\]|\u009D)(?:(?!\u0007|\u001B\\)[\s\S])*(?:\u0007|\u001B\\|$)/gu
const SUBAGENT_CSI_SEQUENCE = /(?:\u001B\[|\u009B)[0-?]*[ -/]*[@-~]/gu
const SUBAGENT_ESC_SEQUENCE = /\u001B[@-_]/gu
const SUBAGENT_UNSAFE_DISPLAY = /[\u0000-\u001F\u007F-\u009F\u200B\u200E\u200F\u202A-\u202E\u2060-\u2064\u2066-\u206F\uFEFF]/gu

/** Strip terminal escape/control/bidi bytes, redact env secrets, and bound for display. */
function sanitizeSubagentText(value: unknown, max: number): string {
  if (typeof value !== 'string' || value.length === 0) return ''
  const stripped = value
    .replace(SUBAGENT_OSC_SEQUENCE, ' ')
    .replace(SUBAGENT_CSI_SEQUENCE, ' ')
    .replace(SUBAGENT_ESC_SEQUENCE, ' ')
    .replace(SUBAGENT_UNSAFE_DISPLAY, ' ')
  if (stripped.trim().length === 0) return ''
  return boundText(redactSecrets(stripped, environmentSecretValues(process.env)), max)
}

/** One compact line from text (escape/control-safe), bounded without splitting surrogates. */
function subagentExcerpt(value: unknown, max: number): string {
  return sanitizeSubagentText(value, max)
}

/** The text blocks of an assistant/message or `lastAssistantMessage` content list. */
function textFromContentBlocks(blocks: unknown): string {
  if (!Array.isArray(blocks)) return ''
  return blocks
    .map((block: any) => block !== null && typeof block === 'object'
      && block.type === 'text' && typeof block.text === 'string' ? block.text : '')
    .join('')
}

/** Bounded latest assistant text from one `assistant/message` event payload. */
function assistantMessageText(event: any): string | undefined {
  const data = event?.data ?? {}
  const blocks = data?.message?.content ?? data?.content
  const raw = Array.isArray(blocks)
    ? textFromContentBlocks(blocks)
    : typeof data?.text === 'string'
      ? data.text
      : typeof data?.message?.text === 'string' ? data.message.text : ''
  const text = subagentExcerpt(raw, SUBAGENT_MESSAGE_LIMIT)
  return text.length > 0 ? text : undefined
}

/** Bounded closing assistant text from `subagent/end.lastAssistantMessage` (or text output). */
function closingMessageText(info: any): string | undefined {
  const blocks = info?.lastAssistantMessage
  const raw = Array.isArray(blocks)
    ? (blocks.some(block => typeof block === 'string')
        ? blocks.filter((block): block is string => typeof block === 'string').join('')
        : textFromContentBlocks(blocks))
    : typeof info?.lastAssistantText === 'string'
      ? info.lastAssistantText
      : typeof info?.output === 'string' ? info.output : ''
  const text = subagentExcerpt(raw, SUBAGENT_END_TEXT_LIMIT)
  return text.length > 0 ? text : undefined
}

/** Lightweight metadata remembered from live lifecycle/catalog events for snapshots. */
interface CachedSubagentMeta {
  provider?: string
  name?: string
  label?: string
  mode?: string
  path?: string
  local?: boolean
  depth?: number
  parentSessionId?: string
}
const SUBAGENT_META_CACHE = new WeakMap<object, Map<string, CachedSubagentMeta>>()

function cacheSubagentMeta(ctx: any, childId: string, patch: CachedSubagentMeta): void {
  if (ctx === null || typeof ctx !== 'object' || childId.length === 0) return
  let map = SUBAGENT_META_CACHE.get(ctx)
  if (map === undefined) {
    map = new Map()
    SUBAGENT_META_CACHE.set(ctx, map)
  }
  const existing = map.get(childId) ?? {}
  const next: CachedSubagentMeta = { ...existing }
  if (patch.provider !== undefined) next.provider = patch.provider
  if (patch.name !== undefined) next.name = patch.name
  if (patch.label !== undefined) next.label = patch.label
  if (patch.mode !== undefined) next.mode = patch.mode
  if (patch.path !== undefined) next.path = patch.path
  if (patch.local !== undefined) next.local = patch.local
  if (patch.depth !== undefined) next.depth = patch.depth
  if (patch.parentSessionId !== undefined) next.parentSessionId = patch.parentSessionId
  map.set(childId, next)
  while (map.size > 500) {
    const oldest = map.keys().next().value
    if (oldest === undefined) break
    map.delete(oldest)
  }
}

function cachedSubagentMeta(ctx: any, childId: string): CachedSubagentMeta | undefined {
  if (ctx === null || typeof ctx !== 'object') return undefined
  return SUBAGENT_META_CACHE.get(ctx)?.get(childId)
}

function safeAgentGet(agents: any, id: string): any {
  if (!hasFunction(agents, 'get')) return undefined
  try { return agents.get(id) } catch { return undefined }
}

function headerOfSession(ctx: any, agents: any, sessionId: string): any {
  const agent = safeAgentGet(agents, sessionId)
  const header = agent?.session?.header ?? agent?.header
  if (header !== undefined && header !== null) return header
  const sessions = serviceOf(ctx, 'sessions')
  if (!hasFunction(sessions, 'get')) return undefined
  try {
    const session = sessions.get(sessionId)
    return session?.header
  } catch {
    return undefined
  }
}

/**
 * Resolve a child's active tree root and (when derivable) its depth below it.
 * Local children use the runner's authoritative `rootOf`; otherwise walk live
 * `origin: 'subagent'` headers, treating an ordinary/forked root as the tree root.
 */
function resolveTreeRoot(
  ctx: any,
  subagents: any,
  agents: any,
  childId: string,
  parentSessionId: string | undefined,
): { rootSessionId: string; depth?: number } {
  if (parentSessionId === undefined || parentSessionId.length === 0) return { rootSessionId: childId }
  const childAgent = safeAgentGet(agents, childId)
  let stopAt: string | undefined
  if (childAgent !== undefined && hasFunction(subagents, 'rootOf')) {
    try {
      const root = subagents.rootOf(childAgent)
      const rootId = typeof root?.id === 'string'
        ? root.id
        : typeof root?.session?.id === 'string' ? root.session.id : ''
      if (rootId.length > 0) stopAt = rootId
    } catch { /* fall back to header ancestry */ }
  }
  if (parentSessionId === stopAt) return { rootSessionId: parentSessionId, depth: 1 }
  let cursor: string | undefined = parentSessionId
  let depth = 1
  const seen = new Set<string>()
  while (cursor !== undefined && cursor.length > 0 && !seen.has(cursor) && depth <= 64) {
    seen.add(cursor)
    if (stopAt !== undefined && cursor === stopAt) return { rootSessionId: cursor, depth }
    const header = headerOfSession(ctx, agents, cursor)
    const next = typeof header?.parentSession === 'string' && header.parentSession.length > 0
      ? header.parentSession
      : undefined
    if (next === undefined || header?.origin !== 'subagent') {
      return { rootSessionId: stopAt ?? cursor, depth: stopAt === undefined ? depth : undefined }
    }
    cursor = next
    depth += 1
  }
  return { rootSessionId: stopAt ?? parentSessionId, ...(stopAt === undefined ? { depth: 1 } : {}) }
}

/** A child run this column is following: everything the end event needs to report. */
interface ChildRun {
  childId: string
  parentSessionId: string
  rootSessionId: string
  runId: string
  provider?: string
  startedAt: number
  depth?: number
  local?: boolean
  name?: string
  path?: string
  label?: string
  mode?: string
}

/** Whether this profile mounts the `subagents` service the stream relays. */
export function hasSubagentsService(ctx: any): boolean {
  return serviceOf(ctx, 'subagents') !== undefined
}

/**
 * Register one listener and answer a disposer, whichever way this Cordis build reports
 * cleanup: most return a disposer from `ctx.on`, older ones expect `ctx.off`.
 */
function listen(
  ctx: any,
  event: string,
  handler: (...args: any[]) => void,
  options?: { prepend?: boolean },
): () => void {
  const dispose = options === undefined ? ctx.on(event, handler) : ctx.on(event, handler, options)
  if (typeof dispose === 'function') return () => { try { dispose() } catch { /* already detached */ } }
  return () => { try { ctx.off?.(event, handler) } catch { /* already detached */ } }
}

/** One compact line from a tool call's raw arguments (a JSON string, or an object). */
export function compactOneLineArgs(raw: unknown): string {
  let text = ''
  if (typeof raw === 'string') {
    const trimmed = raw.trim()
    if (trimmed.length === 0) return ''
    try {
      const parsed: unknown = JSON.parse(trimmed)
      text = flattenArgs(parsed)
    } catch {
      text = trimmed
    }
  } else if (raw !== null && typeof raw === 'object') {
    text = flattenArgs(raw)
  }
  const one = text.replace(/\s+/g, ' ').trim()
  return one.length > ARG_SUMMARY_LIMIT ? `${one.slice(0, ARG_SUMMARY_LIMIT - 1)}…` : one
}

/** The readable values of a parsed argument object, in declaration order. */
function flattenArgs(value: unknown): string {
  if (value === null || value === undefined) return ''
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') return String(value)
  if (Array.isArray(value)) return value.map(flattenArgs).filter(part => part.length > 0).join(' ')
  const record = value as Record<string, unknown>
  return Object.keys(record)
    .map(key => {
      const entry = record[key]
      if (typeof entry === 'string' || typeof entry === 'number' || typeof entry === 'boolean') return String(entry)
      return ''
    })
    .filter(part => part.length > 0)
    .join(' ')
}

/**
 * Subscribe to subagent lifecycle and child-session activity, normalized into
 * `SubagentProgressEvent`s.
 *
 * A child's own `session/event`s arrive on the same context; only the ones addressed to a
 * child this subscription saw start are relayed, and only `tool/call` and `step/start`
 * become events (a child's stream deltas and receipts belong to the child's transcript,
 * not to the parent's lane). Returns a disposer that detaches every listener and forgets
 * every tracked child.
 *
 * A profile without the `subagents` service gets a no-op disposer: nothing is subscribed,
 * so a context that lacks the service is never touched.
 */
export function subscribeSubagentProgress(
  ctx: any,
  listener: (event: SubagentProgressEvent) => void,
): () => void {
  if (ctx === undefined || ctx === null || typeof ctx.on !== 'function') return () => {}
  if (!hasSubagentsService(ctx)) return () => {}
  const children = new Map<string, ChildRun>()
  const agents = serviceOf(ctx, 'agents')
  const subagents = serviceOf(ctx, 'subagents')
  const emit = (event: SubagentProgressEvent): void => {
    try { listener(event) } catch { /* a listener failure never breaks the run */ }
  }
  const baseOf = (run: ChildRun): Omit<SubagentProgressEvent, 'phase'> => ({
    sessionId: run.rootSessionId,
    parentSessionId: run.parentSessionId,
    childId: run.childId,
    targetSessionId: run.childId,
    runId: run.runId,
    ...(run.provider === undefined ? {} : { provider: run.provider }),
    ...(run.depth === undefined ? {} : { depth: run.depth }),
    ...(run.local === undefined ? {} : { local: run.local }),
    ...(run.name === undefined ? {} : { name: run.name }),
    ...(run.path === undefined ? {} : { path: run.path }),
    ...(run.label === undefined ? {} : { label: run.label }),
    ...(run.mode === undefined ? {} : { mode: run.mode }),
  })
  const readIdentity = (childId: string): { name?: string; path?: string; label?: string; mode?: string } => {
    const out: { name?: string; path?: string; label?: string; mode?: string } = {}
    const childAgent = safeAgentGet(agents, childId)
    if (childAgent !== undefined && hasFunction(subagents, 'namesOf')) {
      try {
        const names = subagents.namesOf(childAgent)
        if (typeof names?.self === 'string' && names.self.length > 0 && names.self !== childId) {
          const name = sanitizeSubagentText(names.self, MAX_SUBAGENT_NAME)
          if (name.length > 0) {
            out.name = name
            out.path = sanitizeSubagentText(names.self, MAX_SUBAGENT_PATH)
          }
        }
      } catch { /* names are best effort */ }
    }
    try {
      const sessions = serviceOf(ctx, 'sessions')
      const session = hasFunction(sessions, 'get') ? sessions.get(childId) : undefined
      const projections = serviceOf(ctx, 'sessionProjections')
      if (session !== undefined && session !== null && hasFunction(projections, 'getProjections')) {
        const snapshot = projections.getProjections(session, ['subagent'])
        const identity = snapshot?.values?.subagent
        if (identity !== null && typeof identity === 'object') {
          if (typeof identity.label === 'string') {
            const label = sanitizeSubagentText(identity.label, MAX_SUBAGENT_LABEL)
            if (label.length > 0) out.label = label
          }
          if (typeof identity.mode === 'string') {
            const mode = sanitizeSubagentText(identity.mode, MAX_SUBAGENT_MODE)
            if (mode.length > 0) out.mode = mode
          }
        }
      }
    } catch { /* descriptor projections are best effort */ }
    return out
  }
  const startOf = (info: any): {
    childId: string
    parentSessionId: string
    runId?: string
    provider?: string
    name?: string
    path?: string
    label?: string
    mode?: string
    depth?: number
  } | undefined => {
    if (info === null || typeof info !== 'object') return undefined
    const childId = typeof info.id === 'string' ? info.id : ''
    const parentSessionId = typeof info.parentSessionId === 'string' ? info.parentSessionId : ''
    if (childId.length === 0 || parentSessionId.length === 0) return undefined
    const runId = typeof info.runId === 'string' && info.runId.length > 0 ? info.runId : undefined
    const provider = typeof info.provider === 'string' && info.provider.length > 0
      ? (sanitizeSubagentText(info.provider, MAX_SUBAGENT_PROVIDER) || info.provider)
      : undefined
    const name = sanitizeSubagentText(info.name, MAX_SUBAGENT_NAME)
    const path = sanitizeSubagentText(info.path, MAX_SUBAGENT_PATH)
    const label = sanitizeSubagentText(info.label, MAX_SUBAGENT_LABEL)
    const mode = sanitizeSubagentText(info.mode, MAX_SUBAGENT_MODE)
    const depth = finiteNonNegativeInt(info.depth)
    return {
      childId,
      parentSessionId,
      ...(runId === undefined ? {} : { runId }),
      ...(provider === undefined ? {} : { provider }),
      ...(name.length === 0 ? {} : { name }),
      ...(path.length === 0 ? {} : { path }),
      ...(label.length === 0 ? {} : { label }),
      ...(mode.length === 0 ? {} : { mode }),
      ...(depth === undefined ? {} : { depth }),
    }
  }
  const offStart = listen(ctx, 'subagent/start', (info: any) => {
    const started = startOf(info)
    if (started === undefined) return
    const runId = started.runId ?? started.childId
    const parentRun = children.get(started.parentSessionId)
    const tree = parentRun !== undefined
      ? { rootSessionId: parentRun.rootSessionId, depth: parentRun.depth !== undefined ? parentRun.depth + 1 : 2 }
      : resolveTreeRoot(ctx, subagents, agents, started.childId, started.parentSessionId)
    const identity = readIdentity(started.childId)
    const name = started.name ?? identity.name
    const path = started.path ?? identity.path
    const label = started.label ?? identity.label
    const mode = started.mode ?? identity.mode
    const run: ChildRun = {
      childId: started.childId,
      parentSessionId: started.parentSessionId,
      rootSessionId: tree.rootSessionId,
      runId,
      ...(started.provider === undefined ? {} : { provider: started.provider }),
      startedAt: Date.now(),
      ...((started.depth ?? tree.depth) === undefined ? {} : { depth: started.depth ?? tree.depth }),
      ...(typeof info.local === 'boolean' ? { local: info.local } : {}),
      ...(name === undefined ? {} : { name }),
      ...(path === undefined ? {} : { path }),
      ...(label === undefined ? {} : { label }),
      ...(mode === undefined ? {} : { mode }),
    }
    children.set(started.childId, run)
    cacheSubagentMeta(ctx, run.childId, {
      ...(run.provider === undefined ? {} : { provider: run.provider }),
      ...(run.name === undefined ? {} : { name: run.name }),
      ...(run.path === undefined ? {} : { path: run.path }),
      ...(run.label === undefined ? {} : { label: run.label }),
      ...(run.mode === undefined ? {} : { mode: run.mode }),
      ...(run.local === undefined ? {} : { local: run.local }),
      ...(run.depth === undefined ? {} : { depth: run.depth }),
      parentSessionId: run.parentSessionId,
    })
    emit({ ...baseOf(run), phase: 'start' })
  })
  const offEnd = listen(ctx, 'subagent/end', (info: any) => {
    if (info === null || typeof info !== 'object') return
    const childId = typeof info.id === 'string' ? info.id : ''
    if (childId.length === 0) return
    const run = children.get(childId)
    children.delete(childId)
    // A run this column saw start already knows its parent: an end payload that omits
    // it still closes the lane instead of leaving it running forever.
    const parentSessionId = typeof info.parentSessionId === 'string' && info.parentSessionId.length > 0
      ? info.parentSessionId
      : run?.parentSessionId
    if (parentSessionId === undefined || parentSessionId.length === 0) return
    const runId = typeof info.runId === 'string' && info.runId.length > 0 ? info.runId : (run?.runId ?? childId)
    const provider = typeof info.provider === 'string' && info.provider.length > 0
      ? (sanitizeSubagentText(info.provider, MAX_SUBAGENT_PROVIDER) || info.provider)
      : run?.provider
    const tree = run !== undefined
      ? { rootSessionId: run.rootSessionId, ...(run.depth === undefined ? {} : { depth: run.depth }) }
      : resolveTreeRoot(ctx, subagents, agents, childId, parentSessionId)
    const cached = cachedSubagentMeta(ctx, childId)
    const base: Omit<SubagentProgressEvent, 'phase'> = {
      sessionId: tree.rootSessionId,
      parentSessionId,
      childId,
      targetSessionId: childId,
      runId,
      ...(provider === undefined ? {} : { provider }),
      ...(tree.depth === undefined ? {} : { depth: tree.depth }),
      ...(run?.local !== undefined ? { local: run.local } : typeof info.local === 'boolean' ? { local: info.local } : {}),
      ...((run?.name ?? cached?.name) === undefined ? {} : { name: run?.name ?? cached?.name }),
      ...((run?.path ?? cached?.path) === undefined ? {} : { path: run?.path ?? cached?.path }),
      ...((run?.label ?? cached?.label) === undefined ? {} : { label: run?.label ?? cached?.label }),
      ...((run?.mode ?? cached?.mode) === undefined ? {} : { mode: run?.mode ?? cached?.mode }),
    }
    const stopReason = typeof info.stopReason === 'string' && info.stopReason.length > 0 ? info.stopReason : undefined
    const lastAssistantText = closingMessageText(info)
    emit({
      ...base,
      phase: 'end',
      ...(stopReason === undefined ? {} : { stopReason }),
      ...(lastAssistantText === undefined ? {} : { lastAssistantText }),
      durationMs: run === undefined ? 0 : Math.max(0, Date.now() - run.startedAt),
    })
  })
  const offEvent = listen(ctx, 'session/event', (session: any, event: any) => {
    const type = typeof event?.type === 'string' ? event.type : ''
    if (type === 'subagent/catalog') {
      const data = event?.data ?? {}
      const catalogChildId = typeof data.childId === 'string' ? data.childId : ''
      if (catalogChildId.length === 0) return
      const run = children.get(catalogChildId)
      if (run === undefined) return
      const segment = sanitizeSubagentText(data.name, MAX_SUBAGENT_NAME)
      const label = sanitizeSubagentText(data.label, MAX_SUBAGENT_LABEL)
      const mode = sanitizeSubagentText(data.mode, MAX_SUBAGENT_MODE)
      let name = segment
      let path: string | undefined
      if (segment.length > 0) {
        const parentRun = children.get(run.parentSessionId)
        const parentMeta = parentRun ?? cachedSubagentMeta(ctx, run.parentSessionId)
        const parentHeader = headerOfSession(ctx, agents, run.parentSessionId)
        const parentIsSubagent = parentRun !== undefined
          || (parentMeta !== undefined && (parentMeta.path !== undefined || parentMeta.name !== undefined))
          || parentHeader?.origin === 'subagent'
        if (parentIsSubagent) {
          const parentPath = parentRun !== undefined
            ? (parentRun.path ?? parentRun.name)
            : (parentMeta?.path ?? parentMeta?.name)
          if (parentPath !== undefined && parentPath.length > 0) {
            path = sanitizeSubagentText(`${parentPath}/${segment}`, MAX_SUBAGENT_PATH)
          } else if (run.path !== undefined && run.path.includes('/')) {
            path = sanitizeSubagentText(
              `${run.path.slice(0, run.path.lastIndexOf('/'))}/${segment}`,
              MAX_SUBAGENT_PATH,
            )
          }
        } else {
          path = sanitizeSubagentText(segment, MAX_SUBAGENT_PATH)
        }
        name = path ?? segment
        run.name = name
        if (path !== undefined && path.length > 0) run.path = path
      }
      if (label.length > 0) run.label = label
      if (mode.length > 0) run.mode = mode
      cacheSubagentMeta(ctx, run.childId, {
        ...(name.length > 0 ? { name } : {}),
        ...(path !== undefined && path.length > 0 ? { path } : {}),
        ...(label.length > 0 ? { label } : {}),
        ...(mode.length > 0 ? { mode } : {}),
      })
      emit({
        ...baseOf(run),
        phase: 'catalog',
        parentSessionId: run.parentSessionId,
        ...(name.length > 0 ? { name } : {}),
        ...(path !== undefined && path.length > 0 ? { path } : {}),
        ...(label.length > 0 ? { label } : {}),
        ...(mode.length > 0 ? { mode } : {}),
      })
      return
    }
    const childId = typeof session?.id === 'string' ? session.id : ''
    const run = children.get(childId)
    if (run === undefined) return
    if (type === 'tool/call') {
      const data = event?.data ?? {}
      const tool = (typeof data.name === 'string' && data.name.length > 0
        ? sanitizeSubagentText(data.name, MAX_SUBAGENT_LABEL)
        : '') || 'tool'
      const summary = sanitizeSubagentText(compactOneLineArgs(data.arguments), SUBAGENT_EVENT_ARG_LIMIT)
      emit({
        ...baseOf(run),
        phase: 'tool',
        tool,
        summary,
      })
    } else if (type === 'tool/result') {
      // A child's failed tool call: relayed as `tool-end` so the lane draws its red cross
      // and pins it in the compact tail. A successful result says nothing new.
      const data = event?.data ?? {}
      const message = (data.message ?? {}) as Record<string, any>
      const failed = data.error !== undefined || message.isError === true
      if (failed) {
        const tool = typeof data.name === 'string' && data.name.length > 0
          ? sanitizeSubagentText(data.name, MAX_SUBAGENT_LABEL)
          : ''
        emit({
          ...baseOf(run),
          phase: 'tool-end',
          ...(tool.length > 0 ? { tool } : {}),
          failed: true,
        })
      }
    } else if (type === 'step/start') {
      emit({
        ...baseOf(run),
        phase: 'step',
      })
    } else if (type === 'assistant/message') {
      const text = assistantMessageText(event)
      if (text !== undefined) {
        emit({
          ...baseOf(run),
          phase: 'message',
          text,
        })
      }
    }
  })
  const offStatus = listen(ctx, 'agent/status', (payload: any) => {
    const agent = payload?.agent
    const childId = typeof agent?.session?.id === 'string'
      ? agent.session.id
      : typeof agent?.id === 'string' ? agent.id : ''
    if (childId.length === 0) return
    const run = children.get(childId)
    if (run === undefined) return
    const status = payload?.status === 'running' || payload?.status === 'idle' ? payload.status : undefined
    if (status === undefined) return
    emit({ ...baseOf(run), phase: 'status', status })
  })
  return () => {
    offStart()
    offEnd()
    offEvent()
    offStatus()
    children.clear()
  }
}

// ---- DSH-base `/btw` read-only side questions -------------------------------------------------------------------- //

/** The DST bridge verbs this module serves, in advertisement order. */
export const DST_METHODS = [
  'dst/btw',
  'dst/btw-cancel',
  'dst/skills',
  'dst/mcp',
  BRIDGE_METHODS.dstSubagentCancel,
  BRIDGE_METHODS.dstSubagents,
  BRIDGE_METHODS.dstSubagentTranscript,
  BRIDGE_METHODS.dstSubagentSteer,
  BRIDGE_METHODS.dstJobs,
  BRIDGE_METHODS.dstJobKill,
] as const

/** Whether a method name belongs to the DST bridge surface. */
export function isDstMethod(method: string): boolean {
  return (DST_METHODS as readonly string[]).includes(method)
}

/** Host subset the read-only ecosystem listing verbs need. */
export interface DstEcosystemHost {
  ctx: any
  /** Resolve the active session's live agent (for agent-scoped skills and MCP tools). */
  agentFor?: (sessionId: unknown) => Promise<any> | any
}

/**
 * `dst/skills`: bounded, read-only summaries from the mounted DSH skill registry
 * (`ctx.skills.list`/`snapshot` in 0.3.x and 0.4.0-rc.1). The registry does the discovery;
 * only sanitized name/description/source strings leave the bridge.
 */
export async function listDstSkills(host: DstEcosystemHost, params: any): Promise<{ skills: ContextSkill[] }> {
  const skills = serviceOf(host.ctx, 'skills')
  if (!hasFunction(skills, 'list') && !hasFunction(skills, 'snapshot')) {
    throw new Error('dst/skills needs the skills service in this profile')
  }
  let agent: any
  const sessionId = params?.sessionId
  if (typeof sessionId === 'string' && sessionId.length > 0 && typeof host.agentFor === 'function') {
    try {
      agent = await Promise.resolve(host.agentFor(sessionId))
    } catch {
      agent = undefined
    }
  }
  const lookup = skillLookupFor(host.ctx, agent, agent?.session)
  let listed: any
  try {
    listed = hasFunction(skills, 'list')
      ? await Promise.resolve(skills.list(lookup))
      : await Promise.resolve(skills.snapshot(lookup))
  } catch {
    return { skills: [] }
  }
  const entries = Array.isArray(listed) ? listed : Array.isArray(listed?.skills) ? listed.skills : []
  const result: ContextSkill[] = []
  for (const entry of entries) {
    if (result.length >= MAX_SKILLS) break
    const summary = normalizeSkillSummary(entry)
    if (summary !== undefined) result.push(summary)
  }
  return { skills: result }
}

/**
 * `dst/mcp`: bounded, read-only server rows.
 *
 * Primary path: the mounted DSH MCP manager (`ctx.mcpManager.list()` in 0.3.x and
 * 0.4.0-rc.1) supplies live statuses, transports and tool counts, with tool names read
 * from `ctx.tools`. Fallback path for `dsh-base` profiles without the optional manager:
 * the base bundle mounts `ctx.mcpResources` and direct `dsh-mcp-client` rows register
 * `mcp__<server>__<raw>` tools on `ctx.tools`, so those discovered servers are reported
 * (or `[]` when none are configured). Environment, headers, auth, args and URLs never
 * leave the bridge.
 */
export async function listDstMcp(host: DstEcosystemHost, params: any): Promise<{ servers: ContextMcpServer[] }> {
  const manager = serviceOf(host.ctx, 'mcpManager')
  const resources = serviceOf(host.ctx, 'mcpResources')
  const hasManager = hasFunction(manager, 'list')
  const hasResources = resources !== undefined && resources !== null && resources !== false
  if (!hasManager && !hasResources) {
    throw new Error('dst/mcp needs the mcpManager or mcpResources service in this profile')
  }
  let agent: any
  const sessionId = params?.sessionId
  if (typeof sessionId === 'string' && sessionId.length > 0 && typeof host.agentFor === 'function') {
    try {
      agent = await Promise.resolve(host.agentFor(sessionId))
    } catch {
      agent = undefined
    }
  }
  return { servers: hasManager ? await readMcpServers(host.ctx, agent) : await readMcpFallbackServers(host.ctx, agent) }
}

/** Maximum background-job rows one `dst/jobs` reply carries. */
export const MAX_DST_JOBS = 50

const MAX_JOB_ID = 120
const MAX_JOB_DESCRIPTION = 160
const MAX_JOB_COMMAND = 240

/** Terminal escape sequences and control/bidi bytes stripped from job display text. */
const JOB_OSC_SEQUENCE = /(?:\u001B\]|\u009D)(?:(?!\u0007|\u001B\\)[\s\S])*(?:\u0007|\u001B\\|$)/gu
const JOB_CSI_SEQUENCE = /(?:\u001B\[|\u009B)[0-?]*[ -/]*[@-~]/gu
const JOB_ESC_SEQUENCE = /\u001B[@-_]/gu
const JOB_UNSAFE_DISPLAY = /[\u0000-\u001F\u007F-\u009F\u200B\u200E\u200F\u202A-\u202E\u2060-\u2064\u2066-\u206F\uFEFF]/gu

/** Background-job lifecycle values DSH exposes (`@deepseek-ai/dsh-jobs` `JobStatus`). */
export type DstJobStatus = 'running' | 'stopping' | 'completed' | 'killed' | 'failed'

/** One bounded, credential-free background job row, as the DST `/jobs` card consumes it. */
export interface DstJobSummary {
  id: string
  status: DstJobStatus
  description?: string
  command?: string
  attached?: true
  startedAt?: number
  exitCode?: number
}

const DST_JOB_STATUSES: ReadonlySet<string> = new Set<DstJobStatus>([
  'running', 'stopping', 'completed', 'killed', 'failed',
])

function sanitizeJobText(value: unknown, max: number): string {
  if (typeof value !== 'string' || value.length === 0) return ''
  const stripped = value
    .replace(JOB_OSC_SEQUENCE, ' ')
    .replace(JOB_CSI_SEQUENCE, ' ')
    .replace(JOB_ESC_SEQUENCE, ' ')
    .replace(JOB_UNSAFE_DISPLAY, ' ')
  if (stripped.trim().length === 0) return ''
  return boundText(redactSecrets(stripped, environmentSecretValues(process.env)), max)
}

function jobIsActive(status: DstJobStatus): boolean {
  return status === 'running' || status === 'stopping'
}

function normalizeDstJob(raw: any): DstJobSummary | undefined {
  if (raw === null || typeof raw !== 'object') return undefined
  const id = sanitizeJobText(raw.id, MAX_JOB_ID)
  if (id.length === 0) return undefined
  const rawStatus = typeof raw.status === 'string' ? raw.status : ''
  const status: DstJobStatus = DST_JOB_STATUSES.has(rawStatus) ? rawStatus as DstJobStatus : 'failed'
  const description = sanitizeJobText(raw.description, MAX_JOB_DESCRIPTION)
  // The real DSH bash producer sets `label` to the command; accept an explicit `command`
  // or a bare `label` so both projections map to one `command` field.
  const commandSource = typeof raw.command === 'string'
    ? raw.command
    : typeof raw.label === 'string' ? raw.label : undefined
  const command = sanitizeJobText(commandSource, MAX_JOB_COMMAND)
  const startedAt = typeof raw.startedAt === 'number' && Number.isFinite(raw.startedAt) && raw.startedAt >= 0
    ? Math.trunc(raw.startedAt)
    : undefined
  const exitCode = typeof raw.exitCode === 'number' && Number.isFinite(raw.exitCode)
    ? Math.trunc(raw.exitCode)
    : undefined
  return {
    id,
    status,
    ...(description.length === 0 ? {} : { description }),
    ...(command.length === 0 ? {} : { command }),
    ...(raw.attached === true ? { attached: true as const } : {}),
    ...(startedAt === undefined ? {} : { startedAt }),
    ...(exitCode === undefined ? {} : { exitCode }),
  }
}

function compareDstJobs(left: DstJobSummary, right: DstJobSummary): number {
  const leftActive = jobIsActive(left.status)
  const rightActive = jobIsActive(right.status)
  if (leftActive !== rightActive) return leftActive ? -1 : 1
  const leftStarted = left.startedAt ?? 0
  const rightStarted = right.startedAt ?? 0
  if (leftStarted !== rightStarted) return leftActive ? leftStarted - rightStarted : rightStarted - leftStarted
  return left.id.localeCompare(right.id)
}

/**
 * `dst/jobs`: bounded, read-only background-job rows from the mounted job registry
 * (`ctx.jobs.list(caller?)` in 0.3.x and 0.4.0-rc.1). A caller session scopes the
 * registry to its owned jobs plus unowned ones; the reply carries only sanitized
 * metadata (never output rings, spill paths, owners, or environment secrets).
 */
export async function listDstJobs(host: DstEcosystemHost, params: any): Promise<{ jobs: DstJobSummary[] }> {
  const jobs = serviceOf(host.ctx, 'jobs')
  if (!hasFunction(jobs, 'list')) throw new Error('dst/jobs needs the jobs service in this profile')
  const sessionId = typeof params?.sessionId === 'string' ? params.sessionId.trim() : ''
  const listed = await Promise.resolve(sessionId.length > 0 ? jobs.list(sessionId) : jobs.list())
  const rawRows = Array.isArray(listed) ? listed : []
  const summaries: DstJobSummary[] = []
  for (const raw of rawRows) {
    const summary = normalizeDstJob(raw)
    if (summary !== undefined) summaries.push(summary)
  }
  summaries.sort(compareDstJobs)
  return { jobs: summaries.slice(0, MAX_DST_JOBS) }
}

/** `dst/job-kill`: request cancellation of one job through `ctx.jobs.kill`. */
export async function killDstJob(
  host: DstEcosystemHost,
  params: any,
): Promise<{ killed: boolean; jobId: string }> {
  const jobs = serviceOf(host.ctx, 'jobs')
  if (!hasFunction(jobs, 'kill')) throw new Error('dst/job-kill needs the jobs service with kill in this profile')
  const rawJobId = params?.jobId
  const jobId = typeof rawJobId === 'string' ? rawJobId.trim() : ''
  if (jobId.length === 0) throw new TypeError('dst/job-kill requires a non-empty jobId')
  const sessionId = typeof params?.sessionId === 'string' && params.sessionId.trim().length > 0
    ? params.sessionId.trim()
    : undefined
  const outcome: unknown = await Promise.resolve(
    sessionId === undefined ? jobs.kill(jobId) : jobs.kill(jobId, sessionId),
  )
  return { killed: outcome === 'requested', jobId }
}

function liveAncestorMatches(ctx: any, parentSessionId: string, targetSessionId: string): boolean {
  const agents = serviceOf(ctx, 'agents')
  if (!hasFunction(agents, 'get')) return false
  const seen = new Set<string>()
  let current = targetSessionId
  for (let depth = 0; depth < 64; depth += 1) {
    if (seen.has(current)) return false
    seen.add(current)
    let agent: any
    try {
      agent = agents.get(current)
    } catch {
      return false
    }
    if (agent === undefined || agent === null) return false
    const parent = agent?.session?.header?.parentSession ?? agent?.header?.parentSession
    if (typeof parent !== 'string' || parent.length === 0) return false
    if (parent === parentSessionId) return true
    current = parent
  }
  return false
}

/**
 * Whether a child target belongs to the optional parent session. The mounted subagent
 * runner's durable catalogs are authoritative (`ctx.subagents.listDescendants`), with a
 * live-agent header parent-chain fallback when catalogs cannot be read. Both checks are
 * positive proofs; a target that cannot be tied back to the parent fails closed.
 */
async function targetBelongsToSession(
  ctx: any,
  subagents: any,
  parentSessionId: string,
  targetSessionId: string,
): Promise<boolean> {
  if (hasFunction(subagents, 'listDescendants')) {
    try {
      const entries: unknown = await Promise.resolve(subagents.listDescendants(parentSessionId))
      if (Array.isArray(entries)
        && entries.some(entry => entry !== null && typeof entry === 'object'
          && (entry as { id?: unknown }).id === targetSessionId)) return true
    } catch { /* fall back to the live-agent ancestry check below */ }
  }
  return liveAncestorMatches(ctx, parentSessionId, targetSessionId)
}

/**
 * `dst/subagent-cancel`: interrupt one live subagent child through the mounted subagent
 * runner's `interrupt(targetSessionId, { kind: 'user' })`. DSH's `kind: 'user'`
 * authority is fire-and-return and accepts an absent/idle target as a no-op; when the
 * caller passes its parent `sessionId`, this bridge first proves the target is a
 * descendant of that session so a session cannot interrupt an unrelated session's child.
 */
export async function cancelDstSubagent(
  host: DstEcosystemHost,
  params: any,
): Promise<{ cancelled: boolean; targetSessionId: string }> {
  const subagents = serviceOf(host.ctx, 'subagents')
  if (!hasFunction(subagents, 'interrupt')) {
    throw new Error('dst/subagent-cancel needs the subagents service with interrupt in this profile')
  }
  const rawTarget = params?.targetSessionId
  const targetSessionId = typeof rawTarget === 'string' ? rawTarget.trim() : ''
  if (targetSessionId.length === 0) throw new TypeError('targetSessionId must be a non-empty string')
  let parentSessionId: string | undefined
  if (params?.sessionId !== undefined) {
    const rawParent = params.sessionId
    parentSessionId = typeof rawParent === 'string' ? rawParent.trim() : ''
    if (parentSessionId.length === 0) throw new TypeError('sessionId must be a non-empty string when provided')
    if (!await targetBelongsToSession(host.ctx, subagents, parentSessionId, targetSessionId)) {
      throw new Error(`subagent ${targetSessionId} does not belong to session ${parentSessionId}`)
    }
  }
  await Promise.resolve(subagents.interrupt(targetSessionId, { kind: 'user' }))
  return { cancelled: true, targetSessionId }
}

/** True live status for one `dst/subagents` row. */
export type DstSubagentSnapshotStatus = 'running' | 'idle' | 'external' | 'inactive'

/** Durable active-turn timing for one child (mirrors the `subagentTiming` projection). */
export interface DstSubagentTimingSnapshot {
  settledMs: number
  activeSince?: number
  elapsedMs: number
  lastTurnCompleted?: boolean
}

/** Durable provider token totals for one child (mirrors the `tokenUsage` projection). */
export interface DstSubagentTokensSnapshot {
  uncachedInputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  total: number
}

export interface DstSubagentCapacity {
  running: number
  limit: number
}

/** One bounded `dst/subagents` descendant row (child or catalog diagnostic). */
export interface DstSubagentSnapshotRow {
  kind: 'child' | 'diagnostic'
  id: string
  parentId: string
  depth: number
  path?: string
  name: string
  label?: string
  mode?: string
  provider?: string
  status?: DstSubagentSnapshotStatus
  reason?: 'corrupt' | 'unsupported' | 'unavailable'
  activity?: 'running' | 'inactive'
  hasChildren?: boolean
  local?: boolean
  timing?: DstSubagentTimingSnapshot
  tokens?: DstSubagentTokensSnapshot
}

export interface DstSubagentsReply {
  sessionId: string
  descendants: DstSubagentSnapshotRow[]
  capacity?: DstSubagentCapacity
  truncated?: number
}

/** Row kinds emitted by the bounded subagent transcript viewer. */
export type DstSubagentTranscriptRowKind =
  | 'user' | 'assistant' | 'tool-call' | 'tool-result' | 'notice' | 'error'

/** One bounded, sanitized transcript row. */
export interface DstSubagentTranscriptRow {
  kind: DstSubagentTranscriptRowKind
  turn?: number
  step?: number
  time?: number
  text?: string
  tool?: string
  callId?: string
  argsSummary?: string
  ok?: boolean
  inherited?: true
}

/** Bounded transcript + identity/stats reply for one owned descendant child. */
export interface DstSubagentTranscriptReply {
  sessionId: string
  childSessionId: string
  name: string
  path?: string
  label?: string
  mode?: string
  provider?: string
  parentId?: string
  depth?: number
  status: DstSubagentSnapshotStatus
  timing?: DstSubagentTimingSnapshot
  tokens?: DstSubagentTokensSnapshot
  lastTurnCompleted: boolean
  continuable: boolean
  canSteer: boolean
  inheritedEventCount: number
  eventCount: number
  truncated: boolean
  rows: DstSubagentTranscriptRow[]
}

/** One user-authored steer/queue message receipt for an owned continuable child. */
export interface DstSubagentSteerReply {
  sessionId: string
  childSessionId: string
  delivery: 'steer' | 'queue'
  messageId: string
}

/** Maximum UTF-8 bytes accepted for one steer/queue message. */
export const MAX_SUBAGENT_STEER_BYTES = 16 * 1024
const SUBAGENT_STEER_TIMEOUT_MS = 30_000

const MAX_TRANSCRIPT_ROWS = 250
const MAX_TRANSCRIPT_ROW_BYTES = 2048
const MAX_TRANSCRIPT_TOTAL_TEXT_BYTES = 64 * 1024
const MAX_TRANSCRIPT_ARGS_BYTES = 512
const MAX_TRANSCRIPT_TOOL_BYTES = 64
const MAX_TRANSCRIPT_CALL_ID_BYTES = 160
const TRANSCRIPT_READ_TIMEOUT_MS = 15_000

const TRANSCRIPT_OSC_SEQUENCE = SUBAGENT_OSC_SEQUENCE
const TRANSCRIPT_CSI_SEQUENCE = SUBAGENT_CSI_SEQUENCE
const TRANSCRIPT_ESC_SEQUENCE = SUBAGENT_ESC_SEQUENCE
const TRANSCRIPT_CONTROL = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/gu
const TRANSCRIPT_BIDI = /[\u200B\u200E\u200F\u202A-\u202E\u2060-\u2064\u2066-\u206F\uFEFF]/gu

/** Clean transcript text while preserving newlines/tabs, redacting secrets and stripping controls. */
function cleanTranscriptText(value: unknown): string {
  if (typeof value !== 'string' || value.length === 0) return ''
  const stripped = value
    .replace(/\r\n?/g, '\n')
    .replace(TRANSCRIPT_OSC_SEQUENCE, '')
    .replace(TRANSCRIPT_CSI_SEQUENCE, '')
    .replace(TRANSCRIPT_ESC_SEQUENCE, '')
    .replace(TRANSCRIPT_CONTROL, '')
    .replace(TRANSCRIPT_BIDI, '')
  if (stripped.trim().length === 0) return ''
  return redactSecrets(stripped, environmentSecretValues(process.env))
}

/** One sanitized transcript line (for tools, ids, args and header labels). */
function transcriptLine(value: unknown, maxBytes: number): string {
  if (typeof value !== 'string' && typeof value !== 'number') return ''
  const clean = cleanTranscriptText(String(value)).replace(/\s+/g, ' ').trim()
  if (clean.length === 0) return ''
  return boundTranscriptUtf8(clean, maxBytes).text
}

/** Bound a string to UTF-8 bytes without splitting a surrogate pair. */
function boundTranscriptUtf8(text: string, maxBytes: number): { text: string; trimmed: boolean } {
  if (maxBytes <= 0) return { text: '', trimmed: text.length > 0 }
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return { text, trimmed: false }
  const budget = Math.max(0, maxBytes - 3)
  let out = ''
  let used = 0
  for (const char of text) {
    const bytes = Buffer.byteLength(char, 'utf8')
    if (used + bytes > budget) break
    out += char
    used += bytes
  }
  return { text: `${out.trimEnd()}…`, trimmed: true }
}

function transcriptErrorMessage(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error ?? '')
  return transcriptLine(raw, 240) || 'unknown error'
}

function transcriptEventArray(value: unknown): unknown[] {
  if (Array.isArray(value)) return value
  if (value !== null && typeof value === 'object' && typeof (value as any)[Symbol.iterator] === 'function') {
    return [...(value as Iterable<unknown>)]
  }
  return []
}

function transcriptContentText(content: unknown, options: { reasoning?: boolean; placeholders?: boolean } = {}): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const parts: string[] = []
  for (const block of content) {
    if (typeof block === 'string') { parts.push(block); continue }
    if (!isRecord(block)) continue
    if (block.type === 'text' && typeof block.text === 'string') parts.push(block.text)
    else if (options.reasoning === true && block.type === 'reasoning' && typeof block.text === 'string') {
      parts.push(block.text)
    } else if (options.placeholders === true && block.type === 'image') parts.push('[image]')
    else if (options.placeholders === true && block.type === 'file') parts.push('[file]')
  }
  return parts.join('\n')
}

function transcriptErrorText(data: Record<string, any>): string {
  const direct = data.message ?? data.text ?? data.summary
  if (typeof direct === 'string' && direct.trim().length > 0) return direct
  if (isRecord(data.error)) {
    if (typeof data.error.message === 'string' && data.error.message.trim().length > 0) {
      return data.error.message
    }
    if (typeof data.error.reason === 'string' && data.error.reason.trim().length > 0) {
      return data.error.reason
    }
    if (typeof data.error.name === 'string' && data.error.name.trim().length > 0) {
      return data.error.name
    }
  }
  if (typeof data.error === 'string' && data.error.trim().length > 0) return data.error
  if (isRecord(data.reason)) {
    if (typeof data.reason.message === 'string' && data.reason.message.trim().length > 0) return data.reason.message
  }
  if (typeof data.reason === 'string' && data.reason.trim().length > 0) return data.reason
  return ''
}

function normalizeTranscriptLimit(value: unknown): number {
  if (value === undefined || value === null) return MAX_TRANSCRIPT_ROWS
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 1) {
    throw new TypeError('limit must be a positive integer')
  }
  return Math.min(MAX_TRANSCRIPT_ROWS, Math.floor(value))
}

async function readLiveTranscriptEvents(session: any): Promise<unknown[]> {
  let readError: unknown
  if (hasFunction(session, 'readEvents')) {
    try {
      const end = finiteNonNegativeInt(session.seq)
      const result = await Promise.resolve(
        end !== undefined ? session.readEvents(0, end) : session.readEvents(),
      )
      const events = transcriptEventArray(result)
      if (events.length > 0 || end === 0) return events
    } catch (error) {
      readError = error
    }
  }
  if (hasFunction(session, 'snapshotEvents')) {
    try {
      return transcriptEventArray(session.snapshotEvents())
    } catch (error) {
      readError ??= error
    }
  }
  if (readError !== undefined) throw readError
  return []
}

function safeSessionGet(sessions: any, id: string): any {
  if (!hasFunction(sessions, 'get')) return undefined
  try { return sessions.get(id) } catch { return undefined }
}

interface TranscriptSourceData {
  events: unknown[]
  inheritedEventCount: number
  projectionValues?: unknown
  header?: unknown
}

async function readTranscriptSource(
  ctx: any,
  childSessionId: string,
  sessions: any,
  sessionQuery: any,
  persistence: any,
): Promise<TranscriptSourceData> {
  const projections = serviceOf(ctx, 'sessionProjections')
  const live = safeSessionGet(sessions, childSessionId)
  if (live !== undefined && live !== null) {
    let events: unknown[]
    try {
      events = await readLiveTranscriptEvents(live)
    } catch (error) {
      throw new Error(`failed to read subagent transcript: ${transcriptErrorMessage(error)}`)
    }
    let projectionValues: unknown
    if (hasFunction(projections, 'getProjections')) {
      try {
        projectionValues = projections.getProjections(
          live,
          ['subagent', 'subagentTiming', 'tokenUsage'],
        )?.values
      } catch { /* projections are best effort */ }
    }
    return {
      events,
      inheritedEventCount: finiteNonNegativeInt(live.inheritedEventCount) ?? 0,
      ...(projectionValues === undefined ? {} : { projectionValues }),
      ...(live.header === undefined ? {} : { header: live.header }),
    }
  }
  if (hasFunction(sessionQuery, 'observeSession')) {
    let observation: any
    try {
      observation = await Promise.resolve(
        sessionQuery.observeSession(childSessionId, { signal: abortSignalAfter(TRANSCRIPT_READ_TIMEOUT_MS) }),
      )
      const events = transcriptEventArray(observation?.events)
      let projectionValues = observation?.projections?.values
      if (projectionValues === undefined && observation?.header !== undefined
        && hasFunction(projections, 'getProjectionsFromCache')) {
        try {
          projectionValues = projections.getProjectionsFromCache(
            observation.header,
            ['subagent', 'subagentTiming', 'tokenUsage'],
          )?.values
        } catch { /* cache is best effort */ }
      }
      return {
        events,
        inheritedEventCount: finiteNonNegativeInt(observation?.inheritedEventCount) ?? 0,
        ...(projectionValues === undefined ? {} : { projectionValues }),
        ...(observation?.header === undefined ? {} : { header: observation.header }),
      }
    } catch (error) {
      throw new Error(`failed to read subagent transcript: ${transcriptErrorMessage(error)}`)
    } finally {
      disposeObservation(observation)
    }
  }
  if (hasFunction(persistence, 'open')) {
    let handle: any
    try {
      handle = await Promise.resolve(persistence.open(childSessionId, 'read'))
      const result = await Promise.resolve(handle.read())
      const events = transcriptEventArray(result?.events)
      let projectionValues: unknown
      if (handle?.header !== undefined && hasFunction(projections, 'getProjectionsFromCache')) {
        try {
          projectionValues = projections.getProjectionsFromCache(
            handle.header,
            ['subagent', 'subagentTiming', 'tokenUsage'],
          )?.values
        } catch { /* cache is best effort */ }
      }
      return {
        events,
        inheritedEventCount: finiteNonNegativeInt(handle?.inheritedEventCount) ?? 0,
        ...(projectionValues === undefined ? {} : { projectionValues }),
        ...(handle?.header === undefined ? {} : { header: handle.header }),
      }
    } catch (error) {
      throw new Error(`failed to read subagent transcript: ${transcriptErrorMessage(error)}`)
    } finally {
      if (handle !== undefined && typeof handle.close === 'function') {
        try { await Promise.resolve(handle.close()) } catch { /* already closed */ }
      }
    }
  }
  throw new Error('dst/subagent-transcript needs a readable session source in this profile')
}

interface TranscriptDescriptorIdentity {
  provider?: string
  mode?: string
  label?: string
}

function buildTranscriptRows(
  events: readonly unknown[],
  inheritedEventCount: number,
  limit: number,
): { rows: DstSubagentTranscriptRow[]; truncated: boolean; descriptor: TranscriptDescriptorIdentity } {
  const toolNameByCallId = new Map<string, string>()
  const explicitCallIds = new Set<string>()
  for (const rawEvent of events) {
    if (!isRecord(rawEvent)) continue
    if (rawEvent.type === 'tool/call' && isRecord(rawEvent.data)) {
      const id = typeof rawEvent.data.callId === 'string' ? rawEvent.data.callId : ''
      if (id.length === 0) continue
      explicitCallIds.add(id)
      const name = transcriptLine(rawEvent.data.name, MAX_TRANSCRIPT_TOOL_BYTES)
      if (name.length > 0) toolNameByCallId.set(id, name)
      continue
    }
    if (rawEvent.type === 'assistant/message' && isRecord(rawEvent.data)) {
      const blocks = rawEvent.data.message?.content ?? rawEvent.data.content
      if (!Array.isArray(blocks)) continue
      for (const block of blocks) {
        if (!isRecord(block) || block.type !== 'tool-call') continue
        const id = typeof block.id === 'string' ? block.id : ''
        if (id.length === 0 || toolNameByCallId.has(id)) continue
        const name = transcriptLine(block.name, MAX_TRANSCRIPT_TOOL_BYTES)
        if (name.length > 0) toolNameByCallId.set(id, name)
      }
    }
  }
  const descriptor: TranscriptDescriptorIdentity = {}
  const rows: DstSubagentTranscriptRow[] = []
  let truncated = false
  let currentTurn: number | undefined
  let currentStep: number | undefined

  const addRow = (row: DstSubagentTranscriptRow): void => {
    if (row.tool !== undefined) {
      const clean = transcriptLine(row.tool, MAX_TRANSCRIPT_TOOL_BYTES)
      if (clean.length > 0) row.tool = clean
      else delete row.tool
    }
    if (row.callId !== undefined) {
      const clean = transcriptLine(row.callId, MAX_TRANSCRIPT_CALL_ID_BYTES)
      if (clean.length > 0) row.callId = clean
      else delete row.callId
    }
    const metaBytes = Buffer.byteLength(row.tool ?? '', 'utf8') + Buffer.byteLength(row.callId ?? '', 'utf8')
    const textBudget = Math.max(0, MAX_TRANSCRIPT_ROW_BYTES - metaBytes)
    if (row.text !== undefined) {
      const clean = cleanTranscriptText(row.text)
      if (clean.trim().length === 0) {
        delete row.text
      } else {
        const bounded = boundTranscriptUtf8(clean, textBudget)
        if (bounded.text.length === 0) {
          delete row.text
        } else {
          row.text = bounded.text
          if (bounded.trimmed) truncated = true
        }
      }
    }
    if (row.argsSummary !== undefined) {
      const clean = transcriptLine(row.argsSummary, MAX_TRANSCRIPT_ARGS_BYTES)
      const used = metaBytes + (row.text === undefined ? 0 : Buffer.byteLength(row.text, 'utf8'))
      const room = Math.min(MAX_TRANSCRIPT_ARGS_BYTES, Math.max(0, MAX_TRANSCRIPT_ROW_BYTES - used))
      if (clean.length === 0 || room <= 0) {
        delete row.argsSummary
      } else {
        const bounded = boundTranscriptUtf8(clean, room)
        row.argsSummary = bounded.text
        if (bounded.trimmed) truncated = true
      }
    }
    rows.push(row)
  }

  for (let index = 0; index < events.length; index += 1) {
    const rawEvent = events[index]
    if (!isRecord(rawEvent)) continue
    const type = typeof rawEvent.type === 'string' ? rawEvent.type : ''
    const data = isRecord(rawEvent.data) ? rawEvent.data : {}
    const seq = finiteNonNegativeInt(rawEvent.seq) ?? index
    const inherited = seq < inheritedEventCount
    const time = finiteNonNegativeInt(rawEvent.time)
    const eventTurn = finiteNonNegativeInt(data.turn)
    const eventStep = finiteNonNegativeInt(data.step)
    if (type === 'turn/start') {
      currentTurn = eventTurn ?? currentTurn
      currentStep = undefined
      continue
    }
    if (type === 'step/start') {
      currentTurn = eventTurn ?? currentTurn
      currentStep = eventStep ?? currentStep
      continue
    }
    const meta = {
      ...(eventTurn !== undefined || currentTurn !== undefined
        ? { turn: eventTurn ?? currentTurn } : {}),
      ...(eventStep !== undefined || currentStep !== undefined
        ? { step: eventStep ?? currentStep } : {}),
      ...(time === undefined ? {} : { time }),
      ...(inherited ? { inherited: true as const } : {}),
    }
    if (type === 'subagent/descriptor') {
      const provider = transcriptLine(data.provider, MAX_SUBAGENT_PROVIDER)
      const mode = transcriptLine(data.mode, MAX_SUBAGENT_MODE)
      const label = transcriptLine(data.label, MAX_SUBAGENT_LABEL)
      if (provider.length > 0) descriptor.provider = provider
      if (mode.length > 0) descriptor.mode = mode
      if (label.length > 0) descriptor.label = label
      continue
    }
    if (type === 'user/message') {
      let text = transcriptContentText(data.content ?? data.message?.content, { placeholders: true })
      const source = isRecord(data.source) ? data.source
        : isRecord(data.message?.source) ? data.message.source : undefined
      if (text.trim().length === 0 && isRecord(source) && typeof source.summary === 'string') {
        text = source.summary
      }
      if (text.trim().length === 0) continue
      const kind = isRecord(source) && typeof source.kind === 'string' && source.kind !== 'user'
        ? 'notice' : 'user'
      addRow({ kind, ...meta, text })
      continue
    }
    if (type === 'assistant/message') {
      const blocks = data.message?.content ?? data.content
      const text = transcriptContentText(blocks, { reasoning: true })
      if (text.trim().length > 0) addRow({ kind: 'assistant', ...meta, text })
      if (Array.isArray(blocks)) {
        for (const block of blocks) {
          if (!isRecord(block) || block.type !== 'tool-call') continue
          const id = typeof block.id === 'string' ? block.id : ''
          if (id.length > 0 && explicitCallIds.has(id)) continue
          const tool = typeof block.name === 'string' ? block.name : ''
          const args = compactOneLineArgs(block.arguments)
          addRow({
            kind: 'tool-call', ...meta,
            ...(tool.length > 0 ? { tool } : {}),
            ...(id.length > 0 ? { callId: id } : {}),
            ...(args.length > 0 ? { argsSummary: args } : {}),
          })
        }
      }
      continue
    }
    if (type === 'tool/call') {
      const id = typeof data.callId === 'string' ? data.callId : ''
      const tool = typeof data.name === 'string' ? data.name : ''
      const args = compactOneLineArgs(data.arguments)
      addRow({
        kind: 'tool-call', ...meta,
        ...(tool.length > 0 ? { tool } : {}),
        ...(id.length > 0 ? { callId: id } : {}),
        ...(args.length > 0 ? { argsSummary: args } : {}),
      })
      continue
    }
    if (type === 'tool/result') {
      const message = isRecord(data.message) ? data.message : {}
      const callId = typeof message.toolCallId === 'string' ? message.toolCallId
        : typeof message.source?.callId === 'string' ? message.source.callId
          : typeof data.callId === 'string' ? data.callId : ''
      const tool = toolNameByCallId.get(callId) ?? (typeof data.name === 'string' ? data.name : '')
      const ok = !(message.isError === true || data.isError === true || data.error !== undefined)
      let text = transcriptContentText(message.content ?? data.content, { placeholders: true })
      if (text.trim().length === 0 && data.error !== undefined) text = transcriptErrorText(data)
      if (text.trim().length === 0 && typeof message.text === 'string') text = message.text
      addRow({
        kind: 'tool-result', ...meta,
        ...(tool.length > 0 ? { tool } : {}),
        ...(callId.length > 0 ? { callId } : {}),
        ok,
        ...(text.trim().length > 0 ? { text } : {}),
      })
      continue
    }
    if (type === 'turn/end') {
      const reason = data.reason
      const reasonKind = typeof reason === 'string'
        ? reason
        : isRecord(reason) && typeof reason.kind === 'string' ? reason.kind : ''
      if (reasonKind === 'error') {
        const message = isRecord(reason) && isRecord(reason.error)
          && typeof reason.error.message === 'string' ? reason.error.message : 'turn failed'
        addRow({ kind: 'error', ...meta, text: message })
      } else if (reasonKind === 'blocked' || reasonKind === 'aborted'
        || reasonKind === 'max-tokens' || reasonKind === 'interrupted') {
        addRow({ kind: 'notice', ...meta, text: `Turn ${reasonKind}` })
      }
      continue
    }
    if (type === 'error' || type.endsWith('/error')) {
      const text = transcriptErrorText(data)
      if (text.trim().length > 0) addRow({ kind: 'error', ...meta, text })
      continue
    }
    if (type === 'notice' || type.endsWith('/notice')) {
      const text = transcriptErrorText(data)
      if (text.trim().length > 0) addRow({ kind: 'notice', ...meta, text })
    }
  }

  let kept = rows
  if (kept.length > limit) {
    kept = kept.slice(kept.length - limit)
    truncated = true
  }
  let totalBytes = kept.reduce((sum, row) => sum
    + Buffer.byteLength(row.text ?? '', 'utf8')
    + Buffer.byteLength(row.argsSummary ?? '', 'utf8'), 0)
  while (kept.length > 0 && totalBytes > MAX_TRANSCRIPT_TOTAL_TEXT_BYTES) {
    const dropped = kept.shift()!
    totalBytes -= Buffer.byteLength(dropped.text ?? '', 'utf8')
      + Buffer.byteLength(dropped.argsSummary ?? '', 'utf8')
    truncated = true
  }
  return { rows: kept, truncated, descriptor }
}

/**
 * `dst/subagent-transcript`: bounded, sanitized transcript + stats for one descendant child
 * of the active session. Ownership is proven through durable `listDescendants` (fail closed);
 * live sessions use `readEvents`/`snapshotEvents`, cold ones use a disposable
 * `sessionQuery.observeSession` lease or the persistence read handle.
 */
export async function readDstSubagentTranscript(
  host: DstEcosystemHost,
  params: any,
): Promise<DstSubagentTranscriptReply> {
  const rawSessionId = params?.sessionId
  const sessionId = typeof rawSessionId === 'string' ? rawSessionId.trim() : ''
  if (sessionId.length === 0) throw new TypeError('sessionId must be a non-empty string')
  const rawChildId = params?.childSessionId
  const childSessionId = typeof rawChildId === 'string' ? rawChildId.trim() : ''
  if (childSessionId.length === 0) throw new TypeError('childSessionId must be a non-empty string')
  const limit = normalizeTranscriptLimit(params?.limit)
  const ctx = host.ctx
  const subagents = serviceOf(ctx, 'subagents')
  if (!hasFunction(subagents, 'listDescendants')) {
    throw new Error('dst/subagent-transcript needs the subagents service with listDescendants in this profile')
  }
  let listed: unknown
  try {
    listed = await Promise.resolve(
      subagents.listDescendants(sessionId, abortSignalAfter(SUBAGENT_LIST_TIMEOUT_MS)),
    )
  } catch (error) {
    throw new Error(`failed to list subagents: ${transcriptErrorMessage(error)}`)
  }
  const entries = transcriptEventArray(listed)
  let descendant: Record<string, any> | undefined
  let diagnostic: Record<string, any> | undefined
  for (const entry of entries) {
    if (!isRecord(entry) || entry.id !== childSessionId) continue
    if (entry.kind === 'diagnostic' || (entry.kind !== 'child' && typeof entry.reason === 'string')) {
      diagnostic ??= entry
      continue
    }
    if (entry.kind === 'child') {
      descendant = entry
      break
    }
  }
  if (descendant === undefined && diagnostic !== undefined) {
    const reason = typeof diagnostic.reason === 'string' && diagnostic.reason.length > 0
      ? sanitizeSubagentText(diagnostic.reason, 32) || 'unavailable'
      : 'unavailable'
    throw new Error(`subagent ${transcriptLine(childSessionId, MAX_SUBAGENT_ID) || childSessionId} has a diagnostic catalog entry (${reason}) and no readable transcript`)
  }
  if (descendant === undefined) {
    throw new Error(`subagent ${transcriptLine(childSessionId, MAX_SUBAGENT_ID) || childSessionId} is not a descendant of session ${transcriptLine(sessionId, MAX_SUBAGENT_ID) || sessionId}`)
  }
  const descendantMode = typeof descendant.mode === 'string' ? descendant.mode : ''
  if (descendantMode === 'external') {
    throw new Error(`subagent ${transcriptLine(childSessionId, MAX_SUBAGENT_ID) || childSessionId} is external and has no local transcript`)
  }

  const sessions = serviceOf(ctx, 'sessions')
  const sessionQuery = serviceOf(ctx, 'sessionQuery')
  const persistence = serviceOf(ctx, 'sessionPersistence')
  const agents = serviceOf(ctx, 'agents')
  const source = await readTranscriptSource(ctx, childSessionId, sessions, sessionQuery, persistence)
  const { rows, truncated, descriptor } = buildTranscriptRows(
    source.events,
    source.inheritedEventCount,
    limit,
  )
  const cached = cachedSubagentMeta(ctx, childSessionId)
  const projectionValues = isRecord(source.projectionValues) ? source.projectionValues : undefined
  const projectionIdentity = isRecord(projectionValues?.subagent) ? projectionValues.subagent : undefined
  const rawPath = sanitizeSubagentText(descendant.path, MAX_SUBAGENT_PATH)
  const path = rawPath
    || sanitizeSubagentText(cached?.path, MAX_SUBAGENT_PATH)
    || sanitizeSubagentText(projectionIdentity?.path, MAX_SUBAGENT_PATH)
  const rawName = sanitizeSubagentText(descendant.name, MAX_SUBAGENT_NAME)
  const label = sanitizeSubagentText(descendant.label, MAX_SUBAGENT_LABEL)
    || sanitizeSubagentText(cached?.label, MAX_SUBAGENT_LABEL)
    || sanitizeSubagentText(projectionIdentity?.label, MAX_SUBAGENT_LABEL)
    || descriptor.label
    || ''
  const mode = sanitizeSubagentText(descendant.mode, MAX_SUBAGENT_MODE)
    || sanitizeSubagentText(cached?.mode, MAX_SUBAGENT_MODE)
    || sanitizeSubagentText(projectionIdentity?.mode, MAX_SUBAGENT_MODE)
    || descriptor.mode
    || ''
  const provider = sanitizeSubagentText(descendant.provider, MAX_SUBAGENT_PROVIDER)
    || sanitizeSubagentText(cached?.provider, MAX_SUBAGENT_PROVIDER)
    || descriptor.provider
    || ''
  const name = path
    || rawName
    || sanitizeSubagentText(cached?.name, MAX_SUBAGENT_NAME)
    || childSessionId
  const parentId = sanitizeSubagentText(descendant.parentId, MAX_SUBAGENT_ID)
    || sanitizeSubagentText(cached?.parentSessionId, MAX_SUBAGENT_ID)
  const depth = finiteNonNegativeInt(descendant.depth) ?? cached?.depth
  const agent = safeAgentGet(agents, childSessionId)
  const status: DstSubagentSnapshotStatus = agent !== undefined && agent !== null
    ? (agent.status === 'running' ? 'running' : 'idle')
    : 'inactive'
  const stats = extractSubagentStats(source.projectionValues, Date.now(), status === 'running')
  const continuable = mode === 'continuable'
  const canSteer = continuable && (hasFunction(subagents, 'prompt') || hasFunction(subagents, 'sendMessage'))
  return {
    sessionId,
    childSessionId,
    name,
    ...(path.length === 0 ? {} : { path }),
    ...(label.length === 0 ? {} : { label }),
    ...(mode.length === 0 ? {} : { mode }),
    ...(provider.length === 0 ? {} : { provider }),
    ...(parentId.length === 0 ? {} : { parentId }),
    ...(depth === undefined ? {} : { depth }),
    status,
    ...(stats.timing === undefined ? {} : { timing: stats.timing }),
    ...(stats.tokens === undefined ? {} : { tokens: stats.tokens }),
    lastTurnCompleted: stats.timing?.lastTurnCompleted === true,
    continuable,
    canSteer,
    inheritedEventCount: source.inheritedEventCount,
    eventCount: source.events.length,
    truncated,
    rows,
  }
}

/**
 * Strip terminal escape/control/bidi bytes from outgoing steer text while preserving
 * newlines and tabs. NUL is rejected before this runs, so it is not silently removed.
 */
function cleanSubagentSteerText(raw: string): string {
  return raw
    .replace(/\r\n?/g, '\n')
    .replace(TRANSCRIPT_OSC_SEQUENCE, '')
    .replace(TRANSCRIPT_CSI_SEQUENCE, '')
    .replace(TRANSCRIPT_ESC_SEQUENCE, '')
    .replace(TRANSCRIPT_CONTROL, '')
    .replace(TRANSCRIPT_BIDI, '')
}

/**
 * `dst/subagent-steer`: send one user-authored message to an owned, continuable descendant.
 *
 * Prefers `ctx.subagents.prompt` (durable inbox, cold-resumes the child under its live tree
 * root); falls back to `ctx.subagents.sendMessage` from the live root agent when `prompt`
 * is absent. Ownership and mode are proven fail-closed through `listDescendants`.
 */
export async function steerDstSubagent(
  host: DstEcosystemHost,
  params: any,
): Promise<DstSubagentSteerReply> {
  const rawSessionId = params?.sessionId
  const sessionId = typeof rawSessionId === 'string' ? rawSessionId.trim() : ''
  if (sessionId.length === 0) throw new TypeError('sessionId must be a non-empty string')
  const rawChildId = params?.childSessionId
  const childSessionId = typeof rawChildId === 'string' ? rawChildId.trim() : ''
  if (childSessionId.length === 0) throw new TypeError('childSessionId must be a non-empty string')
  const rawDelivery = params?.delivery
  let delivery: 'steer' | 'queue'
  if (rawDelivery === undefined) delivery = 'steer'
  else if (rawDelivery === 'steer' || rawDelivery === 'queue') delivery = rawDelivery
  else throw new TypeError('delivery must be "steer" or "queue"')
  const rawText = params?.text
  if (typeof rawText !== 'string') throw new TypeError('text must be a string')
  if (rawText.includes('\u0000')) throw new TypeError('text must not contain NUL characters')
  const text = cleanSubagentSteerText(rawText)
  if (text.trim().length === 0) throw new TypeError('text must not be empty')
  if (Buffer.byteLength(text, 'utf8') > MAX_SUBAGENT_STEER_BYTES) {
    throw new RangeError(`text exceeds ${MAX_SUBAGENT_STEER_BYTES} UTF-8 bytes`)
  }
  const ctx = host.ctx
  const subagents = serviceOf(ctx, 'subagents')
  if (!hasFunction(subagents, 'listDescendants')) {
    throw new Error('dst/subagent-steer needs the subagents service with listDescendants in this profile')
  }
  const hasPrompt = hasFunction(subagents, 'prompt')
  const hasSendMessage = hasFunction(subagents, 'sendMessage')
  if (!hasPrompt && !hasSendMessage) {
    throw new Error('dst/subagent-steer needs the subagents service with prompt or sendMessage in this profile')
  }
  let listed: unknown
  try {
    listed = await Promise.resolve(
      subagents.listDescendants(sessionId, abortSignalAfter(SUBAGENT_LIST_TIMEOUT_MS)),
    )
  } catch (error) {
    throw new Error(`failed to list subagents: ${transcriptErrorMessage(error)}`)
  }
  const entries = transcriptEventArray(listed)
  let descendant: Record<string, any> | undefined
  let diagnostic: Record<string, any> | undefined
  for (const entry of entries) {
    if (!isRecord(entry) || entry.id !== childSessionId) continue
    if (entry.kind === 'diagnostic' || (entry.kind !== 'child' && typeof entry.reason === 'string')) {
      diagnostic ??= entry
      continue
    }
    if (entry.kind === 'child') {
      descendant = entry
      break
    }
  }
  const displaySession = transcriptLine(sessionId, MAX_SUBAGENT_ID) || sessionId
  const displayChild = transcriptLine(childSessionId, MAX_SUBAGENT_ID) || childSessionId
  if (descendant === undefined && diagnostic !== undefined) {
    const reason = typeof diagnostic.reason === 'string' && diagnostic.reason.length > 0
      ? sanitizeSubagentText(diagnostic.reason, 32) || 'unavailable'
      : 'unavailable'
    throw new Error(`subagent ${displayChild} has a diagnostic catalog entry (${reason}) and cannot receive messages`)
  }
  if (descendant === undefined) {
    throw new Error(`subagent ${displayChild} is not a descendant of session ${displaySession}`)
  }
  const mode = typeof descendant.mode === 'string' && descendant.mode.length > 0
    ? transcriptLine(descendant.mode, MAX_SUBAGENT_MODE) || 'unknown'
    : 'unknown'
  if (mode !== 'continuable') {
    throw new Error(`subagent ${displayChild} is not continuable (mode ${mode})`)
  }
  const requestId = randomUUID()
  let response: unknown
  try {
    if (hasPrompt) {
      response = await Promise.resolve(subagents.prompt({
        requestId,
        childSessionId,
        delivery,
        content: [{ type: 'text', text }],
      }, abortSignalAfter(SUBAGENT_STEER_TIMEOUT_MS)))
    } else {
      const agents = serviceOf(ctx, 'agents')
      const rootAgent = safeAgentGet(agents, sessionId)
      if (rootAgent === undefined || rootAgent === null) {
        throw new Error(`root session ${displaySession} is not live`)
      }
      response = await Promise.resolve(subagents.sendMessage(
        rootAgent,
        childSessionId,
        [{ type: 'text', text }],
        { signal: abortSignalAfter(SUBAGENT_STEER_TIMEOUT_MS) },
      ))
    }
  } catch (error) {
    throw new Error(`subagent ${delivery} failed: ${transcriptErrorMessage(error)}`)
  }
  const rawMessageId = isRecord(response) && typeof response.messageId === 'string'
    ? response.messageId
    : typeof response === 'string' ? response : ''
  const messageId = transcriptLine(rawMessageId, MAX_SUBAGENT_ID) || requestId
  return { sessionId: displaySession, childSessionId: displayChild, delivery, messageId }
}

/** Best-effort close-time descendant drain helper (also called inline by BridgeServer). */
export async function drainDstSubagentsForClose(ctx: any, sessionId: string): Promise<void> {
  try {
    if (typeof sessionId !== 'string' || sessionId.length === 0) return
    const subagents = serviceOf(ctx, 'subagents')
    if (!hasFunction(subagents, 'drainDescendants')) return
    const agents = serviceOf(ctx, 'agents')
    if (!hasFunction(agents, 'get')) return
    const root = agents.get(sessionId)
    if (root === undefined || root === null) return
    await Promise.resolve(subagents.drainDescendants([root]))
  } catch { /* descendant drain is best effort and never blocks close */ }
}

function isRecord(value: unknown): value is Record<string, any> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function finiteNonNegativeInt(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? Math.trunc(value)
    : undefined
}

/** Extract bounded timing/token totals from projection values without exposing raw usage. */
function extractSubagentStats(
  values: unknown,
  now: number,
  running: boolean,
): { timing?: DstSubagentTimingSnapshot; tokens?: DstSubagentTokensSnapshot } {
  if (!isRecord(values)) return {}
  const out: { timing?: DstSubagentTimingSnapshot; tokens?: DstSubagentTokensSnapshot } = {}
  const rawTiming = values.subagentTiming
  if (isRecord(rawTiming)) {
    const settledMs = finiteNonNegativeInt(rawTiming.settledMs) ?? 0
    const active = isRecord(rawTiming.active) ? rawTiming.active : undefined
    const activeSince = active === undefined ? undefined : finiteNonNegativeInt(active.since)
    const activeThrough = active === undefined ? undefined : finiteNonNegativeInt(active.through)
    const activeEnd = running ? now : activeThrough
    const elapsedMs = settledMs + (activeSince === undefined || activeEnd === undefined
      ? 0
      : Math.max(0, activeEnd - activeSince))
    out.timing = {
      settledMs,
      elapsedMs,
      ...(activeSince === undefined ? {} : { activeSince }),
      ...(typeof rawTiming.lastTurnCompleted === 'boolean' ? { lastTurnCompleted: rawTiming.lastTurnCompleted } : {}),
    }
  }
  const rawTokens = values.tokenUsage
  if (isRecord(rawTokens)) {
    const uncachedInputTokens = finiteNonNegativeInt(rawTokens.uncachedInputTokens) ?? 0
    const outputTokens = finiteNonNegativeInt(rawTokens.outputTokens) ?? 0
    const cacheReadTokens = finiteNonNegativeInt(rawTokens.cacheReadTokens) ?? 0
    const cacheWriteTokens = finiteNonNegativeInt(rawTokens.cacheWriteTokens) ?? 0
    const reportedTotal = finiteNonNegativeInt(rawTokens.total)
    out.tokens = {
      uncachedInputTokens,
      outputTokens,
      cacheReadTokens,
      cacheWriteTokens,
      total: reportedTotal ?? (uncachedInputTokens + outputTokens + cacheReadTokens + cacheWriteTokens),
    }
  }
  return out
}

function abortSignalAfter(ms: number): AbortSignal | undefined {
  try {
    return typeof AbortSignal.timeout === 'function' ? AbortSignal.timeout(ms) : undefined
  } catch {
    return undefined
  }
}

function disposeObservation(observation: any): void {
  try {
    const symbolDispose = (Symbol as { dispose?: symbol }).dispose
    if (symbolDispose !== undefined && typeof observation?.[symbolDispose] === 'function') {
      observation[symbolDispose]()
    } else if (typeof observation?.dispose === 'function') {
      observation.dispose()
    }
  } catch { /* observation disposal is best effort */ }
}

/**
 * `dst/subagents`: bounded authoritative descendant snapshot for one active root session.
 *
 * Reads the durable `subagentCatalog` traversal (`ctx.subagents.listDescendants`), bounds
 * rows/depth while preserving catalog pre-order and diagnostic rows, and derives status
 * from the live `agents` registry (never from catalog session residency). Best-effort
 * per-row enrichment reads lightweight `subagentTiming` and `tokenUsage` projections from
 * the live session, a cheap projection cache, or one bounded cold observation; it never
 * reads transcript bodies or exposes raw tool output/secret values.
 */
export async function listDstSubagents(
  host: DstEcosystemHost,
  params: any,
): Promise<DstSubagentsReply> {
  const rawSessionId = params?.sessionId
  const sessionId = typeof rawSessionId === 'string' ? rawSessionId.trim() : ''
  if (sessionId.length === 0) throw new TypeError('sessionId must be a non-empty string')
  const subagents = serviceOf(host.ctx, 'subagents')
  if (!hasFunction(subagents, 'listDescendants')) {
    throw new Error('dst/subagents needs the subagents service with listDescendants in this profile')
  }
  const listed: unknown = await Promise.resolve(
    subagents.listDescendants(sessionId, abortSignalAfter(SUBAGENT_LIST_TIMEOUT_MS)),
  )
  const rawRows = Array.isArray(listed) ? listed : []
  const agents = serviceOf(host.ctx, 'agents')
  const sessions = serviceOf(host.ctx, 'sessions')
  const projections = serviceOf(host.ctx, 'sessionProjections')
  const sessionQuery = serviceOf(host.ctx, 'sessionQuery')
  const persistence = serviceOf(host.ctx, 'sessionPersistence')
  const now = Date.now()
  let coldRemaining = MAX_COLD_SUBAGENT_ENRICH

  const probeStats = async (childId: string, mode: string, running: boolean): Promise<{
    timing?: DstSubagentTimingSnapshot
    tokens?: DstSubagentTokensSnapshot
  }> => {
    if (mode === 'external') return {}
    try {
      const live = hasFunction(sessions, 'get') ? sessions.get(childId) : undefined
      if (live !== undefined && live !== null && hasFunction(projections, 'getProjections')) {
        const snapshot = projections.getProjections(live, ['subagentTiming', 'tokenUsage'])
        return extractSubagentStats(snapshot?.values, now, running)
      }
      if (coldRemaining <= 0) return {}
      coldRemaining -= 1
      if (hasFunction(persistence, 'stat') && hasFunction(projections, 'getProjectionsFromCache')) {
        try {
          const stored = await Promise.resolve(
            persistence.stat(childId, { signal: abortSignalAfter(SUBAGENT_ENRICH_TIMEOUT_MS) }),
          )
          const header = stored?.header
          if (header !== undefined && header !== null) {
            const snapshot = projections.getProjectionsFromCache(header, ['subagentTiming', 'tokenUsage'])
            const stats = extractSubagentStats(snapshot?.values, now, running)
            if (stats.timing !== undefined || stats.tokens !== undefined) return stats
          }
        } catch { /* fall through to a bounded observation */ }
      }
      if (hasFunction(sessionQuery, 'observeSession')) {
        let observation: any
        try {
          observation = await Promise.resolve(
            sessionQuery.observeSession(childId, { signal: abortSignalAfter(SUBAGENT_ENRICH_TIMEOUT_MS) }),
          )
          return extractSubagentStats(observation?.projections?.values, now, running)
        } catch {
          return {}
        } finally {
          disposeObservation(observation)
        }
      }
    } catch { /* per-row enrichment is best effort */ }
    return {}
  }

  let capacity: DstSubagentCapacity | undefined
  const rootAgent = safeAgentGet(agents, sessionId)
  if (rootAgent !== undefined && hasFunction(subagents, 'capacityOf')) {
    try {
      const raw = subagents.capacityOf(rootAgent)
      const running = finiteNonNegativeInt(raw?.running)
      const limit = finiteNonNegativeInt(raw?.limit)
      if (running !== undefined && limit !== undefined && limit > 0) capacity = { running, limit }
    } catch { /* capacity is optional */ }
  }

  const descendants: DstSubagentSnapshotRow[] = []
  let truncated = 0
  for (const raw of rawRows) {
    if (!isRecord(raw)) continue
    const id = sanitizeSubagentText(raw.id, MAX_SUBAGENT_ID)
    if (id.length === 0) continue
    const depth = finiteNonNegativeInt(raw.depth) ?? 0
    if (depth > MAX_DST_SUBAGENT_DEPTH || descendants.length >= MAX_DST_SUBAGENTS) {
      truncated += 1
      continue
    }
    const parentId = sanitizeSubagentText(raw.parentId, MAX_SUBAGENT_ID)
    const kind = raw.kind === 'diagnostic' ? 'diagnostic' : 'child'
    const path = sanitizeSubagentText(raw.path, MAX_SUBAGENT_PATH)
    if (kind === 'diagnostic') {
      const rawReason = typeof raw.reason === 'string' ? raw.reason : ''
      const reason = rawReason === 'corrupt' || rawReason === 'unsupported' || rawReason === 'unavailable'
        ? rawReason
        : 'unavailable'
      const name = path || sanitizeSubagentText(raw.name, MAX_SUBAGENT_NAME) || id
      descendants.push({
        kind: 'diagnostic',
        id,
        parentId,
        depth,
        ...(path.length === 0 ? {} : { path }),
        name,
        reason,
      })
      continue
    }
    const cached = cachedSubagentMeta(host.ctx, id)
    const labelRaw = raw.label ?? cached?.label
    const label = sanitizeSubagentText(labelRaw, MAX_SUBAGENT_LABEL)
    const modeRaw = raw.mode ?? cached?.mode
    const mode = sanitizeSubagentText(modeRaw, MAX_SUBAGENT_MODE)
    const providerRaw = raw.provider ?? cached?.provider
    const provider = sanitizeSubagentText(providerRaw, MAX_SUBAGENT_PROVIDER)
    const name = path
      || sanitizeSubagentText(raw.name, MAX_SUBAGENT_NAME)
      || sanitizeSubagentText(cached?.name, MAX_SUBAGENT_NAME)
      || id
    const local = typeof raw.local === 'boolean'
      ? raw.local
      : cached?.local !== undefined
        ? cached.local
        : mode === 'external' ? false : undefined
    const agent = safeAgentGet(agents, id)
    const status: DstSubagentSnapshotStatus = mode === 'external'
      ? 'external'
      : agent !== undefined && agent !== null
        ? agent.status === 'running' ? 'running' : 'idle'
        : 'inactive'
    const activity = raw.activity === 'running' || raw.activity === 'inactive' ? raw.activity : undefined
    const hasChildren = raw.hasChildren === true
    const stats = await probeStats(id, mode, status === 'running')
    descendants.push({
      kind: 'child',
      id,
      parentId,
      depth,
      ...(path.length === 0 ? {} : { path }),
      name,
      ...(label.length === 0 ? {} : { label }),
      ...(mode.length === 0 ? {} : { mode }),
      ...(provider.length === 0 ? {} : { provider }),
      status,
      ...(activity === undefined ? {} : { activity }),
      ...(hasChildren ? { hasChildren: true } : {}),
      ...(local === undefined ? {} : { local }),
      ...(stats.timing === undefined ? {} : { timing: stats.timing }),
      ...(stats.tokens === undefined ? {} : { tokens: stats.tokens }),
    })
  }
  return {
    sessionId,
    descendants,
    ...(capacity === undefined ? {} : { capacity }),
    ...(truncated === 0 ? {} : { truncated }),
  }
}

/**
 * Tools a read-only `/btw` side question may call on a DSH-base profile.
 * Everything else (shell, file edits/writes, subagents, workflows, todos, goals, plan exit)
 * is denied in `tools/pre-execute` before approval modals or workspace mutations can run.
 */
export const DST_BTW_ALLOWED_TOOLS: ReadonlySet<string> = new Set([
  'read',
  'read_image',
  'glob',
  'grep',
  'web_search',
  'web_fetch',
  'list_mcp_resources',
  'list_mcp_resource_templates',
  'read_mcp_resource',
  'get_goal',
  'list_agents',
])

/** DSH primitives the bridge plugin dynamically loads and passes into the DST `/btw` runner. */
export interface DstBtwDshPrimitives {
  createUserMessage(input: { content: Array<{ type: 'text'; text: string }>; source: { kind: 'user' } }): unknown
  ArraySessionData: new (log: unknown, service: unknown) => unknown
  buildSessionHeader(id: string, fields?: Record<string, unknown>): unknown
  buildForkSeed(events: readonly unknown[], at: number): readonly unknown[]
  checkSessionLog(id: string, header: unknown, seed?: readonly unknown[], inheritedEventCount?: number): unknown
  setSandboxMode?: (session: unknown, mode: string) => void
}

/** What the DST `/btw` runner needs from the bridge server. */
export interface DstBridgeHost {
  /** The Cordis context carrying `agents`, `sessionData`, `workingDirectory` and event hooks. */
  ctx: any
  /** Resolve (or lazily provision) the parent session's live agent. */
  agentFor(sessionId: unknown): Promise<any>
  /**
   * Whether this connection holds a live session record for the id. Part of the shared host
   * contract (`./flare.ts` needs it to answer `flare/btw-cancel`); `dst/btw-cancel` and
   * `cancelSession` deliberately do NOT gate on it, because a session's record can be gone
   * while its `/btw` child is still running.
   */
  hasSession?(sessionId: string): boolean
  /** Emit a JSON-RPC notification (used to stream `btw` tool steps on `dsh-tui/subagent-progress`). */
  notify(method: string, payload: unknown): void
  /** Dynamically loaded DSH session/message helpers. */
  dsh: DstBtwDshPrimitives
}

interface ActiveDstBtw {
  sessionId: string
  callId: string
  cancelled: boolean
  cancel?: () => void
}

export interface DstBtwRunner {
  request(method: string, params: any): Promise<any>
  /**
   * Cancel every tracked `/btw` run of one session — including runs still inside their
   * startup awaits, which a `dst/btw-cancel` could not reach before the run was registered.
   * Returns how many live runs were cancelled.
   */
  cancelSession(sessionId: string): number
  cancelAll(): void
}

function btwPrompt(question: string): string {
  return [
    '[SIDE QUESTION (/btw)] Answer ONLY the user\'s side question below.',
    'This exchange is read-only and will NOT be added to the main conversation history.',
    'You may only use read-only inspection tools (read, glob, grep, read_image, web_search, web_fetch) — never edit files, run shell commands, or delegate.',
    'Give a concise, direct, self-contained answer.',
    '',
    question,
  ].join('\n')
}

function textFromAssistantBlocks(blocks: unknown): string {
  if (!Array.isArray(blocks)) return ''
  return blocks
    .filter((block: any) => block?.type === 'text' && typeof block.text === 'string')
    .map((block: any) => block.text as string)
    .join('')
}

function isAbortTurnReason(reason: unknown): boolean {
  if (typeof reason === 'string') return reason === 'aborted' || reason === 'cancelled'
  if (reason !== null && typeof reason === 'object') {
    const kind = (reason as { kind?: unknown }).kind
    return kind === 'aborted' || kind === 'cancelled'
  }
  return false
}

/**
 * The failure message a real `turn/end` reason names, or undefined when the turn did not
 * fail. DSH ends a failed turn with `{ kind: 'error', error: { message, code } }` (and an
 * older spelling uses the bare string `'error'`); `aborted` / `cancelled` are handled as
 * cancellation, not failure, so the caller can tell them apart.
 */
function turnFailureMessage(reason: unknown): string | undefined {
  if (typeof reason === 'string') return reason === 'error' ? 'btw turn failed' : undefined
  if (reason === null || typeof reason !== 'object') return undefined
  const failure = reason as { kind?: unknown; error?: unknown }
  if (failure.kind !== 'error') return undefined
  const error = failure.error
  if (typeof error === 'string' && error.length > 0) return error
  if (error !== null && typeof error === 'object') {
    const message = (error as { message?: unknown }).message
    if (typeof message === 'string' && message.length > 0) return message
  }
  return 'btw turn failed'
}

/** Whether a rejected turn promise is an abort rather than an error. */
function isAbortError(error: unknown): boolean {
  if (error === null || typeof error !== 'object') return false
  const candidate = error as { name?: unknown; code?: unknown; message?: unknown }
  if (candidate.name === 'AbortError' || candidate.code === 'ABORT_ERR') return true
  return typeof candidate.message === 'string' && /^(aborted|cancelled|btw cancelled)$/i.test(candidate.message)
}

/** The denial reason for a tool outside the read-only `/btw` allowlist. */
function btwToolDeniedReason(toolName: string): string {
  return `Tool \`${toolName}\` is not callable in a read-only /btw side question; use read-only tools (${[...DST_BTW_ALLOWED_TOOLS].join(', ')}) or answer directly.`
}

/** One line of an error's message, for a warning: never `[object Object]`. */
function warningDetail(error: unknown): string {
  if (error instanceof Error && error.message.length > 0) return error.message
  const text = String(error)
  return text.length > 0 ? text : 'unknown error'
}

/**
 * Report a degraded read-only tool surface without failing the `/btw` run: through the
 * child context's own logger when it exposes one, and through the bridge's stderr
 * (`console.error`) otherwise. A logger (or stderr) that throws never fails the child.
 */
function warnChildTools(childCtx: any, message: string): void {
  try {
    const logger = childCtx?.logger
    if (logger !== undefined && logger !== null && typeof logger.warn === 'function') {
      logger.warn(message)
      return
    }
  } catch { /* a broken logger must not fail the child */ }
  try {
    console.error(`dst/btw: ${message}`)
  } catch { /* a closed stderr must not fail the child */ }
}

/**
 * Defense in depth for the read-only `/btw` child, registered while its agent is set up:
 *
 * 1. `tools.restrict` narrows the inherited tool set to the read-only allowlist, so a
 *    mutating tool is absent from the child's tool schema (`tools.getAll()`) and cannot be
 *    called by name at all.
 * 2. `tools.guard` is a monotonic denial evaluated after every `tools/pre-execute` listener,
 *    so a prepended listener returning `allow` cannot resurrect a mutating call.
 *
 * Both are optional services on the child context: a profile without them keeps the
 * `tools/pre-execute` listener below, and a restriction error never fails the run. A layer
 * that fails to register is logged rather than swallowed, so a child running with a wider
 * tool schema than intended is visible in the bridge log.
 */
function restrictChildTools(childCtx: any, childId: string, childAgent?: unknown): void {
  const tools = childCtx?.tools
  if (tools === undefined || tools === null) return
  if (typeof tools.getAll === 'function' && typeof tools.restrict === 'function') {
    // The child agent is the scope key its own view is registered under; fall back to the
    // unscoped listing when the composition keys scopes another way.
    let listed: readonly unknown[] | undefined
    if (childAgent !== undefined && childAgent !== null) {
      try { listed = tools.getAll(childAgent) } catch { listed = undefined }
    }
    if (listed === undefined) {
      try { listed = tools.getAll() } catch { listed = undefined }
    }
    if (listed === undefined) {
      warnChildTools(childCtx, 'tools.restrict skipped: the inherited tool list could not be read — the child keeps its full tool schema and is denied at execute time')
    } else {
      const offered = new Set<string>()
      for (const definition of listed) {
        const name = (definition as { name?: unknown } | undefined)?.name
        if (typeof name === 'string' && name.length > 0) offered.add(name)
      }
      // `restrict` rejects an allow name the scope does not offer, so the allow list is
      // strictly the inherited tool names intersected with the read-only allowlist.
      const allow = [...offered].filter(name => DST_BTW_ALLOWED_TOOLS.has(name))
      try {
        tools.restrict({ allow })
      } catch (error) {
        warnChildTools(childCtx, `tools.restrict failed (${warningDetail(error)}) — the child keeps its full tool schema and is denied at execute time`)
      }
    }
  }
  try {
    if (typeof tools.guard === 'function') {
      tools.guard((exec: any) => {
        const execSessionId = exec?.agent?.session?.id ?? exec?.agent?.id
        if (typeof execSessionId === 'string' && execSessionId.length > 0 && execSessionId !== childId) return undefined
        const toolName = typeof exec?.name === 'string' ? exec.name : ''
        if (DST_BTW_ALLOWED_TOOLS.has(toolName)) return undefined
        return btwToolDeniedReason(toolName)
      })
    }
  } catch (error) {
    warnChildTools(childCtx, `tools.guard registration failed (${warningDetail(error)}) — only the prepended tools/pre-execute listener denies mutating tools`)
  }
}

/**
 * Create the per-bridge `/btw` runner for DSH-base profiles.
 *
 * Each `dst/btw` call forks the parent session's completed turns into an in-memory
 * `ArraySessionData` (so nothing is written to disk and the parent transcript is untouched),
 * spins up an ephemeral agent through `ctx.agents.createFromData`, enforces the read-only
 * tool allowlist via `tools/pre-execute`, relays tool steps on `dsh-tui/subagent-progress`,
 * and disposes the child on completion or `dst/btw-cancel`.
 */
export function createDstBtwRunner(host: DstBridgeHost): DstBtwRunner {
  const runs = new Map<string, ActiveDstBtw>()

  const runBtw = async (params: any): Promise<{ output: string }> => {
    const sessionId = params?.sessionId
    if (typeof sessionId !== 'string' || sessionId.length === 0) {
      throw new TypeError('sessionId must be a non-empty string')
    }
    const question = typeof params?.question === 'string' ? params.question.trim() : ''
    if (question.length === 0) throw new TypeError('dst/btw requires a non-empty question')
    const callId = typeof params?.callId === 'string' && params.callId.length > 0 ? params.callId : `btw-${Date.now()}`
    const agents = serviceOf(host.ctx, 'agents')
    if (agents === undefined || typeof agents.createFromData !== 'function') {
      throw new Error('dst/btw needs the agents service with createFromData in this profile')
    }
    const sessionData = serviceOf(host.ctx, 'sessionData')
    if (sessionData === undefined) {
      throw new Error('dst/btw needs the sessionData service in this profile')
    }
    // Track the run BEFORE the first await: the parent lookup, the transcript fork and the
    // child's creation are all async, and a `dst/btw-cancel` (or a session close) that lands
    // in any of those windows has to reach THIS run instead of finding nothing to cancel.
    const key = `${sessionId}\u0000${callId}`
    const active: ActiveDstBtw = { sessionId, callId, cancelled: false }
    runs.set(key, active)
    /** A cancel that lands while the run is still starting stops it at the next await. */
    const checkCancelled = (): void => {
      if (active.cancelled) throw new Error('btw cancelled')
    }

    let offPreExec: () => void = () => {}
    let offEvent: () => void = () => {}
    let offAgentError: () => void = () => {}
    let handle: any

    try {
      const parent = await host.agentFor(sessionId)
      checkCancelled()
      const parentSession = parent?.session
      if (parentSession === undefined) {
        throw new Error('dst/btw requires a live parent session')
      }
      const workingDirectory = serviceOf(host.ctx, 'workingDirectory')
      let cwd: string = process.cwd()
      try {
        const liveCwd = workingDirectory?.get?.(parentSession)
        if (typeof liveCwd === 'string' && liveCwd.length > 0) cwd = liveCwd
        else if (typeof parentSession.header?.cwd === 'string' && parentSession.header.cwd.length > 0) cwd = parentSession.header.cwd
      } catch {
        if (typeof parentSession.header?.cwd === 'string' && parentSession.header.cwd.length > 0) cwd = parentSession.header.cwd
      }
      const model = typeof parent?.model?.current === 'function' ? parent.model.current() : undefined
      const agentOptions: Record<string, unknown> = {}
      if (typeof model?.provider === 'string' && model.provider.length > 0) agentOptions.provider = model.provider
      if (typeof model?.model === 'string' && model.model.length > 0) agentOptions.model = model.model
      if (typeof model?.reasoningEffort === 'string' && model.reasoningEffort.length > 0) agentOptions.reasoningEffort = model.reasoningEffort

      // Fork the parent's completed turns into an ephemeral in-memory ArraySessionData.
      const parentEvents: any[] = typeof parentSession.readEvents === 'function'
        ? [...await parentSession.readEvents(0, parentSession.seq)]
        : typeof parentSession.snapshotEvents === 'function'
          ? [...parentSession.snapshotEvents()]
          : []
      checkCancelled()
      let forkAt: number | undefined
      for (let index = parentEvents.length - 1; index >= 0; index -= 1) {
        const ev = parentEvents[index]
        if (ev?.type === 'turn/end' && typeof ev.seq === 'number' && Number.isFinite(ev.seq)) {
          forkAt = ev.seq
          break
        }
      }
      const childId = randomUUID()
      const { ArraySessionData, buildSessionHeader, buildForkSeed, checkSessionLog, createUserMessage, setSandboxMode } = host.dsh
      // Both header shapes name the side origin and the parent session, and both are seeded:
      // `dsh-session-title` schedules a background title completion for any session whose
      // header is unseeded and not `origin: 'subagent'`, so `isSeeded: true` is what keeps an
      // ephemeral `/btw` child from spending a hidden title request.
      const headerFields = { cwd, isSeeded: true, parentSession: parentSession.id, origin: 'side' }
      let data: unknown
      if (forkAt !== undefined) {
        const header = buildSessionHeader(childId, headerFields)
        const seed = buildForkSeed(parentEvents, forkAt)
        const log = checkSessionLog(childId, header, [...seed], forkAt + 1)
        data = new ArraySessionData(log, sessionData)
      } else {
        const header = buildSessionHeader(childId, headerFields)
        // A seeded header (`isSeeded: true`, set above to keep `dsh-session-title` quiet)
        // requires BOTH a constructor seed and an inherited event count in real
        // `@deepseek-ai/dsh-session`: `checkSessionLog(id, header)` throws
        // "seeded session requires an explicit constructor seed", and a seed without the
        // count throws "seeded session requires an inherited event count". A pre-turn-1
        // child inherits no events, so it passes an empty seed and a zero cut.
        const log = checkSessionLog(childId, header, [], 0)
        data = new ArraySessionData(log, sessionData)
      }

      let lastAssistantText = ''
      let resolveTurn: ((reason: unknown) => void) | undefined
      let rejectTurn: ((error: Error) => void) | undefined
      const turnDone = new Promise<unknown>((resolve, reject) => {
        resolveTurn = resolve
        rejectTurn = reject
      })
      let turnSettled = false
      const finishTurn = (reason: unknown): void => {
        if (turnSettled) return
        turnSettled = true
        resolveTurn?.(reason)
      }
      const failTurn = (error: Error): void => {
        if (turnSettled) return
        turnSettled = true
        rejectTurn?.(error)
      }

      // Strict read-only guard for this child session only. Prepended so it runs before any
      // policy listener a profile contributes; `tools.restrict` and `tools.guard` (below, in
      // the child's setup) are the monotonic layers that cannot be outvoted at all.
      offPreExec = typeof host.ctx?.on === 'function'
        ? listen(host.ctx, 'tools/pre-execute', (exec: any, next: () => unknown) => {
            const execSessionId = exec?.agent?.session?.id ?? exec?.agent?.id
            if (execSessionId !== childId) return next()
            const toolName = typeof exec?.name === 'string' ? exec.name : ''
            if (!DST_BTW_ALLOWED_TOOLS.has(toolName)) {
              return { kind: 'deny', reason: btwToolDeniedReason(toolName) }
            }
            return next()
          }, { prepend: true })
        : () => {}

      // Observe child tool calls, assistant replies and turn completion.
      offEvent = typeof host.ctx?.on === 'function'
        ? listen(host.ctx, 'session/event', (session: any, event: any) => {
            if (session?.id !== childId) return
            const type = typeof event?.type === 'string' ? event.type : ''
            if (type === 'tool/call') {
              const eventData = event?.data ?? {}
              const tool = typeof eventData.name === 'string' && eventData.name.length > 0 ? eventData.name : 'tool'
              const summary = compactOneLineArgs(eventData.arguments)
              try {
                host.notify('dsh-tui/subagent-progress', {
                  sessionId,
                  childId: callId,
                  runId: callId,
                  provider: 'btw',
                  phase: 'tool',
                  tool,
                  summary,
                })
              } catch { /* notification failure never breaks /btw */ }
            } else if (type === 'assistant/message') {
              const text = textFromAssistantBlocks(event?.data?.message?.content).trim()
              if (text.length > 0) lastAssistantText = text
            } else if (type === 'turn/end') {
              const reason = event?.data?.reason
              const failure = turnFailureMessage(reason)
              if (failure !== undefined) failTurn(new Error(failure))
              else finishTurn(reason)
            } else if (type === 'error') {
              const msg = event?.data?.message ?? event?.data?.error?.message ?? 'btw turn failed'
              failTurn(new Error(typeof msg === 'string' ? msg : JSON.stringify(msg)))
            }
          })
        : () => {}

      // A failed step emits `agent/error` (payload `{ agent, turn, step, error }`); a host that
      // ends the turn without a `turn/end` reason still fails this run through it.
      offAgentError = typeof host.ctx?.on === 'function'
        ? listen(host.ctx, 'agent/error', (payload: any) => {
            const errorAgent = payload?.agent
            if (errorAgent?.session?.id !== childId && errorAgent?.id !== childId) return
            const error = payload?.error
            const message = typeof error === 'string' && error.length > 0
              ? error
              : (error !== null && typeof error === 'object'
                  && typeof (error as { message?: unknown }).message === 'string'
                  && ((error as { message: string }).message.length > 0)
                ? (error as { message: string }).message
                : 'btw turn failed')
            failTurn(new Error(message))
          })
        : () => {}

      checkCancelled()
      handle = await agents.createFromData(data, {
        // Required by dsh 0.3.x; cleanly ignored by dsh 0.4.0+.
        mode: 'create',
        agentOptions,
        setup: async (childCtx: any, child: any) => {
          try { await workingDirectory?.set?.(child, cwd) } catch { /* working-directory optional */ }
          try { setSandboxMode?.(child.session, 'read-only') } catch { /* sandbox policy optional */ }
          // Hide mutating tools from this child's schema and register a monotonic denial
          // that a prepended `tools/pre-execute` listener cannot outvote.
          restrictChildTools(childCtx, childId, child)
        },
      })
      const child = handle?.agent
      if (child === undefined) throw new Error('dst/btw failed to start ephemeral agent')
      active.cancel = () => {
        try { child.cancel?.({ kind: 'user' }) } catch { /* already settled */ }
        finishTurn('aborted')
      }
      if (active.cancelled) {
        active.cancel()
        throw new Error('btw cancelled')
      }
      const message = createUserMessage({
        content: [{ type: 'text', text: btwPrompt(question) }],
        source: { kind: 'user' },
      })
      if (typeof child.followup === 'function') child.followup(message)
      else if (typeof child.submit === 'function') child.submit(message)
      else throw new Error('dst/btw agent does not support followup/submit')

      let reason: unknown
      try {
        reason = await turnDone
      } catch (error) {
        // A cancel that lands while the failed turn is rejecting still reads as a cancel, not
        // as the error the child happened to report.
        if (active.cancelled || isAbortError(error)) throw new Error('btw cancelled')
        throw error
      }
      if (active.cancelled || isAbortTurnReason(reason)) {
        throw new Error('btw cancelled')
      }
      return { output: lastAssistantText }
    } finally {
      runs.delete(key)
      offPreExec()
      offEvent()
      offAgentError()
      if (handle !== undefined && typeof handle.dispose === 'function') {
        await Promise.resolve(handle.dispose()).catch(() => {})
      }
    }
  }

  /** Mark every live run of `sessionId` cancelled, optionally narrowed to one `callId`. */
  const cancelRuns = (sessionId: string, callId?: string): number => {
    let cancelled = 0
    for (const run of [...runs.values()]) {
      if (run.sessionId !== sessionId) continue
      if (callId !== undefined && run.callId !== callId) continue
      if (run.cancelled) continue
      run.cancelled = true
      run.cancel?.()
      cancelled += 1
    }
    return cancelled
  }

  const cancelBtw = (params: any): { cancelled: number } => {
    const sessionId = params?.sessionId
    if (typeof sessionId !== 'string' || sessionId.length === 0) {
      throw new TypeError('sessionId must be a non-empty string')
    }
    const callId = typeof params?.callId === 'string' && params.callId.length > 0 ? params.callId : undefined
    // Tracked runs are cancelled even when the connection no longer holds the session
    // record (`closeSession` drops it before an in-flight cancel lands): what the caller is
    // cancelling is the live `/btw` run, not the session record.
    return { cancelled: cancelRuns(sessionId, callId) }
  }

  return {
    async request(method: string, params: any): Promise<any> {
      switch (method) {
        case 'dst/btw': return await runBtw(params)
        case 'dst/btw-cancel': return cancelBtw(params)
        case 'dst/skills': return await listDstSkills(host, params)
        case 'dst/mcp': return await listDstMcp(host, params)
        case BRIDGE_METHODS.dstSubagentCancel: return await cancelDstSubagent(host, params)
        case BRIDGE_METHODS.dstSubagents: return await listDstSubagents(host, params)
        case BRIDGE_METHODS.dstSubagentTranscript: return await readDstSubagentTranscript(host, params)
        case BRIDGE_METHODS.dstSubagentSteer: return await steerDstSubagent(host, params)
        case BRIDGE_METHODS.dstJobs: return await listDstJobs(host, params)
        case BRIDGE_METHODS.dstJobKill: return await killDstJob(host, params)
        default: throw new Error(`unhandled dst method ${method}`)
      }
    },
    cancelSession(sessionId: string): number {
      if (typeof sessionId !== 'string' || sessionId.length === 0) return 0
      return cancelRuns(sessionId)
    },
    cancelAll(): void {
      for (const run of [...runs.values()]) {
        if (run.cancelled) continue
        run.cancelled = true
        run.cancel?.()
      }
      runs.clear()
    },
  }
}
