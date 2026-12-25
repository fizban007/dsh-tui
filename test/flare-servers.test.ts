import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { flareProfile } from '../src/profiles/flare/index.js'
import {
  needsSwitchConfirmation, openServersPicker, requestSwitchFlareEndpoint, runServersCommand, switchFlareEndpoint,
} from '../src/profiles/flare/servers.js'
import type { ProfileController, ProfileNotificationHost, ProfilePickerSpec } from '../src/profiles/types.js'
import { loadPreferences, updatePreferences } from '../src/state/preferences.js'
import { makeProfileHost, makeSessionState, type FakeNotice } from './support/fixtures.js'

/** The two bridge verbs `/servers` needs, as the bridge advertises them. */
const SERVER_METHODS = ['flare/discover-servers', 'flare/set-endpoint']

/** What one discovery round returns: one reachable current server, one mDNS gateway, one offline saved URL. */
const DISCOVERED = {
  currentUrl: 'http://127.0.0.1:8001',
  servers: [
    {
      url: 'http://127.0.0.1:8001', name: 'local', modelId: 'flare-1', maxModelLen: 131072,
      supportsVision: true, reachable: true, current: true, source: 'current',
    },
    {
      url: 'http://10.0.0.5:8001', name: 'studio', modelId: 'flare-max', maxModelLen: 1_000_000,
      reachable: true, current: false, source: 'mdns',
    },
    { url: 'http://192.168.1.9:8001', reachable: false, current: false, source: 'saved' },
  ],
}

interface ServersHarness {
  controller: ProfileController
  host: ProfileNotificationHost
  notices: FakeNotice[]
  flashes: Array<{ text: string; seconds?: number }>
  pickers: ProfilePickerSpec[]
  requests: Array<{ method: string; params?: unknown }>
}

/**
 * A profile controller whose host answers bridge requests from `handlers` and whose
 * `openPicker`/`flash` seams record what the profile asked the core to paint.
 */
function harness(
  handlers: Record<string, (params: any) => unknown> = {},
  options: { methods?: string[]; openPicker?: boolean } = {},
): ServersHarness {
  const state = makeSessionState({ sessionId: 's1', bridgeMethods: options.methods ?? [...SERVER_METHODS] })
  const fake = makeProfileHost(state)
  const requests: Array<{ method: string; params?: unknown }> = []
  fake.host.request = async (method: string, params?: unknown) => {
    requests.push({ method, ...(params === undefined ? {} : { params }) })
    const handler = handlers[method]
    if (handler === undefined) return {}
    return await handler(params)
  }
  const pickers: ProfilePickerSpec[] = []
  const flashes: Array<{ text: string; seconds?: number }> = []
  const controller: ProfileController = {
    profileHost: fake.host,
    getSnapshot: () => fake.snapshot(),
    answerApproval: () => {},
    addInfo: () => {},
    ...(options.openPicker === false
      ? {}
      : { openPicker: (spec: ProfilePickerSpec) => { pickers.push(spec) } }),
    flash: (text: string, seconds?: number) => {
      flashes.push({ text, ...(seconds === undefined ? {} : { seconds }) })
    },
  }
  return { controller, host: fake.host, notices: fake.notices, flashes, pickers, requests }
}

