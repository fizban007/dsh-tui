import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  canonicalPath, MAX_SESSION_SEARCH_QUERY_CHARS, MAX_SESSION_SEARCH_SNIPPET_CHARS,
  normalizeSessionSearchRequestQuery, sanitizeSessionSearchText, searchSessions,
} from '../src/bridge/sessions.js'
import { SessionController } from '../src/ui/controller.js'
import { makeFakeConnection } from './support/fixtures.js'

interface SearchFrame {
  type: 'matches' | 'done'
  items?: unknown[]
  hasMore?: boolean
  complete?: boolean
  progress?: { state: 'indexing' | 'settled' | 'failed' }
}

function fakeSearchProvider(options: {
  frames?: SearchFrame[]
  searchResult?: unknown
  capabilities?: unknown
  useSearchOnly?: boolean
  throwOnStream?: boolean
  throwOnSearch?: boolean
  throwOnCapabilities?: boolean
} = {}) {
  const calls: Array<{ mode: 'stream' | 'search'; query: any; options: any }> = []
  const provider: Record<string, any> = {
    capabilities: () => {
      if (options.throwOnCapabilities === true) throw new Error('capabilities unavailable')
      return options.capabilities ?? {
        enabled: true,
        indexedFields: ['title', 'prompt', 'response', 'thinking', 'tool-call'],
        maxLimit: 100,
      }
    },
  }
  if (options.useSearchOnly === true) {
    provider.search = async (query: any, callOptions: any) => {
      calls.push({ mode: 'search', query, options: callOptions })
      if (options.throwOnSearch === true) throw new Error('search failed')
      return options.searchResult ?? { items: [], hasMore: false, complete: true }
    }
    return { provider, calls }
  }
  provider.stream = async function* (query: any, callOptions: any) {
    calls.push({ mode: 'stream', query, options: callOptions })
    if (options.throwOnStream === true) throw new Error('stream failed')
    for (const frame of options.frames ?? [{ type: 'done', hasMore: false, complete: true }]) yield frame
  }
  provider.search = async (query: any, callOptions: any) => {
    calls.push({ mode: 'search', query, options: callOptions })
    if (options.throwOnSearch === true) throw new Error('search failed')
    return options.searchResult ?? { items: [], hasMore: false, complete: true }
  }
  return { provider, calls }
}

