import { randomUUID } from 'node:crypto'
import { appendFileSync } from 'node:fs'
import type { Connection, ConnectionExit } from '../dsh/connection.js'
import { environmentSecretValues, redactSecrets } from '../core/redact.js'
import { dshProcessEnv } from '../dsh/spawn.js'
import { VERSION } from '../version.js'
import { BRIDGE_METHODS, BRIDGE_PROTOCOL_VERSION, BRIDGE_STREAM_NOTIFICATION } from '../core/bridge-contract.js'
import type {
  ApprovalOutcome, Catalog, CatalogModel, ForkInfo, Item, LiveState, LiveTool, ModelDetails,
  PendingApproval, PendingQuestion, PresetInfo, PresetList, QuestionAnswer, QuestionItem,
  QuestionOption, QuestionResult, ResumeInfo, RewindInfo, RewindTarget, SessionState,
  SessionStatus, SessionUsage, ShellItem, ThinkingMode, TrunkDraft, Usage, WorkerActivity, WorkerProgress,
} from '../core/session.js'
import { cleanToolOutput, diffsFromMeta, textFromBlocks, type FileDiff } from '../core/tools.js'
import { turnOutcomeFromReason, type ProgramTurnOutcome } from '../core/programStatus.js'
import { COMPACTION_NOTICE, countTurnEnds, createCompactionBoundaryTracker, replayEvents, turnCountAuthority } from '../core/replay.js'
import { availableNativeCommands } from '../dsh/profile.js'
import {
  captureBaselineCheckpoint,
  captureFailureFor,
  captureTurnCheckpoint,
  checkpointMissReason,
  checkpointPinRef,
  checkpointRewindPinKey,
  clearPendingRewind,
  clearRewindState,
  ensureCheckpointTreeAvailable,
  isGitWorkTree,
  latestStoredCheckpoint,
  loadCheckpoints,
  loadPendingRewind,
  pinCheckpointTree,
  pinRecoveryTree,
  pruneCheckpoints,
  readCheckpointPinTree,
  releaseRecoveryPinsForTree,
  restoreGitTree,
  RESTORE_SNAPSHOT_PIN_KEY,
  RESTORE_TARGET_PIN_KEY,
  saveCheckpoint,
  savePendingRewind,
  saveRewindState,
  snapshotWorkingTree,
  unpinCheckpointTree,
  verifyCheckpointRepoRoot,
  type CheckpointResult,
  type PendingRewindRecord,
  type RewindState,
  type TurnCheckpoint,
} from '../state/checkpoints.js'
import { reasoningTitle, type Span } from './lines.js'
import type { ModelRoute, ResolvedTarget, SessionSummary } from '../types.js'
import { resolveProfile } from '../profiles/resolve.js'
import type { ProfileExtension, ProfileNotificationHost } from '../profiles/types.js'
import { DeferredConnection } from './deferred-connection.js'

// The session data types (items, state, rewind and question shapes) live in
// `src/core/session.ts` so the renderer, the replayer and the profiles can read them
// without importing the controller. Re-exported here, where callers and tests have always
// found them.
export type {
  ApprovalOutcome, Catalog, CatalogModel, ForkInfo, Item, LiveState, LiveTool, ModelDetails,
  PendingApproval, PendingQuestion, PresetInfo, PresetList, QuestionAnswer, QuestionItem,
  QuestionOption, QuestionResult, ResumeInfo, RewindInfo, RewindTarget, SessionSpan,
  SessionState, SessionStatus, SessionUsage, ShellItem, ThinkingMode, TrunkDraft, Usage, WorkerActivity, WorkerProgress,
} from '../core/session.js'
// The protocol version is the shared bridge contract (`src/core/bridge-contract.ts`);
// re-exported here because callers and tests have always read it from the controller.
export { BRIDGE_PROTOCOL_VERSION }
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
/**
 * How long a staged `/rewind` marker may sit on disk before recovery stops trusting it.
 *
 * A marker older than this is no longer evidence that the process died mid-restore: the
 * state directory may have been copied, restored from a backup, or simply left alone for
 * days, and auto-restoring then would revert a working tree nobody asked to move. Recovery
 * refuses the auto-restore and clears the marker instead of overwriting anything.
 */
export const PENDING_REWIND_MAX_AGE_MS = 24 * 60 * 60 * 1000

/**
 * One session-log event with the absolute index it occupies in the merged log, so a
 * rewind boundary can be answered as the event's own `seq` when it carries one and as
 * that index otherwise (the two spellings `session/fork`'s `at` accepts).
 */
interface SessionLogEntry {
  event: { type?: unknown; seq?: unknown } | undefined
  index: number
}

/** The session log as `readSessionLog` walks it back from the newest page. */
interface SessionLogView {
  entries: SessionLogEntry[]
  /** The bridge's reported log length, when `session/history` sent one. */
  total?: number
}

/** The position an entry names in the log: its own `seq` when it has one, else its index. */
function eventPosition(entry: SessionLogEntry): number {
  const seq = entry.event?.seq
  return typeof seq === 'number' && Number.isFinite(seq) ? Math.trunc(seq) : entry.index
}

/**
 * How far the log reaches: its event count (never less than the total the bridge
 * reported) and the highest position any event claims. A recorded `seq` is out of
 * bounds only when it clears both — an event `seq` is a monotonic id, not a dense
 * index, so `seq >= eventCount` alone is normal in a log that carries seqs.
 */
function sessionLogBounds(log: SessionLogView): { length: number; maxPosition: number } {
  let maxPosition = -1
  for (const entry of log.entries) {
    const position = eventPosition(entry)
    if (position > maxPosition) maxPosition = position
  }
  return { length: Math.max(log.entries.length, log.total ?? 0), maxPosition }
}

/** The Nth `turn/end` boundary: the event's own `seq` when it has one, else its index. */
function turnBoundaryIn(log: SessionLogView | undefined, turn: number): number | undefined {
  if (log === undefined) return undefined
  let seen = 0
  for (const entry of log.entries) {
    if (entry.event?.type !== 'turn/end') continue
    seen += 1
    if (seen !== turn) continue
    const seq = entry.event?.seq
    if (typeof seq === 'number' && Number.isFinite(seq)) return Math.trunc(seq)
    return entry.index
  }
  return undefined
}

/**
 * The position of the first compaction boundary strictly after `position`, when the log
 * has one: the model's history was summarized there, so what a fork would replay of the
 * target's turns is no longer the surface the checkpoint was captured on.
 *
 * The log is walked in order through one {@link createCompactionBoundaryTracker}, so each
 * `compaction/summary` is credited to its own attempt: a prune-only standalone
 * `compaction/end` after an earlier summary compaction is not a boundary, and a checkpoint
 * captured after that compaction stays replayable (Round-3 R15).
 */
function compactionBoundaryAfter(log: SessionLogView, position: number): number | undefined {
  const compactionEvents = createCompactionBoundaryTracker()
  for (const entry of log.entries) {
    if (!compactionEvents.observe(entry.event)) continue
    const at = eventPosition(entry)
    if (at > position) return at
  }
  return undefined
}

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

/**
 * Add one settled request's usage to the session total. Called exactly once per
 * `assistant/message` (the authoritative per-step usage) — never from the mid-step
 * stream `usage` chunk, which repeats the same request's numbers.
 */
function accumulateSessionUsage(previous: SessionUsage | undefined, usage: Usage): SessionUsage {
  const base = previous ?? { requests: 0, freshInputTokens: 0, cacheReadTokens: 0, outputTokens: 0 }
  return {
    requests: base.requests + 1,
    freshInputTokens: base.freshInputTokens + (usage.inputTokens ?? 0),
    cacheReadTokens: base.cacheReadTokens + (usage.cacheReadTokens ?? 0),
    outputTokens: base.outputTokens + (usage.outputTokens ?? 0),
  }
}

/**
 * The connection-derived facts the controller's state and active profile are built from:
 * parse once in the constructor for a live connection, and again in `attach()` when a
 * deferred (connecting-shell) controller adopts the real one.
 */
interface ConnectionFacts {
  capabilities: { dshTui?: { version?: number; methods?: string[]; profile?: unknown } } | undefined
  route: ModelRoute
  bridgeMethods: string[]
  /** Opaque, profile-owned facts the bridge advertised (`capabilities.dshTui.profile`). */
  bridgeProfile: Record<string, unknown> | undefined
  nativeCommands: ReadonlySet<string> | undefined
  profile: ProfileExtension
}

/** One session's conversation state, fed by the bridge's notifications and server requests. */
export class SessionController {
  private state: SessionState
  private readonly listeners = new Set<() => void>()
  private nextId = 1
  private closing = false
  /**
   * Whether the bridge child has exited (Round-5 U18).
   *
   * A prompt parked on a checkpoint capture when the child dies must not be sent against the
   * dead pipe after the capture settles — its `session/query` would reject (or hang on the
   * closing connection) and its fallback title would name a turn dsh never saw. Set by
   * {@link onChildExit}; every admission check reads it.
   */
  private childTerminated = false
  /**
   * How old a staged `/rewind` marker may be before recovery refuses to auto-restore it
   * ({@link PENDING_REWIND_MAX_AGE_MS}). A field rather than a constant so a caller — a
   * test, or a future profile knob — can tighten or widen the window without a fake clock.
   */
  private pendingRewindMaxAgeMs = PENDING_REWIND_MAX_AGE_MS
  /**
   * The outcome of the last `turn/end` in this session (`completed`, `interrupted`, `error`…).
   * Only a completed turn lets the queued follow-up prompts drain automatically; a failed or
   * cancelled turn leaves the queue parked for the user to inspect.
   */
  private lastTurnOutcome: string | undefined
  /**
   * How many `session/query` requests are still unacknowledged in this session.
   *
   * A `session.query.completed` for an earlier turn can arrive AFTER the queue already
   * submitted the next turn (the completion travels independently of `turn/end` and
   * `session.status`). Clearing `inFlight` on that late notification would make the TUI
   * believe the new turn is finished and let a `steer` fire a duplicate `session/query`,
   * so only the completion of the LAST outstanding query settles the turn.
   *
   * Where `session/query` receipts carry a `kind` (the installed SDK always does), the
   * receipt decides what a completion is worth: see {@link pendingQueryReceipts},
   * {@link pendingCommandCompletions} and {@link earlyCommandCompletions}.
   */
  private pendingQueryCompletions = 0
  /**
   * `session/query` requests whose receipt (`SessionQueryResult`) has not resolved yet.
   *
   * The receipt names what was sent: `{ kind: 'prompt' }` (an ordinary prompt — it has NO
   * `session.query.completed`; the turn settles via `session.status`/`turn/end`),
   * `{ kind: 'command', execution: { commandId } }` (a native command — its lifecycle ends
   * with one `session.query.completed` carrying that `commandId`), or anything else (an
   * older server, which still answers with one anonymous completion). Counting an ordinary
   * prompt as a pending completion is what left the TUI busy forever, since nothing ever
   * decrements it (review B01).
   */
  private pendingQueryReceipts = 0
  /**
   * Command ids of native-command queries sent here whose `session.query.completed` has not
   * arrived yet. A completion settles the turn only when one of these (or an anonymous
   * legacy count) was actually outstanding.
   */
  private pendingCommandCompletions = new Set<string>()
  /**
   * `session.query.completed` ids that arrived BEFORE their receipt resolved: the SDK
   * delivers a command's lifecycle notifications ahead of the `session/query` response on
   * the same stream, so the receipt consumes its completion from here instead of waiting
   * for one that already came.
   */
  private earlyCommandCompletions: Set<string> = new Set()
  /**
   * Anonymous `session.query.completed` notifications that arrived while a receipt was
   * still in flight (an older server without correlated ids): the receipt takes one of
   * these instead of counting a completion that already came.
   */
  private earlyQueryCompletions = 0
  /**
   * True while the queue was parked by an interrupted or failed turn. A parked queue is
   * only released when the user re-queues, pops it back or clears it — never by a later
   * completed turn of some other prompt.
   */
  private queueParked = false
  /**
   * Nesting depth of the session-switch lock: `/fork` and `/rewind` finish by entering
   * their child through the same resume path, and that inner call belongs to the switch
   * already in flight — it must not refuse itself, and only the outermost finish clears
   * `state.switching`.
   */
  private switchDepth = 0
  /**
   * True only while the switch is still leaving the OLD session: from `withSwitch`'s entry
   * until `enterSession` commits the new `sessionId` (or the switch unwinds). Prompts raised
   * in that window belong to a session that is going away and are cancelled; once the new
   * session is committed — during the baseline capture, say — a prompt addressed to it is a
   * genuine prompt and is shown, while one naming the old session is still cancelled by its
   * session id.
   */
  private switchingAway = false
  /**
   * Monotonic admission generation: bumped synchronously by `cancel()` (review S06,
   * re-audit H03).
   *
   * `submit` and `steer` echo the prompt and then wait for the predecessor turn's checkpoint
   * capture (`settleCapture`) before they dispatch. `cancel()` bumps this generation in the
   * same tick it sends `session/cancel`, so a prompt still parked on a capture sees that the
   * user cancelled it while it waited: it must not reach dsh after the cancel and start a
   * brand-new turn for a prompt nobody is waiting for.
   */
  private admissionGen = 0
  /**
   * Optimistic `user` echoes written for prompts that have not reached dsh yet, by item id:
   * the admission they were booked under (`admissionGen`), their session, and whether they
   * were an ordinary prompt (`submit`) rather than a steer (Round-3 R21).
   *
   * `submit`/`steer` append the user item before they wait for the predecessor turn's
   * checkpoint capture, so the composer looks instant while the prompt is parked. An
   * admission invalidated in that window never reaches dsh — a `cancel()` bumps the
   * generation in the same tick it sends `session/cancel`, a switch or a rewind bumps it in
   * `withSwitch` — so the entry is dropped from the transcript instead of staying there as
   * a message the assistant never saw.
   *
   * The ids are published on the state as `pendingEchoIds` so the renderer keeps those
   * echoes in its mutable tail: an inline `<Static>` that printed one could not take it back
   * when the item is dropped (Round-4 T17).
   */
  private readonly pendingEchoes = new Map<number, { sessionId: string; admission: number; prompt: boolean }>()
  /**
   * Transcript ids of the local `!<command>` shells this session has actually launched
   * (admitted and not yet settled), registered by the UI through {@link awaitShellAdmission}
   * (Round-3 R06).
   *
   * A local shell writes straight into the working tree, and `/rewind` rewrites that tree
   * from a checkpoint, so the two must never overlap: while any entry is here `rewindSession`
   * refuses to start instead of restoring files under a command that is still writing.
   */
  private readonly activeShells = new Set<number>()
  private stepStartedAt: number | undefined
  /** Approval requests waiting for an answer, oldest first; `state.pendingApproval` is the head. */
  private approvalQueue: PendingApproval[] = []
  private approvalSeq = 0
  /**
   * User-question requests waiting to be asked, oldest first; `state.pendingQuestion` is
   * the head. Parallel tool calls can each ask: replacing the unanswered one would leave
   * its RPC promise hanging forever, so they queue and are answered in turn.
   */
  private questionQueue: PendingQuestion[] = []
  private nativeCommands: ReadonlySet<string> | undefined
  /**
   * The placeholder connection a deferred controller was built with, until `attach()`
   * adopts the real one (v0.6.2 Pass 2 P4). `undefined` once attached — or for a
   * controller constructed directly from a live connection.
   */
  private deferredProxy: DeferredConnection | undefined
  /**
   * Prompts and slash commands submitted while `state.connecting` was true, oldest first.
   * They are dispatched in order once the connection attaches and any startup
   * resume/continue has finished; while they wait, an echoed prompt is a pending echo
   * (`pendingEchoIds`), so no renderer commits it to an append-only `<Static>`.
   */
  private connectingQueue: Array<{ text: string; echo: boolean; display?: string; echoId?: number; mirrored?: boolean }> = []
  /**
   * Startup work registered before the connection attaches (a `--resume <id>` or
   * `-c`/`--continue` resume): `attach()` awaits it before releasing the connecting
   * queue, so an early prompt lands in the resumed session.
   *
   * The task returns `false` when it could not select the session the user asked for
   * (v0.6.4 H03): the connecting queue is then held back instead of being dispatched onto
   * a fresh session nobody chose.
   */
  private startupTask: (() => Promise<boolean | void>) | undefined
  /**
   * Whether the parked follow-up queue was parked by a failed startup selection
   * (v0.6.4 H03). An explicit submit — the user pressing Enter on the restored draft they
   * edited — releases that parking so the follow-ups drain normally again.
   */
  private startupParked = false
  /**
   * Whether the draft the failed startup selection handed back has actually been adopted
   * into the composer (v0.6.5 N11).
   *
   * The restored head prompt can sit behind an unrelated draft the user still has to
   * submit (`three`); the parked follow-ups behind it must not release until the restored
   * prompt itself has reached the composer and been submitted, or `second` would drain
   * while `first` was still unsent in the composer.
   */
  private startupDraftAdopted = false
  /**
   * The exact draft text {@link failStartupSelection} handed back (v0.6.6 Piece 1 review).
   *
   * Only the startup-restored draft may flip {@link startupDraftAdopted} when the composer
   * adopts it: a steer that failed and handed its text back through `restoredDraft` is an
   * unrelated draft, and treating it as the startup draft would unpark the failed-resume
   * follow-ups while the startup draft was still unsent (the v0.6.5 N11 park).
   */
  private startupRestoredDraft: string | undefined
  /**
   * The ordered follow-up queue with each entry's echo flag (v0.6.5 N03), mirrored 1:1 onto
   * `state.queuedPrompts`.
   *
   * A queued native slash command (`/permission read-only`, submitted with `echo: false`)
   * drains in order like a prompt, so the plain string list cannot say whether the entry
   * that drains next appends a user row. `state.queuedPrompts` stays the visible projection
   * of this list (queue strip, `↑` pop, `Esc` clear).
   */
  private queuedEntries: Array<{ text: string; echo: boolean; display?: string }> = []
  /**
   * The native slash command whose `session/query` is in flight (v0.6.5 N03).
   *
   * A native command settles through `session.query.completed` — it emits no `turn/end` —
   * so `settleQueryTurn` uses this to mark the command's outcome and release (or park) the
   * queue behind it instead of leaving the follow-up stuck forever.
   */
  private inFlightCommandText: string | undefined
  /**
   * The `commandId` the bridge's `session/query` receipt named for the in-flight native
   * command, once it has resolved (v0.6.5 review). A `command/done` event that carries a
   * `commandId` is correlated against this so a stale or foreign command's failure never
   * parks this controller's queue.
   */
  private inFlightCommandId: string | undefined
  /**
   * Command ids a `command/done` failure was reported for before the `session/query` receipt
   * named the in-flight command: when the receipt later carries a matching id the failure is
   * attributed to it. Bounded, and cleared with the completion tracking.
   */
  private earlyFailedCommandIds = new Set<string>()
  /** Whether the in-flight native command failed (rejects, error completion or error event). */
  private inFlightCommandFailed = false
  /**
   * The first `session/query` a `submit()` started on this session, while the server is still
   * admitting it (v0.6.6 Residual N13).
   *
   * Created synchronously at the start of `submit()` — before a checkpoint capture is awaited
   * — and settled `true` once `session/query` resolves (the server now knows the session and
   * its turn) or `false` when it fails, is cancelled or is invalidated. A `steer()` that
   * arrives in the same stdin chunk as the first `Enter` awaits this promise before sending
   * `session/steer`: steering a session dsh has not admitted yet answers `unknown session`.
   */
  private pendingQueryAdmission: {
    sessionId: string
    gen: number
    promise: Promise<boolean>
    settle: (admitted: boolean) => void
  } | undefined
  /**
   * Completed turns in the current session: a rewind checkpoint is keyed by it.
   * Seeded from a replayed log on resume, reset by `/new`.
   */
  private turnCount = 0
  /**
   * Whether {@link turnCount} is the session's authoritative absolute turn count.
   *
   * It is known for a session opened fresh here (the count starts at 0 and every `turn/end`
   * increments it) and after a complete history replay. It is unknown when a resume could
   * not read the whole log — a stock bridge with no `session/history`, a page that failed,
   * or a log longer than the replay limit — because the next `turn/end` would then be
   * numbered from a count that does not name the same boundaries dsh does, and its
   * checkpoint would displace the one already stored for that number, or mint a false entry
   * ahead of a real one (review S07, re-audit H02). While the count is unknown no numbered
   * checkpoint is written at all — the `turn/end` capture and the baseline included — a
   * numbered `/rewind` refuses with {@link turnCountUnknownReason}, and `/rewind 0` restores
   * the newest restorable stored checkpoint instead of filtering by the guessed count.
   */
  private turnCountAuthoritative = true
  /** Why {@link turnCountAuthoritative} is false; undefined while the count is known. */
  private turnCountUnknownReason: string | undefined
  /**
   * The prompt that started each completed turn, indexed by `turn - 1` — what the rewind
   * picker lists and refills the composer with.
   *
   * Recorded per TURN, not per user message: a steered follow-up inside a turn belongs to
   * that turn and must not become the next turn's label (review B05). A turn with no user
   * message (a native command's turn) holds `''`. Seeded from the replayed log on resume
   * (`ReplayResult.turnPrompts`) and extended at every live `turn/end`.
   */
  private turnPrompts: string[] = []
  /**
   * The prompt that started the turn now running, recorded when it was submitted or
   * steered and moved into {@link turnPrompts} at its `turn/end`.
   */
  private pendingTurnPrompt: string | undefined
  /**
   * Aborts the checkpoint captures this session started. A capture runs in the
   * background against the working tree, so closing the session or switching to
   * another one kills the `git` child that is running instead of leaving it behind
   * (audit S13).
   */
  private captureAbort = new AbortController()
  /**
   * Every checkpoint capture this session started that is still running, not just the
   * newest one: a turn's capture runs in the background, so two turns can overlap (a slow
   * `git write-tree` for turn N while turn N+1's capture finishes first). A rewind waits
   * for ALL of them before choosing a checkpoint — a capture that lands after the restore
   * would record the *restored* files as that turn's checkpoint, losing the turn's own
   * work from disk and from the store (audit S16).
   */
  private readonly capturesInFlight = new Set<Promise<void>>()
  /**
   * The last capture failure a notice was already shown for: a failure that repeats
   * (a directory that is not a git work tree fails on every turn) warns once.
   */
  private captureWarned: string | undefined
  /**
   * The last "numbered checkpoint skipped" notice shown while the absolute turn count is
   * unknown: a session that cannot be numbered writes no checkpoint at all, and the same
   * skip text repeating on every turn is warned about once (re-audit H02). Cleared when
   * the count becomes authoritative again.
   */
  private checkpointSkipNotice: string | undefined
  /**
   * Classifies the live session's compaction events into attempts: a standalone
   * (`turn: null`) `compaction/end` only replaced history when its OWN attempt wrote a
   * `compaction/summary`, so this is what tells a completed compaction from a prune-only
   * or failed one before the live "Context compacted" notice is shown (review L01,
   * Round-3 R15). Fed every `compaction/start`, `compaction/summary` and
   * `compaction/end`; replaced with a fresh tracker when the session is replaced.
   */
  private liveCompaction = createCompactionBoundaryTracker()
  /**
   * The session-state surface a profile's notification handler may use: the
   * profile never reaches into the controller's private state directly.
   */
  readonly profileHost: ProfileNotificationHost
  /**
   * The active profile extension, resolved once for this connection: capability first
   * (the advertised `flare/*` methods or the composed profile rows), never the profile
   * name alone. The core calls its hooks instead of knowing Flare's surface itself.
   */
  profile: ProfileExtension
  /** The live connection: the real one, or the deferred placeholder until `attach()`. */
  private connection: Connection

