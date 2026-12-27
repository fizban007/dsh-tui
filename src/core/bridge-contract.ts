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
 * Profile-owned verbs (a provider's own methods and progress streams) are deliberately
 * absent: they live with their profile (`src/bridge/flare.ts`, `src/bridge/dst.ts`) and
 * are advertised only when that profile's service is mounted.
 */

/** Protocol version advertised under `capabilities.dshTui.version`. */
export const BRIDGE_PROTOCOL_VERSION = 1

/**
 * The notification channel that is always present: the bridge taps the `llm/stream`
 * waterfall and relays every chunk for a session, so no optional service gates it.
 */
export const BRIDGE_STREAM_NOTIFICATION = 'dsh-tui/stream'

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
} as const

/** One core bridge verb name. */
export type BridgeMethod = (typeof BRIDGE_METHODS)[keyof typeof BRIDGE_METHODS]

/** Every core verb, in the order the bridge advertises them. */
export const CORE_BRIDGE_METHODS: readonly BridgeMethod[] = [
  BRIDGE_METHODS.sessionCancel,
  BRIDGE_METHODS.sessionClose,
  BRIDGE_METHODS.sessionSteer,
  BRIDGE_METHODS.sessionList,
  BRIDGE_METHODS.sessionSetConfig,
  BRIDGE_METHODS.sessionHistory,
  BRIDGE_METHODS.sessionContext,
  BRIDGE_METHODS.sessionRename,
  BRIDGE_METHODS.sessionToolFilter,
  BRIDGE_METHODS.sessionFork,
  BRIDGE_METHODS.llmCatalog,
  BRIDGE_METHODS.llmModel,
  BRIDGE_METHODS.permissionCatalog,
  BRIDGE_METHODS.sessionSetPermission,
  BRIDGE_METHODS.presetList,
  BRIDGE_METHODS.presetSelect,
]
