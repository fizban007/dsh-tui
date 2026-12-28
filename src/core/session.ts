/**
 * The pure session-data types: what a session's transcript and state are made of.
 *
 * They live in `src/core/` rather than in `src/ui/controller.ts` because the renderer
 * (`src/ui/lines.ts`, `src/ui/chrome.ts`), the replayer (`src/core/replay.ts`), the profile
 * seam (`src/profiles/types.ts`) and both profiles all read them — importing them from the
 * controller made `core/replay -> ui/controller -> core/replay` and
 * `profiles/* -> ui/controller -> profiles/*` cycles. Nothing here imports from `src/ui/`
 * or `src/profiles/`, so the module is the bottom of the session graph.
 *
 * `SessionState.profileExtension` is generic so the profile seam can narrow it to
 * `ProfileExtension` without this module importing the seam: a bare `SessionState` types it
 * as `unknown`, and consumers that need the profile cast it once.
 */
import type { ModelRoute } from '../types.js'
import type { ImageMediaType } from './images.js'
import type { ProgramTurnOutcome } from './programStatus.js'
import type { FileDiff } from './tools.js'

/** One stored session as `session/list` reports it (declared in `src/types.ts`). */
export type { SessionSummary } from '../types.js'

/** How the user (or the host) answered one approval request. */
export type ApprovalOutcome = 'allowed-once' | 'rejected' | 'cancelled'

/** How much of a reasoning block the transcript shows. */
export type ThinkingMode = 'titles' | 'full' | 'off'

/** Whether a session is idle or has a turn running. */
export type SessionStatus = 'idle' | 'running'

/**
 * One styled run of text inside an `info` item's lines. Structurally identical to the UI's
 * `Span` (`src/ui/text.ts`); declared here so `Item` can live in `core/` without importing
 * the UI layer, and assignable to and from `Span` in both directions.
 */
export interface SessionSpan {
  text: string
  color?: string
  bg?: string
  bold?: boolean
  dim?: boolean
  italic?: boolean
  underline?: boolean
  inverse?: boolean
  strikethrough?: boolean
}

/** Image metadata carried by a rendered user turn (no base64 payload). */
export interface UserImageMeta {
  /** Composer pill id (`[Image #N]`) or the block's 1-based order on replay. */
  id: number
  mediaType: ImageMediaType
  bytes: number
  label?: string
}

/** One entry of the transcript: everything the session has shown so far. */
export type Item =
  | { id: number; kind: 'banner'; profile: string; dshProfile?: string; model: string; effort?: string; provider: string; cwd: string; version: string; dshVersion?: string }
  | { id: number; kind: 'user'; text: string; images?: readonly UserImageMeta[]; startedAt?: number; createdAt?: number }
  | { id: number; kind: 'command'; text: string }
  | { id: number; kind: 'info'; lines: SessionSpan[][] }
  | { id: number; kind: 'assistant'; text: string }
  | { id: number; kind: 'reasoning'; title: string; body: string; text: string }
  | { id: number; kind: 'tool-call'; callId: string; name: string; args: string; startedAt: number }
  | { id: number; kind: 'tool-result'; callId: string; name: string; status: 'ok' | 'error'; output: string; diffs?: FileDiff[]; durationMs?: number; errorText?: string; meta?: unknown }
  | { id: number; kind: 'turn-end'; outcome: string; reason?: string; durationMs?: number }
  | { id: number; kind: 'notice'; text: string; style: 'dim' | 'warn' | 'err' }
  | { id: number; kind: 'btw'; btwId: string; question: string; status: 'running' | 'cancelling' | 'done' | 'error' | 'cancelled'; steps: string[]; startedAt: number; output?: string; shellOutput?: string[]; durationMs?: number }
  | { id: number; kind: 'shell'; command: string; cwd: string; status: 'running' | 'done' | 'error' | 'cancelled'; output: string; exitCode?: number | null; signal?: string | null; truncated?: boolean; durationMs?: number; startedAt: number; error?: string }

/** One `tool-call` transcript item, as a renderer or a profile lane sees it. */
export type ToolCallItem = Extract<Item, { kind: 'tool-call' }>

/** One user prompt transcript item. */
export type UserItem = Extract<Item, { kind: 'user' }>

/** One local `!<command>` shell transcript item (`src/core/shell.ts` runs the command). */
export type ShellItem = Extract<Item, { kind: 'shell' }>

/** One `tool-result` transcript item. */
export type ToolResultItem = Extract<Item, { kind: 'tool-result' }>

export interface LiveTool { id?: string; name: string; args: string }
export interface LiveState { reasoning: string; text: string; tools: Record<number, LiveTool> }