  constructor(connection: Connection, deferred = false) {
    this.connection = connection
    // A deferred controller has no capabilities or rows yet: resolve the profile by the
    // target's profile name only, and let `attach()` make the capability-first decision.
    const facts: ConnectionFacts = deferred
      ? {
          capabilities: undefined,
          route: connection.route,
          bridgeMethods: [],
          bridgeProfile: undefined,
          nativeCommands: undefined,
          profile: resolveProfile({ profile: connection.target.profile }),
        }
      : this.connectionFacts(connection)
    this.nativeCommands = facts.nativeCommands
    this.profile = facts.profile
    this.state = {
      sessionId: randomUUID(),
      target: connection.target.name,
      profile: connection.target.profile,
      cwd: connection.target.cwd,
      title: '',
      route: facts.route,
      status: 'idle',
      inFlight: false,
      switching: false,
      ...(deferred ? { connecting: true } : {}),
      items: [this.bannerItem()],
      live: emptyLive(),
      workerProgress: {},
      hint: '',
      thinking: 'titles',
      bridgeMethods: facts.bridgeMethods,
      ...(facts.bridgeProfile === undefined ? {} : { bridgeProfile: facts.bridgeProfile }),
      profileExtension: this.profile,
      stepChars: 0,
      streamChars: 0,
      stopping: false,
      queuedPrompts: [],
    }
    if (deferred && connection instanceof DeferredConnection) this.deferredProxy = connection
    const self = this
    this.profileHost = {
      get state() { return self.state },
      set: (patch) => { self.set(patch) },
      addNotice: (text, style) => { self.addNotice(text, style) },
      append: (item) => { self.append(item) },
      nextItemId: () => self.nextId++,
      request: (method, params) => self.connection.client.request(method, params as object | undefined) as Promise<unknown>,
    }
    // Registered once: on a deferred controller these land on the placeholder, which
    // forwards them to the real client when `attach()` binds it.
    connection.client.onNotification((method, params) => { this.onNotification(method, params) })
    connection.client.onRequest((method, params) => this.onRequest(method, params))
    connection.onExit?.((exit) => { this.onChildExit(exit) })
    if (!deferred) this.afterConnectionBound(facts.capabilities)
  }

  /**
   * A controller for the connecting shell (v0.6.2 Pass 2 P4).
   *
   * The TUI mounts before `connect()` resolves, so it needs a controller whose state
   * already names the target (`state.connecting: true`, `state.target`, `state.profile`,
   * `state.cwd`, a provisional banner and route) and whose composer is live. It is backed
   * by a {@link DeferredConnection}: local reads work, RPCs queue until {@link attach}
   * adopts the real connection, and prompts or slash commands submitted meanwhile queue
   * and dispatch once it is attached (after any startup resume/continue registered
   * through {@link registerStartupTask}).
   */
  static pending(target: ResolvedTarget): SessionController {
    return new SessionController(new DeferredConnection(target), true)
  }

  /** Everything a live connection contributes to the controller's state and profile. */
  private connectionFacts(connection: Connection): ConnectionFacts {
    const capabilities = connection.capabilities as ConnectionFacts['capabilities']
    const bridgeMethods = capabilities?.dshTui?.methods ?? []
    // Opaque, profile-owned facts the bridge advertised (never read by the core): kept on the
    // state so the active profile can show provider facts such as an active `allowUnsafe`.
    const advertisedProfile = capabilities?.dshTui?.profile
    const bridgeProfile = advertisedProfile !== null && typeof advertisedProfile === 'object' && !Array.isArray(advertisedProfile)
      ? advertisedProfile as Record<string, unknown>
      : undefined
    return {
      capabilities,
      route: connection.route,
      bridgeMethods,
      bridgeProfile,
      nativeCommands: connection.rows === undefined ? undefined : availableNativeCommands(connection.rows),
      profile: resolveProfile({
        bridgeMethods,
        ...(connection.rows === undefined ? {} : { rows: connection.rows }),
        profile: connection.target.profile,
      }),
    }
  }

  /** Warn once when the attached bridge speaks a different protocol version. */
  private announceBridgeVersion(capabilities: ConnectionFacts['capabilities']): void {
    const bridgeVersion = capabilities?.dshTui?.version
    if (bridgeVersion !== undefined && bridgeVersion !== BRIDGE_PROTOCOL_VERSION) {
      this.addNotice(`bridge protocol v${bridgeVersion} (dsh-tui expects v${BRIDGE_PROTOCOL_VERSION}) — continuing with feature negotiation`, 'warn')
    }
  }

  /** Kick off the capability-gated initial reads a connection makes at startup. */
  private afterConnectionBound(capabilities: ConnectionFacts['capabilities']): void {
    this.announceBridgeVersion(capabilities)
    if (this.state.bridgeMethods.includes(BRIDGE_METHODS.llmModel)) void this.refreshContextWindow()
    if (this.state.bridgeMethods.includes(BRIDGE_METHODS.presetList)) void this.refreshPreset()
    if (this.state.bridgeMethods.includes(BRIDGE_METHODS.permissionCatalog)) void this.seedDefaultPermission()
  }

  /**
   * Register the startup work `attach()` awaits before releasing the connecting queue —
   * a `--resume <id>` or `-c`/`--continue` resume — so an early prompt lands in the
   * resumed session instead of a fresh one. On an already-attached controller the task
   * runs at once.
   */
  registerStartupTask(task: () => Promise<boolean | void>): void {
    if (this.deferredProxy === undefined) {
      void task().then((outcome) => {
        if (outcome === false) this.failStartupSelection()
      }).catch((error: unknown) => {
        const message = error instanceof Error ? error.message : String(error)
        if (!this.closing) this.addNotice(`startup failed: ${message}`, 'err')
        this.failStartupSelection()
      })
      return
    }
    this.startupTask = task
  }

  /**
   * Adopt the live connection for a deferred controller (v0.6.2 Pass 2 P4).
   *
   * Everything the constructor's connection-dependent setup did happens here: the real
   * connection replaces the placeholder (bound first, so the handlers and any RPCs queued
   * while connecting reach it), the active profile is re-resolved capability-first,
   * `state.route`/`bridgeMethods`/`bridgeProfile` and the banner item are hydrated IN
   * PLACE (same `sessionId`, same banner item id — no Ink remount), the bridge-version
   * notice and capability-gated reads fire, then any registered startup resume/continue
   * task runs. Only then does `state.connecting` clear and the prompts/commands queued
   * while connecting dispatch, in order.
   *
   * A controller closed (or whose child exited) before `attach()` ran abandons the late
   * connection instead: the placeholder rejects what was queued on it and the real
   * connection is closed, so a signal during startup never leaks a `dsh` child or its
   * `/tmp/dsh-tui-*` overlay directory.
   */
  async attach(connection: Connection): Promise<void> {
    const proxy = this.deferredProxy
    if (proxy === undefined) return
    this.deferredProxy = undefined
    if (this.closing || this.childTerminated) {
      proxy.abandon()
      await connection.close().catch(() => {})
      return
    }
    this.connection = connection
    proxy.bind(connection)
    const facts = this.connectionFacts(connection)
    this.nativeCommands = facts.nativeCommands
    this.profile = facts.profile
    this.set({
      route: facts.route,
      bridgeMethods: facts.bridgeMethods,
      profileExtension: this.profile,
      ...(facts.bridgeProfile === undefined ? {} : { bridgeProfile: facts.bridgeProfile }),
    })
    // Hydrate the banner in place: the item keeps its id, so nothing remounts.
    const items = this.state.items.map(item => item.kind === 'banner' ? this.bannerItem(this.state.cwd, item.id) : item)
    this.set({ items: items.length === 0 ? [this.bannerItem()] : items })
    this.afterConnectionBound(facts.capabilities)
    const task = this.startupTask
    this.startupTask = undefined
    let startupSelected = true
    if (task !== undefined) {
      try {
        startupSelected = (await task()) !== false
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        startupSelected = false
        if (!this.closing) this.addNotice(`startup failed: ${message}`, 'err')
      }
    }
    if (this.closing || this.childTerminated) return
    this.set({ connecting: false })
    if (startupSelected) this.flushConnectingQueue()
    else this.failStartupSelection()
  }

  /**
   * The startup resume/continue did not select a session (v0.6.4 H03).
   *
   * Nothing the user typed while connecting may be dispatched onto the provisional session
   * they never chose, so the connecting queue is held back: the pending echoes leave the
   * transcript (they were never sent), the first prompt is handed back to the composer as
   * an editable draft, and every follow-up stays in the parked queue so nothing auto-sends
   * until the user submits the draft explicitly (or picks a session themselves).
   */
  private failStartupSelection(): void {
    const queue = this.connectingQueue
    this.connectingQueue = []
    for (const entry of queue) {
      if (entry.echoId === undefined) continue
      this.removeEchoItem(entry.echoId)
      this.untrackPendingEcho(entry.echoId)
    }
    // Follow-ups that were mirrored while connecting are already in `queuedEntries` in
    // order; any unmirrored one queued behind the first prompt joins them (v0.6.5 N03).
    const followUps: Array<{ text: string; echo: boolean; display?: string }> = [...this.queuedEntries]
    for (let index = 1; index < queue.length; index += 1) {
      const entry = queue[index]
      if (entry === undefined || entry.mirrored === true) continue
      followUps.push({ text: entry.text, echo: entry.echo, ...(entry.display === undefined ? {} : { display: entry.display }) })
    }
    // Hand back what the user typed: a mixed-case or aliased native command keeps its own
    // spelling in the restored draft rather than the canonical submission the backend got.
    const draft = queue[0]?.display ?? queue[0]?.text
    if (followUps.length > 0) {
      this.queueParked = true
      this.startupParked = true
      // With a restored head draft waiting for the composer, the parking only releases once
      // that draft has actually been adopted and submitted (v0.6.5 N11).
      this.startupDraftAdopted = draft === undefined
    } else {
      this.startupDraftAdopted = false
      this.startupRestoredDraft = undefined
    }
    this.setQueuedEntries(followUps)
    this.startupRestoredDraft = draft
    if (draft !== undefined) this.set({ restoredDraft: draft })
  }

  /**
   * Take the prompt a failed startup selection handed back to the composer (v0.6.4 H03),
   * clearing the state field so it is adopted exactly once. `undefined` when there is none.
   *
   * Only the draft the failed startup selection actually restored flips
   * {@link startupDraftAdopted} (v0.6.6 Piece 1 review): a steer-restored draft handed back
   * through `restoredDraft` is an unrelated prompt, so adopting it must not unpark the
   * failed-resume follow-ups (v0.6.5 N11).
   */
  takeRestoredDraft(): string | undefined {
    const draft = this.state.restoredDraft
    if (draft === undefined) return undefined
    if (this.startupRestoredDraft !== undefined && draft === this.startupRestoredDraft) {
      this.startupDraftAdopted = true
      this.startupRestoredDraft = undefined
    }
    this.set({ restoredDraft: undefined })
    return draft
  }

  /**
   * Hand a rejected or abandoned steer's text back so it is never lost (v0.6.6 Residual N13,
   * Piece 1 review).
   *
   * `state.restoredDraft` holds at most one pending draft: when it is free (and no
   * un-adopted failed-startup draft is competing for it) the text lands there for the
   * composer to adopt; when another restored draft is already pending the text joins the
   * ordered queue instead, keeping its parked state when the queue was parked or the last
   * turn errored — so neither the earlier `restoredDraft` nor this prompt is ever dropped.
   */
  private preserveRejectedSteer(clean: string): void {
    const startupDraftPending = this.startupParked && !this.startupDraftAdopted
      && this.startupRestoredDraft !== undefined
    if (this.state.restoredDraft === undefined && !startupDraftPending) {
      this.set({ restoredDraft: clean })
      return
    }
    const shouldPark = this.queueParked || this.lastTurnOutcome === 'error'
    this.enqueuePrompt(clean)
    if (shouldPark) this.queueParked = true
  }

  /**
   * Replace the ordered follow-up queue and mirror its texts into `state.queuedPrompts`.
   *
   * `queuedEntries` is the single source of truth for the queue (v0.6.5 review): every
   * mutation goes through here, so there is no second copy to reconcile on read.
   */
  private setQueuedEntries(entries: Array<{ text: string; echo: boolean; display?: string }>): void {
    this.queuedEntries = entries
    const texts = entries.map(entry => entry.text)
    const current = this.state.queuedPrompts ?? []
    if (texts.length === current.length && texts.every((text, index) => text === current[index])) return
    this.set({ queuedPrompts: texts })
  }

  /**
   * Dispatch the prompts and slash commands submitted while `state.connecting` was true.
   *
   * The placeholder echoes are dropped first: the first prompt's real `submit` re-appends
   * its own echo (now a settled row of the attached session), and every later prompt
   * joins the normal follow-up queue so it runs after that turn instead of being refused
   * as `still running` at dispatch time.
   */
  private flushConnectingQueue(): void {
    const queue = this.connectingQueue
    this.connectingQueue = []
    for (const entry of queue) {
      if (entry.echoId === undefined) continue
      this.removeEchoItem(entry.echoId)
      this.untrackPendingEcho(entry.echoId)
    }
    // Every follow-up — echoed prompt or native slash command alike — becomes the ordered
    // queue head-to-tail, carrying its own echo flag so a `/permission ...` queued between
    // two prompts runs in its exact place instead of being submitted over a running turn
    // (v0.6.5 N03).
    this.setQueuedEntries(queue.slice(1).map(entry => ({
      text: entry.text,
      echo: entry.echo,
      ...(entry.display === undefined ? {} : { display: entry.display }),
    })))
    void (async () => {
      const first = queue[0]
      if (first === undefined) return
      await this.submit(first.text, first.echo, first.display)
    })()
  }

  /** Hold a prompt or slash command submitted while `state.connecting` was true. */
  private queueConnectingSubmit(clean: string, echo: boolean, display?: string): void {
    const entry = { text: clean, echo, ...(display === undefined ? {} : { display }) }
    if (this.connectingQueue.length > 0) {
      // Anything after the first entry is an ordered follow-up, echoed prompt or native
      // slash command alike (v0.6.5 N03: a `/permission read-only` queued between two
      // prompts used to be submitted over the running turn and dropped as "still
      // running"). It is kept in BOTH the deferred connecting queue (v0.6.4 M02: a session
      // switch during startup resume wipes `state.queuedPrompts`, but not this list) and the
      // ordered queue behind the visible strip, so `↑`/`Esc` edit it and a failed startup
      // still holds it.
      this.queueParked = false
      this.connectingQueue.push({ ...entry, mirrored: true })
      this.setQueuedEntries([...this.queuedEntries, entry])
      return
    }
    const echoId = echo ? this.nextId++ : undefined
    if (echoId !== undefined) this.appendPendingEcho(echoId, clean, this.state.sessionId, this.admissionGen, true)
    this.connectingQueue.push({ ...entry, ...(echoId === undefined ? {} : { echoId }) })
  }

