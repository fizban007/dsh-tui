import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { bridgeCapabilities } from '../src/bridge/capabilities.js'
import { menuMatches, resolveCommand, shownCommands } from '../src/core/commands.js'
import { helpCommandLines, menuLines, profileShortcuts, SHORTCUTS } from '../src/ui/chrome.js'
import { PALETTES } from '../src/ui/theme.js'
import type { SessionController, SessionState } from '../src/ui/controller.js'
import type { DshRow } from '../src/types.js'
import { dstProfile } from '../src/profiles/dst/index.js'
import { flareProfile } from '../src/profiles/flare/index.js'
import { resolveProfile } from '../src/profiles/resolve.js'
import type { ProfileExtension, ProfileNotificationHost } from '../src/profiles/types.js'
import { makeProfileHost as fakeHost, sessionStateFactory } from './support/fixtures.js'

const PALETTE = PALETTES.dark

const stateWith = sessionStateFactory({
  profile: 'target', dshProfile: 'dst',
  bridgeMethods: [],
  profileExtension: undefined,
})

function row(id: string, name: string, disabled = false): DshRow {
  return { id, name, disabled, config: {} }
}

function flatLines(lines: Array<{ spans: Array<{ text: string }> }>): string {
  return lines.map(line => line.spans.map(span => span.text).join('')).join('\n')
}

describe('profile resolution (capability first, never the name alone)', () => {
  it('resolves Flare from an advertised flare/* method', () => {
    expect(resolveProfile({ bridgeMethods: ['session/cancel', 'flare/btw'] }).id).toBe('flare')
    expect(resolveProfile({ bridgeMethods: ['flare/allow-session'] }).id).toBe('flare')
  })

  it('resolves Flare from an enabled Flare profile row', () => {
    const rows = [row('session-title', '@deepseek-ai/dsh-session-title'), row('flare-agent', 'plugins/flare/agent.js')]
    expect(resolveProfile({ bridgeMethods: ['session/cancel'], rows }).id).toBe('flare')
    // A disabled Flare row is not a Flare profile.
    const off = [row('flare-agent', 'plugins/flare/agent.js', true)]
    expect(resolveProfile({ bridgeMethods: ['session/cancel'], rows: off }).id).toBe('dst')
  })

  it('resolves DST when the capabilities and rows say so, even for a profile named flare', () => {
    // The name alone never wins once capabilities or rows are known.
    expect(resolveProfile({ bridgeMethods: ['session/cancel'], profile: 'flare' }).id).toBe('dst')
    expect(resolveProfile({ bridgeMethods: [], rows: [], profile: 'flare' }).id).toBe('dst')
    expect(resolveProfile({ bridgeMethods: ['session/cancel'], rows: [row('x', 'y')], profile: 'flare' }).id).toBe('dst')
  })

  it('falls back to the profile name only when nothing else is known', () => {
    expect(resolveProfile({ profile: 'flare' }).id).toBe('flare')
    expect(resolveProfile({ profile: 'dst' }).id).toBe('dst')
    expect(resolveProfile({ profile: 'custom' }).id).toBe('dst')
    expect(resolveProfile().id).toBe('dst')
  })
})

