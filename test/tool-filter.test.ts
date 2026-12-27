import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { advertisedMethods } from '../src/bridge/capabilities.js'
import { filterSessionTools, type ToolFilterHost } from '../src/bridge/tool-filter.js'

const DEFAULT_TOOLS = ['scout', 'audit', 'modify', 'read', 'write']

function fakeHost(names: readonly string[] = DEFAULT_TOOLS) {
  const restrictions: Array<{ allow?: string[]; deny?: string[] }> = []
  const agent = {
    ctx: {
      tools: {
        restrict(filter: { allow?: string[]; deny?: string[] }) {
          restrictions.push(filter)
          return () => {}
        },
      },
    },
  }
  const host: ToolFilterHost = {
    tools: {
      getAll(seen: unknown) {
        expect(seen).toBe(agent)
        return names.map(name => ({ name, description: name }))
      },
    },
    agentFor: (sessionId: string) => {
      expect(sessionId).toBe('s1')
      return agent
    },
  }
  return { host, restrictions, agent }
}

describe('session/tool-filter bridge verb (Piece #10)', () => {
  it('is capability-gated on the DSH tools service', () => {
    expect(advertisedMethods({})).not.toContain('session/tool-filter')
    expect(advertisedMethods({ tools: true })).toContain('session/tool-filter')
    expect(advertisedMethods({ tools: true })).not.toContain('session/rename')
    // The bridge handler is wired to the pure filter helper and the shared verb constant.
    const plugin = readFileSync(new URL('../src/bridge/plugin.ts', import.meta.url), 'utf8')
    expect(plugin).toContain('BRIDGE_METHODS.sessionToolFilter')
    expect(plugin).toContain('filterSessionTools')
    const contract = readFileSync(new URL('../src/core/bridge-contract.ts', import.meta.url), 'utf8')
    expect(contract).toContain("sessionToolFilter: 'session/tool-filter'")
  })

  it('applies allow and deny filters to the live agent through ctx.tools.restrict', async () => {
    const allowOnly = fakeHost()
    const allowed = await filterSessionTools(allowOnly.host, { sessionId: 's1', allow: ['scout', 'audit'] })
    expect(allowed).toEqual({ tools: ['scout', 'audit'], available: DEFAULT_TOOLS })
    expect(allowOnly.restrictions).toEqual([{ allow: ['scout', 'audit'] }])

    const denyOnly = fakeHost()
    const denied = await filterSessionTools(denyOnly.host, { sessionId: 's1', deny: ['modify'] })
    expect(denied).toEqual({ tools: ['scout', 'audit', 'read', 'write'], available: DEFAULT_TOOLS })
    expect(denyOnly.restrictions).toEqual([{ deny: ['modify'] }])

    const both = fakeHost()
    const intersected = await filterSessionTools(both.host, {
      sessionId: 's1', allow: ['scout', 'audit', 'modify'], deny: ['modify', 'read'],
    })
    expect(intersected.tools).toEqual(['scout', 'audit'])
    // Effective allow already excludes denied names; the agent's own restriction is monotonic.
    expect(both.restrictions).toEqual([{ allow: ['scout', 'audit'] }])
  })

  it('allows an explicitly empty allow list and a deny-only filter that removes every tool', async () => {
    const empty = fakeHost()
    const zero = await filterSessionTools(empty.host, { sessionId: 's1', allow: [] })
    expect(zero.tools).toEqual([])
    expect(empty.restrictions).toEqual([{ allow: [] }])

    const denyAll = fakeHost(['scout', 'audit'])
    const none = await filterSessionTools(denyAll.host, { sessionId: 's1', deny: ['audit', 'scout'] })
    expect(none.tools).toEqual([])
    expect(denyAll.restrictions).toEqual([{ deny: ['audit', 'scout'] }])
  })

  it('rejects unknown tool names and contradictions before installing any restriction', async () => {
    const unknownAllow = fakeHost()
    await expect(filterSessionTools(unknownAllow.host, { sessionId: 's1', allow: ['scout', 'bogus'] }))
      .rejects.toThrow(/unknown tool "bogus"; available tools: scout, audit, modify, read, write/)
    expect(unknownAllow.restrictions).toEqual([])

    const unknownDeny = fakeHost()
    await expect(filterSessionTools(unknownDeny.host, { sessionId: 's1', deny: ['modfy'] }))
      .rejects.toThrow(/deny names unknown tool "modfy"/)
    expect(unknownDeny.restrictions).toEqual([])

    const contradictory = fakeHost()
    await expect(filterSessionTools(contradictory.host, { sessionId: 's1', allow: ['scout'], deny: ['scout'] }))
      .rejects.toThrow(/contradictory/)
    expect(contradictory.restrictions).toEqual([])

    // Flare read-only CI style spec: scout+audit allowed, modify denied is valid.
    const flare = fakeHost(['scout', 'audit', 'modify'])
    const result = await filterSessionTools(flare.host, { sessionId: 's1', allow: ['scout', 'audit'], deny: ['modify'] })
    expect(result.tools).toEqual(['scout', 'audit'])
  })

  it('validates parameters and fails clearly when the service or agent is unavailable', async () => {
    const host = fakeHost()
    await expect(filterSessionTools(host.host, {})).rejects.toThrow(/non-empty sessionId/)
    await expect(filterSessionTools(host.host, { sessionId: 's1' })).rejects.toThrow(/needs allow and\/or deny/)
    await expect(filterSessionTools(host.host, { sessionId: 's1', allow: 'scout' })).rejects.toThrow(/must be an array/)
    await expect(filterSessionTools(host.host, { sessionId: 's1', allow: [''] })).rejects.toThrow(/empty tool name/)
    await expect(filterSessionTools(host.host, { sessionId: 's1', allow: [1] })).rejects.toThrow(/strings/)

    await expect(filterSessionTools({ tools: undefined, agentFor: () => ({}) }, { sessionId: 's1', allow: [] }))
      .rejects.toThrow(/needs the tools service/)

    const throwingTools: ToolFilterHost = {
      tools: { getAll: () => { throw new Error('tool root unavailable') } },
      agentFor: () => ({ ctx: { tools: { restrict() {} } } }),
    }
    await expect(filterSessionTools(throwingTools, { sessionId: 's1', allow: [] }))
      .rejects.toThrow(/could not read the session tools: tool root unavailable/)

    const noRestrict: ToolFilterHost = {
      tools: { getAll: () => [{ name: 'scout' }] },
      agentFor: () => ({}),
    }
    await expect(filterSessionTools(noRestrict, { sessionId: 's1', allow: ['scout'] }))
      .rejects.toThrow(/agent-scoped ctx\.tools\.restrict/)

    const rejectRestrict: ToolFilterHost = {
      tools: { getAll: () => [{ name: 'scout' }] },
      agentFor: () => ({ ctx: { tools: { restrict: () => { throw new Error('restriction refused') } } } }),
    }
    await expect(filterSessionTools(rejectRestrict, { sessionId: 's1', allow: ['scout'] }))
      .rejects.toThrow(/could not restrict the session tools: restriction refused/)

    const noAgent: ToolFilterHost = { tools: { getAll: () => [] }, agentFor: () => undefined }
    await expect(filterSessionTools(noAgent, { sessionId: 's1', allow: [] })).rejects.toThrow(/no live agent/)
  })
})