  private async refreshPreset(): Promise<void> {
    try { await this.listPresets() } catch { /* presets are optional */ }
  }

  /**
   * Seed the session's permission preset from the bridge's own default.
   *
   * `state.permissionPreset` is only ever learned from a `permission/preset` session event,
   * and dsh appends that event when it creates the session for the first prompt, `/new` or a
   * resume. A fresh session has no server-side log yet, so the preset stayed `undefined`
   * (no `perm` badge in the footer, no `workspace-write` in `/status`) until the first
   * prompt — while a resumed one carried the replayed value and looked initialised. The
   * permission catalog names dsh's own default (`defaultPreset`, `workspace-write` from
   * `dsh-base`), so the seed reads it once when the bridge advertises the method.
   *
   * The seed never overwrites a preset that is already set: an explicit `/permission
   * <preset>` (its `permission/preset` event) and a replayed preset both win, and an answer
   * landing after the controller closed or the child exited is dropped.
   *
   * The committed `sessionId` is the authority, not the switch lock: `/fork`, `/rewind` and
   * `/new` call this from inside their own `withSwitch` after the child session is already
   * on screen (`state.sessionId === sessionId`, `state.switching` still true until the outer
   * switch finishes saving checkpoints and releases). Dropping on `state.switching` lost the
   * default preset whenever `permission/catalog` answered before that lock unwound. An
   * answer for a session that has since been left fails the id check, and a superseded
   * switch replaces the whole state through `enterSession` (which seeds its own child), so a
   * stale answer can never land on another session.
   */
  private async seedDefaultPermission(sessionId: string = this.state.sessionId): Promise<void> {
    if (!this.state.bridgeMethods.includes(BRIDGE_METHODS.permissionCatalog)) return
    try {
      const catalog = await this.permissionCatalog()
      const preset = catalog.defaultPreset
      if (typeof preset !== 'string' || preset.length === 0) return
      if (this.closing || this.childTerminated) return
      if (this.state.sessionId !== sessionId) return
      if (this.state.permissionPreset !== undefined) return
      this.set({ permissionPreset: preset })
    } catch { /* permission presets are optional */ }
  }

  private bridgeVersion(): number | undefined {
    const capabilities = this.connection.capabilities as { dshTui?: { version?: number } } | undefined
    return capabilities?.dshTui?.version
  }

  private onChildExit(exit: ConnectionExit): void {
    // Nothing can reach dsh again: a prompt parked on a capture must not be sent against the
    // dead pipe, its unsent echo leaves the transcript and any title it assigned is rolled
    // back — all synchronously, before the capture tracking is cleared (Round-5 U18).
    this.childTerminated = true
    this.abandonPendingEchoes()
    this.cancelApprovals()
    // No further turn can arrive: a capture still running is cancelled with it.
    this.resetCaptureAbort()
    this.cancelQuestions()
    this.stepStartedAt = undefined
    const how = exit.signal !== null ? `signal ${exit.signal}` : `code ${exit.code ?? '?'}`
    // No switch can finish against a dead child: release the lock so the prompt is not
    // refused forever.
    this.switchDepth = 0
    this.switchingAway = false
    this.lastTurnOutcome = undefined
    this.resetQueryCompletionTracking()
    this.queueParked = false
    this.queuedEntries = []
    this.startupParked = false
    this.startupDraftAdopted = false
    this.startupRestoredDraft = undefined
    this.inFlightCommandText = undefined
    this.inFlightCommandId = undefined
    this.inFlightCommandFailed = false
    this.set({
      status: 'idle', inFlight: false, switching: false, stopping: false, live: emptyLive(), draft: undefined, workerProgress: {},
      programOutcome: { state: 'error', msg: `dsh child exited (${how})` },
      runStartedAt: undefined, streamStartedAt: undefined, stepChars: 0, streamChars: 0,
      queuedPrompts: [],
    })
    this.addNotice(`dsh child exited unexpectedly (${how}) — restart dst to continue`, 'err')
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
    // A compaction attempt belongs to the session that started it.
    this.liveCompaction = createCompactionBoundaryTracker()
    // The old session's captures are aborted and belong to a session that is gone: no
    // new session waits for them.
    this.capturesInFlight.clear()
    // Echoes still waiting on those captures belong to the session being replaced; the
    // transcript they were written into is gone with it (Round-3 R21, Round-4 T17).
    this.pendingEchoes.clear()
    this.publishPendingEchoes()
  }

  /**
   * Remember one of the session's checkpoint captures while it runs, so a rewind can
   * wait for it (`settleCapture`). Several can overlap: an older slow capture must not be
   * forgotten because a newer one finished first. The promise never rejects —
   * `captureCheckpoint` catches everything — but the guard is kept so a broken capture
   * cannot wedge a rewind.
   */
  private trackCapture(capture: Promise<void>): void {
    this.capturesInFlight.add(capture)
    void capture.catch(() => {}).then(() => {
      this.capturesInFlight.delete(capture)
    })
  }

  /**
   * Wait for ALL in-flight checkpoint captures to finish before a rewind picks a
   * checkpoint (audit S16).
   *
   * The `turn/end` capture snapshots the working tree in the background, and two turns'
   * captures can overlap. A rewind that chose its checkpoint while any of them was still
   * running would restore an older tree and then let that capture write the *restored*
   * files as its turn's checkpoint — the turn's own work would be gone from disk and from
   * the store, with `/rewind 0` pointing at the wrong tree. Awaiting every capture first
   * means the checkpoint list a rewind reads already holds each turn's real tree.
   */
  private async settleCapture(): Promise<void> {
    // Loop: a capture that was tracked while one batch was settling is waited for too
    // (a `turn/end` can arrive between the rewind's first await and the restore).
    while (this.capturesInFlight.size > 0) {
      await Promise.allSettled([...this.capturesInFlight])
    }
  }

  /**
   * Wait for this session's in-flight checkpoint captures and say whether work booked for
   * the session just now may still run (review S06, re-audit M03).
   *
   * A local `!<command>` writes to the working tree directly, so running it while a turn's
   * capture is still snapshotting would record the shell's changes as that turn's
   * checkpoint. The caller books its admission before waiting and gets `false` when the
   * wait ended with the session replaced, the controller closing or the user cancelling
   * (`cancel()` bumps the same generation the prompt paths check) — the work must then not
   * start at all.
   */
  async awaitCaptureAdmission(): Promise<boolean> {
    const sessionId = this.state.sessionId
    const admission = this.admissionGen
    await this.settleCapture()
    if (this.closing || this.childTerminated || this.state.sessionId !== sessionId || admission !== this.admissionGen) {
      return false
    }
    // A session switch — a fork, a `/rewind`, `/new` — started while this work waited
    // (`withSwitch` bumped the admission generation and still holds the switch lock): the
    // work belongs to the session going away and must not touch the tree the switch is
    // reading or restoring (Round-3 R06).
    return !this.state.switching && this.switchDepth === 0
  }

  /**
   * Book one local `!<command>` run: wait for the session's in-flight captures and admit
   * the command only when nothing invalidated it while it waited, registering its card id
   * as an active local shell for as long as it runs (Round-3 R06).
   *
   * Admission and registration are one synchronous continuation: the capture is awaited
   * directly here and the session, generation, closing, `switching` and `switchDepth`
   * checks run with no further `await` before {@link activeShells} takes the id, so a
   * `/rewind` starting in this tick either takes the switch lock and bumps the admission
   * generation (refusing the shell) or sees the shell already registered and refuses
   * itself — there is no microtask gap where both could pass (Round-4 T05).
   *
   * @param id the shell card's transcript id (see {@link appendShell})
   * @returns whether the command may start; `false` means nothing ran and the card must be
   *   settled as cancelled
   */
  async awaitShellAdmission(id: number): Promise<boolean> {
    const sessionId = this.state.sessionId
    const admission = this.admissionGen
    await this.settleCapture()
    // One synchronous continuation from here: nothing may await between the checks and the
    // registration, or a rewind could enter the switch lock in that gap and still see the
    // shell unregistered while this call reports it admitted (Round-4 T05).
    if (this.closing
      || this.childTerminated
      || this.state.sessionId !== sessionId
      || admission !== this.admissionGen
      || this.state.switching
      || this.switchDepth > 0
      || this.state.connecting === true) {
      return false
    }
    this.activeShells.add(id)
    return true
  }

  /** Release one local shell's registration once its command has settled. */
  releaseShell(id: number): void {
    this.activeShells.delete(id)
  }

  /**
   * Surface a numbered checkpoint that was skipped because the absolute turn count is
   * unknown, once per skip cause: every turn of an unnumbered session is skipped for the
   * same reason, so the user is told once rather than on each turn (re-audit H02). `key`
   * names the kind of save and the cause; `text` is the notice, which names the guessed
   * turn number for the transcript.
   */
  private warnNumberedCheckpointSkip(key: string, text: string): void {
    if (this.checkpointSkipNotice === key) return
    this.checkpointSkipNotice = key
    this.addNotice(text, 'warn')
  }

  /**
   * Record one completed turn's checkpoint in the background.
   *
   * Never throws and never blocks the UI. A capture that fails is surfaced once in the
   * transcript as a warn notice naming the turn (audit S13), so a turn with no rewind
   * point is visible instead of silent; a capture cancelled because the session closed
   * or was replaced says nothing — it belongs to a session that is gone, and its notice
   * would land on whatever session is on screen now.
   *
   * A directory that is not a git work tree is skipped silently (`result.skipped`):
   * checkpoints only exist in git work trees, so there is nothing to warn about there —
   * `/rewind` adapts by rewinding the conversation alone. The notice is for a real
   * failure inside a work tree, where a restore the user expects would be missing.
   */
  private async captureCheckpoint(turn: number, seq: number | undefined): Promise<void> {
    const sessionId = this.state.sessionId
    const cwd = this.state.cwd
    // A turn number derived from an incomplete replay does not name the boundary dsh gave
    // that turn: the count is only the suffix's `turn/end` count, so the save would be
    // stored under a number that is not this turn's — displacing whatever entry already
    // holds it, or (when that number is still free) minting a false entry ahead of a real
    // checkpoint. No numbered save happens at all until the absolute count is known
    // (review S07, re-audit H02); the stored entries keep their trees and fork points, and
    // the skip is surfaced.
    if (!this.turnCountAuthoritative) {
      const reason = this.turnCountUnknownReason ?? 'the session history was not completely replayed'
      this.warnNumberedCheckpointSkip(
        `turn:${reason}`,
        `checkpoint for turn ${turn} not recorded: ${reason} — no numbered checkpoint is written until the session's turns can be numbered`,
      )
      return
    }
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
    if (result.aborted === true || result.skipped === true) return
    if (this.closing || this.state.sessionId !== sessionId) return
    const error = result.error ?? 'unknown error'
    // Warn once per distinct failure: a directory that never becomes a git work tree
    // fails on every turn, and the first notice already says everything.
    if (this.captureWarned === error) return
    this.captureWarned = error
    this.addNotice(`checkpoint not recorded for turn ${turn}: ${error}`, 'warn')
  }

