/**
 * The profile-agnostic half of the bridge contract: the protocol version both sides
 * advertise, the always-on stream notification, and the names of the core verbs the TUI
 * calls.
 *
 * It lives in `src/core/` so the three sides that must agree — the bridge's capability
 * advertisement (`src/bridge/capabilities.ts`) and request router (`src/bridge/plugin.ts`),
 * and the TUI client (`src/ui/controller.ts`) — read one definition instead of each
 * carrying its own copy of the version number and the verb names.
 *
 * Most profile-owned verbs (a provider's own methods and progress streams) live with
 * their profile (`src/bridge/flare.ts`, `src/bridge/dst.ts`) and are advertised only
 * when that profile's service is mounted. The DST jobs and subagent-control verbs are
 * named here too because the DST profile's command gate (`requires`) and the bridge's
 * capability table must spell them the same way.
 */

/** Protocol version advertised under `capabilities.dshTui.version`. */
export const BRIDGE_PROTOCOL_VERSION = 1

/**
 * The notification channel that is always present: the bridge taps the `llm/stream`
 * waterfall and relays every chunk for a session, so no optional service gates it.
 */
export const BRIDGE_STREAM_NOTIFICATION = 'dsh-tui/stream'

/**
 * The live capability-refresh channel: emitted after a plugin/bundle change applies
 * (or an external profile reload settles) with the fresh `dshTui` capabilities
 * payload plus the current native-command set, so the attached TUI can update its
 * slash-command gates and profile state without restarting.
 */
export const BRIDGE_CAPABILITIES_CHANGED_NOTIFICATION = 'dsh-tui/capabilities-changed'

/**
 * Live read-only timeline summary stream: emitted by the bridge from the `timeline`
 * session projection when the optional `@deepseek-ai/dsh-timeline` plugin is mounted.
 * Each payload carries `{ sessionId, seq, ...TimelineSummary }`; the TUI updates its
 * compact progress strip and timeline tool cards without replaying raw tree records.
 */
export const BRIDGE_TIMELINE_NOTIFICATION = 'dsh-tui/timeline'

/**
 * The generic reverse-RPC method a bridge uses to ask the attached interactive TUI for
 * status or to insert text into its composer. The bridge only offers its `tuiControl`
 * Cordis service to clients that opt in with `capabilities.uiControl: true` during
 * `initialize`; headless controllers never see it.
 */
export const BRIDGE_UI_CONTROL_REQUEST = 'dsh-tui/ui-control'

/** UTF-8 byte cap for text carried by one `dsh-tui/ui-control` insert request. */
export const MAX_UI_CONTROL_TEXT_BYTES = 256 * 1024

/** Generic, profile-agnostic facts an interactive client reports about itself. */
export interface TuiClientContext {
  pid?: number
  profile?: string
  tty?: string
}

/** Ask the interactive client for its current UI/session status. */
export interface UiControlStatusRequest {
  action: 'status'
}

/** Insert text into the interactive client's composer (optionally submitting it). */
export interface UiControlInsertRequest {
  action: 'insert'
  text: string
  mode?: 'insert' | 'append' | 'replace'
  submit?: boolean
  queue?: boolean
  force?: boolean
}

export type UiControlRequest = UiControlStatusRequest | UiControlInsertRequest

export type UiControlModalKind = 'approval' | 'question' | 'picker' | 'diff' | 'overlay' | 'help' | 'search'

export interface UiControlStatusResponse {
  ok: true
  state: 'idle' | 'busy' | 'modal-open' | 'switching' | 'connecting'
  modalKind?: UiControlModalKind
  busy: boolean
  sessionId?: string
  /** Current session title when non-empty (used by multi-TUI completion pickers). */
  title?: string
  cwd?: string
  profile?: string
  draftLength: number
}

export interface UiControlInsertOk {
  ok: true
  applied: 'inserted' | 'appended' | 'replaced' | 'submitted' | 'queued'
  submitted: boolean
  queued: boolean
  draftLength: number
  reason?: 'busy'
  /** Whether smart-paste folding stored the inserted text as a `[Pasted #N]` pill. */
  folded?: boolean
}

export interface UiControlError {
  ok: false
  reason: 'ui-not-ready' | 'ui-blocked' | 'switching' | 'connecting' | 'invalid-input' | 'draft-non-empty'
  modalKind?: UiControlModalKind
  detail?: string
}

export type UiControlResponse = UiControlStatusResponse | UiControlInsertOk | UiControlError

/**
 * The core bridge verbs. Names are the wire strings; the keys are what the code reads,
 * so a verb cannot be spelled two ways in two call sites.
 */
export const BRIDGE_METHODS = {
  /** Cancel the turn currently running in a session. */
  sessionCancel: 'session/cancel',
  /** Close a session, releasing its handle. */
  sessionClose: 'session/close',
  /** Deliver input to the next step of a running turn. */
  sessionSteer: 'session/steer',
  /** List the stored sessions, newest first. */
  sessionList: 'session/list',
  /** Write per-session configuration (model, effort, permission preset, …). */
  sessionSetConfig: 'session/set-config',
  /** Page through a session's persisted event log. */
  sessionHistory: 'session/history',
  /** Report a bounded loaded-context breakdown for one active session. */
  sessionContext: 'session/context',
  /** Rename a session persistently through the host's session-title service. */
  sessionRename: 'session/rename',
  /** Restrict the tools one live session may call (allow and/or deny lists). */
  sessionToolFilter: 'session/tool-filter',
  /** Fork a stored session into a seeded child. */
  sessionFork: 'session/fork',
  /** Search stored sessions in a workspace through the host's session-search service. */
  sessionSearch: 'session/search',
  /** Delete a stored session through the host's session deletion service. */
  sessionDelete: 'session/delete',
  /** List the models the provider offers. */
  llmCatalog: 'llm/catalog',
  /** Report one model's route and options. */
  llmModel: 'llm/model',
  /** List the permission presets the profile offers. */
  permissionCatalog: 'permission/catalog',
  /** Switch a session's permission preset (sandbox mode + approval policy). */
  sessionSetPermission: 'session/set-permission',
  /** List the agent presets the profile offers. */
  presetList: 'preset/list',
  /** Select an agent preset for a session. */
  presetSelect: 'preset/select',
  /** List the active profile's plugins and bundles (read-only works with only a loader). */
  pluginsList: 'plugins/list',
  /** Persist and apply one plugin entry's enabled state. */
  pluginsSetEnabled: 'plugins/set-enabled',
  /** Persist and apply one bundle layer's enabled state. */
  pluginsSetBundleEnabled: 'plugins/set-bundle-enabled',
  /** Cancel one live subagent child session through the host's subagent runner. */
  dstSubagentCancel: 'dst/subagent-cancel',
  /** List durable descendant subagent sessions with live status and bounded stats. */
  dstSubagents: 'dst/subagents',
  /** Read one owned descendant subagent's bounded transcript and current stats. */
  dstSubagentTranscript: 'dst/subagent-transcript',
  /** Send one user-authored steer/queue message to an owned continuable child. */
  dstSubagentSteer: 'dst/subagent-steer',
  /** List bounded background jobs owned by a session through the host's job registry. */
  dstJobs: 'dst/jobs',
  /** Request cancellation of one background job through the host's job registry. */
  dstJobKill: 'dst/job-kill',
  /** Read the validated session `timeline` projection (summary or full snapshot). */
  timelineState: 'timeline/state',
} as const

/** One core bridge verb name. */
export type BridgeMethod = (typeof BRIDGE_METHODS)[keyof typeof BRIDGE_METHODS]
