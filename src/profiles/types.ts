/**
 * The profile seam: everything a profile (DST or Flare) contributes to the TUI core.
 *
 * The core (`src/ui/`, `src/core/`, `src/bridge/`) knows nothing about Flare tool
 * names, `/btw`, worker lanes or `flare/*` RPC methods: those live in a profile
 * module under `src/profiles/<id>/` and reach the core through this interface.
 * Every hook is optional — a profile that contributes nothing (the plain DST
 * profile) is a valid extension with just an id.
 *
 * Types only: importing this file pulls in no runtime code.
 */
import type { CommandSpec } from '../core/commands.js'
import type {
  ApprovalOutcome, Item, PendingApproval, SessionState, ToolCallItem, ToolResultItem, WorkerProgress,
} from '../core/session.js'
import type { ClickTarget, FoldOverrides, RenderedLine, Span } from '../ui/text.js'
import type { Palette, TurnRail } from '../ui/theme.js'

/** Notice styles the core accepts for transcript notices. */
export type NoticeStyle = 'dim' | 'warn' | 'err'

export type { ToolCallItem, ToolResultItem } from '../core/session.js'

/**
 * What a session render is given: the terminal width, the folding/thinking settings and
 * the active profile (with that profile's own opaque per-session state).
 *
 * Declared here rather than in `src/ui/lines.ts` because the seam is what consumes it —
 * a profile's renderers take it as their context — and importing it from the UI would
 * make the seam and the renderer depend on each other. `src/ui/lines.ts` re-exports it.
 */
export interface LogContext {
  width: number
  thinking: 'titles' | 'full' | 'off'
  expanded: boolean
  palette: Palette
  /** The active profile extension: owns lanes, custom items and tool summaries. */
  profile?: ProfileExtension
  /**
   * The active profile's own per-session state (DST's plan mode, goal, todos and live
   * subagent lanes). Passed through untouched: the core has no idea what is in it.
   */
  profileState?: unknown
  /**
   * The session's working directory: relative file references render as clickable
   * `file://` hyperlinks against it (`src/ui/App.tsx:42`).
   */
  cwd?: string
  /**
   * Wall-clock milliseconds for this render (`Date.now()`), read by the active-lane
   * renderers to animate a running spinner and show live elapsed time while a worker or
   * subagent waits on a tool call. Absent on renders that do not care about the clock.
   */
  now?: number
  /**
   * The turn rail every row's spine is drawn through (`railOf(ctx)` falls back to the
   * FreeHand rail). A theme selects it alongside the palette, so no renderer hardcodes a
   * spine string of its own.
   */
  readonly rail?: TurnRail
  /** Render a compact local `HH:MM` label on each user turn's first band row. */
  timestamps?: boolean
  /**
   * Test seam for the local clock label formatter: given a finite epoch timestamp,
   * returns `HH:MM` (or `undefined`). Defaults to the core's local-time formatter.
   */
  formatTimestamp?: (epochMs: number) => string | undefined
}

/**
 * The controller surface a profile hook may use (`handleCommand`, `onEscape`,
 * `handleApprovalChoice`). Structurally the methods of `SessionController` a profile is
 * allowed to call, named here so the seam declares its own contract instead of importing
 * the controller — which imports the profile registry, which imports the profiles.
 */
export interface ProfileController {
  /** The session-state surface a profile's notification handler may use. */
  readonly profileHost: ProfileNotificationHost
  /** The current session state (read-only use). */
  getSnapshot(): SessionState
  /** Answer the approval request on screen (`id` selects a specific queued request). */
  answerApproval(outcome: ApprovalOutcome, id?: string): void
  /** Append an info card to the transcript. */
  addInfo(lines: Span[][] | string[]): void
  /** Open the core's picker with a profile's own rows (e.g. a profile's server list). */
  openPicker?(spec: ProfilePickerSpec): void
  /**
   * Open the core's generic read-only panelled overlay (e.g. a profile's task/report
   * viewer). The core owns the chrome, keyboard navigation, reload and modal guards; the
   * profile only renders the tab bodies.
   */
  openOverlay?(spec: ProfileOverlaySpec): void
  /**
   * Submit a native DSH slash command from a profile command (e.g. `/timeline @plan.json`),
   * keeping the user's raw input as the transcript display text. Refuses while busy.
   */
  submitNative?(command: string, raw: string): Promise<void> | void
  /** Flash a transient footer hint (`seconds` falls back to the core's own duration). */
  flash?(text: string, seconds?: number): void
}

