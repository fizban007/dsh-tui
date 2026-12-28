/**
 * What the bridge advertises in `initialize`: the protocol version, the notification
 * channels it emits, and the extension verbs this profile can actually serve.
 *
 * Kept pure — no dsh import, no plugin import — so the advertisement can be tested
 * without a dsh installation: the plugin supplies which optional services the
 * profile mounts (`BridgeServiceAvailability`).
 *
 * A verb is advertised only when the profile provides the service it needs. That
 * matters for `session/fork`: forking goes through the `sessionData` service, so a
 * profile that does not mount it cannot serve the verb, and advertising it anyway
 * pushed the failure to the far side of the call. `/rewind` in particular captures
 * the working tree and records a pre-rewind state *before* asking the bridge to
 * fork — an advertised-but-unsupported `session/fork` therefore let the capability
 * check pass and only failed after the checkpoint store had been written. With the
 * verb unadvertised, the TUI's existing capability check refuses `/fork` and
 * `/rewind` up front, before anything on disk or in the repository changes.
 *
 * The same honesty applies to the Flare provider's surface: the `flare/*` verbs and
 * the two Flare-only notification channels exist only when the profile mounts
 * `plugins/flare/index.js`, so a plain DSH profile advertises neither the commands nor the
 * streams it would never emit. It applies the other way round to the subagent stream:
 * `dsh-tui/subagent-progress` relays the `subagents` service's lifecycle, which a
 * DSH-base profile mounts and a Flare profile does not.
 *
 * An entry may also need several services at once (`needs: [...]`), and it is advertised
 * only when every one of them is present: the DST `/btw` verbs fork a transcript through
 * `sessionData` and start the ephemeral child through `agents`, so neither service alone
 * is enough to serve them. The DST ecosystem lists are read-only views of optional
 * services (`skills`, `mcpManager`/`mcpResources`), so each verb is advertised only when
 * its backing service is mounted and usable. The same per-function honesty applies
 * to the Flare side questions: the side-question verbs are served by the agent plugin mounted on the
 * provider service (`flare.runBtw` / `flare.cancelBtw`), so a provider-only profile
 * (`llm-flare` without `flare-agent`) advertises `flare/allow-session`,
 * `flare/discover-servers` and `flare/set-endpoint` but neither `flare/btw` nor
 * `flare/btw-cancel` nor `flare/interrupt-tool`. The DST subagent-control and background
 * job verbs probe the real service functions (`subagents.interrupt`, `jobs.list`,
 * `jobs.kill`) so an older or bare profile never advertises a verb it would only fail;
 * the Flare template disables both services so those DST-only verbs stay off its surface.
 */

import {
  BRIDGE_CAPABILITIES_CHANGED_NOTIFICATION,
  BRIDGE_METHODS,
  BRIDGE_PROTOCOL_VERSION,
  BRIDGE_STREAM_NOTIFICATION,
  BRIDGE_TIMELINE_NOTIFICATION,
} from '../core/bridge-contract.js'

/**
 * Protocol version advertised under `capabilities.dshTui.version`. It is the shared
 * contract constant (`src/core/bridge-contract.ts`) the TUI client checks against, so the
 * two sides cannot drift apart; `PROTOCOL_VERSION` stays as this module's historical name.
 */
export { BRIDGE_PROTOCOL_VERSION } from '../core/bridge-contract.js'
export const PROTOCOL_VERSION = BRIDGE_PROTOCOL_VERSION

/** Every notification channel the bridge can emit (a subset is advertised per profile). */
export const NOTIFICATIONS = [
  BRIDGE_STREAM_NOTIFICATION,
  'dsh-tui/worker-progress',
  'dsh-tui/trunk-progress',
  'dsh-tui/subagent-progress',
  BRIDGE_TIMELINE_NOTIFICATION,
  BRIDGE_CAPABILITIES_CHANGED_NOTIFICATION,
] as const

