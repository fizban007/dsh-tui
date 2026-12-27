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
  /** List bounded background jobs owned by a session through the host's job registry. */
  dstJobs: 'dst/jobs',
  /** Request cancellation of one background job through the host's job registry. */
  dstJobKill: 'dst/job-kill',
} as const

/** One core bridge verb name. */
export type BridgeMethod = (typeof BRIDGE_METHODS)[keyof typeof BRIDGE_METHODS]