describe('dst profile: no Flare surface', () => {
  it('owns /btw, /todos, /skills, /mcp, /jobs, /subagents and /timeline and never exposes Flare-only /servers', () => {
    expect(dstProfile.id).toBe('dst')
    expect(dstProfile.commands?.map(command => command.name))
      .toEqual(['/btw', '/todos', '/skills', '/mcp', '/jobs', '/subagents', '/timeline'])
    expect(shownCommands(undefined, dstProfile.commands, ['flare/set-compaction-threshold']).map(command => command.name))
      .not.toContain('/compaction')
    expect(dstProfile.shortcutOverrides).toEqual({ esc: 'stop the model or /btw' })
    expect(menuMatches('/bt', undefined, dstProfile.commands).map(command => command.name)).toContain('/btw')
    expect(menuMatches('/ser', undefined, dstProfile.commands)).toEqual([])
    const names = shownCommands(undefined, dstProfile.commands, ['session/cancel', 'preset/list']).map(c => c.name)
    expect(names).toContain('/btw')
    expect(names).toContain('/todos')
    expect(names).not.toContain('/skills')
    expect(names).not.toContain('/mcp')
    expect(names).not.toContain('/jobs')
    expect(names).not.toContain('/subagents')
    expect(names).not.toContain('/timeline')
    expect(names).not.toContain('/servers')
    const withEcosystem = shownCommands(undefined, dstProfile.commands, [
      'dst/skills', 'dst/mcp', 'dst/jobs', 'dst/subagent-cancel', 'timeline/state',
    ]).map(c => c.name)
    expect(withEcosystem).toEqual(expect.arrayContaining(['/skills', '/mcp', '/jobs', '/subagents', '/timeline']))
    // Each new capability gates only its own command.
    const withJobs = shownCommands(undefined, dstProfile.commands, ['dst/jobs']).map(c => c.name)
    expect(withJobs).toContain('/jobs')
    expect(withJobs).not.toContain('/subagents')
    const withSubagents = shownCommands(undefined, dstProfile.commands, ['dst/subagent-cancel']).map(c => c.name)
    expect(withSubagents).toContain('/subagents')
    expect(withSubagents).not.toContain('/jobs')
    // Unknown capabilities hide nothing, including the old profile command list check.
    expect(shownCommands(undefined, dstProfile.commands).map(c => c.name)).toEqual(
      expect.arrayContaining(['/todos', '/skills', '/mcp', '/jobs', '/subagents', '/timeline']),
    )
  })

  it('shows the /btw busy placeholder and esc wording while keeping the core default neutral', () => {
    const shortcuts = profileShortcuts(dstProfile.shortcutOverrides, dstProfile.extraShortcuts)
    const esc = shortcuts.find(([key]) => key === 'esc')
    expect(esc).toEqual(['esc', 'stop the model or /btw'])
    expect(dstProfile.chrome?.busyPlaceholder?.(stateWith({ status: 'running', inFlight: true }))).toContain('/btw')
    expect(dstProfile.chrome?.busyPlaceholder?.(stateWith())).toBeUndefined()
    // The core still falls back to its own neutral placeholder when a profile has no hook.
    const coreDefault = 'Steer (Enter) · queue next (Tab)'
    expect(srcOf('ui/App.tsx')).toContain(coreDefault)
  })

  it('offers no Allow for session approval choice and customizes nothing', () => {
    expect(dstProfile.approval).toBeUndefined()
    const approval = { id: 'a1', toolName: 'flare_shell', resolve: () => {} }
    expect(dstProfile.approval?.customizeApproval?.(approval, stateWith({ bridgeMethods: ['flare/allow-session'] }))).toBeUndefined()
  })

  it('has no Flare worker lane tools or failure envelopes, and owns DST /btw lifecycle', () => {
    // Its only lane tool is the DSH-base `subagent` call; a Flare worker is never one.
    expect(dstProfile.tools?.isLaneTool?.('subagent')).toBe(true)
    expect(dstProfile.tools?.isLaneTool?.('scout')).toBe(false)
    expect(dstProfile.tools?.isLaneTool?.('audit')).toBe(false)
    expect(dstProfile.tools?.isLaneTool?.('modify')).toBe(false)
    expect(dstProfile.tools?.isToolResultFailure).toBeUndefined()
    const btwItem: SessionState['items'][number] = {
      id: 1, kind: 'btw', btwId: 'b1', question: 'q', status: 'running', steps: ['read a'], startedAt: 0,
    }
    const idleBtw = stateWith({ items: [btwItem] })
    expect(dstProfile.isActivityAnimating?.(idleBtw)).toBe(true)
    expect(dstProfile.isActivityAnimating?.(stateWith())).toBe(false)
    expect(dstProfile.chrome?.activityStatus?.(idleBtw, undefined, 5000)?.doing).toBe('btw · read a')
    expect(dstProfile.handleCommand?.('/servers', '/servers', '', {} as never)).toBe(false)
  })

  it('keeps DSH-base tool argument summaries (web_search, subagent, todo_write)', () => {
    expect(dstProfile.tools?.toolArgSummary?.('web_search', { query: 'flare mDNS' })).toBe('flare mDNS')
    expect(dstProfile.tools?.toolArgSummary?.('web_fetch', { url: 'http://x/y' })).toBe('http://x/y')
    expect(dstProfile.tools?.toolArgSummary?.('firecrawl_scrape', { url: 'http://a/b' })).toBe('http://a/b')
    expect(dstProfile.tools?.toolArgSummary?.('todo_write', { todos: [1, 2, 3] })).toBe('3 items')
    expect(dstProfile.tools?.toolArgSummary?.('subagent', { agent: 'explorer', task: 'find x' })).toBe('explorer · find x')
  })

  it('a plain DST bridge advertises no flare/* method and no Flare notification', () => {
    const capabilities = bridgeCapabilities({
      sessionData: true, permissionPresets: true, agentPresets: true, flare: false,
    })
    expect(capabilities.methods.filter(method => method.startsWith('flare/'))).toEqual([])
    expect(capabilities.notifications).toEqual(['dsh-tui/stream'])
  })
})

