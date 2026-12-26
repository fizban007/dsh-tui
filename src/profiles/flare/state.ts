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
import { cancelBtwWith, settleRejectedBtw } from '../btw.js'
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
 * lane's window. A tool call carries the worker's `toolId` so its later
 * `tool-done` event can attach the call's duration and exit status to the row.
 *
 * @returns the new roll and whether a row was appended (a repeated identical step
 *   is not)
 */
function appendWorkerActivity(
  previous: readonly WorkerActivity[] | undefined,
  step: string | undefined,
  tool?: string,
  args?: string,
  toolId?: number,
  startedAt?: number,
): { roll: WorkerActivity[]; appended: boolean } {
  const roll = previous === undefined ? [] : [...previous]
  let appended = false
  if (step !== undefined && step.length > 0) {
    const last = roll[roll.length - 1]
    if (last === undefined || last.kind !== 'step' || last.text !== step) {
      roll.push({
        kind: 'step',
        text: step,
        ...(tool === undefined ? {} : { tool }),
        ...(args === undefined ? {} : { args }),
        ...(toolId === undefined ? {} : { toolId }),
        ...(startedAt === undefined ? {} : { startedAt }),
      })
      appended = true
    }
  }
  while (roll.length > WORKER_ROLL_LIMIT) roll.shift()
  return { roll, appended }
}

/**
 * Attach one finished tool call's outcome to the activity row its `tool` event created.
 *
 * The worker reports a call in two events: `phase: 'tool'` opens the row (carrying its
 * `toolId`, tool name and argument summary) and `phase: 'tool-done'` closes it with the
 * call's duration, shell exit status and failure flag (v0.5.4). The completion event never
 * pushes a row of its own: it updates the row that carries the same `toolId` (or, for a
 * worker that reports no ids, the newest row for the same tool with no outcome yet) in
 * place, so the roll keeps one row per call and a lane can swap its spinner for `✓`/`✗`.
 *
 * @param previous the roll as it stands
 * @param done the `tool-done` event's outcome fields
 * @returns the updated roll, or `undefined` when no row matched (nothing to change)
 */
