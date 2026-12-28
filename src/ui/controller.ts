import { randomUUID } from 'node:crypto'
import { appendFileSync } from 'node:fs'
import type { Connection, ConnectionExit } from '../dsh/connection.js'
import { environmentSecretValues, redactSecrets } from '../core/redact.js'
import { dshProcessEnv } from '../dsh/spawn.js'
import { VERSION } from '../version.js'
import {
  BRIDGE_CAPABILITIES_CHANGED_NOTIFICATION,
  BRIDGE_METHODS,
  BRIDGE_PROTOCOL_VERSION,
  BRIDGE_STREAM_NOTIFICATION,
  BRIDGE_UI_CONTROL_REQUEST,
} from '../core/bridge-contract.js'
import type { UiControlRequest, UiControlResponse } from '../core/bridge-contract.js'
import type { PluginsListResult, PluginMutationResult } from '../bridge/plugins.js'
import { buildPromptContentBlocks, formatImageBadge, type PromptImage } from '../core/images.js'
import {
  boundSessionSearchLimit, lookupResumeSessionId, normalizeSessionSearchQuery, normalizeSessionSearchResult,
  RESUME_SCAN_LIMIT, type SessionSearchResult,
} from '../core/sessions.js'
import type {
  ApprovalOutcome, Catalog, CatalogModel, ForkInfo, Item, LiveState, LiveTool, ModelDetails,
  PendingApproval, PendingQuestion, PresetInfo, PresetList, QuestionAnswer, QuestionItem,
  QuestionOption, QuestionResult, ResumeInfo, RewindInfo, RewindTarget, SessionState,
  SessionStatus, SessionUsage, ShellItem, ThinkingMode, TrunkDraft, Usage, UserImageMeta, WorkerActivity,
  WorkerProgress,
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
  clearRewindState,
  ensureCheckpointTreeAvailable,
  isGitWorkTree,
  latestStoredCheckpoint,
  loadCheckpoints,
  pruneCheckpoints,
  removeSessionCheckpoints,
  restoreGitTree,
  saveCheckpoint,
  saveRewindState,
  snapshotWorkingTree,
  verifyCheckpointRepoRoot,
  type CheckpointResult,
  type RewindState,
  type TurnCheckpoint,
} from '../state/checkpoints.js'
import { reasoningTitle, type Span } from './lines.js'
import type { ModelRoute, ResolvedProfile, SessionSummary } from '../types.js'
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

/** Image attachment metadata retained by a queued follow-up until it is submitted. */
export type QueuedPromptImage = PromptImage

/** One poppable queued follow-up: its text and any images it carries. */
export interface PoppedQueuedPrompt {
  text: string
  images?: readonly PromptImage[]
}

