/**
 * Flare state handling: the worker-progress and trunk-draft notifications, the durable
 * `plugin:flare/worker` records folded out of the session log, plus the `/btw` and
 * `flare/allow-session` actions.
 *
 * Everything here works on `ProfileNotificationHost` (the core's session-state
 * surface) instead of reaching into the controller, so the core carries no Flare
 * progress or `/btw` logic of its own.
 */
import type { Item, TrunkDraft, WorkerActivity, WorkerProgress } from '../../core/session.js'
import type { ProfileNotificationHost } from '../types.js'
import { flareWorkerResult } from './tools.js'

/** Steps retained for a running worker's rolling activity view (tool calls, newest last). */
const WORKER_ROLL_LIMIT = 24
/**
 * Characters kept of a running worker's live reasoning. The activity line only
 * needs the model's `**Title**` line or its first line, both of which sit at the
 * head, so the tail can be dropped.
 */
const WORKER_REASONING_LIMIT = 400
/**
 * Code points kept of a running worker's trailing reasoning preview. The tail is a
 * window that replaces the previous one on every snapshot (never appended to), so the
 * expanded thinking preview always shows the newest reasoning and never splits a
 * surrogate pair.
 */
const WORKER_REASONING_TAIL_LIMIT = 512

/** The last `maxChars` code points of `text` — never a lone surrogate. */
function tailCodePoints(text: string, maxChars: number): string {
  if (text.length === 0) return ''
  const points = Array.from(text)
  if (points.length <= maxChars) return text
  return points.slice(points.length - maxChars).join('')
}

/** Split a raw shell output chunk into trimmed, clipped, non-empty lines. */
function outputLinesFrom(text: string): string[] {
  const lines: string[] = []
  for (const raw of text.replace(/\r/g, '').split('\n')) {
    const line = raw.replace(/\s+$/, '')
    if (line.length === 0) continue
    lines.push(line.length > 200 ? `${line.slice(0, 199)}…` : line)
  }
  return lines
}

/**
 * Append one progress step to the worker's rolling activity view.
 * The roll holds steps only (tool calls and nudges); shell output lives in the
 * `output` ring, so a chatty shell call can never push tool calls out of the
 * lane's window.
 */
function appendWorkerActivity(
  previous: readonly WorkerActivity[] | undefined,
  step: string | undefined,
  tool?: string,
  args?: string,
): WorkerActivity[] {
  const roll = previous === undefined ? [] : [...previous]
  if (step !== undefined && step.length > 0) {
    const last = roll[roll.length - 1]
    if (last === undefined || last.kind !== 'step' || last.text !== step) {
      roll.push({
        kind: 'step',
        text: step,
        ...(tool === undefined ? {} : { tool }),
        ...(args === undefined ? {} : { args }),
      })
    }
  }
  while (roll.length > WORKER_ROLL_LIMIT) roll.shift()
  return roll
}

/**
 * Apply one `dsh-tui/worker-progress` event: coalesce the worker's steps, shell
 * output, tool roll and reasoning into `state.workerProgress`, or into the `/btw`
 * card the event's callId names.
 */