function finalizeWorkerActivity(
  previous: readonly WorkerActivity[] | undefined,
  done: { toolId?: number; tool?: string; durationMs?: number; exitCode?: number; isError?: boolean },
): WorkerActivity[] | undefined {
  if (previous === undefined || previous.length === 0) return undefined
  let index = -1
  if (done.toolId !== undefined) {
    for (let at = previous.length - 1; at >= 0; at -= 1) {
      if (previous[at]?.toolId === done.toolId) { index = at; break }
    }
  }
  if (index === -1 && done.toolId === undefined && done.tool !== undefined) {
    for (let at = previous.length - 1; at >= 0; at -= 1) {
      const entry = previous[at]
      if (entry?.tool === done.tool && entry.durationMs === undefined && entry.exitCode === undefined) {
        index = at
        break
      }
    }
  }
  if (index === -1) return undefined
  const current = previous[index]!
  const next: WorkerActivity = {
    ...current,
    ...(done.durationMs === undefined ? {} : { durationMs: done.durationMs }),
    ...(done.exitCode === undefined ? {} : { exitCode: done.exitCode }),
    ...(done.isError === true ? { isError: true } : {}),
  }
  const roll = [...previous]
  roll[index] = next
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
  /** The worker's own id for a tool call, so its `tool-done` event can update its row. */
  let stepToolId: number | undefined
  /** When the call this event opens began, so a pending row can count elapsed time (v0.5.4). */
  let stepStartedAt: number | undefined
  // The wall-clock start the worker stamped on its `start`/`tool` events: the run's start
  // and the current call's start, so a running lane animates its elapsed time while it
  // waits on a tool call instead of sitting frozen until the `tool-done` duration lands.
  const eventStartedAt = nonNegativeInt(p.startedAt)
  if (phase === 'tool') {
    const tool = typeof p.tool === 'string' && p.tool.length > 0 ? p.tool : 'tool'
    const summary = typeof p.summary === 'string' ? p.summary.replace(/\s+/g, ' ').trim() : ''
    step = summary.length > 0 ? `${tool} ${summary}` : tool
    stepTool = tool
    stepArgs = summary
    stepToolId = nonNegativeInt(p.toolId)
    stepStartedAt = eventStartedAt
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
  // `tool-done` closes a call its `tool` event opened: it carries the call's duration,
  // shell exit status and failure flag, and ends the thinking preview the same way a
  // finished tool result does (v0.5.4).
  const toolDone = phase === 'tool-done'
  const clearsReasoning = phase === 'round' || phase === 'tool' || phase === 'nudge' || phase === 'start' || toolDone
  // The thinking phase is explicit: the worker opens it with the first reasoning delta and
  // refreshes a trailing window while that reasoning streams (each snapshot replaces the
  // previous one). Any phase other than `thinking` — or a coalesced `reasoning` flush from
  // the very stream that opened the phase — ends the live flag, so a worker that died
  // mid-thought can never leave a live preview; the window itself is kept below.
  const thinkingEvent = phase === 'thinking'
  const thinkingActive = thinkingEvent && p.thinking === true
  const tailSource = thinkingEvent && typeof p.reasoningTail === 'string' ? p.reasoningTail : ''
  const reasoningTail = thinkingActive && tailSource.length > 0
    ? tailCodePoints(tailSource, WORKER_REASONING_TAIL_LIMIT)
    : ''
  const freshOutput = phase === 'output' ? outputLinesFrom(typeof p.text === 'string' ? p.text : '') : []
  const outputLines = (previous: string[]): string[] => {
    if (phase === 'tool' || phase === 'round' || toolDone) return []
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
  const appendedRoll = appendWorkerActivity(previous?.roll, clipped, stepTool, stepArgs, stepToolId, stepStartedAt)
  // A `tool-done` event closes the row its `tool` event opened: the same row gains the
  // call's duration, shell exit status and failure flag, and no second row is pushed.
  const doneToolId = toolDone ? nonNegativeInt(p.toolId) : undefined
  const finalizedRoll = toolDone
    ? finalizeWorkerActivity(appendedRoll.roll, {
        ...(doneToolId === undefined ? {} : { toolId: doneToolId }),
        ...(typeof p.tool === 'string' && p.tool.length > 0 ? { tool: p.tool } : {}),
        ...(measurementInt(p.durationMs) === undefined ? {} : { durationMs: measurementInt(p.durationMs) }),
        ...(measurementInt(p.exitCode) === undefined ? {} : { exitCode: measurementInt(p.exitCode) }),
        isError: p.isError === true,
      })
    : undefined
  const roll = finalizedRoll ?? appendedRoll.roll
  // Every activity ever appended to the roll, including the ones the bounded ring has
  // trimmed, so a lane can name how many earlier rows it is eliding (`… N earlier row(s)`).
  const rollTotal = (previous?.rollTotal ?? previous?.roll?.length ?? 0) + (appendedRoll.appended ? 1 : 0)
  // The overlayfs marker rides the worker's `start` event and stays for the run.
  const overlayfs = p.overlayfs === true || previous?.overlayfs === true
  const priorReasoning = previous?.reasoning
  let reasoning: string | undefined = clearsReasoning ? undefined : priorReasoning
  if (reasoningDelta.length > 0) {
    const text = (priorReasoning ?? '') + reasoningDelta
    reasoning = text.length > WORKER_REASONING_LIMIT ? text.slice(0, WORKER_REASONING_LIMIT) : text
  }
  // `thinking` is the live flag: a coalesced `reasoning` flush (120 ms / 512 chars) rides
  // inside the phase the worker opened with its `phase: 'thinking'` snapshots, so it keeps
  // the flag, and every other non-`thinking` phase — `start`, `round`, `tool`, `nudge`,
  // `output`, and the explicit `thinking: false` clear that closes the phase on finish or
  // cancellation — ends it.
  //
  // `reasoningTail` is the worker run's last known trailing window, and it outlives the
  // thinking phase: a running lane reserves a fixed-height thinking preview, so the last
  // thought stays on the entry (shown dimmed) while the worker executes a tool call
  // instead of blanking the row and shifting the transcript below it.
  const preservesThinking = phase === 'reasoning'
  const keptThinking = preservesThinking && previous?.thinking === true
  const keptTail = typeof previous?.reasoningTail === 'string' ? previous.reasoningTail : ''
  const nextThinking = thinkingActive || keptThinking
  const nextTail = reasoningTail.length > 0 ? reasoningTail : keptTail
  // Wall-clock starts for the live elapsed counter: the run's start sticks for the run,
  // and the current call's start rides the `tool` event until that call is done (or a new
  // round opens), so a lane draws a ticking `12s` while a call runs.
  const nextStartedAt = previous?.startedAt ?? eventStartedAt
  const nextToolStartedAt = phase === 'tool'
    ? eventStartedAt ?? previous?.toolStartedAt
    : (toolDone || phase === 'round' || phase === 'start' ? undefined : previous?.toolStartedAt)
  const next: WorkerProgress = {
    kind, phase, round, steps,
    ...(nextStartedAt === undefined ? {} : { startedAt: nextStartedAt }),
    ...(nextToolStartedAt === undefined ? {} : { toolStartedAt: nextToolStartedAt }),
    ...(typeof p.tool === 'string' && p.tool.length > 0 ? { tool: p.tool } : {}),
    ...(typeof p.summary === 'string' && p.summary.length > 0 ? { summary: p.summary } : {}),
    ...(typeof p.message === 'string' && p.message.length > 0 ? { message: p.message } : {}),
    ...(output.length > 0 ? { output } : {}),
    ...(roll.length > 0 ? { roll } : {}),
    ...(rollTotal > 0 ? { rollTotal } : {}),
    ...(overlayfs ? { overlayfs: true } : {}),
    ...(reasoning === undefined || reasoning.length === 0 ? {} : { reasoning }),
    // `thinking` is the live flag (a `thinking` snapshot sets it, a `reasoning` flush keeps
    // it, everything else clears it); `reasoningTail` is the run's last known window and
    // survives the phase boundaries so a fixed-height preview has a thought to show.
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
    // The rejection is the run's real end: `btw cancelled` settles the card as `cancelled`
    // and any other failure as `error`, even while a cancel is in flight (`cancelling`). A
    // card left cancelling would be moved back to `running` by the cancel RPC's
    // `{ cancelled: 0 }`, and stay running with no request behind it.
    host.set({
      items: host.state.items.map(item => item.id === itemId && item.kind === 'btw'
        ? settleRejectedBtw(item, message, durationMs)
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
  return cancelBtwWith(host, 'flare/btw-cancel', 'btw cancel needs the flare provider and bridge in this profile')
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
    // Remember the grant in the session's Flare state: the footer badge then shows the
    // bypassed screening (`perm <preset>+unsafe`) for the rest of the session.
    const current = flareState(host.state)
    if (current.sessionUnsafeGrant !== true) host.set({ profileState: { ...current, sessionUnsafeGrant: true } })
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

/**
 * One recorded worker step: a tool call, or a loop-guard nudge.
 *
 * A tool call may carry how long it took (`durationMs`), the shell exit status it had
 * (`exitCode`), and whether it failed (`isError`) — facts the worker reports in its
 * `tool-done` progress event and the log writer copies onto the step (v0.5.4). Older
 * records written before that simply omit them.
 */
export type FlareWorkerStep =
  | {
      round: number
      kind: 'tool'
      tool: string
      summary?: string
      durationMs?: number
      exitCode?: number
      isError?: boolean
    }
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
  /** How many text pins the worker returned (`finish(... pins)`), when it returned any. */
  pins?: number
  /** How many image pins the worker returned (`finish(... image_pins)`), when any. */
  imagePins?: number
}

/** Everything the Flare profile keeps for one session. */
export interface FlareProfileState {
  /** Worker records by the tool call id (or the `/btw` card id) that produced them. */
  workerRecords: Record<string, FlareWorkerRecord>
  /**
   * Whether this session was granted `Allow for session` (`flare/allow-session`): SystemOne
   * screening is bypassed for every flagged worker action of the session. The footer badge
   * shows it (`perm <preset>+unsafe`) so a bypassed session is never mistaken for a screened
   * one. Cleared with the rest of the session's Flare state when the session is replaced.
   */
  sessionUnsafeGrant?: boolean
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

/**
 * A measurement that is kept only when it is a real non-negative number: a duration or an
 * exit status (v0.5.4). Unlike {@link nonNegativeInt} a negative value is dropped rather
 * than clamped to zero — `0ms` would be a claim the record never supported.
 */
function measurementInt(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.trunc(value) : undefined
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
  if (!isRecord(raw)) return emptyFlareState()
  return {
    workerRecords: isRecord(raw.workerRecords) ? raw.workerRecords as Record<string, FlareWorkerRecord> : {},
    ...(raw.sessionUnsafeGrant === true ? { sessionUnsafeGrant: true } : {}),
  }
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
      // Per-call outcome facts (v0.5.4): kept only when the record carried valid values —
      // a non-negative duration, an exit status, and `isError` when it is literally true.
      const durationMs = measurementInt(entry.durationMs)
      const exitCode = measurementInt(entry.exitCode)
      const isError = entry.isError === true
      steps.push({
        round,
        kind: 'tool',
        tool,
        ...(summary.length === 0 ? {} : { summary }),
        ...(durationMs === undefined ? {} : { durationMs }),
        ...(exitCode === undefined ? {} : { exitCode }),
        ...(isError ? { isError: true } : {}),
      })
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
  // Pin counts the worker reported (v0.5.4): a positive count is kept, zero/absent omitted.
  const pins = positiveInt(raw.pins)
  const imagePins = positiveInt(raw.imagePins)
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
    ...(pins === undefined ? {} : { pins }),
    ...(imagePins === undefined ? {} : { imagePins }),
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
  if (event?.type === 'approval/policy' || event?.type === 'permission/preset') {
    const clearsGrant = event.type === 'approval/policy'
      ? event.data?.policy === 'ask'
      : event.data?.preset !== 'danger-full-access'
    if (!clearsGrant) return
    const current = flareState(host.state)
    if (current.sessionUnsafeGrant !== true) return
    const next = { ...current }
    delete next.sessionUnsafeGrant
    host.set({ profileState: next })
    return
  }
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