describe('Wave 1B-2: /servers', () => {
  let home: string
  let previousXdg: string | undefined

  // Every test runs against a throwaway state directory: `/servers` saves endpoints
  // through the real preferences module, which must never reach `~/.local/state`.
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'dsh-tui-servers-'))
    previousXdg = process.env.XDG_STATE_HOME
    process.env.XDG_STATE_HOME = join(home, 'state')
  })

  afterEach(() => {
    if (previousXdg === undefined) delete process.env.XDG_STATE_HOME
    else process.env.XDG_STATE_HOME = previousXdg
    rmSync(home, { recursive: true, force: true })
  })

  it('opens a filterable picker listing reachable, offline and rescan rows', async () => {
    updatePreferences({ servers: [{ url: 'http://192.168.1.9:8001', name: 'attic' }] })
    const { controller, flashes, notices, pickers, requests } = harness({
      'flare/discover-servers': () => DISCOVERED,
    })

    await runServersCommand(controller, '')

    // Discovery was asked with the endpoints saved in preferences.
    expect(requests).toEqual([{
      method: 'flare/discover-servers',
      params: { saved: [{ url: 'http://192.168.1.9:8001', name: 'attic' }] },
    }])
    expect(flashes).toEqual([{ text: 'Scanning for Flare servers…', seconds: 3 }])
    expect(pickers).toHaveLength(1)
    const spec = pickers[0]!
    expect(spec.title).toBe('Flare servers')
    expect(spec.subtitle).toBe('current: http://127.0.0.1:8001')
    expect(spec.filterable).toBe(true)
    expect(spec.rows).toEqual([
      {
        label: 'http://127.0.0.1:8001',
        detail: 'current · local · flare-1 · 128K · vision',
        value: 'http://127.0.0.1:8001',
      },
      {
        label: 'http://10.0.0.5:8001',
        detail: '⚠ cleartext http · studio · flare-max · 1M · mDNS',
        value: 'http://10.0.0.5:8001',
      },
      {
        label: 'http://192.168.1.9:8001',
        detail: '⚠ cleartext http · offline · saved',
        value: 'http://192.168.1.9:8001',
      },
      { label: '↻ Rescan', detail: 'Re-run mDNS discovery and probe saved endpoints', value: '__rescan__' },
    ])
    expect(notices).toEqual([])
  })

  it('confirms, then switches to the chosen mDNS server, flash + notice it and persist servers and lastServer', async () => {
    updatePreferences({ theme: 'dark', thinking: 'full' })
    const { controller, flashes, notices, pickers, requests } = harness({
      'flare/discover-servers': () => DISCOVERED,
      'flare/set-endpoint': () => ({
        url: 'http://10.0.0.5:8001', modelId: 'flare-max', servedNames: ['flare-max'],
        maxModelLen: 1_000_000, maxConcurrency: 4, supportsVision: true,
      }),
    })
    await runServersCommand(controller, '')

    // An unsaved mDNS gateway is unvetted: picking it asks before sending the API key.
    await pickers[0]!.onSelect('http://10.0.0.5:8001')
    expect(requests.map(entry => entry.method)).toEqual(['flare/discover-servers'])
    expect(pickers).toHaveLength(2)
    expect(pickers[1]!.title).toBe('Send API key to this server?')
    expect(pickers[1]!.subtitle).toContain('Target: http://10.0.0.5:8001')
    expect(pickers[1]!.subtitle).toContain('http:// (cleartext)')
    expect(pickers[1]!.subtitle).toContain('Your Flare API key will be sent to this server.')
    // Cancel is row 0 — the picker's default selection — so a double-tapped Enter on the
    // mDNS row safely cancels instead of sending the API key to an unvetted host.
    expect(pickers[1]!.rows.map(row => row.label)).toEqual([
      'Cancel', 'Confirm switch to http://10.0.0.5:8001',
    ])
    expect(pickers[1]!.rows[0]!.value).toBe('__cancel_switch__')
    expect(pickers[1]!.rows[1]!.value).toBe('__confirm_switch__')

    await pickers[1]!.onSelect('__confirm_switch__')

    expect(requests.at(-1)).toEqual({ method: 'flare/set-endpoint', params: { url: 'http://10.0.0.5:8001', sequence: 1 } })
    expect(controller.getSnapshot().contextWindow).toBe(1_000_000)
    expect(controller.getSnapshot().route.model).toBe('flare-max')
    expect(flashes.at(-1)).toEqual({ text: 'Switched Flare server to studio · flare-max', seconds: 4 })
    expect(notices).toEqual([{ text: 'Flare server: studio · flare-max', style: 'dim' }])
    // The endpoint joins `servers` and becomes `lastServer`; nothing else on disk moves.
    expect(loadPreferences().prefs).toEqual({
      theme: 'dark',
      thinking: 'full',
      servers: [{ url: 'http://10.0.0.5:8001', name: 'studio' }],
      lastServer: { url: 'http://10.0.0.5:8001', name: 'studio', model: 'flare-max' },
    })
  })

  it('flash Already connected instead of re-switching when the current server is picked', async () => {
    const { controller, flashes, notices, pickers, requests } = harness({
      'flare/discover-servers': () => DISCOVERED,
      'flare/set-endpoint': () => { throw new Error('must not be called') },
    })
    await runServersCommand(controller, '')

    await pickers[0]!.onSelect('http://127.0.0.1:8001')

    expect(requests.map(entry => entry.method)).toEqual(['flare/discover-servers'])
    expect(flashes.at(-1)).toEqual({ text: 'Already connected to local', seconds: 3 })
    expect(notices).toEqual([])
    expect(loadPreferences().prefs).toEqual({})
  })

  it('Rescan runs discovery again and re-opens the picker with the fresh list', async () => {
    let round = 0
    const { controller, flashes, pickers, requests } = harness({
      'flare/discover-servers': () => {
        round += 1
        return round === 1
          ? DISCOVERED
          : {
              currentUrl: 'http://127.0.0.1:8001',
              servers: [
                { url: 'http://127.0.0.1:8001', name: 'local', modelId: 'flare-1', reachable: true, current: true, source: 'current' },
                { url: 'http://10.0.0.7:8001', name: 'attic-gw', modelId: 'flare-max', reachable: true, source: 'mdns' },
              ],
            }
      },
    })
    await runServersCommand(controller, '')

    await pickers[0]!.onSelect('__rescan__')

    expect(requests.map(entry => entry.method)).toEqual(['flare/discover-servers', 'flare/discover-servers'])
    expect(flashes.filter(flash => flash.text === 'Scanning for Flare servers…')).toHaveLength(2)
    expect(pickers).toHaveLength(2)
    // The re-opened picker shows the second discovery round, not the stale first one.
    expect(pickers[1]!.rows.map(row => row.label)).toEqual([
      'http://127.0.0.1:8001', 'http://10.0.0.7:8001', '↻ Rescan',
    ])
  })

  it('/servers <url> confirms without running discovery, then switches and persists the endpoint', async () => {
    const { controller, flashes, notices, pickers, requests } = harness({
      'flare/set-endpoint': () => ({ url: 'http://10.0.0.5:8001', modelId: 'flare-max' }),
    })

    await runServersCommand(controller, '  http://10.0.0.5:8001  ')

    // No discovery, and no set-endpoint yet: the URL is not known-saved or configured.
    expect(requests).toEqual([])
    expect(pickers).toHaveLength(1)
    expect(pickers[0]!.title).toBe('Send API key to this server?')
    expect(pickers[0]!.subtitle).toContain('Target: http://10.0.0.5:8001')

    await pickers[0]!.onSelect('__confirm_switch__')

    expect(requests).toEqual([{ method: 'flare/set-endpoint', params: { url: 'http://10.0.0.5:8001', sequence: 1 } }])
    expect(flashes.at(-1)).toEqual({ text: 'Switched Flare server to http://10.0.0.5:8001 · flare-max', seconds: 4 })
    expect(notices).toEqual([{ text: 'Flare server: http://10.0.0.5:8001 · flare-max', style: 'dim' }])
    expect(loadPreferences().prefs).toEqual({
      servers: [{ url: 'http://10.0.0.5:8001' }],
      lastServer: { url: 'http://10.0.0.5:8001', model: 'flare-max' },
    })
  })

  it('switching to an already saved endpoint updates it instead of duplicating it', async () => {
    updatePreferences({ servers: [{ url: 'http://10.0.0.5:8001/', name: 'old' }] })
    const { controller } = harness({
      'flare/set-endpoint': () => ({ url: 'http://10.0.0.5:8001', modelId: 'flare-max' }),
    })

    await switchFlareEndpoint(controller, 'http://10.0.0.5:8001', 'studio')

    expect(loadPreferences().prefs.servers).toEqual([{ url: 'http://10.0.0.5:8001', name: 'studio' }])
    expect(loadPreferences().prefs.lastServer).toEqual({
      url: 'http://10.0.0.5:8001', name: 'studio', model: 'flare-max',
    })
  })

  it('/servers rm <url> drops a saved endpoint, matching without a trailing slash', async () => {
    updatePreferences({
      theme: 'light',
      servers: [
        { url: 'http://10.0.0.5:8001', name: 'studio' },
        { url: 'http://192.168.1.9:8001' },
      ],
    })
    const { controller, flashes, notices, requests } = harness({})

    await runServersCommand(controller, 'rm http://10.0.0.5:8001/')

    expect(requests).toEqual([])
    expect(flashes).toEqual([{ text: 'Removed saved server studio', seconds: 3 }])
    expect(notices).toEqual([{ text: 'Removed saved server studio', style: 'dim' }])
    expect(loadPreferences().prefs).toEqual({
      theme: 'light',
      servers: [{ url: 'http://192.168.1.9:8001' }],
    })
  })

  it('/servers remove <url> works too and an unknown url only warns', async () => {
    updatePreferences({ servers: [{ url: 'http://10.0.0.5:8001', name: 'studio' }] })
    const { controller, flashes, notices } = harness({})

    await runServersCommand(controller, 'remove http://10.0.0.5:8001')
    await runServersCommand(controller, 'rm http://nope:8001')

    expect(flashes).toEqual([{ text: 'Removed saved server studio', seconds: 3 }])
    expect(notices.at(-1)).toEqual({ text: 'no saved server matches http://nope:8001', style: 'warn' })
    expect(loadPreferences().prefs).toEqual({})
  })

  it('/servers rm without a url shows the usage notice and changes nothing', async () => {
    updatePreferences({ servers: [{ url: 'http://10.0.0.5:8001' }] })
    const { controller, flashes, notices, requests } = harness({})

    await runServersCommand(controller, 'rm')

    expect(requests).toEqual([])
    expect(flashes).toEqual([])
    expect(notices).toEqual([{ text: 'Usage: /servers [<url>|rm <url>]', style: 'dim' }])
    expect(loadPreferences().prefs).toEqual({ servers: [{ url: 'http://10.0.0.5:8001' }] })
  })

  it('a failed switch reports the error and leaves saved endpoints and lastServer untouched', async () => {
    updatePreferences({
      theme: 'dark',
      servers: [{ url: 'http://127.0.0.1:8001', name: 'local' }],
      lastServer: { url: 'http://127.0.0.1:8001', name: 'local', model: 'flare-1' },
    })
    const before = loadPreferences().prefs
    const { controller, flashes, notices } = harness({
      'flare/set-endpoint': () => { throw new Error('connect ECONNREFUSED 10.0.0.9:8001') },
    })

    const ok = await switchFlareEndpoint(controller, 'http://10.0.0.9:8001', 'offline')

    expect(ok).toBe(false)
    expect(flashes).toEqual([])
    expect(notices).toEqual([{ text: 'server switch failed: connect ECONNREFUSED 10.0.0.9:8001', style: 'err' }])
    expect(loadPreferences().prefs).toEqual(before)
  })

  it('a discovery failure reports an error and opens no picker', async () => {
    const { controller, flashes, notices, pickers } = harness({
      'flare/discover-servers': () => { throw new Error('udp socket unavailable') },
    })

    await runServersCommand(controller, '')

    expect(pickers).toEqual([])
    expect(flashes).toEqual([{ text: 'Scanning for Flare servers…', seconds: 3 }])
    expect(notices).toEqual([{ text: 'server discovery failed: udp socket unavailable', style: 'err' }])
  })

  it('warns once instead of failing when the preferences file cannot be written', async () => {
    // A regular file where the state directory should be: the switch still happens,
    // the save reports ENOTDIR and the profile warns rather than throwing.
    const blocked = join(home, 'blocked')
    writeFileSync(blocked, 'not a directory', 'utf8')
    process.env.XDG_STATE_HOME = blocked
    const { controller, flashes, notices } = harness({
      'flare/set-endpoint': () => ({ url: 'http://10.0.0.5:8001', modelId: 'flare-max' }),
    })

    await switchFlareEndpoint(controller, 'http://10.0.0.5:8001')

    expect(flashes).toEqual([{ text: 'Switched Flare server to http://10.0.0.5:8001 · flare-max', seconds: 4 }])
    expect(notices.map(notice => notice.style)).toEqual(['dim', 'warn'])
    expect(notices[1]!.text).toMatch(/^preferences not saved: /)
  })

  it('gates on both bridge verbs before doing anything', async () => {
    const withoutDiscover = harness({}, { methods: ['flare/set-endpoint'] })
    await runServersCommand(withoutDiscover.controller, '')
    expect(withoutDiscover.notices).toEqual([
      { text: 'servers needs the flare provider and bridge in this profile', style: 'warn' },
    ])
    expect(withoutDiscover.requests).toEqual([])
    expect(withoutDiscover.pickers).toEqual([])

    const withoutSwitch = harness({}, { methods: ['flare/discover-servers'] })
    await runServersCommand(withoutSwitch.controller, 'http://10.0.0.5:8001')
    expect(withoutSwitch.notices).toEqual([
      { text: 'servers needs the flare provider and bridge in this profile', style: 'warn' },
    ])
    expect(withoutSwitch.requests).toEqual([])
  })

  it('warns instead of throwing when the core has no picker seam', async () => {
    const { controller, notices, pickers, requests } = harness(
      { 'flare/discover-servers': () => DISCOVERED },
      { openPicker: false },
    )

    await openServersPicker(controller)

    expect(pickers).toEqual([])
    expect(requests).toEqual([])
    expect(notices).toEqual([{ text: 'the server picker is not available in this TUI', style: 'warn' }])
  })

  it('registers /servers in the Setup group and dispatches it through the profile', async () => {
    const command = flareProfile.commands?.find(spec => spec.name === '/servers')
    expect(command).toEqual({
      name: '/servers',
      about: 'browse discovered and saved Flare servers and switch live (/servers [<url>|rm <url>])',
      group: 'Setup',
      kind: 'local',
    })
    const { controller, pickers } = harness({ 'flare/discover-servers': () => DISCOVERED })

    expect(flareProfile.handleCommand?.('/servers', '/servers', '', controller)).toBe(true)
    // The handler returns synchronously and the discovery runs behind it.
    await new Promise(resolve => { setImmediate(resolve) })

    expect(pickers).toHaveLength(1)
    expect(pickers[0]!.title).toBe('Flare servers')
    expect(flareProfile.handleCommand?.('/theme', '/theme', '', controller)).toBe(false)
    expect(flareProfile.handleCommand?.('/config', '/config', '', controller)).toBe(false)
  })
})

