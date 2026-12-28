/**
 * DST state: the profile's own view of a DSH-base session, folded out of its durable
 * session events (`plan/mode`, `goal/change`, `todo/write`) and its live subagent stream
 * (`dsh-tui/subagent-progress`).
 *
 * Everything here works on `ProfileNotificationHost` (the core's session-state surface)
 * and stores its result in `SessionState.profileState` — the core never reads the shape,
 * so no part of plan mode, goals, todos or subagents leaks into `src/ui/` or `src/core/`.
 *
 * Folding is idempotent: the same events replayed from a session log produce the same
 * state, which is what lets a resumed, forked or rewound session show what the live one
 * did.
 */
import type { ContextSkill } from '../../core/context.js'
import { BRIDGE_METHODS, BRIDGE_TIMELINE_NOTIFICATION } from '../../core/bridge-contract.js'
import type { Item } from '../../core/session.js'
import { sanitizeTerminalText } from '../../ui/text.js'
import { askBtwWith, cancelBtwWith } from '../btw.js'
import type { ProfileNotificationHost } from '../types.js'
import {
  normalizeDstTimelineState, normalizeTimelineSummary, sameTimelineState,
  type DstTimelineState,
} from './timeline.js'

/** The status values `dsh-tool-todo` writes for one checklist entry. */
export type DstTodoStatus = 'pending' | 'in_progress' | 'completed'

/** One entry of the session's todo list (`todo/write`). */
export interface DstTodo {
  content: string
  status: DstTodoStatus
}

/** The session's current goal (`goal/change`), as the footer badge and `/goal` see it. */
export interface DstGoal {
  /** Stable goal identity across its durable revisions, when the event carried one. */
  id?: string
  objective: string
  /**
   * The goal's durable phase (`active`, `paused`, `blocked`, `complete`), or a legacy
   * status string (`completed`, `cleared`, …) for older logs.
   */
  status: string
  /** Model steps the goal has used so far. */
  roundsStarted: number
  maxRounds?: number
  /** Why the goal was blocked (`phase: 'blocked'`), when the runner named a reason. */
  blockedReason?: string
}

/** One child tool call on a running subagent's lane. */
export interface DstSubagentStep {
  tool?: string
  args?: string
  text: string
  /** The call reported a failure (a `tool-end` with an error, or a failed status hint). */
  failed?: boolean
}

/** Live progress of one subagent child run, keyed by the child session id. */
export interface DstSubagentProgress {
  childId: string
  /** Durable child session id accepted by `dst/subagent-cancel` (equal to `childId`). */
  targetSessionId: string
  runId: string
  /** The subagent provider / agent the runner named, when it named one. */
  provider?: string
  /** Canonical model-facing name/path and durable creation label, when known. */
  name?: string
  label?: string
  path?: string
  /** Durable direct creator session id. */
  parentSessionId?: string
  /** Depth below the active tree root (direct children are 1). */
  depth?: number
  /** Durable child mode (`continuable`, `one-shot`, `external`, `unknown`). */
  mode?: string
  /** Whether the activation owns a local Agent, when the runner reported it. */
  local?: boolean
  status: DstSubagentStatus
  stopReason?: string
  /** Recent child tool calls, oldest first (a bounded ring). */
  steps: DstSubagentStep[]
  /** Child model steps started so far. */
  round: number
  startedAt: number
  durationMs?: number
  /** Latest bounded assistant-text excerpt reported by the child's stream. */
  latestText?: string
  /** Whether the latest closed child turn completed normally (from `subagentTiming`). */
  lastTurnCompleted?: boolean
  /** Bounded provider token totals, when a `tokenUsage` projection was readable. */
  tokens?: DstSubagentTokens
  /** Elapsed time from durable timing stats (running: settled + active; inactive: settled). */
  elapsedMs?: number
  /** Shared tree capacity, when the snapshot reported it on a live root. */
  capacity?: DstSubagentCapacity
}

/** One subagent row with the stable 1-based index `/subagents` shows and accepts. */
export interface DstSubagentRow {
  /** 1-based position in active-then-recent order (`#1`, `#2`, …). */
  index: number
  /** Key in `DstState.subagents` (the bridge child id). */
  childId: string
  entry: DstSubagentProgress
}

/** Durable live status a subagent row can carry. */
export type DstSubagentStatus = 'running' | 'idle' | 'done' | 'error' | 'inactive' | 'external'

