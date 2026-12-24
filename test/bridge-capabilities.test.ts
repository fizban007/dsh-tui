import { describe, expect, it } from 'vitest'
import {
  advertisedMethods,
  advertisedNotifications,
  bridgeCapabilities,
  NOTIFICATIONS,
  PROTOCOL_VERSION,
  type BridgeServiceAvailability,
} from '../src/bridge/capabilities.js'

/** Every verb the bridge implements regardless of what the profile mounts. */
const ALWAYS_AVAILABLE = [
  'session/cancel',
  'session/close',
  'session/steer',
  'session/list',
  'session/set-config',
  'session/history',
  'llm/catalog',
  'llm/model',
]

/** Verbs each optional service adds, in advertisement order. */
const SERVICE_METHODS: Record<keyof BridgeServiceAvailability, string[]> = {
  sessionData: ['session/fork'],
  permissionPresets: ['permission/catalog'],
  agentPresets: ['preset/list', 'preset/select'],
  flare: ['flare/allow-session', 'flare/btw', 'flare/btw-cancel', 'flare/discover-servers', 'flare/set-endpoint'],
  // The subagent runner gates a notification channel, not a verb.
  subagents: [],
}

/** Notification channels each optional service adds (the always-on stream is implicit). */
const SERVICE_NOTIFICATIONS: Record<keyof BridgeServiceAvailability, string[]> = {
  sessionData: [],
  permissionPresets: [],
  agentPresets: [],
  flare: ['dsh-tui/worker-progress', 'dsh-tui/trunk-progress'],
  subagents: ['dsh-tui/subagent-progress'],
}

/** Every verb the bridge implements, in the order its capabilities list them. */
const ALL_METHODS = [
  'session/cancel',
  'session/close',
  'session/steer',
  'session/list',
  'session/set-config',
  'session/history',
  'session/fork',
  'llm/catalog',
  'llm/model',
  'permission/catalog',
  'preset/list',
  'preset/select',
  'flare/allow-session',
  'flare/btw',
  'flare/btw-cancel',
  'flare/discover-servers',
  'flare/set-endpoint',
]

const SERVICES = Object.keys(SERVICE_METHODS) as Array<keyof BridgeServiceAvailability>

