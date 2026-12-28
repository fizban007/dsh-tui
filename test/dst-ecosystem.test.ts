import { describe, expect, it, vi } from 'vitest'
import { advertisedMethods, probeServiceAvailability } from '../src/bridge/capabilities.js'
import { listDstMcp } from '../src/bridge/dst.js'
import type { SessionState } from '../src/core/session.js'
import { menuMatches, mergeProfileCommands, shownCommands } from '../src/core/commands.js'
import type { Span } from '../src/ui/text.js'
import { SessionController } from '../src/ui/controller.js'
import type { ProfileController, ProfileNotificationHost } from '../src/profiles/types.js'
import {
  filterSkills,
  mcpCardLines,
  normalizeMcpServers,
  normalizeSkillList,
  showDstMcp,
  showDstSkills,
  skillsCardLines,
} from '../src/profiles/dst/ecosystem.js'
import { dstProfile } from '../src/profiles/dst/index.js'
import { dstState } from '../src/profiles/dst/state.js'
import { flareProfile } from '../src/profiles/flare/index.js'
import { makeFakeConnection, stateWith } from './support/fixtures.js'

function textOf(lines: Span[][]): string {
  return lines.map(line => line.map(span => span.text).join('')).join('\n')
}

function ctxOf(services: Record<string, unknown>): { get(name: string): unknown } {
  return {
    get(name: string) {
      return services[name]
    },
  }
}

function fakeController(
  snapshot: SessionState,
  request: (method: string, params?: unknown) => Promise<unknown>,
): {
  controller: ProfileController
  info: Span[][][]
  notices: Array<{ text: string; style?: string }>
  setSnapshot: (next: Partial<SessionState>) => void
  requests: Array<[string, unknown]>
} {
  let current = snapshot
  const info: Span[][][] = []
  const notices: Array<{ text: string; style?: string }> = []
  const requests: Array<[string, unknown]> = []
  let nextId = 1
  const host: ProfileNotificationHost = {
    get state() { return current },
    set(patch) { current = { ...current, ...patch } },
    addNotice(text, style) { notices.push({ text, ...(style === undefined ? {} : { style }) }) },
    append() {},
    nextItemId: () => nextId++,
    request: (method, params) => {
      requests.push([method, params])
      return request(method, params)
    },
  }
  const controller: ProfileController = {
    profileHost: host,
    getSnapshot: () => current,
    answerApproval: () => {},
    addInfo: lines => { info.push(lines as Span[][]) },
    flash: () => {},
  }
  return {
    controller,
    info,
    notices,
    setSnapshot: patch => { current = { ...current, ...patch } },
    requests,
  }
}

const DST_METHODS = ['dst/skills', 'dst/mcp']

