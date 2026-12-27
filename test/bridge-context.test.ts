import { describe, expect, it } from 'vitest'
import {
  MAX_MCP_ERROR,
  MAX_MCP_SERVERS,
  MAX_MCP_TOOL_NAME,
  MAX_MCP_TOOLS,
  MAX_SKILL_DESCRIPTION,
  MAX_SKILL_NAME,
  MAX_SKILL_SOURCE,
  MAX_SKILLS,
  collectSessionContext,
  readMcpServers,
  sanitizeErrorText,
} from '../src/bridge/context.js'
import { listDstMcp, listDstSkills } from '../src/bridge/dst.js'
import { contextRows, type SessionContextReport } from '../src/core/context.js'
import { stateWith } from './support/fixtures.js'

function ctxOf(services: Record<string, unknown>): { get(name: string): unknown } {
  return {
    get(name: string) {
      return services[name]
    },
  }
}

describe('dst/skills bridge verb', () => {
  it('lists skill summaries with the agent scope and working-directory cwd, bounded and sanitized', async () => {
    const session = { header: { cwd: '/launch' } }
    const agent = { session }
    const lookups: unknown[] = []
    const ctx = ctxOf({
      workingDirectory: {
        get(seen: unknown) {
          expect(seen).toBe(session)
          return '/repo'
        },
      },
      skills: {
        async list(lookup: unknown) {
          lookups.push(lookup)
          return [
            { name: ' alpha ', description: 'first\nsecond', source: 'project-dsh', invocation: 'model' },
            { name: 'bad\nname', description: 'x'.repeat(300), source: 's'.repeat(80) },
            { description: 'missing name' },
            null,
            'not-an-object',
          ]
        },
      },
    })
    const host = {
      ctx,
      agentFor: async (id: unknown) => {
        expect(id).toBe('sess')
        return agent
      },
    }
    const result = await listDstSkills(host, { sessionId: 'sess' })
    expect(lookups).toEqual([{ scope: agent, cwd: '/repo' }])
    expect(result.skills).toHaveLength(2)
    expect(result.skills[0]).toEqual({ name: 'alpha', description: 'first second', source: 'project-dsh' })
    const second = result.skills[1]!
    expect(second.name).toBe('bad name')
    expect(second.name.length).toBeLessThanOrEqual(MAX_SKILL_NAME)
    expect(second.description?.length).toBeLessThanOrEqual(MAX_SKILL_DESCRIPTION)
    expect(second.description?.endsWith('…')).toBe(true)
    expect(second.source?.length).toBeLessThanOrEqual(MAX_SKILL_SOURCE)
    expect(second.description).not.toContain('\n')
    expect(second).not.toHaveProperty('invocation')
  })

  it('falls back to snapshot(), the session header cwd and empty results on failure', async () => {
    const lookups: unknown[] = []
    const snapshotHost = {
      ctx: ctxOf({
        workingDirectory: {
          get() {
            throw new Error('no cwd service')
          },
        },
        skills: {
          async snapshot(lookup: unknown) {
            lookups.push(lookup)
            return { skills: [{ name: 'snap', description: 'from snapshot' }], complete: false }
          },
        },
      }),
      agentFor: () => ({ session: { header: { cwd: '/from-header' } } }),
    }
    await expect(listDstSkills(snapshotHost, { sessionId: 's' })).resolves.toEqual({
      skills: [{ name: 'snap', description: 'from snapshot' }],
    })
    expect(lookups[0]).toMatchObject({ cwd: '/from-header' })

    const throwingHost = {
      ctx: ctxOf({
        skills: {
          async list() {
            throw new Error('registry exploded')
          },
        },
      }),
    }
    await expect(listDstSkills(throwingHost, {})).resolves.toEqual({ skills: [] })
    const malformed = {
      ctx: ctxOf({ skills: { async list() { return { nope: true } } } }),
    }
    await expect(listDstSkills(malformed, {})).resolves.toEqual({ skills: [] })
  })

  it('carries the resolved userInvocable policy only when the registry supplies a boolean', async () => {
    const result = await listDstSkills({
      ctx: ctxOf({
        skills: {
          async list() {
            return [
              { name: 'deploy', description: 'Ship it', invocation: { modelInvocable: true, userInvocable: true } },
              { name: 'internal', invocation: { modelInvocable: true, userInvocable: false } },
              { name: 'legacy', userInvocable: false },
              { name: 'plain', invocation: 'model' },
              { name: 'malformed', invocation: { userInvocable: 'yes' } },
            ]
          },
        },
      }),
    }, {})
    expect(result.skills).toEqual([
      { name: 'deploy', description: 'Ship it', userInvocable: true },
      { name: 'internal', userInvocable: false },
      { name: 'legacy', userInvocable: false },
      { name: 'plain' },
      { name: 'malformed' },
    ])
    expect(JSON.stringify(result.skills)).not.toContain('invocation')
  })

  it('bounds the skill list and throws a clear error when the service is absent', async () => {
    const many = Array.from({ length: MAX_SKILLS + 25 }, (_, index) => ({ name: `skill-${index}` }))
    const bounded = await listDstSkills({
      ctx: ctxOf({ skills: { async list() { return many } } }),
    }, {})
    expect(bounded.skills).toHaveLength(MAX_SKILLS)
    expect(bounded.skills.at(-1)?.name).toBe(`skill-${MAX_SKILLS - 1}`)

    await expect(listDstSkills({ ctx: ctxOf({}) }, {})).rejects.toThrow(
      'dst/skills needs the skills service in this profile',
    )
    await expect(listDstSkills({ ctx: ctxOf({ skills: { list: 'nope' } }) }, {})).rejects.toThrow(
      'dst/skills needs the skills service in this profile',
    )
    // An agent lookup failure does not break the listing.
    const result = await listDstSkills({
      ctx: ctxOf({ skills: { async list() { return [{ name: 'ok' }] } } }),
      agentFor: async () => { throw new Error('gone') },
    }, { sessionId: 'stale' })
    expect(result.skills).toEqual([{ name: 'ok' }])
  })
})

