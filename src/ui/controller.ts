import { randomUUID } from 'node:crypto'
import { appendFileSync } from 'node:fs'
import type { Connection, ConnectionExit } from '../dsh/connection.js'
import { environmentSecretValues, redactSecrets } from '../core/redact.js'
import { dshProcessEnv } from '../dsh/spawn.js'
import { VERSION } from '../version.js'
import { cleanToolOutput, diffsFromMeta, flareWorkerResult, textFromBlocks, type FileDiff } from '../core/tools.js'
import { turnOutcomeFromReason, type ProgramTurnOutcome } from '../core/programStatus.js'
import { COMPACTION_NOTICE, countTurnEnds, replayEvents } from '../core/replay.js'
import { availableNativeCommands } from '../dsh/profile.js'
import {
  captureBaselineCheckpoint,
  captureFailureFor,
  captureTurnCheckpoint,
  checkpointMissReason,
  isGitWorkTree,
  loadCheckpoints,
  pruneCheckpoints,
  restoreGitTree,
  saveCheckpoint,
  saveRewindState,
  snapshotWorkingTree,
  type CheckpointResult,
  type TurnCheckpoint,
} from '../state/checkpoints.js'
import { reasoningTitle, type Span } from './lines.js'
import type { ModelRoute, SessionSummary } from '../types.js'

export type ApprovalOutcome = 'allowed-once' | 'rejected' | 'cancelled'
export type ThinkingMode = 'titles' | 'full' | 'off'
export const BRIDGE_PROTOCOL_VERSION = 1
export { VERSION }

/**
 * Events requested per `session/history` page. A resume walks the pages back to the
 * start of the log, so this is a round-trip size, not a depth limit.
 */
const REPLAY_PAGE_SIZE = 5_000
/**
 * Safety cap on pages walked for one resume: a bridge that never reports the start
 * of the log must not hang startup. Reaching it is noted as truncated replay.
 */
const REPLAY_MAX_PAGES = 200

/** Steps retained for a running worker's rolling activity view (tool calls, newest last). */
const WORKER_ROLL_LIMIT = 24
/**
 * Characters kept of a running worker's live reasoning. The activity line only
 * needs the model's `**Title**` line or its first line, both of which sit at the
 * head, so the tail can be dropped.
 */
const WORKER_REASONING_LIMIT = 400

/**
 * Opt-in diagnostic: append one raw `dsh-tui/worker-progress` notification verbatim
 * (every field, nothing filtered or reshaped) as an NDJSON line to the file named by
 * `DSH_TUI_WORKER_TRACE`. Off unless that variable is set, and a trace failure never
 * disturbs the session.
 */
function traceWorkerProgress(payload: unknown): void {
  const path = process.env.DSH_TUI_WORKER_TRACE
  if (path === undefined || path.trim().length === 0) return
  try {
    appendFileSync(path.trim(), `${JSON.stringify(payload)}\n`, 'utf8')
  } catch {
    /* a trace failure never interrupts a turn */
  }
}

/** Whether two model routes name the same provider, model and reasoning effort. */
function sameRoute(left: ModelRoute, right: ModelRoute): boolean {
  return left.provider === right.provider
    && left.model === right.model
    && (left.reasoningEffort ?? null) === (right.reasoningEffort ?? null)
}

/**
 * The first eight characters of a session id, the form notices and flashes use to name
 * a session (`/new`, `/fork`, `/rewind`). A fork's child id is the only thing that tells
 * it apart from the parent — the two share a transcript and usually a title.
 */