describe('flare profile: full parity for a profile that mounts plugins/flare', () => {
  const flareCaps = ['session/cancel', 'flare/btw', 'flare/btw-cancel', 'flare/allow-session']

  it('owns /btw in the command list, the menu and /help', () => {
    expect(flareProfile.id).toBe('flare')
    expect(flareProfile.commands?.map(command => command.name)).toContain('/btw')
    expect(menuMatches('/bt', undefined, flareProfile.commands, flareCaps).map(c => c.name)).toContain('/btw')
    const menu = flatLines(menuLines('/btw', PALETTE, 100, 0, undefined, flareProfile.commands, flareCaps))
    expect(menu).toContain('/btw')
    const help = helpCommandLines(
      100, undefined, flareProfile.commands, flareCaps,
      profileShortcuts(flareProfile.shortcutOverrides, flareProfile.extraShortcuts),
    ).map(spans => spans.map(span => span.text).join('')).join('\n')
    expect(help).toContain('/btw')
    expect(help).toContain('stop the model or /btw')
  })

  it('gates /compaction on flare/set-compaction-threshold and never exposes it on dsh-tui or stock surfaces', () => {
    const spec = flareProfile.commands?.find(command => command.name === '/compaction')
    expect(spec).toMatchObject({
      name: '/compaction',
      group: 'Model',
      kind: 'local',
      requires: 'flare/set-compaction-threshold',
    })
    // A Flare bridge that does not advertise the verb (provider-only/stock) hides it.
    expect(shownCommands(undefined, flareProfile.commands, flareCaps).map(command => command.name))
      .not.toContain('/compaction')
    expect(menuMatches('/comp', undefined, flareProfile.commands, flareCaps).map(command => command.name))
      .not.toContain('/compaction')
    const withCapabilities = [...flareCaps, 'flare/set-compaction-threshold']
    expect(shownCommands(undefined, flareProfile.commands, withCapabilities).map(command => command.name))
      .toContain('/compaction')
    expect(menuMatches('/comp', undefined, flareProfile.commands, withCapabilities).map(command => command.name))
      .toContain('/compaction')
    // The DST profile and the plain core command list never gain /compaction, even when a
    // stray capability is advertised.
    expect(menuMatches('/comp', undefined, dstProfile.commands, withCapabilities).map(command => command.name))
      .not.toContain('/compaction')
    expect(shownCommands(undefined, undefined, withCapabilities).map(command => command.name))
      .not.toContain('/compaction')
  })

  it('upgrades the esc shortcut wording while the core keeps its neutral one', () => {
    expect(SHORTCUTS.find(([key]) => key === 'esc')).toEqual(['esc', 'stop the model'])
    expect(SHORTCUTS.some(([key]) => key === 'ctrl+v')).toBe(false)
    const shortcuts = profileShortcuts(flareProfile.shortcutOverrides, flareProfile.extraShortcuts)
    expect(shortcuts.find(([key]) => key === 'esc')).toEqual(['esc', 'stop the model or /btw'])
  })

  it('advertises /btw in the busy placeholder only while a turn runs', () => {
    const busy = flareProfile.chrome?.busyPlaceholder?.(stateWith({ status: 'running', inFlight: true }))
    expect(busy).toBeDefined()
    expect(busy).toContain('/btw')
    expect(flareProfile.chrome?.busyPlaceholder?.(stateWith())).toBeUndefined()
  })

  it('offers Allow for session for a flare worker approval when the bridge supports it', () => {
    const state = stateWith({ bridgeMethods: flareCaps })
    const shell = { id: 'a1', toolName: 'flare_shell', reason: 'low score', resolve: () => {} }
    const view = flareProfile.approval?.customizeApproval?.(shell, state)
    expect(view?.title).toBe('flare worker shell command')
    expect(view?.extraChoices?.map(row => row.label)).toContain('Allow for session')
    expect(view?.extraChoices?.map(row => row.value)).toContain('allowed-session')
    const file = flareProfile.approval?.customizeApproval?.({ ...shell, toolName: 'flare_file_op' }, state)
    expect(file?.title).toBe('flare worker file operation')
    // Without the capability the extra choice is not offered.
    const noCap = flareProfile.approval?.customizeApproval?.(shell, stateWith({ bridgeMethods: ['session/cancel'] }))
    expect(noCap?.extraChoices).toBeUndefined()
    // A plain DSH tool name is left to the core modal untouched.
    expect(flareProfile.approval?.customizeApproval?.({ ...shell, toolName: 'bash' }, state)).toBeUndefined()
  })

  it('animates while a /btw card runs, hides the main activity row, and is idle otherwise', () => {
    const btwItem: SessionState['items'][number] = {
      id: 1, kind: 'btw', btwId: 'b1', question: 'why?', status: 'running', steps: ['read src/a.ts'], startedAt: 0,
    }
    const running = stateWith({ items: [btwItem] })
    expect(flareProfile.isActivityAnimating?.(running)).toBe(true)
    expect(flareProfile.isActivityAnimating?.(stateWith())).toBe(false)
    // A cancelling card still animates (the live lane keeps the 50 ms tick alive).
    const cancelling = stateWith({ items: [{ ...btwItem, status: 'cancelling' }] })
    expect(flareProfile.isActivityAnimating?.(cancelling)).toBe(true)
    // Flare's transcript already carries the live activity (worker lanes, /btw cards), so
    // the redundant ` ● …` activity row is hidden and the profile needs no doing-phrase hook.
    expect(flareProfile.chrome?.hideActivityLine).toBe(true)
    expect(flareProfile.chrome?.activityStatus).toBeUndefined()
    // `dst` keeps the row and still reports its /btw phrase through the hook.
    expect(dstProfile.chrome?.hideActivityLine).toBeUndefined()
    const status = dstProfile.chrome?.activityStatus?.(running, undefined, 5000)
    expect(status?.doing).toBe('btw · read src/a.ts')
    expect(status?.parts?.[status.parts.length - 1]).toBe('esc to cancel')
    const cancellingStatus = dstProfile.chrome?.activityStatus?.(cancelling, undefined, 5000)
    expect(cancellingStatus?.parts?.[cancellingStatus.parts.length - 1]).toBe('cancelling')
  })

  it('consumes Esc for a running or cancelling /btw card, even when the cancel fails', async () => {
    const btw = (status: 'running' | 'cancelling'): SessionState['items'][number] => ({
      id: 1, kind: 'btw', btwId: 'b1', question: 'why?', status, steps: [], startedAt: 0,
    })
    /** A controller whose profile host answers `flare/btw-cancel` with `request`. */
    const controllerFor = (state: SessionState, request: () => Promise<unknown>): SessionController => {
      let current = state
      const host: ProfileNotificationHost = {
        get state() { return current },
        set(patch) { current = { ...current, ...patch } },
        addNotice() { /* not needed */ },
        append() { /* not needed */ },
        nextItemId: () => 100,
        request,
      }
      return { profileHost: host, getSnapshot: () => current } as unknown as SessionController
    }

    // No `/btw` card: Esc is the core's (stop the turn / clear the input).
    const idle = stateWith()
    expect(await flareProfile.onEscape?.(idle, controllerFor(idle, async () => ({ cancelled: 0 }))))
      .toBeUndefined()

    // A running card whose cancel the bridge acknowledges: consumed, flashing our wording.
    const running = stateWith({ items: [btw('running')], bridgeMethods: ['flare/btw-cancel'] })
    expect(await flareProfile.onEscape?.(running, controllerFor(running, async () => ({ cancelled: 1 }))))
      .toEqual({ flash: 'btw cancelled' })

    // A second Esc while the card is already `cancelling`: `cancelBtw` finds nothing
    // running and returns false, but the key is still the card's — consumed (`{}`), so the
    // core never falls through to `controller.cancel()` (before the fix it did).
    const cancelling = stateWith({ items: [btw('cancelling')], bridgeMethods: ['flare/btw-cancel'] })
    expect(await flareProfile.onEscape?.(cancelling, controllerFor(cancelling, async () => ({ cancelled: 0 }))))
      .toEqual({})

    // A cancel the bridge answers with `cancelled: 0` (the worker finished first): the
    // completion wins and the card is still ours — consumed, no fall-through.
    const losing = stateWith({ items: [btw('running')], bridgeMethods: ['flare/btw-cancel'] })
    expect(await flareProfile.onEscape?.(losing, controllerFor(losing, async () => ({ cancelled: 0 }))))
      .toEqual({})

    // A failed cancel request (the cards go back to `running`): consumed too.
    const failing = stateWith({ items: [btw('running')], bridgeMethods: ['flare/btw-cancel'] })
    expect(await flareProfile.onEscape?.(failing, controllerFor(failing, async () => {
      throw new Error('bridge gone')
    }))).toEqual({})

    // Without the capability the cancel cannot even be asked: still consumed, never a
    // main-turn abort.
    const noCapability = stateWith({ items: [btw('running')] })
    expect(await flareProfile.onEscape?.(noCapability, controllerFor(noCapability, async () => ({ cancelled: 0 }))))
      .toEqual({})
  })

  it('interrupts only a running worker tool on the first Esc, otherwise falling through', async () => {
    const makeController = (snapshot: SessionState, request: (method: string, params?: unknown) => Promise<unknown>): SessionController => {
      const host: ProfileNotificationHost = {
        get state() { return snapshot },
        set() { /* not needed */ },
        addNotice() { /* not needed */ },
        append() { /* not needed */ },
        nextItemId: () => 100,
        request,
      }
      return { profileHost: host, getSnapshot: () => snapshot } as unknown as SessionController
    }
    const busy = stateWith({
      sessionId: 's1',
      status: 'running',
      inFlight: true,
      bridgeMethods: ['flare/interrupt-tool', 'flare/btw-cancel'],
    })

    // Capable bridge with a running tool: consume Esc with the stage-one flash.
    const requests: Array<[string, unknown]> = []
    const interrupted = await flareProfile.interruptActiveTool?.(busy, makeController(busy, async (method, params) => {
      requests.push([method, params])
      return { interrupted: true }
    }))
    expect(requests).toEqual([['flare/interrupt-tool', { sessionId: 's1' }]])
    expect(interrupted).toEqual({ flash: 'Interrupted active tool (workspace preserved — press Esc again to stop turn)' })

    // No running worker tool (the bridge reports false): fall through to the full cancel.
    let calls = 0
    const falseReply = await flareProfile.interruptActiveTool?.(busy, makeController(busy, async () => {
      calls += 1
      return { interrupted: false }
    }))
    expect(calls).toBe(1)
    expect(falseReply).toBeUndefined()

    // Idle or not busy: never ask the bridge.
    const idle = stateWith({ status: 'idle', inFlight: false, bridgeMethods: ['flare/interrupt-tool'] })
    let idleCalls = 0
    expect(await flareProfile.interruptActiveTool?.(idle, makeController(idle, async () => {
      idleCalls += 1
      return { interrupted: true }
    }))).toBeUndefined()
    expect(idleCalls).toBe(0)

    // Without the advertised capability (provider-only / older bridge): fall through.
    const noCapability = stateWith({ status: 'running', inFlight: true, bridgeMethods: ['flare/btw-cancel'] })
    let noCapCalls = 0
    expect(await flareProfile.interruptActiveTool?.(noCapability, makeController(noCapability, async () => {
      noCapCalls += 1
      return { interrupted: true }
    }))).toBeUndefined()
    expect(noCapCalls).toBe(0)

    // A failed RPC falls through to stopping the whole turn rather than trapping Esc.
    expect(await flareProfile.interruptActiveTool?.(busy, makeController(busy, async () => {
      throw new Error('bridge gone')
    }))).toBeUndefined()

    // The hook reads the live snapshot: a stale idle render does not suppress a now-busy
    // session's stage-one interrupt.
    const stale = stateWith({ status: 'idle', inFlight: false })
    let liveCalls = 0
    expect(await flareProfile.interruptActiveTool?.(stale, makeController(busy, async () => {
      liveCalls += 1
      return { interrupted: true }
    }))).toEqual({ flash: 'Interrupted active tool (workspace preserved — press Esc again to stop turn)' })
    expect(liveCalls).toBe(1)

    // The standard DST profile has no staged interrupt: its Esc stays the core's cancel.
    expect(dstProfile.interruptActiveTool).toBeUndefined()
  })

  it('treats scout/audit/modify as lane tools with worker arg summaries and failure envelopes', () => {
    expect(flareProfile.tools?.isLaneTool?.('scout')).toBe(true)
    expect(flareProfile.tools?.isLaneTool?.('audit')).toBe(true)
    expect(flareProfile.tools?.isLaneTool?.('modify')).toBe(true)
    expect(flareProfile.tools?.isLaneTool?.('web_search')).toBeFalsy()
    expect(flareProfile.tools?.toolArgSummary?.('scout', { question: 'Where is x?' })).toBe('Where is x?')
    expect(flareProfile.tools?.toolArgSummary?.('modify', { task: 'Fix it' })).toBe('Fix it')
    expect(flareProfile.tools?.isToolResultFailure?.('scout', 'success: false\nSummary: boom')).toBe(true)
    expect(flareProfile.tools?.isToolResultFailure?.('scout', 'success: true\nSummary: ok')).toBe(false)
    expect(flareProfile.tools?.isToolResultFailure?.('web_search', 'anything')).toBe(false)
    const diff = flareProfile.tools?.extraDiffCounts?.(
      'modify',
      'success: true\nSummary: done\n\nChanged files (1, +3 -2): src/a.ts (+3 -2)',
    )
    expect(diff).toEqual({ added: 3, removed: 2 })
  })

  it('handles its own progress notifications and ignores everything else', () => {
    const state = stateWith({ sessionId: 's' })
    const { host, patches, notices } = fakeHost(state)
    expect(flareProfile.onNotification?.('dsh-tui/worker-progress', {
      sessionId: 's', callId: 'w1', kind: 'scout', phase: 'tool', round: 1, tool: 'read', summary: 'src/a.ts',
    }, host)).toBe(true)
    expect(patches.length).toBeGreaterThan(0)
    expect(flareProfile.onNotification?.('dsh-tui/trunk-progress', { sessionId: 's', type: 'start' }, host)).toBe(true)
    // A batch notice lands in the transcript as a notice through the host.
    expect(flareProfile.onNotification?.('dsh-tui/worker-progress', {
      sessionId: 's', callId: '', kind: 'modify', phase: 'notice', message: 'modify batch settled', level: 'warn',
    }, host)).toBe(true)
    expect(notices.some(notice => notice.text.includes('modify batch settled'))).toBe(true)
    // Another profile's or the core's notifications are left alone.
    expect(flareProfile.onNotification?.('dsh-tui/stream', { sessionId: 's' }, host)).toBe(false)
    expect(flareProfile.onNotification?.('session.event', {}, host)).toBe(false)
  })

  it('a Flare bridge advertises the flare/* verbs and both Flare notification streams', () => {
    // The Flare profile mounts the provider and its agent plugin, so `runBtw` / `cancelBtw`
    // are on the service and the side-question verbs are advertised beside the rest of the
    // `flare/*` surface.
    const capabilities = bridgeCapabilities({
      sessionData: true, permissionPresets: true, agentPresets: true,
      flare: true, flareBtw: true, flareBtwCancel: true, flareInterruptTool: true,
    })
    expect(capabilities.methods).toEqual(expect.arrayContaining([
      'flare/allow-session', 'flare/btw', 'flare/btw-cancel', 'flare/interrupt-tool',
    ]))
    expect(capabilities.notifications).toEqual(['dsh-tui/stream', 'dsh-tui/worker-progress', 'dsh-tui/trunk-progress'])
    // Provider-only (`flare-agent` disabled): the other `flare/*` verbs stay advertised and
    // the two side-question verbs are left out (review S08).
    const providerOnly = bridgeCapabilities({
      sessionData: true, permissionPresets: true, agentPresets: true, flare: true,
    })
    expect(providerOnly.methods).toEqual(expect.arrayContaining(['flare/allow-session', 'flare/discover-servers', 'flare/set-endpoint']))
    expect(providerOnly.methods).not.toContain('flare/btw')
    expect(providerOnly.methods).not.toContain('flare/btw-cancel')
    expect(providerOnly.methods).not.toContain('flare/interrupt-tool')
  })

  it('offers /preset only when the bridge advertises preset/list', () => {
    const withPresets = shownCommands(undefined, dstProfile.commands, ['preset/list']).map(c => c.name)
    const withoutPresets = shownCommands(undefined, dstProfile.commands, ['session/cancel']).map(c => c.name)
    expect(withPresets).toContain('/preset')
    expect(withoutPresets).not.toContain('/preset')
    // Unknown capabilities hide nothing.
    expect(shownCommands(undefined, dstProfile.commands).map(c => c.name)).toContain('/preset')
  })

  it('offers profile-agnostic /plugins in Setup gated on plugins/list for both profiles', () => {
    expect(resolveCommand('/plugins')).toMatchObject({
      name: '/plugins', group: 'Setup', kind: 'local', requires: 'plugins/list',
    })
    expect(shownCommands(undefined, undefined, ['session/cancel']).map(c => c.name)).not.toContain('/plugins')
    expect(shownCommands(undefined, undefined, ['plugins/list']).map(c => c.name)).toContain('/plugins')
    for (const profile of [dstProfile, flareProfile]) {
      expect(shownCommands(undefined, profile.commands, ['plugins/list']).map(c => c.name), profile.id)
        .toContain('/plugins')
      expect(shownCommands(undefined, profile.commands, ['session/cancel']).map(c => c.name), profile.id)
        .not.toContain('/plugins')
      expect(menuMatches('/plu', undefined, profile.commands, ['plugins/list']).map(c => c.name), profile.id)
        .toContain('/plugins')
    }
  })
})