/** Optional profile services an advertised verb or channel can depend on. */
export type BridgeServiceName =
  | 'sessionData'
  | 'permissionPresets'
  | 'agentPresets'
  | 'flare'
  | 'flareBtw'
  | 'flareBtwCancel'
  | 'flareInterruptTool'
  | 'flareAnswerFormat'
  | 'flareCompactionThreshold'
  | 'subagents'
  | 'subagentList'
  | 'subagentTranscript'
  | 'subagentSteer'
  | 'subagentCancel'
  | 'jobs'
  | 'jobKill'
  | 'agents'
  | 'skills'
  | 'mcpManager'
  | 'mcpResources'
  | 'sessionTitle'
  | 'sessionSearch'
  | 'sessionDelete'
  | 'tools'
  | 'loader'
  | 'pluginManager'
  | 'pluginManagerBundles'
  | 'timeline'

/** Which optional profile services the attached profile has mounted. */
export interface BridgeServiceAvailability {
  /** The profile provides the `sessionData` service (`open` is a function). */
  sessionData?: boolean
  /** The profile provides the `permissionPresets` service (`catalog` is a function). */
  permissionPresets?: boolean
  /** The profile provides the `agentPresets` service (a preset roster / selector). */
  agentPresets?: boolean
  /** The profile mounts the Flare provider (`plugins/flare/index.js` provides the `flare` service). */
  flare?: boolean
  /**
   * The mounted Flare provider also exposes `runBtw` — the Flare agent plugin
   * (`plugins/flare/agent.js`) is loaded, not just the provider. A provider-only profile
   * has the service but cannot serve `flare/btw`.
   */
  flareBtw?: boolean
  /** The mounted Flare provider also exposes `cancelBtw` (the Flare agent plugin is loaded). */
  flareBtwCancel?: boolean
  /**
   * The mounted Flare provider also exposes `interruptActiveTool` (the Flare agent plugin
   * is loaded): the staged-Esc tool interrupt can preserve a running worker's overlay.
   */
  flareInterruptTool?: boolean
  /**
   * The mounted Flare provider also exposes `setAnswerFormat` (native structured output:
   * `dst exec --output-json/--output-schema/--output-lark`). Probed as a callable so an
   * older provider without the hook advertises no verb it would only fail.
   */
  flareAnswerFormat?: boolean
  /**
   * The mounted Flare provider exposes `setCompactionThreshold` AND the profile mounts
   * the `flare-compaction` engine with the safe setter (live Flare compaction threshold
   * control, `0.50`–`0.95`). Probed as callables on both services so a provider-only or
   * basic-compaction profile advertises no verb it could only fail.
   */
  flareCompactionThreshold?: boolean
  /** The profile mounts the subagent runner (`@deepseek-ai/dsh-subagent` provides `subagents`). */
  subagents?: boolean
  /**
   * The mounted subagent runner exposes `listDescendants(rootSessionId)` (both 0.3.x
   * and 0.4.x `ctx.subagents`): the DST `/subagents` authoritative snapshot verb.
   */
  subagentList?: boolean
  /**
   * The mounted subagent runner can enumerate descendants AND at least one readable
   * session source exists (`sessions.get`, `sessionQuery.observeSession` or
   * `sessionPersistence.open`): the DST transcript viewer verb.
   */
  subagentTranscript?: boolean
  /**
   * The mounted subagent runner can enumerate descendants AND accepts user-authored
   * messages (`prompt` or `sendMessage`): the DST steer/queue verb.
   */
  subagentSteer?: boolean
  /**
   * The mounted subagent runner exposes `interrupt(targetSessionId, authority)`
   * (both 0.3.x and 0.4.x `ctx.subagents`): the DST `/subagents cancel` command's verb.
   */
  subagentCancel?: boolean
  /** The profile mounts the background job registry with `list` (`@deepseek-ai/dsh-jobs-local`). */
  jobs?: boolean
  /** The mounted background job registry exposes `kill(id, caller?, reason?)`. */
  jobKill?: boolean
  /**
   * The profile provides the `agents` service with `createFromData` (`@deepseek-ai/dsh-agent-loop`):
   * the one probe that says an ephemeral child agent can be spun up at all.
   */
  agents?: boolean
  /** The profile mounts the DSH skill registry (`@deepseek-ai/dsh-skill` provides `skills`). */
  skills?: boolean
  /** The profile mounts the DSH MCP server manager (`@deepseek-ai/dsh-mcp-manager` provides `mcpManager`). */
  mcpManager?: boolean
  /**
   * The profile mounts the DSH MCP resource runtime (`@deepseek-ai/dsh-mcp-resources` provides
   * `mcpResources`). Every `dsh-base` profile has it even when the optional `mcpManager` row is
   * absent; `dst/mcp` falls back to listing direct MCP client tools in that case.
   */
  mcpResources?: boolean
  /** The profile mounts the DSH session-title service (`@deepseek-ai/dsh-session-title` provides `sessionTitle` with `rename`). */
  sessionTitle?: boolean
  /**
   * The profile mounts the DSH session-search service (`@deepseek-ai/dsh-session-search-sqlite`
   * provides `sessionSearch` with `search`/`stream`) and reports it enabled. DSH 0.3.x does not
   * mount it; the probe requires the unary `search` function and respects a synchronous
   * `capabilities().enabled`.
   */
  sessionSearch?: boolean
  /**
   * The profile can permanently delete a stored session through DSH's verified deletion
   * APIs: `workspaceRegistry.deleteSession` when a 0.4.x workspace registry is mounted, or
   * `sessionPersistence.reserveDeletion` when that backend reports `capabilities().delete`.
   * DSH 0.3.x has neither; a SQLite persistence backend reports `delete: false`.
   */
  sessionDelete?: boolean
  /** The profile mounts the DSH tools service (`@deepseek-ai/dsh-tools` provides `tools` with `getAll`). */
  tools?: boolean
  /**
   * The profile's Cordis loader exposes `entries()`: read-only plugin listing works
   * on bare/0.3.x profiles even when `pluginManager` is absent.
   */
  loader?: boolean
  /**
   * The profile mounts DSH's plugin manager with `listPlugins` and `setPluginEnabled`
   * (`@deepseek-ai/dsh-plugin-manager`, 0.4.x): persistent plugin enablement.
   */
  pluginManager?: boolean
  /**
   * The plugin manager also exposes `listBundles` and `setBundleEnabled`: bundle layers
   * can be listed and toggled alongside plugins.
   */
  pluginManagerBundles?: boolean
  /**
   * The profile mounts `@deepseek-ai/dsh-timeline`: its `timeline` service exposes
   * `stateOf` and `sessionProjections` exposes `getProjections`, so the bridge can read
   * the validated `timeline` projection and relay its compact live summary.
   */
  timeline?: boolean
}