export function applyWorkerProgress(host: ProfileNotificationHost, p: Record<string, any>): void {
  const phase = typeof p.phase === 'string' ? p.phase : ''
  // A batch-level notice (a modify batch that settled with no sibling awaiting it):
  // no worker lane owns it, so it lands in the transcript as a notice.
  if (phase === 'notice') {
    const message = typeof p.message === 'string' ? p.message.replace(/\s+/g, ' ').trim() : ''
    if (message.length > 0) {
      const level = p.level === 'err' ? 'err' : p.level === 'dim' ? 'dim' : 'warn'
      host.addNotice(message, level)
    }
    return
  }
  const callId = typeof p.callId === 'string' ? p.callId : ''
  if (callId.length === 0) return
  const kind = typeof p.kind === 'string' ? p.kind : 'worker'
  const round = typeof p.round === 'number' && Number.isFinite(p.round) ? Math.max(0, Math.trunc(p.round)) : 0
  let step: string | undefined
  // The tool call a step came from, kept separate from its display text so the lane
  // can render it with the main-thread tool-call format (`headerSpans`).
  let stepTool: string | undefined
  let stepArgs: string | undefined
  if (phase === 'tool') {
    const tool = typeof p.tool === 'string' && p.tool.length > 0 ? p.tool : 'tool'
    const summary = typeof p.summary === 'string' ? p.summary.replace(/\s+/g, ' ').trim() : ''
    step = summary.length > 0 ? `${tool} ${summary}` : tool
    stepTool = tool
    stepArgs = summary
  } else if (phase === 'nudge') {
    const message = typeof p.message === 'string' ? p.message.replace(/\s+/g, ' ').trim() : ''
    // A nudge is only a step when it carries real text: a missing message — or an
    // interpolated `undefined` from an older bridge — would read as `nudge: undefined`.
    if (message.length > 0 && message !== 'undefined' && message !== 'null') step = `nudge: ${message}`
  } else if (phase === 'round') {
    step = `round ${round}`
  }
  const clipped = step !== undefined && step.length > 0
    ? (step.length > 120 ? `${step.slice(0, 119)}…` : step)
    : undefined
  // The worker's reasoning streams as throttled `reasoning` deltas; the activity line
  // shows its title/first line. Answer text is not relayed by the worker at all.
  const reasoningDelta = phase === 'reasoning' && typeof p.text === 'string' ? p.text : ''
  const clearsReasoning = phase === 'round' || phase === 'tool' || phase === 'nudge' || phase === 'start'
  // The thinking phase is explicit: the worker opens it with the first reasoning delta,
  // refreshes a trailing window while that reasoning streams (each snapshot replaces the
  // previous one), and clears it the moment a tool call starts, a tool result lands, or
  // the run finishes or is cancelled. Any phase other than `thinking` — or a coalesced
  // `reasoning` flush from the very stream that opened the phase — therefore also ends it
  // here, so a worker that died mid-thought can never leave a live preview.
  const thinkingEvent = phase === 'thinking'
  const thinkingActive = thinkingEvent && p.thinking === true
  const tailSource = thinkingEvent && typeof p.reasoningTail === 'string' ? p.reasoningTail : ''
  const reasoningTail = thinkingActive && tailSource.length > 0
    ? tailCodePoints(tailSource, WORKER_REASONING_TAIL_LIMIT)
    : ''
  const freshOutput = phase === 'output' ? outputLinesFrom(typeof p.text === 'string' ? p.text : '') : []
  const outputLines = (previous: string[]): string[] => {
    if (phase === 'tool' || phase === 'round') return []
    if (phase !== 'output') return previous
    const next = [...previous, ...freshOutput]
    while (next.length > 12) next.shift()
    return next
  }
  const items = host.state.items
  const btw = items.find((item): item is Extract<Item, { kind: 'btw' }> => item.kind === 'btw' && item.btwId === callId)
  if (btw !== undefined) {
    const steps = [...btw.steps]
    if (clipped !== undefined && steps[steps.length - 1] !== clipped) {
      steps.push(clipped)
      while (steps.length > 6) steps.shift()
    }
    const shellOutput = outputLines(btw.shellOutput ?? [])
    const previousOutput = btw.shellOutput ?? []
    const outputChanged = shellOutput.length !== previousOutput.length || shellOutput.some((line, index) => line !== previousOutput[index])
    if (clipped !== undefined || outputChanged) {
      host.set({
        items: host.state.items.map(item => item === btw ? { ...btw, steps, shellOutput } : item),
      })
    }
    return
  }
  const previous = host.state.workerProgress?.[callId]
  const steps = previous === undefined ? [] : [...previous.steps]
  if (clipped !== undefined) {
    if (steps[steps.length - 1] !== clipped) steps.push(clipped)
    while (steps.length > 12) steps.shift()
  }
  const output = outputLines(previous?.output ?? [])
  const roll = appendWorkerActivity(previous?.roll, clipped, stepTool, stepArgs)
  const priorReasoning = previous?.reasoning
  let reasoning: string | undefined = clearsReasoning ? undefined : priorReasoning
  if (reasoningDelta.length > 0) {
    const text = (priorReasoning ?? '') + reasoningDelta
    reasoning = text.length > WORKER_REASONING_LIMIT ? text.slice(0, WORKER_REASONING_LIMIT) : text
  }
  // A coalesced `reasoning` flush (120 ms / 512 chars) rides inside the thinking phase the
  // worker opened with its `phase: 'thinking'` snapshots, so it must not wipe the live
  // preview the expanded lane is rendering. Every other non-`thinking` phase — `start`,
  // `round`, `tool`, `nudge`, `output`, and the explicit `thinking: false` clear that closes
  // the phase on finish or cancellation — ends it and drops both fields.
  const preservesThinking = phase === 'reasoning'
  const keptThinking = preservesThinking && previous?.thinking === true
  const keptTail = preservesThinking && typeof previous?.reasoningTail === 'string' ? previous.reasoningTail : ''
  const nextThinking = thinkingActive || keptThinking
  const nextTail = reasoningTail.length > 0 ? reasoningTail : keptTail
  const next: WorkerProgress = {
    kind, phase, round, steps,
    ...(typeof p.tool === 'string' && p.tool.length > 0 ? { tool: p.tool } : {}),
    ...(typeof p.summary === 'string' && p.summary.length > 0 ? { summary: p.summary } : {}),
    ...(typeof p.message === 'string' && p.message.length > 0 ? { message: p.message } : {}),
    ...(output.length > 0 ? { output } : {}),
    ...(roll.length > 0 ? { roll } : {}),
    ...(reasoning === undefined || reasoning.length === 0 ? {} : { reasoning }),
    // Rebuilt on every event: a `thinking` snapshot sets them, a `reasoning` flush keeps
    // the phase alive, and any other phase clears both.
    ...(nextThinking ? { thinking: true } : {}),
    ...(nextTail.length === 0 ? {} : { reasoningTail: nextTail }),
  }
  host.set({ workerProgress: { ...(host.state.workerProgress ?? {}), [callId]: next } })
}