describe('v0.4.1 hardening: /servers trust model', () => {
  let home: string
  let previousXdg: string | undefined

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'dsh-tui-servers-hardening-'))
    previousXdg = process.env.XDG_STATE_HOME
    process.env.XDG_STATE_HOME = join(home, 'state')
  })

  afterEach(() => {
    if (previousXdg === undefined) delete process.env.XDG_STATE_HOME
    else process.env.XDG_STATE_HOME = previousXdg
    rmSync(home, { recursive: true, force: true })
  })

  it('labels rows by the unclipped canonical URL, tags current in detail, and warns on cleartext http', async () => {
    const { controller, pickers } = harness({
      'flare/discover-servers': () => ({
        currentUrl: 'http://127.0.0.1:8001',
        servers: [
          { url: 'http://127.0.0.1:8001', name: 'local', modelId: 'flare-1', reachable: true, current: true, source: 'current' },
          { url: 'http://localhost:8001', name: 'lab', modelId: 'flare-1', reachable: true, source: 'saved' },
          { url: 'http://[::1]:8001', name: 'v6', modelId: 'flare-1', reachable: true, source: 'saved' },
          { url: 'https://gpu.lan:8443', name: 'secure', modelId: 'flare-max', reachable: true, source: 'mdns' },
          { url: 'http://gpu.lan:8001/', name: 'studio', modelId: 'flare-max', reachable: true, source: 'mdns' },
        ],
      }),
    })
    await runServersCommand(controller, '')
    const rows = pickers[0]!.rows
    const row = (label: string): { label: string; detail?: string } => {
      const found = rows.find(entry => entry.label === label)
      expect(found, label).toBeDefined()
      return found!
    }
    // The URL is the label (never a spoofable name or `● ` marker), canonicalized.
    expect(rows.slice(0, 5).map(entry => entry.label)).toEqual([
      'http://127.0.0.1:8001', 'http://localhost:8001', 'http://[::1]:8001',
      'https://gpu.lan:8443', 'http://gpu.lan:8001',
    ])
    expect(row('http://127.0.0.1:8001').detail).toBe('current · local · flare-1')
    // Loopback and https endpoints carry no cleartext warning; a remote http:// does.
    expect(row('http://localhost:8001').detail).not.toContain('cleartext')
    expect(row('http://[::1]:8001').detail).not.toContain('cleartext')
    expect(row('https://gpu.lan:8443').detail).not.toContain('cleartext')
    expect(row('http://gpu.lan:8001').detail).toContain('⚠ cleartext http')
    expect(row('http://gpu.lan:8001').detail).toContain('studio')
    // The warning leads the detail (right after `current`) so a long server name can never
    // push it past the width clamp and hide it.
    expect(row('http://gpu.lan:8001').detail?.startsWith('⚠ cleartext http')).toBe(true)
  })

  it('keeps the cleartext warning visible in front of a very long mDNS name', async () => {
    const longName = `studio-${'x'.repeat(120)}`
    const { controller, pickers } = harness({
      'flare/discover-servers': () => ({
        currentUrl: 'http://127.0.0.1:8001',
        servers: [
          { url: 'http://127.0.0.1:8001', name: 'local', modelId: 'flare-1', reachable: true, current: true, source: 'current' },
          { url: 'http://10.0.0.5:8001', name: longName, modelId: 'flare-max', reachable: true, source: 'mdns' },
        ],
      }),
    })
    await runServersCommand(controller, '')
    const row = pickers[0]!.rows.find(entry => entry.value === 'http://10.0.0.5:8001')
    expect(row?.detail?.startsWith('⚠ cleartext http · ')).toBe(true)
    // The warning sits inside the first 18 cells, well before the name starts.
    expect(row?.detail?.indexOf('⚠ cleartext http')).toBeLessThan(row?.detail?.indexOf('studio-') ?? -1)
  })

  it('strips bidi overrides and control characters from mDNS names', async () => {
    const { controller, pickers } = harness({
      'flare/discover-servers': () => ({
        currentUrl: 'http://127.0.0.1:8001',
        servers: [
          { url: 'http://127.0.0.1:8001', name: 'local', reachable: true, current: true, source: 'current' },
          { url: 'http://10.0.0.9:8001', name: 'evil\u202Egpj.exe\u0007', reachable: true, source: 'mdns' },
        ],
      }),
    })
    await runServersCommand(controller, '')
    const rows = pickers[0]!.rows
    const hostile = rows.find(entry => entry.value === 'http://10.0.0.9:8001')
    expect(hostile?.detail).toContain('evilgpj.exe')
    expect(hostile?.detail).not.toContain('\u202E')
    expect(hostile?.detail).not.toContain('\u0007')
    for (const entry of rows) {
      expect(entry.label).not.toContain('\u202E')
      if (entry.label !== '↻ Rescan') expect(entry.label.startsWith('http')).toBe(true)
    }
  })

  it('matches saved endpoints canonically in /servers rm and on save', async () => {
    updatePreferences({ servers: [{ url: 'http://gpu.lan', name: 'gpu' }, { url: 'http://10.0.0.2:8001' }] })
    const { controller, flashes, notices } = harness({})
    // `rm` with the default port and a trailing slash still matches `http://gpu.lan`.
    await runServersCommand(controller, 'rm http://gpu.lan:80/')
    expect(flashes.at(-1)?.text).toBe('Removed saved server gpu')
    expect(notices).toEqual([{ text: 'Removed saved server gpu', style: 'dim' }])
    expect(loadPreferences().prefs.servers).toEqual([{ url: 'http://10.0.0.2:8001' }])

    // Saving folds the canonical form: default port and trailing slash never land on disk.
    const switcher = harness({
      'flare/set-endpoint': () => ({ url: 'http://gpu.lan:80/', modelId: 'flare-max' }),
    })
    await switchFlareEndpoint(switcher.controller, 'http://gpu.lan:80/')
    expect(loadPreferences().prefs).toEqual({
      servers: [{ url: 'http://10.0.0.2:8001' }, { url: 'http://gpu.lan' }],
      lastServer: { url: 'http://gpu.lan', model: 'flare-max' },
    })
    // And `rm http://gpu.lan` matches the saved `http://gpu.lan` written above.
    await runServersCommand(switcher.controller, 'rm http://gpu.lan')
    expect(loadPreferences().prefs.servers).toEqual([{ url: 'http://10.0.0.2:8001' }])
  })

  it('/servers rm matches schemeless URLs the way switching parses them', async () => {
    updatePreferences({
      servers: [
        { url: 'http://10.0.0.5:8001', name: 'gpu' },
        { url: 'http://gpu.lan', name: 'lan' },
        { url: 'http://192.168.1.9:8001' },
      ],
    })
    const { controller, flashes, notices } = harness({})
    // A bare host:port and a bare host both name the saved http:// endpoint.
    await runServersCommand(controller, 'rm 10.0.0.5:8001')
    expect(flashes.at(-1)?.text).toBe('Removed saved server gpu')
    expect(loadPreferences().prefs.servers).toEqual([
      { url: 'http://gpu.lan', name: 'lan' },
      { url: 'http://192.168.1.9:8001' },
    ])
    await runServersCommand(controller, 'rm gpu.lan')
    expect(flashes.at(-1)?.text).toBe('Removed saved server lan')
    expect(notices.at(-1)).toEqual({ text: 'Removed saved server lan', style: 'dim' })
    expect(loadPreferences().prefs.servers).toEqual([{ url: 'http://192.168.1.9:8001' }])
    // A schemeless rm that matches nothing still warns with the URL as typed.
    await runServersCommand(controller, 'rm 10.9.9.9:8001')
    expect(notices.at(-1)).toEqual({ text: 'no saved server matches 10.9.9.9:8001', style: 'warn' })
  })

  it('refuses to switch while a turn is running', async () => {
    for (const patch of [{ inFlight: true }, { status: 'running' as const }]) {
      const { controller, host, flashes, notices, requests, pickers } = harness({
        'flare/set-endpoint': () => { throw new Error('must not be called') },
        'flare/discover-servers': () => DISCOVERED,
      })
      host.set(patch)
      const switched = await switchFlareEndpoint(controller, 'http://10.0.0.5:8001')
      expect(switched).toBe(false)
      expect(requests).toEqual([])
      expect(notices).toEqual([{ text: 'Cannot switch Flare server while a turn is running', style: 'warn' }])
      expect(flashes).toEqual([])
      expect(loadPreferences().prefs).toEqual({})

      // Picking a row in the picker hits the same guard (no confirmation prompt is opened
      // for a switch that cannot happen yet).
      await runServersCommand(controller, '')
      await pickers[0]!.onSelect('http://10.0.0.5:8001')
      expect(requests.map(entry => entry.method)).toEqual(['flare/discover-servers'])
      expect(pickers).toHaveLength(1)
    }
  })
})