/** One advertised entry and the services it needs (if any). */
interface GatedEntry {
  /**
   * Set when serving the entry requires services the profile may not mount. A list means
   * every listed service must be present (the DST `/btw` verbs need `sessionData` *and*
   * `agents`); absent means the entry is unconditional.
   */
  needs?: BridgeServiceName | readonly BridgeServiceName[]
  /**
   * Set when serving the entry needs at least one of these services (OR). Combined with
   * `needs` when both are present.
   */
  anyOf?: readonly BridgeServiceName[]
}

/** One extension verb, in advertisement order, and the service it needs (if any). */
interface MethodEntry extends GatedEntry {
  method: string
}

/** Every verb the bridge implements, in the order its capabilities list them. */
const METHODS: readonly MethodEntry[] = [
  { method: BRIDGE_METHODS.sessionCancel },
  { method: BRIDGE_METHODS.sessionClose },
  { method: BRIDGE_METHODS.sessionSteer },
  { method: BRIDGE_METHODS.sessionList },
  { method: BRIDGE_METHODS.sessionSetConfig },
  { method: BRIDGE_METHODS.sessionHistory },
  // Generic active-session context breakdown: works on any profile (optional ecosystem
  // summaries appear only when their services are mounted inside the handler).
  { method: BRIDGE_METHODS.sessionContext },
  // Session renaming is served by the session-title service (`ctx.sessionTitle.rename`),
  // which appends the durable `session/title` event with a user source.
  { method: BRIDGE_METHODS.sessionRename, needs: 'sessionTitle' },
  // Per-session tool filtering is applied to the live agent's scoped `ctx.tools.restrict`;
  // it works for DSH and Flare profiles whenever the tools service is mounted.
  { method: BRIDGE_METHODS.sessionToolFilter, needs: 'tools' },
  // Needs `sessionData` (`dsh-session-data`): forks a stored session into a seeded
  // child. Unadvertised when the profile does not mount it, so the TUI's capability
  // check refuses `/fork` and `/rewind` before `/rewind` touches the checkpoint store.
  { method: BRIDGE_METHODS.sessionFork, needs: 'sessionData' },
  // Workspace full-text search through `ctx.sessionSearch` (`@deepseek-ai/dsh-session-search`
  // abstract contract, backed by the SQLite provider mounted in 0.4.0-rc.1's dsh-base).
  // Absent in 0.3.x and any profile without that service, so a stock/old profile never
  // advertises a verb it would only fail.
  { method: BRIDGE_METHODS.sessionSearch, needs: 'sessionSearch' },
  // Deletion is served by `ctx.workspaceRegistry.deleteSession` (0.4.x workspace layer) or
  // `ctx.sessionPersistence.reserveDeletion` (0.4.x JSONL backend); absent in 0.3.x and
  // unsupported by the SQLite persistence backend (`capabilities().delete: false`).
  { method: BRIDGE_METHODS.sessionDelete, needs: 'sessionDelete' },
  { method: BRIDGE_METHODS.llmCatalog },
  { method: BRIDGE_METHODS.llmModel },
  { method: BRIDGE_METHODS.permissionCatalog, needs: 'permissionPresets' },
  // Needs the same `permissionPresets` service as the catalog: a headless run
  // (`dst exec --permission <preset>`) applies its preset before the first prompt, when the
  // session has no slash command to call. Unadvertised without the service, so the caller
  // never applies a preset the profile cannot honour.
  { method: BRIDGE_METHODS.sessionSetPermission, needs: 'permissionPresets' },
  { method: BRIDGE_METHODS.presetList, needs: 'agentPresets' },
  { method: BRIDGE_METHODS.presetSelect, needs: 'agentPresets' },
  // Plugin/bundle management: listing works through the plugin manager when mounted or
  // falls back to the Cordis loader's read-only entry view (bare/0.3.x profiles). A
  // mutation needs the exact plugin-manager callables; bundle listing/toggling
  // additionally needs the bundle methods.
  { method: BRIDGE_METHODS.pluginsList, anyOf: ['loader', 'pluginManager'] },
  { method: BRIDGE_METHODS.pluginsSetEnabled, needs: 'pluginManager' },
  { method: BRIDGE_METHODS.pluginsSetBundleEnabled, needs: 'pluginManagerBundles' },
  // `dst/btw` forks the parent transcript into an in-memory ephemeral child agent: it needs
  // `sessionData` for the fork and `agents` (`createFromData`) to start that child. It never
  // touches the subagent runner, so `subagents` gates only the progress stream below.
  { method: 'dst/btw', needs: ['sessionData', 'agents'] },
  { method: 'dst/btw-cancel', needs: ['sessionData', 'agents'] },
  // Read-only DSH ecosystem visibility: each verb is served directly by its optional
  // service (`ctx.skills` / `ctx.mcpManager` / `ctx.mcpResources`). A dsh-base profile
  // without the optional manager still mounts `mcpResources` and may expose direct MCP
  // client tools, so `dst/mcp` needs either MCP surface; a bare or Flare profile without
  // both advertises neither.
  { method: 'dst/skills', needs: 'skills' },
  { method: 'dst/mcp', anyOf: ['mcpManager', 'mcpResources'] },
  // DST subagent control and background-job views: each verb is gated on the exact
  // callable it uses, so a bare profile or an older service advertises only what it can
  // serve. The Flare template disables `subagent` and `jobs`, keeping all six off Flare.
  { method: BRIDGE_METHODS.dstSubagentCancel, needs: 'subagentCancel' },
  { method: BRIDGE_METHODS.dstSubagents, needs: 'subagentList' },
  { method: BRIDGE_METHODS.dstSubagentTranscript, needs: 'subagentTranscript' },
  { method: BRIDGE_METHODS.dstSubagentSteer, needs: 'subagentSteer' },
  { method: BRIDGE_METHODS.dstJobs, needs: 'jobs' },
  { method: BRIDGE_METHODS.dstJobKill, needs: 'jobKill' },
  // Read-only `timeline` projection snapshot; gated on the mounted dsh-timeline service
  // plus the session projection registry. The explicit `['timeline']` key is required
  // because Timeline declares `summary: false`.
  { method: BRIDGE_METHODS.timelineState, needs: 'timeline' },
  { method: 'flare/allow-session', needs: 'flare' },
  // The Flare side-question verbs are served by the Flare agent plugin mounted on the
  // provider service (`flare.runBtw` / `flare.cancelBtw`): a provider-only profile (no
  // `flare-agent`) has the `flare` service but neither function, so the verbs would only
  // fail if advertised (review S08). Each is gated on its own function, so a profile with
  // one and not the other advertises exactly what it can serve.
  { method: 'flare/btw', needs: ['flare', 'flareBtw'] },
  { method: 'flare/btw-cancel', needs: ['flare', 'flareBtwCancel'] },
  // Endpoint discovery and switching need the Flare provider, but no session: a fresh
  // TUI can pick a server before its first prompt.
  { method: 'flare/discover-servers', needs: 'flare' },
  // Stage-one Esc for running Flare workers: served by the agent plugin's
  // `interruptActiveTool` on the provider service, so a provider-only profile does not
  // advertise it.
  { method: 'flare/interrupt-tool', needs: ['flare', 'flareInterruptTool'] },
  // Native structured output (`dst exec --output-json/--output-schema/--output-lark`): the
  // provider service carries `setAnswerFormat`, so the verb is gated on that function beside
  // the `flare` service itself.
  { method: 'flare/set-answer-format', needs: ['flare', 'flareAnswerFormat'] },
  // Live Flare compaction threshold (`/compaction`, `flare/set-compaction-threshold`): the
  // provider service carries `setCompactionThreshold` wired to the mounted compaction engine.
  { method: 'flare/set-compaction-threshold', needs: ['flare', 'flareCompactionThreshold'] },
  { method: 'flare/set-endpoint', needs: 'flare' },
]