/**
 * Apply one `dsh-tui/trunk-progress` event: the Flare adapter's draft text/reasoning
 * before the official buffered chunks land. Ignored once real stream deltas arrived.
 */
export function applyTrunkProgress(host: ProfileNotificationHost, p: Record<string, any>): void {
  const type = typeof p.type === 'string' ? p.type : ''
  const attemptId = typeof p.attemptId === 'string' ? p.attemptId : ''
  if (type === 'start') {
    if (host.state.draft !== undefined) host.set({ draft: undefined })
    return
  }
  if (type !== 'text-delta' && type !== 'reasoning-delta') return
  if (host.state.live.text.length > 0 || host.state.live.reasoning.length > 0) return
  const text = typeof p.text === 'string' ? p.text : ''
  if (text.length === 0) return
  const previous = host.state.draft
  const base = previous !== undefined && previous.attemptId === attemptId
    ? previous
    : { attemptId, text: '', reasoning: '', startedAt: Date.now() }
  const draft: TrunkDraft = type === 'text-delta'
    ? { ...base, text: base.text + text }
    : { ...base, reasoning: base.reasoning + text }
  host.set({ draft })
}

/** Ask a read-only side question off the live trunk without touching the main transcript. */
export async function askBtw(host: ProfileNotificationHost, question: string): Promise<void> {
  const clean = question.trim()
  if (clean.length === 0) {
    host.addNotice('Usage: /btw <question>', 'dim')
    return
  }
  if (!host.state.bridgeMethods.includes('flare/btw')) {
    host.addNotice('btw needs the flare provider and bridge in this profile', 'warn')
    return
  }
  const sessionId = host.state.sessionId
  const itemId = host.nextItemId()
  const btwId = `btw-${itemId}`
  const startedAt = Date.now()
  host.append({ id: itemId, kind: 'btw', btwId, question: clean, status: 'running', steps: [], startedAt })
  try {
    const result = await host.request('flare/btw', {
      sessionId, question: clean, callId: btwId,
    }) as { output?: unknown }
    if (host.state.sessionId !== sessionId) return
    const output = typeof result?.output === 'string' ? result.output : ''
    const parsed = flareWorkerResult('scout', output)
    const status = parsed?.success === true ? 'done' : 'error'
    const durationMs = Math.max(0, Date.now() - startedAt)
    // A card that is still `cancelling` takes the answer: the worker finished
    // before the bridge could stop it, so the completion wins the race.
    host.set({
      items: host.state.items.map(item => item.id === itemId && item.kind === 'btw'
        ? (item.status === 'cancelled' ? item : { ...item, status, output, durationMs })
        : item),
    })
  } catch (error) {
    if (host.state.sessionId !== sessionId) return
    const message = error instanceof Error ? error.message : String(error)
    const durationMs = Math.max(0, Date.now() - startedAt)
    // `btw cancelled` is the expected rejection of a cancel that is still being
    // acknowledged — the card stays `cancelling` and `cancelBtw` finishes it.
    host.set({
      items: host.state.items.map(item => item.id === itemId && item.kind === 'btw'
        ? (item.status === 'cancelled' || item.status === 'cancelling'
            ? item
            : { ...item, status: 'error', output: `btw failed: ${message}`, durationMs })
        : item),
    })
  }
}