describe('DST ecosystem formatting', () => {
  it('filters skills case-insensitively across name, description and source', () => {
    const skills = [
      { name: 'deploy', description: 'Ship to production', source: 'project-dsh' },
      { name: 'review', description: 'Code Audit', source: 'user-agents' },
      { name: 'notes', description: 'plain' },
    ]
    expect(filterSkills(skills, '')).toEqual(skills)
    expect(filterSkills(skills, '  ')).toEqual(skills)
    expect(filterSkills(skills, 'DEPLOY').map(skill => skill.name)).toEqual(['deploy'])
    expect(filterSkills(skills, 'audit').map(skill => skill.name)).toEqual(['review'])
    expect(filterSkills(skills, 'user-agents').map(skill => skill.name)).toEqual(['review'])
    expect(filterSkills(skills, 'nothing')).toEqual([])
  })

  it('normalizes untrusted skill and MCP rows defensively', () => {
    const skills = normalizeSkillList([
      { name: 'a\nb', description: 'x'.repeat(300), source: 's'.repeat(100) },
      { name: '' },
      null,
      'bad',
      { name: '\u0000' },
    ])
    expect(skills).toHaveLength(1)
    expect(skills[0]?.name).toBe('a b')
    expect(skills[0]?.description?.length).toBeLessThanOrEqual(200)
    expect(skills[0]?.source?.length).toBeLessThanOrEqual(64)
    expect(normalizeSkillList({ nope: true })).toEqual([])

    const servers = normalizeMcpServers([
      { name: 'fs', status: 'connected', transport: 'stdio', toolCount: 2, tools: ['read', '\n', 'write'] },
      { name: 'bad', toolCount: -1, tools: 'nope' },
      { name: '' },
      null,
    ])
    expect(servers).toEqual([
      { name: 'fs', status: 'connected', transport: 'stdio', toolCount: 2, tools: ['read', 'write'] },
      { name: 'bad', toolCount: 0 },
    ])
    expect(normalizeMcpServers(null)).toEqual([])
  })

  it('keeps userInvocable only when the normalized skill row supplies a boolean', () => {
    const skills = normalizeSkillList([
      { name: 'deploy', description: 'Ship it', userInvocable: true },
      { name: 'internal', invocation: { modelInvocable: true, userInvocable: false } },
      { name: 'legacy', userInvocable: false },
      { name: 'plain' },
      { name: 'malformed', invocation: { userInvocable: 'no' } },
    ])
    expect(skills).toEqual([
      { name: 'deploy', description: 'Ship it', userInvocable: true },
      { name: 'internal', userInvocable: false },
      { name: 'legacy', userInvocable: false },
      { name: 'plain' },
      { name: 'malformed' },
    ])
  })

  it('renders crisp bounded skill and MCP cards', () => {
    const skillLines = skillsCardLines([
      { name: 'deploy', description: 'Ship it', source: 'project-dsh' },
      { name: 'long', description: 'x'.repeat(300), source: 's'.repeat(100) },
    ], { filter: 'de', total: 4 })
    const rendered = textOf(skillLines)
    expect(rendered).toContain('Skills (2 of 4 · de)')
    expect(rendered).toContain('• deploy · project-dsh')
    expect(rendered).toContain('Ship it')
    expect(rendered).not.toContain('\n\n')
    expect(skillLines.some(line => line.some(span => (span.text ?? '').includes('\n')))).toBe(false)

    const manySkills = Array.from({ length: 61 }, (_, index) => ({ name: `skill-${index}` }))
    const cappedSkills = textOf(skillsCardLines(manySkills))
    expect(cappedSkills).toContain('… +1 more')
    expect(cappedSkills).not.toContain('skill-60')

    const mcpLines = mcpCardLines([
      {
        name: 'fs',
        status: 'connected',
        transport: 'stdio',
        toolCount: 15,
        tools: Array.from({ length: 15 }, (_, index) => `tool-${index}`),
      },
      { name: 'broken', status: 'failed', toolCount: 0, error: 'connection   refused\nnow' },
      { name: 'waiting', status: 'waiting-credentials', toolCount: 0 },
      { name: 'odd', status: 'reconnecting', toolCount: 1 },
    ])
    const mcpText = textOf(mcpLines)
    expect(mcpText).toContain('MCP servers (4)')
    expect(mcpText).toContain('• fs · connected · 15 tools · stdio')
    expect(mcpText).toContain('tools: tool-0, tool-1, tool-2')
    expect(mcpText).toContain('· +3 more')
    expect(mcpText).not.toContain('tool-12')
    expect(mcpText).toContain('error: connection refused now')
    expect(mcpText).toContain('• waiting · waiting-credentials · 0 tools')
    expect(mcpText).not.toContain('\n\n')

    const manyServers = Array.from({ length: 31 }, (_, index) => ({ name: `server-${index}`, toolCount: 0 }))
    const cappedServers = textOf(mcpCardLines(manyServers))
    expect(cappedServers).toContain('… +1 more')
    expect(cappedServers).not.toContain('server-30')
  })
})