/** One notification channel and the service it needs (if any). */
interface NotificationEntry extends GatedEntry {
  channel: string
}

/**
 * The notification channels the bridge can emit. `dsh-tui/stream` rides the
 * `llm/stream` waterfall and is always wired; the two Flare streams relay that
 * provider's own progress, so they exist only when it is mounted; the subagent stream
 * relays the `subagents` service's lifecycle, so it exists only where that is.
 */
const NOTIFICATION_ENTRIES: readonly NotificationEntry[] = [
  { channel: BRIDGE_STREAM_NOTIFICATION },
  { channel: 'dsh-tui/worker-progress', needs: 'flare' },
  { channel: 'dsh-tui/trunk-progress', needs: 'flare' },
  { channel: 'dsh-tui/subagent-progress', needs: 'subagents' },
  // Compact timeline summary updates from the `timeline` session projection, emitted
  // only while the optional dsh-timeline plugin is mounted.
  { channel: BRIDGE_TIMELINE_NOTIFICATION, needs: 'timeline' },
  // The live capability refresh rides plugin-manager mutations / config reloads; a
  // profile without the manager has nothing to mutate but may still announce reloads.
  { channel: BRIDGE_CAPABILITIES_CHANGED_NOTIFICATION, needs: 'pluginManager' },
]