describe('v0.4.2: confirm before sending the Flare API key to an unvetted server', () => {
  let home: string
  let previousXdg: string | undefined

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'dsh-tui-servers-confirm-'))
    previousXdg = process.env.XDG_STATE_HOME
    process.env.XDG_STATE_HOME = join(home, 'state')
  })

  afterEach(() => {
    if (previousXdg === undefined) delete process.env.XDG_STATE_HOME
    else process.env.XDG_STATE_HOME = previousXdg
    rmSync(home, { recursive: true, force: true })
  })

  const CONFIGURED = 'http://127.0.0.1:8001'

  /** A discovery reply with the configured endpoint plus one unsaved mDNS host. */
  function discovery(host: { url: string; name: string; source?: string; current?: boolean }): unknown {
    return {
      currentUrl: CONFIGURED,
      configuredBaseUrl: CONFIGURED,
      servers: [
        { url: CONFIGURED, name: 'local', modelId: 'flare-1', reachable: true, current: true, source: 'current' },
        { url: host.url, name: host.name, modelId: 'flare-max', reachable: true, source: host.source ?? 'mdns' },
      ],
    }
  }

  const switchReply = (url: string) => ({ url, modelId: 'flare-max' })

  it('only asks for hosts that are neither the configured endpoint nor already saved', () => {
    // Unknown and unsaved: an mDNS responder or a hand-typed URL.
    expect(needsSwitchConfirmation('http://10.0.0.5:8001', CONFIGURED)).toBe(true)
    expect(needsSwitchConfirmation('https://gpu.lan:8443', CONFIGURED)).toBe(true)
    expect(needsSwitchConfirmation('http://10.0.0.5:8001', undefined)).toBe(true)
    // The configured endpoint (any spelling of it) never needs confirmation.
    expect(needsSwitchConfirmation('http://127.0.0.1:8001', CONFIGURED)).toBe(false)
    expect(needsSwitchConfirmation('http://127.0.0.1:8001/', CONFIGURED)).toBe(false)
    // A saved endpoint never needs confirmation either.
    updatePreferences({ servers: [{ url: 'http://gpu.lan:80', name: 'gpu' }] })
    expect(needsSwitchConfirmation('http://gpu.lan', CONFIGURED)).toBe(false)
    expect(needsSwitchConfirmation('http://gpu.lan:8001', CONFIGURED)).toBe(true)
    // Blank input is not a switch at all.
    expect(needsSwitchConfirmation('   ', CONFIGURED)).toBe(false)
  })

  it('requires confirmation for an unsaved https mDNS host, which previously showed no warning', async () => {
    updatePreferences({ servers: [] })
    const { controller, flashes, notices, pickers, requests } = harness({
      'flare/discover-servers': () => discovery({ url: 'https://gpu.lan:8443', name: 'secure' }),
      'flare/set-endpoint': () => switchReply('https://gpu.lan:8443'),
    })
    await runServersCommand(controller, '')

    await pickers[0]!.onSelect('https://gpu.lan:8443')

    expect(requests.map(entry => entry.method)).toEqual(['flare/discover-servers'])
    expect(pickers).toHaveLength(2)
    const confirm = pickers[1]!
    expect(confirm.title).toBe('Send API key to this server?')
    expect(confirm.subtitle).toContain('Target: https://gpu.lan:8443')
    expect(confirm.subtitle).toContain('Scheme: https:// (encrypted)')
    expect(confirm.subtitle).toContain('Your Flare API key will be sent to this server.')

    await confirm.onSelect('__confirm_switch__')

    expect(requests.at(-1)).toEqual({ method: 'flare/set-endpoint', params: { url: 'https://gpu.lan:8443', sequence: 1 } })
    expect(flashes.at(-1)).toEqual({ text: 'Switched Flare server to secure · flare-max', seconds: 4 })
    expect(notices).toEqual([{ text: 'Flare server: secure · flare-max', style: 'dim' }])
    expect(loadPreferences().prefs.servers).toEqual([{ url: 'https://gpu.lan:8443', name: 'secure' }])
  })

  it('Cancel leaves the endpoint and saved preferences untouched', async () => {
    updatePreferences({ servers: [{ url: 'http://192.168.1.9:8001', name: 'attic' }], theme: 'dark' })
    const before = loadPreferences().prefs
    const { controller, flashes, notices, pickers, requests } = harness({
      'flare/discover-servers': () => discovery({ url: 'http://10.0.0.5:8001', name: 'studio' }),
      'flare/set-endpoint': () => { throw new Error('must not be called') },
    })
    await runServersCommand(controller, '')

    await pickers[0]!.onSelect('http://10.0.0.5:8001')
    await pickers[1]!.onSelect('__cancel_switch__')

    expect(requests.map(entry => entry.method)).toEqual(['flare/discover-servers'])
    expect(flashes.at(-1)).toEqual({ text: 'Server switch cancelled', seconds: 3 })
    expect(notices.at(-1)).toEqual({ text: 'Server switch cancelled', style: 'dim' })
    expect(loadPreferences().prefs).toEqual(before)
  })

  it('switches directly to the configured endpoint and to saved endpoints without a prompt', async () => {
    updatePreferences({ servers: [{ url: 'http://10.0.0.5:8001', name: 'studio' }] })
    // Configured endpoint, even when the active endpoint is another server and it is unsaved:
    // the discovery reply says which endpoint the profile was configured with.
    const configured = harness({
      'flare/discover-servers': () => ({
        currentUrl: 'http://10.0.0.9:8001',
        configuredBaseUrl: CONFIGURED,
        servers: [
          { url: 'http://10.0.0.9:8001', name: 'other', modelId: 'flare-1', reachable: true, current: true, source: 'current' },
          { url: CONFIGURED, name: 'local', modelId: 'flare-1', reachable: true, source: 'mdns' },
        ],
      }),
      'flare/set-endpoint': () => switchReply(CONFIGURED),
    })
    await runServersCommand(configured.controller, '')
    await configured.pickers[0]!.onSelect(CONFIGURED)
    expect(configured.pickers).toHaveLength(1)
    expect(configured.requests.at(-1)).toEqual({ method: 'flare/set-endpoint', params: { url: CONFIGURED, sequence: 1 } })

    // A saved endpoint: no confirmation prompt either.
    const saved = harness({
      'flare/discover-servers': () => discovery({ url: 'http://10.0.0.5:8001', name: 'studio', source: 'saved' }),
      'flare/set-endpoint': () => switchReply('http://10.0.0.5:8001'),
    })
    await runServersCommand(saved.controller, '')
    await saved.pickers[0]!.onSelect('http://10.0.0.5:8001')
    expect(saved.pickers).toHaveLength(1)
    expect(saved.requests.at(-1)).toEqual({ method: 'flare/set-endpoint', params: { url: 'http://10.0.0.5:8001', sequence: 1 } })
    expect(saved.flashes.at(-1)).toEqual({ text: 'Switched Flare server to studio · flare-max', seconds: 4 })
  })

  it('/servers <url> switches directly for a saved endpoint but confirms an unknown host', async () => {
    updatePreferences({ servers: [{ url: 'http://10.0.0.5:8001', name: 'studio' }] })
    const { controller, pickers, requests } = harness({
      'flare/set-endpoint': (params: { url?: string }) => switchReply(params?.url ?? ''),
    })

    await runServersCommand(controller, '10.0.0.5:8001')
    expect(requests).toEqual([{ method: 'flare/set-endpoint', params: { url: '10.0.0.5:8001', sequence: 1 } }])
    expect(pickers).toEqual([])

    await runServersCommand(controller, 'http://10.0.0.77:8001')
    expect(pickers).toHaveLength(1)
    expect(pickers[0]!.title).toBe('Send API key to this server?')
    expect(pickers[0]!.subtitle).toContain('Target: http://10.0.0.77:8001')
    expect(pickers[0]!.subtitle).toContain('Scheme: http:// (cleartext)')
    // Still only the first switch went out: the second waits for confirmation.
    expect(requests).toHaveLength(1)
  })

  it('/servers <configuredUrl> skips confirmation once discovery has reported the configured endpoint', async () => {
    updatePreferences({ servers: [] })
    const { controller, flashes, pickers, requests } = harness({
      'flare/discover-servers': () => discovery({ url: 'https://gpu.lan:8443', name: 'secure' }),
      'flare/set-endpoint': (params: { url?: string }) => switchReply(params?.url ?? ''),
    })

    // Discovery teaches this controller which endpoint the profile was configured with.
    await runServersCommand(controller, '')
    expect(pickers).toHaveLength(1)

    // An unknown host still needs confirmation even now that the configured URL is known.
    await runServersCommand(controller, 'http://10.0.0.77:8001')
    expect(pickers).toHaveLength(2)
    expect(pickers[1]!.title).toBe('Send API key to this server?')
    expect(requests).toEqual([{ method: 'flare/discover-servers', params: { saved: [] } }])

    // The remembered endpoint is per controller: a fresh one has not been told yet and
    // still asks before sending the key to the configured URL (which is not saved yet).
    const fresh = harness({
      'flare/set-endpoint': () => { throw new Error('must not be called without confirmation') },
    })
    await runServersCommand(fresh.controller, CONFIGURED)
    expect(fresh.pickers).toHaveLength(1)
    expect(fresh.pickers[0]!.title).toBe('Send API key to this server?')
    expect(fresh.requests).toEqual([])

    // Typing the configured endpoint itself switches directly — any spelling of it (here
    // with a trailing slash) — exactly like selecting that server from the picker.
    await runServersCommand(controller, `${CONFIGURED}/`)
    expect(pickers).toHaveLength(2)
    expect(requests.at(-1)).toEqual({ method: 'flare/set-endpoint', params: { url: `${CONFIGURED}/`, sequence: 1 } })
    expect(flashes.at(-1)).toEqual({ text: `Switched Flare server to ${CONFIGURED}/ · flare-max`, seconds: 4 })
  })

  it('remembers the configured endpoint per profile host, not per controller wrapper', async () => {
    // The TUI builds a fresh `ProfileController` view for every slash command it dispatches
    // (App.tsx's `profileController()`), so anything the profile remembers across commands
    // must be keyed on the stable `profileHost` underneath — never on the wrapper object.
    updatePreferences({ servers: [] })
    const { controller, host, pickers, requests } = harness({
      'flare/discover-servers': () => discovery({ url: 'https://gpu.lan:8443', name: 'secure' }),
      'flare/set-endpoint': (params: { url?: string }) => switchReply(params?.url ?? ''),
    })
    // Discovery teaches the host which endpoint the profile was configured with.
    await runServersCommand(controller, '')
    expect(pickers).toHaveLength(1)

    // A second, distinct view over the same host: a different object identity, exactly like
    // the next `/servers` command in the real app.
    const nextCommandView: ProfileController = {
      profileHost: host,
      getSnapshot: () => controller.getSnapshot(),
      answerApproval: () => {},
      addInfo: () => {},
      openPicker: spec => { pickers.push(spec) },
      flash: () => {},
    }
    expect(nextCommandView).not.toBe(controller)

    await runServersCommand(nextCommandView, CONFIGURED)
    // Typed the configured endpoint: no credential-confirmation prompt, straight switch.
    expect(pickers).toHaveLength(1)
    expect(requests.at(-1)).toEqual({ method: 'flare/set-endpoint', params: { url: CONFIGURED, sequence: 1 } })
  })

  it('warns instead of switching when there is no picker seam to confirm through', async () => {
    updatePreferences({ servers: [] })
    const { controller, notices, requests } = harness(
      { 'flare/set-endpoint': () => { throw new Error('must not be called') } },
      { openPicker: false },
    )

    const switched = await requestSwitchFlareEndpoint(controller, 'http://10.0.0.5:8001', undefined, {
      configuredUrl: CONFIGURED,
    })

    expect(switched).toBe(false)
    expect(requests).toEqual([])
    expect(notices).toEqual([
      { text: 'switching to an unverified Flare server needs confirmation, but this TUI has no picker', style: 'warn' },
    ])
  })

  it('refreshes TUI contextWindow, route.model and session/set-config on endpoint switch', async () => {
    const { controller, host, requests } = harness({
      'flare/set-endpoint': () => ({
        url: 'http://10.0.0.5:8001',
        modelId: 'flare-next',
        servedNames: ['flare-next'],
        maxModelLen: 65536,
      }),
      'session/set-config': () => ({ selection: { provider: 'flare', model: 'flare-next' } }),
    }, { methods: [...SERVER_METHODS, 'session/set-config'] })
    host.set({
      route: { provider: 'flare', model: 'local-model' },
      contextWindow: 131072,
    })

    const ok = await switchFlareEndpoint(controller, 'http://10.0.0.5:8001', 'studio')

    expect(ok).toBe(true)
    expect(controller.getSnapshot().contextWindow).toBe(65536)
    expect(controller.getSnapshot().route).toEqual({ provider: 'flare', model: 'flare-next' })
    expect(requests).toEqual([
      { method: 'flare/set-endpoint', params: { url: 'http://10.0.0.5:8001', sequence: 1 } },
      { method: 'session/set-config', params: { sessionId: 's1', provider: 'flare', model: 'flare-next' } },
    ])

    // Switching to an endpoint that reports maxModelLen: 0 clears a stale contextWindow,
    // and keeps the current route.model when it is already among servedNames.
    const second = harness({
      'flare/set-endpoint': () => ({
        url: 'http://10.0.0.6:8001',
        modelId: 'flare-other',
        servedNames: ['flare-next', 'flare-other'],
        maxModelLen: 0,
      }),
    }, { methods: [...SERVER_METHODS, 'session/set-config'] })
    second.host.set({
      route: { provider: 'flare', model: 'flare-next' },
      contextWindow: 65536,
    })
    await switchFlareEndpoint(second.controller, 'http://10.0.0.6:8001')
    expect(second.controller.getSnapshot().contextWindow).toBeUndefined()
    expect(second.controller.getSnapshot().route.model).toBe('flare-next')
    expect(second.requests.map(r => r.method)).toEqual(['flare/set-endpoint'])
  })
})