describe('/skills command', () => {
  const skillState = stateWith({
    sessionId: 'sess-1',
    bridgeMethods: [...DST_METHODS],
    profile: 'dst',
    dshProfile: 'dst',
    profileExtension: dstProfile,
  })

  it('renders loaded skills and a case-insensitive filter', async () => {
    const { controller, info, requests, notices } = fakeController(skillState, async () => ({
      skills: [
        { name: 'deploy', description: 'Ship production', source: 'project-dsh' },
        { name: 'review', description: 'Audit code', source: 'user-agents' },
      ],
    }))
    await showDstSkills(controller, '')
    expect(requests).toEqual([['dst/skills', { sessionId: 'sess-1' }]])
    expect(notices).toEqual([])
    const all = textOf(info[0]!)
    expect(all).toContain('Skills (2)')
    expect(all).toContain('deploy')
    expect(all).toContain('review')

    await showDstSkills(controller, 'PROD')
    const filtered = textOf(info[1]!)
    expect(filtered).toContain('Skills (1 of 2 · PROD)')
    expect(filtered).toContain('deploy')
    expect(filtered).not.toContain('review')

    await showDstSkills(controller, 'zzz')
    expect(textOf(info[2]!)).toBe('No skills match "zzz"')
  })

  it('handles empty results, RPC errors and session switches', async () => {
    const empty = fakeController(skillState, async () => ({ skills: [] }))
    await showDstSkills(empty.controller, '')
    expect(textOf(empty.info[0]!)).toBe('No skills loaded')

    await showDstSkills(empty.controller, 'filter')
    expect(textOf(empty.info[1]!)).toBe('No skills loaded')

    const failed = fakeController(skillState, async () => { throw new Error('bridge down') })
    await showDstSkills(failed.controller, '')
    expect(failed.notices).toEqual([{ text: 'skills failed: bridge down', style: 'err' }])
    expect(failed.info).toEqual([])

    let release: ((value: unknown) => void) | undefined
    const pending = fakeController(skillState, () => new Promise(resolve => { release = resolve }))
    const loading = showDstSkills(pending.controller, '')
    pending.setSnapshot({ sessionId: 'sess-2' })
    release?.({ skills: [{ name: 'stale' }] })
    await loading
    expect(pending.info).toEqual([])
    expect(pending.notices).toEqual([])
  })

  it('warns without calling the bridge when the capability is absent', async () => {
    const { controller, info, notices, requests } = fakeController(
      { ...skillState, bridgeMethods: ['session/cancel'] },
      async () => ({ skills: [{ name: 'deploy' }] }),
    )
    await showDstSkills(controller, '')
    expect(requests).toEqual([])
    expect(info).toEqual([])
    expect(notices).toHaveLength(1)
    expect(notices[0]?.style).toBe('warn')
    expect(notices[0]?.text).toContain('skills')
  })
})

describe('/mcp command', () => {
  const mcpState = stateWith({
    sessionId: 'sess-1',
    bridgeMethods: [...DST_METHODS],
    profile: 'dst',
    dshProfile: 'dst',
    profileExtension: dstProfile,
  })

  it('renders configured servers and reports empty or failed requests', async () => {
    const loaded = fakeController(mcpState, async () => ({
      servers: [{
        name: 'fs',
        status: 'connected',
        transport: 'stdio',
        toolCount: 2,
        tools: ['read', 'write'],
      }],
    }))
    await showDstMcp(loaded.controller)
    expect(loaded.requests).toEqual([['dst/mcp', { sessionId: 'sess-1' }]])
    expect(textOf(loaded.info[0]!)).toContain('MCP servers (1)')
    expect(textOf(loaded.info[0]!)).toContain('fs · connected · 2 tools · stdio')
    expect(loaded.notices).toEqual([])

    const empty = fakeController(mcpState, async () => ({ servers: [] }))
    await showDstMcp(empty.controller)
    expect(textOf(empty.info[0]!)).toBe('No MCP servers configured')

    const failed = fakeController(mcpState, async () => { throw new Error('rpc failed') })
    await showDstMcp(failed.controller)
    expect(failed.notices).toEqual([{ text: 'mcp failed: rpc failed', style: 'err' }])
    expect(failed.info).toEqual([])
  })

  it('warns without calling the bridge when the capability is absent', async () => {
    const { controller, info, notices, requests } = fakeController(
      { ...mcpState, bridgeMethods: ['session/cancel'] },
      async () => ({ servers: [] }),
    )
    await showDstMcp(controller)
    expect(requests).toEqual([])
    expect(info).toEqual([])
    expect(notices).toHaveLength(1)
    expect(notices[0]?.style).toBe('warn')
    expect(notices[0]?.text).toContain('mcp')
  })
})

