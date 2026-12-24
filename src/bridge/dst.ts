/**
 * The DSH-base bridge surface: the subagent progress stream.
 *
 * `@deepseek-ai/dsh-subagent` provides a `subagents` Cordis service that emits
 * `subagent/start` and `subagent/end` for each child run it launches, and each child
 * session emits the ordinary `session/event`s (`step/start`, `tool/call`, ...) under its
 * own session id. This module folds that into one normalized `dsh-tui/subagent-progress`
 * stream, so the TUI can draw a live lane for a running `subagent` tool call without
 * knowing anything about the service.
 *
 * Kept apart from `./plugin.ts` (and free of any dsh import) so it can be tested
 * against a fake Cordis context: the plugin hands in its own `ctx` and only wires the
 * subscription when the `subagents` service is actually mounted. A profile that does not
 * mount it (Flare) gets no listener and no advertised channel.
 */

/** One normalized subagent-progress event, as the TUI's DST profile consumes it. */
export interface SubagentProgressEvent {
  /** The session the `subagent` tool call belongs to (the parent). */
  sessionId: string
  /** The child session's id (`SubagentRunInfo.id`). */
  childId: string
  /** The runner's run id (`SubagentRunInfo.runId`). */
  runId: string
  /** The subagent provider/agent name, when the runner reported one. */
  provider?: string
  phase: 'start' | 'step' | 'tool' | 'end'
  /** `phase: 'tool'` — the tool the child called. */
  tool?: string
  /** `phase: 'tool'` — its arguments on one compact line. */
  summary?: string
  /** `phase: 'end'` — why the run stopped. */
  stopReason?: string
  /** `phase: 'end'` — how long the child ran. */
  durationMs?: number
}

/** Characters kept of a subagent tool call's argument summary. */
const ARG_SUMMARY_LIMIT = 120

/** A child run this column is following: everything the end event needs to report. */
interface ChildRun {
  parentSessionId: string
  runId: string
  provider?: string
  startedAt: number
}

/**
 * Resolve a Cordis service without tripping its inject guard when it is absent. Mirrors
 * the bridge's own probe: `ctx.get` inside a try/catch first, then a guarded property
 * read.
 */
function serviceOf(ctx: any, name: string): any {
  try {
    const value = ctx?.get?.(name)
    if (value !== undefined) return value
  } catch { /* fall through */ }
  try {
    return ctx?.[name]
  } catch {
    return undefined
  }
}

/** Whether this profile mounts the `subagents` service the stream relays. */
export function hasSubagentsService(ctx: any): boolean {
  return serviceOf(ctx, 'subagents') !== undefined
}

/**
 * Register one listener and answer a disposer, whichever way this Cordis build reports
 * cleanup: most return a disposer from `ctx.on`, older ones expect `ctx.off`.
 */
function listen(ctx: any, event: string, handler: (...args: any[]) => void): () => void {
  const dispose = ctx.on(event, handler)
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
  const emit = (event: SubagentProgressEvent): void => {
    try { listener(event) } catch { /* a listener failure never breaks the run */ }
  }
  const startOf = (info: any): { childId: string; parentSessionId: string; runId?: string; provider?: string } | undefined => {
    if (info === null || typeof info !== 'object') return undefined
    const childId = typeof info.id === 'string' ? info.id : ''
    const parentSessionId = typeof info.parentSessionId === 'string' ? info.parentSessionId : ''
    if (childId.length === 0 || parentSessionId.length === 0) return undefined
    const runId = typeof info.runId === 'string' && info.runId.length > 0 ? info.runId : undefined
    const provider = typeof info.provider === 'string' && info.provider.length > 0 ? info.provider : undefined
    return { childId, parentSessionId, ...(runId === undefined ? {} : { runId }), ...(provider === undefined ? {} : { provider }) }
  }
  const offStart = listen(ctx, 'subagent/start', (info: any) => {
    const started = startOf(info)
    if (started === undefined) return
    const runId = started.runId ?? started.childId
    children.set(started.childId, {
      parentSessionId: started.parentSessionId,
      runId,
      ...(started.provider === undefined ? {} : { provider: started.provider }),
      startedAt: Date.now(),
    })
    emit({
      sessionId: started.parentSessionId,
      childId: started.childId,
      runId,
      ...(started.provider === undefined ? {} : { provider: started.provider }),
      phase: 'start',
    })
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
    if (parentSessionId === undefined) return
    const runId = typeof info.runId === 'string' && info.runId.length > 0 ? info.runId : (run?.runId ?? childId)
    const provider = typeof info.provider === 'string' && info.provider.length > 0 ? info.provider : run?.provider
    const stopReason = typeof info.stopReason === 'string' ? info.stopReason : undefined
    emit({
      sessionId: parentSessionId,
      childId,
      runId,
      ...(provider === undefined ? {} : { provider }),
      phase: 'end',
      ...(stopReason === undefined ? {} : { stopReason }),
      durationMs: run === undefined ? 0 : Math.max(0, Date.now() - run.startedAt),
    })
  })
  const offEvent = listen(ctx, 'session/event', (session: any, event: any) => {
    const childId = typeof session?.id === 'string' ? session.id : ''
    const run = children.get(childId)
    if (run === undefined) return
    const type = typeof event?.type === 'string' ? event.type : ''
    if (type === 'tool/call') {
      const data = event?.data ?? {}
      const tool = typeof data.name === 'string' && data.name.length > 0 ? data.name : 'tool'
      const summary = compactOneLineArgs(data.arguments)
      emit({
        sessionId: run.parentSessionId,
        childId,
        runId: run.runId,
        ...(run.provider === undefined ? {} : { provider: run.provider }),
        phase: 'tool',
        tool,
        summary,
      })
    } else if (type === 'step/start') {
      emit({
        sessionId: run.parentSessionId,
        childId,
        runId: run.runId,
        ...(run.provider === undefined ? {} : { provider: run.provider }),
        phase: 'step',
      })
    }
  })
  return () => {
    offStart()
    offEnd()
    offEvent()
    children.clear()
  }
}