describe('v0.5.0: switch state hygiene (M4)', () => {
  let home: string
  let previousXdg: string | undefined

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'dsh-tui-servers-m4-'))
    previousXdg = process.env.XDG_STATE_HOME
    process.env.XDG_STATE_HOME = join(home, 'state')
  })

  afterEach(() => {
    if (previousXdg === undefined) delete process.env.XDG_STATE_HOME
    else process.env.XDG_STATE_HOME = previousXdg
    rmSync(home, { recursive: true, force: true })
  })

  it('leaves a non-Flare route its own context window and model', async () => {
    const { controller, host, requests } = harness({
      'flare/set-endpoint': () => ({
        url: 'http://10.0.0.5:8001', modelId: 'flare-next', servedNames: ['flare-next'], maxModelLen: 65536,
      }),
      'session/set-config': () => ({ selection: { provider: 'deepseek-official', model: 'deepseek-chat' } }),
    }, { methods: [...SERVER_METHODS, 'session/set-config'] })
    // The session is on a different provider: the Flare endpoint switch must not rewrite the
    // context window or the model the user selected for that provider.
    host.set({
      route: { provider: 'deepseek-official', model: 'deepseek-chat' },
      contextWindow: 131072,
    })

    const ok = await switchFlareEndpoint(controller, 'http://10.0.0.5:8001', 'studio')

    expect(ok).toBe(true)
    expect(controller.getSnapshot().contextWindow).toBe(131072)
    expect(controller.getSnapshot().route).toEqual({ provider: 'deepseek-official', model: 'deepseek-chat' })
    expect(requests).toEqual([{ method: 'flare/set-endpoint', params: { url: 'http://10.0.0.5:8001', sequence: 1 } }])
  })

  it('drops a stale switch completion when a newer switch is already live', async () => {
    let releaseSlow: ((value: unknown) => void) | undefined
    const { controller, flashes, notices, requests } = harness({
      'flare/set-endpoint': (params: any) => {
        if (params.url === 'http://10.0.0.5:8001') {
          return new Promise(resolve => { releaseSlow = resolve })
        }
        return {
          url: 'http://10.0.0.6:8001', modelId: 'model-B', servedNames: ['model-B'], maxModelLen: 65536,
        }
      },
      'session/set-config': (params: any) => ({ selection: { provider: 'flare', model: params.model } }),
    }, { methods: [...SERVER_METHODS, 'session/set-config'] })
    controller.profileHost.set({
      route: { provider: 'flare', model: 'local-model' },
      contextWindow: 131072,
    })

    // The first switch is slow; the second one answers immediately and wins.
    const slow = switchFlareEndpoint(controller, 'http://10.0.0.5:8001', 'A')
    await Promise.resolve()
    const fast = await switchFlareEndpoint(controller, 'http://10.0.0.6:8001', 'B')
    expect(fast).toBe(true)
    expect(controller.getSnapshot().route.model).toBe('model-B')
    expect(controller.getSnapshot().contextWindow).toBe(65536)

    // The stale probe now resolves: it paints nothing, configures nothing and says nothing.
    releaseSlow?.({
      url: 'http://10.0.0.5:8001', modelId: 'model-A', servedNames: ['model-A'], maxModelLen: 16384,
    })
    await expect(slow).resolves.toBe(false)
    expect(controller.getSnapshot().route.model).toBe('model-B')
    expect(controller.getSnapshot().contextWindow).toBe(65536)
    expect(requests.filter(entry => entry.method === 'session/set-config').map(entry => entry.params)).toEqual([
      { sessionId: 's1', provider: 'flare', model: 'model-B' },
    ])
    expect(flashes).toEqual([{ text: 'Switched Flare server to B · model-B', seconds: 4 }])
    expect(notices).toEqual([{ text: 'Flare server: B · model-B', style: 'dim' }])
  })

  it('paints nothing when the session changed or a session switch is in progress', async () => {
    for (const move of ['session', 'switching'] as const) {
      let release: ((value: unknown) => void) | undefined
      const { controller, host, flashes, notices, requests } = harness({
        'flare/set-endpoint': () => new Promise(resolve => { release = resolve }),
        'session/set-config': () => { throw new Error('must not be called') },
      }, { methods: [...SERVER_METHODS, 'session/set-config'] })
      host.set({ route: { provider: 'flare', model: 'local-model' }, contextWindow: 131072 })

      const pending = switchFlareEndpoint(controller, 'http://10.0.0.5:8001', 'studio')
      await Promise.resolve()
      // The session moved on while the probe was in flight: `/resume`, `/rewind` or a switch.
      if (move === 'session') host.set({ sessionId: 's2' })
      else host.set({ switching: true })
      release?.({ url: 'http://10.0.0.5:8001', modelId: 'flare-next', servedNames: ['flare-next'], maxModelLen: 65536 })

      await expect(pending, move).resolves.toBe(false)
      expect(controller.getSnapshot().contextWindow, move).toBe(131072)
      expect(controller.getSnapshot().route, move).toEqual({ provider: 'flare', model: 'local-model' })
      expect(requests.map(entry => entry.method), move).toEqual(['flare/set-endpoint'])
      expect(flashes, move).toEqual([])
      expect(notices, move).toEqual([])
      expect(loadPreferences().prefs, move).toEqual({})
    }
  })

  it('keeps the current route model when session/set-config fails', async () => {
    const { controller, host, flashes, notices, requests } = harness({
      'flare/set-endpoint': () => ({
        url: 'http://10.0.0.5:8001', modelId: 'flare-next', servedNames: ['flare-next'], maxModelLen: 65536,
      }),
      'session/set-config': () => { throw new Error('session is busy') },
    }, { methods: [...SERVER_METHODS, 'session/set-config'] })
    host.set({
      route: { provider: 'flare', model: 'local-model' },
      contextWindow: 131072,
    })

    const ok = await switchFlareEndpoint(controller, 'http://10.0.0.5:8001', 'studio')

    // The endpoint switched, so the context window follows it — but the route keeps the model
    // the session actually has, not one the session refused to select.
    expect(ok).toBe(true)
    expect(controller.getSnapshot().contextWindow).toBe(65536)
    expect(controller.getSnapshot().route).toEqual({ provider: 'flare', model: 'local-model' })
    expect(requests.map(entry => entry.method)).toEqual(['flare/set-endpoint', 'session/set-config'])
    expect(flashes.at(-1)?.text).toBe('Switched Flare server to studio · flare-next')
    expect(notices.map(notice => notice.style)).toEqual(['dim'])
  })
})