export interface Usage {
  inputTokens?: number
  outputTokens?: number
  cacheReadTokens?: number
  totalTokens?: number
}

/**
 * Cumulative token usage for one whole session: one entry per settled model request.
 *
 * `freshInputTokens` is prompt text the server had to process, `cacheReadTokens` is the
 * prefix it reused from the KV cache — their sum per request is the context size.
 * Seeded from a resumed session's log and reset with the session itself.
 */
export interface SessionUsage {
  requests: number
  freshInputTokens: number
  cacheReadTokens: number
  outputTokens: number
}

export interface PendingApproval {
  /**
   * Opaque controller-lifetime token for this request: monotonic and never reused, and never
   * derived from the provider's `callId` (which rides in {@link callId}).
   *
   * A provider may reuse a `callId` for a later request (`callId: 'a'` again after a cancel
   * or a new session), so an identity built from it let a delayed grant for the earlier
   * request settle the later one (Round-5 U03). Every answer path — the modal, a profile's
   * asynchronous `handleApprovalChoice`, a mouse click — names this token, and a token whose
   * request has settled is a no-op.
   */
  id: string
  /** The session the request is for (the host sends it); undefined on older servers. */
  sessionId?: string
  /** The tool call the request belongs to, when the host sent one. */
  callId?: string
  toolName: string
  reason?: string
  /**
   * Structured action metadata the producer attached to the request, when the host forwarded
   * it (profile-defined shape). `reason` stays the human-readable text; a profile that needs
   * exact fields (a command, its working directory, whether it was capped) reads them here.
   */
  action?: Record<string, unknown>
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
  /**
   * The worker's own monotonic id of the call this row started (`phase: 'tool'`), matched by
   * the `phase: 'tool-done'` event that reports how the call ended. Absent on nudges and
   * on rows of workers that do not report one.
   */
  toolId?: number
  /** How long the call took, once the worker reported its end (`phase: 'tool-done'`). */
  durationMs?: number
  /** Exit status of a `shell` call, once it finished. */
  exitCode?: number
  /** Whether the finished call reported an error (`isError` on the tool result). */
  isError?: boolean
  /** Wall-clock start of the call (`phase: 'tool'`), so a pending row can show elapsed time. */
  startedAt?: number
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
  /**
   * Whether the worker is reasoning right now. A worker starts and ends its thinking
   * phase explicitly (first reasoning delta, then a tool call, a tool result, a worker
   * exit or a cancellation), so a lane renders a live preview only while this is true.
   */
  thinking?: boolean
  /**
   * The last known trailing window of the worker's reasoning (bounded to a fixed number of
   * code points, replaced on each snapshot rather than appended) for a thinking preview.
   * Unlike {@link thinking} it outlives the thinking phase: it keeps the run's newest
   * thought so a fixed-height preview still has something to show while the worker
   * executes a tool call, and it is absent until the worker has reasoned at all.
   */
  reasoningTail?: string
  /**
   * How many activities were ever appended to {@link roll}, including the ones the bounded
   * ring has since trimmed, so a lane can count the rows it is eliding (`… N earlier row(s)`).
   * Absent on workers whose stream never reported one.
   */
  rollTotal?: number
  /**
   * Whether the worker runs inside an overlayfs edit workspace (`modify`): its writes land
   * in an overlay that is applied to the repository when the worker finishes. Set by the
   * worker's first progress event and kept for the run.
   */
  overlayfs?: boolean
  /** Wall-clock start of the worker run (`phase: 'start'`), kept for the run. */
  startedAt?: number
  /**
   * Wall-clock start of the tool call now executing (`phase: 'tool'`), so a running lane
   * shows live elapsed time while the call is in flight without waiting for its end.
   */
  toolStartedAt?: number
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
  /**
   * Opaque controller-lifetime token for this request, analogous to
   * {@link PendingApproval.id}: terminal notifications deduplicate on it so re-renders
   * never fire twice for the same ask-user modal.
   */
  id?: string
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
  /**
   * The rewind left the working tree alone on purpose — either asked to
   * (`restoreTree: false`) or because the directory is not a git work tree, where a
   * checkpoint can exist at all. Absent when a tree restore was attempted, so an
   * attempted restore that failed (`treeRestored: false`) is never mistaken for this.
   */
  conversationOnly?: boolean
  /** Number of files written from the tree, when it was restored. */
  restoredFiles?: number
  /** Number of files removed (created after the target turn), when it was restored. */
  removedFiles?: number
}

/**
 * One completed turn as a rewind destination, newest first: what the double-Esc rewind
 * picker lists. `turnsBack` is the argument `rewindSession` takes, `hasCheckpoint` says
 * whether the working tree can be put back to that boundary too.
 */
