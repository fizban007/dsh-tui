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
 */

/** Protocol version advertised under `capabilities.dshTui.version`. */
export const PROTOCOL_VERSION = 1

/** Notification channels the bridge emits (they ride waterfalls, not services). */
export const NOTIFICATIONS = ['dsh-tui/stream', 'dsh-tui/worker-progress', 'dsh-tui/trunk-progress'] as const

/** Optional profile services an advertised verb can depend on. */
export type BridgeServiceName = 'sessionData'

/** One extension verb, in advertisement order, and the service it needs (if any). */
interface MethodEntry {
  method: string
  /** Set when serving the verb requires a service the profile may not mount. */
  needs?: BridgeServiceName
}

/** Every verb the bridge implements, in the order its capabilities list them. */
const METHODS: readonly MethodEntry[] = [
  { method: 'session/cancel' },
  { method: 'session/close' },
  { method: 'session/steer' },
  { method: 'session/list' },
  { method: 'session/set-config' },
  { method: 'session/history' },
  // Needs `sessionData` (`dsh-session-data`): forks a stored session into a seeded
  // child. Unadvertised when the profile does not mount it, so the TUI's capability
  // check refuses `/fork` and `/rewind` before `/rewind` touches the checkpoint store.
  { method: 'session/fork', needs: 'sessionData' },
  { method: 'llm/catalog' },
  { method: 'llm/model' },
  { method: 'permission/catalog' },
  { method: 'preset/list' },
  { method: 'preset/select' },
  { method: 'flare/allow-session' },
  { method: 'flare/btw' },
  { method: 'flare/btw-cancel' },
]

/** Which optional profile services the attached profile has mounted. */
export interface BridgeServiceAvailability {
  /** The profile provides the `sessionData` service (`open` is a function). */
  sessionData?: boolean
}

/** The `dshTui` capabilities block the bridge returns from `initialize`. */
export interface BridgeCapabilities {
  version: number
  methods: string[]
  notifications: string[]
}

/**
 * The extension verbs this profile can serve: every verb with no requirement plus
 * each verb whose service is present.
 *
 * A verb left out is still dispatched by `handleRequest` (it fails with its own
 * `… needs the sessionData service in this profile` message), so a client that calls
 * an unadvertised verb anyway gets a clear error instead of a silent no-op — but a
 * client that reads capabilities, as the TUI does, never makes the call.
 */
export function advertisedMethods(availability: BridgeServiceAvailability = {}): string[] {
  const methods: string[] = []
  for (const entry of METHODS) {
    if (entry.needs !== undefined && availability[entry.needs] !== true) continue
    methods.push(entry.method)
  }
  return methods
}

/** The complete `capabilities.dshTui` block for a profile's available services. */
export function bridgeCapabilities(availability: BridgeServiceAvailability = {}): BridgeCapabilities {
  return {
    version: PROTOCOL_VERSION,
    methods: advertisedMethods(availability),
    notifications: [...NOTIFICATIONS],
  }
}