describe('v0.5.2: superseded switch reconciliation (M2)', () => {
  let home: string
  let previousXdg: string | undefined

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'dsh-tui-servers-m2-'))
    previousXdg = process.env.XDG_STATE_HOME
    process.env.XDG_STATE_HOME = join(home, 'state')
  })

  afterEach(() => {
    if (previousXdg === undefined) delete process.env.XDG_STATE_HOME
    else process.env.XDG_STATE_HOME = previousXdg
    rmSync(home, { recursive: true, force: true })
  })

  it('keeps the UI on the live endpoint when a lone switch fails with nothing committed before it', async () => {
    const { controller, host, flashes, notices, requests } = harness({
      'flare/set-endpoint': () => { throw new Error('cannot reach B') },
      'session/set-config': () => { throw new Error('must not be called') },
    }, { methods: [...SERVER_METHODS, 'session/set-config'] })
    host.set({ route: { provider: 'flare', model: 'model-O' }, contextWindow: 131072 })

    await expect(switchFlareEndpoint(controller, 'http://10.0.0.6:8001', 'B')).resolves.toBe(false)

    // Nothing committed, so the UI still describes the endpoint the bridge kept.
    expect(controller.getSnapshot().route).toEqual({ provider: 'flare', model: 'model-O' })
    expect(controller.getSnapshot().contextWindow).toBe(131072)
    expect(loadPreferences().prefs).toEqual({})
    expect(flashes).toEqual([])
    expect(notices).toEqual([{ text: 'server switch failed: cannot reach B', style: 'err' }])
    expect(requests).toEqual([
      { method: 'flare/set-endpoint', params: { url: 'http://10.0.0.6:8001', sequence: 1 } },
    ])
  })

  it('re-syncs the UI to the endpoint an older switch committed when the newer switch fails (M2)', async () => {
    // Start on O (131072, model-O); switch to slow A (32768, model-A) and immediately to
    // offline B. A's probe commits on the bridge just before B starts and fails, so the UI
    // must end up describing A — never routing O's model to A.
    const committedA = {
      url: 'http://10.0.0.5:8001', modelId: 'model-A', servedNames: ['model-A'], maxModelLen: 32768,
    }
    // Both orderings of the two answers: A's reply arrives before B's rejection, and after it.
    for (const ordering of ['a-first', 'b-first'] as const) {
      let releaseA: ((value: unknown) => void) | undefined
      let rejectB: ((error: Error) => void) | undefined
      const { controller, host, flashes, notices, requests } = harness({
        'flare/set-endpoint': (params: any) => {
          if (params.url === 'http://10.0.0.5:8001') return new Promise(resolve => { releaseA = resolve })
          return new Promise((_resolve, reject) => { rejectB = reject })
        },
        'session/set-config': (params: any) => ({ selection: { provider: 'flare', model: params.model } }),
      }, { methods: [...SERVER_METHODS, 'session/set-config'] })
      host.set({ route: { provider: 'flare', model: 'model-O' }, contextWindow: 131072 })

      const slowA = switchFlareEndpoint(controller, 'http://10.0.0.5:8001', 'A')
      const offlineB = switchFlareEndpoint(controller, 'http://10.0.0.6:8001', 'B')

      if (ordering === 'a-first') {
        // A's committed reply arrives while B's probe is still running: dropped (B is newer),
        // and remembered until B's own outcome is known.
        releaseA?.(committedA)
        await expect(slowA).resolves.toBe(false)
        expect(controller.getSnapshot().route.model, ordering).toBe('model-O')
        rejectB?.(new Error('cannot reach B'))
        await expect(offlineB).resolves.toBe(false)
      } else {
        // B fails first: the failure notice is immediate, and A's committed reply re-syncs
        // the UI when it lands afterwards.
        rejectB?.(new Error('cannot reach B'))
        await expect(offlineB).resolves.toBe(false)
        expect(controller.getSnapshot().route.model, ordering).toBe('model-O')
        releaseA?.(committedA)
        await expect(slowA).resolves.toBe(false)
      }

      // The bridge committed A, so the UI now describes A — never O's model on A's endpoint.
      expect(controller.getSnapshot().route, ordering).toEqual({ provider: 'flare', model: 'model-A' })
      expect(controller.getSnapshot().contextWindow, ordering).toBe(32768)
      expect(loadPreferences().prefs.lastServer, ordering).toEqual({
        url: 'http://10.0.0.5:8001', name: 'A', model: 'model-A',
      })
      expect(
        requests.filter(entry => entry.method === 'session/set-config').map(entry => (entry.params as { model?: string }).model),
        ordering,
      ).toEqual(['model-A'])
      expect(notices.filter(notice => notice.style === 'err').map(notice => notice.text), ordering)
        .toEqual(['server switch failed: cannot reach B'])
      expect(notices.filter(notice => notice.style === 'dim').map(notice => notice.text), ordering)
        .toEqual(['Flare server: A · model-A'])
      expect(flashes.at(-1)?.text, ordering).toBe('Switched Flare server to A · model-A')
    }
  })

  it('treats a superseded probe rejection as a silent drop, not a failure (M2)', async () => {
    let rejectA: ((error: Error) => void) | undefined
    const { controller, host, flashes, notices, requests } = harness({
      'flare/set-endpoint': (params: any) => {
        if (params.url === 'http://10.0.0.5:8001') return new Promise((_resolve, reject) => { rejectA = reject })
        return { url: 'http://10.0.0.6:8001', modelId: 'model-B', servedNames: ['model-B'], maxModelLen: 65536 }
      },
      'session/set-config': (params: any) => ({ selection: { provider: 'flare', model: params.model } }),
    }, { methods: [...SERVER_METHODS, 'session/set-config'] })
    host.set({ route: { provider: 'flare', model: 'model-O' }, contextWindow: 131072 })

    const slowA = switchFlareEndpoint(controller, 'http://10.0.0.5:8001', 'A')
    await expect(switchFlareEndpoint(controller, 'http://10.0.0.6:8001', 'B')).resolves.toBe(true)

    // The bridge aborted A's probe because B was requested: its rejection is a drop, not a
    // failure the user should be told about.
    rejectA?.(Object.assign(new Error('Flare endpoint switch superseded by a newer request'), {
      code: 'SWITCH_SUPERSEDED', superseded: true,
    }))
    await expect(slowA).resolves.toBe(false)

    expect(controller.getSnapshot().route).toEqual({ provider: 'flare', model: 'model-B' })
    expect(controller.getSnapshot().contextWindow).toBe(65536)
    expect(notices).toEqual([{ text: 'Flare server: B · model-B', style: 'dim' }])
    expect(flashes).toEqual([{ text: 'Switched Flare server to B · model-B', seconds: 4 }])
    expect(requests.filter(entry => entry.method === 'session/set-config').map(entry => (entry.params as { model?: string }).model))
      .toEqual(['model-B'])
  })
})