/** The `dshTui` capabilities block the bridge returns from `initialize`. */
export interface BridgeCapabilities {
  version: number
  methods: string[]
  notifications: string[]
  /**
   * Opaque, profile-owned facts about the mounted provider (e.g. `{ allowUnsafe: true }` when
   * a Flare profile was configured with `--allow-unsafe`). Never interpreted by the core: the
   * bridge advertises it, the TUI stores it untouched on `SessionState.bridgeProfile`, and
   * only the active profile reads its meaning (e.g. to warn in the footer while SystemOne is
   * bypassed). Absent when the profile has nothing to report.
   */
  profile?: Record<string, unknown>
}

/** Whether every service `needs` names is mounted and at least one `anyOf` service is (absent requirements are always met). */
function available(availability: BridgeServiceAvailability, entry: GatedEntry): boolean {
  if (entry.needs !== undefined) {
    const required: readonly BridgeServiceName[] = typeof entry.needs === 'string' ? [entry.needs] : entry.needs
    if (!required.every(name => availability[name] === true)) return false
  }
  if (entry.anyOf !== undefined && !entry.anyOf.some(name => availability[name] === true)) return false
  return true
}

/**
 * The extension verbs this profile can serve: every verb with no requirement plus
 * each verb whose service is present.
 *
 * A verb left out is still dispatched by `handleRequest` (it fails with its own
 * `… needs the <service> service in this profile` message), so a client that calls
 * an unadvertised verb anyway gets a clear error instead of a silent no-op — but a
 * client that reads capabilities, as the TUI does, never makes the call.
 */