  /**
   * The banner item for this connection's target. `id` lets `attach()` hydrate the banner
   * of a connecting shell IN PLACE (same item id, same session) instead of appending a
   * second banner (v0.6.2 Pass 2 P4).
   */
  private bannerItem(
    cwd: string = this.state?.cwd ?? this.connection.target.cwd,
    id: number = this.nextId++,
  ): Item {
    const route = this.state?.route ?? this.connection.route
    return {
      id, kind: 'banner', target: this.connection.target.name, profile: this.connection.target.profile,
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
    if (!this.state.bridgeMethods.includes(BRIDGE_METHODS.sessionSetConfig)) return undefined
    try {
      const result = await this.connection.client.request(BRIDGE_METHODS.sessionSetConfig, { sessionId }) as {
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

  /**
   * Publish the ids of the echoes still waiting on a capture on the state, so every renderer
   * keeps them in its mutable tail rather than committing them as transcript rows
   * (Round-4 T17). Only a real change notifies: the common path holds no echo at all.
   */
  private publishPendingEchoes(): void {
    const ids = [...this.pendingEchoes.keys()]
    const current = this.state.pendingEchoIds ?? []
    if (ids.length === current.length && ids.every((id, index) => id === current[index])) return
    this.set({ pendingEchoIds: ids })
  }

  /**
   * Write the optimistic `user` echo of a prompt or steer that is about to wait for the
   * predecessor turn's checkpoint capture, and book it under the admission it was booked
   * with (Round-3 R21, Round-4 T17).
   *
   * The item and its pending marker reach the state in one update: a renderer that painted
   * the echo a moment before its id was published would see a settled user row and commit
   * it to an append-only `<Static>`, which the cancellation of the admission could then no
   * longer take back.
   */
  private appendPendingEcho(id: number, text: string, sessionId: string, admission: number, prompt: boolean): void {
    this.pendingEchoes.set(id, { sessionId, admission, prompt })
    this.set({
      items: [...this.state.items, { id, kind: 'user', text }],
      pendingEchoIds: [...this.pendingEchoes.keys()],
    })
  }

  /**
   * Drop one echo from the pending set: the prompt either went out (its item is now a real
   * transcript row, so the renderer may commit it) or its admission was invalidated and its
   * item is removed separately.
   */
  private untrackPendingEcho(id: number): void {
    if (this.pendingEchoes.delete(id)) this.publishPendingEchoes()
  }

  /** Drop one unsent echo item from the transcript, if it is still there. */
  private removeEchoItem(id: number): void {
    const items = this.state.items
    if (!items.some(item => item.id === id && item.kind === 'user')) return
    this.set({ items: items.filter(item => !(item.id === id && item.kind === 'user')) })
  }

  /**
   * Invalidate every echo still waiting on a capture whose admission is no longer current:
   * the prompt behind it never reached dsh, so its transcript entry goes away. Returns
   * whether any of them was an ordinary prompt — no server turn is behind such a prompt, so
   * a `stopping` flag `cancel()` set for it would never be cleared by a reply.
   */
  private invalidatePendingEchoes(): { prompt: boolean } {
    let prompt = false
    let dropped = false
    for (const [id, entry] of [...this.pendingEchoes]) {
      if (entry.admission === this.admissionGen) continue
      this.pendingEchoes.delete(id)
      dropped = true
      this.removeEchoItem(id)
      if (entry.prompt) prompt = true
    }
    if (dropped) this.publishPendingEchoes()
    return { prompt }
  }

  /**
   * Abandon every echo still waiting on a checkpoint capture because the session ended
   * beneath it — the bridge child exited, or the controller is closing (Round-5 U18).
   *
   * The child exiting or the controller closing is not an admission the waiting prompt can
   * survive: the admission generation is bumped synchronously here (so a `submit`/`steer`
   * parked on the capture fails its post-capture recheck and never sends `session/query`
   * against the dead pipe), each unsent echo is removed from the transcript, and a fallback
   * session title one of those prompts happened to assign is rolled back — a session with no
   * title named after a prompt dsh never received is a lie about the conversation.
   *
   * Called BEFORE the capture tracking is cleared (`resetCaptureAbort`), which then finds no
   * pending echo left to drop.
   */
  private abandonPendingEchoes(): void {
    this.admissionGen += 1
    if (this.pendingEchoes.size === 0) return
    const dropped = [...this.pendingEchoes.entries()]
    this.pendingEchoes.clear()
    let items = this.state.items
    let title = this.state.title
    for (const [id, entry] of dropped) {
      const item = items.find(candidate => candidate.id === id && candidate.kind === 'user')
      if (item === undefined || item.kind !== 'user') continue
      items = items.filter(candidate => candidate.id !== id)
      // The fallback title is the collapsed prompt; a title that still names this echo's
      // prompt (and so names a prompt dsh never saw) is cleared with the echo.
      if (entry.prompt && title.length > 0 && title === item.text.replace(/\s+/g, ' ').slice(0, 60)) title = ''
    }
    this.set({ items, ...(title === this.state.title ? {} : { title }) })
    this.publishPendingEchoes()
  }

  private clearWorkerProgress(callId: string): void {
    if (callId.length === 0 || this.state.workerProgress?.[callId] === undefined) return
    const next = { ...(this.state.workerProgress ?? {}) }
    delete next[callId]
    this.set({ workerProgress: next })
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

  /**
   * Append one local `!<command>` shell card in its running state and return its
   * transcript id (the caller patches it as output streams and when it settles).
   */
  appendShell(command: string, startedAt: number = Date.now()): number {
    const id = this.nextId++
    this.append({ id, kind: 'shell', command, cwd: this.state.cwd, status: 'running', output: '', startedAt })
    return id
  }

  /**
   * Patch one local shell card in place: live output while it runs, then the settled
   * status, exit code, duration and truncation flag. Unknown ids are a no-op, so a card
   * whose session was reset mid-command is simply ignored.
   */
  updateShell(id: number, patch: Partial<Omit<ShellItem, 'id' | 'kind'>>): void {
    let changed = false
    const items = this.state.items.map(item => {
      if (item.id !== id || item.kind !== 'shell') return item
      changed = true
      return { ...item, ...patch }
    })
    if (changed) this.set({ items })
  }

  setHint(hint: string): void {
    this.set({ hint })
  }

  /**
   * Hold the session-switch lock for `fn`. Re-entrant on purpose: `forkSession` and
   * `rewindSession` complete by entering their child through the resume path, and that
   * nested call runs inside the switch already in flight instead of refusing itself.
   * `state.switching` is set before `fn` starts (so a prompt typed during the first
   * await is already refused) and cleared only when the outermost switch finishes.
   */
  private async withSwitch<T>(fn: () => Promise<T>): Promise<T> {
    if (this.switchDepth === 0) {
      this.set({ switching: true, hint: '' })
      // Until `enterSession` commits the new session, any prompt raised still belongs to the
      // session being left: it is cancelled rather than queued (see `onRequest`).
      this.switchingAway = true
      // Work already parked on a checkpoint capture — a local `!<command>` waiting for the
      // capture to settle, a prompt, a steer — is invalidated synchronously: the session it
      // was booked for is being switched or its working tree restored, so it must not start
      // afterwards (review S06, re-audit H03, Round-3 R06).
      this.admissionGen += 1
    }
    this.switchDepth += 1
    try {
      return await fn()
    } finally {
      // `onChildExit` and `close()` reset `switchDepth` to 0 while a switch may still be
      // unwinding: clamp so the counter can never go negative and leave `switching` stuck.
      this.switchDepth = Math.max(0, this.switchDepth - 1)
      if (this.switchDepth === 0) {
        this.switchingAway = false
        this.set({ switching: false })
      }
    }
  }

  /**
   * Refuse a session-level call while another switch is in flight: the session on screen
   * may be mid-close, mid-fork or mid-restore, so a request against it would land on a
   * session that is going away. Leaves the `switching session` hint the footer shows, so
   * the refusal is never silent.
   */
  private refuseWhileSwitching(): void {
    if (this.state.switching || this.switchDepth > 0) {
      this.set({ hint: 'switching session' })
      throw new Error('session switch already in progress')
    }
  }

  statusRows(): Array<[string, string]> {
    const state = this.state
    const route = `${state.route.model} · ${state.route.reasoningEffort ?? 'default'} · ${state.route.provider}`
    const usage = state.usage
    // dsh adapters (flare especially) report fresh prompt tokens as inputTokens and the reused prefix as
    // cacheReadTokens: the context is their sum, the prompt.
    const fresh = usage?.inputTokens ?? 0
    const cache = usage?.cacheReadTokens ?? 0
    const promptTokens = fresh + cache
    const outputTokens = usage?.outputTokens ?? 0
    const sessionUsage = state.sessionUsage
    const hasSession = sessionUsage !== undefined && sessionUsage.requests > 0
    const context = usage === undefined
      ? 'no request yet'
      : state.contextWindow === undefined
        ? `${promptTokens.toLocaleString()} tokens`
        : `${promptTokens.toLocaleString()} / ${state.contextWindow.toLocaleString()} (${Math.round(100 * promptTokens / state.contextWindow)}%) · ${Math.max(0, state.contextWindow - promptTokens).toLocaleString()} remaining`
    const hit = promptTokens > 0 ? Math.round(100 * cache / promptTokens) : 0
    const sessionTotalIn = hasSession ? sessionUsage.freshInputTokens + sessionUsage.cacheReadTokens : 0
    const sessionHit = hasSession && sessionTotalIn > 0 ? Math.round(100 * sessionUsage.cacheReadTokens / sessionTotalIn) : 0
    const cacheRow = usage === undefined
      ? 'no cache data yet'
      : `fresh ${fresh.toLocaleString()} · cached ${cache.toLocaleString()} · hit ${hit}%`
        + (hasSession
          ? ` · session hit ${sessionHit}% across ${sessionUsage.requests} request${sessionUsage.requests === 1 ? '' : 's'}`
          : '')
    const tokens = usage === undefined
      ? 'no tokens reported yet'
      : `in ${promptTokens.toLocaleString()} · out ${outputTokens.toLocaleString()}`
        + (hasSession
          ? ` · total in ${sessionTotalIn.toLocaleString()} (${sessionUsage.cacheReadTokens.toLocaleString()} cached, ${sessionUsage.freshInputTokens.toLocaleString()} fresh) · out ${sessionUsage.outputTokens.toLocaleString()}`
          : '')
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
      ['KV cache', cacheRow],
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

  /**
   * Redact the child's environment secrets (and common token shapes) from arbitrary
   * text, for artifacts that leave the TUI — `/export` writes a Markdown file the user
   * may share, so a token that reached the transcript must not travel with it.
   */
  redactText(text: string): string {
    return redactSecrets(text, environmentSecretValues(dshProcessEnv(this.connection.target)))
  }

  setThinking(thinking: ThinkingMode): void {
    this.set({ thinking })
  }

  /**
   * Queue a follow-up prompt for the next turn (Tab in the composer while busy).
   *
   * The queue is an in-memory list of prompts, not session state: nothing is sent until a
   * completed turn settles and {@link maybeDrainQueue} submits the head. A blank prompt is
   * refused, and a prompt raised while a session switch is in flight is refused with the
   * same `switching session` hint `submit` uses — it would belong to a session going away.
   */
  enqueuePrompt(text: string): boolean {
    const clean = text.trim()
    if (clean.length === 0) return false
    if (this.state.switching) {
      this.set({ hint: 'switching session' })
      return false
    }
    // An explicit re-queue releases a parked queue: the user is asking for the drain again.
    this.queueParked = false
    this.setQueuedEntries([...this.queuedEntries, { text: clean, echo: true }])
    return true
  }

  /**
   * Pop the most recently queued prompt (`↑` on an empty prompt), so the user edits the one
   * they just queued. Returns `undefined` when nothing is queued.
   */
  popQueuedPrompt(): string | undefined {
    const queued = this.queuedEntries
    if (queued.length === 0) return undefined
    const next = queued[queued.length - 1]
    // Popping the last parked entry leaves nothing to keep parked.
    if (queued.length <= 1) {
      this.queueParked = false
      this.startupParked = false
      this.startupDraftAdopted = false
      this.startupRestoredDraft = undefined
    }
    // A follow-up typed while connecting lives in `connectingQueue` too (v0.6.4 M02):
    // popping it from the strip must remove the deferred copy, or it would still dispatch.
    for (let index = this.connectingQueue.length - 1; index >= 0; index -= 1) {
      if (this.connectingQueue[index]?.mirrored === true) {
        this.connectingQueue.splice(index, 1)
        break
      }
    }
    this.setQueuedEntries(queued.slice(0, -1))
    return next?.text
  }

  /** Drop every parked queued prompt (`Esc` on an idle empty prompt). Returns how many went. */
  clearQueuedPrompts(): number {
    const queued = this.queuedEntries
    if (queued.length === 0) return 0
    this.queueParked = false
    this.startupParked = false
    this.startupDraftAdopted = false
    this.startupRestoredDraft = undefined
    // Drop the deferred copies of the connecting-phase follow-ups with the strip (M02).
    if (this.connectingQueue.length > 0) {
      this.connectingQueue = this.connectingQueue.filter(entry => entry.mirrored !== true)
    }
    this.setQueuedEntries([])
    return queued.length
  }

  /**
   * Submit the head of the queue once the previous turn has settled cleanly.
   *
   * Only a `completed` turn drains: an interrupted or failed turn leaves the queue parked
   * on screen so the user sees it (and can pop or clear it) instead of a follow-up firing
   * onto a turn that just died. The submit runs in a microtask — the idle notification
   * must finish notifying its listeners first — and re-checks every precondition, because
   * another turn (or a session switch) can start in between.
   */
  private maybeDrainQueue(): void {
    if (this.closing || this.state.switching || this.state.inFlight || this.state.status !== 'idle') return
    if (this.lastTurnOutcome !== 'completed') return
    // A queue parked by an interrupted or failed turn stays parked: a later completed
    // turn of some other prompt must not suddenly fire it.
    if (this.queueParked) return
    const queued = this.queuedEntries
    if (queued.length === 0) return
    const next = queued[0]
    if (next === undefined) return
    const nextText = next.text
    const nextEcho = next.echo
    const nextDisplay = next.display
    const targetSessionId = this.state.sessionId
    // Nothing is removed from the queue yet: a turn that starts in between (a completed
    // turn, an idle status and a new running status can arrive in one notification chunk)
    // makes the microtask below bail, and a head removed up front would then be lost for
    // good (review B03). The drain removes the head only once it really submits it.
    queueMicrotask(() => {
      if (this.queueParked) return
      if (this.closing || this.state.switching || this.state.inFlight || this.state.status !== 'idle') return
      if (this.state.sessionId !== targetSessionId) return
      const current = this.queuedEntries
      // The queue may have been edited (popped, cleared, re-queued) while the microtask
      // waited: only the exact head this drain was scheduled for may be submitted now.
      if (current[0] === undefined || current[0].text !== nextText || current[0].echo !== nextEcho
        || current[0].display !== nextDisplay) return
      // A stale `completed` must never drain a second prompt onto the turn starting here.
      this.lastTurnOutcome = undefined
      this.setQueuedEntries(current.slice(1))
      // The head carries its own echo flag (v0.6.5 N03): a queued native slash command
      // runs without appending a user row, exactly as it would if submitted directly.
      void this.submit(nextText, nextEcho, nextDisplay)
    })
  }


  async submit(text: string, echo = true, display?: string): Promise<void> {
    const clean = text.trim()
    if (clean.length === 0) return
    // The connecting shell is live before `connect()` resolves (v0.6.2 Pass 2 P4): hold the
    // prompt (or slash command) and dispatch it once the connection attaches — after any
    // startup resume/continue — rather than refusing or sending it to an unbound stream.
    if (this.state.connecting) {
      this.queueConnectingSubmit(clean, echo, display)
      return
    }
    if (this.state.switching) {
      // A switch is still closing, forking or restoring: a turn sent now would land on a
      // session that is going away (or on a working tree mid-restore).
      this.set({ hint: 'switching session' })
      return
    }
    if (this.state.inFlight || this.state.status === 'running') {
      this.set({ hint: 'still running' })
      return
    }
    // An explicit submit is the user acting on the composer — such as re-sending the draft
    // a failed startup selection handed back (v0.6.4 H03): release that parking so the
    // follow-ups queued behind it drain normally once the turn completes. Only once that
    // restored draft has actually been adopted and submitted (v0.6.5 N11): a submit of some
    // unrelated draft (`three`) that was still in the composer must not release the
    // follow-ups while the restored head prompt is still waiting to be edited.
    if (this.startupParked && this.startupDraftAdopted && this.state.restoredDraft === undefined) {
      this.startupParked = false
      this.startupDraftAdopted = false
      this.startupRestoredDraft = undefined
      this.queueParked = false
    }
    // A previous turn's checkpoint capture may still be snapshotting the working tree in
    // the background: a prompt that reaches dsh before it finishes can mutate the tree and
    // be captured as that turn's own state (review S06). Wait for the capture here — the
    // composer stays responsive, because typing never waits on `submit`.
    const requestSessionId = this.state.sessionId
    // The admission this prompt was booked under: `cancel()` bumps the generation in the
    // same tick it sends `session/cancel`, so a prompt parked on the capture sees that the
    // user cancelled it meanwhile (re-audit H03).
    const admission = this.admissionGen
    // The optimistic echo is booked in the same synchronous step that writes it: if this
    // prompt is cancelled (or a switch or rewind starts) while it waits for the capture
    // below, it never reaches dsh and the item leaves the transcript again — and until it
    // goes out the id stays published as a pending echo, so no renderer commits the row to
    // an append-only `<Static>` it could never take back (Round-3 R21, Round-4 T17).
    const echoId = echo ? this.nextId++ : undefined
    if (echoId !== undefined) this.appendPendingEcho(echoId, clean, requestSessionId, admission, true)
    // The prompt that starts this turn is that turn's label in the rewind picker (review
    // B05). A native command submitted with `echo: false` appends no user message, so its
    // turn starts with no label until a steer gives it one.
    this.pendingTurnPrompt = echo ? clean : undefined
    // A prompt left over from an earlier turn can no longer be answered: settle it
    // so its worker fails closed instead of waiting on a modal nobody is looking at.
    this.cancelApprovals()
    // A new turn replaces the outcome of the last one: a stale `completed` must never
    // drain a follow-up onto the turn that is starting now.
    this.lastTurnOutcome = undefined
    this.set({ inFlight: true, hint: '', live: emptyLive(), programOutcome: undefined })
    // The native-command marker and the first-turn admission are booked synchronously,
    // before any await (v0.6.6 G03 / Residual N13): a coalesced Enter + paste + Enter sees
    // that a native slash command is in flight (so the follow-up queues behind it instead
    // of running under the previous permission preset) and that this session's first
    // `session/query` has not been admitted yet (so a steer waits for the server to know
    // the session instead of answering `unknown session`).
    this.inFlightCommandText = echo ? undefined : clean
    this.inFlightCommandId = undefined
    this.inFlightCommandFailed = false
    const admissionDeferred = Promise.withResolvers<boolean>()
    const pendingAdmission = {
      sessionId: requestSessionId,
      gen: admission,
      promise: admissionDeferred.promise,
      settle: (admitted: boolean): void => {
        if (this.pendingQueryAdmission === pendingAdmission) this.pendingQueryAdmission = undefined
        admissionDeferred.resolve(admitted)
      },
    }
    this.pendingQueryAdmission?.settle(false)
    this.pendingQueryAdmission = pendingAdmission
    await this.settleCapture()
    if (this.closing || this.childTerminated || this.state.sessionId !== requestSessionId || admission !== this.admissionGen) {
      // The session went away (or was replaced), or the prompt was cancelled while it
      // waited: this prompt belongs to a session that is gone — or to a turn the user
      // stopped. Settle the busy state the admission set, drop the label it recorded, and
      // keep any queued follow-up parked instead of firing it onto the cancelled turn.
      const invalidated = admission !== this.admissionGen
      pendingAdmission.settle(false)
      // The prompt never reached dsh: its in-flight command marker (a native slash command)
      // and pending receipts belong to no server turn.
      if (this.inFlightCommandText !== undefined) {
        this.inFlightCommandText = undefined
        this.inFlightCommandId = undefined
        this.inFlightCommandFailed = false
        if (invalidated && (this.state.queuedPrompts?.length ?? 0) > 0) this.queueParked = true
      }
      if (echoId !== undefined) {
        // An invalidated prompt never reached dsh, so its optimistic echo leaves the
        // transcript — and with no server turn behind it, the `stopping` flag the cancel
        // set would never be cleared by a reply (Round-3 R21).
        if (invalidated) this.removeEchoItem(echoId)
        this.untrackPendingEcho(echoId)
      }
      this.set(invalidated ? { inFlight: false, stopping: false } : { inFlight: false })
      if (this.pendingTurnPrompt === clean) this.pendingTurnPrompt = undefined
      if (invalidated && (this.state.queuedPrompts?.length ?? 0) > 0) this.queueParked = true
      return
    }
    // The prompt is going out: its echo is the session's own message from here on, and a
    // session with no title yet takes the prompt that actually reached dsh as its label —
    // a prompt an admission invalidated never named the session (Round-4 T17).
    if (echoId !== undefined) this.untrackPendingEcho(echoId)
    if (echo && this.state.title.length === 0) this.set({ title: clean.replace(/\s+/g, ' ').slice(0, 60) })
    // A native slash command's transcript row is logged here — where it actually dispatches
    // onto the attached session — never while `state.connecting` (v0.6.5 review): a failed
    // startup resume leaves no phantom row, and a successful one logs the command on the
    // session it really runs in. `display` is the text the user typed when it differs from
    // the canonical submission the backend receives.
    if (!echo) this.addCommand(display ?? clean)
    // The receipt is counted before the request goes out, so a `session.query.completed`
    // that arrives before the promise resolves is still attributed to this query (review
    // B01). What it is worth is decided by the receipt itself, in `recordQueryReceipt`.
    const querySessionId = this.state.sessionId
    // The native-command marker (v0.6.5 N03) was booked synchronously above; its lifecycle
    // ends with `session.query.completed` and no `turn/end`, so the command's own outcome
    // decides whether the queue behind it advances or parks.
    this.pendingQueryReceipts += 1
    try {
      const receipt = await this.connection.client.request('session/query', {
        sessionId: querySessionId,
        contentBlocks: [{ type: 'text', text: clean }],
      })
      // The server has admitted the session/turn: a steer that waited for admission may go.
      pendingAdmission.settle(true)
      this.recordQueryReceipt(querySessionId, receipt)
    } catch (error) {
      pendingAdmission.settle(false)
      const message = error instanceof Error ? error.message : String(error)
      // The query never landed: no receipt and no completion will arrive for it.
      if (querySessionId === this.state.sessionId) this.pendingQueryReceipts = Math.max(0, this.pendingQueryReceipts - 1)
      // A native command whose query never landed must park the queue behind it: a queued
      // prompt would otherwise run under the previous permission preset (v0.6.5 N03).
      if (querySessionId === this.state.sessionId && this.inFlightCommandText !== undefined) {
        this.inFlightCommandText = undefined
        this.inFlightCommandId = undefined
        this.inFlightCommandFailed = false
        this.lastTurnOutcome = 'error'
        if ((this.state.queuedPrompts?.length ?? 0) > 0) this.queueParked = true
      }
      this.set({ inFlight: false, programOutcome: { state: 'error', msg: `send failed: ${message}` } })
      this.addNotice(`send failed: ${message}`, 'err')
    }
  }

  /**
   * Account for one `session/query` receipt (review B01).
   *
   * The installed SDK answers with `{ kind: 'prompt', messageId }` for an ordinary prompt —
   * which has NO `session.query.completed`: its turn settles through `session.status` and
   * `turn/end` — or `{ kind: 'command', execution: { commandId } }` for a native command,
   * whose lifecycle ends with one `session.query.completed` naming that id. Only the
   * command's completion is outstanding, so an ordinary prompt followed by a native command
   * can no longer leave a dangling count that keeps `inFlight` true and blocks `/rewind`.
   * A server that answers without a `kind` (an older bridge, or a command with no id) keeps
   * the anonymous one-completion-per-query accounting.
   */
  private recordQueryReceipt(sessionId: string, receipt: unknown): void {
    this.pendingQueryReceipts = Math.max(0, this.pendingQueryReceipts - 1)
    if (sessionId !== this.state.sessionId) return
    const result = receipt !== null && typeof receipt === 'object' ? receipt as Record<string, any> : undefined
    const kind = typeof result?.kind === 'string' ? result.kind : ''
    if (kind === 'prompt') return
    if (kind === 'command') {
      const commandId = typeof result?.execution?.commandId === 'string' ? result.execution.commandId : ''
      if (commandId.length > 0) {
        // The receipt names the in-flight command: remember its id so a `command/done`
        // event can be correlated with it, and take any failure that arrived before the
        // receipt under the same id (v0.6.5 review).
        if (this.inFlightCommandText !== undefined) {
          this.inFlightCommandId = commandId
          if (this.earlyFailedCommandIds.delete(commandId)) {
            // That failure was reported for the command this receipt names: it belongs to
            // the in-flight command after all.
            this.inFlightCommandFailed = true
          } else {
            // Pre-receipt failures recorded under another id were never ours: drop them so
            // they cannot be attributed to this command later.
            this.earlyFailedCommandIds.clear()
          }
        }
        if (this.earlyCommandCompletions.delete(commandId)) {
          // Its completion arrived before the receipt did (the SDK sends a command's
          // lifecycle notifications first): the command is already done.
          this.settleQueryTurn()
          return
        }
        this.pendingCommandCompletions.add(commandId)
        return
      }
      // A command receipt from an older server that names no command id: with exactly one
      // pre-receipt failure recorded for this command, that failure is the only candidate.
      if (this.inFlightCommandText !== undefined && this.earlyFailedCommandIds.size === 1) {
        const only = this.earlyFailedCommandIds.values().next().value
        if (typeof only === 'string') {
          this.earlyFailedCommandIds.delete(only)
          this.inFlightCommandFailed = true
        }
      }
    }
    // No kind (an older server), or a command without an id: one anonymous completion.
    if (this.earlyQueryCompletions > 0) {
      this.earlyQueryCompletions -= 1
      this.settleQueryTurn()
      return
    }
    this.pendingQueryCompletions += 1
  }

  /** Forget every outstanding `session/query` receipt and completion (session change/close). */
  private resetQueryCompletionTracking(): void {
    this.pendingQueryCompletions = 0
    this.pendingQueryReceipts = 0
    this.pendingCommandCompletions.clear()
    this.earlyCommandCompletions.clear()
    this.earlyFailedCommandIds.clear()
    this.earlyQueryCompletions = 0
    // A first-turn admission still pending belongs to the session that just went away: any
    // steer awaiting it wakes up and sees the invalidation (v0.6.6 Residual N13).
    this.pendingQueryAdmission?.settle(false)
  }

  /** Whether any `session/query` completion is still awaited in this session. */
  private hasOutstandingQueryCompletion(): boolean {
    return this.pendingQueryCompletions > 0
      || this.pendingCommandCompletions.size > 0
      || this.pendingQueryReceipts > 0
  }

  /**
   * A query's completion landed and nothing else is outstanding: the turn is over, so
   * `inFlight` clears and a queued follow-up may drain.
   */
  private settleQueryTurn(): void {
    if (this.hasOutstandingQueryCompletion()) return
    // A native slash command completes through `session.query.completed` and emits no
    // `turn/end` (v0.6.5 N03): record its outcome so the queue behind it advances on a
    // clean command and parks on a failed one instead of hanging forever or running a
    // follow-up prompt under the wrong permission preset.
    if (this.inFlightCommandText !== undefined) {
      const failed = this.inFlightCommandFailed
      this.inFlightCommandText = undefined
      this.inFlightCommandId = undefined
      this.inFlightCommandFailed = false
      // The command is over: no pre-receipt id can belong to a later command, which may
      // not even have been submitted yet.
      this.earlyFailedCommandIds.clear()
      if (failed) {
        this.lastTurnOutcome = 'error'
        if ((this.state.queuedPrompts?.length ?? 0) > 0) this.queueParked = true
      } else {
        this.lastTurnOutcome = 'completed'
      }
    }
    this.set({ inFlight: false })
    this.maybeDrainQueue()
  }

  /**
   * Attribute a reported command failure to the in-flight native command (v0.6.6 A01).
   *
   * Shared by `command/done` and `session.query.completed` so both failure channels use one
   * correlation rule:
   * - nothing to attribute when no native command is in flight;
   * - a `commandId` that matches the receipt's id marks the command failed, a foreign id is
   *   ignored outright, and an id that arrives before the receipt named ours is held in
   *   {@link earlyFailedCommandIds} for `recordQueryReceipt` to confirm (never marking the
   *   command failed on an id that may not be its own);
   * - an anonymous failure belongs to the command only while no `commandId` has been named
   *   for it yet.
   */
  private recordCommandFailure(commandId: string | undefined): void {
    if (this.inFlightCommandText === undefined) return
    if (commandId !== undefined) {
      if (this.inFlightCommandId !== undefined) {
        if (commandId === this.inFlightCommandId) this.inFlightCommandFailed = true
        return
      }
      if (this.pendingQueryReceipts > 0) {
        this.earlyFailedCommandIds.add(commandId)
        if (this.earlyFailedCommandIds.size > 64) {
          const oldest = this.earlyFailedCommandIds.values().next().value
          if (typeof oldest === 'string') this.earlyFailedCommandIds.delete(oldest)
        }
      }
      return
    }
    if (this.inFlightCommandId === undefined) this.inFlightCommandFailed = true
  }

  /** Whether a `session.query.completed` payload reports that the command failed. */
  private completionReportsFailure(payload: Record<string, any>): boolean {
    const candidates = [payload, payload.result, payload.execution]
    for (const candidate of candidates) {
      if (candidate === null || typeof candidate !== 'object') continue
      if (candidate.ok === false || candidate.success === false || candidate.failed === true) return true
      if (candidate.error !== undefined && candidate.error !== null) return true
      const status = typeof candidate.status === 'string' ? candidate.status.toLowerCase() : ''
      if (status === 'error' || status === 'failed' || status === 'failure') return true
    }
    return false
  }

  /**
   * Account for one `session.query.completed` notification.
   *
   * A completion correlated with a `commandId` settles only a command this controller is
   * waiting for; one that arrives before its receipt resolved is remembered for the
   * receipt (`earlyCommandCompletions`); one for some other command is ignored rather than
   * counted against this turn. A completion with no `commandId` (an older server) consumes
   * an anonymous count, or is remembered as an early one while a receipt is in flight.
   */
  private noteQueryCompletion(commandId: string | undefined): void {
    if (commandId !== undefined) {
      if (this.pendingCommandCompletions.delete(commandId)) {
        this.settleQueryTurn()
        return
      }
      if (this.pendingQueryReceipts > 0) {
        // The receipt has not resolved yet: hand the completion to it.
        this.earlyCommandCompletions.add(commandId)
        if (this.earlyCommandCompletions.size > 64) {
          const oldest = this.earlyCommandCompletions.values().next().value
          if (typeof oldest === 'string') this.earlyCommandCompletions.delete(oldest)
        }
        return
      }
      return
    }
    if (this.pendingQueryCompletions > 0) {
      this.pendingQueryCompletions -= 1
      this.settleQueryTurn()
      return
    }
    if (this.pendingQueryReceipts > 0) {
      this.earlyQueryCompletions += 1
      return
    }
  }

  /** Steer the active turn at its next step boundary (or queue a follow-up on stock servers). */
  async steer(text: string): Promise<void> {
    const clean = text.trim()
    if (clean.length === 0) return
    // Nobody is running yet on the connecting shell: a steer is a prompt to queue.
    if (this.state.connecting) {
      this.queueConnectingSubmit(clean, true)
      return
    }
    if (this.state.switching) {
      this.set({ hint: 'switching session' })
      return
    }
    // A native slash command is running (v0.6.6 G03): dsh cannot steer a command, so a
    // prompt typed meanwhile joins the ordered queue behind it instead of being sent as a
    // steer — and it stays parked when the command fails (an invalid `/permission` value
    // must never let the queued prompt run under the previous preset).
    if (this.inFlightCommandText !== undefined) {
      this.enqueuePrompt(clean)
      return
    }
    if (!(this.state.inFlight || this.state.status === 'running')) {
      await this.submit(clean)
      return
    }
    // A steer can race the capture a just-ended turn left running: wait for it so the
    // steered prompt cannot mutate the tree the capture is snapshotting (review S06). The
    // transcript already shows what was typed, so typing stays responsive while this waits.
    const steerSessionId = this.state.sessionId
    // A steer is admitted under the same generation as a prompt: `cancel()` bumps it
    // synchronously, so a steer parked on the capture never reaches dsh after the cancel
    // (re-audit H03).
    const admission = this.admissionGen
    // Written and booked with the echo itself: a steer whose admission a cancel invalidates
    // is removed again, so the renderer must not have committed it (Round-3 R21, Round-4 T17).
    const echoId = this.nextId++
    this.appendPendingEcho(echoId, clean, steerSessionId, admission, false)
    // A steer belongs to the turn it steers: it only names that turn when nothing else
    // has (a turn started by a native command), so a follow-up never renames it (review B05).
    if (this.pendingTurnPrompt === undefined) this.pendingTurnPrompt = clean
    this.set({ hint: '' })
    /**
     * Drop the steer when its admission was invalidated or its session went away.
     * Cancelled: the echo leaves the transcript and any follow-up stays parked (Round-3 R21,
     * Round-4 T17). Closed or switched without a cancel: the echo leaves too, but the typed
     * text is restored as an editable draft so it is never lost (v0.6.6 Residual N13).
     */
    const abandonSteer = (): boolean => {
      if (!(this.closing || this.childTerminated || this.state.sessionId !== steerSessionId || admission !== this.admissionGen)) {
        return false
      }
      const invalidated = admission !== this.admissionGen
      this.removeEchoItem(echoId)
      if (this.pendingTurnPrompt === clean) this.pendingTurnPrompt = undefined
      if (invalidated) {
        if ((this.state.queuedPrompts?.length ?? 0) > 0) this.queueParked = true
      } else {
        this.preserveRejectedSteer(clean)
      }
      this.untrackPendingEcho(echoId)
      return true
    }
    await this.settleCapture()
    if (abandonSteer()) return
    // The session's first `session/query` may still be on its way to dsh (v0.6.6 Residual
    // N13): steering before the server has admitted the session answers `unknown session`,
    // so wait for the admission and re-check the world afterwards.
    const pendingAdmission = this.pendingQueryAdmission
    if (pendingAdmission !== undefined && pendingAdmission.sessionId === steerSessionId) {
      await pendingAdmission.promise
      if (abandonSteer()) return
      if (!(this.state.inFlight || this.state.status === 'running')) {
        // The initial turn finished (or failed) while this steer waited, so there is no
        // turn left to steer: the echo leaves and the text is delivered either as a fresh
        // prompt (clean completion) or as the restored draft (failed turn), never dropped.
        this.removeEchoItem(echoId)
        this.untrackPendingEcho(echoId)
        if (this.pendingTurnPrompt === clean) this.pendingTurnPrompt = undefined
        if (this.lastTurnOutcome === 'completed') await this.submit(clean)
        else this.preserveRejectedSteer(clean)
        return
      }
    }
    const method = this.state.bridgeMethods.includes(BRIDGE_METHODS.sessionSteer) ? BRIDGE_METHODS.sessionSteer : 'session/query'
    // A stock server has no `session/steer`: the steer falls back to a `session/query`, whose
    // own completion (by kind, see `recordQueryReceipt`) still belongs to this turn. It has
    // to be accounted for like `submit`'s query — an uncounted completion would settle the
    // turn the queue drain just submitted.
    const asQuery = method === 'session/query'
    if (asQuery) this.pendingQueryReceipts += 1
    // The echo stays removable until the request resolves (v0.6.6 Residual N13): a steer
    // that fails (the turn ended first, or `unknown session`) must not leave an orphan
    // user row behind for a prompt dsh never received.
    try {
      const receipt = await this.connection.client.request(method, {
        sessionId: this.state.sessionId,
        contentBlocks: [{ type: 'text', text: clean }],
      })
      if (asQuery) this.recordQueryReceipt(steerSessionId, receipt)
      this.untrackPendingEcho(echoId)
    } catch (error) {
      if (asQuery && steerSessionId === this.state.sessionId) {
        this.pendingQueryReceipts = Math.max(0, this.pendingQueryReceipts - 1)
      }
      const message = error instanceof Error ? error.message : String(error)
      // The steer never landed: its orphan echo leaves the transcript and the typed text is
      // kept — queued behind a still-running turn, or handed back to the composer when the
      // turn is already over — so a rejected steer never drops what the user typed.
      this.removeEchoItem(echoId)
      this.untrackPendingEcho(echoId)
      if (this.pendingTurnPrompt === clean) this.pendingTurnPrompt = undefined
      this.addNotice(`steer failed: ${message}`, 'err')
      if (this.state.inFlight || this.state.status === 'running') this.enqueuePrompt(clean)
      else this.preserveRejectedSteer(clean)
    }
  }

  async cancel(): Promise<void> {
    // Invalidate every admission still parked on a checkpoint capture, synchronously and
    // before the cancel request leaves: such a prompt was cancelled while it waited, so it
    // must never reach dsh after the `session/cancel` below — a query sent after a cancel
    // starts a fresh turn for a prompt the user just stopped (review S06, re-audit H03).
    // A queue waiting behind the cancelled turn is parked too, so no follow-up fires onto it.
    this.admissionGen += 1
    // Any steer awaiting the first turn's admission wakes up at once and drops its optimistic
    // echo instead of waiting for the in-flight `session/query` RPC to finish (v0.6.6 Piece 1
    // review).
    this.pendingQueryAdmission?.settle(false)
    if ((this.state.inFlight || this.state.status === 'running') && (this.state.queuedPrompts?.length ?? 0) > 0) {
      this.queueParked = true
    }
    // A prompt that was still waiting on the previous turn's capture never reached dsh:
    // its optimistic echo leaves the transcript at once, and since no server turn is behind
    // it the `stopping` flag below would never be cleared by a reply (Round-3 R21).
    const invalidated = this.invalidatePendingEchoes()
    if (this.state.connecting) {
      // No session exists on the server yet: cancel means "drop what I typed while
      // connecting" — its echoes are already gone (`invalidatePendingEchoes`) and the queue
      // must not fire after the connection attaches (v0.6.2 Pass 2 P4).
      this.connectingQueue = []
      this.startupParked = false
      this.startupDraftAdopted = false
      this.startupRestoredDraft = undefined
      this.setQueuedEntries([])
      this.set({ stopping: false })
      return
    }
    this.set({ stopping: !invalidated.prompt })
    try {
      await this.connection.client.request(BRIDGE_METHODS.sessionCancel, { sessionId: this.state.sessionId })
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
    if (this.state.switching) {
      this.set({ hint: 'switching session' })
      return
    }
    await this.withSwitch(async () => {
      const previous = this.state.sessionId
      // The model/effort the user picked for this session; the new one starts from the
      // connection's route in the SDK, so it has to be carried across explicitly.
      const selection: ModelRoute = this.state.route
      try { await this.connection.client.request(BRIDGE_METHODS.sessionClose, { sessionId: previous }) } catch { /* stock server has no close */ }
      // Prompts belong to the session that raised them: settle them rather than
      // dropping the resolvers on the floor.
      this.cancelApprovals()
      this.cancelQuestions()
      // A capture still running reads the tree of the session we are leaving.
      this.resetCaptureAbort()
      this.turnCount = 0
      // A brand-new session starts at turn 0 with nothing before it: the count is exact.
      this.turnCountAuthoritative = true
      this.turnCountUnknownReason = undefined
      const sessionId = randomUUID()
      this.set({
        sessionId, title: '', cwd: this.connection.target.cwd, status: 'idle', inFlight: false, items: [],
        // A brand-new agent is built from the original connection options, so show that
        // route (and no stale context window) until the selection is reapplied below.
        route: this.connection.route, contextWindow: undefined,
        live: emptyLive(), draft: undefined, workerProgress: {}, profileState: undefined, programOutcome: undefined, hint: '', usage: undefined, sessionUsage: undefined, pendingQuestion: undefined, permissionPreset: undefined, preset: undefined,
        runStartedAt: undefined, streamStartedAt: undefined, stepChars: 0, streamChars: 0, stopping: false, tokensPerSec: undefined,
        // Queued follow-ups belonged to the session that just closed.
        queuedPrompts: [],
        restoredDraft: undefined,
      })
      this.queuedEntries = []
      this.lastTurnOutcome = undefined
      this.resetQueryCompletionTracking()
      this.queueParked = false
      this.startupParked = false
      this.startupDraftAdopted = false
      this.startupRestoredDraft = undefined
      this.inFlightCommandText = undefined
      this.inFlightCommandId = undefined
      this.inFlightCommandFailed = false
      // A brand-new session has no completed turns: no labels survive the old one.
      this.turnPrompts = []
      this.pendingTurnPrompt = undefined
      // The profile's own per-session state belonged to the session that just closed.
      this.profile.onSessionReset?.(this.profileHost)
      await this.reapplyRoute(sessionId, selection)
      this.set({ items: [this.bannerItem()] })
      this.addInfo([[{ text: `New session ${shortSessionId(this.state.sessionId)}`, dim: true }]])
      void this.refreshContextWindow()
      if (this.state.bridgeMethods.includes(BRIDGE_METHODS.presetList)) void this.refreshPreset()
      // A brand-new session starts on dsh's default permission preset, not on whatever the
      // session it replaced ran under (v0.5.4).
      void this.seedDefaultPermission(sessionId)
    })
  }

  /**
   * Carry a session's model selection into a fresh session. The SDK builds the new
   * agent from the original connection options, so the choice has to be re-applied
   * (`session/set-config`) and read back from what it accepted — otherwise `/new`
   * would keep advertising a model the new session is not using.
   */
  private async reapplyRoute(sessionId: string, selection: ModelRoute): Promise<void> {
    if (!this.state.bridgeMethods.includes(BRIDGE_METHODS.sessionSetConfig)) return
    const initial = this.connection.route
    if (selection.provider === initial.provider
      && selection.model === initial.model
      && (selection.reasoningEffort ?? null) === (initial.reasoningEffort ?? null)) {
      return
    }
    try {
      const result = await this.connection.client.request(BRIDGE_METHODS.sessionSetConfig, {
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
    this.refuseWhileSwitching()
    const result = await this.connection.client.request(BRIDGE_METHODS.sessionSetConfig, {
      sessionId: this.state.sessionId, provider, model, reasoningEffort: null,
    }) as { selection?: { provider?: string; model?: string } }
    const next: ModelRoute = { provider: result?.selection?.provider ?? provider, model: result?.selection?.model ?? model }
    this.set({ route: next })
    void this.refreshContextWindow()
    return next
  }

  async setEffort(effort: string | null): Promise<ModelRoute> {
    this.refuseWhileSwitching()
    const result = await this.connection.client.request(BRIDGE_METHODS.sessionSetConfig, {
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
    return await this.connection.client.request(BRIDGE_METHODS.llmCatalog, {}) as Catalog
  }

  async modelInfo(): Promise<ModelDetails> {
    return await this.connection.client.request(BRIDGE_METHODS.llmModel, {
      provider: this.state.route.provider, model: this.state.route.model,
    }) as ModelDetails
  }

  /** The requests waiting for an answer, oldest first (the modal shows the first). */
  pendingApprovals(): readonly PendingApproval[] {
    return this.approvalQueue
  }

  /**
   * Allocate the opaque token that names one approval request (Round-5 U03).
   *
   * Monotonic for the controller's lifetime and never derived from the provider's `callId`:
   * a provider can reuse a `callId` (`callId: 'a'` again after the first request was
   * cancelled, rejected or its session replaced), and an identity built from the `callId`
   * then let a delayed `flare/allow-session` grant for the first request answer the second
   * one. The provider's `callId` still rides on the request as {@link PendingApproval.callId}
   * for previews and diagnostics; only this token answers a request, and only once.
   */
  private nextApprovalId(): string {
    this.approvalSeq += 1
    return `approval-${this.approvalSeq}`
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

  /**
   * Settle EVERY queued question as `cancelled` — not only the one on screen — so no
   * parallel tool call hangs waiting on a prompt that left the screen (session switch,
   * new session, child exit, close).
   */
  private cancelQuestions(): void {
    const queued = this.questionQueue
    this.questionQueue = []
    for (const entry of queued) entry.resolve({ cancelled: true })
    if (this.state.pendingQuestion !== undefined) this.set({ pendingQuestion: undefined })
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
    const result = await this.connection.client.request(BRIDGE_METHODS.sessionList, {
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
    this.refuseWhileSwitching()
    return await this.withSwitch(() => this.enterSession(sessionId))
  }

  /**
   * The work of `resumeSession`, run inside a switch lock the caller already holds.
   * `/fork` and `/rewind` both finish here: they are already the switch in progress, so
   * they must not be refused by the lock they are holding.
   */
  private async enterSession(sessionId: string, options: { skipPendingRewind?: boolean } = {}): Promise<ResumeInfo> {
    const previous = this.state.sessionId
    if (previous === sessionId) {
      return { sessionId, title: this.state.title, turns: 0, hiddenTurns: 0, replayed: false }
    }
    this.cancelQuestions()
    await this.connection.client.request('session/resume', { sessionId })
    if (this.state.bridgeMethods.includes(BRIDGE_METHODS.sessionClose)) {
      try { await this.connection.client.request(BRIDGE_METHODS.sessionClose, { sessionId: previous }) } catch { /* nothing to close */ }
    }
    let events: unknown[] = []
    let eventTotal: number | undefined
    let cwd = this.state.cwd
    let liveCwd: string | undefined
    let permissionPreset: string | undefined
    let preset: string | undefined
    let replayError: string | undefined
    /** Whether `session/history` was reachable at all (a stock bridge has none). */
    let historyAvailable = false
    /** Whether the paging walk reached the head of the log rather than the page limit. */
    let pagesComplete = false
    try {
      const dir = await this.connection.client.request('session/working-directory/get', { sessionId }) as { cwd?: unknown }
      if (typeof dir?.cwd === 'string' && dir.cwd.length > 0) liveCwd = dir.cwd
    } catch { /* working-directory service may be absent */ }
    // The live answer is what the resumed agent is actually running in — the history
    // header is the directory the session was *created* in, so it is only a fallback.
    if (liveCwd !== undefined) cwd = liveCwd
    if (this.state.bridgeMethods.includes(BRIDGE_METHODS.sessionHistory)) {
      historyAvailable = true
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
            history = await this.connection.client.request(BRIDGE_METHODS.sessionHistory, {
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
          if (typeof cursor !== 'number' || cursor <= 0) {
            // The walk reached the head of the log: every event is in `pages`.
            pagesComplete = true
            break
          }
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
    // A tool result the harness calls successful can still be a profile-level failure
    // (a Flare worker reports `success: false` in its text envelope): the profile decides.
    const replayed = replayEvents(
      events,
      () => this.nextId++,
      Number.POSITIVE_INFINITY,
      (name, output) => this.profile.tools?.isToolResultFailure?.(name, output) === true,
    )
    const title = replayed.title ?? ''
    // Checkpoints are keyed by turn: a resumed session continues the count the log
    // already has, so turn N always names the same boundary for `/rewind`. The count
    // is every `turn/end` in the log — the same thing the live count increments on
    // and the same thing `turnEndLogIndex` walks — not `replayed.turns`, which counts
    // only turns with visible content (an empty aborted turn would shift every
    // boundary after it).
    this.turnCount = countTurnEnds(events)
    // The count is only the session's absolute turn count when the whole log was replayed
    // (review S07): a stock bridge has no `session/history` at all, a failed page leaves a
    // suffix, and a log past the replay limit leaves its oldest pages behind. Numbering a
    // new turn from a suffix would store its checkpoint under a turn that already holds a
    // different tree, displacing the earlier turn's boundary.
    const authority = turnCountAuthority({
      historyAvailable,
      pagesComplete,
      replayedEvents: events.length,
      ...(replayError === undefined ? {} : { replayError }),
      ...(eventTotal === undefined ? {} : { totalEvents: eventTotal }),
    })
    this.turnCountAuthoritative = authority.authoritative
    this.turnCountUnknownReason = authority.reason
    if (authority.authoritative) this.checkpointSkipNotice = undefined
    this.stepStartedAt = undefined
    // Requests from the session we are leaving can no longer be answered.
    this.cancelApprovals()
    this.cancelQuestions()
    // A capture still running reads the tree of the session we are leaving.
    this.resetCaptureAbort()
    // The selection of the session we are leaving says nothing about the resumed
    // agent, which the SDK built elsewhere: read its own back (a read-only
    // `session/set-config` call) and fall back to the connection route when the
    // bridge cannot report it. The banner, `/status` and the agent then agree.
    const route = (await this.readSessionRoute(sessionId)) ?? this.connection.route
    // Defence in depth: the `onRequest` guard already cancels anything raised while
    // `switching` is true, but a prompt queued before the switch began could still be
    // sitting here. Settle every one of them before the state becomes the new session,
    // so no approval or question can ever leak across the session boundary.
    this.cancelApprovals()
    this.cancelQuestions()
    // Follow-ups typed while the shell was still connecting belong to the startup selection
    // this resume is performing (v0.6.4 M02): they carry onto the selected session instead
    // of being wiped with the session being left, and drain after the first prompt's turn.
    // Each keeps its echo flag so a queued native command still runs without a user row
    // (v0.6.5 N03).
    const deferredFollowUps = this.state.connecting === true ? this.queuedEntries : []
    this.set({
      sessionId, title, cwd, route, contextWindow: undefined, status: 'idle', inFlight: false, live: emptyLive(), draft: undefined, workerProgress: {}, profileState: undefined, programOutcome: undefined,
      usage: undefined, sessionUsage: replayed.sessionUsage, pendingQuestion: undefined, permissionPreset,
      ...(preset === undefined ? {} : { preset }), stopping: false,
      hint: '', runStartedAt: undefined, streamStartedAt: undefined, stepChars: 0, streamChars: 0, tokensPerSec: undefined,
      // Queued follow-ups belong to the session being left, never to the new one — except
      // the startup follow-ups in flight above.
      queuedPrompts: deferredFollowUps.map(entry => entry.text),
      restoredDraft: undefined,
    })
    this.queuedEntries = deferredFollowUps
    this.lastTurnOutcome = undefined
    this.resetQueryCompletionTracking()
    this.queueParked = false
    // A session switch retires a parked startup sequence (v0.6.5 N11).
    this.startupParked = false
    this.startupDraftAdopted = false
    this.startupRestoredDraft = undefined
    this.inFlightCommandText = undefined
    this.inFlightCommandId = undefined
    this.inFlightCommandFailed = false
    // The replayed log carries each completed turn's own prompt, indexed by the turn's
    // `turn/end` ordinal: the rewind picker and its draft refill use those labels instead
    // of counting user items, which a steered follow-up would shift (review B05).
    this.turnPrompts = [...replayed.turnPrompts]
    this.pendingTurnPrompt = undefined
    // The new session is the one on screen from here on: a prompt addressed to it is a
    // genuine prompt and must be shown (the baseline capture below can take a while), while
    // one naming the session we just left is still cancelled by its session id.
    this.switchingAway = false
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
    // A resumed session's profile state is derived from its own log: fold the raw events
    // into the profile, so plan mode, the active goal, the todo list and any subagent
    // run come back exactly as the live session showed them. A fork and a rewind both
    // end here too, so they restore the child's state the same way.
    this.profile.onSessionReset?.(this.profileHost)
    for (const event of events as Array<Record<string, any>>) {
      this.profile.onSessionEvent?.(event, this.profileHost, { replaying: true })
    }
    // A `/rewind` stages its working-tree restore on the child's store before running it
    // (`rewindSessionLocked`): a marker still on disk here means a previous process died
    // between the fork and the checkout, so the restore is finished before anything else
    // — the baseline capture below included — looks at the working tree. The rewind that
    // staged it passes `skipPendingRewind` because it runs its own restore (and reports
    // its own failure) right after.
    if (options.skipPendingRewind !== true) await this.recoverPendingRewind(sessionId, cwd)
    // A session opened or resumed here may already have turns whose `turn/end` this
    // TUI never saw, so it has no checkpoints for them. The working tree as it is
    // right now is the boundary *before the next turn*: recording it for the turn
    // count so far is what lets `/rewind 1` work after one more turn. Awaited so
    // that anything the caller writes afterwards (a rewind's carried-over
    // checkpoints) lands on top of it.
    if (this.turnCount >= 1) {
      // With an unknown absolute count the baseline's turn number is a guess: writing it
      // would replace the earlier turn's real tree with the current working tree when that
      // number is taken, and mint a false entry ahead of a real checkpoint when it is not
      // (review S07, re-audit H02), so the baseline is skipped like every other numbered
      // save until the absolute count is known.
      if (!this.turnCountAuthoritative) {
        const reason = this.turnCountUnknownReason ?? 'the session history was not completely replayed'
        this.warnNumberedCheckpointSkip(
          `baseline:${reason}`,
          `checkpoint baseline for turn ${this.turnCount} not recorded: ${reason} — no numbered checkpoint is written until the session's turns can be numbered`,
        )
      } else {
        await captureBaselineCheckpoint({
          sessionId, turn: this.turnCount, cwd, signal: this.captureAbort.signal,
        }).catch(() => { /* a baseline checkpoint never disturbs a resume */ })
      }
    }
    void this.refreshContextWindow()
    if (this.state.bridgeMethods.includes(BRIDGE_METHODS.presetList)) void this.refreshPreset()
    // A log whose replay carried no `permission/preset` event (an empty or older session)
    // still reports dsh's default preset instead of leaving the state without one; a
    // replayed preset stays authoritative (the seed never overwrites it).
    if (permissionPreset === undefined) void this.seedDefaultPermission(sessionId)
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
    this.refuseWhileSwitching()
    if (!this.state.bridgeMethods.includes(BRIDGE_METHODS.sessionFork)) {
      throw new Error('fork needs the sessionData service in this profile')
    }
    return await this.withSwitch(async () => {
      const from = this.state.sessionId
      const title = typeof name === 'string' ? name.trim() : ''
      const result = await this.connection.client.request(BRIDGE_METHODS.sessionFork, {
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
      // resume, write them afterwards (the resume records a baseline for the child's
      // own turn count first; the parent's entries — with their trees and fork points —
      // replace it, and `pruneCheckpoints` drops anything the child does not reach).
      const carried = loadCheckpoints(from)
      // The child is picked up through the resume path, which is also what clears the
      // profile's per-session state (plan mode, goal, todos) and replays the child's log
      // into it — a fork taken before the switch keeps its state if the fork itself fails.
      const info = await this.enterSession(childId)
      for (const entry of carried) {
        if (entry.turn <= this.turnCount) saveCheckpoint({ ...entry, sessionId: childId })
      }
      pruneCheckpoints(childId, this.turnCount)
      // Entering the child replaces the transcript with its (identical) log, so without
      // this line a fork would be invisible: the only lasting sign is this notice naming
      // both ids.
      this.addNotice(
        `Forked ${shortSessionId(childId)} from ${shortSessionId(from)}${forkTitle === undefined ? '' : ` · ${forkTitle}`}`,
        'dim',
      )
      return { ...info, from, ...(forkTitle === undefined ? {} : { forkTitle }) }
    })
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
   *
   * `options.restoreTree: false` rewinds the conversation alone: no snapshot of the
   * working tree is taken, no checkpoint is restored, and the files are left exactly
   * as they are (`treeRestored: false`, `conversationOnly: true`). That path never needs
   * a checkpoint — only the turn's `turn/end` event index the fork is cut at — so it
   * works for a turn whose capture failed, was dropped by the cap, or happened before
   * this TUI session.
   *
   * With no `restoreTree` option the rewind **adapts to the directory**: inside a git
   * work tree it restores the tree (and refuses when the turn has no checkpoint, so a
   * missing restore is never silent); outside one it falls back to a conversation-only
   * rewind, because no checkpoint can exist there. `options.restoreTree: true` asks for
   * the tree explicitly, so it still refuses outside a git work tree.
   */
  async rewindSession(turnsBack = 1, options?: { restoreTree?: boolean }): Promise<RewindInfo> {
    if (this.state.inFlight || this.state.status === 'running') {
      this.set({ hint: 'still running' })
      throw new Error('session is still running')
    }
    // A local `!<command>` writes straight into the working tree, and the restore rewrites
    // that tree: a shell still running would race the checkout and lose its own edit (or
    // land in the restored tree). Refuse until it settles (Round-3 R06).
    if (this.activeShells.size > 0) {
      this.set({ hint: 'local shell running' })
      throw new Error('a local shell is still running — wait for it to finish before rewinding')
    }
    this.refuseWhileSwitching()
    return await this.withSwitch(() => this.rewindSessionLocked(turnsBack, options))
  }

  /** The work of `rewindSession`, run inside a switch lock the caller already holds. */
  private async rewindSessionLocked(turnsBack: number, options?: { restoreTree?: boolean }): Promise<RewindInfo> {
    const requestedRestore = options?.restoreTree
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
    if (!this.state.bridgeMethods.includes(BRIDGE_METHODS.sessionFork)) {
      throw new Error('rewind needs the sessionData service in this profile')
    }
    // A numbered rewind cuts at `turnCount - n` and names that turn's `turn/end` in the log:
    // when the absolute count is unknown (an incomplete replay) the number names the wrong
    // boundary, so the rewind refuses instead of cutting at a guess (review S07).
    if (!this.turnCountAuthoritative) {
      throw new Error(
        `rewind cannot number the session's turns: ${this.turnCountUnknownReason ?? 'the session history was not completely replayed'} — /rewind 0 still restores the latest checkpoint`,
      )
    }
    const target = this.turnCount - n
    if (target < 1) {
      const turns = this.turnCount
      throw new Error(`nothing to rewind to: the session has ${turns} completed turn${turns === 1 ? '' : 's'}`)
    }
    const checkpoint = checkpoints.find(entry => entry.turn === target)
    // Adaptive default (no explicit `restoreTree`): a directory that is not a git work
    // tree can hold no checkpoint at all, so the rewind falls back to the conversation
    // alone instead of refusing. Inside a work tree the restore stays the default and a
    // missing checkpoint still refuses below, so a git repository never silently skips
    // the file restore the user expects.
    const restoreTree = requestedRestore !== false
      && !(requestedRestore === undefined && checkpoint === undefined && !(await isGitWorkTree(cwd)))
    if (checkpoint === undefined && restoreTree) {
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
    // A conversation-only rewind (or a checkpoint whose `seq` never made it into the
    // store — the baseline recorded on resume) cuts the fork at the turn's `turn/end`
    // event index, found by walking the session log. That walk also refuses a checkpoint
    // the log can no longer be replayed to (a `seq` past the end of the log, or a
    // compaction boundary the target predates) — before the tree is snapshotted or
    // `session/fork` is called, so an unreplayable rewind changes nothing.
    const at = await this.resolveRewindBoundary(target, checkpoint)
    // Snapshot the working tree before anything moves. The restore needs it to know
    // which files a later turn created, and it is the recovery point — so the rewind
    // is refused outright (no fork, no checkout) unless it succeeded. A conversation-only
    // rewind touches no file, so it takes no snapshot and records no recovery point.
    let snapshotTree: string | undefined
    let snapshotRepoRoot: string | undefined
    let snapshotInfoExclude: string | undefined
    if (restoreTree) {
      const snapshot = await snapshotWorkingTree(cwd)
      if (!snapshot.ok || snapshot.tree === undefined) {
        throw new Error(`could not snapshot the working tree: ${snapshot.error ?? 'unknown error'}`)
      }
      // The checkpoint must belong to the work tree this rewind would restore into: a
      // legacy entry (no `repoRoot`) or one captured in another worktree of the same
      // repository is refused here — before the recovery point is recorded and before
      // `session/fork` — so a rewind that cannot restore the tree never forks the
      // conversation either (worktrees share the object store, so the tree id would
      // resolve there and overwrite the wrong files).
      if (checkpoint !== undefined) {
        const verdict = await verifyCheckpointRepoRoot(cwd, checkpoint.repoRoot)
        if (!verdict.ok) {
          throw new Error(verdict.reason === 'missing'
            ? `checkpoint for turn ${target} has no worktree root (older store format) — use conversation-only rewind (double-Esc picker)`
            : `refusing to rewind: ${verdict.error}`)
        }
        // The tree has to be in the object store before the pre-rewind state is recorded
        // and before `session/fork` is called: a tree maintenance pruned refuses the rewind
        // here, while the conversation and the working tree are both untouched (review B11).
        await this.requireCheckpointTree(cwd, checkpoint.tree, `for turn ${target}`)
      }
      // Keep the pre-rewind state beside the current turn's checkpoint: its own `tree`
      // and `seq` stay intact, and `/rewind 0` restores the snapshot from the session
      // this rewind leaves behind. A snapshot that only lives in memory is no recovery
      // point at all, so a failed save refuses the rewind here — before the fork, before
      // any checkout — exactly like a failed snapshot (audit S9).
      const recorded = saveRewindState(from, this.turnCount, snapshot.tree, undefined, undefined, snapshot.repoRoot, snapshot.infoExclude)
      if (!recorded.ok) {
        throw new Error(`could not record the pre-rewind state: ${recorded.error ?? 'unknown error'}`)
      }
      snapshotTree = snapshot.tree
      snapshotRepoRoot = snapshot.repoRoot
      snapshotInfoExclude = snapshot.infoExclude
    }
    const fork = await this.connection.client.request(BRIDGE_METHODS.sessionFork, {
      sessionId: from,
      at,
      origin: 'rewind',
    }) as { sessionId?: unknown }
    const childId = typeof fork?.sessionId === 'string' && fork.sessionId.length > 0 ? fork.sessionId : ''
    if (childId.length === 0) throw new Error('session/fork returned no session id')
    // Stage the restore on the child's store *before* running it. A crash between the
    // fork and the checkout otherwise leaves a child whose conversation is rewound while
    // the working tree still holds the later turns, with nothing recording what was
    // owed: the marker (`pendingRewind`) is what a later `enterSession` reads to finish
    // the restore. It is cleared once the restore settles in either direction, so the
    // marker means "crashed mid-restore" and never "watched a restore fail".
    let pendingStaged = false
    if (restoreTree && checkpoint !== undefined && snapshotTree !== undefined) {
      const staged = savePendingRewind(childId, {
        fromSessionId: from,
        childSessionId: childId,
        targetTurn: target,
        tree: checkpoint.tree,
        currentTree: snapshotTree,
        repoRoot: snapshotRepoRoot ?? checkpoint.repoRoot ?? cwd,
        ...(checkpoint.infoExclude === undefined ? {} : { infoExclude: checkpoint.infoExclude }),
        createdAt: Date.now(),
      })
      pendingStaged = staged.ok
      if (!staged.ok) {
        this.addNotice(
          `rewind: the restore could not be staged (${staged.error ?? 'unknown error'}) — an interrupted restore cannot be recovered`,
          'warn',
        )
      }
    }
    // The checkpoint names the work tree it was captured in: a checkpoint from another
    // worktree of the same repository would resolve (they share the object store) but
    // restore that worktree's files over this one's, so the restore refuses instead.
    const restored = restoreTree && checkpoint !== undefined && snapshotTree !== undefined
      ? await restoreGitTree(cwd, checkpoint.tree, {
          currentTree: snapshotTree,
          ...(checkpoint.repoRoot === undefined ? {} : { expectedRepoRoot: checkpoint.repoRoot }),
          // The patterns `.git/info/exclude` held at the target turn: that file is in no
          // tree, so what the turn ignored has to travel with the checkpoint (audit S10).
          ...(checkpoint.infoExclude === undefined ? {} : { targetInfoExclude: checkpoint.infoExclude }),
        })
      : undefined
    // The live attempt has settled, so the marker must not outlive it: a restore that
    // succeeded is done, and one that failed or was refused has already been reported
    // (the error notice below) and answered the question the marker exists to ask. A
    // marker still on disk means the process died between the fork and this checkout —
    // nothing else — so a later resume never re-runs a restore the user already watched
    // fail, and never reverts edits made after it.
    if (restored !== undefined && pendingStaged) {
      const cleared = clearPendingRewind(childId)
      if (!cleared.ok) {
        this.addNotice(
          `rewind: the restore outcome was not recorded (${cleared.error ?? 'unknown error'}) — a later resume may restore again`,
          'warn',
        )
      }
    }
    // As with `/fork`, the child is entered through the resume path, which clears the
    // profile's per-session state and replays the restored log into it. The pending
    // rewind is skipped: this rewind owns the marker and has just run the restore (and
    // reported its own failure), so a second attempt here would only duplicate it.
    const info = await this.enterSession(childId, { skipPendingRewind: true })
    // Turns at or before the restored boundary carry into the fork, so the child can
    // rewind again; the checkpoint the child starts from is the one just restored.
    for (const entry of checkpoints) {
      if (entry.turn <= target) saveCheckpoint({ ...entry, sessionId: childId })
    }
    // The child continues from the restored tree, so `/rewind 0` there undoes this
    // very rewind and brings the pre-rewind working tree back. The fork already
    // happened, so a failure here is reported rather than thrown. A conversation-only
    // rewind leaves the tree alone, so it records nothing there either.
    if (snapshotTree !== undefined) {
      const childRecorded = saveRewindState(childId, target, snapshotTree, undefined, undefined, snapshotRepoRoot, snapshotInfoExclude)
      if (!childRecorded.ok) {
        this.addNotice(
          `rewind: the pre-rewind state was not recorded in ${shortSessionId(childId)} (${childRecorded.error ?? 'unknown error'}) — /rewind 0 there cannot undo this`,
          'warn',
        )
      }
    }
    // The child only has `target` turns: drop anything the parent held beyond that
    // (including a baseline `resumeSession` recorded from the child's replayed log).
    pruneCheckpoints(childId, target)
    this.turnCount = Math.min(this.turnCount, target)
    // Same reason `/fork` gets one: the child's replayed log looks exactly like the one
    // that was there, so the notice naming both ids is the only lasting sign of the move.
    const turns = n === 1 ? '1 turn' : `${n} turns`
    this.addNotice(
      `Rewound ${turns} to ${shortSessionId(childId)} from ${shortSessionId(from)} · turn ${target}${restoreTree ? '' : ' (conversation only)'}`,
      'dim',
    )
    if (restored !== undefined && !restored.ok) {
      this.addNotice(`rewind: the working tree was not restored (${restored.error ?? 'unknown error'})`, 'err')
    }
    const treeRestored = restored !== undefined && restored.ok
    return {
      sessionId: childId,
      title: info.title,
      from,
      turn: target,
      turnsBack: n,
      at,
      treeRestored,
      ...(restoreTree ? {} : { conversationOnly: true }),
      ...(restored !== undefined && restored.ok ? { restoredFiles: restored.restored, removedFiles: restored.removed } : {}),
    }
  }

  /**
   * The completed turns that can be rewound past, newest first — what the double-Esc
   * picker lists. `turnsBack` is what `rewindSession` takes (retracting `turn` and
   * landing at `turn - 1`), `hasCheckpoint` says whether the working tree can be restored
   * to that landing boundary (`turn - 1`) — which a checkpoint needs a recorded
   * `repoRoot` for, since a legacy entry without one can never have its files restored —
   * and `text` is the prompt that started `turn` (so the picker can refill the input with
   * it). Turn 1 is omitted because `rewindSession` requires a completed turn
   * (`target >= 1`) to fork at.
   */
  rewindTargets(): RewindTarget[] {
    const targets: RewindTarget[] = []
    if (this.turnCount < 2) return targets
    // A root-less legacy entry is offered as conversation-only: `rewindSession` refuses to
    // restore files without a worktree root, so promising "checkpoint ready" would lead
    // straight to a refusal.
    const withCheckpoint = new Set(
      loadCheckpoints(this.state.sessionId)
        .filter(entry => entry.repoRoot !== undefined)
        .map(entry => entry.turn),
    )
    for (let turn = this.turnCount; turn >= 2; turn -= 1) {
      targets.push({
        turnsBack: this.turnCount - turn + 1,
        turn,
        // The prompt recorded for this turn's boundary, not the Nth user item: a steered
        // follow-up inside an earlier turn must not shift every later turn's label (review
        // B05), and a turn with no user message (a native command's) reads as empty.
        text: this.turnPrompts[turn - 1] ?? '',
        hasCheckpoint: withCheckpoint.has(turn - 1),
      })
    }
    return targets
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
   *
   * "Latest" is the newest entry at or below the session's turn count while that count is
   * authoritative, and the newest restorable stored entry when it is a guess (an incomplete
   * replay, re-audit H02); a store that names none is refused.
   */
  /**
   * Whether a checkpoint's tree is still in the repository's object store (review B11).
   *
   * A checkpoint names a git tree by id. Only a pin ref keeps that tree's objects alive, so
   * an aggressive `git gc --prune=now` (or any maintenance after the pins were lost) drops
   * them while the store still names the tree. Asked before the recovery point is recorded
   * and before `session/fork` is called, so a pruned checkpoint refuses the rewind while the
   * conversation and the working tree are both exactly as they were.
   */
  private async requireCheckpointTree(cwd: string, tree: string, label: string): Promise<void> {
    const availability = await ensureCheckpointTreeAvailable(cwd, tree)
    if (availability.ok && availability.available) return
    throw new Error(
      `refusing to rewind: the checkpoint ${label} cannot be restored — ${availability.error ?? 'its tree is not in this repository any more'}`,
    )
  }

  private async restoreLatestCheckpoint(from: string, cwd: string, checkpoints: readonly TurnCheckpoint[]): Promise<RewindInfo> {
    // The tree restored is the newest checkpoint the store holds. The turn-count filter is
    // what "newest" means while the count is the session's real one: the entry the session
    // actually reached. When the absolute count is unknown (an incomplete replay) it is a
    // guess and may sit below a real checkpoint's turn — filtering by it would hide the
    // newest entry and restore an older tree (re-audit H02) — so the newest restorable
    // stored checkpoint is used instead, and no checkpoint at all is a refusal, not a guess.
    const latest = this.turnCountAuthoritative
      ? [...checkpoints].reverse().find(entry => entry.turn <= this.turnCount) ?? latestStoredCheckpoint(checkpoints)
      : latestStoredCheckpoint(checkpoints)
    if (latest === undefined) {
      if (!(await isGitWorkTree(cwd))) {
        throw new Error(`rewind needs the working directory to be a git work tree: ${cwd} is not one`)
      }
      if (!this.turnCountAuthoritative) {
        // No turn number to search by and no restorable entry in the store: the refusal
        // names the unknown count, which is why no stored checkpoint could be selected
        // (re-audit H02), rather than blaming a capture for a guessed turn.
        throw new Error(
          `nothing to restore: this session has no checkpoint (${this.turnCountUnknownReason ?? 'the session history was not completely replayed'} — no stored checkpoint could be selected)`,
        )
      }
      const failure = captureFailureFor(from, this.turnCount)
      throw new Error(failure === undefined
        ? 'nothing to restore: this session has no checkpoint'
        : `nothing to restore: this session has no checkpoint (the capture for turn ${this.turnCount} failed: ${failure.error})`)
    }
    const tree = latest.rewind?.tree ?? latest.tree
    // The exclude patterns that belong to the tree being restored: a pre-rewind state's
    // own, when that is the tree, otherwise the checkpoint's (audit S10).
    const targetInfoExclude = latest.rewind === undefined ? latest.infoExclude : latest.rewind.infoExclude
    const snapshot = await snapshotWorkingTree(cwd)
    if (!snapshot.ok || snapshot.tree === undefined) {
      throw new Error(`could not snapshot the working tree: ${snapshot.error ?? 'unknown error'}`)
    }
    // The tree being put back belongs to the work tree it was captured in: `/rewind 0`
    // inside a different worktree of the same repository refuses rather than overwriting
    // this one's files with another worktree's state, and a legacy entry with no
    // `repoRoot` cannot be placed in any work tree at all. Validated before the pre-restore
    // state is recorded (and before anything is written), so a refused restore changes
    // nothing.
    const expectedRepoRoot = latest.rewind?.repoRoot ?? latest.repoRoot
    const verdict = await verifyCheckpointRepoRoot(cwd, expectedRepoRoot)
    if (!verdict.ok) {
      throw new Error(verdict.reason === 'missing'
        ? `checkpoint for turn ${latest.turn} has no worktree root (older store format) — use conversation-only rewind (double-Esc picker)`
        : `refusing to rewind: ${verdict.error}`)
    }
    // `/rewind 0` restores a tree from the same object store; one that maintenance pruned
    // refuses here — before the pre-restore state is recorded and before a single file is
    // written — so the saved undo swap destination stays intact (review B11).
    await this.requireCheckpointTree(
      cwd,
      tree,
      latest.rewind === undefined ? `for turn ${latest.turn}` : `for the state before the rewind at turn ${latest.turn}`,
    )
    // `/rewind 0` deletes files and reverts edits just like `/rewind n`, so its own
    // snapshot has to be *recorded* before the restore, not merely used to decide
    // which files to remove: it becomes the `rewind` state of the entry the tree came
    // from, which is what makes a second `/rewind 0` swap back to the state this one
    // displaced (audit B18). A failed save refuses the restore — nothing is
    // overwritten with no way back (audit S9).
    const previousRewind = latest.rewind
    // Both swap trees stay reachable through the restore (re-audit H01). Recording the
    // snapshot moves the entry's undo pin (`turn-<n>-rewind`) onto the snapshot, so the tree
    // being restored — the entry's `rewind` tree, or its own tree when there is no undo
    // state — is pinned under the temporary `restore-target` key, and the snapshot under a
    // temporary key of its own until the entry's own undo pin really names it. Both pins are
    // written and verified BEFORE the swap record moves: a pin that silently failed to
    // write would otherwise leave the state this attempt displaces reachable by nothing
    // (Round-3 R05).
    const pinRoot = verdict.repoRoot
    const pinTemporary = (key: string, value: string): void => {
      if (pinRoot !== undefined) pinCheckpointTree(pinRoot, from, key, value)
    }
    const unpinTemporary = (key: string): void => {
      if (pinRoot !== undefined) unpinCheckpointTree(pinRoot, from, key)
    }
    const pinHolds = (key: string, value: string): boolean =>
      pinRoot === undefined || readCheckpointPinTree(pinRoot, from, key) === value
    /** Whether the entry's own undo pin already names the snapshot this attempt saved. */
    const entryUndoPinHoldsSnapshot = (): boolean =>
      pinRoot !== undefined && readCheckpointPinTree(pinRoot, from, checkpointRewindPinKey(latest.turn)) === snapshot.tree
    pinTemporary(RESTORE_TARGET_PIN_KEY, tree)
    pinTemporary(RESTORE_SNAPSHOT_PIN_KEY, snapshot.tree)
    if (!pinHolds(RESTORE_TARGET_PIN_KEY, tree) || !pinHolds(RESTORE_SNAPSHOT_PIN_KEY, snapshot.tree)) {
      unpinTemporary(RESTORE_TARGET_PIN_KEY)
      unpinTemporary(RESTORE_SNAPSHOT_PIN_KEY)
      throw new Error('could not pin both trees this rewind swaps — refusing to restore with no way back')
    }
    // The durable recovery reference for the tree being restored is created and verified
    // BEFORE the swap record moves and before a single file is written (Round-4 T06).
    //
    // A partial restore advertises this unique `recovery-<unique>` ref as the way back to the
    // target tree, so the ref has to exist already: creating it only after the failure — and
    // falling back to the temporary `restore-target` key when creation failed, which the same
    // branch then unpinned at once — advertised a ref that did not exist while `git gc`
    // pruned the tree it claimed to keep. `pinRecoveryTree` verifies its own write and the
    // re-read below repeats it; a failure refuses the swap with nothing moved and no ref left.
    const recovery: { ok: boolean; key?: string; ref?: string; error?: string } = pinRoot === undefined
      ? { ok: true }
      : pinRecoveryTree(pinRoot, from, tree)
    const recoveryKey = recovery.ok ? recovery.key : undefined
    const recoveryHolds = recovery.ok
      && (pinRoot === undefined || (recoveryKey !== undefined && pinHolds(recoveryKey, tree)))
    if (!recoveryHolds) {
      if (recoveryKey !== undefined) unpinTemporary(recoveryKey)
      unpinTemporary(RESTORE_TARGET_PIN_KEY)
      unpinTemporary(RESTORE_SNAPSHOT_PIN_KEY)
      throw new Error(`could not pin the tree this rewind restores for recovery — refusing to restore with no way back${recovery.error === undefined ? '' : ` (${recovery.error})`}`)
    }
    const recorded = saveRewindState(from, latest.turn, snapshot.tree, undefined, undefined, snapshot.repoRoot, snapshot.infoExclude)
    if (!recorded.ok) {
      unpinTemporary(RESTORE_TARGET_PIN_KEY)
      unpinTemporary(RESTORE_SNAPSHOT_PIN_KEY)
      if (recoveryKey !== undefined) unpinTemporary(recoveryKey)
      throw new Error(`could not record the pre-restore state: ${recorded.error ?? 'unknown error'}`)
    }
    // The entry's undo pin now keeps the snapshot reachable; the temporary pin is only kept
    // when the store's own pin could not be written.
    if (entryUndoPinHoldsSnapshot()) unpinTemporary(RESTORE_SNAPSHOT_PIN_KEY)
    const restored = await restoreGitTree(cwd, tree, {
      currentTree: snapshot.tree,
      expectedRepoRoot: verdict.repoRoot,
      ...(targetInfoExclude === undefined ? {} : { targetInfoExclude }),
    })
    const label = latest.rewind === undefined
      ? `turn ${latest.turn}`
      : `the state before the rewind at turn ${latest.turn}`
    if (restored.ok) {
      unpinTemporary(RESTORE_TARGET_PIN_KEY)
      if (entryUndoPinHoldsSnapshot()) unpinTemporary(RESTORE_SNAPSHOT_PIN_KEY)
      // The tree was restored: a partial-restore recovery reference that was only waiting
      // for this restore is owed to nothing any more (Round-3 R05).
      if (pinRoot !== undefined) releaseRecoveryPinsForTree(pinRoot, from, tree)
      this.addNotice(`Restored ${label} in ${shortSessionId(from)}`, 'dim')
    } else if (restored.wroteFiles === true) {
      // The restore wrote some paths before it failed (`checkout-index` runs path by path,
      // and a failure after it has already changed the working tree): the tree it displaced
      // is only reachable through the undo record, so that record is kept and both trees
      // stay pinned — the snapshot as the entry's undo state, the restore target under a
      // durable recovery ref of its own. Rolling the record back here would drop the only
      // reference to the state this attempt displaced (re-audit H01).
      //
      // The target tree cannot keep the temporary `restore-target` pin: that name belongs
      // to the next `/rewind 0`, which would overwrite this reference and then delete it on
      // its own success — dropping the tree this attempt had only partly written. The unique
      // `recovery-<unique>` ref created and verified before the swap keeps it reachable until
      // a restore of that very tree finishes (Round-3 R05); it is kept exactly as it was
      // pruned-free, never replaced by a temporary key that is about to be unpinned
      // (Round-4 T06).
      unpinTemporary(RESTORE_TARGET_PIN_KEY)
      if (entryUndoPinHoldsSnapshot()) unpinTemporary(RESTORE_SNAPSHOT_PIN_KEY)
      // Only a verified recovery ref is advertised as the way back: a pin that could not be
      // written refused this swap long before the checkout ran.
      const recoveryRef = recoveryKey !== undefined
        ? checkpointPinRef(from, recoveryKey)
        : checkpointPinRef(from, RESTORE_TARGET_PIN_KEY)
      this.addNotice(
        `rewind: the working tree was only partly restored (${restored.error ?? 'unknown error'}) — the state before this attempt is saved as the undo state for turn ${latest.turn}, so /rewind 0 restores it; the tree this attempt restored stays pinned at ${recoveryRef}`,
        'err',
      )
    } else {
      // The restore refused before touching the working tree (a preflight refusal, a
      // worktree mismatch, a tree the repository does not hold): the swap record the entry
      // held before this attempt is put back — including clearing the field entirely when
      // there was none — so a refused `/rewind 0` leaves nothing behind, a retry restores
      // what it should, and the transcript never claims a restore that did not happen
      // (review S05, re-audit M02).
      this.restoreUndoDestination(from, latest.turn, previousRewind)
      unpinTemporary(RESTORE_TARGET_PIN_KEY)
      unpinTemporary(RESTORE_SNAPSHOT_PIN_KEY)
      // Nothing was restored, so the recovery reference this attempt created is owed to
      // nothing: exactly that one ref is dropped again. An older recovery ref naming the
      // same tree belongs to an earlier partial restore and stays (Round-4 T06).
      if (recoveryKey !== undefined) unpinTemporary(recoveryKey)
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
   * Put back the undo destination a refused `/rewind 0` displaced (review S05).
   *
   * `saveRewindState` has to run before the restore so a snapshot that cannot be recorded
   * refuses the restore (audit S9). When the restore is then refused, the new snapshot has
   * already replaced the entry's `rewind` tree — the only place the previous swap
   * destination lived — so the displaced tree, its capture time and its worktree/exclude
   * metadata are written back here. With no previous rewind the record the save created is
   * cleared instead (re-audit M02): left in place, the snapshot — which a capture of a tree
   * holding an ignored file does not even include — would become what the retry restores,
   * and a retry after the obstruction is moved aside would report success while restoring
   * the wrong state.
   */
  private restoreUndoDestination(sessionId: string, turn: number, previous: RewindState | undefined): void {
    if (previous === undefined) {
      const cleared = clearRewindState(sessionId, turn)
      if (!cleared.ok) {
        this.addNotice(
          `rewind: the undo state recorded for turn ${turn} was not cleared (${cleared.error ?? 'unknown error'})`,
          'warn',
        )
      }
      return
    }
    const put = saveRewindState(
      sessionId, turn, previous.tree, undefined, () => previous.createdAt, previous.repoRoot, previous.infoExclude,
    )
    if (!put.ok) {
      this.addNotice(
        `rewind: the undo state for turn ${turn} was not restored (${put.error ?? 'unknown error'})`,
        'warn',
      )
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
    return turnBoundaryIn(await this.readSessionLog(), turn)
  }

  /**
   * The session's log, walked back page by page the way `turnEndLogIndex` does, with
   * every event carrying the absolute index it occupies so a boundary can be answered
   * as its `seq` or as that index.
   *
   * `undefined` when the bridge cannot page history, or a page failed to load: a partial
   * log would make a boundary look missing, and a `seq` look out of bounds, which is
   * exactly the wrong reason to refuse a rewind.
   */
  private async readSessionLog(): Promise<SessionLogView | undefined> {
    if (!this.state.bridgeMethods.includes(BRIDGE_METHODS.sessionHistory)) return undefined
    const sessionId = this.state.sessionId
    let before: number | undefined
    // Pages newest-first: each entry is `[absoluteStartIndex, events]`.
    const pages: Array<{ start: number; events: unknown[] }> = []
    let total: number | undefined
    for (let page = 0; page < REPLAY_MAX_PAGES; page += 1) {
      let history: { events?: unknown[]; total?: number; nextCursor?: number | null }
      try {
        history = await this.connection.client.request(BRIDGE_METHODS.sessionHistory, {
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
    const entries: SessionLogEntry[] = []
    for (const page of pages) {
      for (let offset = 0; offset < page.events.length; offset += 1) {
        const event = page.events[offset] as { type?: unknown; seq?: unknown } | undefined
        entries.push({ event, index: page.start + offset })
      }
    }
    return { entries, ...(total === undefined ? {} : { total }) }
  }

  /**
   * Where a rewind's `session/fork` must cut the log — the checkpoint's own `seq`, or the
   * target turn's `turn/end` boundary — or a `CHECKPOINT_UNREPLAYABLE` refusal.
   *
   * A checkpoint is unreplayable in three cases: its `seq` is not a valid event position
   * (negative, fractional, or outside the safe-integer range), its `seq` names a position
   * past the end of the session log (the log was truncated or rewritten, so the recorded
   * boundary names nothing), or a compaction boundary sits after the target (the model's
   * history was summarized there, so the turns before it are no longer the surface a fork
   * would replay). All three refuse before the tree is snapshotted or `session/fork` is
   * called.
   */
  private async resolveRewindBoundary(target: number, checkpoint: TurnCheckpoint | undefined): Promise<number> {
    const log = await this.readSessionLog()
    let at: number | undefined
    if (checkpoint !== undefined && typeof checkpoint.seq === 'number') {
      const seq = checkpoint.seq
      // A recorded `seq` is an event position in the session log: a negative, fractional,
      // NaN or out-of-safe-range value names no event a fork can cut at, so it is refused
      // here — before the tree is snapshotted or `session/fork` is called — rather than
      // rejected (or truncated) by the bridge.
      if (!Number.isSafeInteger(seq) || seq < 0) {
        throw new Error(
          `CHECKPOINT_UNREPLAYABLE: the checkpoint for turn ${target} records session seq ${String(seq)}, which is not a valid event position — the checkpoint cannot be replayed`,
        )
      }
      at = seq
      // An empty log contradicts nothing: a bridge that answers with no events at all
      // leaves the recorded boundary as the only evidence of where the turn ended, and
      // the fork itself reports a boundary the log no longer has. The bounds check is
      // for a log that exists and is shorter than the `seq` it is being asked to cut.
      if (log !== undefined && log.entries.length > 0) {
        const bounds = sessionLogBounds(log)
        if (at >= bounds.length && at > bounds.maxPosition) {
          throw new Error(
            `CHECKPOINT_UNREPLAYABLE: the checkpoint for turn ${target} records session seq ${at}, past the end of the ${bounds.length}-event session log — the checkpoint cannot be replayed`,
          )
        }
      }
    } else {
      at = turnBoundaryIn(log, target)
    }
    if (at === undefined) {
      throw new Error(
        `CHECKPOINT_UNREPLAYABLE: rewind could not find the end of turn ${target} in the session log — the checkpoint cannot be replayed`,
      )
    }
    if (log !== undefined && compactionBoundaryAfter(log, at) !== undefined) {
      throw new Error(
        `CHECKPOINT_UNREPLAYABLE: the checkpoint for turn ${target} predates a compaction boundary in the session log, so it cannot be replayed`,
      )
    }
    return at
  }

  /**
   * Finish — or refuse to finish — a `/rewind` that was staged on `sessionId`'s store but
   * never completed: the process died between `session/fork` and the working-tree checkout.
   *
   * The marker names both trees, so recovery first snapshots the live working tree and
   * then decides, without guessing:
   * - the live tree already equals the marker's `tree`: the rewind finished before the
   *   crash, so the marker is cleared quietly and nothing is checked out;
   * - the live tree equals the marker's `currentTree`: nothing moved since staging, so the
   *   restore the rewind owed is completed and the marker cleared;
   * - the live tree matches neither: files changed after the crash, so the working tree is
   *   left exactly as it is and the marker kept, with a warning naming the skipped rewind.
   *
   * A marker older than {@link PENDING_REWIND_MAX_AGE_MS} is stale evidence rather than a
   * pending crash — the state directory may have been copied or left alone for days — so
   * it is cleared with a warning instead of reverting a repository nobody asked to move.
   * A failed snapshot or restore keeps the marker so a later resume can try again.
   */
  private async recoverPendingRewind(sessionId: string, cwd: string): Promise<void> {
    const pending = loadPendingRewind(sessionId)
    if (pending === undefined) return
    const turn = pending.targetTurn
    const maxAgeMs = this.pendingRewindMaxAgeMs
    const ageMs = Date.now() - pending.createdAt
    if (!Number.isFinite(ageMs) || Math.abs(ageMs) > maxAgeMs) {
      const hours = Math.max(1, Math.round(maxAgeMs / 3_600_000))
      this.addNotice(
        `rewind recovery skipped: the staged rewind to turn ${turn} is older than the ${hours}h recovery window — the working tree was not restored; run /rewind explicitly if you still want turn ${turn}`,
        'warn',
      )
      this.clearRecoveredPendingRewind(sessionId)
      return
    }
    const verdict = await verifyCheckpointRepoRoot(cwd, pending.repoRoot)
    if (!verdict.ok) {
      this.addNotice(
        `rewind recovery failed: ${verdict.error ?? 'the staged rewind names no work tree'} — turn ${turn} was not restored`,
        'err',
      )
      return
    }
    // The live tree is the evidence: the marker records what the working tree held when
    // the rewind was staged (`currentTree`) and where it was going (`tree`), so only a tree
    // still matching one of those two is safe to move. The snapshot runs neutralised like
    // every other checkpoint read, so a repository config cannot run code here either.
    const live = await snapshotWorkingTree(cwd)
    if (!live.ok || live.tree === undefined) {
      this.addNotice(
        `rewind recovery failed: could not snapshot the working tree (${live.error ?? 'unknown error'}) — turn ${turn} was not restored`,
        'err',
      )
      return
    }
    const liveTree = live.tree.toLowerCase()
    if (liveTree === pending.tree.toLowerCase()) {
      // The restore the crash interrupted had already finished: nothing is checked out and
      // nothing is overwritten. Only the bookkeeping the crash can also have skipped is
      // filled in (the carried-over checkpoints and the undo point), then the marker goes.
      this.recordRecoveredRewind(sessionId, pending)
      this.clearRecoveredPendingRewind(sessionId)
      return
    }
    if (liveTree !== pending.currentTree.toLowerCase()) {
      // Files changed after the crash: a restore from `currentTree` would overwrite them,
      // so the working tree is left exactly as it is. The marker stays — the rewind never
      // ran — and the warning names the explicit `/rewind` that still can.
      this.addNotice(
        `rewind recovery skipped: the working tree changed since the interrupted rewind to turn ${turn} was staged — the working tree was not restored; run /rewind explicitly if you still want turn ${turn}`,
        'warn',
      )
      return
    }
    // The staged tree has to still be in the object store: maintenance may have pruned it
    // since the crash, and a restore that cannot find its tree must not report a recovery
    // (review B11). The marker stays so a later resume can report it again.
    const availability = await ensureCheckpointTreeAvailable(cwd, pending.tree)
    if (!availability.ok || !availability.available) {
      this.addNotice(
        `rewind recovery failed: ${availability.error ?? 'the staged rewind tree is not in this repository any more'} — turn ${turn} was not restored`,
        'err',
      )
      return
    }
    const restored = await restoreGitTree(cwd, pending.tree, {
      currentTree: pending.currentTree,
      expectedRepoRoot: pending.repoRoot,
      ...(pending.infoExclude === undefined ? {} : { targetInfoExclude: pending.infoExclude }),
    })
    if (!restored.ok) {
      this.addNotice(
        `rewind recovery failed: ${restored.error ?? 'the working tree was not restored'} — turn ${turn} was not restored`,
        'err',
      )
      return
    }
    this.recordRecoveredRewind(sessionId, pending)
    this.clearRecoveredPendingRewind(sessionId)
    this.addNotice(`Completed interrupted rewind to turn ${turn}`, 'dim')
  }

  /**
   * The checkpoints a crashed rewind still owed: the parent's entries at or before the
   * target turn, and the pre-rewind tree as this session's undo point. Each is written only
   * when missing, so a recovery that runs after the rewind got further never overwrites
   * newer state.
   */
  private recordRecoveredRewind(sessionId: string, pending: PendingRewindRecord): void {
    const have = new Set(loadCheckpoints(sessionId).map(entry => entry.turn))
    if (!have.has(pending.targetTurn)) {
      for (const entry of loadCheckpoints(pending.fromSessionId)) {
        if (entry.turn > pending.targetTurn || have.has(entry.turn)) continue
        saveCheckpoint({ ...entry, sessionId })
        have.add(entry.turn)
      }
    }
    const target = loadCheckpoints(sessionId).find(entry => entry.turn === pending.targetTurn)
    if (target?.rewind === undefined) {
      saveRewindState(sessionId, pending.targetTurn, pending.currentTree, undefined, undefined, pending.repoRoot, pending.infoExclude)
    }
  }

  /** Clear a recovery marker whose outcome is known, warning when the clear itself fails. */
  private clearRecoveredPendingRewind(sessionId: string): void {
    const cleared = clearPendingRewind(sessionId)
    if (!cleared.ok) {
      this.addNotice(
        `rewind: the recovery outcome was not recorded (${cleared.error ?? 'unknown error'}) — a later resume may act on the marker again`,
        'warn',
      )
    }
  }

  async listPresets(): Promise<PresetList> {
    const raw = await this.connection.client.request(BRIDGE_METHODS.presetList, { sessionId: this.state.sessionId }) as {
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
    this.refuseWhileSwitching()
    const result = await this.connection.client.request(BRIDGE_METHODS.presetSelect, {
      sessionId: this.state.sessionId, preset: id,
    }) as { preset?: unknown }
    const preset = typeof result?.preset === 'string' && result.preset.length > 0 ? result.preset : id
    this.set({ preset })
    return preset
  }

  async permissionCatalog(): Promise<{ options: Array<{ value: string; name: string; description?: string }>; defaultPreset?: string }> {
    const result = await this.connection.client.request(BRIDGE_METHODS.permissionCatalog, {}) as {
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
    this.refuseWhileSwitching()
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
        // The session on screen is going away (a switch has begun and the new session is
        // not committed yet): a prompt raised now would be queued under the old session and
        // leak across the boundary, so settle it cancelled at once. Once the new session is
        // committed `switchingAway` is false and its own prompts are shown — only a request
        // naming another session is cancelled then (checked next).
        if (this.switchingAway) {
          resolve({ outcome: 'cancelled' })
          return
        }
        // A request for another session has no modal this screen could show: settle it
        // at once so that worker fails closed instead of parking behind an unseen prompt.
        if (sessionId !== undefined && sessionId !== this.state.sessionId) {
          resolve({ outcome: 'cancelled' })
          return
        }
        const id = this.nextApprovalId()
        let settled = false
        // Structured action metadata (a profile-defined object the producer attached to the
        // request) rides through verbatim when the host forwards it; a request without one
        // leaves the field absent.
        const action = p.action !== null && typeof p.action === 'object' && !Array.isArray(p.action)
          ? p.action as Record<string, unknown>
          : undefined
        const pending: PendingApproval = {
          id,
          ...(sessionId === undefined ? {} : { sessionId }),
          ...(callId === undefined ? {} : { callId }),
          toolName: String(p.toolName ?? 'tool'),
          ...(p.reason === undefined ? {} : { reason: String(p.reason) }),
          ...(action === undefined ? {} : { action }),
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
      // Same rule as an approval: nothing raised while the old session is being left can be
      // shown on a screen that is being replaced, so it is cancelled instead of queued —
      // while a question the freshly committed session asks (during its baseline capture,
      // say) is genuine and shown.
      if (this.switchingAway) return Promise.resolve({ cancelled: true })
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
        let settled = false
        const pending: PendingQuestion = {
          ...(typeof p.requestId === 'string' ? { requestId: p.requestId } : {}),
          questions,
          resolve: (result) => {
            if (settled) return
            settled = true
            this.questionQueue = this.questionQueue.filter(entry => entry !== pending)
            resolve(result)
            // Only advance the modal when the question it was showing is the one that
            // just settled; a stale resolve must not replace whatever is on screen now.
            if (this.state.pendingQuestion === pending) this.set({ pendingQuestion: this.questionQueue[0] })
          },
        }
        // A parallel tool call may already have asked: queue behind it rather than
        // replacing it, so the question the user is reading keeps its identity and the
        // earlier request's promise is still answered.
        this.questionQueue = [...this.questionQueue, pending]
        if (this.state.pendingQuestion === undefined) this.set({ pendingQuestion: pending })
      })
    }
    throw new Error(`unhandled server request ${method}`)
  }

  private onNotification(method: string, params: unknown): void {
    const p = (params ?? {}) as Record<string, any>
    if (method === BRIDGE_STREAM_NOTIFICATION) {
      if (p.sessionId === this.state.sessionId) this.onStream((p.chunk ?? {}) as Record<string, any>)
      return
    }
    if (method.startsWith('dsh-tui/') && method !== BRIDGE_STREAM_NOTIFICATION) {
      // Every other `dsh-tui/*` channel is a profile's own progress stream (a provider's
      // worker rolls, a subagent runner's child activity): the bridge advertises one
      // only when the service that emits it is mounted, and the active profile decides
      // what to do with it. The trace records the raw event before the session filter.
      if (method === 'dsh-tui/worker-progress') traceWorkerProgress(p)
      if (p.sessionId === this.state.sessionId) this.profile.onNotification?.(method, p, this.profileHost)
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
        // A completed turn releases the queued follow-ups; anything else leaves them parked.
        this.maybeDrainQueue()
      }
      return
    }
    if (method === 'user-question.cancelled') {
      // The host names the request it gave up on: settle that queued question (not only
      // the one on screen) so a parallel caller waiting behind the modal is released too.
      const requestId = typeof p.requestId === 'string' ? p.requestId : undefined
      const pending = requestId === undefined
        ? this.state.pendingQuestion
        : this.questionQueue.find(entry => entry.requestId === requestId)
      if (pending !== undefined) pending.resolve({ cancelled: true })
      return
    }
    if (method === 'session.query.completed') {
      if (p.sessionId === this.state.sessionId) {
        // Only a completion this controller is actually waiting for settles the turn: a
        // native command's correlated `commandId`, an anonymous completion for an older
        // server, or one that arrived before its receipt (review B01). A late completion
        // for an earlier turn must not clear `inFlight` on the turn the queue submitted.
        const commandId = typeof p.commandId === 'string' && p.commandId.length > 0 ? p.commandId : undefined
        // A failed native command must park the queued follow-ups behind it (v0.6.5 N03):
        // the completion payload may name the failure directly instead of the query
        // rejecting. Its `commandId` is correlated through the shared failure rule BEFORE
        // the completion is noted, so a failure reported for some other command never marks
        // ours failed or parks the queue (v0.6.6 A01).
        if (this.completionReportsFailure(p)) this.recordCommandFailure(commandId)
        this.noteQueryCompletion(commandId)
      }
    }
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
    // The active profile folds every raw session event into its own state first (DST's
    // plan mode, goal, todo list and live subagent lanes); nothing below knows about
    // those projections.
    this.profile.onSessionEvent?.(event, this.profileHost, { replaying: false })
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
        const doneCommandId = typeof data.commandId === 'string' && data.commandId.length > 0 ? data.commandId : undefined
        // A command-reported failure marks the in-flight native command failed through the
        // shared correlation rule (v0.6.6 A01): a foreign or stale command's failure never
        // parks this controller's queue.
        if (kind !== 'success' && kind !== 'ok') this.recordCommandFailure(doneCommandId)
        if (text.length > 0) {
          if (kind === 'success' || kind === 'ok') this.addInfo(text.split('\n').map(line => [{ text: line }]))
          else this.addNotice(text, kind === 'error' || kind === 'failure' ? 'err' : 'dim')
        } else if (kind !== 'success' && kind !== 'ok') {
          this.addNotice(`command ${kind}`, 'err')
        }
        break
      }
      case 'compaction/start': {
        // A new attempt opens: a summary seen for an earlier one says nothing about this one.
        this.liveCompaction.observe(event)
        break
      }
      case 'compaction/summary': {
        // The completed summary itself: it belongs to the attempt that wrote it.
        this.liveCompaction.observe(event)
        break
      }
      case 'compaction/end': {
        // Only an attempt that actually replaced history is announced: a failed
        // compaction (`data.error`) or a prune-only standalone transaction between turns
        // left the model's history as it was, so the session must not claim a compaction
        // that never happened (review L01). Same rule as the fork/replay guard, decided
        // per attempt so an earlier summary cannot vouch for a later prune-only one
        // (Round-3 R15).
        const committed = this.liveCompaction.observe(event)
        if (committed) this.addNotice(COMPACTION_NOTICE, 'dim')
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
        // The settled per-step usage: the one authoritative copy of this request's numbers
        // (the stream `usage` chunk repeats them mid-step and is never accumulated here).
        const settledUsage = normalizeUsage(data.usage)
        const usage = settledUsage ?? this.state.usage
        const sessionUsage = settledUsage === undefined
          ? this.state.sessionUsage
          : accumulateSessionUsage(this.state.sessionUsage, settledUsage)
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
          ...(sessionUsage === undefined ? {} : { sessionUsage }),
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
        const failed = data.error !== undefined || message.isError === true
          || this.profile.tools?.isToolResultFailure?.(name, output) === true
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
        // This turn's label — the prompt that started it, empty for a turn that ran a
        // native command with no user message — is fixed at its `turn/end` boundary, so a
        // steer inside the turn never shifts another turn's label (review B05).
        this.turnPrompts[this.turnCount - 1] = this.pendingTurnPrompt ?? ''
        this.pendingTurnPrompt = undefined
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
        // Remembered for the queue: only a completed turn drains the queued follow-ups.
        this.lastTurnOutcome = outcome
        // A `turn/end` closes whatever command query was open (v0.6.5 N03): its outcome
        // already came from the turn itself, not from a `session.query.completed`.
        this.inFlightCommandText = undefined
        this.inFlightCommandId = undefined
        this.inFlightCommandFailed = false
        // A turn that died with prompts queued parks the queue for good: the user has to
        // re-queue, pop or clear it before another completed turn may drain anything.
        if (outcome !== 'completed' && (this.state.queuedPrompts?.length ?? 0) > 0) this.queueParked = true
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
        // An error event during an in-flight native command marks it failed (v0.6.5 N03).
        if (this.inFlightCommandText !== undefined) this.inFlightCommandFailed = true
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
    // A switch still in flight has no session left to finish against: release the lock.
    this.switchDepth = 0
    this.switchingAway = false
    // Pending follow-ups have no turn left to follow: drop them with the session.
    this.lastTurnOutcome = undefined
    this.resetQueryCompletionTracking()
    this.queueParked = false
    this.pendingTurnPrompt = undefined
    // Prompts queued while the shell was still connecting never reached a session: drop
    // them with it (their echoes go with `abandonPendingEchoes` below).
    this.connectingQueue = []
    this.startupTask = undefined
    this.startupParked = false
    this.startupDraftAdopted = false
    this.startupRestoredDraft = undefined
    this.queuedEntries = []
    this.inFlightCommandText = undefined
    this.inFlightCommandId = undefined
    this.inFlightCommandFailed = false
    if (this.state.connecting === true) this.set({ connecting: false, restoredDraft: undefined })
    if ((this.state.queuedPrompts?.length ?? 0) > 0) this.set({ queuedPrompts: [] })
    if (this.state.switching) this.set({ switching: false })
    // A prompt still waiting on a checkpoint capture belongs to a session that is closing:
    // invalidate its admission, remove its unsent echo and roll back any title it assigned
    // before the capture tracking is cleared, so no `session/query` leaves after the pipe
    // closes (Round-5 U18).
    this.abandonPendingEchoes()
    // No modal survives the controller: settle what is queued before the pipe closes.
    this.cancelApprovals()
    this.cancelQuestions()
    // Kill any checkpoint capture still running: its git child has no session left to
    // record a tree for (audit S13).
    this.resetCaptureAbort()
    await this.connection.close()
  }
}