describe('dst/mcp bridge verb', () => {
  it('reports statuses, transports and tools without exposing manager config secrets', async () => {
    const serverConfig = {
      fs: {
        transport: 'stdio',
        command: 'node',
        args: ['--secret-arg'],
        env: { API_KEY: 'ENVSECRET' },
        cwd: '/private/dir',
      },
      web: {
        transport: 'streamable-http',
        url: 'https://user:pass@example.com/mcp?key=URLSECRET',
        headers: { Authorization: 'Bearer HEADERSECRET' },
      },
    }
    const views = [
      { name: 'fs', configured: true, status: { state: 'connected', toolCount: 2 } },
      { name: 'web', configured: true, status: { state: 'waiting-credentials' } },
      {
        name: 'broken',
        configured: true,
        status: {
          state: 'failed',
          lastError:
            'connect https://user:pass@example.com/x?token=URLSECRET failed: '
            + 'Authorization: Bearer HEADERSECRET api_key=KVSECRET ${credential:cred-secret} sk-abcdefgh1234',
        },
      },
      {
        name: 'cleanup',
        status: {
          state: 'failed',
          reason: 'cleanup',
          result: {
            closeConfirmed: false,
            cleanupError: 'cleanup failed at https://u:p@host: Authorization: Basic BASICSECRET',
          },
        },
      },
      { name: 'reason', status: { state: 'failed', reason: 'load' } },
      { name: 'direct', transport: 'stdio', toolCount: 0, status: { state: 'closed' } },
      { name: 'string-status', status: 'connected', toolCount: 3 },
    ]
    const toolDefs = [
      { name: 'mcp__fs__read' },
      { name: 'mcp__fs__write' },
      { name: 'mcp__web__search' },
      { name: 'read' },
      { name: 'mcp__ghost__ignored' },
      { name: 'mcp____bad' },
    ]
    const toolScopes: unknown[] = []
    const agent = { id: 'agent-1' }
    const ctx = ctxOf({
      mcpManager: {
        list: () => views,
        config: { servers: { get: () => serverConfig } },
      },
      tools: {
        getAll: async (scope: unknown) => {
          toolScopes.push(scope)
          return toolDefs
        },
      },
    })
    const result = await listDstMcp({
      ctx,
      agentFor: async (id: unknown) => {
        expect(id).toBe('sess')
        return agent
      },
    }, { sessionId: 'sess' })
    expect(toolScopes).toEqual([agent])
    const byName = Object.fromEntries(result.servers.map(server => [server.name, server]))
    expect(byName.fs).toEqual({
      name: 'fs', status: 'connected', transport: 'stdio', toolCount: 2, tools: ['read', 'write'],
    })
    expect(byName.web).toEqual({
      name: 'web', status: 'waiting-credentials', transport: 'streamable-http', toolCount: 1, tools: ['search'],
    })
    expect(byName.broken?.status).toBe('failed')
    expect(byName.broken?.transport).toBeUndefined()
    expect(byName.broken?.toolCount).toBe(0)
    expect(byName.broken?.error).toContain('[redacted-url]')
    expect(byName.broken?.error).toContain('[redacted]')
    expect(byName.broken?.error).not.toContain('URLSECRET')
    expect(byName.broken?.error).not.toContain('HEADERSECRET')
    expect(byName.broken?.error).not.toContain('KVSECRET')
    expect(byName.broken?.error).not.toContain('cred-secret')
    expect(byName.broken?.error).not.toContain('sk-abcdefgh1234')
    expect(byName.broken?.error).not.toContain('user:pass')
    expect(byName.cleanup?.error).toContain('[redacted]')
    expect(byName.cleanup?.error).not.toContain('BASICSECRET')
    expect(byName.cleanup?.error).not.toContain('u:p')
    expect(byName.reason?.error).toBe('failed to load')
    expect(byName.direct).toEqual({ name: 'direct', status: 'closed', transport: 'stdio', toolCount: 0 })
    expect(byName['string-status']).toMatchObject({ status: 'connected', toolCount: 3 })
    const serialized = JSON.stringify(result.servers)
    for (const secret of [
      'ENVSECRET', '--secret-arg', 'URLSECRET', 'HEADERSECRET', 'user:pass',
      'private/dir', 'KVSECRET', 'cred-secret', 'BASICSECRET', 'sk-abcdefgh1234',
    ]) {
      expect(serialized).not.toContain(secret)
    }
    expect(serialized).not.toContain('"command"')
    expect(serialized).not.toContain('"env"')
    expect(serialized).not.toContain('"headers"')
    expect(serialized).not.toContain('"url"')
  })

  it('bounds servers, tools, tool names and error text; tolerates tool-list failures', async () => {
    const views = Array.from({ length: MAX_MCP_SERVERS + 10 }, (_, index) => ({
      name: `server-${index}`,
      status: { state: 'connected', toolCount: MAX_MCP_TOOLS + 5 },
      tools: Array.from({ length: MAX_MCP_TOOLS + 5 }, (_, tool) => `${'t'.repeat(120)}-${tool}`),
    }))
    const longError = `connect failed: ${'e'.repeat(500)}`
    views[0]!.status.lastError = longError
    const ctx = ctxOf({
      mcpManager: { list: () => views },
    })
    const result = await listDstMcp({ ctx }, {})
    expect(result.servers).toHaveLength(MAX_MCP_SERVERS)
    expect(result.servers[0]?.tools).toHaveLength(MAX_MCP_TOOLS)
    expect(result.servers[0]?.tools?.[0]?.length).toBeLessThanOrEqual(MAX_MCP_TOOL_NAME)
    expect(result.servers[0]?.tools?.[0]?.endsWith('…')).toBe(true)
    expect(result.servers[0]?.error?.length).toBeLessThanOrEqual(MAX_MCP_ERROR)
    expect(result.servers[0]?.error?.endsWith('…')).toBe(true)

    // A scoped getAll failure falls back to the unscoped list.
    const scopes: unknown[] = []
    const fallbackAgent = { id: 'a' }
    const fallback = await readMcpServers(ctxOf({
      mcpManager: { list: () => [{ name: 'fs', status: { state: 'connected', toolCount: 1 } }] },
      tools: {
        getAll(scope?: unknown) {
          scopes.push(scope)
          if (scope !== undefined) throw new Error('scope failed')
          return [{ name: 'mcp__fs__read' }]
        },
      },
    }), fallbackAgent)
    expect(scopes).toEqual([fallbackAgent, undefined])
    expect(fallback).toEqual([{
      name: 'fs', status: 'connected', toolCount: 1, tools: ['read'],
    }])

    // Both tool reads failing still leaves the server row intact.
    const noTools = await readMcpServers(ctxOf({
      mcpManager: { list: () => [{ name: 'fs', status: { state: 'connected', toolCount: 0 } }] },
      tools: { getAll() { throw new Error('no tools') } },
    }))
    expect(noTools).toEqual([{ name: 'fs', status: 'connected', toolCount: 0 }])
  })

  it('returns an empty list when list() throws and throws when the service is absent', async () => {
    await expect(listDstMcp({
      ctx: ctxOf({ mcpManager: { list() { throw new Error('manager exploded') } } }),
    }, {})).resolves.toEqual({ servers: [] })
    await expect(listDstMcp({ ctx: ctxOf({}) }, {})).rejects.toThrow(
      'dst/mcp needs the mcpManager or mcpResources service in this profile',
    )
    await expect(listDstMcp({ ctx: ctxOf({ mcpManager: { list: 'no' } }) }, {})).rejects.toThrow(
      'dst/mcp needs the mcpManager or mcpResources service in this profile',
    )
    // A throwing agent lookup is ignored, not fatal.
    await expect(listDstMcp({
      ctx: ctxOf({ mcpManager: { list: () => [] } }),
      agentFor: async () => { throw new Error('gone') },
    }, { sessionId: 'stale' })).resolves.toEqual({ servers: [] })
  })
})