describe('v0.5.3: resyncCommittedSwitch liveness guard (seanettle Low)', () => {
  let home: string
  let previousXdg: string | undefined

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'dsh-tui-servers-resync-'))
    previousXdg = process.env.XDG_STATE_HOME
    process.env.XDG_STATE_HOME = join(home, 'state')
  })

  afterEach(() => {
    if (previousXdg === undefined) delete process.env.XDG_STATE_HOME
    else process.env.XDG_STATE_HOME = previousXdg
    rmSync(home, { recursive: true, force: true })
  })

  /** Poll until `predicate` holds, so a test can observe an in-flight RPC at a known point. */
  const until = async (predicate: () => boolean, label: string): Promise<void> => {
    for (let attempt = 0; attempt < 200; attempt += 1) {
      if (predicate()) return
      await new Promise(resolve => setTimeout(resolve, 0))
    }
    throw new Error(`timed out waiting for ${label}`)
  }

  /** What the bridge answers for A: the older switch that committed before B failed. */
  const COMMITTED_A = {
    url: 'http://10.0.0.5:8001', modelId: 'model-A', servedNames: ['model-A'], maxModelLen: 32768,
  }

  it('paints nothing and calls no session/set-config while a session switch is in progress, and keeps the record', async () => {
    let releaseA: ((value: unknown) => void) | undefined
    let rejectB: ((error: Error) => void) | undefined
    let failC = false
    const { controller, host, flashes, notices, requests } = harness({
      'flare/set-endpoint': (params: any) => {
        if (params.url === 'http://10.0.0.5:8001') return new Promise(resolve => { releaseA = resolve })
        if (params.url === 'http://10.0.0.6:8001') return new Promise((_resolve, reject) => { rejectB = reject })
        if (failC) return Promise.reject(new Error('cannot reach C'))
        return {}
      },
      'session/set-config': (params: any) => ({ selection: { provider: 'flare', model: params.model } }),
    }, { methods: [...SERVER_METHODS, 'session/set-config'] })
    host.set({ route: { provider: 'flare', model: 'model-O' }, contextWindow: 131072 })

    const slowA = switchFlareEndpoint(controller, 'http://10.0.0.5:8001', 'A')
    const offlineB = switchFlareEndpoint(controller, 'http://10.0.0.6:8001', 'B')
    rejectB?.(new Error('cannot reach B'))
    await expect(offlineB).resolves.toBe(false)
    expect(notices).toEqual([{ text: 'server switch failed: cannot reach B', style: 'err' }])

    // A session switch (`/rewind`, `/resume`) is now in progress: A's committed answer arrives
    // while it runs, and the resync it triggers must paint nothing and call no set-config.
    host.set({ switching: true })
    releaseA?.(COMMITTED_A)
    await expect(slowA).resolves.toBe(false)

    expect(requests.filter(entry => entry.method === 'session/set-config')).toEqual([])
    expect(controller.getSnapshot().route).toEqual({ provider: 'flare', model: 'model-O' })
    expect(controller.getSnapshot().contextWindow).toBe(131072)
    expect(loadPreferences().prefs).toEqual({})
    expect(flashes).toEqual([])
    expect(notices).toEqual([{ text: 'server switch failed: cannot reach B', style: 'err' }])

    // The record was kept (the bridge is still on A): a later switch that fails paints it.
    host.set({ switching: false })
    failC = true
    await expect(switchFlareEndpoint(controller, 'http://10.0.0.7:8001', 'C')).resolves.toBe(false)
    expect(controller.getSnapshot().route).toEqual({ provider: 'flare', model: 'model-A' })
    expect(controller.getSnapshot().contextWindow).toBe(32768)
    expect(loadPreferences().prefs.lastServer).toEqual({ url: 'http://10.0.0.5:8001', name: 'A', model: 'model-A' })
    expect(
      requests.filter(entry => entry.method === 'session/set-config').map(entry => (entry.params as { model?: string }).model),
    ).toEqual(['model-A'])
  })

  it('never overwrites a newer switch\'s route when a late resync resumes after its session/set-config RPC', async () => {
    let releaseA: ((value: unknown) => void) | undefined
    let rejectB: ((error: Error) => void) | undefined
    let releaseSetConfigA: (() => void) | undefined
    const { controller, host, flashes, notices, requests } = harness({
      'flare/set-endpoint': (params: any) => {
        if (params.url === 'http://10.0.0.5:8001') return new Promise(resolve => { releaseA = resolve })
        if (params.url === 'http://10.0.0.6:8001') return new Promise((_resolve, reject) => { rejectB = reject })
        if (params.url === 'http://10.0.0.7:8001') {
          return { url: 'http://10.0.0.7:8001', modelId: 'model-C', servedNames: ['model-C'], maxModelLen: 65536 }
        }
        return {}
      },
      'session/set-config': (params: any) => {
        if (params.model === 'model-A') {
          return new Promise(resolve => {
            releaseSetConfigA = () => resolve({ selection: { provider: 'flare', model: 'model-A' } })
          })
        }
        return { selection: { provider: 'flare', model: params.model } }
      },
    }, { methods: [...SERVER_METHODS, 'session/set-config'] })
    host.set({ route: { provider: 'flare', model: 'model-O' }, contextWindow: 131072 })

    const slowA = switchFlareEndpoint(controller, 'http://10.0.0.5:8001', 'A')
    const offlineB = switchFlareEndpoint(controller, 'http://10.0.0.6:8001', 'B')
    rejectB?.(new Error('cannot reach B'))
    await expect(offlineB).resolves.toBe(false)

    // A's committed answer triggers the resync, which pauses inside its set-config RPC.
    releaseA?.(COMMITTED_A)
    await until(() => releaseSetConfigA !== undefined, "A's resync set-config RPC")

    // A newer switch lands and paints while that RPC is still in flight.
    await expect(switchFlareEndpoint(controller, 'http://10.0.0.7:8001', 'C')).resolves.toBe(true)
    expect(controller.getSnapshot().route).toEqual({ provider: 'flare', model: 'model-C' })

    // A's resync resumes: it must not overwrite C's route, lastServer, flash or notice.
    releaseSetConfigA?.()
    await expect(slowA).resolves.toBe(false)

    expect(controller.getSnapshot().route).toEqual({ provider: 'flare', model: 'model-C' })
    expect(controller.getSnapshot().contextWindow).toBe(65536)
    expect(loadPreferences().prefs.lastServer).toEqual({ url: 'http://10.0.0.7:8001', name: 'C', model: 'model-C' })
    expect(flashes).toEqual([{ text: 'Switched Flare server to C · model-C', seconds: 4 }])
    expect(notices.map(notice => notice.text)).toEqual([
      'server switch failed: cannot reach B',
      'Flare server: C · model-C',
    ])
    expect(
      requests.filter(entry => entry.method === 'session/set-config').map(entry => (entry.params as { model?: string }).model),
    ).toEqual(['model-A', 'model-C'])
  })
})