/** One tool call with its optional result and live progress, as the renderer sees it. */
export interface ToolEntry {
  call: ToolCallItem
  result?: ToolResultItem
  progress?: WorkerProgress
}

/** Rendering context shared by the transcript renderers (the core's `LogContext`). */
export type ToolRenderContext = LogContext
export type ItemRenderContext = LogContext & {
  /** Whether this item sits inside an open agent turn (carries the main ` │` rail). */
  readonly inTurn?: boolean
}

/**
 * The core surface a profile's notification handler may use. The controller owns
 * session state; a profile never touches it directly.
 */
export interface ProfileNotificationHost {
  /** Live session state (read-only use). */
  readonly state: SessionState
  /** Replace part of the session state (the controller notifies its subscribers). */
  set(patch: Partial<SessionState>): void
  /** Add a transcript notice. */
  addNotice(text: string, style?: NoticeStyle): void
  /** Append a transcript item. */
  append(item: Item): void
  /** Allocate the next transcript item id. */
  nextItemId(): number
  /** Bridge RPC against the current connection. */
  request(method: string, params?: unknown): Promise<unknown>
}

/** What the activity line should show for this profile's own state. */
export interface ActivityStatus {
  /** The "what is it doing" phrase (shimmered by the core). */
  doing: string
  /** Trailing clock/keys, e.g. `['12s', 'esc to cancel']`. */
  parts?: string[]
}

/** Extra approval-modal content a profile contributes for one pending request. */
export interface ApprovalCustomization {
  /** Replacement title (e.g. `flare worker shell command`); the core adds `Allow …?`. */
  title?: string
  /** Replacement subtitle (defaults to the request's reason). */
  subtitle?: string
  /**
   * Prominent lines drawn under the subtitle — the exact command or file path being
   * approved, so the user never has to read it out of a wall of prose. Rendered behind a
   * ` │ ` rail and capped at four rows.
   */
  preview?: Span[][]
  /** Extra choices appended after `Allow once` and before `Reject`. */
  extraChoices?: ApprovalChoice[]
}

/**
 * One selectable row a profile contributes to the approval modal. Structurally the core's
 * `PickerRow` (`src/ui/chrome.ts`), named here so the seam declares its own shape instead
 * of importing the chrome module (which imports this one).
 */
export interface ApprovalChoice {
  label: string
  detail?: string
  value: string
}

/**
 * A picker a profile asks the core to open in place of its own `/config`, `/model` etc.:
 * the core renders and navigates the rows, and hands the chosen `value` back through
 * `onSelect` — so a profile keeps ownership of its data while the core owns the chrome.
 */
export interface ProfilePickerSpec {
  title: string
  subtitle?: string
  rows: ApprovalChoice[]
  /** Whether typing filters the rows (default true). */
  filterable?: boolean
  /** Called with the chosen row's `value`; the picker is closed first. */
  onSelect: (value: string) => void | Promise<void>
}

/** One tab of a profile-owned read-only overlay (rendered by the core's overlay chrome). */
export interface ProfileOverlayTab {
  id: string
  label: string
  /** Render the tab body at the current terminal width; each row must be single-line. */
  render(width: number): RenderedLine[]
}

/** Normalized key descriptor handed to a profile overlay's optional `onKey` hook. */
export interface ProfileOverlayKey {
  /** Raw input chunk delivered by the terminal (possibly empty for named keys). */
  chunk: string
  up: boolean
  down: boolean
  left: boolean
  right: boolean
  pageUp: boolean
  pageDown: boolean
  home: boolean
  end: boolean
  tab: boolean
  shiftTab: boolean
  enter: boolean
  escape: boolean
  backspace: boolean
  delete: boolean
  ctrl: boolean
  meta: boolean
  shift: boolean
}