describe('bridge capability advertisement (audit B16 + profile isolation)', () => {
  it('advertises only the unconditional verbs when nothing optional is mounted', () => {
    // No availability given at all: nothing optional is on, so nothing optional is listed.
    expect(advertisedMethods()).toEqual(ALWAYS_AVAILABLE)
    expect(advertisedMethods({})).toEqual(ALWAYS_AVAILABLE)
    const off: BridgeServiceAvailability = {
      sessionData: false,
      permissionPresets: false,
      agentPresets: false,
      flare: false,
      subagents: false,
    }
    expect(advertisedMethods(off)).toEqual(ALWAYS_AVAILABLE)
    // An unknown flag cannot add a verb.
    expect(advertisedMethods({ sessionData: false, other: true } as unknown as BridgeServiceAvailability))
      .toEqual(ALWAYS_AVAILABLE)
  })

  it('each optional service unlocks exactly its own verbs', () => {
    for (const service of SERVICES) {
      const methods = advertisedMethods({ [service]: true })
      for (const verb of SERVICE_METHODS[service]) expect(methods, `${service} adds ${verb}`).toContain(verb)
      for (const other of SERVICES) {
        if (other === service) continue
        for (const verb of SERVICE_METHODS[other]) expect(methods, `${service} must not add ${verb}`).not.toContain(verb)
      }
      expect(methods.filter(method => !ALWAYS_AVAILABLE.includes(method))).toEqual(
        SERVICE_METHODS[service],
      )
      expect(methods).toHaveLength(ALWAYS_AVAILABLE.length + SERVICE_METHODS[service].length)
    }
  })

  it('advertises the full verb list in declaration order when every service is mounted', () => {
    const all: BridgeServiceAvailability = {
      sessionData: true,
      permissionPresets: true,
      agentPresets: true,
      flare: true,
      subagents: true,
    }
    expect(advertisedMethods(all)).toEqual(ALL_METHODS)
    expect(advertisedMethods(all)).toHaveLength(17)
  })

  it('each optional service unlocks exactly its own notification channels', () => {
    for (const service of SERVICES) {
      const notifications = advertisedNotifications({ [service]: true })
      for (const channel of SERVICE_NOTIFICATIONS[service]) {
        expect(notifications, `${service} adds ${channel}`).toContain(channel)
      }
      for (const other of SERVICES) {
        if (other === service) continue
        for (const channel of SERVICE_NOTIFICATIONS[other]) {
          expect(notifications, `${service} must not add ${channel}`).not.toContain(channel)
        }
      }
      expect(notifications.filter(channel => channel !== 'dsh-tui/stream')).toEqual(SERVICE_NOTIFICATIONS[service])
    }
  })

  it('advertises session/fork in its usual place when the profile mounts sessionData', () => {
    const methods = advertisedMethods({ sessionData: true })
    expect(methods).toEqual([
      'session/cancel',
      'session/close',
      'session/steer',
      'session/list',
      'session/set-config',
      'session/history',
      'session/fork',
      'llm/catalog',
      'llm/model',
    ])
  })

  it('advertises only dsh-tui/stream unless a profile service that emits a stream is mounted', () => {
    // The Flare progress streams exist only with the Flare plugin, the subagent stream
    // only with the `subagents` service; nothing else adds either.
    expect(advertisedNotifications()).toEqual(['dsh-tui/stream'])
    expect(advertisedNotifications({})).toEqual(['dsh-tui/stream'])
    expect(advertisedNotifications({ sessionData: true, permissionPresets: true, agentPresets: true }))
      .toEqual(['dsh-tui/stream'])
    expect(advertisedNotifications({ flare: false, subagents: false })).toEqual(['dsh-tui/stream'])
    // With the Flare provider: its two streams, in declaration order.
    expect(advertisedNotifications({ flare: true })).toEqual([
      'dsh-tui/stream',
      'dsh-tui/worker-progress',
      'dsh-tui/trunk-progress',
    ])
    // With the subagent runner (a DSH-base profile): only the subagent stream.
    expect(advertisedNotifications({ subagents: true })).toEqual([
      'dsh-tui/stream',
      'dsh-tui/subagent-progress',
    ])
    // Both mounted: every channel, in declaration order.
    expect(advertisedNotifications({ flare: true, subagents: true })).toEqual([...NOTIFICATIONS])
  })

  it('bridgeCapabilities carries the version and the profile-gated methods and notifications', () => {
    expect(bridgeCapabilities()).toEqual({
      version: PROTOCOL_VERSION,
      methods: ALWAYS_AVAILABLE,
      notifications: ['dsh-tui/stream'],
    })
    expect(bridgeCapabilities({ sessionData: true })).toEqual({
      version: PROTOCOL_VERSION,
      methods: advertisedMethods({ sessionData: true }),
      notifications: ['dsh-tui/stream'],
    })
    // A plain DSH profile (all services off): core verbs only, stream only.
    expect(bridgeCapabilities({
      sessionData: false, permissionPresets: false, agentPresets: false, flare: false, subagents: false,
    })).toEqual({ version: PROTOCOL_VERSION, methods: ALWAYS_AVAILABLE, notifications: ['dsh-tui/stream'] })
    // A Flare profile (everything the Flare provider needs, no subagent runner): all
    // verbs, and only its own two streams.
    const flareProfile = bridgeCapabilities({
      sessionData: true,
      permissionPresets: true,
      agentPresets: true,
      flare: true,
      subagents: false,
    })
    expect(flareProfile).toEqual({
      version: PROTOCOL_VERSION,
      methods: ALL_METHODS,
      notifications: ['dsh-tui/stream', 'dsh-tui/worker-progress', 'dsh-tui/trunk-progress'],
    })
    // A DSH-base profile (`dsh-base` + `custom-web` + `subagents`): the core verbs,
    // session/fork and the subagent stream.
    const dstProfile = bridgeCapabilities({
      sessionData: true,
      permissionPresets: true,
      agentPresets: true,
      flare: false,
      subagents: true,
    })
    expect(dstProfile).toEqual({
      version: PROTOCOL_VERSION,
      methods: advertisedMethods({ sessionData: true, permissionPresets: true, agentPresets: true }),
      notifications: ['dsh-tui/stream', 'dsh-tui/subagent-progress'],
    })
    expect(dstProfile.methods).not.toContain('flare/btw')
  })
})