/** Bounded provider token totals carried from a durable `tokenUsage` projection. */
export interface DstSubagentTokens {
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

/** Normalized timing stats from the bridge's `subagentTiming` projection. */
export interface DstSubagentTiming {
  settledMs: number
  activeSince?: number
  elapsedMs: number
  lastTurnCompleted?: boolean
}

/** One normalized child row from a `dst/subagents` snapshot. */
export interface DstSubagentSnapshotRow {
  kind?: 'child' | 'diagnostic'
  id: string
  parentId?: string
  depth?: number
  path?: string
  name?: string
  label?: string
  mode?: string
  provider?: string
  status?: DstSubagentStatus
  activity?: 'running' | 'inactive'
  reason?: 'corrupt' | 'unsupported' | 'unavailable'
  hasChildren?: boolean
  local?: boolean
  timing?: DstSubagentTiming
  tokens?: DstSubagentTokens
  capacity?: DstSubagentCapacity
}

/** One catalog diagnostic row, shown without inventing a child Session. */
export interface DstSubagentDiagnostic {
  kind: 'diagnostic'
  id: string
  parentId?: string
  depth?: number
  path?: string
  name?: string
  reason: 'corrupt' | 'unsupported' | 'unavailable'
}

/** Normalized bounded `dst/subagents` reply. */
export interface DstSubagentSnapshot {
  sessionId?: string
  rows: DstSubagentSnapshotRow[]
  diagnostics: DstSubagentDiagnostic[]
  capacity?: DstSubagentCapacity
  truncated?: number
}

/** The durable child session id a cancel request must address for one subagent row. */
export function dstSubagentTarget(entry: DstSubagentProgress): string {
  const target = (entry as { targetSessionId?: unknown }).targetSessionId
  return typeof target === 'string' && target.length > 0 ? target : entry.childId
}

function subagentStatusRank(status: DstSubagentStatus): number {
  if (status === 'running') return 0
  if (status === 'idle') return 1
  return 2
}

function subagentOrderKey(entry: DstSubagentProgress): string {
  return (entry.path ?? entry.name ?? entry.label ?? dstSubagentTarget(entry)).toLowerCase()
}

/**
 * Order subagents the way the `/subagents` card and subagent lanes read them: running
 * children first (oldest started first), then idle children (oldest first), then recent
 * finished/inactive children (most recent first), with a deterministic fallback
 * (depth, path/name/id) for rows with no start timestamp. Every row gets its 1-based index.
 */
export function orderDstSubagents(subagents: Record<string, DstSubagentProgress>): DstSubagentRow[] {
  const started = (entry: DstSubagentProgress): number | undefined => (
    typeof entry.startedAt === 'number' && Number.isFinite(entry.startedAt) && entry.startedAt > 0
      ? entry.startedAt
      : undefined
  )
  const rows = Object.entries(subagents ?? {}).map(([childId, entry]) => ({ childId, entry }))
  rows.sort((left, right) => {
    const leftRank = subagentStatusRank(left.entry.status)
    const rightRank = subagentStatusRank(right.entry.status)
    if (leftRank !== rightRank) return leftRank - rightRank
    const leftStarted = started(left.entry)
    const rightStarted = started(right.entry)
    if (leftStarted !== rightStarted) {
      if (leftStarted === undefined) return 1
      if (rightStarted === undefined) return -1
      return leftRank <= 1 ? leftStarted - rightStarted : rightStarted - leftStarted
    }
    const leftDepth = typeof left.entry.depth === 'number' && Number.isFinite(left.entry.depth)
      ? Math.max(0, Math.trunc(left.entry.depth))
      : undefined
    const rightDepth = typeof right.entry.depth === 'number' && Number.isFinite(right.entry.depth)
      ? Math.max(0, Math.trunc(right.entry.depth))
      : undefined
    if (leftDepth !== rightDepth) {
      if (leftDepth === undefined) return 1
      if (rightDepth === undefined) return -1
      return leftDepth - rightDepth
    }
    return subagentOrderKey(left.entry).localeCompare(subagentOrderKey(right.entry))
      || dstSubagentTarget(left.entry).localeCompare(dstSubagentTarget(right.entry))
      || left.childId.localeCompare(right.childId)
  })
  return rows.map((row, index) => ({ index: index + 1, ...row }))
}

/** Everything the DST profile keeps for one session. */
export interface DstState {
  /** Plan mode is on (`plan/mode` active). */
  planActive: boolean
  goal?: DstGoal
  todos: DstTodo[]
  /**
   * Whether the todo dock is collapsed to its one-row header. Optional: omitted or
   * false means expanded, so the live checklist shows while active todos exist.
   */
  todosCollapsed?: boolean
  /**
   * Set by the next `turn/start` after a write: the list snapshot is retained for
   * `/todos`, but the dock and footer badge hide it until the next write. Optional:
   * omitted or false means the list is active in the current turn.
   */
  todosStale?: boolean
  subagents: Record<string, DstSubagentProgress>
  /** User-invocable skill summaries cached from `dst/skills` for this session. */
  userSkills?: ContextSkill[]
  /** The session whose skill list was requested (also marks a completed/attempted read). */
  skillsSessionId?: string
  /**
   * Read-only `dsh-timeline` summary for this session, refreshed through the bridge's
   * `timeline/state` RPC and kept live by `dsh-tui/timeline` notifications. Absent when
   * the capability is not advertised or the session has no timeline yet.
   */
  timeline?: DstTimelineState
}

/** Child tool calls kept per running subagent (newest last). */
const SUBAGENT_STEP_LIMIT = 12
/** Characters kept of one child tool call's argument summary. */
const SUBAGENT_ARGS_LIMIT = 80
/** Recent finished/inactive rows retained across `turn/end` and in merged state. */
export const MAX_RECENT_DST_SUBAGENTS = 50
/** Rows parsed from one `dst/subagents` snapshot reply. */
const MAX_SUBAGENT_SNAPSHOT_ROWS = 200

const DST_SUBAGENT_STATUSES: ReadonlySet<string> = new Set<DstSubagentStatus>([
  'running', 'idle', 'done', 'error', 'inactive', 'external',
])

function cleanSubagentText(value: unknown, max: number): string {
  if (typeof value !== 'string' && typeof value !== 'number') return ''
  const text = sanitizeTerminalText(String(value)).replace(/\s+/g, ' ').trim()
  if (text.length <= max) return text
  return `${text.slice(0, Math.max(0, max - 1)).trimEnd()}…`
}

function finiteNonNegativeInteger(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? Math.trunc(value)
    : undefined
}

function normalizeSubagentStatus(value: unknown): DstSubagentStatus | undefined {
  return typeof value === 'string' && DST_SUBAGENT_STATUSES.has(value)
    ? value as DstSubagentStatus
    : undefined
}

function normalizeSubagentTokens(raw: unknown): DstSubagentTokens | undefined {
  if (!isRecord(raw)) return undefined
  const hasField = ['uncachedInputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens', 'total']
    .some(key => key in raw)
  if (!hasField) return undefined
  const uncachedInputTokens = finiteNonNegativeInteger(raw.uncachedInputTokens) ?? 0
  const outputTokens = finiteNonNegativeInteger(raw.outputTokens) ?? 0
  const cacheReadTokens = finiteNonNegativeInteger(raw.cacheReadTokens) ?? 0
  const cacheWriteTokens = finiteNonNegativeInteger(raw.cacheWriteTokens) ?? 0
  const reportedTotal = finiteNonNegativeInteger(raw.total)
  return {
    uncachedInputTokens,
    outputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    total: reportedTotal ?? (uncachedInputTokens + outputTokens + cacheReadTokens + cacheWriteTokens),
  }
}

function normalizeSubagentTiming(raw: unknown): DstSubagentTiming | undefined {
  if (!isRecord(raw)) return undefined
  if (!('settledMs' in raw) && !('activeSince' in raw) && !('elapsedMs' in raw) && !('lastTurnCompleted' in raw)) {
    return undefined
  }
  const settledMs = finiteNonNegativeInteger(raw.settledMs) ?? 0
  const activeSince = finiteNonNegativeInteger(raw.activeSince)
  const elapsedMs = finiteNonNegativeInteger(raw.elapsedMs)
    ?? (settledMs + (activeSince === undefined ? 0 : Math.max(0, Date.now() - activeSince)))
  return {
    settledMs,
    elapsedMs,
    ...(activeSince === undefined ? {} : { activeSince }),
    ...(typeof raw.lastTurnCompleted === 'boolean' ? { lastTurnCompleted: raw.lastTurnCompleted } : {}),
  }
}

function normalizeSubagentCapacity(raw: unknown): DstSubagentCapacity | undefined {
  if (!isRecord(raw)) return undefined
  const running = finiteNonNegativeInteger(raw.running)
  const limit = finiteNonNegativeInteger(raw.limit)
  if (running === undefined || limit === undefined || limit <= 0) return undefined
  return { running, limit }
}

/**
 * Normalize one untrusted `dst/subagents` reply into bounded child rows and catalog
 * diagnostics. Every display string is control/bidi-stripped and width-bounded; timing,
 * token and capacity figures are clamped to non-negative integers.
 */
export function normalizeDstSubagentSnapshot(raw: unknown): DstSubagentSnapshot {
  const record = isRecord(raw) ? raw : {}
  const rawRows: unknown[] = Array.isArray(raw)
    ? raw
    : Array.isArray(record.descendants) ? record.descendants : []
  const rows: DstSubagentSnapshotRow[] = []
  const diagnostics: DstSubagentDiagnostic[] = []
  let truncated = finiteNonNegativeInteger(record.truncated)
  for (const rawRow of rawRows) {
    if (rows.length + diagnostics.length >= MAX_SUBAGENT_SNAPSHOT_ROWS) {
      truncated = (truncated ?? 0) + 1
      continue
    }
    if (!isRecord(rawRow)) continue
    const id = cleanSubagentText(rawRow.id, 160)
    if (id.length === 0) continue
    const parentId = cleanSubagentText(rawRow.parentId, 160)
    const depth = finiteNonNegativeInteger(rawRow.depth)
    const path = cleanSubagentText(rawRow.path, 240)
    if (rawRow.kind === 'diagnostic') {
      const rawReason = typeof rawRow.reason === 'string' ? rawRow.reason : ''
      const reason = rawReason === 'corrupt' || rawReason === 'unsupported' || rawReason === 'unavailable'
        ? rawReason
        : 'unavailable'
      const name = path || cleanSubagentText(rawRow.name, 160) || id
      diagnostics.push({
        kind: 'diagnostic',
        id,
        ...(parentId.length === 0 ? {} : { parentId }),
        ...(depth === undefined ? {} : { depth }),
        ...(path.length === 0 ? {} : { path }),
        name,
        reason,
      })
      continue
    }
    const name = cleanSubagentText(rawRow.name, 160)
    const label = cleanSubagentText(rawRow.label, 160)
    const mode = cleanSubagentText(rawRow.mode, 32)
    const provider = cleanSubagentText(rawRow.provider, 64)
    const rawStatus = normalizeSubagentStatus(rawRow.status)
    const status: DstSubagentStatus = rawStatus ?? (mode === 'external' ? 'external' : 'inactive')
    const timing = normalizeSubagentTiming(rawRow.timing)
    const tokens = normalizeSubagentTokens(rawRow.tokens)
    const capacity = normalizeSubagentCapacity(rawRow.capacity)
    const activity = rawRow.activity === 'running' || rawRow.activity === 'inactive' ? rawRow.activity : undefined
    rows.push({
      kind: 'child',
      id,
      ...(parentId.length === 0 ? {} : { parentId }),
      ...(depth === undefined ? {} : { depth }),
      ...(path.length === 0 ? {} : { path }),
      ...(name.length === 0 ? {} : { name }),
      ...(label.length === 0 ? {} : { label }),
      ...(mode.length === 0 ? {} : { mode }),
      ...(provider.length === 0 ? {} : { provider }),
      status,
      ...(activity === undefined ? {} : { activity }),
      ...(rawRow.hasChildren === true ? { hasChildren: true } : {}),
      ...(typeof rawRow.local === 'boolean' ? { local: rawRow.local } : {}),
      ...(timing === undefined ? {} : { timing }),
      ...(tokens === undefined ? {} : { tokens }),
      ...(capacity === undefined ? {} : { capacity }),
    })
  }
  const capacity = normalizeSubagentCapacity(record.capacity)
  const sessionId = typeof record.sessionId === 'string' && record.sessionId.length > 0
    ? cleanSubagentText(record.sessionId, 160)
    : undefined
  return {
    rows,
    diagnostics,
    ...(sessionId === undefined ? {} : { sessionId }),
    ...(capacity === undefined ? {} : { capacity }),
    ...(truncated === undefined || truncated === 0 ? {} : { truncated }),
  }
}

/**
 * Merge authoritative `dst/subagents` snapshot rows with live progress entries. Snapshot
 * metadata/status is authoritative for listed children, while an already-live row keeps
 * its steps/round/startedAt/latest text/terminal outcome so a refresh never blanks live
 * activity. Live-only rows absent from a bounded snapshot are preserved.
 */
export function mergeDstSubagentSnapshot(
  rows: readonly DstSubagentSnapshotRow[],
  live: Record<string, DstSubagentProgress>,
  capacity?: DstSubagentCapacity,
): Record<string, DstSubagentProgress> {
  const next: Record<string, DstSubagentProgress> = { ...live }
  for (const row of rows) {
    if (row.kind === 'diagnostic') continue
    const id = typeof row.id === 'string' ? row.id : ''
    if (id.length === 0) continue
    const previous = live[id]
    const snapshotStatus = row.status ?? previous?.status ?? 'inactive'
    const status: DstSubagentStatus = snapshotStatus === 'inactive'
      && previous !== undefined
      && (previous.status === 'done' || previous.status === 'error')
      ? previous.status
      : snapshotStatus
    const provider = row.provider ?? previous?.provider
    const path = row.path ?? previous?.path
    const name = row.name ?? previous?.name
    const label = row.label ?? previous?.label
    const parentSessionId = row.parentId ?? previous?.parentSessionId
    const depth = row.depth ?? previous?.depth
    const mode = row.mode ?? previous?.mode
    const local = row.local ?? previous?.local
    const elapsedMs = row.timing?.elapsedMs ?? previous?.elapsedMs
    const lastTurnCompleted = row.timing?.lastTurnCompleted ?? previous?.lastTurnCompleted
    const tokens = row.tokens ?? previous?.tokens
    const rowCapacity = capacity ?? row.capacity ?? previous?.capacity
    const startedAt = previous?.startedAt
      ?? (row.timing?.activeSince !== undefined ? row.timing.activeSince : 0)
    const terminal = status !== 'running' && status !== 'idle' && status !== 'external'
    const durationMs = previous?.durationMs ?? (terminal ? elapsedMs : undefined)
    next[id] = {
      childId: id,
      targetSessionId: previous?.targetSessionId ?? id,
      runId: previous?.runId ?? id,
      ...(provider === undefined ? {} : { provider }),
      ...(path === undefined ? {} : { path }),
      ...(name === undefined ? {} : { name }),
      ...(label === undefined ? {} : { label }),
      ...(parentSessionId === undefined ? {} : { parentSessionId }),
      ...(depth === undefined ? {} : { depth }),
      ...(mode === undefined ? {} : { mode }),
      ...(local === undefined ? {} : { local }),
      status,
      ...(previous?.stopReason === undefined ? {} : { stopReason: previous.stopReason }),
      steps: previous?.steps ?? [],
      round: previous?.round ?? 0,
      startedAt,
      ...(durationMs === undefined ? {} : { durationMs }),
      ...(previous?.latestText === undefined ? {} : { latestText: previous.latestText }),
      ...(lastTurnCompleted === undefined ? {} : { lastTurnCompleted }),
      ...(tokens === undefined ? {} : { tokens }),
      ...(elapsedMs === undefined ? {} : { elapsedMs }),
      ...(rowCapacity === undefined ? {} : { capacity: rowCapacity }),
    }
  }
  return boundRecentSubagents(next) ?? next
}

/** Prune finished/inactive rows beyond the recent cap while always keeping live rows. */
function boundRecentSubagents(
  subagents: Record<string, DstSubagentProgress>,
): Record<string, DstSubagentProgress> | undefined {
  const entries = Object.entries(subagents)
  const finished = entries.filter(([, entry]) => entry.status !== 'running' && entry.status !== 'idle')
  if (finished.length <= MAX_RECENT_DST_SUBAGENTS) return undefined
  const ranked = [...finished].sort((left, right) => {
    const leftStarted = typeof left[1].startedAt === 'number' && Number.isFinite(left[1].startedAt) && left[1].startedAt > 0
      ? left[1].startedAt : undefined
    const rightStarted = typeof right[1].startedAt === 'number' && Number.isFinite(right[1].startedAt) && right[1].startedAt > 0
      ? right[1].startedAt : undefined
    if (leftStarted !== rightStarted) {
      if (leftStarted === undefined) return 1
      if (rightStarted === undefined) return -1
      return rightStarted - leftStarted
    }
    return subagentOrderKey(left[1]).localeCompare(subagentOrderKey(right[1]))
      || left[0].localeCompare(right[0])
  })
  const kept = new Set(ranked.slice(0, MAX_RECENT_DST_SUBAGENTS).map(([id]) => id))
  const next: Record<string, DstSubagentProgress> = {}
  for (const [id, entry] of entries) {
    if (entry.status === 'running' || entry.status === 'idle' || kept.has(id)) next[id] = entry
  }
  return next
}

/** A fresh, empty DST state: no plan, no goal, no todos, no subagents. */
export function emptyDstState(): DstState {
  return { planActive: false, todos: [], subagents: {} }
}

function isRecord(value: unknown): value is Record<string, any> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** The DST state carried by a session state, or an empty one when it has none yet. */
export function dstState(state: { profileState?: unknown } | undefined): DstState {
  const raw = state?.profileState
  if (!isRecord(raw)) return emptyDstState()
  return {
    planActive: raw.planActive === true,
    ...(isRecord(raw.goal) ? { goal: raw.goal as DstGoal } : {}),
    todos: Array.isArray(raw.todos) ? raw.todos as DstTodo[] : [],
    ...(typeof raw.todosCollapsed === 'boolean' ? { todosCollapsed: raw.todosCollapsed } : {}),
    ...(typeof raw.todosStale === 'boolean' ? { todosStale: raw.todosStale } : {}),
    subagents: isRecord(raw.subagents) ? raw.subagents as Record<string, DstSubagentProgress> : {},
    ...(Array.isArray(raw.userSkills) ? { userSkills: raw.userSkills as ContextSkill[] } : {}),
    ...(typeof raw.skillsSessionId === 'string' ? { skillsSessionId: raw.skillsSessionId } : {}),
    ...(raw.timeline !== undefined
      ? (() => {
          const timeline = normalizeDstTimelineState(raw.timeline)
          return timeline === undefined ? {} : { timeline }
        })()
      : {}),
  }
}

function sameGoal(left: DstGoal | undefined, right: DstGoal | undefined): boolean {
  if (left === right) return true
  if (left === undefined || right === undefined) return false
  return left.id === right.id
    && left.objective === right.objective
    && left.status === right.status
    && left.roundsStarted === right.roundsStarted
    && left.maxRounds === right.maxRounds
    && left.blockedReason === right.blockedReason
}

function sameTodos(left: readonly DstTodo[], right: readonly DstTodo[]): boolean {
  if (left.length !== right.length) return false
  return left.every((todo, index) => todo.content === right[index]?.content && todo.status === right[index]?.status)
}

function sameSubagent(left: DstSubagentProgress | undefined, right: DstSubagentProgress): boolean {
  if (left === undefined) return false
  if (dstSubagentTarget(left) !== dstSubagentTarget(right)) return false
  if (left.provider !== right.provider || left.name !== right.name || left.label !== right.label
    || left.path !== right.path || left.parentSessionId !== right.parentSessionId || left.depth !== right.depth
    || left.mode !== right.mode || left.local !== right.local) return false
  if (left.runId !== right.runId || left.status !== right.status || left.round !== right.round) return false
  if (left.stopReason !== right.stopReason || left.durationMs !== right.durationMs) return false
  if (left.latestText !== right.latestText || left.lastTurnCompleted !== right.lastTurnCompleted
    || left.elapsedMs !== right.elapsedMs || left.startedAt !== right.startedAt) return false
  if (left.tokens?.uncachedInputTokens !== right.tokens?.uncachedInputTokens
    || left.tokens?.outputTokens !== right.tokens?.outputTokens
    || left.tokens?.cacheReadTokens !== right.tokens?.cacheReadTokens
    || left.tokens?.cacheWriteTokens !== right.tokens?.cacheWriteTokens
    || left.tokens?.total !== right.tokens?.total) return false
  if (left.capacity?.running !== right.capacity?.running || left.capacity?.limit !== right.capacity?.limit) return false
  if (left.steps.length !== right.steps.length) return false
  return left.steps.every((step, index) => {
    const other = right.steps[index]
    return other !== undefined && step.text === other.text && step.tool === other.tool && step.args === other.args
      && step.failed === other.failed
  })
}

/**
 * A status a goal's `operation` names, when the event's own snapshot does not.
 *
 * The real `@deepseek-ai/dsh-goal` snapshot carries `phase` on every mutation, so the
 * reported value wins whenever it is there; the operation is the fallback for a legacy
 * log that only sent `{ operation, roundsStarted }`. A completion is spelled `complete`
 * the way the current runner words it; a log that wrote `completed` stays that too, and
 * both are treated as finished.
 */
function goalStatusFor(operation: string, reported: string | undefined, previous: string | undefined): string {
  switch (operation) {
    case 'resume': return 'active'
    case 'pause': return 'paused'
    case 'block': return 'blocked'
    case 'complete': return reported ?? 'complete'
    case 'create':
    case 'edit': return reported ?? previous ?? 'active'
    default: return reported ?? previous ?? 'active'
  }
}

/** A goal phase that is over: neither of these belongs in the footer any more. */
export function goalIsFinished(status: string): boolean {
  return status === 'complete' || status === 'completed' || status === 'cleared'
}

/** The validated todo list from a `todo/write` payload (a whole-list snapshot). */
export function normalizeTodos(raw: unknown): DstTodo[] {
  if (!Array.isArray(raw)) return []
  const todos: DstTodo[] = []
  for (const entry of raw) {
    if (!isRecord(entry)) continue
    const content = typeof entry.content === 'string' ? entry.content.replace(/\s+/g, ' ').trim() : ''
    if (content.length === 0) continue
    const status: DstTodoStatus = entry.status === 'completed'
      ? 'completed'
      : entry.status === 'in_progress' ? 'in_progress' : 'pending'
    todos.push({ content, status })
  }
  return todos
}

/**
 * Fold one raw session event into the profile's state.
 *
 * `plan/mode` sets plan mode, `goal/change` creates, edits, pauses, resumes, completes,
 * blocks or clears the goal, `todo/write` replaces the checklist (whole-list last-wins)
 * and clears its stale flag, `turn/start` marks the last checklist stale so a finished
 * list stops lingering in the next turn, and `turn/end` bounds retained finished subagent
 * rows (keeping all live rows). Live events and the replayed log of a resumed session go
 * through the same code, so a resumed session shows the same plan, goal and todo list the
 * live one did.
 */
export function applyDstSessionEvent(
  event: { type?: string; data?: Record<string, any> } | undefined,
  host: ProfileNotificationHost,
  _options: { replaying?: boolean } = {},
): void {
  const type = typeof event?.type === 'string' ? event.type : ''
  // Every session event reaches this hook, and most of them (`step/start`, `tool/call`,
  // stream chunks, ordinary messages) say nothing about the profile's projections: reject
  // them before touching the state at all.
  if (type !== 'plan/mode' && type !== 'goal/change' && type !== 'todo/write' && type !== 'turn/start'
    && type !== 'turn/end' && type !== 'user/message') return
  const data = isRecord(event?.data) ? event.data : {}
  if (type === 'user/message') {
    // The runner advances a goal's round counter by admitting one goal-sourced user
    // message per round (`data.source = { kind: 'goal', goalId, revision, round }`).
    // Every other message is rejected on the source alone, before any state is built.
    const source = isRecord(data.source) ? data.source : undefined
    if (source?.kind !== 'goal') return
    if (typeof source.round !== 'number' || !Number.isFinite(source.round)) return
    const current = dstState(host.state)
    const goal = current.goal
    if (goal === undefined) return
    // A message for a goal this session is not showing (a stale or foreign round) must
    // not touch the badge; when either side carries no id there is nothing to compare.
    if (goal.id !== undefined && typeof source.goalId === 'string' && source.goalId.length > 0 && source.goalId !== goal.id) return
    const round = Math.max(0, Math.trunc(source.round))
    if (round <= goal.roundsStarted) return
    host.set({ profileState: { ...current, goal: { ...goal, roundsStarted: round } } })
    return
  }
  const current = dstState(host.state)
  switch (type) {
    case 'plan/mode': {
      const active = data.active === true
      if (active === current.planActive) return
      host.set({ profileState: { ...current, planActive: active } })
      return
    }
    case 'goal/change': {
      const operation = typeof data.operation === 'string' ? data.operation : ''
      if (operation === 'clear') {
        if (current.goal === undefined) return
        const { goal: _cleared, ...rest } = current
        host.set({ profileState: rest })
        return
      }
      const raw = isRecord(data.goal) ? data.goal : {}
      const objective = typeof raw.objective === 'string' && raw.objective.trim().length > 0
        ? raw.objective.trim()
        : current.goal?.objective
      // Nothing to show without an objective (a change event for a goal this session
      // never created).
      if (objective === undefined) return
      // The real runner writes `phase`; older logs wrote `status`. Either names where the
      // goal is, and the operation's own word is only the fallback.
      const reportedStatus = typeof raw.phase === 'string' && raw.phase.length > 0
        ? raw.phase
        : typeof raw.status === 'string' && raw.status.length > 0 ? raw.status : undefined
      const status = goalStatusFor(operation, reportedStatus, current.goal?.status)
      const roundsStarted = typeof data.roundsStarted === 'number' && Number.isFinite(data.roundsStarted)
        ? Math.max(0, Math.trunc(data.roundsStarted))
        : typeof raw.roundsStarted === 'number' && Number.isFinite(raw.roundsStarted)
          ? Math.max(0, Math.trunc(raw.roundsStarted))
          : current.goal?.roundsStarted ?? 0
      // An edit that does not restate the round budget keeps the one already set. The
      // runner calls the budget `maxGoalRounds`; older logs called it `maxRounds`.
      const reportedRounds = typeof raw.maxGoalRounds === 'number' && Number.isFinite(raw.maxGoalRounds)
        ? raw.maxGoalRounds
        : typeof raw.maxRounds === 'number' && Number.isFinite(raw.maxRounds) ? raw.maxRounds : undefined
      const maxRounds = reportedRounds === undefined ? current.goal?.maxRounds : Math.max(0, Math.trunc(reportedRounds))
      const id = typeof raw.id === 'string' && raw.id.length > 0
        ? raw.id
        : current.goal?.id
      // A block carries `{ code, message }`; some logs wrote the reason as a plain string.
      const blocked = raw.blockedReason
      const blockedReason = typeof blocked === 'string' && blocked.trim().length > 0
        ? blocked.trim()
        : isRecord(blocked) && typeof blocked.message === 'string' && blocked.message.trim().length > 0
          ? blocked.message.trim()
          : status === 'blocked' ? current.goal?.blockedReason : undefined
      const goal: DstGoal = {
        ...(id === undefined ? {} : { id }),
        objective: objective.replace(/\s+/g, ' ').trim(),
        status,
        roundsStarted,
        ...(maxRounds === undefined ? {} : { maxRounds }),
        ...(blockedReason === undefined ? {} : { blockedReason }),
      }
      if (sameGoal(current.goal, goal)) return
      host.set({ profileState: { ...current, goal } })
      return
    }
    case 'todo/write': {
      const todos = normalizeTodos(data.todos)
      const unchanged = sameTodos(current.todos, todos)
      if (unchanged && current.todosStale !== true) return
      const { todosStale: _stale, ...rest } = current
      host.set({ profileState: { ...rest, todos } })
      return
    }
    case 'turn/start': {
      if (current.todos.length === 0 || current.todosStale === true) return
      host.set({ profileState: { ...current, todosStale: true } })
      return
    }
    case 'turn/end': {
      // Finished children remain visible across the turn boundary (bounded to the most
      // recent 50); live rows are always kept so a running lane keeps its steps.
      const subagents = boundRecentSubagents(current.subagents)
      if (subagents === undefined) return
      host.set({ profileState: { ...current, subagents } })
      return
    }
    default:
      return
  }
}

/** Whether a child tool event reports a failure: an explicit `failed`, an error status or a non-zero exit. */
function stepFailedFlag(params: Record<string, any>): boolean {
  if (params?.failed === true || params?.isError === true) return true
  if (typeof params?.status === 'string' && /^(error|failed)$/i.test(params.status)) return true
  return typeof params?.exitCode === 'number' && Number.isFinite(params.exitCode) && params.exitCode !== 0
}

/** One child's tool call as a bounded, one-line step row. */
function subagentStep(params: Record<string, any>): DstSubagentStep | undefined {
  const toolRaw = cleanSubagentText(params.tool, 40)
  const tool = toolRaw.length > 0 ? toolRaw : undefined
  const raw = cleanSubagentText(params.summary, SUBAGENT_ARGS_LIMIT)
  const args = raw.length > SUBAGENT_ARGS_LIMIT ? `${raw.slice(0, SUBAGENT_ARGS_LIMIT - 1)}…` : raw
  const text = tool === undefined ? args : args.length === 0 ? tool : `${tool} ${args}`
  if (text.length === 0) return undefined
  return {
    ...(tool === undefined ? {} : { tool }),
    ...(args.length === 0 ? {} : { args }),
    ...(stepFailedFlag(params) ? { failed: true } : {}),
    text,
  }
}

type SubagentMetadata = Pick<
  DstSubagentProgress,
  'provider' | 'name' | 'label' | 'path' | 'parentSessionId' | 'depth' | 'mode' | 'local'
>

function subagentMetadata(params: Record<string, any>): SubagentMetadata {
  const out: SubagentMetadata = {}
  const provider = cleanSubagentText(params.provider, 64)
  if (provider.length > 0) out.provider = provider
  const path = cleanSubagentText(params.path, 240)
  if (path.length > 0) out.path = path
  const name = cleanSubagentText(params.name, 160)
  if (name.length > 0) out.name = name
  const label = cleanSubagentText(params.label, 160)
  if (label.length > 0) out.label = label
  const parentSessionId = cleanSubagentText(params.parentSessionId, 160)
  if (parentSessionId.length > 0) out.parentSessionId = parentSessionId
  const depth = finiteNonNegativeInteger(params.depth)
  if (depth !== undefined) out.depth = depth
  const mode = cleanSubagentText(params.mode, 32)
  if (mode.length > 0) out.mode = mode
  if (typeof params.local === 'boolean') out.local = params.local
  return out
}

/**
 * Apply one `dsh-tui/subagent-progress` notification: the child's start/step/tool/end
 * lifecycle folded into `DstState.subagents`.
 *
 * Returns true for its own channel (whatever the payload) and false for anything else,
 * so the core's dispatch never second-guesses the profile.
 */
export function applyDstNotification(
  method: string,
  params: Record<string, any>,
  host: ProfileNotificationHost,
): boolean {
  if (method === BRIDGE_TIMELINE_NOTIFICATION) {
    const snapshot = host.state
    const rawSessionId = typeof params?.sessionId === 'string' ? params.sessionId : snapshot.sessionId
    if (rawSessionId !== snapshot.sessionId) return true
    if (!snapshot.bridgeMethods.includes(BRIDGE_METHODS.timelineState)) return true
    const summary = normalizeTimelineSummary(params)
    if (summary === undefined) return true
    const current = dstState(snapshot)
    const next: DstTimelineState = {
      ...summary,
      sessionId: snapshot.sessionId,
      available: true,
    }
    if (sameTimelineState(current.timeline, next)) return true
    host.set({ profileState: { ...current, timeline: next } })
    return true
  }
  if (method !== 'dsh-tui/subagent-progress') return false
  const childId = typeof params?.childId === 'string' ? params.childId : ''
  if (childId.length === 0) return true
  const phase = typeof params.phase === 'string' ? params.phase : ''
  // A running `/btw` card receives its child tool steps on the same channel, keyed by its
  // `btwId` (`childId`). Update the card directly instead of opening a subagent lane.
  const btw = host.state.items.find((item): item is Extract<Item, { kind: 'btw' }> => item.kind === 'btw' && item.btwId === childId)
  if (btw !== undefined) {
    if (phase === 'tool') {
      const step = subagentStep(params)
      if (step !== undefined && btw.steps[btw.steps.length - 1] !== step.text) {
        const steps = [...btw.steps, step.text]
        while (steps.length > 6) steps.shift()
        host.set({
          items: host.state.items.map(item => item === btw ? { ...btw, steps } : item),
        })
      }
    }
    return true
  }
  const current = dstState(host.state)
  const previous = current.subagents[childId]
  const metadata = subagentMetadata(params)
  // Only a `start` opens a lane: a step, tool or end for a child this session never saw
  // start belongs to a run it is not following, and inventing a lane for it would leave
  // an entry nothing ever retires.
  if (previous === undefined && phase !== 'start') return true
  const base = previous ?? {
    childId,
    targetSessionId: typeof params.targetSessionId === 'string' && params.targetSessionId.length > 0
      ? params.targetSessionId
      : childId,
    runId: typeof params.runId === 'string' ? params.runId : childId,
    status: 'running' as const,
    steps: [],
    round: 0,
    startedAt: Date.now(),
  }
  let next: DstSubagentProgress
  switch (phase) {
    case 'start': {
      const incomingRunId = typeof params.runId === 'string' && params.runId.length > 0
        ? params.runId
        : (previous?.runId ?? childId)
      const sameRun = previous !== undefined && previous.runId === incomingRunId
      const started: DstSubagentProgress = {
        ...base,
        ...metadata,
        childId,
        targetSessionId: typeof params.targetSessionId === 'string' && params.targetSessionId.length > 0
          ? params.targetSessionId
          : (previous?.targetSessionId ?? childId),
        runId: incomingRunId,
        status: 'running',
        steps: sameRun && previous !== undefined ? previous.steps : [],
        round: sameRun && previous !== undefined ? previous.round : 0,
        startedAt: sameRun && previous !== undefined ? previous.startedAt : Date.now(),
      }
      if (!sameRun) {
        delete started.stopReason
        delete started.durationMs
        delete started.latestText
        delete started.lastTurnCompleted
        delete started.elapsedMs
      }
      next = started
      break
    }
    case 'catalog': {
      next = {
        ...base,
        ...metadata,
        childId,
        targetSessionId: typeof params.targetSessionId === 'string' && params.targetSessionId.length > 0
          ? params.targetSessionId
          : base.targetSessionId,
        runId: base.runId,
        status: base.status,
      }
      break
    }
    case 'status': {
      const status = params.status === 'running' || params.status === 'idle' ? params.status : undefined
      if (status === undefined) return true
      next = {
        ...base,
        ...metadata,
        status,
      }
      break
    }
    case 'message': {
      const text = cleanSubagentText(params.text ?? params.summary, 160)
      if (text.length === 0) return true
      next = {
        ...base,
        ...metadata,
        status: base.status,
        latestText: text,
      }
      break
    }
    case 'step':
      next = { ...base, ...metadata, status: 'running', round: base.round + 1 }
      break
    case 'tool': {
      const step = subagentStep(params)
      if (step === undefined) return true
      const steps = [...base.steps, step]
      while (steps.length > SUBAGENT_STEP_LIMIT) steps.shift()
      next = { ...base, ...metadata, status: 'running', steps }
      break
    }
    case 'tool-end': {
      // A child tool call's outcome: a failure marks the newest step of that tool (or the
      // newest step at all) so the lane can show its red cross and pin it in the compact
      // tail instead of letting it elide away (v0.5.4). A success changes nothing.
      if (!stepFailedFlag(params)) return true
      const tool = typeof params.tool === 'string' && params.tool.length > 0 ? params.tool : undefined
      let target = -1
      for (let index = base.steps.length - 1; index >= 0; index -= 1) {
        const candidate = base.steps[index]
        if (candidate !== undefined && (tool === undefined || candidate.tool === tool)) { target = index; break }
      }
      if (target < 0) return true
      const steps = base.steps.map((step, index) => (index === target ? { ...step, failed: true } : step))
      next = { ...base, ...metadata, status: base.status, steps }
      break
    }
    case 'end': {
      const stopReason = typeof params.stopReason === 'string' && params.stopReason.length > 0 ? params.stopReason : undefined
      const failed = stopReason !== undefined && /error|fail|timeout|abort/i.test(stopReason)
      const durationMs = typeof params.durationMs === 'number' && Number.isFinite(params.durationMs)
        ? Math.max(0, Math.trunc(params.durationMs))
        : Math.max(0, Date.now() - base.startedAt)
      next = {
        ...base,
        ...metadata,
        status: failed ? 'error' : 'done',
        ...(stopReason === undefined ? {} : { stopReason }),
        durationMs,
        ...(typeof params.lastAssistantText === 'string' && params.lastAssistantText.length > 0
          ? { latestText: cleanSubagentText(params.lastAssistantText, 400) }
          : {}),
      }
      break
    }
    default:
      return true
  }
  if (sameSubagent(previous, next)) return true
  host.set({ profileState: { ...current, subagents: { ...current.subagents, [childId]: next } } })
  return true
}

function clearDstTimeline(host: ProfileNotificationHost): void {
  const current = dstState(host.state)
  if (current.timeline === undefined) return
  const { timeline: _timeline, ...rest } = current
  host.set({ profileState: rest })
}

/**
 * Load or clear the DST timeline summary for the active session.
 *
 * Called from `onSessionReady` (initial attach, resume/fork/rewind) and again whenever the
 * bridge's capability set changes, so enabling or disabling `@deepseek-ai/dsh-timeline`
 * live through `/plugins` HMR refreshes or clears the progress strip immediately. A
 * late reply for a replaced session is discarded.
 */
export async function refreshDstTimeline(host: ProfileNotificationHost): Promise<void> {
  const snapshot = host.state
  if (!snapshot.bridgeMethods.includes(BRIDGE_METHODS.timelineState)) {
    clearDstTimeline(host)
    return
  }
  const sessionId = snapshot.sessionId
  if (sessionId.length === 0) return
  let raw: unknown
  try {
    raw = await host.request(BRIDGE_METHODS.timelineState, { sessionId, detail: 'summary' })
  } catch {
    return
  }
  const live = host.state
  if (live.sessionId !== sessionId) return
  if (!live.bridgeMethods.includes(BRIDGE_METHODS.timelineState)) {
    clearDstTimeline(host)
    return
  }
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw) || (raw as Record<string, unknown>).available === false) {
    clearDstTimeline(host)
    return
  }
  const summary = normalizeTimelineSummary(raw)
  if (summary === undefined) return
  const current = dstState(live)
  const next: DstTimelineState = {
    ...summary,
    sessionId,
    available: true,
  }
  if (sameTimelineState(current.timeline, next)) return
  host.set({ profileState: { ...current, timeline: next } })
}

/** Ask a read-only side question off the live session without touching the main transcript. */
export async function askDstBtw(host: ProfileNotificationHost, question: string): Promise<void> {
  await askBtwWith(host, question, {
    method: 'dst/btw',
    missingCapabilityNotice: 'btw needs the dsh-tui bridge in this profile',
  })
}

/** Cancel running `/btw` side questions on a DSH-base profile. */
export async function cancelDstBtw(host: ProfileNotificationHost): Promise<boolean> {
  return cancelBtwWith(host, 'dst/btw-cancel', 'btw cancel needs the dsh-tui bridge in this profile')
}