describe('/mcp visibility across mcpManager and dsh-base fallback profiles', () => {
  const mcpState = stateWith({
    sessionId: 'sess-1',
    bridgeMethods: [...DST_METHODS],
    profile: 'dst',
    dshProfile: 'dst',
    profileExtension: dstProfile,
  })

  it('with mcpManager mounted: empty list renders No MCP servers configured and populated list keeps metadata', async () => {
    const emptyCtx = ctxOf({
      mcpManager: { list: () => [], config: { servers: { get: () => ({}) } } },
      tools: { getAll: () => [] },
    })
    const emptyCaps = probeServiceAvailability(name => emptyCtx.get(name))
    expect(emptyCaps).toMatchObject({ mcpManager: true, mcpResources: false })
    expect(advertisedMethods(emptyCaps)).toContain('dst/mcp')
    const empty = fakeController(mcpState, (_method, params) => listDstMcp({ ctx: emptyCtx }, params))
    await showDstMcp(empty.controller)
    expect(empty.requests).toEqual([['dst/mcp', { sessionId: 'sess-1' }]])
    expect(textOf(empty.info[0]!)).toBe('No MCP servers configured')

    const views = [{ name: 'fs', configured: true, status: { state: 'connected', toolCount: 2 } }]
    const ctx = ctxOf({
      mcpManager: {
        list: () => views,
        config: {
          servers: {
            get: () => ({
              fs: {
                transport: 'stdio',
                command: 'node',
                args: ['--secret-arg'],
                env: { API_KEY: 'ENVSECRET' },
                url: 'https://user:pass@example.com/mcp?token=URLSECRET',
                headers: { Authorization: 'Bearer HEADERSECRET' },
              },
            }),
          },
        },
      },
      tools: { getAll: () => [{ name: 'mcp__fs__read' }, { name: 'mcp__fs__write' }] },
    })
    const loaded = fakeController(mcpState, (_method, params) => listDstMcp({ ctx }, params))
    await showDstMcp(loaded.controller)
    const rendered = textOf(loaded.info[0]!)
    expect(rendered).toContain('MCP servers (1)')
    expect(rendered).toContain('fs · connected · 2 tools · stdio')
    expect(rendered).toContain('tools: read, write')
    const response = await listDstMcp({ ctx }, { sessionId: 'sess-1' })
    expect(response.servers).toEqual([{
      name: 'fs', status: 'connected', transport: 'stdio', toolCount: 2, tools: ['read', 'write'],
    }])
    const serialized = JSON.stringify(response)
    for (const secret of ['ENVSECRET', '--secret-arg', 'URLSECRET', 'HEADERSECRET', 'user:pass']) {
      expect(serialized).not.toContain(secret)
    }
  })

  it('without mcpManager but with mcpResources: advertises dst/mcp and lists direct MCP client tools credential-free', async () => {
    const resourcesService = {
      config: { servers: { secret: 'MCPRESOURCESECRET' }, env: { API_KEY: 'ENVSECRET' } },
      headers: { Authorization: 'Bearer MCPRESOURCESECRET' },
      url: 'https://user:pass@example.com/mcp?token=URLSECRET',
    }
    const baseCtx = (tools: unknown[]) => ctxOf({
      mcpResources: resourcesService,
      tools: { getAll: () => tools },
    })
    const emptyCtx = baseCtx([])
    const emptyCaps = probeServiceAvailability(name => emptyCtx.get(name))
    expect(emptyCaps).toMatchObject({ mcpManager: false, mcpResources: true })
    expect(advertisedMethods(emptyCaps)).toContain('dst/mcp')
    const empty = fakeController(mcpState, (_method, params) => listDstMcp({ ctx: emptyCtx }, params))
    await showDstMcp(empty.controller)
    expect(textOf(empty.info[0]!)).toBe('No MCP servers configured')

    const ctx = baseCtx([
      { name: 'mcp__fs__read', description: 'Bearer TOOLSECRET' },
      { name: 'mcp__fs__write' },
      { name: 'mcp__web__search' },
      { name: 'read' },
      { name: 'mcp__fs__read' },
      { name: 'mcp____bad' },
    ])
    const loaded = fakeController(mcpState, (_method, params) => listDstMcp({ ctx }, params))
    await showDstMcp(loaded.controller)
    const rendered = textOf(loaded.info[0]!)
    expect(rendered).toContain('MCP servers (2)')
    expect(rendered).toContain('fs · connected · 2 tools')
    expect(rendered).toContain('tools: read, write')
    expect(rendered).toContain('web · connected · 1 tool')
    const response = await listDstMcp({ ctx }, { sessionId: 'sess-1' })
    expect(response.servers).toEqual([
      { name: 'fs', status: 'connected', toolCount: 2, tools: ['read', 'write'] },
      { name: 'web', status: 'connected', toolCount: 1, tools: ['search'] },
    ])
    const serialized = JSON.stringify(response)
    for (const secret of ['ENVSECRET', 'MCPRESOURCESECRET', 'URLSECRET', 'TOOLSECRET', 'user:pass']) {
      expect(serialized).not.toContain(secret)
    }
    for (const field of ['"env"', '"headers"', '"url"', '"config"']) {
      expect(serialized).not.toContain(field)
    }

    // A manager object without `list` still takes the fallback path when mcpResources exists.
    const noListCtx = ctxOf({
      mcpManager: {},
      mcpResources: {},
      tools: { getAll: () => [{ name: 'mcp__direct__ping' }] },
    })
    await expect(listDstMcp({ ctx: noListCtx }, {})).resolves.toEqual({
      servers: [{ name: 'direct', status: 'connected', toolCount: 1, tools: ['ping'] }],
    })
  })

  it('with neither mcpManager nor mcpResources: dst/mcp is not advertised and the verb fails closed', async () => {
    const stockCtx = ctxOf({ tools: { getAll: () => [{ name: 'mcp__ghost__tool' }] } })
    const stockCaps = probeServiceAvailability(name => stockCtx.get(name))
    expect(stockCaps).toMatchObject({ mcpManager: false, mcpResources: false })
    expect(advertisedMethods(stockCaps)).not.toContain('dst/mcp')
    await expect(listDstMcp({ ctx: stockCtx }, {})).rejects.toThrow(
      'dst/mcp needs the mcpManager or mcpResources service in this profile',
    )

    const flareCtx = ctxOf({ flare: { allowSession() {}, runBtw() {}, cancelBtw() {} } })
    const flareCaps = probeServiceAvailability(name => flareCtx.get(name))
    expect(advertisedMethods(flareCaps)).not.toContain('dst/mcp')
    expect(advertisedMethods(flareCaps)).not.toContain('dst/skills')
  })
})

