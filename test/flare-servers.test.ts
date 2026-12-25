import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { flareProfile } from '../src/profiles/flare/index.js'
import { openServersPicker, runServersCommand, switchFlareEndpoint } from '../src/profiles/flare/servers.js'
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

  it('switches to the chosen server, flash + notice it and persist servers and lastServer', async () => {
    updatePreferences({ theme: 'dark', thinking: 'full' })
    const { controller, flashes, notices, pickers, requests } = harness({
      'flare/discover-servers': () => DISCOVERED,
      'flare/set-endpoint': () => ({
        url: 'http://10.0.0.5:8001', modelId: 'flare-max', servedNames: ['flare-max'],
        maxModelLen: 1_000_000, maxConcurrency: 4, supportsVision: true,
      }),
    })
    await runServersCommand(controller, '')

    await pickers[0]!.onSelect('http://10.0.0.5:8001')

    expect(requests.at(-1)).toEqual({ method: 'flare/set-endpoint', params: { url: 'http://10.0.0.5:8001' } })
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

  it('/servers <url> switches directly without running discovery', async () => {
    const { controller, flashes, notices, requests } = harness({
      'flare/set-endpoint': () => ({ url: 'http://10.0.0.5:8001', modelId: 'flare-max' }),
    })

    await runServersCommand(controller, '  http://10.0.0.5:8001  ')

    expect(requests).toEqual([{ method: 'flare/set-endpoint', params: { url: 'http://10.0.0.5:8001' } }])
    expect(flashes).toEqual([{ text: 'Switched Flare server to http://10.0.0.5:8001 · flare-max', seconds: 4 }])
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

      // Picking a row in the picker hits the same guard.
      await runServersCommand(controller, '')
      await pickers[0]!.onSelect('http://10.0.0.5:8001')
      expect(requests.map(entry => entry.method)).toEqual(['flare/discover-servers'])
    }
  })
})
