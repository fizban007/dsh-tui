import { readFileSync } from 'node:fs'
import { describe, expect, it, vi } from 'vitest'
import {
  assertKnownPermissionPreset,
  permissionPresetNames,
  requirePermissionPresetService,
  resolveSetPermissionRequest,
  setSessionPermission,
  type PermissionPresetServiceLike,
} from '../src/bridge/permission.js'

/**
 * Wave 4A: `session/set-permission` lets a headless run apply `--permission <preset>` before
 * its first prompt (the TUI's path is the `/permission <preset>` slash command, which needs
 * a live turn). The verb calls the `permissionPresets` service's own `set(session, preset)`
 * — the durable switch that appends `permission/preset` and moves the sandbox-mode and
 * approval-policy knobs — and refuses unknown presets and absent services cleanly.
 */
describe('session/set-permission (Wave 4A)', () => {
  const SESSION = { id: 'session-1' }

  /** A fake `permissionPresets` service recording what it was asked to do. */
  function fakeService(overrides: Partial<PermissionPresetServiceLike> = {}) {
    const calls: Array<{ session: unknown; preset: string }> = []
    const service: PermissionPresetServiceLike = {
      names: ['read-only', 'workspace-write', 'danger-full-access'],
      set(session: unknown, preset: string) { calls.push({ session, preset }) },
      ...overrides,
    }
    return { service, calls }
  }

  it('reads the { sessionId, preset } parameters and trims the preset', () => {
    expect(resolveSetPermissionRequest({ sessionId: 's1', preset: 'read-only' })).toEqual({
      sessionId: 's1',
      preset: 'read-only',
    })
    expect(resolveSetPermissionRequest({ sessionId: 's1', preset: ' workspace-write ' })).toEqual({
      sessionId: 's1',
      preset: 'workspace-write',
    })
  })

  it('refuses a missing or empty sessionId and preset', () => {
    for (const params of [
      undefined,
      {},
      { preset: 'read-only' },
      { sessionId: '', preset: 'read-only' },
      { sessionId: 42, preset: 'read-only' },
      { sessionId: 's1' },
      { sessionId: 's1', preset: '' },
      { sessionId: 's1', preset: '   ' },
      { sessionId: 's1', preset: null },
      { sessionId: 's1', preset: 7 },
    ]) {
      expect(() => resolveSetPermissionRequest(params), JSON.stringify(params)).toThrow(TypeError)
    }
  })

  it('switches a session to a known preset and reports the resolved selection', async () => {
    const { service, calls } = fakeService({ current: () => 'read-only' })
    const sessionFor = vi.fn(async () => SESSION)
    const result = await setSessionPermission(
      service,
      { sessionId: 's1', preset: 'read-only' },
      sessionFor,
    )
    expect(sessionFor).toHaveBeenCalledTimes(1)
    expect(calls).toEqual([{ session: SESSION, preset: 'read-only' }])
    // The answer names what the session resolves to after the switch.
    expect(result).toEqual({ preset: 'read-only' })
  })

  it('answers with the requested preset when the service reports no current selection', async () => {
    const { service, calls } = fakeService()
    const result = await setSessionPermission(
      service,
      { sessionId: 's1', preset: 'workspace-write' },
      async () => SESSION,
    )
    expect(calls).toEqual([{ session: SESSION, preset: 'workspace-write' }])
    expect(result).toEqual({ preset: 'workspace-write' })
  })

  it('lets the service accept a preset it does not advertise by name', async () => {
    // A service that does not list its names delegates acceptance to its own `set`.
    const { service, calls } = fakeService({ names: undefined })
    await expect(setSessionPermission(
      service,
      { sessionId: 's1', preset: 'auto' },
      async () => SESSION,
    )).resolves.toEqual({ preset: 'auto' })
    expect(calls).toEqual([{ session: SESSION, preset: 'auto' }])
  })

  it('rejects an unknown preset naming the available ones, before provisioning a session', async () => {
    const { service, calls } = fakeService()
    const sessionFor = vi.fn(async () => SESSION)
    await expect(setSessionPermission(
      service,
      { sessionId: 's1', preset: 'bogus' },
      sessionFor,
    )).rejects.toThrow('unknown permission preset "bogus" (available: read-only, workspace-write, danger-full-access)')
    // Neither the session lookup nor the switch ran: an invalid request never creates a session.
    expect(sessionFor).not.toHaveBeenCalled()
    expect(calls).toEqual([])
  })

  it('needs the permissionPresets service and refuses cleanly when it is absent or lacks set()', async () => {
    const sessionFor = vi.fn(async () => SESSION)
    // Not mounted at all (a profile without permission presets).
    await expect(setSessionPermission(
      undefined,
      { sessionId: 's1', preset: 'workspace-write' },
      sessionFor,
    )).rejects.toThrow('session/set-permission needs the permissionPresets service in this profile')
    // A catalog-only service (no switch method) cannot serve the verb either.
    const catalogOnly = { catalog: () => ({ options: [] }) }
    await expect(setSessionPermission(
      catalogOnly,
      { sessionId: 's1', preset: 'workspace-write' },
      sessionFor,
    )).rejects.toThrow('session/set-permission needs the permissionPresets service in this profile')
    expect(sessionFor).not.toHaveBeenCalled()

    expect(() => requirePermissionPresetService(undefined)).toThrow(/needs the permissionPresets service/)
    expect(() => requirePermissionPresetService(null)).toThrow(/needs the permissionPresets service/)
    expect(() => requirePermissionPresetService(catalogOnly)).toThrow(/needs the permissionPresets service/)
    expect(requirePermissionPresetService(fakeService().service).set).toBeTypeOf('function')
  })

  it('propagates a service refusal from set() unchanged', async () => {
    // The real service throws for an unknown preset or a session it holds no live log for;
    // the verb surfaces that message rather than replacing it.
    const { service } = fakeService({
      set() { throw new Error('permission: no live session "s1"') },
    })
    await expect(setSessionPermission(
      service,
      { sessionId: 's1', preset: 'workspace-write' },
      async () => undefined,
    )).rejects.toThrow('permission: no live session "s1"')
  })

  it('filters advertised names to non-empty strings for the available-presets message', () => {
    const names = permissionPresetNames({ names: ['read-only', '', 3, 'workspace-write', null] })
    expect(names).toEqual(['read-only', 'workspace-write'])
    expect(permissionPresetNames({ names: [] })).toBeUndefined()
    expect(permissionPresetNames({})).toBeUndefined()
    expect(() => assertKnownPermissionPreset(
      { names: ['read-only', 'workspace-write'] },
      'danger-full-access',
    )).toThrow('unknown permission preset "danger-full-access" (available: read-only, workspace-write)')
  })

  it('is the path the bridge dispatches for session/set-permission (source guard)', () => {
    const source = readFileSync(new URL('../src/bridge/plugin.ts', import.meta.url), 'utf8')
    // The verb is dispatched to its handler, and the handler goes through the tested helper.
    expect(source).toContain('case BRIDGE_METHODS.sessionSetPermission: return this.setPermission(params)')
    expect(source).toContain('resolveSetPermissionRequest(params)')
    expect(source).toContain('setSessionPermission(')
    expect(source).toContain("this.service('permissionPresets')")
    // The service's own durable switch is what the helper calls.
    const helper = readFileSync(new URL('../src/bridge/permission.ts', import.meta.url), 'utf8')
    expect(helper).toContain('presets.set!(session, request.preset)')
  })
})