export function advertisedMethods(availability: BridgeServiceAvailability = {}): string[] {
  const methods: string[] = []
  for (const entry of METHODS) {
    if (!available(availability, entry)) continue
    methods.push(entry.method)
  }
  return methods
}

/**
 * The notification channels this profile can emit, in their declared order: the
 * always-present `dsh-tui/stream` plus the Flare-only streams when `flare` is
 * mounted. A client must not wait for a stream that is never advertised.
 */
export function advertisedNotifications(availability: BridgeServiceAvailability = {}): string[] {
  const notifications: string[] = []
  for (const entry of NOTIFICATION_ENTRIES) {
    if (!available(availability, entry)) continue
    notifications.push(entry.channel)
  }
  return notifications
}

/** The complete `capabilities.dshTui` block for a profile's available services. */
export function bridgeCapabilities(
  availability?: BridgeServiceAvailability,
  profile?: Record<string, unknown>,
): BridgeCapabilities
/**
 * Recompute the `capabilities.dshTui` block straight from a mounted context (or a
 * service-lookup function). Service probes run fresh on every call, so a mutation
 * result reflects what is actually mounted now rather than a stale snapshot.
 */
export function bridgeCapabilities(
  context: BridgeServiceLookup | BridgeCapabilityContext,
  profile?: Record<string, unknown>,
): BridgeCapabilities
export function bridgeCapabilities(
  source: unknown,
  profile?: Record<string, unknown>,
): BridgeCapabilities
export function bridgeCapabilities(
  source: unknown = {},
  profile?: Record<string, unknown>,
): BridgeCapabilities {
  let availability: BridgeServiceAvailability
  let resolvedProfile = profile
  let profileLookup: BridgeServiceLookup | undefined
  if (typeof source === 'function') {
    const lookup = source as BridgeServiceLookup
    profileLookup = lookup
    availability = probeServiceAvailability(lookup)
  } else if (isContextLike(source as object)) {
    const lookup = contextLookup(source as BridgeCapabilityContext)
    profileLookup = lookup
    availability = probeServiceAvailability(lookup)
  } else {
    availability = source as BridgeServiceAvailability
  }
  if (resolvedProfile === undefined && profileLookup !== undefined) {
    const flare = profileLookup('flare')
    if (flare !== undefined && flare !== null) {
      resolvedProfile = { allowUnsafe: (flare as { allowUnsafe?: unknown }).allowUnsafe === true }
    }
  }
  return {
    version: PROTOCOL_VERSION,
    methods: advertisedMethods(availability),
    notifications: advertisedNotifications(availability),
    ...(resolvedProfile === undefined ? {} : { profile: resolvedProfile }),
  }
}

/** One optional profile service as the bridge sees it, or `undefined` when it is absent. */
export type BridgeServiceLookup = (
  name: BridgeServiceName | 'sessionPersistence' | 'workspaceRegistry' | 'compaction'
    | 'sessionProjections' | 'timeline' | 'sessions' | 'sessionQuery'
    | 'loader' | 'pluginManager' | 'hmr'
) => unknown

/** A Cordis-style context the capability probe can read services from. */
export interface BridgeCapabilityContext {
  get?(name: string): unknown
  [key: string]: unknown
}

/**
 * Whether a source is a mounted context rather than an availability shape. Every
 * availability field is a boolean; a context carries either `get()` or actual service
 * objects under its well-known names.
 */
function isContextLike(value: object): boolean {
  const record = value as Record<string, unknown>
  if (typeof record.get === 'function') return true
  if (typeof record.serviceOf === 'function') return true
  for (const key of ['loader', 'pluginManager', 'hmr', 'flare', 'profileContext']) {
    const candidate = record[key]
    if (candidate !== undefined && candidate !== null && typeof candidate !== 'boolean') return true
  }
  return false
}