export function shortSessionId(sessionId: string): string {
  return sessionId.slice(0, 8)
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

export type Item =
  | { id: number; kind: 'banner'; target: string; profile?: string; model: string; effort?: string; provider: string; cwd: string; version: string }
  | { id: number; kind: 'user'; text: string }
  | { id: number; kind: 'command'; text: string }
  | { id: number; kind: 'info'; lines: Span[][] }
  | { id: number; kind: 'assistant'; text: string }
  | { id: number; kind: 'reasoning'; title: string; body: string; text: string }
  | { id: number; kind: 'tool-call'; callId: string; name: string; args: string; startedAt: number }
  | { id: number; kind: 'tool-result'; callId: string; name: string; status: 'ok' | 'error'; output: string; diffs?: FileDiff[]; durationMs?: number; errorText?: string }
  | { id: number; kind: 'turn-end'; outcome: string; reason?: string; durationMs?: number }
  | { id: number; kind: 'notice'; text: string; style: 'dim' | 'warn' | 'err' }
  | { id: number; kind: 'btw'; btwId: string; question: string; status: 'running' | 'cancelling' | 'done' | 'error' | 'cancelled'; steps: string[]; startedAt: number; output?: string; shellOutput?: string[]; durationMs?: number }

export interface LiveTool { id?: string; name: string; args: string }
export interface LiveState { reasoning: string; text: string; tools: Record<number, LiveTool> }

export interface Usage {
  inputTokens?: number
  outputTokens?: number
  cacheReadTokens?: number
  totalTokens?: number
}

export interface PendingApproval {
  /** Stable identity of this request: the host's `callId` when it sent one, else a counter id. */
  id: string
  /** The session the request is for (the host sends it); undefined on older servers. */
  sessionId?: string
  /** The tool call the request belongs to, when the host sent one. */
  callId?: string
  toolName: string
  reason?: string
  resolve: (result: { outcome: ApprovalOutcome }) => void
}

/** One entry of live worker activity — a tool/nudge step (older data may still carry shell output). */
export interface WorkerActivity {
  kind: 'step' | 'output'
  text: string
  /** Tool name when the step is a tool call (`phase: 'tool'`), so lanes can render it like a main-thread call. */
  tool?: string
  /** One-line argument summary the worker reported for that call. */
  args?: string
}

/** Live progress reported by a running flare scout/audit/modify worker. */
export interface WorkerProgress {
  kind: string
  phase: string
  round: number
  tool?: string
  summary?: string
  message?: string
  steps: string[]
  /** Recent live shell output lines for this worker's current shell call. */
  output?: string[]
  /** Recent progress steps in arrival order (the rolling view renders the tool calls among them). */
  roll?: WorkerActivity[]
  /**
   * The worker's live reasoning, coalesced in place for the activity line's "what
   * is it thinking" label. Cleared at every round/tool/nudge boundary, so it only
   * ever describes the step the worker is on right now.
   */
  reasoning?: string
}

export interface TrunkDraft {
  attemptId: string
  text: string
  reasoning: string
  startedAt: number
}

export interface CatalogModel {
  provider: string
  id: string
  name: string
  description?: string
}

export interface Catalog {
  providers: Array<{ id: string; name: string }>
  models: CatalogModel[]
}

export interface ModelDetails {
  provider: string
  id: string
  name: string
  contextWindow?: number
  reasoningEfforts: Array<{ id: string; name: string; description?: string }>
  defaultEffort?: string
}

export interface PresetInfo {
  id: string
  isDefault: boolean
  name?: string
  description?: string
  broken?: string
}

export interface PresetList {
  presets: PresetInfo[]
  defaultId?: string
  current?: string
}

export interface QuestionOption { label: string; description?: string }

export interface QuestionItem {
  id: string
  question: string
  detail?: string
  header?: string
  options?: QuestionOption[]
  multiSelect?: boolean
  intent?: Record<string, unknown>
}

export interface QuestionAnswer { id: string; selected: string[]; custom?: string }

export type QuestionResult = { answers: QuestionAnswer[] } | { cancelled: true }

export interface PendingQuestion {
  requestId?: string
  questions: QuestionItem[]
  resolve: (result: QuestionResult) => void
}

export interface ResumeInfo {
  sessionId: string
  title: string
  turns: number
  hiddenTurns: number
  replayed: boolean
}

/** What `/fork [name]` did: the forked session now active and the session it came from. */
export interface ForkInfo extends ResumeInfo {
  /** The session the fork was taken from (closed, but left intact on disk). */
  from: string
  /** The title the fork itself set (`/fork <name>`); absent when the child only inherited one. */
  forkTitle?: string
}

/** What `/rewind [n]` did: the forked session now active and the boundary it restored. */
export interface RewindInfo {
  /** The new session id (the forked child now active; the same session for `/rewind 0`). */
  sessionId: string
  title: string
  /** The session rewound from (left intact on disk, checkpoints included). */
  from: string
  /** Completed-turn boundary restored: the state after this turn. */
  turn: number
  /** How many turns were retracted (0 for `/rewind 0`, which restores the latest checkpoint). */
  turnsBack: number
  /** The inclusive event index the fork was cut at — absent for `/rewind 0` (no fork). */
  at?: number
  /** Whether the working tree was put back to the checkpoint's tree. */
  treeRestored: boolean
  /** Number of files written from the tree, when it was restored. */
  restoredFiles?: number
  /** Number of files removed (created after the target turn), when it was restored. */
  removedFiles?: number
}

export interface SessionState {
  sessionId: string
  target: string
  profile: string
  cwd: string
  title: string
  route: ModelRoute
  preset?: string
  status: 'idle' | 'running'
  inFlight: boolean
  items: Item[]
  live: LiveState
  /** Parent tool-call id -> latest progress from its running flare worker. */
  workerProgress?: Record<string, WorkerProgress>
  /** Live main-thread text/reasoning preview from the flare adapter before official chunks. */
  draft?: TrunkDraft
  /** OSC 7501 status left behind after a turn stops (done/error/idle/blocked). */
  programOutcome?: ProgramTurnOutcome | null
  hint: string
  usage?: Usage
  pendingApproval?: PendingApproval
  pendingQuestion?: PendingQuestion
  permissionPreset?: string
  thinking: ThinkingMode
  bridgeMethods: string[]
  contextWindow?: number
  runStartedAt?: number
  /** Wall-clock start of the current model step's stream; undefined once the step stops streaming. */
  streamStartedAt?: number
  /** Characters streamed in the current model step (the live tok/s numerator). */
  stepChars: number
  streamChars: number
  stopping: boolean
  /** Output tokens per second of the last completed model step. */
  tokensPerSec?: number
}

function emptyLive(): LiveState {
  return { reasoning: '', text: '', tools: {} }
}

function normalizeUsage(raw: any): Usage | undefined {
  if (raw === null || typeof raw !== 'object') return undefined
  const usage: Usage = {}
  if (typeof raw.inputTokens === 'number') usage.inputTokens = raw.inputTokens
  if (typeof raw.outputTokens === 'number') usage.outputTokens = raw.outputTokens
  if (typeof raw.cacheReadTokens === 'number') usage.cacheReadTokens = raw.cacheReadTokens
  if (typeof raw.totalTokens === 'number') usage.totalTokens = raw.totalTokens
  return Object.keys(usage).length === 0 ? undefined : usage
}

/** One session's conversation state, fed by the bridge's notifications and server requests. */
export class SessionController {
  private state: SessionState
  private readonly listeners = new Set<() => void>()
  private nextId = 1
  private closing = false
  private stepStartedAt: number | undefined
  /** Approval requests waiting for an answer, oldest first; `state.pendingApproval` is the head. */
  private approvalQueue: PendingApproval[] = []
  private approvalSeq = 0
  private readonly nativeCommands: ReadonlySet<string> | undefined
  /**
   * Completed turns in the current session: a rewind checkpoint is keyed by it.
   * Seeded from a replayed log on resume, reset by `/new`.
   */
  private turnCount = 0
  /**
   * Aborts the checkpoint captures this session started. A capture runs in the
   * background against the working tree, so closing the session or switching to
   * another one kills the `git` child that is running instead of leaving it behind
   * (audit S13).
   */
  private captureAbort = new AbortController()
  /**
   * The checkpoint capture this session started for its latest `turn/end`, while it
   * is still running. A rewind waits for it before choosing a checkpoint: a capture
   * that lands after the restore would record the *restored* files as that turn's
   * checkpoint, losing the turn's own work from disk and from the store (audit S16).
   */
  private captureInFlight: Promise<void> | undefined
  /**
   * The last capture failure a notice was already shown for: a failure that repeats
   * (a directory that is not a git work tree fails on every turn) warns once.
   */
  private captureWarned: string | undefined

  constructor(private readonly connection: Connection) {
    this.nativeCommands = connection.rows === undefined ? undefined : availableNativeCommands(connection.rows)
    const capabilities = connection.capabilities as { dshTui?: { version?: number; methods?: string[] } } | undefined
    const route = connection.route
    this.state = {
      sessionId: randomUUID(),
      target: connection.target.name,
      profile: connection.target.profile,
      cwd: connection.target.cwd,
      title: '',
      route,
      status: 'idle',
      inFlight: false,
      items: [this.bannerItem()],
      live: emptyLive(),
      workerProgress: {},
      hint: '',
      thinking: 'titles',
      bridgeMethods: capabilities?.dshTui?.methods ?? [],
      stepChars: 0,
      streamChars: 0,
      stopping: false,
    }
    connection.client.onNotification((method, params) => { this.onNotification(method, params) })
    connection.client.onRequest((method, params) => this.onRequest(method, params))
    connection.onExit?.((exit) => { this.onChildExit(exit) })
    const bridgeVersion = capabilities?.dshTui?.version
    if (bridgeVersion !== undefined && bridgeVersion !== BRIDGE_PROTOCOL_VERSION) {
      this.addNotice(`bridge protocol v${bridgeVersion} (dsh-tui expects v${BRIDGE_PROTOCOL_VERSION}) — continuing with feature negotiation`, 'warn')
    }
    if (this.state.bridgeMethods.includes('llm/model')) void this.refreshContextWindow()
    if (this.state.bridgeMethods.includes('preset/list')) void this.refreshPreset()
  }

  private async refreshPreset(): Promise<void> {
    try { await this.listPresets() } catch { /* presets are optional */ }
  }

  private bridgeVersion(): number | undefined {
    const capabilities = this.connection.capabilities as { dshTui?: { version?: number } } | undefined
    return capabilities?.dshTui?.version
  }

  private onChildExit(exit: ConnectionExit): void {
    this.cancelApprovals()
    // No further turn can arrive: a capture still running is cancelled with it.
    this.resetCaptureAbort()
    if (this.state.pendingQuestion !== undefined) this.cancelQuestion()
    this.stepStartedAt = undefined
    const how = exit.signal !== null ? `signal ${exit.signal}` : `code ${exit.code ?? '?'}`
    this.set({
      status: 'idle', inFlight: false, stopping: false, live: emptyLive(), draft: undefined, workerProgress: {},
      programOutcome: { state: 'error', msg: `dsh child exited (${how})` },
      runStartedAt: undefined, streamStartedAt: undefined, stepChars: 0, streamChars: 0,
    })
    this.addNotice(`dsh child exited unexpectedly (${how}) — restart dsh-tui to continue`, 'err')
  }

  /**
   * Cancel this session's in-flight checkpoint captures and start a fresh signal for
   * the session that replaces it: `/new`, a resume, a fork, a rewind, a child exit
   * and closing the controller all mean the tree the old capture was reading belongs
   * to a session that is gone (audit S13).
   */
  private resetCaptureAbort(): void {
    this.captureAbort.abort()
    this.captureAbort = new AbortController()
    this.captureWarned = undefined
    // The old session's capture is aborted and belongs to a session that is gone: no
    // new session waits for it.
    this.captureInFlight = undefined
  }

  /**
   * Remember the session's latest checkpoint capture while it runs, so a rewind can
   * wait for it (`settleCapture`). The promise never rejects — `captureCheckpoint`
   * catches everything — but the guard is kept so a broken capture cannot wedge a
   * rewind.
   */
  private trackCapture(capture: Promise<void>): void {
    this.captureInFlight = capture
    void capture.catch(() => {}).then(() => {
      if (this.captureInFlight === capture) this.captureInFlight = undefined
    })
  }

  /**
   * Wait for this session's in-flight checkpoint capture to finish before a rewind
   * picks a checkpoint (audit S16).
   *
   * The `turn/end` capture snapshots the working tree in the background. A rewind
   * that chose its checkpoint before that capture finished would restore an older
   * tree and then let the capture write the *restored* files as the just-finished
   * turn's checkpoint — the turn's own work would be gone from disk and from the
   * store, with `/rewind 0` pointing at the wrong tree. Awaiting the capture first
   * means the checkpoint list a rewind reads already holds that turn's real tree.
   */
  private async settleCapture(): Promise<void> {
    const pending = this.captureInFlight
    if (pending === undefined) return
    await pending.catch(() => {})
  }

  /**
   * Record one completed turn's checkpoint in the background.
   *
   * Never throws and never blocks the UI. A capture that fails is surfaced once in the
   * transcript as a warn notice naming the turn (audit S13), so a turn with no rewind
   * point is visible instead of silent; a capture cancelled because the session closed
   * or was replaced says nothing — it belongs to a session that is gone, and its notice
   * would land on whatever session is on screen now.
   */
  private async captureCheckpoint(turn: number, seq: number | undefined): Promise<void> {
    const sessionId = this.state.sessionId
    const cwd = this.state.cwd
    let result: CheckpointResult
    try {
      result = await captureTurnCheckpoint({
        sessionId, turn, cwd, signal: this.captureAbort.signal,
        ...(seq === undefined ? {} : { seq }),
      })
    } catch (error) {
      result = { ok: false, error: error instanceof Error ? error.message : String(error) }
    }
    if (result.ok) {
      this.captureWarned = undefined
      return
    }
    if (result.aborted === true) return
    if (this.closing || this.state.sessionId !== sessionId) return
    const error = result.error ?? 'unknown error'
    // Warn once per distinct failure: a directory that never becomes a git work tree
    // fails on every turn, and the first notice already says everything.
    if (this.captureWarned === error) return
    this.captureWarned = error
    this.addNotice(`checkpoint not recorded for turn ${turn}: ${error}`, 'warn')
  }

  private bannerItem(cwd: string = this.state?.cwd ?? this.connection.target.cwd): Item {
    const route = this.state?.route ?? this.connection.route
    return {
      id: this.nextId++, kind: 'banner', target: this.connection.target.name, profile: this.connection.target.profile,
      model: route.model, provider: route.provider, cwd, version: VERSION,
      ...(route.reasoningEffort === undefined ? {} : { effort: route.reasoningEffort }),
    }
  }

  /**
   * Ask the model catalog for the context window of the route in effect.
   *
   * The answer is only applied when the session and the route it was asked about are
   * still the ones in effect: `/new`, a resume, or a model/effort switch can all land
   * while the request is in flight, and a slow answer for the old session or model
   * must not overwrite the new one's window.
   */
  private async refreshContextWindow(): Promise<void> {
    const sessionId = this.state.sessionId
    const route = this.state.route
    try {
      const info = await this.modelInfo()
      if (this.state.sessionId !== sessionId || !sameRoute(this.state.route, route)) return
      if (typeof info.contextWindow === 'number') this.set({ contextWindow: info.contextWindow })
    } catch { /* model metadata is optional */ }
  }

  /**
   * Read the model selection the attached agent is actually using.
   *
   * `session/set-config` with only a session id is a read-back: the bridge answers
   * with the agent's current selection and selects nothing. Returns `undefined` when
   * the bridge cannot report it (no method, no model control, an error), so the
   * caller can fall back to the connection route.
   */
  private async readSessionRoute(sessionId: string): Promise<ModelRoute | undefined> {
    if (!this.state.bridgeMethods.includes('session/set-config')) return undefined
    try {
      const result = await this.connection.client.request('session/set-config', { sessionId }) as {
        selection?: { provider?: unknown; model?: unknown; reasoningEffort?: unknown }
      }
      const provider = result?.selection?.provider
      const model = result?.selection?.model
      if (typeof provider !== 'string' || provider.length === 0) return undefined
      if (typeof model !== 'string' || model.length === 0) return undefined
      const effort = result?.selection?.reasoningEffort
      return {
        provider,
        model,
        ...(typeof effort === 'string' && effort.length > 0 ? { reasoningEffort: effort } : {}),
      }
    } catch {
      return undefined
    }
  }

  /**
   * Native slash commands the attached profile can serve, from its composed rows.
   * Undefined when the profile rows are unknown (nothing is hidden then).
   */
  nativeCommandNames(): ReadonlySet<string> | undefined {
    return this.nativeCommands
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  getSnapshot = (): SessionState => this.state

  private set(patch: Partial<SessionState>): void {
    this.state = { ...this.state, ...patch }
    for (const listener of [...this.listeners]) listener()
  }

  private append(item: Item): void {
    this.set({ items: [...this.state.items, item] })
  }

  private clearWorkerProgress(callId: string): void {
    if (callId.length === 0 || this.state.workerProgress?.[callId] === undefined) return
    const next = { ...(this.state.workerProgress ?? {}) }
    delete next[callId]
    this.set({ workerProgress: next })
  }

  private onWorkerProgress(p: Record<string, any>): void {
    const phase = typeof p.phase === 'string' ? p.phase : ''
    // A batch-level notice (a modify batch that settled with no sibling awaiting it):
    // no worker lane owns it, so it lands in the transcript as a notice.
    if (phase === 'notice') {
      const message = typeof p.message === 'string' ? p.message.replace(/\s+/g, ' ').trim() : ''
      if (message.length > 0) {
        const level = p.level === 'err' ? 'err' : p.level === 'dim' ? 'dim' : 'warn'
        this.addNotice(message, level)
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
    const freshOutput = phase === 'output' ? outputLinesFrom(typeof p.text === 'string' ? p.text : '') : []
    const outputLines = (previous: string[]): string[] => {
      if (phase === 'tool' || phase === 'round') return []
      if (phase !== 'output') return previous
      const next = [...previous, ...freshOutput]
      while (next.length > 12) next.shift()
      return next
    }
    const btw = this.state.items.find((item): item is Extract<Item, { kind: 'btw' }> => item.kind === 'btw' && item.btwId === callId)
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
        this.set({
          items: this.state.items.map(item => item === btw ? { ...btw, steps, shellOutput } : item),
        })
      }
      return
    }
    const previous = this.state.workerProgress?.[callId]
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
    const next: WorkerProgress = {
      kind, phase, round, steps,
      ...(typeof p.tool === 'string' && p.tool.length > 0 ? { tool: p.tool } : {}),
      ...(typeof p.summary === 'string' && p.summary.length > 0 ? { summary: p.summary } : {}),
      ...(typeof p.message === 'string' && p.message.length > 0 ? { message: p.message } : {}),
      ...(output.length > 0 ? { output } : {}),
      ...(roll.length > 0 ? { roll } : {}),
      ...(reasoning === undefined || reasoning.length === 0 ? {} : { reasoning }),
    }
    this.set({ workerProgress: { ...(this.state.workerProgress ?? {}), [callId]: next } })
  }

  addNotice(text: string, style: 'dim' | 'warn' | 'err' = 'dim'): void {
    this.append({ id: this.nextId++, kind: 'notice', text, style })
  }

  addCommand(text: string): void {
    this.append({ id: this.nextId++, kind: 'command', text })
  }

  addInfo(lines: Span[][] | string[]): void {
    const spans = lines.map(line => typeof line === 'string' ? [{ text: line }] : line)
    this.append({ id: this.nextId++, kind: 'info', lines: spans })
  }

  setHint(hint: string): void {
    this.set({ hint })
  }

  statusRows(): Array<[string, string]> {
    const state = this.state
    const route = `${state.route.model} · ${state.route.reasoningEffort ?? 'default'} · ${state.route.provider}`
    const usage = state.usage
    // dsh adapters (flare especially) report fresh prompt tokens as inputTokens and the reused prefix as
    // cacheReadTokens: the context is their sum, the prompt.
    const cache = usage?.cacheReadTokens ?? 0
    const promptTokens = (usage?.inputTokens ?? 0) + cache
    const cached = usage !== undefined && promptTokens > 0 && cache > 0
      ? ` (${Math.round(100 * cache / promptTokens)}% cached)`
      : ''
    const context = usage === undefined
      ? 'no request yet'
      : `${promptTokens.toLocaleString()} tokens${state.contextWindow === undefined ? '' : ` of ${state.contextWindow.toLocaleString()} (${Math.round(100 * promptTokens / state.contextWindow)}%)`}`
    const tokens = usage === undefined
      ? 'no tokens reported yet'
      : `in ${promptTokens.toLocaleString()}${cached} · out ${(usage.outputTokens ?? 0).toLocaleString()}`
    const diagnostics = this.connection.diagnostics?.() ?? []
    const info = this.connection.serverInfo ?? {}
    const overlay = this.connection.overlaySummary ?? { disabled: [], inserted: [], overridden: [], ignoredOverrides: [] }
    const overridden = overlay.overridden ?? []
    const ignoredOverrides = overlay.ignoredOverrides ?? []
    return [
      ['Model', route],
      ['Preset', state.preset ?? 'default'],
      ['Target', `${state.target} (profile ${state.profile}, ${state.bridgeMethods.length > 0 ? 'bridge' : 'stock SDK server'})`],
      ['Version', `${info.name ?? 'dsh'} ${info.version ?? '?'}`.trim()],
      ['Overlay', `${overlay.disabled.length} disabled · ${overlay.inserted.length} inserted${overridden.length > 0 ? ` · ${overridden.length} overridden` : ''}${ignoredOverrides.length > 0 ? ` · ${ignoredOverrides.length} ignored` : ''} (see /diag)`],
      ['Context', context],
      ['Tokens', tokens],
      ['Session', `${state.sessionId}${state.title.length > 0 ? ` — ${state.title}` : ''}`],
      ['Cwd', state.cwd],
      ['Permission', state.permissionPreset ?? 'default'],
      ['Capabilities', state.bridgeMethods.length > 0 ? state.bridgeMethods.join(', ') : 'stock (no extensions)'],
      ['Diagnostics', diagnostics.length > 0 ? `${diagnostics.length} warning${diagnostics.length === 1 ? '' : 's'} — see /diag` : 'none'],
    ]
  }

  diagnosticsRows(): Array<[string, string]> {
    const state = this.state
    const info = this.connection.serverInfo ?? {}
    const overlay = this.connection.overlaySummary ?? { disabled: [], inserted: [], overridden: [], ignoredOverrides: [] }
    const stderr = this.connection.stderrLines ?? []
    const warnings = this.connection.diagnostics?.() ?? []
    const bridgeVersion = this.bridgeVersion()
    const bridge = state.bridgeMethods.length > 0
      ? `v${bridgeVersion ?? '?'} — ${state.bridgeMethods.join(', ')}`
      : 'stock SDK server (no extensions)'
    const disabled = overlay.disabled.length > 0 ? overlay.disabled.join(', ') : 'none'
    const inserted = overlay.inserted.length > 0 ? overlay.inserted.join(', ') : 'none'
    const overridden = (overlay.overridden ?? []).length > 0 ? overlay.overridden.join(', ') : 'none'
    const ignoredOverrides = (overlay.ignoredOverrides ?? []).length > 0 ? overlay.ignoredOverrides.join(', ') : 'none'
    return [
      ['Version', `${info.name ?? 'dsh'} ${info.version ?? '?'}`.trim()],
      ['Target', `${state.target} (profile ${state.profile})`],
      ['Route', `${state.route.provider}/${state.route.model}${state.route.reasoningEffort === undefined ? '' : ` · effort ${state.route.reasoningEffort}`}`],
      ['Preset', state.preset ?? 'default'],
      ['Cwd', state.cwd],
      ['Bridge', bridge],
      ['Overlay', `disabled: ${disabled} · inserted: ${inserted} · overridden: ${overridden} · ignored: ${ignoredOverrides}`],
      ['Stderr', stderr.length === 0 ? 'none' : `${stderr.length} line${stderr.length === 1 ? '' : 's'}${warnings.length > 0 ? ` · ${warnings.length} warning${warnings.length === 1 ? '' : 's'}` : ''}`],
    ]
  }

  /**
   * Last child stderr lines with secret values redacted (for /diag and error
   * reports). `connect()` already redacts on ingest; this second pass covers a
   * connection that did not, and scans the exact environment the child is spawned
   * with (`dshProcessEnv` — inherited values, the target's `env` and what the
   * launcher adds, not just the target's own env).
   */
  stderrTail(count = 20): string[] {
    const lines = this.connection.stderrLines ?? []
    const secrets = environmentSecretValues(dshProcessEnv(this.connection.target))
    return lines.slice(-count).map(line => redactSecrets(line, secrets))
  }

  lastAssistantText(): string | undefined {
    for (let index = this.state.items.length - 1; index >= 0; index--) {
      const item = this.state.items[index]
      if (item?.kind === 'assistant') return item.text
    }
    return undefined
  }

  setThinking(thinking: ThinkingMode): void {
    this.set({ thinking })
  }

  async submit(text: string, echo = true): Promise<void> {
    const clean = text.trim()
    if (clean.length === 0) return
    if (this.state.inFlight || this.state.status === 'running') {
      this.set({ hint: 'still running' })
      return
    }
    if (echo) this.append({ id: this.nextId++, kind: 'user', text: clean })
    if (echo && this.state.title.length === 0) this.set({ title: clean.replace(/\s+/g, ' ').slice(0, 60) })
    // A prompt left over from an earlier turn can no longer be answered: settle it
    // so its worker fails closed instead of waiting on a modal nobody is looking at.
    this.cancelApprovals()
    this.set({ inFlight: true, hint: '', live: emptyLive(), programOutcome: undefined })
    try {
      await this.connection.client.request('session/query', {
        sessionId: this.state.sessionId,
        contentBlocks: [{ type: 'text', text: clean }],
      })
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      this.set({ inFlight: false, programOutcome: { state: 'error', msg: `send failed: ${message}` } })
      this.addNotice(`send failed: ${message}`, 'err')
    }
  }

  /** Steer the active turn at its next step boundary (or queue a follow-up on stock servers). */
  async steer(text: string): Promise<void> {
    const clean = text.trim()
    if (clean.length === 0) return
    if (!(this.state.inFlight || this.state.status === 'running')) {
      await this.submit(clean)
      return
    }
    this.append({ id: this.nextId++, kind: 'user', text: clean })
    this.set({ hint: '' })
    const method = this.state.bridgeMethods.includes('session/steer') ? 'session/steer' : 'session/query'
    try {
      await this.connection.client.request(method, {
        sessionId: this.state.sessionId,
        contentBlocks: [{ type: 'text', text: clean }],
      })
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      this.addNotice(`steer failed: ${message}`, 'err')
    }
  }

  /** Ask a read-only side question off the live trunk without touching the main transcript. */
  async askBtw(question: string): Promise<void> {
    const clean = question.trim()
    if (clean.length === 0) {
      this.addNotice('Usage: /btw <question>', 'dim')
      return
    }
    if (!this.state.bridgeMethods.includes('flare/btw')) {
      this.addNotice('btw needs the flare provider and bridge in this profile', 'warn')
      return
    }
    const sessionId = this.state.sessionId
    const itemId = this.nextId++
    const btwId = `btw-${itemId}`
    const startedAt = Date.now()
    this.append({ id: itemId, kind: 'btw', btwId, question: clean, status: 'running', steps: [], startedAt })
    try {
      const result = await this.connection.client.request('flare/btw', {
        sessionId, question: clean, callId: btwId,
      }) as { output?: unknown }
      if (this.state.sessionId !== sessionId) return
      const output = typeof result?.output === 'string' ? result.output : ''
      const parsed = flareWorkerResult('scout', output)
      const status = parsed?.success === true ? 'done' : 'error'
      const durationMs = Math.max(0, Date.now() - startedAt)
      // A card that is still `cancelling` takes the answer: the worker finished
      // before the bridge could stop it, so the completion wins the race.
      this.set({
        items: this.state.items.map(item => item.id === itemId && item.kind === 'btw'
          ? (item.status === 'cancelled' ? item : { ...item, status, output, durationMs })
          : item),
      })
    } catch (error) {
      if (this.state.sessionId !== sessionId) return
      const message = error instanceof Error ? error.message : String(error)
      const durationMs = Math.max(0, Date.now() - startedAt)
      // `btw cancelled` is the expected rejection of a cancel that is still being
      // acknowledged — the card stays `cancelling` and `cancelBtw` finishes it.
      this.set({
        items: this.state.items.map(item => item.id === itemId && item.kind === 'btw'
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
  async cancelBtw(): Promise<boolean> {
    const running = this.state.items.filter((item): item is Extract<Item, { kind: 'btw' }> => item.kind === 'btw' && item.status === 'running')
    if (running.length === 0) return false
    if (!this.state.bridgeMethods.includes('flare/btw-cancel')) {
      this.addNotice('btw cancel needs the flare provider and bridge in this profile', 'warn')
      return false
    }
    const sessionId = this.state.sessionId
    const ids = new Set(running.map(item => item.btwId))
    const setStatus = (from: 'running' | 'cancelling', to: 'running' | 'cancelling' | 'cancelled'): number => {
      const now = Date.now()
      let changed = 0
      this.set({
        items: this.state.items.map(item => {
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
      const result = await this.connection.client.request('flare/btw-cancel', { sessionId }) as { cancelled?: unknown }
      cancelled = typeof result?.cancelled === 'number' && Number.isFinite(result.cancelled)
        ? Math.max(0, Math.trunc(result.cancelled))
        : 0
    } catch (error) {
      // The request never reached a worker: nothing was stopped, so put the cards back.
      setStatus('cancelling', 'running')
      this.addNotice(`btw cancel failed: ${error instanceof Error ? error.message : String(error)}`, 'err')
      return false
    }
    if (cancelled === 0) {
      // No run was in flight any more — it finished first. Its answer is what the
      // card should show, so let the completion land instead of forcing `cancelled`.
      setStatus('cancelling', 'running')
      this.addNotice('btw cancel: nothing was running', 'dim')
      return false
    }
    return setStatus('cancelling', 'cancelled') > 0
  }

  async cancel(): Promise<void> {
    this.set({ stopping: true })
    try {
      await this.connection.client.request('session/cancel', { sessionId: this.state.sessionId })
    } catch (error) {
      this.set({ stopping: false })
      this.addNotice(`cancel failed: ${error instanceof Error ? error.message : String(error)}`, 'err')
    }
  }

  async newSession(): Promise<void> {
    if (this.state.inFlight || this.state.status === 'running') {
      this.set({ hint: 'still running' })
      return
    }
    const previous = this.state.sessionId
    // The model/effort the user picked for this session; the new one starts from the
    // connection's route in the SDK, so it has to be carried across explicitly.
    const selection: ModelRoute = this.state.route
    try { await this.connection.client.request('session/close', { sessionId: previous }) } catch { /* stock server has no close */ }
    // Prompts belong to the session that raised them: settle them rather than
    // dropping the resolvers on the floor.
    this.cancelApprovals()
    // A capture still running reads the tree of the session we are leaving.
    this.resetCaptureAbort()
    this.turnCount = 0
    const sessionId = randomUUID()
    this.set({
      sessionId, title: '', cwd: this.connection.target.cwd, status: 'idle', inFlight: false, items: [],
      // A brand-new agent is built from the original connection options, so show that
      // route (and no stale context window) until the selection is reapplied below.
      route: this.connection.route, contextWindow: undefined,
      live: emptyLive(), draft: undefined, workerProgress: {}, programOutcome: undefined, hint: '', usage: undefined, pendingQuestion: undefined, permissionPreset: undefined, preset: undefined,
      runStartedAt: undefined, streamStartedAt: undefined, stepChars: 0, streamChars: 0, stopping: false, tokensPerSec: undefined,
    })
    await this.reapplyRoute(sessionId, selection)
    this.set({ items: [this.bannerItem()] })
    this.addInfo([[{ text: `New session ${shortSessionId(this.state.sessionId)}`, dim: true }]])
    void this.refreshContextWindow()
    if (this.state.bridgeMethods.includes('preset/list')) void this.refreshPreset()
  }

  /**
   * Carry a session's model selection into a fresh session. The SDK builds the new
   * agent from the original connection options, so the choice has to be re-applied
   * (`session/set-config`) and read back from what it accepted — otherwise `/new`
   * would keep advertising a model the new session is not using.
   */
  private async reapplyRoute(sessionId: string, selection: ModelRoute): Promise<void> {
    if (!this.state.bridgeMethods.includes('session/set-config')) return
    const initial = this.connection.route
    if (selection.provider === initial.provider
      && selection.model === initial.model
      && (selection.reasoningEffort ?? null) === (initial.reasoningEffort ?? null)) {
      return
    }
    try {
      const result = await this.connection.client.request('session/set-config', {
        sessionId,
        provider: selection.provider,
        model: selection.model,
        reasoningEffort: selection.reasoningEffort ?? null,
      }) as { selection?: { provider?: string; model?: string; reasoningEffort?: string } }
      const applied = result?.selection
      const reasoningEffort = applied?.reasoningEffort ?? (applied === undefined ? selection.reasoningEffort : undefined)
      this.set({
        route: {
          provider: applied?.provider ?? selection.provider,
          model: applied?.model ?? selection.model,
          ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
        },
      })
    } catch { /* the new session keeps the connection route, which the state already shows */ }
  }

  async setModel(provider: string, model: string): Promise<ModelRoute> {
    const result = await this.connection.client.request('session/set-config', {
      sessionId: this.state.sessionId, provider, model, reasoningEffort: null,
    }) as { selection?: { provider?: string; model?: string } }
    const next: ModelRoute = { provider: result?.selection?.provider ?? provider, model: result?.selection?.model ?? model }
    this.set({ route: next })
    void this.refreshContextWindow()
    return next
  }

  async setEffort(effort: string | null): Promise<ModelRoute> {
    const result = await this.connection.client.request('session/set-config', {
      sessionId: this.state.sessionId, reasoningEffort: effort,
    }) as { selection?: { provider?: string; model?: string; reasoningEffort?: string } }
    const selection = result?.selection
    const route: ModelRoute = {
      provider: selection?.provider ?? this.state.route.provider,
      model: selection?.model ?? this.state.route.model,
      ...(selection?.reasoningEffort === undefined ? {} : { reasoningEffort: selection.reasoningEffort }),
    }
    this.set({ route })
    return route
  }

  async catalog(): Promise<Catalog> {
    return await this.connection.client.request('llm/catalog', {}) as Catalog
  }

  async modelInfo(): Promise<ModelDetails> {
    return await this.connection.client.request('llm/model', {
      provider: this.state.route.provider, model: this.state.route.model,
    }) as ModelDetails
  }

  /** The requests waiting for an answer, oldest first (the modal shows the first). */
  pendingApprovals(): readonly PendingApproval[] {
    return this.approvalQueue
  }

  private nextApprovalId(callId?: string): string {
    this.approvalSeq += 1
    const base = callId ?? `approval-${this.approvalSeq}`
    return this.approvalQueue.some(entry => entry.id === base) ? `${base}#${this.approvalSeq}` : base
  }

  /**
   * Settle an approval request. Without an id this answers the one the modal is
   * showing; with an id it answers exactly that request (a stale id is a no-op).
   */
  answerApproval(outcome: ApprovalOutcome, id?: string): void {
    const pending = id === undefined
      ? this.state.pendingApproval
      : this.approvalQueue.find(entry => entry.id === id)
    if (pending === undefined) return
    pending.resolve({ outcome })
  }

  /**
   * Settle every queued request as `cancelled` so no worker hangs waiting on a
   * prompt that left the screen (session switch, new session, child exit, close).
   */
  private cancelApprovals(): void {
    const queued = this.approvalQueue
    this.approvalQueue = []
    for (const entry of queued) entry.resolve({ outcome: 'cancelled' })
    if (this.state.pendingApproval !== undefined) this.set({ pendingApproval: undefined })
  }

  /** Grant a flare worker action for the rest of the session, then allow this one. */
  async approveForSession(): Promise<void> {
    const pending = this.state.pendingApproval
    if (pending === undefined) return
    if (!this.state.bridgeMethods.includes('flare/allow-session')) {
      this.answerApproval('allowed-once', pending.id)
      return
    }
    try {
      await this.connection.client.request('flare/allow-session', { sessionId: this.state.sessionId })
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      this.addNotice(`allow session failed: ${message}`, 'warn')
    }
    // Answer exactly the request the modal was showing: another request may have
    // arrived, or this one may have been answered, while the grant was in flight.
    this.answerApproval('allowed-once', pending.id)
  }

  answerQuestion(answers: QuestionAnswer[]): void {
    const pending = this.state.pendingQuestion
    if (pending === undefined) return
    pending.resolve({ answers })
  }

  cancelQuestion(): void {
    const pending = this.state.pendingQuestion
    if (pending === undefined) return
    pending.resolve({ cancelled: true })
  }

  async listSessions(options: { cwd?: string | null; limit?: number } = {}): Promise<SessionSummary[]> {
    const result = await this.connection.client.request('session/list', {
      ...(options.cwd !== undefined && options.cwd !== null ? { cwd: options.cwd } : {}),
      ...(options.limit === undefined ? {} : { limit: options.limit }),
    }) as { sessions?: SessionSummary[] }
    return Array.isArray(result?.sessions) ? result.sessions : []
  }

  async resumeSession(sessionId: string): Promise<ResumeInfo> {
    if (this.state.inFlight || this.state.status === 'running') {
      this.set({ hint: 'still running' })
      throw new Error('session is still running')
    }
    const previous = this.state.sessionId
    if (previous === sessionId) {
      return { sessionId, title: this.state.title, turns: 0, hiddenTurns: 0, replayed: false }
    }
    if (this.state.pendingQuestion !== undefined) this.cancelQuestion()
    await this.connection.client.request('session/resume', { sessionId })
    if (this.state.bridgeMethods.includes('session/close')) {
      try { await this.connection.client.request('session/close', { sessionId: previous }) } catch { /* nothing to close */ }
    }
    let events: unknown[] = []
    let eventTotal: number | undefined
    let cwd = this.state.cwd
    let liveCwd: string | undefined
    let permissionPreset: string | undefined
    let preset: string | undefined
    let replayError: string | undefined
    try {
      const dir = await this.connection.client.request('session/working-directory/get', { sessionId }) as { cwd?: unknown }
      if (typeof dir?.cwd === 'string' && dir.cwd.length > 0) liveCwd = dir.cwd
    } catch { /* working-directory service may be absent */ }
    // The live answer is what the resumed agent is actually running in — the history
    // header is the directory the session was *created* in, so it is only a fallback.
    if (liveCwd !== undefined) cwd = liveCwd
    if (this.state.bridgeMethods.includes('session/history')) {
      try {
        // Walk the log backwards from the newest page: the bridge answers with a
        // window of events plus `nextCursor` (the `before` value for the page before
        // it, `null` once the page reaches the start of the log). Older pages are
        // prepended, so `events` is the whole log in order and a single
        // `replayEvents` pass below assigns every item its id — an id never depends
        // on where a page boundary fell.
        // A bridge that does not page omits `nextCursor`; the loop then stops after
        // the newest page, which is exactly the single slice this used to request.
        let before: number | undefined
        const pages: unknown[][] = []
        for (let page = 0; page < REPLAY_MAX_PAGES; page += 1) {
          let history: {
            header?: { cwd?: unknown }
            events?: unknown[]
            total?: number
            nextCursor?: number | null
          }
          try {
            history = await this.connection.client.request('session/history', {
              sessionId,
              limit: REPLAY_PAGE_SIZE,
              ...(before === undefined ? {} : { before }),
            }) as typeof history
          } catch (error) {
            // A page that could not be fetched ends the walk: what was already
            // loaded is still replayed and `total` below counts the shortfall.
            replayError = error instanceof Error ? error.message : String(error)
            break
          }
          if (page === 0) {
            // The header is the session's own metadata — the directory it was
            // created in (a fallback for the live working-directory answer above)
            // and the length of the whole log, so a short replay is measured
            // against every event rather than against one page.
            if (liveCwd === undefined && typeof history?.header?.cwd === 'string' && history.header.cwd.length > 0) {
              cwd = history.header.cwd
            }
            if (typeof history?.total === 'number') eventTotal = history.total
          }
          pages.unshift(Array.isArray(history?.events) ? history.events : [])
          const cursor = history?.nextCursor
          if (typeof cursor !== 'number' || cursor <= 0) break
          before = cursor
        }
        events = pages.flat()
        for (const event of events as Array<Record<string, any>>) {
          if (event?.type === 'permission/preset' && typeof event.data?.preset === 'string') permissionPreset = event.data.preset
          if (event?.type === 'agent-preset/selected' && typeof event.data?.agentPreset === 'string') preset = event.data.agentPreset
        }
      } catch (error) {
        replayError = error instanceof Error ? error.message : String(error)
      }
    }
    const replayed = replayEvents(events, () => this.nextId++)
    const title = replayed.title ?? ''
    // Checkpoints are keyed by turn: a resumed session continues the count the log
    // already has, so turn N always names the same boundary for `/rewind`. The count
    // is every `turn/end` in the log — the same thing the live count increments on
    // and the same thing `turnEndLogIndex` walks — not `replayed.turns`, which counts
    // only turns with visible content (an empty aborted turn would shift every
    // boundary after it).
    this.turnCount = countTurnEnds(events)
    this.stepStartedAt = undefined
    // Requests from the session we are leaving can no longer be answered.
    this.cancelApprovals()
    // A capture still running reads the tree of the session we are leaving.
    this.resetCaptureAbort()
    // The selection of the session we are leaving says nothing about the resumed
    // agent, which the SDK built elsewhere: read its own back (a read-only
    // `session/set-config` call) and fall back to the connection route when the
    // bridge cannot report it. The banner, `/status` and the agent then agree.
    const route = (await this.readSessionRoute(sessionId)) ?? this.connection.route
    this.set({
      sessionId, title, cwd, route, contextWindow: undefined, status: 'idle', inFlight: false, live: emptyLive(), draft: undefined, workerProgress: {}, programOutcome: undefined,
      usage: undefined, pendingQuestion: undefined, permissionPreset,
      ...(preset === undefined ? {} : { preset }), stopping: false,
      hint: '', runStartedAt: undefined, streamStartedAt: undefined, stepChars: 0, streamChars: 0, tokensPerSec: undefined,
    })
    const items: Item[] = [this.bannerItem(cwd)]
    if (replayed.hiddenTurns > 0) {
      items.push({
        id: this.nextId++, kind: 'notice',
        text: `… ${replayed.hiddenTurns} earlier turn${replayed.hiddenTurns === 1 ? '' : 's'} not replayed`,
        style: 'dim',
      })
    }
    const unreadEvents = eventTotal === undefined ? 0 : Math.max(0, eventTotal - events.length)
    if (unreadEvents > 0) {
      items.push({
        id: this.nextId++, kind: 'notice',
        text: `… ${unreadEvents} earlier event${unreadEvents === 1 ? '' : 's'} not replayed`,
        style: 'dim',
      })
    }
    items.push(...replayed.items)
    if (replayError !== undefined) {
      items.push({ id: this.nextId++, kind: 'notice', text: `replay unavailable: ${replayError}`, style: 'dim' })
    }
    this.set({ items })
    // A session opened or resumed here may already have turns whose `turn/end` this
    // TUI never saw, so it has no checkpoints for them. The working tree as it is
    // right now is the boundary *before the next turn*: recording it for the turn
    // count so far is what lets `/rewind 1` work after one more turn. Awaited so
    // that anything the caller writes afterwards (a rewind's carried-over
    // checkpoints) lands on top of it.
    if (this.turnCount >= 1) {
      await captureBaselineCheckpoint({
        sessionId, turn: this.turnCount, cwd, signal: this.captureAbort.signal,
      }).catch(() => { /* a baseline checkpoint never disturbs a resume */ })
    }
    void this.refreshContextWindow()
    if (this.state.bridgeMethods.includes('preset/list')) void this.refreshPreset()
    return { sessionId, title, turns: replayed.turns, hiddenTurns: replayed.hiddenTurns, replayed: events.length > 0 }
  }

  /**
   * `/fork [name]`: save an independent forked session at the current point and keep
   * working in it. The bridge's `session/fork` forks the current session's log into a
   * seeded child (optionally titled, `origin: 'side'`) and releases the child's write
   * handle; the child is then picked up through the ordinary `resumeSession` flow, so
   * the transcript, directory, route and preset are the fork's own.
   */
  async forkSession(name?: string): Promise<ForkInfo> {
    if (this.state.inFlight || this.state.status === 'running') {
      this.set({ hint: 'still running' })
      throw new Error('session is still running')
    }
    if (!this.state.bridgeMethods.includes('session/fork')) {
      throw new Error('fork needs the sessionData service in this profile')
    }
    const from = this.state.sessionId
    const title = typeof name === 'string' ? name.trim() : ''
    const result = await this.connection.client.request('session/fork', {
      sessionId: from,
      ...(title.length > 0 ? { name: title } : {}),
    }) as { sessionId?: unknown; title?: unknown }
    const childId = typeof result?.sessionId === 'string' && result.sessionId.length > 0 ? result.sessionId : ''
    if (childId.length === 0) throw new Error('session/fork returned no session id')
    // The bridge reports a title only when it wrote the fork's own `session/title`; a
    // child forked without a name inherits the parent's, which is not a fork marker.
    const forkTitle = typeof result?.title === 'string' && result.title.length > 0 ? result.title : undefined
    // The child's log is the parent's up to this point, so a turn number names the same
    // boundary in both: carry the parent's checkpoints into the child, as a rewind does,
    // so `/rewind` works right after a fork instead of refusing with "checkpoints are
    // recorded from when this TUI session opened" (audit B23). Read them before the
    // resume, write them afterwards (`resumeSession` records a baseline for the child's
    // own turn count first; the parent's entries — with their trees and fork points —
    // replace it, and `pruneCheckpoints` drops anything the child does not reach).
    const carried = loadCheckpoints(from)
    const info = await this.resumeSession(childId)
    for (const entry of carried) {
      if (entry.turn <= this.turnCount) saveCheckpoint({ ...entry, sessionId: childId })
    }
    pruneCheckpoints(childId, this.turnCount)
    // `resumeSession` replaces the transcript with the child's (identical) log, so without
    // this line a fork would be invisible: the only lasting sign is this notice naming
    // both ids.
    this.addNotice(
      `Forked ${shortSessionId(childId)} from ${shortSessionId(from)}${forkTitle === undefined ? '' : ` · ${forkTitle}`}`,
      'dim',
    )
    return { ...info, from, ...(forkTitle === undefined ? {} : { forkTitle }) }
  }

  /**
   * `/rewind [n]`: go back `n` turns (default one). The working tree is snapshotted
   * first — recorded beside the current turn's checkpoint, never replacing it — so
   * the state the rewind left behind stays recoverable, then the conversation is cut
   * back through `session/fork` (`origin: 'rewind'`) at the target turn's
   * `turn/end`, the working tree is put back to that turn's checkpoint tree, and the
   * forked child is resumed. The session rewound from stays on disk untouched.
   *
   * `/rewind 0` restores the latest checkpoint's tree without touching the
   * conversation: the pre-rewind state recorded on the session a rewind was taken
   * from, or the state after the latest turn when there was none — it undoes the
   * last rewind.
   */
  async rewindSession(turnsBack = 1): Promise<RewindInfo> {
    if (this.state.inFlight || this.state.status === 'running') {
      this.set({ hint: 'still running' })
      throw new Error('session is still running')
    }
    const n = Number.isFinite(turnsBack) ? Math.trunc(turnsBack) : Number.NaN
    if (!Number.isFinite(n) || n < 0) throw new Error('rewind needs a number of turns (/rewind [n])')
    const from = this.state.sessionId
    const cwd = this.state.cwd
    // The just-finished turn's checkpoint may still be capturing in the background.
    // Wait for it before choosing anything: both `/rewind n` and `/rewind 0` restore
    // from the checkpoint list, and a capture that landed after the restore would
    // record the *restored* files as that turn's checkpoint — its real tree would be
    // gone from disk and from the store (audit S16).
    await this.settleCapture()
    const checkpoints = loadCheckpoints(from)
    // `/rewind 0` never forks: it puts the working tree back inside the current
    // session, so it must not be refused for a missing `sessionData` service — the
    // capability is checked below, only for the paths that call `session/fork` (audit
    // B24). The capability itself comes from the bridge's advertisement, so this fires
    // before anything is snapshotted or forked (audit B16).
    if (n === 0) return await this.restoreLatestCheckpoint(from, cwd, checkpoints)
    if (!this.state.bridgeMethods.includes('session/fork')) {
      throw new Error('rewind needs the sessionData service in this profile')
    }
    const target = this.turnCount - n
    if (target < 1) {
      const turns = this.turnCount
      throw new Error(`nothing to rewind to: the session has ${turns} completed turn${turns === 1 ? '' : 's'}`)
    }
    const checkpoint = checkpoints.find(entry => entry.turn === target)
    if (checkpoint === undefined) {
      // Each cause is told apart, so the refusal never reads as the wrong one: the
      // directory may not be a repository at all (nothing is ever captured there); the
      // capture for that turn may have failed (recorded when it happened); the turn may
      // have been dropped by the 50-turn cap; or it simply happened before this TUI
      // session started — checkpoints are only recorded from the moment a turn
      // completes, or as a baseline when a session is opened, so earlier turns of a
      // resumed session stay out of reach.
      if (!(await isGitWorkTree(cwd))) {
        throw new Error(`rewind needs the working directory to be a git work tree: ${cwd} is not one`)
      }
      const miss = checkpointMissReason(from, target)
      if (miss.reason === 'capture-failed') {
        throw new Error(`no checkpoint for turn ${target} — its capture failed: ${miss.error}`)
      }
      if (miss.reason === 'dropped-by-cap') {
        throw new Error(`no checkpoint for turn ${target} — it is older than the last ${miss.kept} turns, which are the ones kept`)
      }
      throw new Error(`no checkpoint for turn ${target} — checkpoints are recorded from when this TUI session opened, so earlier turns cannot be rewound to`)
    }
    const at = typeof checkpoint.seq === 'number' ? checkpoint.seq : await this.turnEndLogIndex(target)
    if (at === undefined) throw new Error(`rewind could not find the end of turn ${target} in the session log`)
    // Snapshot the working tree before anything moves. The restore needs it to know
    // which files a later turn created, and it is the recovery point — so the rewind
    // is refused outright (no fork, no checkout) unless it succeeded.
    const snapshot = await snapshotWorkingTree(cwd)
    if (!snapshot.ok || snapshot.tree === undefined) {
      throw new Error(`could not snapshot the working tree: ${snapshot.error ?? 'unknown error'}`)
    }
    // Keep the pre-rewind state beside the current turn's checkpoint: its own `tree`
    // and `seq` stay intact, and `/rewind 0` restores the snapshot from the session
    // this rewind leaves behind. A snapshot that only lives in memory is no recovery
    // point at all, so a failed save refuses the rewind here — before the fork, before
    // any checkout — exactly like a failed snapshot (audit S9).
    const recorded = saveRewindState(from, this.turnCount, snapshot.tree)
    if (!recorded.ok) {
      throw new Error(`could not record the pre-rewind state: ${recorded.error ?? 'unknown error'}`)
    }
    const fork = await this.connection.client.request('session/fork', {
      sessionId: from,
      at,
      origin: 'rewind',
    }) as { sessionId?: unknown }
    const childId = typeof fork?.sessionId === 'string' && fork.sessionId.length > 0 ? fork.sessionId : ''
    if (childId.length === 0) throw new Error('session/fork returned no session id')
    const restored = await restoreGitTree(cwd, checkpoint.tree, { currentTree: snapshot.tree })
    const info = await this.resumeSession(childId)
    // Turns at or before the restored boundary carry into the fork, so the child can
    // rewind again; the checkpoint the child starts from is the one just restored.
    for (const entry of checkpoints) {
      if (entry.turn <= target) saveCheckpoint({ ...entry, sessionId: childId })
    }
    // The child continues from the restored tree, so `/rewind 0` there undoes this
    // very rewind and brings the pre-rewind working tree back. The fork already
    // happened, so a failure here is reported rather than thrown.
    const childRecorded = saveRewindState(childId, target, snapshot.tree)
    if (!childRecorded.ok) {
      this.addNotice(
        `rewind: the pre-rewind state was not recorded in ${shortSessionId(childId)} (${childRecorded.error ?? 'unknown error'}) — /rewind 0 there cannot undo this`,
        'warn',
      )
    }
    // The child only has `target` turns: drop anything the parent held beyond that
    // (including a baseline `resumeSession` recorded from the child's replayed log).
    pruneCheckpoints(childId, target)
    this.turnCount = Math.min(this.turnCount, target)
    // Same reason `/fork` gets one: the child's replayed log looks exactly like the one
    // that was there, so the notice naming both ids is the only lasting sign of the move.
    const turns = n === 1 ? '1 turn' : `${n} turns`
    this.addNotice(
      `Rewound ${turns} to ${shortSessionId(childId)} from ${shortSessionId(from)} · turn ${target}`,
      'dim',
    )
    if (!restored.ok) {
      this.addNotice(`rewind: the working tree was not restored (${restored.error ?? 'unknown error'})`, 'err')
    }
    return {
      sessionId: childId,
      title: info.title,
      from,
      turn: target,
      turnsBack: n,
      at,
      treeRestored: restored.ok,
      ...(restored.ok ? { restoredFiles: restored.restored, removedFiles: restored.removed } : {}),
    }
  }

  /**
   * `/rewind 0`: put the working tree back without touching the conversation.
   *
   * The tree restored is the latest checkpoint's: the pre-rewind state a `/rewind`
   * recorded there (`entry.rewind`) when there is one — undoing that rewind from the
   * session it left behind, or from the child that continued it — and otherwise the
   * state after the latest completed turn. A snapshot of the current tree both
   * decides which files to remove and is recorded as that entry's new `rewind` state,
   * so the state this restore displaces survives and a second `/rewind 0` swaps back
   * to it. A failed snapshot — or a snapshot that cannot be recorded — refuses the
   * restore rather than overwriting anything with no way back.
   */
  private async restoreLatestCheckpoint(from: string, cwd: string, checkpoints: readonly TurnCheckpoint[]): Promise<RewindInfo> {
    const latest = [...checkpoints].reverse().find(entry => entry.turn <= this.turnCount) ?? checkpoints[checkpoints.length - 1]
    if (latest === undefined) {
      if (!(await isGitWorkTree(cwd))) {
        throw new Error(`rewind needs the working directory to be a git work tree: ${cwd} is not one`)
      }
      const failure = captureFailureFor(from, this.turnCount)
      throw new Error(failure === undefined
        ? 'nothing to restore: this session has no checkpoint'
        : `nothing to restore: this session has no checkpoint (the capture for turn ${this.turnCount} failed: ${failure.error})`)
    }
    const tree = latest.rewind?.tree ?? latest.tree
    const snapshot = await snapshotWorkingTree(cwd)
    if (!snapshot.ok || snapshot.tree === undefined) {
      throw new Error(`could not snapshot the working tree: ${snapshot.error ?? 'unknown error'}`)
    }
    // `/rewind 0` deletes files and reverts edits just like `/rewind n`, so its own
    // snapshot has to be *recorded* before the restore, not merely used to decide
    // which files to remove: it becomes the `rewind` state of the entry the tree came
    // from, which is what makes a second `/rewind 0` swap back to the state this one
    // displaced (audit B18). A failed save refuses the restore — nothing is
    // overwritten with no way back (audit S9).
    const recorded = saveRewindState(from, latest.turn, snapshot.tree)
    if (!recorded.ok) {
      throw new Error(`could not record the pre-restore state: ${recorded.error ?? 'unknown error'}`)
    }
    const restored = await restoreGitTree(cwd, tree, { currentTree: snapshot.tree })
    const label = latest.rewind === undefined
      ? `turn ${latest.turn}`
      : `the state before the rewind at turn ${latest.turn}`
    this.addNotice(`Restored ${label} in ${shortSessionId(from)}`, 'dim')
    if (!restored.ok) {
      this.addNotice(`rewind: the working tree was not restored (${restored.error ?? 'unknown error'})`, 'err')
    }
    return {
      sessionId: from,
      title: this.state.title,
      from,
      turn: latest.turn,
      turnsBack: 0,
      treeRestored: restored.ok,
      ...(restored.ok ? { restoredFiles: restored.restored, removedFiles: restored.removed } : {}),
    }
  }

  /**
   * The log index of a completed turn's `turn/end` event — the `at` a rewind's
   * `session/fork` needs. Used when the checkpoint itself carries no `seq` (an older
   * store, or a live event that arrived without one). Walks `session/history` back
   * to the start of the log, like the resume replay does, and answers the event's
   * own `seq` when it has one, else its index in the log.
   */
  private async turnEndLogIndex(turn: number): Promise<number | undefined> {
    if (!this.state.bridgeMethods.includes('session/history')) return undefined
    const sessionId = this.state.sessionId
    let before: number | undefined
    // Pages newest-first: each entry is `[absoluteStartIndex, events]`.
    const pages: Array<{ start: number; events: unknown[] }> = []
    let total: number | undefined
    for (let page = 0; page < REPLAY_MAX_PAGES; page += 1) {
      let history: { events?: unknown[]; total?: number; nextCursor?: number | null }
      try {
        history = await this.connection.client.request('session/history', {
          sessionId,
          limit: REPLAY_PAGE_SIZE,
          ...(before === undefined ? {} : { before }),
        }) as typeof history
      } catch {
        return undefined
      }
      const events = Array.isArray(history?.events) ? history.events : []
      if (page === 0 && typeof history?.total === 'number') total = history.total
      const end = before ?? total
      const start = end === undefined ? 0 : Math.max(0, end - events.length)
      pages.unshift({ start, events })
      const cursor = history?.nextCursor
      if (typeof cursor !== 'number' || cursor <= 0) break
      before = cursor
    }
    // Forward through the merged log: the Nth `turn/end` is the boundary of turn N.
    let seen = 0
    for (const page of pages) {
      for (let offset = 0; offset < page.events.length; offset += 1) {
        const event = page.events[offset] as { type?: unknown; seq?: unknown } | undefined
        if (event?.type !== 'turn/end') continue
        seen += 1
        if (seen !== turn) continue
        if (typeof event.seq === 'number' && Number.isFinite(event.seq)) return Math.trunc(event.seq)
        return page.start + offset
      }
    }
    return undefined
  }

  async listPresets(): Promise<PresetList> {
    const raw = await this.connection.client.request('preset/list', { sessionId: this.state.sessionId }) as {
      presets?: Array<Record<string, unknown>>
      defaultId?: unknown
      current?: unknown
    }
    const presets: PresetInfo[] = Array.isArray(raw?.presets)
      ? raw.presets.flatMap(entry => {
          const id = typeof entry?.id === 'string' ? entry.id : ''
          if (id.length === 0) return []
          return [{
            id,
            isDefault: entry?.isDefault === true,
            ...(typeof entry?.name === 'string' && entry.name.length > 0 ? { name: entry.name } : {}),
            ...(typeof entry?.description === 'string' && entry.description.length > 0 ? { description: entry.description } : {}),
            ...(typeof entry?.broken === 'string' && entry.broken.length > 0 ? { broken: entry.broken } : {}),
          }]
        })
      : []
    const list: PresetList = {
      presets,
      ...(typeof raw?.defaultId === 'string' && raw.defaultId.length > 0 ? { defaultId: raw.defaultId } : {}),
      ...(typeof raw?.current === 'string' && raw.current.length > 0 ? { current: raw.current } : {}),
    }
    if (list.current !== undefined) this.set({ preset: list.current })
    return list
  }

  async selectPreset(id: string): Promise<string> {
    const result = await this.connection.client.request('preset/select', {
      sessionId: this.state.sessionId, preset: id,
    }) as { preset?: unknown }
    const preset = typeof result?.preset === 'string' && result.preset.length > 0 ? result.preset : id
    this.set({ preset })
    return preset
  }

  async permissionCatalog(): Promise<{ options: Array<{ value: string; name: string; description?: string }>; defaultPreset?: string }> {
    const result = await this.connection.client.request('permission/catalog', {}) as {
      options?: Array<{ value?: unknown; name?: unknown; description?: unknown }>
      defaultPreset?: unknown
    }
    const options = Array.isArray(result?.options)
      ? result.options.map(option => ({
          value: String(option?.value ?? ''),
          name: String(option?.name ?? option?.value ?? ''),
          ...(typeof option?.description === 'string' && option.description.length > 0 ? { description: option.description } : {}),
        })).filter(option => option.value.length > 0)
      : []
    return {
      options,
      ...(typeof result?.defaultPreset === 'string' ? { defaultPreset: result.defaultPreset } : {}),
    }
  }

  async setWorkingDirectory(path: string): Promise<string> {
    const result = await this.connection.client.request('session/working-directory/set', {
      sessionId: this.state.sessionId, path,
    }) as { cwd?: unknown }
    const cwd = typeof result?.cwd === 'string' && result.cwd.length > 0 ? result.cwd : this.state.cwd
    this.set({ cwd })
    return cwd
  }

  private onRequest(method: string, params: unknown): Promise<unknown> {
    const p = (params ?? {}) as Record<string, any>
    if (method === 'approval/request') {
      return new Promise(resolve => {
        const sessionId = typeof p.sessionId === 'string' && p.sessionId.length > 0 ? p.sessionId : undefined
        const callId = typeof p.callId === 'string' && p.callId.length > 0 ? p.callId : undefined
        // A request for another session has no modal this screen could show: settle it
        // at once so that worker fails closed instead of parking behind an unseen prompt.
        if (sessionId !== undefined && sessionId !== this.state.sessionId) {
          resolve({ outcome: 'cancelled' })
          return
        }
        const id = this.nextApprovalId(callId)
        let settled = false
        const pending: PendingApproval = {
          id,
          ...(sessionId === undefined ? {} : { sessionId }),
          ...(callId === undefined ? {} : { callId }),
          toolName: String(p.toolName ?? 'tool'),
          ...(p.reason === undefined ? {} : { reason: String(p.reason) }),
          resolve: (result) => {
            if (settled) return
            settled = true
            this.approvalQueue = this.approvalQueue.filter(entry => entry.id !== id)
            resolve(result)
            // The modal keeps showing whatever is on screen; only advance it when the
            // request it was showing is the one that just settled.
            if (this.state.pendingApproval?.id === id) this.set({ pendingApproval: this.approvalQueue[0] })
          },
        }
        this.approvalQueue = [...this.approvalQueue, pending]
        // Another request may already be on screen: queue behind it rather than
        // replacing it, so the prompt the user is reading keeps its identity.
        if (this.state.pendingApproval === undefined) this.set({ pendingApproval: pending })
      })
    }
    if (method === 'user-question/ask') {
      if (typeof p.sessionId === 'string' && p.sessionId !== this.state.sessionId) return Promise.resolve({ cancelled: true })
      const questions: QuestionItem[] = (Array.isArray(p.questions) ? p.questions : []).map((raw: any): QuestionItem => {
        const options: QuestionOption[] = Array.isArray(raw?.options)
          ? raw.options
              .map((option: any): QuestionOption => ({
                label: String(option?.label ?? ''),
                ...(typeof option?.description === 'string' && option.description.length > 0 ? { description: option.description } : {}),
              }))
              .filter((option: QuestionOption) => option.label.length > 0)
          : []
        return {
          id: String(raw?.id ?? ''),
          question: String(raw?.question ?? ''),
          ...(typeof raw?.detail === 'string' && raw.detail.length > 0 ? { detail: raw.detail } : {}),
          ...(typeof raw?.header === 'string' && raw.header.length > 0 ? { header: raw.header } : {}),
          ...(options.length > 0 ? { options } : {}),
          ...(raw?.multiSelect === true ? { multiSelect: true } : {}),
          ...(raw?.intent !== null && typeof raw?.intent === 'object' ? { intent: raw.intent as Record<string, unknown> } : {}),
        }
      })
      if (questions.length === 0) return Promise.resolve({ cancelled: true })
      return new Promise(resolve => {
        const pending: PendingQuestion = {
          ...(typeof p.requestId === 'string' ? { requestId: p.requestId } : {}),
          questions,
          resolve: (result) => {
            this.set({ pendingQuestion: undefined })
            resolve(result)
          },
        }
        this.set({ pendingQuestion: pending })
      })
    }
    throw new Error(`unhandled server request ${method}`)
  }

  private onNotification(method: string, params: unknown): void {
    const p = (params ?? {}) as Record<string, any>
    if (method === 'dsh-tui/stream') {
      if (p.sessionId === this.state.sessionId) this.onStream((p.chunk ?? {}) as Record<string, any>)
      return
    }
    if (method === 'dsh-tui/worker-progress') {
      traceWorkerProgress(p)
      if (p.sessionId === this.state.sessionId) this.onWorkerProgress(p)
      return
    }
    if (method === 'dsh-tui/trunk-progress') {
      if (p.sessionId === this.state.sessionId) this.onTrunkProgress(p)
      return
    }
    if (method === 'session.event') {
      if (p.sessionId === this.state.sessionId) this.onEvent((p.event ?? {}) as Record<string, any>)
      return
    }
    if (method === 'session.status') {
      if (p.sessionId !== this.state.sessionId) return
      if (p.status === 'running') {
        this.set({
          status: 'running', inFlight: true, stopping: false, programOutcome: undefined,
          ...(this.state.runStartedAt === undefined ? { runStartedAt: Date.now() } : {}),
        })
      } else {
        this.stepStartedAt = undefined
        this.set({
          status: 'idle', inFlight: false, live: emptyLive(), draft: undefined, stopping: false, workerProgress: {},
          runStartedAt: undefined, streamStartedAt: undefined, stepChars: 0, streamChars: 0,
        })
      }
      return
    }
    if (method === 'user-question.cancelled') {
      const pending = this.state.pendingQuestion
      if (pending !== undefined && (typeof p.requestId !== 'string' || pending.requestId === undefined || p.requestId === pending.requestId)) {
        pending.resolve({ cancelled: true })
      }
      return
    }
    if (method === 'session.query.completed') {
      if (p.sessionId === this.state.sessionId) this.set({ inFlight: false })
    }
  }

  private onTrunkProgress(p: Record<string, any>): void {
    const type = typeof p.type === 'string' ? p.type : ''
    const attemptId = typeof p.attemptId === 'string' ? p.attemptId : ''
    if (type === 'start') {
      if (this.state.draft !== undefined) this.set({ draft: undefined })
      return
    }
    if (type !== 'text-delta' && type !== 'reasoning-delta') return
    if (this.state.live.text.length > 0 || this.state.live.reasoning.length > 0) return
    const text = typeof p.text === 'string' ? p.text : ''
    if (text.length === 0) return
    const previous = this.state.draft
    const base = previous !== undefined && previous.attemptId === attemptId
      ? previous
      : { attemptId, text: '', reasoning: '', startedAt: Date.now() }
    const draft: TrunkDraft = type === 'text-delta'
      ? { ...base, text: base.text + text }
      : { ...base, reasoning: base.reasoning + text }
    this.set({ draft })
  }

  private onStream(chunk: Record<string, any>): void {
    const live = this.state.live
    switch (chunk.type) {
      case 'text-delta':
        if (typeof chunk.text === 'string' && chunk.text.length > 0) {
          const length = chunk.text.length
          this.set({
            live: { ...live, text: live.text + chunk.text },
            streamChars: this.state.streamChars + length,
            stepChars: this.state.stepChars + length,
            ...(this.state.streamStartedAt === undefined ? { streamStartedAt: Date.now() } : {}),
            ...(this.state.draft === undefined ? {} : { draft: undefined }),
          })
        }
        break
      case 'reasoning-delta':
        if (typeof chunk.text === 'string' && chunk.text.length > 0) {
          const length = chunk.text.length
          this.set({
            live: { ...live, reasoning: live.reasoning + chunk.text },
            streamChars: this.state.streamChars + length,
            stepChars: this.state.stepChars + length,
            ...(this.state.streamStartedAt === undefined ? { streamStartedAt: Date.now() } : {}),
            ...(this.state.draft === undefined ? {} : { draft: undefined }),
          })
        }
        break
      case 'finish':
        this.set({ streamStartedAt: undefined, stepChars: 0, draft: undefined })
        break
      case 'tool-call-delta': {
        const index = typeof chunk.index === 'number' ? chunk.index : 0
        const existing = live.tools[index] ?? { name: '', args: '' }
        const tool: LiveTool = {
          ...existing,
          ...(typeof chunk.name === 'string' && chunk.name.length > 0 ? { name: chunk.name } : {}),
          ...(typeof chunk.id === 'string' ? { id: chunk.id } : {}),
          args: existing.args + String(chunk.argumentsDelta ?? ''),
        }
        this.set({ live: { ...live, tools: { ...live.tools, [index]: tool } }, ...(this.state.draft === undefined ? {} : { draft: undefined }) })
        break
      }
      case 'usage': {
        const usage = normalizeUsage(chunk.usage)
        if (usage !== undefined) this.set({ usage })
        break
      }
      default:
        break
    }
  }

  private onEvent(event: Record<string, any>): void {
    const data = (event.data ?? {}) as Record<string, any>
    const time = typeof event.time === 'number' ? event.time : Date.now()
    switch (event.type) {
      case 'step/start': {
        this.stepStartedAt = time
        break
      }
      case 'permission/preset': {
        if (typeof data.preset === 'string' && data.preset.length > 0) this.set({ permissionPreset: data.preset })
        break
      }
      case 'agent-preset/selected': {
        if (typeof data.agentPreset === 'string' && data.agentPreset.length > 0) this.set({ preset: data.agentPreset })
        break
      }
      case 'command/done': {
        const text = typeof data.text === 'string' ? data.text.trim() : ''
        const kind = typeof data.kind === 'string' ? data.kind : 'success'
        if (text.length > 0) {
          if (kind === 'success' || kind === 'ok') this.addInfo(text.split('\n').map(line => [{ text: line }]))
          else this.addNotice(text, kind === 'error' || kind === 'failure' ? 'err' : 'dim')
        } else if (kind !== 'success' && kind !== 'ok') {
          this.addNotice(`command ${kind}`, 'err')
        }
        break
      }
      case 'compaction/end': {
        this.addNotice(COMPACTION_NOTICE, 'dim')
        break
      }
      case 'session/title': {
        const title = data.title ?? data.name ?? data.text
        if (typeof title === 'string') this.set({ title })
        break
      }
      case 'assistant/message': {
        const blocks = (data.message?.content ?? []) as Array<Record<string, any>>
        const reasoning = blocks.filter(block => block.type === 'reasoning').map(block => String(block.text ?? block.thinking ?? '')).join('')
        const text = blocks.filter(block => block.type === 'text').map(block => String(block.text ?? '')).join('')
        const items = [...this.state.items]
        if (reasoning.trim().length > 0) {
          const { title, body } = reasoningTitle(reasoning)
          items.push({ id: this.nextId++, kind: 'reasoning', title, body, text: reasoning })
        }
        if (text.trim().length > 0) items.push({ id: this.nextId++, kind: 'assistant', text })
        const usage = data.usage === undefined ? this.state.usage : (normalizeUsage(data.usage) ?? this.state.usage)
        let tokensPerSec = this.state.tokensPerSec
        const outputTokens = typeof data.usage?.outputTokens === 'number' ? data.usage.outputTokens : undefined
        if (outputTokens !== undefined && outputTokens > 0 && this.stepStartedAt !== undefined) {
          const seconds = (time - this.stepStartedAt) / 1000
          if (seconds > 0.05) tokensPerSec = outputTokens / seconds
        }
        this.stepStartedAt = undefined
        this.set({
          items, live: emptyLive(), draft: undefined, streamStartedAt: undefined, stepChars: 0,
          ...(usage === undefined ? {} : { usage }),
          ...(tokensPerSec === undefined ? {} : { tokensPerSec }),
        })
        break
      }
      case 'tool/call': {
        if (this.state.streamStartedAt !== undefined) this.set({ streamStartedAt: undefined, stepChars: 0 })
        this.append({
          id: this.nextId++, kind: 'tool-call',
          callId: String(data.callId ?? ''), name: String(data.name ?? 'tool'), args: String(data.arguments ?? ''),
          startedAt: time,
        })
        break
      }
      case 'tool/result': {
        const message = (data.message ?? {}) as Record<string, any>
        const callId = String(message.toolCallId ?? data.callId ?? '')
        let name = 'tool'
        let startedAt: number | undefined
        for (let index = this.state.items.length - 1; index >= 0; index--) {
          const item = this.state.items[index]
          if (item?.kind === 'tool-call' && (callId === '' || item.callId === callId)) {
            name = item.name
            startedAt = item.startedAt
            break
          }
        }
        const output = cleanToolOutput(textFromBlocks(message.content))
        const flare = flareWorkerResult(name, output)
        const failed = data.error !== undefined || message.isError === true || (flare !== undefined && !flare.success)
        const diffs = diffsFromMeta(data.meta)
        const errorText = data.error === undefined ? undefined : String(data.error?.reason ?? data.error?.code ?? 'failed')
        this.clearWorkerProgress(callId)
        this.append({
          id: this.nextId++, kind: 'tool-result', callId, name,
          status: failed ? 'error' : 'ok',
          output,
          ...(diffs === undefined ? {} : { diffs }),
          ...(startedAt === undefined ? {} : { durationMs: Math.max(0, time - startedAt) }),
          ...(errorText === undefined ? {} : { errorText }),
        })
        break
      }
      case 'turn/end': {
        // A completed turn is a rewind point: snapshot the working tree in the
        // background (never blocking the UI, never failing the turn) so `/rewind`
        // has a tree to restore for this turn.
        this.turnCount += 1
        // Background, cancellable with the session, and a failure shows up once as a
        // warn notice (`captureCheckpoint`) rather than a turn with no rewind point.
        // Tracked so a `/rewind` issued before it finishes waits for it (audit S16).
        this.trackCapture(this.captureCheckpoint(
          this.turnCount,
          typeof event.seq === 'number' && Number.isFinite(event.seq) ? event.seq : undefined,
        ))
        const rawReason = data.reason
        const kind = typeof rawReason === 'string' ? rawReason : String(rawReason?.kind ?? 'ended')
        const why = typeof rawReason === 'object' && rawReason !== null && rawReason.reason !== undefined
          ? String(typeof rawReason.reason === 'string' ? rawReason.reason : rawReason.reason?.kind ?? '')
          : undefined
        const outcome = kind === 'completed' ? 'completed' : kind === 'aborted' ? 'interrupted' : kind
        const durationMs = this.state.runStartedAt === undefined ? undefined : Math.max(0, time - this.state.runStartedAt)
        this.set({
          items: [...this.state.items, {
            id: this.nextId++, kind: 'turn-end', outcome,
            ...(why === undefined || why.length === 0 ? {} : { reason: why }),
            ...(durationMs === undefined ? {} : { durationMs }),
          }],
          workerProgress: {}, draft: undefined,
          programOutcome: turnOutcomeFromReason(rawReason),
        })
        break
      }
      case 'error': {
        const message = data.message ?? data.error?.message ?? data.reason ?? JSON.stringify(data)
        this.addNotice(`error: ${typeof message === 'string' ? message : JSON.stringify(message)}`, 'err')
        break
      }
      default:
        break
    }
  }

  async close(): Promise<void> {
    if (this.closing) return
    this.closing = true
    // No modal survives the controller: settle what is queued before the pipe closes.
    this.cancelApprovals()
    // Kill any checkpoint capture still running: its git child has no session left to
    // record a tree for (audit S13).
    this.resetCaptureAbort()
    await this.connection.close()
  }
}