/**
 * Outcome of a profile overlay's `onKey` hook: unhandled keys fall through to the core's
 * generic overlay navigation; handled keys may close the overlay or return an updated
 * spec/tab/scroll.
 */
export type ProfileOverlayKeyResult =
  | { handled: false }
  | {
    handled: true
    spec?: ProfileOverlaySpec
    tabIndex?: number
    scroll?: number
    close?: boolean
  }

/**
 * A read-only, tabbed overlay a profile asks the core to display (for `/timeline` and
 * similar viewers). `reload` is invoked by `r`; the core guards stale/closed replies and
 * clamps the scroll offset to the refreshed content.
 */
export interface ProfileOverlaySpec {
  title: string
  tabs: readonly ProfileOverlayTab[]
  reload?: () => Promise<ProfileOverlaySpec | undefined> | ProfileOverlaySpec | undefined
  /** Optional key hook receiving normalized keys before generic overlay navigation. */
  onKey?: (
    key: ProfileOverlayKey,
    ctx: { tabIndex: number; scroll: number; viewportRows: number },
  ) => ProfileOverlayKeyResult | Promise<ProfileOverlayKeyResult>
  /** Optional paste hook receiving bracketed-paste text while the overlay owns input. */
  onPaste?: (
    text: string,
    ctx: { tabIndex: number; scroll: number; viewportRows: number },
  ) => ProfileOverlayKeyResult | Promise<ProfileOverlayKeyResult>
  /** Optional auto-refresh interval in ms, clamped to 500..10_000 by the core. */
  autoRefreshMs?: number
  /** Optional extra footer hint tokens merged before the closing hint and width-clamped. */
  footerHints?: readonly string[]
  /** Optional initial tab index used when the overlay opens (clamped; default 0). */
  initialTabIndex?: number
  /** Optional lifecycle callback invoked when the overlay closes or the session switches. */
  onClose?: () => void
}

/**
 * One structured event a profile contributes to `dst exec --output-format ndjson`.
 *
 * The shape is plain JSON (`type` plus snake_case fields matching the profile's own bridge
 * payload); the core exec runner adds `version`, redacts secrets, caps fields and encodes
 * the line, so a profile only decides what its own events mean.
 */
export interface ExecProfileEvent {
  /** Event type in snake_case, e.g. `fork_started`, `worker_tool_call`, `subagent_started`. */
  type: string
  [key: string]: unknown
}

/**
 * Per-run translator for one profile's live progress streams in `dst exec`.
 *
 * The core exec runner knows no profile's notification names or payload shapes: it asks the
 * active profile to translate them. A translator is created once per exec run (the caller
 * creates it with {@link ProfileExtension.createExecEvents}) so it can keep the small amount
 * of per-run state matching a completion to the call that started it — a Flare worker's
 * `tool/result` closing the `fork_started` its progress opened, a subagent's tool-end
 * closing its `subagent_tool_call`.
 */
export interface ExecEventTranslator {
  /**
   * Translate one profile bridge notification. Returns the events it maps to, `[]` for a
   * notification of this profile that emits nothing, or `undefined` when the notification
   * is not this profile's at all.
   */
  notification?(method: string, params: Record<string, any>): ExecProfileEvent[] | undefined
  /**
   * Translate one session event the profile cares about (a worker tool result closing its
   * fork, …). Returns `undefined` when the event produces nothing.
   */
  sessionEvent?(event: { type?: string; data?: Record<string, any> }): ExecProfileEvent[] | undefined
}

/**
 * What a profile's Esc handler reports back: returning an object means the key was
 * consumed (the core must not fall through to stopping the turn or quitting), with an
 * optional `flash` for the footer hint.
 */
export interface EscapeResult {
  /** Footer flash text shown when the key was consumed (e.g. `btw cancelled`). */
  flash?: string
}