/** Resolve one service through a Cordis-like context (get() then property). */
function contextLookup(context: BridgeCapabilityContext): BridgeServiceLookup {
  return name => {
    try {
      if (typeof context.get === 'function') {
        const value = context.get(name)
        if (value !== undefined) return value
      }
    } catch { /* an unmounted service's get() can trip an inject guard */ }
    try { return context[name] } catch { return undefined }
  }
}

/** Whether `service` exposes a callable `name` — the narrowest probe a verb can make. */
function hasFunction(service: unknown, name: string): boolean {
  if (service === undefined || service === null) return false
  return typeof (service as Record<string, unknown>)[name] === 'function'
}

/**
 * Whether `service` is a usable `ctx.sessionSearch`: it must expose the unary `search`
 * function every provider inherits, and when it reports synchronous `capabilities()` those
 * must say `enabled: true` (the SQLite provider reports false while its persistence binding
 * is missing or after it closes). A provider without `capabilities()` is accepted on the
 * function probe alone; a throwing probe or a non-object result is treated as unusable.
 */
function probeSessionSearch(service: unknown): boolean {
  if (!hasFunction(service, 'search')) return false
  const capabilities = (service as Record<string, unknown>).capabilities
  if (typeof capabilities !== 'function') return true
  try {
    const result = capabilities.call(service)
    if (result === null || typeof result !== 'object') return false
    if (typeof (result as { then?: unknown }).then === 'function') return true
    return (result as { enabled?: unknown }).enabled === true
  } catch {
    return false
  }
}

/**
 * Whether the mounted deletion stack can permanently remove a stored session. DSH 0.4.x
 * exposes deletion through `ctx.workspaceRegistry.deleteSession` (preferred when mounted)
 * and through `ctx.sessionPersistence.capabilities().delete` + `reserveDeletion` (the JSONL
 * backend reports `delete: true`, the SQLite backend `delete: false`). 0.3.x has neither
 * method. A throwing/non-synchronous capabilities probe is treated as unsupported rather
 * than advertising a verb that could only fail.
 */
function probeSessionDelete(persistence: unknown, workspaceRegistry: unknown): boolean {
  const workspaceDelete = hasFunction(workspaceRegistry, 'deleteSession')
  const persistenceReserve = hasFunction(persistence, 'reserveDeletion')
  if (persistence === undefined || persistence === null) return workspaceDelete
  const capabilities = (persistence as Record<string, unknown>).capabilities
  if (typeof capabilities === 'function') {
    let result: unknown
    try {
      result = capabilities.call(persistence)
    } catch {
      return false
    }
    // An async capabilities() cannot confirm deletion synchronously; a synchronous result
    // must explicitly report delete: true.
    if (result !== null && typeof result === 'object' && typeof (result as { then?: unknown }).then !== 'function'
      && (result as { delete?: unknown }).delete !== true) return false
  }
  return workspaceDelete || persistenceReserve
}

/**
 * Which optional profile services a context mounts, in the shape the capability table
 * reads. Pure — the caller supplies the lookup — so the probes can be tested without
 * loading dsh.
 *
 * Every probe is the narrow check the matching handler makes, so a capability is only
 * advertised when the verb would actually work: `sessionData` needs `open`,
 * `permissionPresets` needs `catalog`, `agents` needs `createFromData`, and the two Flare
 * side-question verbs need the `runBtw` / `cancelBtw` functions the Flare agent plugin adds
 * to the provider service — a provider-only profile mounts `flare` without them. The
 * ecosystem listings probe the real `skills` (`list`/`snapshot`), `mcpManager` (`list`) and
 * `mcpResources` services in both 0.3.x and 0.4.x. The subagent-control and job verbs
 * probe the exact service functions (`interrupt`, `list`, `kill`) their handlers call.
 */