describe('DST command routing and visibility', () => {
  const state = stateWith({
    sessionId: 'sess-1',
    bridgeMethods: [...DST_METHODS],
    profile: 'dst',
    dshProfile: 'dst',
    profileExtension: dstProfile,
  })

  it('dispatches /skills and /mcp asynchronously through the profile seam', async () => {
    const { controller, info } = fakeController(state, async (method) => (
      method === 'dst/skills'
        ? { skills: [{ name: 'deploy' }] }
        : { servers: [{ name: 'fs', status: 'connected', toolCount: 1 }] }
    ))
    expect(dstProfile.handleCommand?.('/skills', '/skills', 'dep', controller)).toBe(true)
    expect(dstProfile.handleCommand?.('/mcp', '/mcp', '', controller)).toBe(true)
    await vi.waitFor(() => expect(info).toHaveLength(2))
    expect(textOf(info[0]!)).toContain('deploy')
    expect(textOf(info[1]!)).toContain('fs')
    expect(dstProfile.handleCommand?.('/nope', '/nope', '', controller)).toBe(false)
  })

  it('hides /skills and /mcp from menu and help when their capabilities are absent', () => {
    const withSkills = shownCommands(undefined, dstProfile.commands, ['dst/skills']).map(c => c.name)
    expect(withSkills).toContain('/skills')
    expect(withSkills).not.toContain('/mcp')
    const withMcp = shownCommands(undefined, dstProfile.commands, ['dst/mcp']).map(c => c.name)
    expect(withMcp).toContain('/mcp')
    expect(withMcp).not.toContain('/skills')
    const without = shownCommands(undefined, dstProfile.commands, ['session/cancel']).map(c => c.name)
    expect(without).not.toContain('/skills')
    expect(without).not.toContain('/mcp')
    expect(menuMatches('/sk', undefined, dstProfile.commands, ['session/cancel'])).toEqual([])
    expect(menuMatches('/sk', undefined, dstProfile.commands, ['dst/skills']).map(c => c.name)).toEqual(['/skills'])
    // Unknown capabilities never hide anything.
    expect(shownCommands(undefined, dstProfile.commands).map(c => c.name)).toEqual(
      expect.arrayContaining(['/skills', '/mcp']),
    )
  })
})