/** Handler the mounted interactive App registers for `dsh-tui/ui-control` reverse RPC. */
export type UiControlHandler = (request: UiControlRequest) => UiControlResponse | Promise<UiControlResponse>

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
 * One session-log event with the absolute index it occupies in the merged log, so a
 * rewind boundary can be answered as the event's own `seq` when it carries one and as
 * that index otherwise (the two spellings `session/fork`'s `at` accepts).
 */
interface SessionLogEntry {
  event: { type?: unknown; seq?: unknown } | undefined
  index: number
}

/** One page of `session/history` with the absolute index its events start at. */
interface HistoryPage {
  events: unknown[]
  /** Absolute index of the page's first event (0 when the log length is unknown). */
  start: number
}

/** The `session/history` pages walked backwards from the newest page. */
interface HistoryWalk {
  /** Pages oldest-first, so flattening them yields the log in order. */
  pages: HistoryPage[]
  /** The newest page's header, when the bridge sent one. */
  header?: { cwd?: unknown }
  /** The bridge's reported log length, when the newest page sent one. */
  total?: number
  /** Whether the walk reached the start of the log rather than the page cap. */
  pagesComplete: boolean
  /** The first page failure message, when a page could not be fetched. */
  error?: string
}

/**
 * Walk a session's `session/history` backwards from the newest page: the bridge answers
 * with a window of events plus `nextCursor` (the `before` value for the page before it,
 * `null` once the page reaches the start of the log). Older pages are prepended so the
 * result is the log in order; a bridge that does not page omits `nextCursor`, stopping
 * after the newest page. Shared by the resume replay (events/header/completeness/error)
 * and `/rewind`'s log reader (absolute event indices; any page failure is fatal).
 */
async function walkSessionHistory(
  request: (method: string, params: object) => Promise<unknown>,
  sessionId: string,
): Promise<HistoryWalk> {
  let before: number | undefined
  const pages: HistoryPage[] = []
  let header: { cwd?: unknown } | undefined
  let total: number | undefined
  let pagesComplete = false
  let error: string | undefined
  for (let page = 0; page < REPLAY_MAX_PAGES; page += 1) {
    let history: {
      header?: { cwd?: unknown }
      events?: unknown[]
      total?: number
      nextCursor?: number | null
    }
    try {
      history = await request(BRIDGE_METHODS.sessionHistory, {
        sessionId,
        limit: REPLAY_PAGE_SIZE,
        ...(before === undefined ? {} : { before }),
      }) as typeof history
    } catch (failure) {
      error = failure instanceof Error ? failure.message : String(failure)
      break
    }
    if (page === 0) {
      if (history?.header !== undefined) header = history.header
      if (typeof history?.total === 'number') total = history.total
    }
    const events = Array.isArray(history?.events) ? history.events : []
    const end = before ?? total
    const start = end === undefined ? 0 : Math.max(0, end - events.length)
    pages.unshift({ events, start })
    const cursor = history?.nextCursor
    if (typeof cursor !== 'number' || cursor <= 0) {
      pagesComplete = true
      break
    }
    before = cursor
  }
  return {
    pages,
    ...(header === undefined ? {} : { header }),
    ...(total === undefined ? {} : { total }),
    pagesComplete,
    ...(error === undefined ? {} : { error }),
  }
}

/** One option in the bridge's permission catalog, normalized for the picker and cycling. */
interface PermissionCatalogOption {
  value: string
  name: string
  description?: string
}

/** The permission catalog a connection reported; cached per attached connection. */
interface PermissionCatalogData {
  options: PermissionCatalogOption[]
  defaultPreset?: string
}

/**
 * The follow-up queue's parking state (v0.7.0 Pass 5).
 *
 * One discriminated union replaces the four coupled booleans/strings (`queueParked`,
 * `startupParked`, `startupDraftAdopted`, `startupRestoredDraft`), so a transition cannot
 * leave half of them reset.
 */
type QueueParkState =
  | { kind: 'open' }
  | { kind: 'turn-failed' }
  | {
      kind: 'startup-failed'
      /** The exact draft `failStartupSelection` handed back, or `undefined` when none was typed. */
      restoredDraft: string | undefined
      /** Whether the composer has taken that draft (only then may the follow-ups release). */
      adopted: boolean
    }

/**
 * The native slash command whose `session/query` is in flight, if any (v0.7.0 Pass 5).
 *
 * A native command settles through `session.query.completed` — it emits no `turn/end` —
 * so `settleQueryTurn` uses this record to mark the command's outcome and release (or
 * park) the queue behind it. `id` is the `commandId` the `session/query` receipt named
 * once it resolved, so a `command/done` event is correlated against it and a stale or
 * foreign command's failure never parks this controller's queue.
 */
interface InFlightCommand {
  text: string
  id?: string
  failed: boolean
}

/**
 * Outstanding `session/query` receipt and completion accounting (v0.7.0 Pass 5).
 *
 * - `pendingQueryCompletions`: anonymous completions still awaited in this session. A
 *   completion for an earlier turn can arrive AFTER the queue already submitted the next
 *   turn, so only the LAST outstanding query settles the turn.
 * - `pendingQueryReceipts`: `session/query` requests whose receipt has not resolved yet.
 *   The receipt names what was sent (`prompt` has no completion, `command` has one with a
 *   `commandId`, an older server answers anonymously) — counting an ordinary prompt as a
 *   pending completion left the TUI busy forever (review B01).
 * - `pendingCommandCompletions`: command ids sent here whose completion has not arrived.
 * - `earlyCommandCompletions`: completions that arrived before their receipt resolved
 *   (the SDK delivers lifecycle notifications ahead of the response on the same stream).
 * - `earlyQueryCompletions`: anonymous completions that arrived while a receipt was in
 *   flight, taken by that receipt instead of counting a completion that already came.
 */
interface QueryTracker {
  pendingQueryCompletions: number
  pendingQueryReceipts: number
  pendingCommandCompletions: Set<string>
  earlyCommandCompletions: Set<string>
  earlyQueryCompletions: number
}

function createQueryTracker(): QueryTracker {
  return {
    pendingQueryCompletions: 0,
    pendingQueryReceipts: 0,
    pendingCommandCompletions: new Set<string>(),
    earlyCommandCompletions: new Set<string>(),
    earlyQueryCompletions: 0,
  }
}

/** Public image metadata for a rendered user turn, with stable 1-based badge ids. */
function userImageMeta(images: readonly PromptImage[] | undefined): UserImageMeta[] | undefined {
  if (images === undefined || images.length === 0) return undefined
  return images.map((image, index) => ({
    id: image.id !== undefined && Number.isSafeInteger(image.id) && image.id > 0 ? image.id : index + 1,
    mediaType: image.mediaType,
    bytes: image.bytes,
    ...(image.label === undefined ? {} : { label: image.label }),
  }))
}

/** A short turn/title label for an image-only prompt (`[Image #1 · PNG · 42 KB]`). */
function imagePromptLabel(images: readonly PromptImage[] | undefined): string {
  const meta = userImageMeta(images)
  if (meta === undefined) return ''
  return meta.map(image => formatImageBadge(image.id, image)).join(' ')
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

/** Options accepted by `SessionController` beyond its initial connection. */
export interface SessionControllerOptions {
  /**
   * Respawn the underlying `dsh` child and dial a fresh connection (re-running
   * `--dump-config`). Supplied by the interactive TUI; omitted in tests and one-shot
   * callers that never reconnect.
   */
  reconnectFactory?: () => Promise<Connection>
}

/** Outcome of {@link SessionController.reconnect}. */
export interface ReconnectResult {
  ok: boolean
  resumedSessionId?: string
  error?: string
}

/** One session's conversation state, fed by the bridge's notifications and server requests. */
export class SessionController {
  private state: SessionState
  private readonly listeners = new Set<() => void>()
  private nextId = 1
  private closing = false
  private uiControlHandler: UiControlHandler | undefined
  private uiControlHandlerToken = 0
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
   * The outcome of the last `turn/end` in this session (`completed`, `interrupted`, `error`…).
   * Only a completed turn lets the queued follow-up prompts drain automatically; a failed or
   * cancelled turn leaves the queue parked for the user to inspect.
   */
  private lastTurnOutcome: string | undefined
  /**
   * Outstanding `session/query` receipt and completion accounting for this session (one
   * object so a session reset can never forget one of the five coupled fields).
   */
  private queryTracker: QueryTracker = createQueryTracker()
  /**
   * Where the ordered follow-up queue currently stands (v0.7.0 Pass 5).
   *
   * `open`: the queue drains normally when a turn completes. `turn-failed`: the queue was
   * parked by an interrupted or failed turn and only an explicit re-queue, pop or clear
   * releases it — never a later completed turn of some other prompt. `startup-failed`: a
   * failed startup selection parked the follow-ups behind the draft it handed back
   * (v0.6.4 H03); `restoredDraft` is the exact text handed to the composer and `adopted`
   * records whether the composer took it yet, because the follow-ups may only release once
   * that promoted draft has been adopted and submitted (v0.6.5 N11, v0.6.6 Piece 1 review).
   */
  private queuePark: QueueParkState = { kind: 'open' }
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
  /** Monotonic token for a new user-question request (notification dedupe identity). */
  private questionSeq = 0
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
  private connectingQueue: Array<{
    text: string
    echo: boolean
    display?: string
    images?: readonly PromptImage[]
    echoId?: number
    mirrored?: boolean
  }> = []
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
   * The ordered follow-up queue with each entry's echo flag (v0.6.5 N03), mirrored 1:1 onto
   * `state.queuedPrompts`.
   *
   * A queued native slash command (`/permission read-only`, submitted with `echo: false`)
   * drains in order like a prompt, so the plain string list cannot say whether the entry
   * that drains next appends a user row. `state.queuedPrompts` stays the visible projection
   * of this list (queue strip, `↑` pop, `Esc` clear).
   */
  private queuedEntries: Array<{
    text: string
    echo: boolean
    display?: string
    images?: readonly PromptImage[]
  }> = []
  /** The native slash command whose `session/query` is in flight, if any (v0.7.0 Pass 5). */
  private inFlightCommand: InFlightCommand | undefined = undefined
  /**
   * Command ids a `command/done` failure was reported for before the `session/query` receipt
   * named the in-flight command: when the receipt later carries a matching id the failure is
   * attributed to it. Bounded, and cleared with the completion tracking.
   */
  private earlyFailedCommandIds = new Set<string>()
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
   * (a directory that is not a git work tree, or a repo-local git filter guard, fails on
   * every turn) warns once rather than spamming the transcript.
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
  /** Optional respawn seam for {@link reconnect}. */
  private readonly reconnectFactory: (() => Promise<Connection>) | undefined
  /**
   * Monotonic binding generation: every connection-bound handler captures its epoch
   * and ignores calls once the controller has moved on, so a dying connection's late
   * notifications or exit/close cannot race with the replacement.
   */
  private connectionEpoch = 0
  private connectionDisposers: Array<() => void> = []
  /** Connections this controller already closed, so a retry never double-closes one. */
  private readonly closedConnections = new WeakSet<Connection>()
  /**
   * The permission catalog fetched for the attached connection. The bridge's catalog is
   * static for a connection, so `seedDefaultPermission`, `/permission`, and Shift+Tab share
   * one `permission/catalog` round trip; attach/rebind/exit/close clears it.
   */
  private permissionCatalogCache: PermissionCatalogData | undefined
  private permissionCatalogPromise: Promise<PermissionCatalogData> | undefined
  /** Bumped whenever the catalog cache is reset, so an old in-flight answer cannot fill it. */
  private permissionCatalogGen = 0
  /** Bumped per catalog fetch, so only the newest request may fill the cache. */
  private permissionCatalogRequestSeq = 0
  /**
   * Optimistic permission target while one or more Shift+Tab switches are queued, tied to the
   * session it was chosen for. Rapid presses advance from this target in order; the target is
   * cleared on completion, RPC failure, or a session switch.
   */
  private permissionCycleTarget: { sessionId: string; preset: string } | undefined
  /** Tail of the serialized Shift+Tab permission-switch chain. */
  private permissionCycleTail: Promise<void> = Promise.resolve()

  constructor(
    connection: Connection,
    deferredOrOptions: boolean | SessionControllerOptions = false,
    options: SessionControllerOptions = {},
  ) {
    const deferred = typeof deferredOrOptions === 'boolean' ? deferredOrOptions : false
    const resolvedOptions = typeof deferredOrOptions === 'boolean' ? options : (deferredOrOptions ?? {})
    this.connection = connection
    this.reconnectFactory = resolvedOptions.reconnectFactory
    // A deferred controller has no capabilities or rows yet: resolve the profile by the
    // dsh profile name only, and let `attach()` make the capability-first decision.
    const facts: ConnectionFacts = deferred
      ? {
          capabilities: undefined,
          route: connection.route,
          bridgeMethods: [],
          bridgeProfile: undefined,
          nativeCommands: undefined,
          profile: resolveProfile({ profile: connection.profile.dshProfile }),
        }
      : this.connectionFacts(connection)
    this.nativeCommands = facts.nativeCommands
    this.profile = facts.profile
    this.state = {
      sessionId: randomUUID(),
      profile: connection.profile.name,
      dshProfile: connection.profile.dshProfile,
      cwd: connection.profile.cwd,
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
      hasEvents: false,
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
    this.bindConnectionHandlers(connection, ++this.connectionEpoch)
    if (!deferred) this.afterConnectionBound(facts.capabilities)
    if (!deferred) this.notifyProfileSessionReady()
  }

  /**
   * A controller for the connecting shell (v0.6.2 Pass 2 P4).
   *
   * The TUI mounts before `connect()` resolves, so it needs a controller whose state
   * already names the profile (`state.connecting: true`, `state.profile`, `state.dshProfile`,
   * `state.cwd`, a provisional banner and route) and whose composer is live. It is backed
   * by a {@link DeferredConnection}: local reads work, RPCs queue until {@link attach}
   * adopts the real connection, and prompts or slash commands submitted meanwhile queue
   * and dispatch once it is attached (after any startup resume/continue registered
   * through {@link registerStartupTask}).
   */
  static pending(profile: ResolvedProfile, options: SessionControllerOptions = {}): SessionController {
    return new SessionController(new DeferredConnection(profile), true, options)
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
        profile: connection.profile.dshProfile,
      }),
    }
  }

  /**
   * Bind a connection generation's client notification/request, exit, and any optional
   * close/error handlers. Each closure ignores calls after its epoch is superseded, and
   * any disposer the connection API returns is retained for explicit detaching.
   */
  private bindConnectionHandlers(connection: Connection, epoch: number): void {
    const disposers: Array<() => void> = []
    const remember = (result: unknown): void => {
      if (typeof result === 'function') disposers.push(result as () => void)
    }
    try {
      remember(connection.client.onNotification((method, params) => {
        if (this.connectionEpoch !== epoch) return
        this.onNotification(method, params)
      }))
    } catch { /* a fake connection without notification wiring */ }
    try {
      remember(connection.client.onRequest((method, params) => {
        if (this.connectionEpoch !== epoch) return Promise.resolve({})
        return this.onRequest(method, params)
      }))
    } catch { /* a fake connection without request wiring */ }
    const optional = connection as unknown as Record<string, unknown>
    try {
      if (typeof optional.onClose === 'function') {
        remember((optional.onClose as (handler: () => void) => unknown)(() => {
          if (this.connectionEpoch !== epoch) return
          this.onChildExit({ code: null, signal: null })
        }))
      }
    } catch { /* optional close hook */ }
    try {
      if (typeof optional.onError === 'function') {
        remember((optional.onError as (handler: (error: unknown) => void) => unknown)((error: unknown) => {
          if (this.connectionEpoch !== epoch) return
          this.addNotice(`connection error: ${error instanceof Error ? error.message : String(error)}`, 'err')
        }))
      }
    } catch { /* optional error hook */ }
    try {
      connection.onExit?.((exit) => {
        if (this.connectionEpoch !== epoch) return
        this.onChildExit(exit)
      })
    } catch { /* fake connection without exit wiring */ }
    // DeferredConnection forwards the handlers registered at construction; on attach the
    // real connection's handlers are rebound with the newer epoch, replacing them.
    this.connectionDisposers = disposers
  }

  /**
   * Invalidate and remove the handlers bound to `connection` before it is closed. The
   * epoch bump makes any handler the connection API could not unregister a no-op, and
   * the client slots are overwritten with inert handlers where the transport allows it.
   */
  private detachConnectionHandlers(connection: Connection): void {
    this.connectionEpoch += 1
    const disposers = this.connectionDisposers
    this.connectionDisposers = []
    for (const dispose of disposers) {
      try { dispose() } catch { /* already detached */ }
    }
    try { connection.client.onNotification(() => {}) } catch { /* no slot */ }
    try { connection.client.onRequest(async () => ({})) } catch { /* no slot */ }
    const optional = connection as unknown as Record<string, unknown>
    try {
      if (typeof optional.onClose === 'function') (optional.onClose as (handler: () => void) => unknown)(() => {})
    } catch { /* optional close hook */ }
    try {
      if (typeof optional.onError === 'function') (optional.onError as (handler: (error: unknown) => void) => unknown)(() => {})
    } catch { /* optional error hook */ }
  }

  /** Warn once when the attached bridge speaks a different protocol version. */
  private announceBridgeVersion(capabilities: ConnectionFacts['capabilities']): void {
    const bridgeVersion = capabilities?.dshTui?.version
    if (bridgeVersion !== undefined && bridgeVersion !== BRIDGE_PROTOCOL_VERSION) {
      this.addNotice(`bridge protocol v${bridgeVersion} (dsh-tui expects v${BRIDGE_PROTOCOL_VERSION}) — continuing with feature negotiation`, 'warn')
    }
  }

  /** Forget the permission catalog cache when the connection changes or dies. */
  private resetPermissionCatalog(): void {
    this.permissionCatalogGen += 1
    this.permissionCatalogCache = undefined
    this.permissionCatalogPromise = undefined
    this.resetPermissionCycle()
  }

  /** Drop a pending optimistic permission cycle when the session changes or the pipe closes. */
  private resetPermissionCycle(): void {
    this.permissionCycleTarget = undefined
    this.permissionCycleTail = Promise.resolve()
  }

  /** Kick off the capability-gated initial reads a connection makes at startup. */
  private afterConnectionBound(capabilities: ConnectionFacts['capabilities']): void {
    this.announceBridgeVersion(capabilities)
    if (this.state.bridgeMethods.includes(BRIDGE_METHODS.llmModel)) void this.refreshContextWindow()
    if (this.state.bridgeMethods.includes(BRIDGE_METHODS.presetList)) void this.refreshPreset()
    if (this.state.bridgeMethods.includes(BRIDGE_METHODS.permissionCatalog)) void this.seedDefaultPermission()
  }

  /** Let the active profile start session-scoped reads without letting a failure escape. */
  private notifyProfileSessionReady(): void {
    try {
      const pending = this.profile.onSessionReady?.(this.state, this.profileHost)
      if (pending !== undefined) void Promise.resolve(pending).catch(() => {})
    } catch {
      /* a profile's background read must never disturb the session */
    }
  }

  /** Mark the current session as non-empty (has emitted/replayed events). */
  private markHasEvents(): void {
    if (this.state.hasEvents !== true) this.set({ hasEvents: true })
  }

  /**
   * Apply a fresh `capabilities.dshTui` snapshot carried by a live notification or a
   * plugin-mutation response. Accepts the flat payload, `{ dshTui: ... }`, or an
   * `initialize`-shaped `{ capabilities: { dshTui: ... } }` envelope; updates
   * capabilities/profile/native commands immediately and re-resolves the active
   * profile. When `dst/skills` appeared or disappeared, re-runs the profile's session
   * ready hook so dynamic slash menus stay accurate without restart.
   */
  private applyCapabilitiesUpdate(raw: unknown, nativeCommandsOverride?: unknown): void {
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return
    const record = raw as Record<string, unknown>
    let payload: Record<string, unknown> = record
    if (record.dshTui !== null && typeof record.dshTui === 'object' && !Array.isArray(record.dshTui)) {
      payload = record.dshTui as Record<string, unknown>
    } else if (record.capabilities !== null && typeof record.capabilities === 'object' && !Array.isArray(record.capabilities)) {
      const caps = record.capabilities as Record<string, unknown>
      if (caps.dshTui !== null && typeof caps.dshTui === 'object' && !Array.isArray(caps.dshTui)) {
        payload = caps.dshTui as Record<string, unknown>
      } else if (Array.isArray(caps.methods) || typeof caps.version === 'number') {
        payload = caps
      }
    }
    const hasMethods = Array.isArray(payload.methods)
    const methods = hasMethods
      ? (payload.methods as unknown[]).filter((method): method is string => typeof method === 'string' && method.length > 0)
      : undefined
    const hasProfileField = Object.prototype.hasOwnProperty.call(payload, 'profile')
    const rawProfile = payload.profile
    const profile = rawProfile !== null && typeof rawProfile === 'object' && !Array.isArray(rawProfile)
      ? rawProfile as Record<string, unknown>
      : undefined
    const capabilitiesRecord = record.capabilities !== null && typeof record.capabilities === 'object'
      ? record.capabilities as Record<string, unknown>
      : undefined
    const rawNative = nativeCommandsOverride
      ?? record.nativeCommands
      ?? payload.nativeCommands
      ?? capabilitiesRecord?.nativeCommands
    const nativeCommands = Array.isArray(rawNative)
      ? new Set(rawNative.filter((name): name is string => typeof name === 'string' && name.length > 0))
      : undefined

    const oldMethods = this.state.bridgeMethods
    const patch: Partial<SessionState> = {}
    let methodsChanged = false
    if (methods !== undefined) {
      methodsChanged = methods.length !== oldMethods.length || methods.some((method, index) => method !== oldMethods[index])
      patch.bridgeMethods = methods
    }
    if (hasMethods || hasProfileField || typeof payload.version === 'number') {
      patch.bridgeProfile = profile
    }
    const effectiveMethods = methods ?? oldMethods
    if (methodsChanged) {
      const nextProfile = resolveProfile({
        bridgeMethods: effectiveMethods,
        ...(this.connection.rows === undefined ? {} : { rows: this.connection.rows }),
        profile: this.connection.profile.dshProfile,
      })
      this.profile = nextProfile
      patch.profileExtension = nextProfile
    }
    if (nativeCommands !== undefined) this.nativeCommands = nativeCommands
    if (Object.keys(patch).length > 0) this.set(patch)

    // A capability change can alter what the active profile owns (its dynamic commands
    // or optional session-scoped features appearing/disappearing live via /plugins HMR):
    // let the profile refresh or clear its session state.
    if (methodsChanged) this.notifyProfileSessionReady()
  }

  /**
   * `dsh-tui/capabilities-changed`: live capability refresh emitted after a plugin or
   * bundle change applied (or an external config reload settled).
   */
  private onCapabilitiesChanged(params: Record<string, unknown>): void {
    this.applyCapabilitiesUpdate(params)
  }

  /** Refuse plugin mutations while connecting, switching, or while a turn is running. */
  private assertPluginMutationAllowed(): void {
    if (this.closing) throw new Error('session is closing')
    if (this.state.connecting === true) throw new Error('cannot change plugins while connecting')
    if (this.state.switching || this.switchDepth > 0) {
      this.set({ hint: 'switching session' })
      throw new Error('session switch already in progress')
    }
    if (this.state.inFlight || this.state.status === 'running') {
      throw new Error('cannot change plugins while a turn is running')
    }
  }

  /** `plugins/list`: read-only listing (safe while a turn runs or another read is in flight). */
  async listPlugins(): Promise<PluginsListResult> {
    if (!this.state.bridgeMethods.includes(BRIDGE_METHODS.pluginsList)) {
      throw new Error('plugins/list is not supported by this profile')
    }
    return await this.connection.client.request(BRIDGE_METHODS.pluginsList, {}) as PluginsListResult
  }

  /** `plugins/set-enabled`: toggle one plugin entry and apply the fresh capability snapshot. */
  async setPluginEnabled(
    entryId: string,
    enabled: boolean,
    opts: { confirm?: boolean } = {},
  ): Promise<PluginMutationResult> {
    this.assertPluginMutationAllowed()
    if (!this.state.bridgeMethods.includes(BRIDGE_METHODS.pluginsSetEnabled)) {
      throw new Error('this profile cannot change plugins (plugins/set-enabled is not advertised)')
    }
    const result = await this.connection.client.request(BRIDGE_METHODS.pluginsSetEnabled, {
      entryId,
      enabled,
      ...(opts.confirm === undefined ? {} : { confirm: opts.confirm }),
    }) as PluginMutationResult
    if (result !== null && typeof result === 'object' && result.capabilities !== undefined) {
      this.applyCapabilitiesUpdate(result.capabilities)
    }
    return result
  }

  /** `plugins/set-bundle-enabled`: toggle one bundle layer and apply the fresh snapshot. */
  async setBundleEnabled(
    name: string,
    enabled: boolean,
    opts: { confirm?: boolean } = {},
  ): Promise<PluginMutationResult> {
    this.assertPluginMutationAllowed()
    if (!this.state.bridgeMethods.includes(BRIDGE_METHODS.pluginsSetBundleEnabled)) {
      throw new Error('this profile cannot change bundles (plugins/set-bundle-enabled is not advertised)')
    }
    const result = await this.connection.client.request(BRIDGE_METHODS.pluginsSetBundleEnabled, {
      name,
      enabled,
      ...(opts.confirm === undefined ? {} : { confirm: opts.confirm }),
    }) as PluginMutationResult
    if (result !== null && typeof result === 'object' && result.capabilities !== undefined) {
      this.applyCapabilitiesUpdate(result.capabilities)
    }
    return result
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
    this.resetPermissionCatalog()
    this.connection = connection
    proxy.bind(connection)
    // The placeholder forwarded the constructor's handlers; rebind the real connection
    // with the current epoch (replacing the forwarded slots) so the generation guard
    // tracks the adopted connection rather than the abandoned placeholder.
    this.bindConnectionHandlers(connection, ++this.connectionEpoch)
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
    if (!this.closing && !this.childTerminated) this.notifyProfileSessionReady()
  }

  /** Whether the follow-up queue is parked (by a failed turn or a failed startup selection). */
  private isQueueParked(): boolean {
    return this.queuePark.kind !== 'open'
  }

  /**
   * Park the follow-up queue because a turn failed or was invalidated (v0.7.0 Pass 5).
   *
   * A queue already parked by a failed startup selection keeps that finer-grained state;
   * only an open queue becomes `turn-failed`.
   */
  private parkQueueForFailedTurn(): void {
    if (this.queuePark.kind === 'open') this.queuePark = { kind: 'turn-failed' }
  }

  /** Release every kind of queue park: the queue drains normally again. */
  private unparkQueue(): void {
    this.queuePark = { kind: 'open' }
  }

  /** Forget the in-flight native command, if any (settled, invalidated or reset). */
  private clearInFlightCommand(): void {
    this.inFlightCommand = undefined
  }

  /**
   * Forget the five outstanding-completion fields in one place (v0.7.0 Pass 5), so no
   * session reset, switch or close path can leave one of them behind.
   */
  private resetQueryTracker(): void {
    this.queryTracker.pendingQueryCompletions = 0
    this.queryTracker.pendingQueryReceipts = 0
    this.queryTracker.pendingCommandCompletions.clear()
    this.queryTracker.earlyCommandCompletions.clear()
    this.queryTracker.earlyQueryCompletions = 0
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
    const followUps: Array<{
      text: string
      echo: boolean
      display?: string
      images?: readonly PromptImage[]
    }> = [...this.queuedEntries]
    for (let index = 1; index < queue.length; index += 1) {
      const entry = queue[index]
      if (entry === undefined || entry.mirrored === true) continue
      followUps.push({
        text: entry.text,
        echo: entry.echo,
        ...(entry.display === undefined ? {} : { display: entry.display }),
        ...(entry.images === undefined ? {} : { images: entry.images }),
      })
    }
    // Hand back what the user typed: a mixed-case or aliased native command keeps its own
    // spelling in the restored draft rather than the canonical submission the backend got.
    const draft = queue[0]?.display ?? queue[0]?.text
    if (followUps.length > 0) {
      // With a restored head draft waiting for the composer, the parking only releases once
      // that draft has actually been adopted and submitted (v0.6.5 N11).
      this.queuePark = { kind: 'startup-failed', restoredDraft: draft, adopted: draft === undefined }
    } else if (this.queuePark.kind === 'startup-failed') {
      // No follow-ups to hold: keep the startup park (if any) but forget the old draft.
      this.queuePark = { kind: 'startup-failed', restoredDraft: draft, adopted: false }
    }
    this.setQueuedEntries(followUps)
    if (draft !== undefined) this.set({ restoredDraft: draft })
  }

  /**
   * Take the prompt a failed startup selection handed back to the composer (v0.6.4 H03),
   * clearing the state field so it is adopted exactly once. `undefined` when there is none.
   *
   * Only the draft the failed startup selection actually restored flips the startup park's
   * `adopted` flag (v0.6.6 Piece 1 review): a steer-restored draft handed back through
   * `restoredDraft` is an unrelated prompt, so adopting it must not unpark the failed-resume
   * follow-ups (v0.6.5 N11).
   */
  takeRestoredDraft(): string | undefined {
    const draft = this.state.restoredDraft
    if (draft === undefined) return undefined
    const park = this.queuePark
    if (park.kind === 'startup-failed' && park.restoredDraft !== undefined && draft === park.restoredDraft) {
      this.queuePark = { kind: 'startup-failed', restoredDraft: undefined, adopted: true }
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
  private preserveRejectedSteer(clean: string, images?: readonly PromptImage[]): void {
    if (images !== undefined && images.length > 0) {
      const shouldPark = this.isQueueParked() || this.lastTurnOutcome === 'error'
      this.enqueuePrompt(clean, images)
      if (shouldPark) this.parkQueueForFailedTurn()
      return
    }
    const park = this.queuePark
    const startupDraftPending = park.kind === 'startup-failed'
      && !park.adopted && park.restoredDraft !== undefined
    if (this.state.restoredDraft === undefined && !startupDraftPending) {
      this.set({ restoredDraft: clean })
      return
    }
    const shouldPark = this.isQueueParked() || this.lastTurnOutcome === 'error'
    // Re-queuing unparks the queue (see `enqueuePrompt`); the park is reapplied below when
    // it was parked or the last turn errored.
    this.enqueuePrompt(clean)
    if (shouldPark) this.parkQueueForFailedTurn()
  }

  /**
   * Replace the ordered follow-up queue and mirror its texts into `state.queuedPrompts`.
   *
   * `queuedEntries` is the single source of truth for the queue (v0.6.5 review): every
   * mutation goes through here, so there is no second copy to reconcile on read.
   */
  private setQueuedEntries(entries: Array<{
    text: string
    echo: boolean
    display?: string
    images?: readonly PromptImage[]
  }>): void {
    this.queuedEntries = entries
    const texts = entries.map(entry => {
      const label = imagePromptLabel(entry.images)
      if (entry.text.length === 0) return label
      return label.length === 0 ? entry.text : `${entry.text} ${label}`
    })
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
      ...(entry.images === undefined ? {} : { images: entry.images }),
    })))
    void (async () => {
      const first = queue[0]
      if (first === undefined) return
      await this.submit(first.text, first.echo, first.display, first.images)
    })()
  }

  /** Hold a prompt or slash command submitted while `state.connecting` was true. */
  private queueConnectingSubmit(
    clean: string,
    echo: boolean,
    display?: string,
    images?: readonly PromptImage[],
  ): void {
    const entry = {
      text: clean,
      echo,
      ...(display === undefined ? {} : { display }),
      ...(images === undefined ? {} : { images }),
    }
    if (this.connectingQueue.length > 0) {
      // Anything after the first entry is an ordered follow-up, echoed prompt or native
      // slash command alike (v0.6.5 N03: a `/permission read-only` queued between two
      // prompts used to be submitted over the running turn and dropped as "still
      // running"). It is kept in BOTH the deferred connecting queue (v0.6.4 M02: a session
      // switch during startup resume wipes `state.queuedPrompts`, but not this list) and the
      // ordered queue behind the visible strip, so `↑`/`Esc` edit it and a failed startup
      // still holds it.
      this.unparkQueue()
      this.connectingQueue.push({ ...entry, mirrored: true })
      this.setQueuedEntries([...this.queuedEntries, entry])
      return
    }
    const echoId = echo ? this.nextId++ : undefined
    if (echoId !== undefined) {
      this.appendPendingEcho(echoId, clean, this.state.sessionId, this.admissionGen, true, images)
    }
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
      const catalog = await this.loadPermissionCatalog(true)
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
    this.resetPermissionCatalog()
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
    this.unparkQueue()
    this.queuedEntries = []
    this.clearInFlightCommand()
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
   * The banner item for this connection's profile. `id` lets `attach()` hydrate the banner
   * of a connecting shell IN PLACE (same item id, same session) instead of appending a
   * second banner (v0.6.2 Pass 2 P4).
   */
  private bannerItem(
    cwd: string = this.state?.cwd ?? this.connection.profile.cwd,
    id: number = this.nextId++,
  ): Item {
    const route = this.state?.route ?? this.connection.route
    const dshVersion = this.connection.dshVersion?.trim()
    return {
      id, kind: 'banner', profile: this.connection.profile.name, dshProfile: this.connection.profile.dshProfile,
      model: route.model, provider: route.provider, cwd, version: VERSION,
      ...(dshVersion === undefined || dshVersion.length === 0 ? {} : { dshVersion }),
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
  private async readSessionRoute(
    sessionId: string,
    bridgeMethods: readonly string[] = this.state.bridgeMethods,
  ): Promise<ModelRoute | undefined> {
    if (!bridgeMethods.includes(BRIDGE_METHODS.sessionSetConfig)) return undefined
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

  /** Resolved DSH home of the attached launch profile (for offline diagnostics). */
  dshHome(): string {
    return this.connection.profile.dshHome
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
  private appendPendingEcho(
    id: number,
    text: string,
    sessionId: string,
    admission: number,
    prompt: boolean,
    images?: readonly PromptImage[],
  ): void {
    const meta = userImageMeta(images)
    this.pendingEchoes.set(id, { sessionId, admission, prompt })
    this.set({
      items: [
        ...this.state.items,
        { id, kind: 'user', text, startedAt: Date.now(), ...(meta === undefined ? {} : { images: meta }) },
      ],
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
      ['Profile', `${state.profile} (dsh profile ${state.dshProfile}, ${state.bridgeMethods.length > 0 ? 'bridge' : 'stock SDK server'})`],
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
      ['Profile', `${state.profile} (dsh profile ${state.dshProfile})`],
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
   * with (`dshProcessEnv` — inherited values, the profile's `env` and what the
   * launcher adds, not just the profile's own env).
   */
  stderrTail(count = 20): string[] {
    const lines = this.connection.stderrLines ?? []
    const secrets = environmentSecretValues(dshProcessEnv(this.connection.profile))
    return lines.slice(-count).map(line => redactSecrets(line, secrets))
  }

  /**
   * Redact the child's environment secrets (and common token shapes) from arbitrary
   * text, for artifacts that leave the TUI — `/export` writes a Markdown file the user
   * may share, so a token that reached the transcript must not travel with it.
   */
  redactText(text: string): string {
    return redactSecrets(text, environmentSecretValues(dshProcessEnv(this.connection.profile)))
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
  enqueuePrompt(text: string, images?: readonly PromptImage[]): boolean {
    const clean = text.trim()
    const attached = images !== undefined && images.length > 0 ? [...images] : undefined
    if (clean.length === 0 && attached === undefined) return false
    if (this.state.switching) {
      this.set({ hint: 'switching session' })
      return false
    }
    // An explicit re-queue releases a parked queue: the user is asking for the drain again.
    this.unparkQueue()
    this.setQueuedEntries([
      ...this.queuedEntries,
      { text: clean, echo: true, ...(attached === undefined ? {} : { images: attached }) },
    ])
    return true
  }

  /**
   * Pop the most recently queued prompt (`↑` on an empty prompt), so the user edits the one
   * they just queued. Returns `undefined` when nothing is queued.
   */
  popQueuedPromptEntry(): PoppedQueuedPrompt | undefined {
    const queued = this.queuedEntries
    if (queued.length === 0) return undefined
    const next = queued[queued.length - 1]
    // Popping the last parked entry leaves nothing to keep parked.
    if (queued.length <= 1) this.unparkQueue()
    // A follow-up typed while connecting lives in `connectingQueue` too (v0.6.4 M02):
    // popping it from the strip must remove the deferred copy, or it would still dispatch.
    for (let index = this.connectingQueue.length - 1; index >= 0; index -= 1) {
      if (this.connectingQueue[index]?.mirrored === true) {
        this.connectingQueue.splice(index, 1)
        break
      }
    }
    this.setQueuedEntries(queued.slice(0, -1))
    if (next === undefined) return undefined
    return {
      text: next.text,
      ...(next.images === undefined ? {} : { images: next.images }),
    }
  }

  /** Pop the newest queued follow-up text (`↑`), dropping its images for the string API. */
  popQueuedPrompt(): string | undefined {
    return this.popQueuedPromptEntry()?.text
  }

  /** Drop every parked queued prompt (`Esc` on an idle empty prompt). Returns how many went. */
  clearQueuedPrompts(): number {
    const queued = this.queuedEntries
    if (queued.length === 0) return 0
    this.unparkQueue()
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
    if (this.isQueueParked()) return
    const queued = this.queuedEntries
    if (queued.length === 0) return
    const next = queued[0]
    if (next === undefined) return
    const nextText = next.text
    const nextEcho = next.echo
    const nextDisplay = next.display
    const nextImages = next.images
    const targetSessionId = this.state.sessionId
    // Nothing is removed from the queue yet: a turn that starts in between (a completed
    // turn, an idle status and a new running status can arrive in one notification chunk)
    // makes the microtask below bail, and a head removed up front would then be lost for
    // good (review B03). The drain removes the head only once it really submits it.
    queueMicrotask(() => {
      if (this.isQueueParked()) return
      if (this.closing || this.state.switching || this.state.inFlight || this.state.status !== 'idle') return
      if (this.state.sessionId !== targetSessionId) return
      const current = this.queuedEntries
      // The queue may have been edited (popped, cleared, re-queued) while the microtask
      // waited: only the exact head this drain was scheduled for may be submitted now.
      if (current[0] === undefined || current[0].text !== nextText || current[0].echo !== nextEcho
        || current[0].display !== nextDisplay || current[0].images !== nextImages) return
      // A stale `completed` must never drain a second prompt onto the turn starting here.
      this.lastTurnOutcome = undefined
      this.setQueuedEntries(current.slice(1))
      // The head carries its own echo flag (v0.6.5 N03): a queued native slash command
      // runs without appending a user row, exactly as it would if submitted directly.
      void this.submit(nextText, nextEcho, nextDisplay, nextImages)
    })
  }


  async submit(
    text: string,
    echo = true,
    display?: string,
    images?: readonly PromptImage[],
  ): Promise<void> {
    const clean = text.trim()
    const attached = images !== undefined && images.length > 0 ? images : undefined
    if (clean.length === 0 && attached === undefined) return
    const turnLabel = clean.length > 0 ? clean : imagePromptLabel(attached)
    // The connecting shell is live before `connect()` resolves (v0.6.2 Pass 2 P4): hold the
    // prompt (or slash command) and dispatch it once the connection attaches — after any
    // startup resume/continue — rather than refusing or sending it to an unbound stream.
    if (this.state.connecting) {
      this.queueConnectingSubmit(clean, echo, display, attached)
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
    if (this.queuePark.kind === 'startup-failed' && this.queuePark.adopted && this.state.restoredDraft === undefined) {
      this.unparkQueue()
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
    if (echoId !== undefined) this.appendPendingEcho(echoId, clean, requestSessionId, admission, true, attached)
    // The prompt that starts this turn is that turn's label in the rewind picker (review
    // B05). A native command submitted with `echo: false` appends no user message, so its
    // turn starts with no label until a steer gives it one.
    this.pendingTurnPrompt = echo ? turnLabel : undefined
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
    this.inFlightCommand = echo ? undefined : { text: clean, failed: false }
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
      if (this.inFlightCommand !== undefined) {
        this.clearInFlightCommand()
        if (invalidated && (this.state.queuedPrompts?.length ?? 0) > 0) this.parkQueueForFailedTurn()
      }
      if (echoId !== undefined) {
        // An invalidated prompt never reached dsh, so its optimistic echo leaves the
        // transcript — and with no server turn behind it, the `stopping` flag the cancel
        // set would never be cleared by a reply (Round-3 R21).
        if (invalidated) this.removeEchoItem(echoId)
        this.untrackPendingEcho(echoId)
      }
      this.set(invalidated ? { inFlight: false, stopping: false } : { inFlight: false })
      if (this.pendingTurnPrompt === turnLabel) this.pendingTurnPrompt = undefined
      if (invalidated && (this.state.queuedPrompts?.length ?? 0) > 0) this.parkQueueForFailedTurn()
      return
    }
    // The prompt is going out: its echo is the session's own message from here on, and a
    // session with no title yet takes the prompt that actually reached dsh as its label —
    // a prompt an admission invalidated never named the session (Round-4 T17).
    if (echoId !== undefined) this.untrackPendingEcho(echoId)
    if (echo && this.state.title.length === 0 && turnLabel.length > 0) {
      this.set({ title: turnLabel.replace(/\s+/g, ' ').slice(0, 60) })
    }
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
    this.queryTracker.pendingQueryReceipts += 1
    try {
      const receipt = await this.connection.client.request('session/query', {
        sessionId: querySessionId,
        contentBlocks: buildPromptContentBlocks(clean, attached),
      })
      this.markHasEvents()
      // The server has admitted the session/turn: a steer that waited for admission may go.
      pendingAdmission.settle(true)
      this.recordQueryReceipt(querySessionId, receipt)
    } catch (error) {
      pendingAdmission.settle(false)
      const message = error instanceof Error ? error.message : String(error)
      // The query never landed: no receipt and no completion will arrive for it.
      if (querySessionId === this.state.sessionId) {
        this.queryTracker.pendingQueryReceipts = Math.max(0, this.queryTracker.pendingQueryReceipts - 1)
      }
      // A native command whose query never landed must park the queue behind it: a queued
      // prompt would otherwise run under the previous permission preset (v0.6.5 N03).
      if (querySessionId === this.state.sessionId && this.inFlightCommand !== undefined) {
        this.clearInFlightCommand()
        this.lastTurnOutcome = 'error'
        if ((this.state.queuedPrompts?.length ?? 0) > 0) this.parkQueueForFailedTurn()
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
    const tracker = this.queryTracker
    tracker.pendingQueryReceipts = Math.max(0, tracker.pendingQueryReceipts - 1)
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
        if (this.inFlightCommand !== undefined) {
          this.inFlightCommand.id = commandId
          if (this.earlyFailedCommandIds.delete(commandId)) {
            // That failure was reported for the command this receipt names: it belongs to
            // the in-flight command after all.
            this.inFlightCommand.failed = true
          } else {
            // Pre-receipt failures recorded under another id were never ours: drop them so
            // they cannot be attributed to this command later.
            this.earlyFailedCommandIds.clear()
          }
        }
        if (tracker.earlyCommandCompletions.delete(commandId)) {
          // Its completion arrived before the receipt did (the SDK sends a command's
          // lifecycle notifications first): the command is already done.
          this.settleQueryTurn()
          return
        }
        tracker.pendingCommandCompletions.add(commandId)
        return
      }
      // A command receipt from an older server that names no command id: with exactly one
      // pre-receipt failure recorded for this command, that failure is the only candidate.
      if (this.inFlightCommand !== undefined && this.earlyFailedCommandIds.size === 1) {
        const only = this.earlyFailedCommandIds.values().next().value
        if (typeof only === 'string') {
          this.earlyFailedCommandIds.delete(only)
          this.inFlightCommand.failed = true
        }
      }
    }
    // No kind (an older server), or a command without an id: one anonymous completion.
    if (tracker.earlyQueryCompletions > 0) {
      tracker.earlyQueryCompletions -= 1
      this.settleQueryTurn()
      return
    }
    tracker.pendingQueryCompletions += 1
  }

  /** Forget every outstanding `session/query` receipt and completion (session change/close). */
  private resetQueryCompletionTracking(): void {
    this.resetQueryTracker()
    this.earlyFailedCommandIds.clear()
    // A first-turn admission still pending belongs to the session that just went away: any
    // steer awaiting it wakes up and sees the invalidation (v0.6.6 Residual N13).
    this.pendingQueryAdmission?.settle(false)
  }

  /** Whether any `session/query` completion is still awaited in this session. */
  private hasOutstandingQueryCompletion(): boolean {
    const tracker = this.queryTracker
    return tracker.pendingQueryCompletions > 0
      || tracker.pendingCommandCompletions.size > 0
      || tracker.pendingQueryReceipts > 0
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
    if (this.inFlightCommand !== undefined) {
      const failed = this.inFlightCommand.failed
      this.clearInFlightCommand()
      // The command is over: no pre-receipt id can belong to a later command, which may
      // not even have been submitted yet.
      this.earlyFailedCommandIds.clear()
      if (failed) {
        this.lastTurnOutcome = 'error'
        if ((this.state.queuedPrompts?.length ?? 0) > 0) this.parkQueueForFailedTurn()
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
    const command = this.inFlightCommand
    if (command === undefined) return
    if (commandId !== undefined) {
      if (command.id !== undefined) {
        if (commandId === command.id) command.failed = true
        return
      }
      if (this.queryTracker.pendingQueryReceipts > 0) {
        this.earlyFailedCommandIds.add(commandId)
        if (this.earlyFailedCommandIds.size > 64) {
          const oldest = this.earlyFailedCommandIds.values().next().value
          if (typeof oldest === 'string') this.earlyFailedCommandIds.delete(oldest)
        }
      }
      return
    }
    if (command.id === undefined) command.failed = true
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
    const tracker = this.queryTracker
    if (commandId !== undefined) {
      if (tracker.pendingCommandCompletions.delete(commandId)) {
        this.settleQueryTurn()
        return
      }
      if (tracker.pendingQueryReceipts > 0) {
        // The receipt has not resolved yet: hand the completion to it.
        tracker.earlyCommandCompletions.add(commandId)
        if (tracker.earlyCommandCompletions.size > 64) {
          const oldest = tracker.earlyCommandCompletions.values().next().value
          if (typeof oldest === 'string') tracker.earlyCommandCompletions.delete(oldest)
        }
        return
      }
      return
    }
    if (tracker.pendingQueryCompletions > 0) {
      tracker.pendingQueryCompletions -= 1
      this.settleQueryTurn()
      return
    }
    if (tracker.pendingQueryReceipts > 0) {
      tracker.earlyQueryCompletions += 1
      return
    }
  }

  /** Steer the active turn at its next step boundary (or queue a follow-up on stock servers). */
  async steer(text: string, images?: readonly PromptImage[]): Promise<void> {
    const clean = text.trim()
    const attached = images !== undefined && images.length > 0 ? images : undefined
    if (clean.length === 0 && attached === undefined) return
    const turnLabel = clean.length > 0 ? clean : imagePromptLabel(attached)
    // Nobody is running yet on the connecting shell: a steer is a prompt to queue.
    if (this.state.connecting) {
      this.queueConnectingSubmit(clean, true, undefined, attached)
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
    if (this.inFlightCommand !== undefined) {
      this.enqueuePrompt(clean, attached)
      return
    }
    if (!(this.state.inFlight || this.state.status === 'running')) {
      await this.submit(clean, true, undefined, attached)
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
    this.appendPendingEcho(echoId, clean, steerSessionId, admission, false, attached)
    // A steer belongs to the turn it steers: it only names that turn when nothing else
    // has (a turn started by a native command), so a follow-up never renames it (review B05).
    if (this.pendingTurnPrompt === undefined) this.pendingTurnPrompt = turnLabel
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
      if (this.pendingTurnPrompt === turnLabel) this.pendingTurnPrompt = undefined
      if (invalidated) {
        if ((this.state.queuedPrompts?.length ?? 0) > 0) this.parkQueueForFailedTurn()
      } else {
        this.preserveRejectedSteer(clean, attached)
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
        if (this.pendingTurnPrompt === turnLabel) this.pendingTurnPrompt = undefined
        if (this.lastTurnOutcome === 'completed') await this.submit(clean, true, undefined, attached)
        else this.preserveRejectedSteer(clean, attached)
        return
      }
    }
    const method = this.state.bridgeMethods.includes(BRIDGE_METHODS.sessionSteer) ? BRIDGE_METHODS.sessionSteer : 'session/query'
    // A stock server has no `session/steer`: the steer falls back to a `session/query`, whose
    // own completion (by kind, see `recordQueryReceipt`) still belongs to this turn. It has
    // to be accounted for like `submit`'s query — an uncounted completion would settle the
    // turn the queue drain just submitted.
    const asQuery = method === 'session/query'
    if (asQuery) this.queryTracker.pendingQueryReceipts += 1
    // The echo stays removable until the request resolves (v0.6.6 Residual N13): a steer
    // that fails (the turn ended first, or `unknown session`) must not leave an orphan
    // user row behind for a prompt dsh never received.
    try {
      const receipt = await this.connection.client.request(method, {
        sessionId: this.state.sessionId,
        contentBlocks: buildPromptContentBlocks(clean, attached),
      })
      this.markHasEvents()
      if (asQuery) this.recordQueryReceipt(steerSessionId, receipt)
      this.untrackPendingEcho(echoId)
    } catch (error) {
      if (asQuery && steerSessionId === this.state.sessionId) {
        this.queryTracker.pendingQueryReceipts = Math.max(0, this.queryTracker.pendingQueryReceipts - 1)
      }
      const message = error instanceof Error ? error.message : String(error)
      // The steer never landed: its orphan echo leaves the transcript and the typed text is
      // kept — queued behind a still-running turn, or handed back to the composer when the
      // turn is already over — so a rejected steer never drops what the user typed.
      this.removeEchoItem(echoId)
      this.untrackPendingEcho(echoId)
      if (this.pendingTurnPrompt === turnLabel) this.pendingTurnPrompt = undefined
      this.addNotice(`steer failed: ${message}`, 'err')
      if (this.state.inFlight || this.state.status === 'running') this.enqueuePrompt(clean, attached)
      else this.preserveRejectedSteer(clean, attached)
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
      this.parkQueueForFailedTurn()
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
      this.unparkQueue()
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
      // The skipped-checkpoint notice and step timer belonged to the session that closed.
      this.checkpointSkipNotice = undefined
      this.stepStartedAt = undefined
      const sessionId = randomUUID()
      this.set({
        sessionId, title: '', cwd: this.connection.profile.cwd, status: 'idle', inFlight: false, items: [],
        hasEvents: false,
        // A brand-new agent is built from the original connection options, so show that
        // route (and no stale context window) until the selection is reapplied below.
        route: this.connection.route, contextWindow: undefined,
        live: emptyLive(), draft: undefined, workerProgress: {}, profileState: undefined, programOutcome: undefined, hint: '', usage: undefined, sessionUsage: undefined, pendingQuestion: undefined, permissionPreset: undefined, preset: undefined,
        runStartedAt: undefined, streamStartedAt: undefined, stepChars: 0, streamChars: 0, stopping: false, tokensPerSec: undefined,
        // Queued follow-ups belonged to the session that just closed.
        queuedPrompts: [],
        restoredDraft: undefined,
      })
      this.resetPermissionCycle()
      this.queuedEntries = []
      this.lastTurnOutcome = undefined
      this.resetQueryCompletionTracking()
      this.unparkQueue()
      this.clearInFlightCommand()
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
      this.notifyProfileSessionReady()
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

  private nextQuestionId(): string {
    this.questionSeq += 1
    return `question-${this.questionSeq}`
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

  /**
   * Workspace-scoped full-text session search through the capability-gated
   * `session/search` bridge verb. A bridge that does not advertise the verb (DSH 0.3.x,
   * a profile without `ctx.sessionSearch`, `--stock`) sends no RPC at all and returns an
   * empty result so the picker degrades to its local metadata filter. A failed or
   * malformed reply is equally silent; `indexing` is preserved for the picker hint.
   */
  async searchSessions(
    query: string,
    options: { cwd?: string | null; limit?: number } = {},
  ): Promise<SessionSearchResult> {
    if (!this.state.bridgeMethods.includes(BRIDGE_METHODS.sessionSearch)) return { hits: [], indexing: false }
    const text = normalizeSessionSearchQuery(query)
    if (text === undefined) return { hits: [], indexing: false }
    const limit = boundSessionSearchLimit(options.limit)
    const cwd = typeof options.cwd === 'string' && options.cwd.length > 0 ? options.cwd : this.state.cwd
    let raw: unknown
    try {
      raw = await this.connection.client.request(BRIDGE_METHODS.sessionSearch, {
        query: text,
        ...(typeof cwd === 'string' && cwd.length > 0 ? { cwd } : {}),
        limit,
      })
    } catch {
      return { hits: [], indexing: false }
    }
    return normalizeSessionSearchResult(raw, limit)
  }

  /**
   * Permanently delete one stored session through the capability-gated `session/delete`
   * bridge verb, then clean up its local checkpoint store (best effort). The active
   * session is refused up front so a deletion can never yank the live transcript away;
   * a profile without the advertised verb fails clearly rather than silently doing nothing.
   */
  async deleteSession(sessionId: string): Promise<{ sessionId: string; deletedSessionIds: string[] }> {
    const id = typeof sessionId === 'string' ? sessionId.trim() : ''
    if (id.length === 0) throw new TypeError('delete needs a session id')
    if (id === this.state.sessionId) throw new Error('cannot delete the active session')
    if (!this.state.bridgeMethods.includes(BRIDGE_METHODS.sessionDelete)) {
      throw new Error('delete needs the session/delete capability in this profile')
    }
    const raw = await this.connection.client.request(BRIDGE_METHODS.sessionDelete, { sessionId: id }) as {
      deleted?: unknown
      deletedSessionIds?: unknown
    }
    if (raw !== null && typeof raw === 'object' && raw.deleted === false) {
      throw new Error('session/delete did not delete the session')
    }
    const reported = Array.isArray(raw?.deletedSessionIds)
      ? raw.deletedSessionIds.filter((entry): entry is string => typeof entry === 'string' && entry.length > 0)
      : []
    const deletedSessionIds = reported.length > 0 ? [...new Set(reported)] : [id]
    for (const deleted of new Set([id, ...deletedSessionIds])) {
      try { removeSessionCheckpoints(deleted) } catch { /* checkpoint cleanup is best-effort */ }
    }
    return { sessionId: id, deletedSessionIds }
  }

  /**
   * Resolve `--resume <id-or-title>` to a concrete session id through `session/list`
   * (exact id, unique id prefix, exact normalized title, unique title substring). A
   * server without `session/list` falls back to treating the argument as an exact id.
   */
  async resolveResumeId(arg: string): Promise<string> {
    return await lookupResumeSessionId(arg, async () => await this.connection.client.request(
      BRIDGE_METHODS.sessionList,
      { limit: RESUME_SCAN_LIMIT },
    ))
  }

  /**
   * `session/rename`: persist a user-owned title through the bridge, then update the live
   * title only while the same session is still active.
   */
  async renameSession(title: string): Promise<{ title: string }> {
    if (!this.state.bridgeMethods.includes(BRIDGE_METHODS.sessionRename)) {
      throw new Error('this profile does not support session renaming')
    }
    const requested = typeof title === 'string' ? title.trim() : ''
    if (requested.length === 0) throw new Error('rename needs a non-empty title')
    const sessionId = this.state.sessionId
    const result = await this.connection.client.request(BRIDGE_METHODS.sessionRename, {
      sessionId,
      title: requested,
    }) as { title?: unknown }
    const renamed = typeof result?.title === 'string' && result.title.trim().length > 0
      ? result.title.trim()
      : undefined
    if (renamed === undefined) throw new Error('session/rename returned no title')
    if (this.state.sessionId === sessionId) this.set({ title: renamed })
    return { title: renamed }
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
  private async enterSession(sessionId: string): Promise<ResumeInfo> {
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
        const walk = await walkSessionHistory(
          (method, params) => this.connection.client.request(method, params),
          sessionId,
        )
        // A page that could not be fetched ends the walk: what was already loaded is
        // still replayed and `total` below counts the shortfall.
        if (walk.error !== undefined) replayError = walk.error
        // The header is the session's own metadata — the directory it was created in
        // (a fallback for the live working-directory answer above) and the length of
        // the whole log, so a short replay is measured against every event rather than
        // against one page.
        if (liveCwd === undefined && typeof walk.header?.cwd === 'string' && walk.header.cwd.length > 0) {
          cwd = walk.header.cwd
        }
        if (walk.total !== undefined) eventTotal = walk.total
        pagesComplete = walk.pagesComplete
        events = walk.pages.flatMap(page => page.events)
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
      hasEvents: events.length > 0 || (eventTotal ?? 0) > 0 || replayed.items.length > 0,
      usage: undefined, sessionUsage: replayed.sessionUsage, pendingQuestion: undefined, permissionPreset,
      // Pass the replayed selection unconditionally: a session with no
      // `agent-preset/selected` event clears the previous session's preset badge instead
      // of inheriting it.
      preset, stopping: false,
      hint: '', runStartedAt: undefined, streamStartedAt: undefined, stepChars: 0, streamChars: 0, tokensPerSec: undefined,
      // Queued follow-ups belong to the session being left, never to the new one — except
      // the startup follow-ups in flight above.
      queuedPrompts: deferredFollowUps.map(entry => entry.text),
      restoredDraft: undefined,
    })
    this.resetPermissionCycle()
    this.queuedEntries = deferredFollowUps
    this.lastTurnOutcome = undefined
    this.resetQueryCompletionTracking()
    // A session switch retires every park, including a parked startup sequence (v0.6.5 N11).
    this.unparkQueue()
    this.clearInFlightCommand()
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
    // into the profile, so its own session projections and live lanes come back exactly
    // as the live session showed them. A fork and a rewind both end here too, so they
    // restore the child's state the same way.
    this.profile.onSessionReset?.(this.profileHost)
    for (const event of events as Array<Record<string, any>>) {
      this.profile.onSessionEvent?.(event, this.profileHost, { replaying: true })
    }
    this.notifyProfileSessionReady()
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
   * Register the mounted interactive UI's handler for `dsh-tui/ui-control` reverse RPC.
   * Returns an idempotent disposer that clears the slot only while this handler still
   * owns it, so an old unmount can never unbind a newer mount's handler.
   */
  setUiControlHandler(handler: UiControlHandler | undefined): () => void {
    this.uiControlHandler = handler
    const token = ++this.uiControlHandlerToken
    let disposed = false
    return () => {
      if (disposed) return
      disposed = true
      if (this.uiControlHandlerToken !== token) return
      this.uiControlHandler = undefined
      this.uiControlHandlerToken += 1
    }
  }

  /**
   * Reconnect to a freshly spawned `dsh` child through the configured
   * {@link SessionControllerOptions.reconnectFactory}. Runs under the session-switch
   * lock, refuses while busy/connecting/switching, detaches and closes the old
   * connection (so its late notifications or exit cannot touch the new session), binds
   * the new connection's handlers, refreshes capabilities/model/route from the new
   * initialization, resumes the current session when it has events (or starts a fresh
   * session when empty), and re-runs the profile's session-ready hook. Any failure is
   * surfaced as an error notice/program outcome and returned as `{ ok: false, error }`;
   * the switch lock is always released.
   */
  async reconnect(): Promise<ReconnectResult> {
    if (this.reconnectFactory === undefined) {
      return { ok: false, error: 'reconnect is not configured for this session' }
    }
    if (this.closing) return { ok: false, error: 'session is closing' }
    if (this.state.connecting === true) return { ok: false, error: 'cannot reconnect while connecting' }
    if (this.state.switching || this.switchDepth > 0) {
      return { ok: false, error: 'session switch already in progress' }
    }
    if (this.state.inFlight || this.state.status === 'running') {
      return { ok: false, error: 'cannot reconnect while a turn is running' }
    }
    return await this.withSwitch(async () => {
      const resumeSessionId = this.state.hasEvents === true ? this.state.sessionId : undefined
      const route = this.state.route
      const cwd = this.state.cwd
      const previousConnection = this.connection
      const fail = (error: unknown): ReconnectResult => {
        const raw = error instanceof Error ? error.message : String(error)
        let message = raw
        try {
          message = redactSecrets(raw, environmentSecretValues(dshProcessEnv(previousConnection.profile)))
        } catch { /* fall back to the raw message */ }
        // The old connection has already been closed on every reconnect failure path:
        // remember the controller is disconnected and settle any transient running state
        // so a later retry starts from a clean, not-running snapshot.
        this.childTerminated = true
        this.set({
          status: 'idle',
          inFlight: false,
          stopping: false,
          live: emptyLive(),
          draft: undefined,
          workerProgress: {},
          runStartedAt: undefined,
          streamStartedAt: undefined,
          stepChars: 0,
          streamChars: 0,
        })
        this.addNotice(`reconnect failed: ${message}`, 'err')
        this.set({ programOutcome: { state: 'error', msg: `reconnect failed: ${message}` } })
        return { ok: false, error: message }
      }
      try {
        // Detach before closing: the old connection's exit/close and any queued late
        // notification become no-ops and cannot race the replacement.
        this.detachConnectionHandlers(previousConnection)
        this.cancelApprovals()
        this.cancelQuestions()
        this.resetPermissionCatalog()
        if (!this.closedConnections.has(previousConnection)) {
          this.closedConnections.add(previousConnection)
          try { await previousConnection.close() } catch { /* the old child is going away */ }
        }
        const next = await this.reconnectFactory!()
        if (this.closing) {
          await next.close().catch(() => {})
          return fail(new Error('session closed during reconnect'))
        }
        this.connection = next
        this.childTerminated = false
        this.bindConnectionHandlers(next, ++this.connectionEpoch)
        const facts = this.connectionFacts(next)
        let resumedRoute: ModelRoute | undefined
        if (resumeSessionId !== undefined) {
          try {
            await next.client.request('session/resume', { sessionId: resumeSessionId })
          } catch (error) {
            this.detachConnectionHandlers(next)
            this.closedConnections.add(next)
            await next.close().catch(() => {})
            return fail(error)
          }
          // Match `resumeSession`: the resumed agent's own selection (a user's `/model`
          // override) wins over the fresh connection's default route.
          resumedRoute = await this.readSessionRoute(resumeSessionId, facts.bridgeMethods)
        }
        this.nativeCommands = facts.nativeCommands
        this.profile = facts.profile
        this.resetPermissionCatalog()
        const nextRoute = resumedRoute
          ?? (facts.route.provider.length > 0 && facts.route.model.length > 0 ? facts.route : route)
        const nextCwd = cwd.length > 0 ? cwd : next.profile.cwd
        const basePatch: Partial<SessionState> = {
          profile: next.profile.name,
          dshProfile: next.profile.dshProfile,
          cwd: nextCwd,
          route: nextRoute,
          bridgeMethods: facts.bridgeMethods,
          bridgeProfile: facts.bridgeProfile,
          profileExtension: this.profile,
          status: 'idle',
          inFlight: false,
          stopping: false,
          live: emptyLive(),
          draft: undefined,
          workerProgress: {},
          programOutcome: undefined,
          hint: '',
          contextWindow: undefined,
          pendingApproval: undefined,
          pendingQuestion: undefined,
          restoredDraft: undefined,
          hasEvents: resumeSessionId !== undefined,
        }
        if (resumeSessionId === undefined) {
          // An empty session has nothing to resume: reset to a brand-new id.
          this.cancelApprovals()
          this.cancelQuestions()
          this.resetCaptureAbort()
          this.turnCount = 0
          this.turnCountAuthoritative = true
          this.turnCountUnknownReason = undefined
          this.checkpointSkipNotice = undefined
          this.stepStartedAt = undefined
          this.turnPrompts = []
          this.pendingTurnPrompt = undefined
          this.lastTurnOutcome = undefined
          this.resetQueryCompletionTracking()
          this.unparkQueue()
          this.clearInFlightCommand()
          this.queuedEntries = []
          this.pendingEchoes.clear()
          this.publishPendingEchoes()
          this.set({
            ...basePatch,
            sessionId: randomUUID(),
            title: '',
            items: [this.bannerItem(nextCwd)],
            usage: undefined,
            sessionUsage: undefined,
            permissionPreset: undefined,
            preset: undefined,
            profileState: undefined,
            queuedPrompts: [],
            tokensPerSec: undefined,
            runStartedAt: undefined,
            streamStartedAt: undefined,
            stepChars: 0,
            streamChars: 0,
          })
          this.resetPermissionCycle()
          this.profile.onSessionReset?.(this.profileHost)
        } else {
          this.resetQueryCompletionTracking()
          this.clearInFlightCommand()
          this.set(basePatch)
        }
        this.afterConnectionBound(facts.capabilities)
        this.notifyProfileSessionReady()
        return { ok: true, ...(resumeSessionId === undefined ? {} : { resumedSessionId: resumeSessionId }) }
      } catch (error) {
        return fail(error)
      }
    })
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
    return await this.forkFromSession(this.state.sessionId, name)
  }

  /**
   * Fork an arbitrary stored session by id through `session/fork` and resume the child
   * (the startup `--fork [id|title]` path). The source log is never opened/resumed first;
   * a failed or unsupported fork rejects clearly before any session switch.
   */
  async forkStoredSession(sourceSessionId: string, name?: string): Promise<ForkInfo> {
    const source = typeof sourceSessionId === 'string' ? sourceSessionId.trim() : ''
    if (source.length === 0) throw new TypeError('fork needs a session id')
    if (this.state.inFlight || this.state.status === 'running') {
      this.set({ hint: 'still running' })
      throw new Error('session is still running')
    }
    this.refuseWhileSwitching()
    return await this.forkFromSession(source, name)
  }

  /** Shared `session/fork` + child resume path for `/fork` and startup `--fork`. */
  private async forkFromSession(from: string, name?: string): Promise<ForkInfo> {
    if (!this.state.bridgeMethods.includes(BRIDGE_METHODS.sessionFork)) {
      throw new Error('fork needs the sessionData service in this profile')
    }
    return await this.withSwitch(async () => {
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
      // profile's per-session state and replays the child's log into it — a fork taken
      // before the switch keeps its state if the fork itself fails.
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
      const recorded = saveRewindState(from, this.turnCount, snapshot.tree, undefined, undefined, snapshot.repoRoot)
      if (!recorded.ok) {
        throw new Error(`could not record the pre-rewind state: ${recorded.error ?? 'unknown error'}`)
      }
      snapshotTree = snapshot.tree
      snapshotRepoRoot = snapshot.repoRoot
    }
    const fork = await this.connection.client.request(BRIDGE_METHODS.sessionFork, {
      sessionId: from,
      at,
      origin: 'rewind',
    }) as { sessionId?: unknown }
    const childId = typeof fork?.sessionId === 'string' && fork.sessionId.length > 0 ? fork.sessionId : ''
    if (childId.length === 0) throw new Error('session/fork returned no session id')
    // The checkpoint names the work tree it was captured in: a checkpoint from another
    // worktree of the same repository would resolve (they share the object store) but
    // restore that worktree's files over this one's, so the restore refuses instead.
    const restored = restoreTree && checkpoint !== undefined && snapshotTree !== undefined
      ? await restoreGitTree(cwd, checkpoint.tree, {
          currentTree: snapshotTree,
          ...(checkpoint.repoRoot === undefined ? {} : { expectedRepoRoot: checkpoint.repoRoot }),
        })
      : undefined
    // As with `/fork`, the child is entered through the resume path, which clears the
    // profile's per-session state and replays the restored log into it.
    const info = await this.enterSession(childId)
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
      const childRecorded = saveRewindState(childId, target, snapshotTree, undefined, undefined, snapshotRepoRoot)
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
    // The pre-restore snapshot is recorded before a single file is written: it becomes the
    // entry's `rewind` state, which is what makes a second `/rewind 0` swap back to the
    // state this one displaced. A failed save refuses the restore — nothing is overwritten
    // with no way back.
    const recorded = saveRewindState(from, latest.turn, snapshot.tree, undefined, undefined, snapshot.repoRoot)
    if (!recorded.ok) {
      throw new Error(`could not record the pre-restore state: ${recorded.error ?? 'unknown error'}`)
    }
    const restored = await restoreGitTree(cwd, tree, {
      currentTree: snapshot.tree,
      expectedRepoRoot: verdict.repoRoot,
    })
    const label = latest.rewind === undefined
      ? `turn ${latest.turn}`
      : `the state before the rewind at turn ${latest.turn}`
    if (restored.ok) {
      this.addNotice(`Restored ${label} in ${shortSessionId(from)}`, 'dim')
    } else if (restored.wroteFiles === true) {
      // The restore wrote some paths before failing: the snapshot is kept as the entry's
      // undo state (rolling it back would drop the only record of the displaced state).
      this.addNotice(
        `rewind: the working tree was only partly restored (${restored.error ?? 'unknown error'}) — the state before this attempt is saved as the undo state for turn ${latest.turn}, so /rewind 0 restores it`,
        'err',
      )
    } else {
      // The restore refused before touching the working tree: put back the undo record the
      // entry held before this attempt so a retry restores what it should.
      this.restoreUndoDestination(from, latest.turn, previousRewind)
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
      sessionId, turn, previous.tree, undefined, () => previous.createdAt, previous.repoRoot,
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
    const walk = await walkSessionHistory(
      (method, params) => this.connection.client.request(method, params),
      this.state.sessionId,
    )
    if (walk.error !== undefined) return undefined
    const entries: SessionLogEntry[] = []
    for (const page of walk.pages) {
      for (let offset = 0; offset < page.events.length; offset += 1) {
        const event = page.events[offset] as { type?: unknown; seq?: unknown } | undefined
        entries.push({ event, index: page.start + offset })
      }
    }
    return { entries, ...(walk.total === undefined ? {} : { total: walk.total }) }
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

  async permissionCatalog(): Promise<PermissionCatalogData> {
    return await this.loadPermissionCatalog(false)
  }

  /**
   * Load the permission catalog once per connection. `ignoreInFlight` lets a session seed
   * start its own fetch while an older session's answer is still pending (a slow first
   * catalog request must not hold a fresh /new session's default hostage); every other
   * caller joins the in-flight request.
   */
  private async loadPermissionCatalog(ignoreInFlight: boolean): Promise<PermissionCatalogData> {
    if (this.permissionCatalogCache !== undefined) return this.permissionCatalogCache
    if (!ignoreInFlight && this.permissionCatalogPromise !== undefined) return this.permissionCatalogPromise
    const gen = this.permissionCatalogGen
    const requestSeq = ++this.permissionCatalogRequestSeq
    const request = (async (): Promise<PermissionCatalogData> => {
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
    })()
    const tracked = request.then(
      (catalog) => {
        if (this.permissionCatalogGen === gen && this.permissionCatalogRequestSeq === requestSeq) {
          this.permissionCatalogCache = catalog
        }
        return catalog
      },
    )
    const promise = tracked.finally(() => {
      if (this.permissionCatalogPromise === promise) this.permissionCatalogPromise = undefined
    })
    this.permissionCatalogPromise = promise
    return promise
  }

  /**
   * Switch the current session's permission preset through the bridge's
   * `session/set-permission` verb (works mid-turn, unlike the `/permission` slash command).
   */
  async setPermission(preset: string): Promise<string> {
    if (this.state.connecting) throw new Error('permission switch is unavailable while connecting')
    this.refuseWhileSwitching()
    if (!this.state.bridgeMethods.includes(BRIDGE_METHODS.sessionSetPermission)) {
      throw new Error('session/set-permission is not available in this profile')
    }
    const sessionId = this.state.sessionId
    const result = await this.connection.client.request(BRIDGE_METHODS.sessionSetPermission, {
      sessionId,
      preset,
    }) as { preset?: unknown }
    const applied = typeof result?.preset === 'string' && result.preset.length > 0 ? result.preset : preset
    if (this.state.sessionId === sessionId) this.set({ permissionPreset: applied })
    return applied
  }

  /**
   * Advance to the next permission preset in the cached catalog, wrapping around.
   *
   * Rapid Shift+Tab presses share a promise chain and an optimistic target so two presses in
   * one input chunk advance two steps in order, without either reading the pre-switch state.
   * Returns the applied preset and its display label, or `undefined` when no cycle is
   * possible (connecting, bridge lacks the verb, or fewer than two catalog options).
   */
  async cyclePermission(): Promise<{ preset: string; label: string } | undefined> {
    if (this.state.connecting) return undefined
    if (!this.state.bridgeMethods.includes(BRIDGE_METHODS.sessionSetPermission)) return undefined
    this.refuseWhileSwitching()
    let catalog = this.permissionCatalogCache
    if (catalog === undefined) {
      if (!this.state.bridgeMethods.includes(BRIDGE_METHODS.permissionCatalog)) return undefined
      catalog = await this.permissionCatalog()
      if (this.state.connecting) return undefined
      if (!this.state.bridgeMethods.includes(BRIDGE_METHODS.sessionSetPermission)) return undefined
      this.refuseWhileSwitching()
    }
    const options = catalog.options
    if (options.length < 2) return undefined
    const sessionId = this.state.sessionId
    const optimistic = this.permissionCycleTarget?.sessionId === sessionId
      ? this.permissionCycleTarget.preset
      : undefined
    const current = optimistic ?? this.state.permissionPreset
    let index = options.findIndex(option => option.value === current)
    if (index < 0) {
      // An unknown/custom preset advances from the catalog default when it names one of
      // the offered options; without a usable default the cycle starts at options[0].
      const defaultIndex = catalog.defaultPreset === undefined
        ? -1
        : options.findIndex(option => option.value === catalog.defaultPreset)
      index = defaultIndex
    }
    const next = index >= 0 ? options[(index + 1) % options.length] : options[0]
    if (next === undefined) return undefined
    const targetPreset = next.value
    this.permissionCycleTarget = { sessionId, preset: targetPreset }
    const previous = this.permissionCycleTail
    const run = previous.then(async (): Promise<{ preset: string; label: string } | undefined> => {
      if (this.state.sessionId !== sessionId || this.state.connecting
        || !this.state.bridgeMethods.includes(BRIDGE_METHODS.sessionSetPermission)) {
        if (this.permissionCycleTarget?.sessionId === sessionId) this.permissionCycleTarget = undefined
        return undefined
      }
      try {
        const applied = await this.setPermission(targetPreset)
        if (this.state.sessionId !== sessionId) {
          if (this.permissionCycleTarget?.sessionId === sessionId) this.permissionCycleTarget = undefined
          return undefined
        }
        if (this.permissionCycleTarget?.sessionId === sessionId
          && this.permissionCycleTarget.preset === targetPreset) {
          this.permissionCycleTarget = undefined
        }
        const option = options.find(candidate => candidate.value === applied)
        return {
          preset: applied,
          label: option !== undefined && option.name.length > 0 ? option.name : applied,
        }
      } catch (error) {
        if (this.permissionCycleTarget?.sessionId === sessionId) this.permissionCycleTarget = undefined
        throw error
      }
    })
    this.permissionCycleTail = run.then(() => undefined, () => undefined)
    return run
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
    if (method === BRIDGE_UI_CONTROL_REQUEST) return this.handleUiControlRequest(params)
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
          id: this.nextQuestionId(),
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

  /** Route one generic `dsh-tui/ui-control` reverse RPC safely into the UI handler. */
  private async handleUiControlRequest(params: unknown): Promise<UiControlResponse> {
    if (this.closing || this.uiControlHandler === undefined) {
      return { ok: false, reason: 'ui-not-ready' }
    }
    if (params === null || typeof params !== 'object' || Array.isArray(params)) {
      return { ok: false, reason: 'invalid-input', detail: 'params must be an object' }
    }
    const action = (params as { action?: unknown }).action
    if (action !== 'status' && action !== 'insert') {
      return { ok: false, reason: 'invalid-input', detail: 'action must be "status" or "insert"' }
    }
    const handler = this.uiControlHandler
    try {
      return await handler(params as UiControlRequest)
    } catch (error) {
      return {
        ok: false,
        reason: 'ui-not-ready',
        detail: error instanceof Error ? error.message : String(error),
      }
    }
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
      if (method === BRIDGE_CAPABILITIES_CHANGED_NOTIFICATION) {
        this.onCapabilitiesChanged(p)
        return
      }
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
        this.markHasEvents()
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
    this.markHasEvents()
    const data = (event.data ?? {}) as Record<string, any>
    const time = typeof event.time === 'number' ? event.time : Date.now()
    // The active profile folds every raw session event into its own state first (its
    // own projections and live subagent lanes); nothing below knows about those
    // projections.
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
          ...(data.meta === undefined ? {} : { meta: data.meta }),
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
        this.clearInFlightCommand()
        // A turn that died with prompts queued parks the queue for good: the user has to
        // re-queue, pop or clear it before another completed turn may drain anything.
        if (outcome !== 'completed' && (this.state.queuedPrompts?.length ?? 0) > 0) this.parkQueueForFailedTurn()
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
        if (this.inFlightCommand !== undefined) this.inFlightCommand.failed = true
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
    this.resetPermissionCatalog()
    // A switch still in flight has no session left to finish against: release the lock.
    this.switchDepth = 0
    this.switchingAway = false
    // Pending follow-ups have no turn left to follow: drop them with the session.
    this.lastTurnOutcome = undefined
    this.resetQueryCompletionTracking()
    this.unparkQueue()
    this.pendingTurnPrompt = undefined
    // Prompts queued while the shell was still connecting never reached a session: drop
    // them with it (their echoes go with `abandonPendingEchoes` below).
    this.connectingQueue = []
    this.startupTask = undefined
    this.queuedEntries = []
    this.clearInFlightCommand()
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