/**
 * A profile's contribution to the TUI. All hooks are optional; the core falls back
 * to its own generic behaviour when a hook is absent or returns `undefined`/`false`.
 */
export interface ProfileExtension {
  /** Stable profile id: `'flare'` or `'dst'`. */
  readonly id: string
  /** Extra profile-owned slash commands (local kind). */
  readonly commands?: readonly CommandSpec[]
  /**
   * Commands known only at runtime for this session (for example backend-provided
   * skills). They appear in the `/` menu beside the static commands, while submitting
   * one still goes through the normal prompt path rather than local command dispatch.
   */
  dynamicCommands?(state: SessionState): readonly CommandSpec[]
  /**
   * Called once the current session is ready for profile-owned reads (initial attach,
   * `/new`, resume, fork or rewind). A rejected promise or thrown error is ignored so a
   * failed background read never disturbs startup.
   */
  onSessionReady?(state: SessionState, host: ProfileNotificationHost): Promise<void> | void
  /** Replacements for the core shortcut grid entries, keyed by the key label. */
  readonly shortcutOverrides?: Readonly<Record<string, string>>
  /** Extra shortcut rows appended to the core grid. */
  readonly extraShortcuts?: ReadonlyArray<[string, string]>
  readonly chrome?: {
    /** Input placeholder while a turn runs (core default: `'Steer the active turn'`). */
    busyPlaceholder?(state: SessionState): string | undefined
    /** Activity-line phrase for this profile's own busy state (e.g. a `/btw` card). */
    activityStatus?(state: SessionState, runningTool: ToolCallItem | undefined, nowMs: number): ActivityStatus | undefined
    /** Extra footer spans (badges) drawn after the profile badge. */
    footerBadges?(state: SessionState, width: number): Span[]
    /**
     * Extra rows pinned above the composer's queue strip (a profile's own dock).
     *
     * Return `[]` when nothing should show: an empty dock costs no rows. Every row
     * must be a single screen row no wider than `width`; the core clamps it through
     * `safeRows` and budgets the rows into the frame geometry for both fullscreen and
     * inline modes. The dock is only requested while no panel, picker, overlay or
     * short-terminal guard is active.
     */
    dockLines?(state: SessionState, width: number): RenderedLine[]
    /**
     * Omit the `● …` main activity row above the composer entirely (default `false`).
     *
     * A profile whose transcript already carries its own live activity (the Flare worker
     * lanes draw their own spinner, elapsed time and thinking preview) does not need a
     * second, redundant activity line: the one row it would occupy goes back to the
     * transcript in both fullscreen and inline modes, and the footer's `Working… Ns ·
     * Esc abort` status still reports the turn.
     */
    hideActivityLine?: boolean
  }
  readonly approval?: {
    /** Customize the approval modal for one pending request. */
    customizeApproval?(approval: PendingApproval, state: SessionState): ApprovalCustomization | undefined
    /**
     * Handle a profile-specific approval choice (e.g. `allowed-session`).
     * Return true when the choice was consumed.
     *
     * `approvalId` names the request the modal painted when the choice was made: a hook
     * that awaits the bridge must answer exactly that request, and answer nothing when it
     * has been replaced or settled meanwhile (Round-4 T01).
     */
    handleApprovalChoice?(value: string, controller: ProfileController, approvalId?: string): Promise<boolean> | boolean
  }
  readonly tools?: {
    /** Whether calls to this tool render as a profile lane (instead of a tool card). */
    isLaneTool?(name: string): boolean
    /** Argument summary override for a tool name, given the parsed arguments. */
    toolArgSummary?(name: string, args: Record<string, unknown>): string | undefined
    /** Whether a successful tool result should be treated as a failure. */
    isToolResultFailure?(name: string, output: string): boolean
    /** Extra added/removed line counts for a tool result (beyond its file diffs). */
    extraDiffCounts?(name: string, output: string): { added: number; removed: number } | undefined
    /** Replacement status text for a tool result (e.g. `worker failed`). */
    statusText?(result: ToolResultItem): string | undefined
    /** Render a lane tool call (header + rows); `undefined` falls back to the core card. */
    renderToolLane?(entry: ToolEntry, ctx: ToolRenderContext, folds: FoldOverrides): RenderedLine[] | undefined
    /** Render a finished tool result's body in a tool group; `undefined` falls back to raw output. */
    renderToolResult?(entry: ToolEntry, ctx: ToolRenderContext, open: boolean, target: ClickTarget): RenderedLine[] | undefined
  }
  readonly items?: {
    /** Whether this item can still change in place (inline mode keeps it out of `<Static>`). */
    isLiveItem?(item: Item): boolean
    /** Render a profile-owned transcript item; `undefined` falls back to the core renderer. */
    renderCustomItem?(item: Item, ctx: ItemRenderContext, folds?: FoldOverrides): RenderedLine[] | undefined
  }
  /**
   * Extra Markdown appended to one tool call's section in an exported conversation
   * (`/export`) — e.g. a profile's own worker trace, which the core cannot know about.
   * Return `undefined` (or an empty string) to add nothing.
   */
  exportToolDetails?(call: ToolCallItem, result: ToolResultItem | undefined, state: SessionState): string | undefined
  /**
   * Markdown for a profile-owned transcript item (one the core does not render itself) in
   * an exported conversation. Return `undefined` to skip the item.
   */
  exportCustomItem?(item: Item, state: SessionState): string | undefined
  /** Handle a profile-owned slash command (`name` includes the leading `/`). */
  handleCommand?(name: string, raw: string, args: string, controller: ProfileController): Promise<boolean> | boolean
  /**
   * Handle Esc / Ctrl+C; return an {@link EscapeResult} (even `{}`) when the profile
   * consumed the key — e.g. a `/btw` card is running or cancelling, so the core must
   * not fall through to stopping the turn or quitting — or `undefined` to let the core
   * handle it.
   */
  onEscape?(state: SessionState, controller: ProfileController): Promise<EscapeResult | undefined> | EscapeResult | undefined
  /**
   * Give the profile a chance to consume an Esc while the main turn is busy before the
   * core stops the whole turn: e.g. interrupt only the active profile tool while keeping
   * its workspace alive for the next step. Return an {@link EscapeResult} when the key was
   * consumed (with an optional flash), or `undefined` to fall through to the core's full
   * `controller.cancel()` (a second Esc, a turn with no active tool, or a profile without
   * a staged interrupt). Core vocabulary only: no profile-specific names.
   */
  interruptActiveTool?(state: SessionState, controller: ProfileController): Promise<EscapeResult | undefined> | EscapeResult | undefined
  /** Whether the activity animation must run even though no main turn is busy. */
  isActivityAnimating?(state: SessionState): boolean
  /** Handle a bridge notification; return true when the profile consumed it. */
  onNotification?(method: string, params: Record<string, any>, host: ProfileNotificationHost): boolean
  /**
   * Fold one raw session event into the profile's own per-session state
   * (`SessionState.profileState`) — e.g. DST's plan mode, active goal, todo list and
   * live subagent lanes. Called for every live event, and again with
   * `{ replaying: true }` for the raw log of a resumed, forked or rewound session, so a
   * resumed session shows what the live one did.
   */
  onSessionEvent?(event: { type?: string; data?: Record<string, any> }, host: ProfileNotificationHost, options?: { replaying?: boolean }): void
  /**
   * Drop the profile's per-session projections: the session that produced them is gone
   * (`/new`, resume, fork, rewind). The controller has already cleared
   * `profileState`; a profile that keeps state elsewhere clears it here.
   */
  onSessionReset?(host: ProfileNotificationHost): void
  /**
   * Build the per-run translator `dst exec --output-format ndjson` uses to map this
   * profile's own progress streams into structured events. Absent for a profile with no
   * nested progress to report.
   */
  createExecEvents?(): ExecEventTranslator
}