/**
 * Cancel running `/btw` side questions (flare-code: Esc). Returns true when a card
 * was actually cancelled. The cards go `cancelling` while the bridge is asked —
 * the worker keeps running until it acknowledges — so a failed request leaves
 * them running and a completion that arrives first still wins.
 */
export async function cancelBtw(host: ProfileNotificationHost): Promise<boolean> {
  const running = host.state.items.filter((item): item is Extract<Item, { kind: 'btw' }> => item.kind === 'btw' && item.status === 'running')
  if (running.length === 0) return false
  if (!host.state.bridgeMethods.includes('flare/btw-cancel')) {
    host.addNotice('btw cancel needs the flare provider and bridge in this profile', 'warn')
    return false
  }
  const sessionId = host.state.sessionId
  const ids = new Set(running.map(item => item.btwId))
  const setStatus = (from: 'running' | 'cancelling', to: 'running' | 'cancelling' | 'cancelled'): number => {
    const now = Date.now()
    let changed = 0
    host.set({
      items: host.state.items.map(item => {
        if (item.kind !== 'btw' || !ids.has(item.btwId) || item.status !== from) return item
        changed += 1
        return to === 'cancelled'
          ? { ...item, status: 'cancelled', durationMs: Math.max(0, now - item.startedAt) }
          : { ...item, status: to }
      }),
    })
    return changed
  }
  setStatus('running', 'cancelling')
  let cancelled = 0
  try {
    const result = await host.request('flare/btw-cancel', { sessionId }) as { cancelled?: unknown }
    cancelled = typeof result?.cancelled === 'number' && Number.isFinite(result.cancelled)
      ? Math.max(0, Math.trunc(result.cancelled))
      : 0
  } catch (error) {
    // The request never reached a worker: nothing was stopped, so put the cards back.
    setStatus('cancelling', 'running')
    host.addNotice(`btw cancel failed: ${error instanceof Error ? error.message : String(error)}`, 'err')
    return false
  }
  if (cancelled === 0) {
    // No run was in flight any more — it finished first. Its answer is what the
    // card should show, so let the completion land instead of forcing `cancelled`.
    setStatus('cancelling', 'running')
    host.addNotice('btw cancel: nothing was running', 'dim')
    return false
  }
  return setStatus('cancelling', 'cancelled') > 0
}

/**
 * Grant a Flare worker action for the rest of the session (the `Allow for session`
 * choice). The caller answers the request that was on screen afterwards, so a
 * request that arrived while the grant was in flight is untouched.
 */
export async function grantFlareSession(host: ProfileNotificationHost): Promise<void> {
  if (!host.state.bridgeMethods.includes('flare/allow-session')) return
  try {
    await host.request('flare/allow-session', { sessionId: host.state.sessionId })
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    host.addNotice(`allow session failed: ${message}`, 'warn')
  }
}

// ---- durable worker records (`plugin:flare/worker`) --------------------------------------------------------------

/** The plugin record type Flare's bridge writes into a DSH session log, one per worker run. */
export const FLARE_WORKER_RECORD_TYPE = 'plugin:flare/worker'

/** How a worker run ended, as the record stores it. */
export type FlareWorkerOutcome = 'succeeded' | 'failed' | 'round-limit' | 'loop-detected' | 'cancelled'

/** One recorded worker step: a tool call, or a loop-guard nudge. */
export type FlareWorkerStep =
  | { round: number; kind: 'tool'; tool: string; summary?: string }
  | { round: number; kind: 'nudge'; message: string }

/** A `modify` worker's changed files, grouped by what happened to each. */
export interface FlareWorkerFilesChanged {
  created: string[]
  modified: string[]
  deleted: string[]
}