/** Strip block and line comments, so the isolation scan reads code rather than prose. */
function codeOnly(source: string): string {
  const withoutBlocks = source.replace(/\/\*[\s\S]*?\*\//g, '')
  return withoutBlocks
    .split('\n')
    .map(line => line.replace(/(^|[^:])\/\/.*$/, '$1'))
    .join('\n')
}

function srcOf(relative: string): string {
  return readFileSync(fileURLToPath(new URL(`../src/${relative}`, import.meta.url)), 'utf8')
}

describe('core isolation: the core never knows Flare', () => {
  const CORE_FILES = [
    'ui/App.tsx',
    'ui/chrome.ts',
    'ui/lines.ts',
    'ui/text.ts',
    'ui/controller.ts',
    'ui/rail.ts',
    'ui/search.ts',
    'ui/markdown.ts',
    'ui/highlight.ts',
    'ui/diff.ts',
    'core/commands.ts',
    'core/tools.ts',
    'core/bridge-contract.ts',
    'core/context.ts',
    'core/sessions.ts',
    'core/clipboard.ts',
    'core/session.ts',
    'core/export.ts',
    'core/worktree.ts',
  ]

  it('imports nothing from src/profiles/flare/ in the core renderer, controller or command/tool modules', () => {
    for (const file of CORE_FILES) {
      const source = readFileSync(fileURLToPath(new URL(`../src/${file}`, import.meta.url)), 'utf8')
      const imports = source.split('\n').filter(line => /^\s*(import|export)\b/.test(line) || line.includes('from \''))
      for (const line of imports) {
        expect(line, `${file} must not import the Flare profile`).not.toMatch(/profiles\/flare/)
      }
      expect(codeOnly(source), `${file} must not reference the Flare profile module`).not.toMatch(/profiles\/flare/)
    }
  })

  it('hardcodes no Flare tool names, /btw command, or flare/* method checks', () => {
    const forbidden = [
      /\bscout\b/, /\baudit\b/, /\bmodify\b/, /flare_shell/, /flare_file_op/, /\/btw\b/, /flare\//,
      /flareProfile/, /flareWorkerResult/, /FLARE_WORKER_TOOLS/,
    ]
    for (const file of CORE_FILES) {
      const code = codeOnly(srcOf(file))
      for (const pattern of forbidden) {
        expect(code, `${file} must not hardcode ${String(pattern)}`).not.toMatch(pattern)
      }
    }
  })

  it('imports nothing from src/profiles/dst/ in the same core modules', () => {
    for (const file of CORE_FILES) {
      const source = readFileSync(fileURLToPath(new URL(`../src/${file}`, import.meta.url)), 'utf8')
      const imports = source.split('\n').filter(line => /^\s*(import|export)\b/.test(line) || line.includes('from \''))
      for (const line of imports) {
        expect(line, `${file} must not import the DST profile`).not.toMatch(/profiles\/dst/)
      }
      expect(codeOnly(source), `${file} must not reference the DST profile module`).not.toMatch(/profiles\/dst/)
    }
  })

  it('hardcodes no DST tool names, /todos command or subagent channel', () => {
    // The core carries the DST seam (`profileState`, `onSessionEvent`, `onSessionReset`)
    // but none of what the DST profile does with it.
    const forbidden = [
      /\bdstProfile\b/, /\bdstState\b/, /\bapplyDst/, /\brenderSubagentLane\b/, /\bdstFooterBadges\b/,
      /\/todos\b/, /\btodo_write\b/, /\bexit_plan_mode\b/, /\bsubagent-progress\b/,
    ]
    for (const file of CORE_FILES) {
      const code = codeOnly(srcOf(file))
      for (const pattern of forbidden) {
        expect(code, `${file} must not hardcode ${String(pattern)}`).not.toMatch(pattern)
      }
    }
  })

  it('keeps the profile todo vocabulary out of core source files', () => {
    // The dock seam is generic: the core asks the active profile for rows and never
    // knows what they mean. No mention of the DST profile's todo vocabulary may leak in.
    for (const file of CORE_FILES) {
      expect(srcOf(file), `${file} must not mention todo`).not.toMatch(/todo/i)
    }
  })

  it('reaches profile behaviour only through the ProfileExtension hooks', () => {
    const app = srcOf('ui/App.tsx')
    const chrome = srcOf('ui/chrome.ts')
    const lines = srcOf('ui/lines.ts')
    const controller = srcOf('ui/controller.ts')
    for (const hook of ['isActivityAnimating', 'onEscape', 'interruptActiveTool', 'busyPlaceholder', 'customizeApproval', 'handleApprovalChoice', 'handleCommand', 'dockLines']) {
      expect(app, `App must go through profile.${hook}`).toContain(hook)
    }
    expect(app).toContain('dynamicCommands')
    expect(controller).toContain('profile.onSessionReady')
    expect(srcOf('profiles/types.ts')).toContain('dockLines?')
    expect(srcOf('profiles/types.ts')).toContain('dynamicCommands?')
    expect(srcOf('profiles/types.ts')).toContain('onSessionReady?')
    expect(chrome).toContain('activityStatus')
    expect(lines).toContain('renderCustomItem')
    expect(lines).toContain('renderToolLane')
    expect(lines).toContain('renderToolResult')
    expect(controller).toContain('resolveProfile')
    expect(controller).toContain('profile.onNotification')
    // The Phase 3 seam: session events and session resets reach a profile through its
    // hooks, never through a core-side branch on the profile's id.
    expect(controller).toContain('profile.onSessionEvent')
    expect(controller).toContain('profile.onSessionReset')
    expect(lines).toContain('profileState')
  })

  it('keeps dynamic slash commands profile-owned and absent from the Flare profile', () => {
    expect(flareProfile.dynamicCommands).toBeUndefined()
    expect(flareProfile.onSessionReady).toBeUndefined()
    expect(dstProfile.dynamicCommands?.(stateWith())).toEqual([])
  })

  it('keeps the profile seam types free of runtime imports', () => {
    const types = srcOf('profiles/types.ts')
    for (const line of types.split('\n')) {
      if (/^\s*import\b/.test(line)) expect(line.trimStart()).toMatch(/^import type /)
    }
  })

  it('keeps the generic profile-overlay seam free of DST identifiers', () => {
    for (const file of ['profiles/types.ts', 'ui/profile-overlay.ts', 'ui/App.tsx']) {
      const code = codeOnly(srcOf(file))
      expect(code, `${file} must not hardcode subagent/dst overlay vocabulary`)
        .not.toMatch(/\bsubagent\w*|\bdst\/|\bdstProfile\b/i)
    }
    const types = srcOf('profiles/types.ts')
    expect(types).toContain('ProfileOverlayKey')
    expect(types).toContain('ProfileOverlayKeyResult')
    expect(types).toContain('autoRefreshMs?')
    expect(types).toContain('footerHints?')
    expect(types).toContain('onPaste?')
    expect(srcOf('ui/profile-overlay.ts')).toContain('normalizeProfileOverlayKey')
    expect(srcOf('ui/profile-overlay.ts')).toContain('applyProfileOverlayKeyResult')
    expect(srcOf('ui/profile-overlay.ts')).toContain('clampProfileOverlayAutoRefreshMs')
  })
})

/** Compile-time guard: both profiles satisfy the seam. */
const _profiles: ProfileExtension[] = [flareProfile, dstProfile]
void _profiles