describe('sanitizeErrorText', () => {
  it('redacts credential templates, URLs, headers, key-values, Bearer and token shapes', () => {
    const clean = sanitizeErrorText(
      'failed ${credential:abc} https://u:p@example.com/mcp?token=QSECRET '
      + '"Authorization": "Bearer JSONSECRET" api_key=KVSECRET password="PW SECRET" '
      + 'Bearer STANDALONESECRET sk-abcdefgh1234',
    )
    for (const secret of [
      '${credential', 'abc', 'u:p', 'QSECRET', 'JSONSECRET', 'KVSECRET',
      'PW SECRET', 'STANDALONESECRET', 'sk-abcdefgh1234',
    ]) {
      expect(clean).not.toContain(secret)
    }
    expect(clean).toContain('[redacted]')
    expect(clean.length).toBeLessThanOrEqual(MAX_MCP_ERROR)
    expect(sanitizeErrorText(new Error('boom at https://u:p@host'))).toBe('boom at [redacted-url]')
    expect(sanitizeErrorText(undefined)).toBe('')
    expect(sanitizeErrorText(null)).toBe('')
    expect(sanitizeErrorText('')).toBe('')
  })
})

describe('session/context collector', () => {
  it('collects model, tokens, counts, tools, instructions, skills and MCP from real service shapes', async () => {
    const events = [
      { type: 'request/context', data: { provider: 'log-provider', model: 'log-model', contextWindow: 12000 } },
      { type: 'request/header', data: { header: { config: { provider: 'header-provider', model: 'header-model', reasoningEffort: 'high' } } } },
      {
        type: 'assistant/message',
        data: { usage: { inputTokens: 500, cacheReadTokens: 100, cacheWriteTokens: 50, outputTokens: 20, totalTokens: 670 } },
      },
      { type: 'assistant/message', data: { message: {} } },
      {
        type: 'user/message',
        data: {
          source: {
            kind: 'agent-instructions',
            changes: [
              { action: 'set', scope: '/repo/AGENTS.md' },
              { action: 'set', scope: '/repo/old.md' },
            ],
          },
        },
      },
      {
        type: 'user/message',
        data: { source: { kind: 'agent-instructions', changes: [{ action: 'remove', scope: '/repo/old.md' }] } },
      },
      { type: 'turn/start', data: { turn: 1 } },
      { type: 'turn/end', data: { turn: 1 } },
      { type: 'turn/start', data: { turn: 2 } },
      { type: 'turn/end', data: { turn: 2 } },
      { type: 'user/message', data: {} },
      { type: 'assistant/message', data: {} },
      { type: 'tool/result', data: {} },
    ]
    const session = {
      seq: 13,
      header: { cwd: '/launch' },
      readEvents: async (from?: number, to?: number) => {
        expect([from, to]).toEqual([0, 13])
        return events
      },
      requestContext: () => ({ provider: 'req-provider', model: 'req-model', contextWindow: 9000 }),
      deriveMessages: () => [
        { source: { kind: 'user' } },
        { source: { kind: 'assistant' } },
        { source: { kind: 'tool' } },
        { source: { kind: 'agent-instructions', changes: [{ action: 'set', scope: '/repo/derived.md' }] } },
      ],
    }
    const agent = {
      session,
      model: { current: () => ({ provider: 'deepseek', model: 'chat', reasoningEffort: 'low' }) },
    }
    const toolDefs = Array.from({ length: 45 }, (_, index) => ({ name: `tool-${index}` }))
    const skillLookups: unknown[] = []
    const resolveCalls: Array<[string, string, unknown]> = []
    const ctx = ctxOf({
      workingDirectory: {
        get(seen: unknown) {
          expect(seen).toBe(session)
          return '/repo'
        },
      },
      tokenMeter: {
        contextPressure: async (seen: unknown) => {
          expect(seen).toBe(session)
          return { pressureTokens: 1000, contextWindow: 4000 }
        },
      },
      llm: {
        resolveModelInfo: async (provider: string, model: string, signal: unknown) => {
          resolveCalls.push([provider, model, signal])
          return { name: 'Chat Large', context: { contextWindow: 8000 } }
        },
      },
      tools: {
        getAll: async (seen: unknown) => {
          expect(seen).toBe(agent)
          return toolDefs
        },
      },
      skills: {
        list: async (lookup: unknown) => {
          skillLookups.push(lookup)
          return [{ name: 'one' }, { name: 'two' }]
        },
      },
      mcpManager: {
        list: () => [
          { name: 'a', status: { state: 'connected', toolCount: 3 } },
          { name: 'b', status: { state: 'waiting-credentials' } },
        ],
      },
      loader: {
        entries: () => [{ options: { id: 'agent-instructions', name: '@deepseek-ai/dsh-agent-instructions' }, disabled: false, fiber: {} }],
      },
    })
    const report = await collectSessionContext({
      ctx,
      agentFor: async (id: unknown) => {
        expect(id).toBe('sess-1')
        return agent
      },
    }, { sessionId: 'sess-1' })
    expect(skillLookups).toEqual([{ scope: agent, cwd: '/repo' }])
    expect(resolveCalls).toHaveLength(1)
    expect(resolveCalls[0]?.[0]).toBe('deepseek')
    expect(resolveCalls[0]?.[1]).toBe('chat')
    expect(resolveCalls[0]?.[2]).toBeInstanceOf(AbortSignal)
    expect(report).toEqual({
      sessionId: 'sess-1',
      model: { provider: 'deepseek', id: 'chat', name: 'Chat Large', reasoningEffort: 'low' },
      contextWindow: 4000,
      tokens: {
        prompt: 650,
        fresh: 500,
        cached: 100,
        cacheWrite: 50,
        output: 20,
        total: 670,
        requests: 1,
        cacheHitPercent: 15,
        percentOfWindow: 16,
      },
      messages: 4,
      turns: 2,
      tools: {
        count: 45,
        names: toolDefs.slice(0, 40).map(definition => definition.name),
        truncated: true,
      },
      instructions: { count: 2 },
      skills: { count: 2 },
      mcp: { servers: 2, connected: 1, tools: 3 },
    })
  })

  it('falls back to logged metadata, pressure tokens and snapshotEvents; omits unmounted blocks', async () => {
    const report = await collectSessionContext({
      ctx: ctxOf({
        tokenMeter: { contextPressure: async () => ({ pressureTokens: 123 }) },
      }),
      agentFor: () => ({
        session: {
          readEvents: async () => { throw new Error('read failed') },
          snapshotEvents: () => [
            { type: 'request/context', data: { provider: 'evp', model: 'evm' } },
            { type: 'turn/start', data: { turn: 1 } },
            { type: 'turn/end', data: { turn: 1 } },
            { type: 'turn/start', data: { turn: 2 } },
            { type: 'turn/end', data: { turn: 2 } },
            { type: 'user/message', data: {} },
            { type: 'assistant/message', data: {} },
          ],
        },
      }),
    }, { sessionId: 's' })
    expect(report).toEqual({
      sessionId: 's',
      model: { provider: 'evp', id: 'evm' },
      tokens: { prompt: 123, total: 123 },
      messages: 2,
      turns: 2,
      tools: { count: 0, names: [] },
    })
    expect('instructions' in report).toBe(false)
    expect('skills' in report).toBe(false)
    expect('mcp' in report).toBe(false)
    expect('contextWindow' in report).toBe(false)
  })

  it('detects the mounted agent-instructions plugin even with zero loaded files', async () => {
    const host = (entries: unknown[]) => ({
      ctx: ctxOf({ loader: { entries: () => entries } }),
      agentFor: () => ({
        session: {
          snapshotEvents: () => [],
          deriveMessages: () => [],
        },
      }),
    })
    const mounted = await collectSessionContext(host([
      { options: { name: '@deepseek-ai/dsh-agent-instructions' }, disabled: false, fiber: {} },
    ]), { sessionId: 's' })
    expect(mounted.instructions).toEqual({ count: 0 })

    const disabled = await collectSessionContext(host([
      { options: { name: '@deepseek-ai/dsh-agent-instructions' }, disabled: true, fiber: {} },
    ]), { sessionId: 's' })
    expect('instructions' in disabled).toBe(false)

    const disabledOption = await collectSessionContext(host([
      { options: { id: 'agent-instructions', disabled: true }, disabled: false, fiber: {} },
    ]), { sessionId: 's' })
    expect('instructions' in disabledOption).toBe(false)
  })

  it('degrades gracefully when optional services throw and validates the request', async () => {
    const report = await collectSessionContext({
      ctx: ctxOf({
        tokenMeter: { contextPressure: () => { throw new Error('meter') } },
        llm: { resolveModelInfo: async () => { throw new Error('llm') } },
        tools: { getAll: () => { throw new Error('tools') } },
        skills: { list: async () => { throw new Error('skills') } },
        mcpManager: { list: () => { throw new Error('mcp') } },
      }),
      agentFor: () => ({
        model: { current: () => { throw new Error('model') } },
        session: {
          readEvents: async () => { throw new Error('read') },
          snapshotEvents: () => { throw new Error('snapshot') },
          deriveMessages: () => { throw new Error('derive') },
          requestContext: () => { throw new Error('context') },
        },
      }),
    }, { sessionId: 's' })
    expect(report).toEqual({
      sessionId: 's',
      model: {},
      tokens: {},
      messages: 0,
      turns: 0,
      tools: { count: 0, names: [] },
      skills: { count: 0 },
      mcp: { servers: 0, connected: 0, tools: 0 },
    })

    const host = { ctx: ctxOf({}), agentFor: () => ({}) }
    await expect(collectSessionContext(host, {})).rejects.toThrow('sessionId must be a non-empty string')
    await expect(collectSessionContext(host, { sessionId: '' })).rejects.toThrow('sessionId must be a non-empty string')
    await expect(collectSessionContext(host, { sessionId: 's' })).rejects.toThrow('session/context requires a live session')
    await expect(collectSessionContext({
      ctx: ctxOf({}), agentFor: async () => { throw new Error('agent gone') },
    }, { sessionId: 's' })).rejects.toThrow('agent gone')
  })
})