/** One persisted worker record (`plugin:flare/worker`, version 1). */
export interface FlareWorkerRecord {
  version: 1
  callId: string
  kind: string
  task: string
  startedAt: number
  durationMs: number
  outcome: FlareWorkerOutcome
  rounds: number
  maxRounds?: number
  reason?: string
  steps: FlareWorkerStep[]
  stepsDropped?: number
  filesChanged?: FlareWorkerFilesChanged
  filesDropped?: number
  conflicts?: string[]
}

/** Everything the Flare profile keeps for one session. */
export interface FlareProfileState {
  /** Worker records by the tool call id (or the `/btw` card id) that produced them. */
  workerRecords: Record<string, FlareWorkerRecord>
}

const WORKER_OUTCOMES: ReadonlySet<string> = new Set(['succeeded', 'failed', 'round-limit', 'loop-detected', 'cancelled'])
/** Bounds the mirror the writer in `plugins/flare/src/worker-log.js` enforces. */
const RECORD_TASK_CHARS = 500
const RECORD_REASON_CHARS = 240
const RECORD_STEP_CHARS = 160
const RECORD_TOOL_CHARS = 64
const RECORD_STEPS = 64
const RECORD_FILES = 64
const RECORD_PATH_CHARS = 240

function isRecord(value: unknown): value is Record<string, any> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** Whitespace collapsed to one line and clipped: every rendered field stays a single row. */
function oneLine(value: unknown, maxChars: number): string {
  const text = typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : ''
  return text.length <= maxChars ? text : `${text.slice(0, maxChars - 1)}…`
}

function nonNegativeInt(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? Math.max(0, Math.trunc(value)) : undefined
}

function positiveInt(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 1 ? Math.trunc(value) : undefined
}

/** A fresh, empty Flare state: no worker records yet. */
export function emptyFlareState(): FlareProfileState {
  return { workerRecords: {} }
}

/** The Flare state carried by a session state, or an empty one when it has none yet. */
export function flareState(source: { profileState?: unknown } | undefined): FlareProfileState {
  const raw = source?.profileState
  if (!isRecord(raw) || !isRecord(raw.workerRecords)) return emptyFlareState()
  return { workerRecords: raw.workerRecords as Record<string, FlareWorkerRecord> }
}

/** The persisted record for one worker call, when the session log carried one. */
export function flareWorkerRecordFor(profileState: unknown, callId: string): FlareWorkerRecord | undefined {
  if (callId.length === 0) return undefined
  const record = flareState({ profileState }).workerRecords[callId]
  return isRecord(record) ? record as FlareWorkerRecord : undefined
}

/** The recorded steps of a record, with anything malformed filtered out (never throws). */
function parseWorkerSteps(raw: unknown): FlareWorkerStep[] {
  if (!Array.isArray(raw)) return []
  const steps: FlareWorkerStep[] = []
  for (const entry of raw) {
    if (steps.length >= RECORD_STEPS) break
    if (!isRecord(entry)) continue
    const round = nonNegativeInt(entry.round) ?? 0
    if (entry.kind === 'tool') {
      const tool = oneLine(entry.tool, RECORD_TOOL_CHARS)
      if (tool.length === 0) continue
      const summary = oneLine(entry.summary, RECORD_STEP_CHARS)
      steps.push({ round, kind: 'tool', tool, ...(summary.length === 0 ? {} : { summary }) })
      continue
    }
    if (entry.kind === 'nudge') {
      const message = oneLine(entry.message, RECORD_STEP_CHARS)
      // A verdict without text would render as `nudge: undefined` — never keep one.
      if (message.length === 0 || message === 'undefined' || message === 'null') continue
      steps.push({ round, kind: 'nudge', message })
    }
  }
  return steps
}

/** The record's changed-file buckets, re-capped at the writer's limit. */
function parseFilesChanged(raw: unknown): { filesChanged?: FlareWorkerFilesChanged; filesDropped?: number } {
  if (!isRecord(raw)) return {}
  const buckets: FlareWorkerFilesChanged = { created: [], modified: [], deleted: [] }
  let kept = 0
  let overflow = 0
  for (const key of ['created', 'modified', 'deleted'] as const) {
    for (const entry of Array.isArray(raw[key]) ? raw[key] : []) {
      const rel = oneLine(entry, RECORD_PATH_CHARS)
      if (rel.length === 0) continue
      if (kept >= RECORD_FILES) { overflow += 1; continue }
      buckets[key].push(rel)
      kept += 1
    }
  }
  if (kept === 0) return {}
  return { filesChanged: buckets, ...(overflow > 0 ? { filesDropped: overflow } : {}) }
}