describe('bridge session/search: input bounds and workspace scope', () => {
  it('validates and bounds the query, limit, and missing service', async () => {
    await expect(searchSessions(undefined, { query: 'needle' })).rejects.toThrow(/needs the sessionSearch service/)
    await expect(searchSessions({}, { query: 'needle' })).rejects.toThrow(/needs the sessionSearch service/)
    const { provider, calls } = fakeSearchProvider()
    await expect(searchSessions(provider, { query: '   ' })).rejects.toThrow(/must not be empty/)
    await expect(searchSessions(provider, { query: 42 })).rejects.toThrow(/must be a string/)
    await expect(searchSessions(provider, { query: 'need\u0000le' })).rejects.toThrow(/NUL/)

    // Trimmed, capped at 200 UTF-16 code units.
    const longQuery = `  ${'a'.repeat(250)}  `
    await searchSessions(provider, { query: longQuery, cwd: '/work' })
    expect(calls[0]!.query.query).toBe('a'.repeat(MAX_SESSION_SEARCH_QUERY_CHARS))
    expect(calls[0]!.query.query).toHaveLength(200)

    // Limit defaults to 25, caps at 50, and respects the provider's maxLimit.
    await searchSessions(provider, { query: 'needle', cwd: '/work' })
    expect(calls[1]!.query.limit).toBe(25)
    await searchSessions(provider, { query: 'needle', cwd: '/work', limit: 999 })
    expect(calls[2]!.query.limit).toBe(50)
    await searchSessions(provider, { query: 'needle', cwd: '/work', limit: 0 })
    expect(calls[3]!.query.limit).toBe(25)
    await searchSessions(provider, { query: 'needle', cwd: '/work', limit: 50 }, {})
    expect(calls[4]!.query.limit).toBe(50)
    const narrow = fakeSearchProvider({ capabilities: { enabled: true, maxLimit: 10 } })
    await searchSessions(narrow.provider, { query: 'needle', cwd: '/work', limit: 50 })
    expect(narrow.calls[0]!.query.limit).toBe(10)
    expect(normalizeSessionSearchRequestQuery(`  ${'b'.repeat(201)}  `)).toBe('b'.repeat(200))
  })

  it('canonicalizes the workspace cwd and defaults to the session/launch directory', async () => {
    const root = mkdtempSync(join(tmpdir(), 'dsh-tui-search-cwd-'))
    try {
      const real = join(root, 'real')
      mkdirSync(real)
      const link = join(root, 'link')
      symlinkSync(real, link)
      const { provider, calls } = fakeSearchProvider()
      const result = await searchSessions(provider, { query: 'needle', cwd: link })
      expect(result).toEqual({ hits: [], indexing: false })
      expect(calls[0]!.mode).toBe('stream')
      expect(calls[0]!.query).toEqual({
        query: 'needle',
        scope: { kind: 'workspace', paths: [realpathSync(real)] },
        limit: 25,
      })
      expect(calls[0]!.options).toEqual({ preferContentExcerpt: true })

      // No request cwd: the supplied default cwd (current session/launch directory).
      await searchSessions(provider, { query: 'needle' }, { defaultCwd: link })
      expect(calls[1]!.query.scope).toEqual({ kind: 'workspace', paths: [realpathSync(real)] })
      // Explicit request cwd outranks the default.
      await searchSessions(provider, { query: 'needle', cwd: '/work/explicit' }, { defaultCwd: '/work/default' })
      expect(calls[2]!.query.scope).toEqual({ kind: 'workspace', paths: ['/work/explicit'] })
      // Neither: process launch directory.
      await searchSessions(provider, { query: 'needle' })
      expect(calls[3]!.query.scope).toEqual({ kind: 'workspace', paths: [canonicalPath(process.cwd())] })
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})

describe('bridge session/search: sanitized bounded rows', () => {
  it('returns only sanitized bounded hit fields, redacting escapes/controls/secrets and raw text', async () => {
    const longSnippet = `start ${'x'.repeat(300)}`
    const { provider } = fakeSearchProvider({
      frames: [
        {
          type: 'matches',
          items: [
            {
              sessionId: 's1\u0007',
              title: '\u001b[31mFix\u001b[0m bug\u202e',
              match: {
                field: 'response',
                seq: 3,
                time: 1234567890,
                snippet: '\u001b[32mneedle\u001b[0m\u0000 sk-abcdefghijklmnop Bearer https://user:pass@host/x?access_token=tok123',
                highlights: [],
              },
              text: 'FULL TRANSCRIPT SHOULD NEVER LEAK',
            },
            {
              sessionId: 's2',
              title: 'Second',
              updatedAt: 999,
              score: 4.5,
              match: { field: 'tool-result', time: 555, snippet: longSnippet, highlights: [] },
            },
            {
              sessionId: 's3',
              title: 'Snippets shape',
              snippets: [{ field: 'tool-call', snippet: 'ran the needle tool', time: 444 }],
            },
            { sessionId: 's4', field: 'bogus', match: { field: 'bogus', snippet: 'no field' }, snippet: 'no field' },
            { sessionId: '', match: { field: 'title', snippet: 'empty id' } },
            null,
            { sessionId: 's1', match: { field: 'title', snippet: 'duplicate' } },
          ],
        },
        { type: 'done', hasMore: false, complete: true },
      ],
    })
    const result = await searchSessions(provider, { query: 'needle', cwd: '/work' })
    expect(result.indexing).toBe(false)
    expect(result.hits.map(hit => hit.sessionId)).toEqual(['s1', 's2', 's3', 's4'])
    const first = result.hits[0]!
    expect(first.field).toBe('response')
    expect(first.title).toBe('Fix bug')
    expect(first.snippet).toContain('needle')
    expect(first.snippet).toContain('[redacted]')
    expect(first.snippet).not.toContain('sk-abcdefghijklmnop')
    expect(first.snippet).not.toContain('user:pass')
    expect(first.snippet).not.toContain('tok123')
    expect(first.snippet).not.toMatch(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e]/)
    expect(first.updatedAt).toBe(1234567890)
    expect(first.score).toBeUndefined()
    const second = result.hits[1]!
    expect(second.field).toBe('tool-result')
    expect(second.snippet).toHaveLength(MAX_SESSION_SEARCH_SNIPPET_CHARS)
    expect(second.snippet?.endsWith('…')).toBe(true)
    expect(second.updatedAt).toBe(999)
    expect(second.score).toBe(4.5)
    expect(result.hits[2]).toMatchObject({ sessionId: 's3', field: 'tool-call', snippet: 'ran the needle tool', updatedAt: 444 })
    expect(result.hits[3]).toMatchObject({ sessionId: 's4', snippet: 'no field' })
    expect(result.hits[3]!.field).toBeUndefined()
    for (const hit of result.hits) {
      expect(Object.keys(hit).every(key => ['sessionId', 'title', 'field', 'snippet', 'updatedAt', 'score'].includes(key))).toBe(true)
    }
    expect(JSON.stringify(result)).not.toContain('FULL TRANSCRIPT')
    expect(JSON.stringify(result)).not.toContain('\\u001b')
  })

  it('sanitizes control/bidi bytes directly, including unterminated OSC tails', () => {
    const clean = sanitizeSessionSearchText('hello \u001b]0;evil title\u0007\u202e\u200b world\u0007', 160)
    expect(clean).toBe('hello world')
    expect(sanitizeSessionSearchText('\u001b[31m\u001b]0;unterminated', 160)).toBe('')
    expect(sanitizeSessionSearchText(undefined, 160)).toBe('')
  })
})

describe('bridge session/search: cold index and error resilience', () => {
  it('reports indexing for active builds and preserves partial hits', async () => {
    const partial = { sessionId: 'partial', match: { field: 'prompt', snippet: 'partial hit' } }
    const indexing = fakeSearchProvider({
      frames: [
        { type: 'matches', items: [partial] },
        { type: 'done', hasMore: false, complete: false, progress: { state: 'indexing' } },
      ],
    })
    await expect(searchSessions(indexing.provider, { query: 'needle', cwd: '/work' }))
      .resolves.toEqual({ hits: [{ sessionId: 'partial', field: 'prompt', snippet: 'partial hit' }], indexing: true })

    const emptyCold = fakeSearchProvider({
      frames: [{ type: 'done', hasMore: false, complete: false, progress: { state: 'indexing' } }],
    })
    await expect(searchSessions(emptyCold.provider, { query: 'needle', cwd: '/work' }))
      .resolves.toEqual({ hits: [], indexing: true })

    // A missing progress state with incomplete coverage is treated as indexing; settled/failed
    // gaps are not (retrying immediately would not help).
    const bareIncomplete = fakeSearchProvider({
      frames: [{ type: 'done', hasMore: false, complete: false }],
    })
    await expect(searchSessions(bareIncomplete.provider, { query: 'needle', cwd: '/work' }))
      .resolves.toMatchObject({ indexing: true })
    for (const state of ['settled', 'failed'] as const) {
      const gap = fakeSearchProvider({
        frames: [{ type: 'done', hasMore: false, complete: false, progress: { state } }],
      })
      await expect(searchSessions(gap.provider, { query: 'needle', cwd: '/work' }))
        .resolves.toEqual({ hits: [], indexing: false })
    }
    const complete = fakeSearchProvider({
      frames: [{ type: 'done', hasMore: true, complete: true, progress: { state: 'indexing' } }],
    })
    await expect(searchSessions(complete.provider, { query: 'needle', cwd: '/work' }))
      .resolves.toEqual({ hits: [], indexing: false })

    // Unary-only provider: complete:false is the only coverage signal.
    const unary = fakeSearchProvider({
      useSearchOnly: true,
      searchResult: { items: [partial], hasMore: false, complete: false },
    })
    await expect(searchSessions(unary.provider, { query: 'needle', cwd: '/work' }))
      .resolves.toEqual({ hits: [{ sessionId: 'partial', field: 'prompt', snippet: 'partial hit' }], indexing: true })
  })

  it('degrades to an empty result for disabled/capabilities-failing/throwing/malformed providers', async () => {
    const disabled = fakeSearchProvider({ capabilities: { enabled: false, maxLimit: 100 } })
    await expect(searchSessions(disabled.provider, { query: 'needle', cwd: '/work' }))
      .resolves.toEqual({ hits: [], indexing: false })
    expect(disabled.calls).toEqual([])

    const capsThrow = fakeSearchProvider({ throwOnCapabilities: true })
    await expect(searchSessions(capsThrow.provider, { query: 'needle', cwd: '/work' }))
      .resolves.toEqual({ hits: [], indexing: false })
    expect(capsThrow.calls).toEqual([])

    const streamThrow = fakeSearchProvider({ throwOnStream: true })
    await expect(searchSessions(streamThrow.provider, { query: 'needle', cwd: '/work' }))
      .resolves.toEqual({ hits: [], indexing: false })

    const searchThrow = fakeSearchProvider({ useSearchOnly: true, throwOnSearch: true })
    await expect(searchSessions(searchThrow.provider, { query: 'needle', cwd: '/work' }))
      .resolves.toEqual({ hits: [], indexing: false })

    // A stream that ends without its terminal done frame is a failure, not an empty success.
    const noDone = fakeSearchProvider({ frames: [{ type: 'matches', items: [{ sessionId: 'x' }] }] })
    await expect(searchSessions(noDone.provider, { query: 'needle', cwd: '/work' }))
      .resolves.toEqual({ hits: [], indexing: false })

    // Infinite/oversized provider rows are bounded to the resolved limit.
    const many = fakeSearchProvider({
      frames: [
        {
          type: 'matches',
          items: Array.from({ length: 100 }, (_, index) => ({
            sessionId: `s${index}`,
            match: { field: 'prompt', snippet: `hit ${index}` },
          })),
        },
        { type: 'done', hasMore: true, complete: true },
      ],
    })
    const bounded = await searchSessions(many.provider, { query: 'needle', cwd: '/work', limit: 5 })
    expect(bounded.hits).toHaveLength(5)
    expect(bounded.hits.map(hit => hit.sessionId)).toEqual(['s0', 's1', 's2', 's3', 's4'])
  })
})

describe('controller searchSessions capability gate and bounded bridge call', () => {
  it('sends no RPC at all when session/search is unadvertised', async () => {
    const { connection, calls } = makeFakeConnection()
    const controller = new SessionController(connection)
    expect(controller.getSnapshot().bridgeMethods).not.toContain('session/search')
    await expect(controller.searchSessions('needle', { cwd: '/work', limit: 999 }))
      .resolves.toEqual({ hits: [], indexing: false })
    expect(calls.some(call => call[0] === 'session/search')).toBe(false)
  })

  it('passes the active cwd and bounded limit, and normalizes the reply', async () => {
    const calls: Array<{ method: string; params: unknown }> = []
    const { connection } = makeFakeConnection({
      'session/search': (params: any) => {
        calls.push({ method: 'session/search', params })
        return {
          hits: [
            { sessionId: 'hit-1', title: 'Hit one', field: 'response', snippet: '[response] needle', updatedAt: 12, score: 3, extra: 'dropped' },
            { sessionId: 'hit-1', field: 'title', snippet: 'duplicate' },
            { sessionId: '', snippet: 'empty' },
            { sessionId: 'hit-2', field: 'not-a-field', snippet: 'second' },
            null,
          ],
          indexing: true,
          extra: 'ignored',
        }
      },
    }, { methods: ['session/search'], profile: { cwd: '/work' } })
    const controller = new SessionController(connection)
    const result = await controller.searchSessions('  needle  ', { cwd: '/work', limit: 999 })
    expect(calls).toEqual([{ method: 'session/search', params: { query: 'needle', cwd: '/work', limit: 50 } }])
    expect(result).toEqual({
      hits: [
        { sessionId: 'hit-1', title: 'Hit one', field: 'response', snippet: '[response] needle', updatedAt: 12, score: 3 },
        { sessionId: 'hit-2', snippet: 'second' },
      ],
      indexing: true,
    })

    // Omitting cwd uses the controller's active workspace cwd; empty query sends nothing.
    calls.length = 0
    await controller.searchSessions('needle', {})
    expect(calls[0]!.params).toEqual({ query: 'needle', cwd: '/work', limit: 25 })
    calls.length = 0
    await expect(controller.searchSessions('   ', { cwd: '/work' })).resolves.toEqual({ hits: [], indexing: false })
    expect(calls).toEqual([])
  })

  it('degrades silently when the advertised verb fails', async () => {
    const { connection, calls } = makeFakeConnection({
      'session/search': () => { throw new Error('bridge search failed') },
    }, { methods: ['session/search'] })
    const controller = new SessionController(connection)
    await expect(controller.searchSessions('needle', { cwd: '/work' }))
      .resolves.toEqual({ hits: [], indexing: false })
    expect(calls.some(call => call[0] === 'session/search')).toBe(true)
  })
})