describe('contextRows', () => {
  it('renders a full bridge report as compact labeled rows', () => {
    const report: SessionContextReport = {
      model: { provider: 'deepseek', id: 'chat', name: 'Chat Large', reasoningEffort: 'high' },
      contextWindow: 4000,
      tokens: {
        prompt: 650,
        fresh: 500,
        cached: 100,
        cacheWrite: 50,
        output: 20,
        total: 900,
        requests: 3,
        cacheHitPercent: 40,
        percentOfWindow: 16,
      },
      messages: 12,
      turns: 5,
      tools: { count: 20, names: ['read', 'write'], truncated: true },
      instructions: { count: 2 },
      skills: { count: 3 },
      mcp: { servers: 2, connected: 1, tools: 5 },
    }
    const map = Object.fromEntries(contextRows(report, stateWith()))
    expect(map.Model).toBe('deepseek/chat · Chat Large · effort high')
    expect(map.Context).toBe('650 / 4,000 (16%) · 3,350 remaining')
    expect(map.Tokens).toBe('prompt 650 · fresh 500 · cached 100 · hit 40% · output 20 · total 900 · 3 requests')
    expect(map.Messages).toBe('12')
    expect(map.Turns).toBe('5')
    expect(map.Tools).toBe('20 tools registered · read, write · list truncated')
    expect(map.Instructions).toBe('2 files loaded')
    expect(map.Skills).toBe('3 skills loaded')
    expect(map.MCP).toBe('2 servers · 1 connected · 5 tools')
  })

  it('falls back to live telemetry when the report is absent or rejects malformed values', () => {
    const state = stateWith([
      { id: 1, kind: 'user', text: 'q' },
      { id: 2, kind: 'assistant', text: 'a' },
      { id: 3, kind: 'tool-call', callId: 'c1', name: 'read', args: '', startedAt: 1 },
      { id: 4, kind: 'tool-call', callId: 'c2', name: 'grep', args: '', startedAt: 2 },
      { id: 5, kind: 'turn-end', outcome: 'done' },
    ], {
      route: { provider: 'p', model: 'm' },
      contextWindow: 2000,
      usage: { inputTokens: 100, cacheReadTokens: 50, outputTokens: 10, totalTokens: 170 },
    })
    const map = Object.fromEntries(contextRows(undefined, state))
    expect(map.Model).toBe('p/m')
    expect(map.Context).toBe('150 / 2,000 (8%) · 1,850 remaining')
    expect(map.Tokens).toBe('prompt 150 · fresh 100 · cached 50 · hit 33% · output 10 · total 170')
    expect(map.Messages).toBe('2')
    expect(map.Turns).toBe('1')
    expect(map.Tools).toBe('2 tools seen · read, grep')
    expect(map).not.toHaveProperty('Instructions')
    expect(map).not.toHaveProperty('Skills')
    expect(map).not.toHaveProperty('MCP')

    const malformed = Object.fromEntries(contextRows({
      model: { provider: '  ', id: '' },
      contextWindow: -5,
      tokens: { prompt: 'bad' },
      tools: { count: 2, names: null },
    } as unknown as SessionContextReport, stateWith()))
    expect(malformed.Context).toBe('no request yet')
    expect(malformed.Tokens).toBe('no tokens reported yet')
    expect(malformed.Tools).toBe('2 tools registered')
    const noRoute = stateWith()
    delete (noRoute as { route?: unknown }).route
    expect(contextRows(undefined, noRoute).find(([label]) => label === 'Model')).toBeUndefined()
    expect(contextRows(undefined, stateWith()).find(([label]) => label === 'Context')?.[1]).toBe('no request yet')
  })

  it('bounds the displayed tool-name list', () => {
    const names = Array.from({ length: 20 }, (_, index) => `tool-${index}`)
    const map = Object.fromEntries(contextRows({
      tools: { count: 20, names },
    }, stateWith()))
    expect(map.Tools).toBe(
      `20 tools registered · ${names.slice(0, 12).join(', ')} · +8 more`,
    )
  })
})