export function probeServiceAvailability(serviceOf: BridgeServiceLookup): BridgeServiceAvailability
export function probeServiceAvailability(ctx: BridgeCapabilityContext): BridgeServiceAvailability
export function probeServiceAvailability(
  source: BridgeServiceLookup | BridgeCapabilityContext,
): BridgeServiceAvailability {
  let serviceOf: BridgeServiceLookup
  if (typeof source === 'function') {
    serviceOf = source
  } else if (source !== null && typeof source === 'object') {
    serviceOf = contextLookup(source as BridgeCapabilityContext)
  } else {
    serviceOf = () => undefined
  }
  const sessionData = serviceOf('sessionData')
  const permissionPresets = serviceOf('permissionPresets')
  const agentPresets = serviceOf('agentPresets')
  const flare = serviceOf('flare')
  const compaction = serviceOf('compaction')
  const agents = serviceOf('agents')
  const subagents = serviceOf('subagents')
  const sessions = serviceOf('sessions')
  const sessionQuery = serviceOf('sessionQuery')
  const jobs = serviceOf('jobs')
  const skills = serviceOf('skills')
  const mcpManager = serviceOf('mcpManager')
  const mcpResources = serviceOf('mcpResources')
  const sessionTitle = serviceOf('sessionTitle')
  const sessionSearch = serviceOf('sessionSearch')
  const sessionPersistence = serviceOf('sessionPersistence')
  const workspaceRegistry = serviceOf('workspaceRegistry')
  const tools = serviceOf('tools')
  const loader = serviceOf('loader')
  const pluginManager = serviceOf('pluginManager')
  const timeline = serviceOf('timeline')
  const sessionProjections = serviceOf('sessionProjections')
  return {
    sessionData: sessionData !== undefined && hasFunction(sessionData, 'open'),
    permissionPresets: permissionPresets !== undefined && hasFunction(permissionPresets, 'catalog'),
    agentPresets: agentPresets !== undefined
      && (hasFunction(agentPresets, 'remoteExportList')
        || hasFunction(agentPresets, 'list')
        || hasFunction(agentPresets, 'select')),
    flare: flare !== undefined,
    flareBtw: hasFunction(flare, 'runBtw'),
    flareBtwCancel: hasFunction(flare, 'cancelBtw'),
    flareInterruptTool: hasFunction(flare, 'interruptActiveTool'),
    flareAnswerFormat: hasFunction(flare, 'setAnswerFormat'),
    flareCompactionThreshold: hasFunction(flare, 'setCompactionThreshold')
      && hasFunction(compaction, 'setCompactionThreshold'),
    subagents: subagents !== undefined,
    subagentList: hasFunction(subagents, 'listDescendants'),
    subagentTranscript: hasFunction(subagents, 'listDescendants')
      && (hasFunction(sessions, 'get') || hasFunction(sessionQuery, 'observeSession')
        || hasFunction(sessionPersistence, 'open')),
    subagentSteer: hasFunction(subagents, 'listDescendants')
      && (hasFunction(subagents, 'prompt') || hasFunction(subagents, 'sendMessage')),
    subagentCancel: hasFunction(subagents, 'interrupt'),
    jobs: hasFunction(jobs, 'list'),
    jobKill: hasFunction(jobs, 'kill'),
    agents: agents !== undefined && hasFunction(agents, 'createFromData'),
    skills: skills !== undefined && (hasFunction(skills, 'list') || hasFunction(skills, 'snapshot')),
    mcpManager: mcpManager !== undefined && hasFunction(mcpManager, 'list'),
    mcpResources: mcpResources !== undefined && mcpResources !== null && mcpResources !== false,
    sessionTitle: sessionTitle !== undefined && hasFunction(sessionTitle, 'rename'),
    sessionSearch: probeSessionSearch(sessionSearch),
    sessionDelete: probeSessionDelete(sessionPersistence, workspaceRegistry),
    tools: tools !== undefined && hasFunction(tools, 'getAll'),
    loader: typeof (loader as { entries?: unknown } | undefined | null)?.entries === 'function',
    pluginManager: hasFunction(pluginManager, 'listPlugins') && hasFunction(pluginManager, 'setPluginEnabled'),
    pluginManagerBundles: hasFunction(pluginManager, 'listBundles') && hasFunction(pluginManager, 'setBundleEnabled'),
    timeline: hasFunction(timeline, 'stateOf') && hasFunction(sessionProjections, 'getProjections'),
  }
}