export interface RewindTarget {
  turnsBack: number
  turn: number
  /** The prompt that started the turn (empty when the turn had no user message). */
  text: string
  hasCheckpoint: boolean
}

/**
 * One session's conversation state. `P` is the active profile extension's type: the
 * controller instantiates it with `ProfileExtension`, while a caller that only reads the
 * session transcript (the renderer, the replayer, a profile) sees it as `unknown` and casts
 * where it needs the profile — which is what keeps this module free of the profile seam.
 */
export interface SessionState<P = unknown> {
  sessionId: string
  profile: string
  dshProfile: string
  cwd: string
  title: string
  route: ModelRoute
  preset?: string
  status: SessionStatus
  inFlight: boolean
  /**
   * True while a session switch (`/new`, resume, fork, rewind) is still doing its async
   * work — closing the old session, forking, restoring the working tree, replaying the
   * history. While it is set, prompts and config writes are refused: a turn typed during
   * a rewind would otherwise be sent against a tree that is mid-restore, and one typed
   * during a resume against a session that is being closed.
   */
  switching: boolean
  /**
   * True while the interactive shell is up before `connect()` has resolved (v0.6.2
   * Pass 2 P4): `state.profile`, `state.dshProfile` and `state.cwd` already name the
   * profile being connected to, the composer is editable, and a prompt or slash command submitted
   * now is queued and dispatched once the connection attaches (after any startup
   * resume/continue). Absent (or false) once the connection is live.
   */
  connecting?: boolean
  items: Item[]
  /**
   * Transcript ids of optimistic `user` echoes of prompts (or steers) that are still waiting
   * on the predecessor turn's checkpoint capture and have not reached dsh yet (Round-4 T17).
   *
   * Such an echo can still vanish: a `cancel()` — or a session switch, fork or `/rewind` —
   * invalidates its admission and removes the item from {@link items} again, so it must
   * never be committed to an append-only renderer like Ink's `<Static>`, which prints a row
   * once and cannot take it back. {@link mutableTailStart} keeps every item named here in
   * the live tail; an id leaves this list the moment its prompt is dispatched or dropped.
   */
  pendingEchoIds?: readonly number[]
  live: LiveState
  /** Parent tool-call id -> latest progress from its running flare worker. */
  workerProgress?: Record<string, WorkerProgress>
  /**
   * The active profile's own per-session state, owned entirely by the profile (its
   * plan mode, goal, checklist and live subagent lanes). The core never reads its
   * shape: it only clears it when the session is replaced and tracks its identity in
   * the render cache.
   */
  profileState?: unknown
  /** Live main-thread text/reasoning preview from the flare adapter before official chunks. */
  draft?: TrunkDraft
  /** OSC 7501 status left behind after a turn stops (done/error/idle/blocked). */
  programOutcome?: ProgramTurnOutcome | null
  hint: string
  usage?: Usage
  /** Cumulative usage over every settled request of this session (seeded on resume). */
  sessionUsage?: SessionUsage
  pendingApproval?: PendingApproval
  pendingQuestion?: PendingQuestion
  permissionPreset?: string
  thinking: ThinkingMode
  bridgeMethods: string[]
  /**
   * Opaque, profile-owned facts the bridge advertised in its `initialize` capabilities
   * (`capabilities.dshTui.profile`). The core stores the bag untouched and never interprets
   * it: only the active profile reads its meaning (e.g. whether unsafe auto-approval is
   * configured, so the footer can show it). It describes the connection, so it survives
   * session resets; absent when the bridge reports none.
   */
  bridgeProfile?: Record<string, unknown>
  /**
   * Whether this session has produced or replayed any events. `true` for a session with
   * conversation history or an admitted turn; `false` for a brand-new empty session.
   * Used by the reconnect seam to decide whether to resume the current session id or
   * start a fresh one.
   */
  hasEvents?: boolean
  /**
   * The active profile extension (`flare` or `dst`), resolved once for the connection.
   * Stable for the session's lifetime; the core reads it to decide what a profile owns.
   */
  profileExtension?: P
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
  /**
   * Follow-up prompts queued while a turn was running (Tab in the composer). The head is
   * submitted automatically once a completed turn settles; after an interrupted or failed
   * turn the queue stays parked until the user pops (`↑`) or clears (`Esc`) it.
   */
  queuedPrompts?: readonly string[]
  /**
   * An unsent prompt handed back to the composer (v0.6.4 H03): the prompt was typed while
   * the shell was connecting and the startup `--resume`/`-c` did not select a session, so
   * nothing was dispatched onto a fresh session the user never chose. The composer adopts
   * the text into the draft once (when its own draft is empty) and clears the field; the
   * prompt reaches dsh only when the user submits it explicitly.
   */
  restoredDraft?: string
}