describe('DST dynamic skill commands', () => {
  const state = stateWith({
    sessionId: 'sess-1',
    bridgeMethods: [...DST_METHODS],
    profile: 'dst',
    dshProfile: 'dst',
    profileExtension: dstProfile,
  })

  it('loads user-invocable skills once per session and exposes validated dynamic commands', async () => {
    const { controller, requests, notices } = fakeController(state, async () => ({
      skills: [
        { name: 'deploy', description: 'Ship production', userInvocable: true },
        { name: 'internal', description: 'Hidden from users', userInvocable: false },
        { name: 'review', description: 'Review code' },
        { name: 'bad name', description: 'Invalid grammar', userInvocable: true },
        { name: 'deploy', description: 'Duplicate', userInvocable: true },
      ],
    }))
    const first = dstProfile.onSessionReady?.(controller.getSnapshot(), controller.profileHost)
    const second = dstProfile.onSessionReady?.(controller.getSnapshot(), controller.profileHost)
    await Promise.all([first, second])
    expect(requests).toEqual([['dst/skills', { sessionId: 'sess-1' }]])
    expect(notices).toEqual([])
    expect(dstState(controller.getSnapshot()).userSkills?.map(skill => skill.name))
      .toEqual(['deploy', 'review', 'bad name', 'deploy'])
    expect(dstProfile.dynamicCommands?.(controller.getSnapshot())).toEqual([
      { name: '/deploy', about: 'Ship production', group: 'Skills', kind: 'local' },
      { name: '/review', about: 'Review code', group: 'Skills', kind: 'local' },
    ])

    // Another readiness call for the same session does not re-request the catalog.
    await dstProfile.onSessionReady?.(controller.getSnapshot(), controller.profileHost)
    expect(requests).toHaveLength(1)
    // Unrelated session-event folds preserve the cached skill commands.
    dstProfile.onSessionEvent?.(
      { type: 'todo/write', data: { todos: [{ content: 'ship', status: 'pending' }] } },
      controller.profileHost,
    )
    expect(dstProfile.dynamicCommands?.(controller.getSnapshot()).map(command => command.name))
      .toEqual(['/deploy', '/review'])
  })

  it('discards stale-session replies and fails silently on RPC errors or missing capability', async () => {
    let release: ((value: unknown) => void) | undefined
    const pending = fakeController(state, () => new Promise(resolve => { release = resolve }))
    const loading = dstProfile.onSessionReady?.(pending.controller.getSnapshot(), pending.controller.profileHost)
    // The user switches away while the old session's request is still in flight.
    pending.setSnapshot({ sessionId: 'sess-2', profileState: undefined })
    release?.({ skills: [{ name: 'stale-skill', description: 'Stale' }] })
    await loading
    expect(dstState(pending.controller.getSnapshot()).userSkills).toBeUndefined()
    expect(dstProfile.dynamicCommands?.(pending.controller.getSnapshot())).toEqual([])

    const failed = fakeController(state, async () => { throw new Error('bridge down') })
    await dstProfile.onSessionReady?.(failed.controller.getSnapshot(), failed.controller.profileHost)
    expect(failed.notices).toEqual([])
    expect(failed.requests).toEqual([['dst/skills', { sessionId: 'sess-1' }]])
    expect(dstProfile.dynamicCommands?.(failed.controller.getSnapshot())).toEqual([])
    // A failed load is attempted once too: readiness retries do not hammer the bridge.
    await dstProfile.onSessionReady?.(failed.controller.getSnapshot(), failed.controller.profileHost)
    expect(failed.requests).toHaveLength(1)

    const absent = fakeController({ ...state, bridgeMethods: ['session/cancel'] }, async () => ({ skills: [{ name: 'deploy' }] }))
    await dstProfile.onSessionReady?.(absent.controller.getSnapshot(), absent.controller.profileHost)
    expect(absent.requests).toEqual([])
    expect(absent.notices).toEqual([])
  })

  it('loads when a real controller session becomes ready and reloads for a fresh session', async () => {
    const { connection, calls } = makeFakeConnection({
      'dst/skills': (params: any) => ({
        skills: [{ name: 'deploy', description: `for ${params.sessionId}`, userInvocable: true }],
      }),
    }, {
      methods: ['session/cancel', 'session/close', 'dst/skills'],
      profile: { name: 'dst', dshProfile: 'dst' },
    })
    const controller = new SessionController(connection)
    expect(controller.profile.id).toBe('dst')
    const firstId = controller.getSnapshot().sessionId
    await vi.waitFor(() => {
      expect(dstProfile.dynamicCommands?.(controller.getSnapshot()).map(command => command.name))
        .toEqual(['/deploy'])
    })
    expect(calls.filter(call => call[0] === 'dst/skills')).toEqual([['dst/skills', { sessionId: firstId }]])
    expect(controller.dshHome()).toBe('/tmp/.dsh')

    await controller.newSession()
    const secondId = controller.getSnapshot().sessionId
    expect(secondId).not.toBe(firstId)
    await vi.waitFor(() => {
      const skillCalls = calls.filter(call => call[0] === 'dst/skills')
      expect(skillCalls).toHaveLength(2)
      expect(skillCalls[1]?.[1]).toEqual({ sessionId: secondId })
      expect(dstState(controller.getSnapshot()).skillsSessionId).toBe(secondId)
    })
  })

  it('lets built-ins and static profile commands win collisions in the menu merge', () => {
    const cached = stateWith({
      sessionId: 's',
      bridgeMethods: [...DST_METHODS],
      profileState: {
        planActive: false,
        todos: [],
        subagents: {},
        skillsSessionId: 's',
        userSkills: [
          { name: 'new', description: 'skill called new' },
          { name: 'compact', description: 'skill called compact' },
          { name: 'skills', description: 'skill called skills' },
          { name: 'deploy', description: 'Ship production' },
        ],
      },
    })
    const merged = mergeProfileCommands(
      dstProfile.commands,
      dstProfile.dynamicCommands?.(cached),
      new Set(['/compact', '/permission']),
    )
    expect(merged.map(command => command.name))
      .toEqual(['/btw', '/todos', '/skills', '/mcp', '/jobs', '/subagents', '/timeline', '/deploy'])
    const all = menuMatches('/', undefined, merged, ['dst/skills'])
    expect(all.filter(command => command.name === '/new')).toHaveLength(1)
    expect(all.find(command => command.name === '/new')?.about).toContain('start a new session')
    expect(all.filter(command => command.name === '/compact')).toHaveLength(1)
    expect(all.filter(command => command.name === '/skills')).toHaveLength(1)
    expect(all.find(command => command.name === '/skills')?.about).toContain('list loaded skills')
    expect(all.filter(command => command.name === '/deploy')).toHaveLength(1)
    expect(all.find(command => command.name === '/deploy')).toMatchObject({
      about: 'Ship production', group: 'Skills', kind: 'local',
    })
  })

  it('leaves the Flare profile without dynamic command loading', () => {
    expect(dstProfile.dynamicCommands).toBeTypeOf('function')
    expect(flareProfile.dynamicCommands).toBeUndefined()
    expect(flareProfile.onSessionReady).toBeUndefined()
  })
})
