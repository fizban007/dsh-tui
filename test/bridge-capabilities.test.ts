import { describe, expect, it } from 'vitest'
import { advertisedMethods, bridgeCapabilities, NOTIFICATIONS, PROTOCOL_VERSION } from '../src/bridge/capabilities.js'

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
  'permission/catalog',
  'preset/list',
  'preset/select',
  'flare/allow-session',
  'flare/btw',
  'flare/btw-cancel',
]

describe('bridge capability advertisement (audit B16)', () => {
  it('does not advertise session/fork when the profile has no sessionData service', () => {
    // No availability given at all: nothing optional is on, so nothing optional is listed.
    expect(advertisedMethods()).toEqual(ALWAYS_AVAILABLE)
    expect(advertisedMethods()).not.toContain('session/fork')
    expect(advertisedMethods({ sessionData: false })).toEqual(ALWAYS_AVAILABLE)
    // Only `sessionData` gates a verb — an unknown flag cannot add one.
    expect(advertisedMethods({ sessionData: false, other: true } as unknown as Parameters<typeof advertisedMethods>[0]))
      .toEqual(ALWAYS_AVAILABLE)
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
      'permission/catalog',
      'preset/list',
      'preset/select',
      'flare/allow-session',
      'flare/btw',
      'flare/btw-cancel',
    ])
    // The only difference between the two advertisements is the one verb.
    expect(methods).toHaveLength(ALWAYS_AVAILABLE.length + 1)
    expect(methods.filter(method => method !== 'session/fork')).toEqual(ALWAYS_AVAILABLE)
  })

  it('bridgeCapabilities carries the version and all three notification channels either way', () => {
    expect(bridgeCapabilities({ sessionData: false })).toEqual({
      version: PROTOCOL_VERSION,
      methods: ALWAYS_AVAILABLE,
      notifications: [...NOTIFICATIONS],
    })
    expect(bridgeCapabilities({ sessionData: true })).toEqual({
      version: PROTOCOL_VERSION,
      methods: advertisedMethods({ sessionData: true }),
      notifications: [...NOTIFICATIONS],
    })
    // Default (unknown profile): the conservative advertisement.
    expect(bridgeCapabilities().methods).toEqual(ALWAYS_AVAILABLE)
    expect(bridgeCapabilities().notifications).toHaveLength(3)
  })
})