function parseConflicts(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined
  const out: string[] = []
  for (const entry of raw) {
    const rel = oneLine(entry, RECORD_PATH_CHARS)
    if (rel.length > 0 && !out.includes(rel)) out.push(rel)
  }
  return out.length > 0 ? out : undefined
}

/**
 * Validate one raw `plugin:flare/worker` payload.
 *
 * A record read from a session log was written by whatever Flare build ran there, so
 * every field is re-checked: a record that does not carry the essentials (version 1,
 * a callId, a kind, a known outcome, finite timestamps/rounds) is dropped rather than
 * rendered, and everything optional is clipped to the writer's own bounds. Never throws.
 */
export function parseFlareWorkerRecord(raw: unknown): FlareWorkerRecord | undefined {
  if (!isRecord(raw)) return undefined
  if (raw.version !== 1) return undefined
  const callId = oneLine(raw.callId, 200)
  if (callId.length === 0) return undefined
  const kind = oneLine(raw.kind, 32)
  if (kind.length === 0) return undefined
  if (typeof raw.outcome !== 'string' || !WORKER_OUTCOMES.has(raw.outcome)) return undefined
  const outcome = raw.outcome as FlareWorkerOutcome
  const startedAt = nonNegativeInt(raw.startedAt)
  const durationMs = nonNegativeInt(raw.durationMs)
  const rounds = nonNegativeInt(raw.rounds)
  if (startedAt === undefined || durationMs === undefined || rounds === undefined) return undefined
  const maxRounds = positiveInt(raw.maxRounds)
  const reason = oneLine(raw.reason, RECORD_REASON_CHARS)
  const stepsDropped = positiveInt(raw.stepsDropped)
  const files = parseFilesChanged(raw.filesChanged)
  const filesDropped = (nonNegativeInt(raw.filesDropped) ?? 0) + (files.filesDropped ?? 0)
  const conflicts = parseConflicts(raw.conflicts)
  return {
    version: 1,
    callId,
    kind,
    task: oneLine(raw.task, RECORD_TASK_CHARS),
    startedAt,
    durationMs,
    outcome,
    rounds,
    ...(maxRounds === undefined ? {} : { maxRounds }),
    ...(reason.length === 0 ? {} : { reason }),
    steps: parseWorkerSteps(raw.steps),
    ...(stepsDropped === undefined ? {} : { stepsDropped }),
    ...(files.filesChanged === undefined ? {} : { filesChanged: files.filesChanged }),
    ...(filesDropped > 0 ? { filesDropped } : {}),
    ...(conflicts === undefined ? {} : { conflicts }),
  }
}

/** Whether two records say exactly the same thing, so a replayed event changes nothing. */
function sameWorkerRecord(left: FlareWorkerRecord, right: FlareWorkerRecord): boolean {
  return left === right || JSON.stringify(left) === JSON.stringify(right)
}

/**
 * Fold one raw session event into the Flare state: a `plugin:flare/worker` record is
 * kept by its callId, so a finished worker lane can render the rounds, outcome and
 * trace it recorded even after the session was resumed, forked or rewound. Every other
 * event (and any malformed record) is ignored without touching the state.
 */
export function applyFlareSessionEvent(
  event: { type?: string; data?: Record<string, any> } | undefined,
  host: ProfileNotificationHost,
): void {
  if (event?.type !== FLARE_WORKER_RECORD_TYPE) return
  const record = parseFlareWorkerRecord(event.data)
  if (record === undefined) return
  const current = flareState(host.state)
  const previous = current.workerRecords[record.callId]
  if (previous !== undefined && sameWorkerRecord(previous, record)) return
  host.set({
    profileState: {
      ...current,
      workerRecords: { ...current.workerRecords, [record.callId]: record },
    },
  })
}

/** Drop the Flare projections: the session that produced them is gone. */
export function resetFlareState(host: ProfileNotificationHost): void {
  if (host.state.profileState !== undefined) host.set({ profileState: undefined })
}
