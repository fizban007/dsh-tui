import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  canonicalPath,
  createSessionDetailCache,
  listSessionsFrom,
  rankSessionsByActivity,
  selectSessionPage,
  sessionActivityTime,
  summarizeSessionEvents,
  type SessionPersistenceLike,
} from '../src/bridge/sessions.js'
import {
  mergeSessionSearchRows, orderSessionsByLineage, SESSION_LINEAGE_MAX_DEPTH, sessionForkOfTag,
} from '../src/core/sessions.js'

const session = (sessionId: string, createdAt: number, updatedAt?: number) => ({
  sessionId,
  cwd: '/work',
  createdAt,
  live: false,
  ...(updatedAt === undefined ? {} : { updatedAt }),
})

describe('session listing order (audit B6)', () => {
  it('ranks by last activity, not by creation time', () => {
    // The older session was used most recently: `-c` (limit 1) and the resume
    // picker must land on it, not on the one created last.
    const older = session('older', 100, 900)
    const newer = session('newer', 500, 500)
    const { page, total } = selectSessionPage([newer, older], 1)
    expect(total).toBe(2)
    expect(page.map(entry => entry.sessionId)).toEqual(['older'])
    expect(selectSessionPage([newer, older], 5).page.map(entry => entry.sessionId)).toEqual(['older', 'newer'])
  })

  it('falls back to creation time for a session whose log never reported activity', () => {
    const created = session('created-late', 700, 700)
    const unreadable = session('unreadable', 400)
    const never = session('never', 900, 0)
    expect(selectSessionPage([created, unreadable, never], 3).page.map(entry => entry.sessionId))
      .toEqual(['never', 'created-late', 'unreadable'])
    expect(sessionActivityTime(unreadable)).toBe(400)
  })

  it('orders ties by creation time and then session id, stably', () => {
    const a = session('a', 100, 500)
    const b = session('b', 300, 500)
    const c = session('c', 300, 500)
    expect(rankSessionsByActivity([c, a, b]).map(entry => entry.sessionId)).toEqual(['b', 'c', 'a'])
    // input order never changes the outcome
    expect(rankSessionsByActivity([b, c, a]).map(entry => entry.sessionId)).toEqual(['b', 'c', 'a'])
  })

  it('never ranks a session before its own creation time', () => {
    const stale = session('stale', 800, 200)
    expect(sessionActivityTime(stale)).toBe(800)
    expect(selectSessionPage([stale, session('fresh', 100, 850)], 1).page.map(entry => entry.sessionId))
      .toEqual(['fresh'])
  })
})

describe('session detail from persisted events', () => {
  it('reports the newest event time as the session activity', () => {
    const events = [
      { type: 'turn/start', time: 120 },
      { type: 'user/message', time: 130, data: { content: [{ type: 'text', text: 'hello there' }], source: { kind: 'user' } } },
      { type: 'session/title', time: 140, data: { title: '  Parser work  ' } },
      { type: 'assistant/message', time: 260 },
    ]
    expect(summarizeSessionEvents(events, 100)).toEqual({ updatedAt: 260, title: 'Parser work', preview: 'hello there' })
  })

  it('keeps the creation time when the log has no event times, and ignores injected prompts', () => {
    const events = [
      { type: 'user/message', time: 50, data: { content: [{ type: 'text', text: 'injected reminder' }], source: { kind: 'system' } } },
      { type: 'user/message', data: { content: [{ type: 'text', text: 'real question' }], source: { kind: 'user' } } },
    ]
    expect(summarizeSessionEvents(events, 400)).toEqual({ updatedAt: 400, preview: 'real question' })
    expect(summarizeSessionEvents([], 400)).toEqual({ updatedAt: 400 })
  })
})

describe('session/list (audit B6)', () => {
  const header = (id: string, createdAt: number, cwd = '/work') => ({ header: { id, cwd, createdAt } })
  const logs: Record<string, unknown[]> = {
    // created first, used last
    old: [
      { type: 'session/title', time: 900, data: { title: 'Picked up again' } },
      { type: 'user/message', time: 905, data: { content: [{ type: 'text', text: 'continue this' }], source: { kind: 'user' } } },
    ],
    // created second, never touched after creation
    new: [{ type: 'user/message', time: 500, data: { content: [{ type: 'text', text: 'fresh one' }], source: { kind: 'user' } } }],
    // a session whose log cannot be read
    broken: [],
  }
  const persistence: SessionPersistenceLike = {
    list: async () => [header('new', 500), header('old', 100), header('broken', 300), header('other-cwd', 700, '/elsewhere')],
    open: async (id) => {
      if (id === 'broken') throw new Error('unreadable')
      return { read: async () => ({ events: logs[id] ?? [] }), close: async () => {} }
    },
  }
  const live = { has: (id: string) => id === 'old' }

  it('`-c` (limit 1) continues the session used last, not the one created last', async () => {
    const result = await listSessionsFrom(persistence, live, { cwd: '/work', limit: 1 })
    expect(result.total).toBe(3)
    expect(result.sessions.map(entry => entry.sessionId)).toEqual(['old'])
    expect(result.sessions[0]).toMatchObject({ title: 'Picked up again', preview: 'continue this', live: true, cwd: '/work' })
  })

  it('ranks the whole filtered set by activity and keeps the newest page', async () => {
    const result = await listSessionsFrom(persistence, live, { cwd: '/work', limit: 5 })
    // old (905) → new (500) → broken (createdAt 300, unreadable log, ranks by creation)
    expect(result.sessions.map(entry => entry.sessionId)).toEqual(['old', 'new', 'broken'])
    // an unreadable log has no activity time, so the session ranks by its creation
    expect(result.sessions[2]).toEqual({ sessionId: 'broken', cwd: '/work', createdAt: 300, live: false })
    expect(result.sessions.some(entry => entry.sessionId === 'other-cwd')).toBe(false)
  })

  it('keeps the activity ranking when the caller does not want titles', async () => {
    const result = await listSessionsFrom(persistence, live, { cwd: '/work', limit: 1, titles: false })
    expect(result.sessions).toEqual([{ sessionId: 'old', cwd: '/work', createdAt: 100, live: true }])
  })
})

describe('session detail cache (audit B6 performance note)', () => {
  /** A persistence whose snapshots carry the revision/sizeBytes the jsonl store reports. */
  const stamped = () => {
    const logs: Record<string, { events: any[]; revision: string; sizeBytes: number }> = {
      old: {
        events: [
          { type: 'session/title', time: 900, data: { title: 'Picked up again' } },
          { type: 'user/message', time: 905, data: { content: [{ type: 'text', text: 'continue this' }], source: { kind: 'user' } } },
        ],
        revision: 'dev:1:ino:1:size:300:mtime:900',
        sizeBytes: 300,
      },
      new: {
        events: [{ type: 'user/message', time: 500, data: { content: [{ type: 'text', text: 'fresh one' }], source: { kind: 'user' } } }],
        revision: 'dev:1:ino:2:size:200:mtime:500',
        sizeBytes: 200,
      },
    }
    const opened: string[] = []
    const persistence: SessionPersistenceLike = {
      list: async () => [
        { header: { id: 'new', cwd: '/work', createdAt: 500 }, revision: logs.new.revision, sizeBytes: logs.new.sizeBytes },
        { header: { id: 'old', cwd: '/work', createdAt: 100 }, revision: logs.old.revision, sizeBytes: logs.old.sizeBytes },
      ],
      open: async (id) => {
        opened.push(id)
        const log = logs[id]
        if (log === undefined) throw new Error('unreadable')
        return { read: async () => ({ events: log.events }), close: async () => {} }
      },
    }
    return { persistence, opened, logs }
  }

  it('reuses a cached detail when the snapshot stamp is unchanged', async () => {
    const { persistence, opened } = stamped()
    const cache = createSessionDetailCache()
    const noLive = { has: () => false }

    const first = await listSessionsFrom(persistence, noLive, { cwd: '/work', limit: 5 }, value => value, cache)
    expect(opened).toEqual(['new', 'old'])
    expect(first.sessions.map(entry => entry.sessionId)).toEqual(['old', 'new'])
    expect(first.sessions[0]).toMatchObject({ title: 'Picked up again', preview: 'continue this', updatedAt: 905, live: false })
    expect(cache.size).toBe(2)

    // Nothing about the logs changed (same revision, same size): no log is opened again,
    // and the listing is identical — ranking, title, preview and activity included.
    opened.length = 0
    const second = await listSessionsFrom(persistence, noLive, { cwd: '/work', limit: 5 }, value => value, cache)
    expect(opened).toEqual([])
    expect(second).toEqual(first)
  })

  it('reads a log again when it grew, and only that one', async () => {
    const { persistence, opened, logs } = stamped()
    const cache = createSessionDetailCache()
    const noLive = { has: () => false }
    await listSessionsFrom(persistence, noLive, { cwd: '/work', limit: 5 }, value => value, cache)
    opened.length = 0

    // `new` gets used: a newer event, a bigger file, a new revision.
    logs.new.events.push(
      { type: 'session/title', time: 1500, data: { title: 'Second wind' } },
      { type: 'user/message', time: 1600, data: { content: [{ type: 'text', text: 'keep going' }], source: { kind: 'user' } } },
    )
    logs.new.revision = 'dev:1:ino:2:size:420:mtime:1600'
    logs.new.sizeBytes = 420

    const after = await listSessionsFrom(persistence, noLive, { cwd: '/work', limit: 5 }, value => value, cache)
    expect(opened).toEqual(['new'])
    // The grown session now leads the ranking with its new title and activity (the
    // preview is still the session's first user message).
    expect(after.sessions.map(entry => entry.sessionId)).toEqual(['new', 'old'])
    expect(after.sessions[0]).toMatchObject({ title: 'Second wind', preview: 'fresh one', updatedAt: 1600 })
    expect(after.sessions[1]).toMatchObject({ title: 'Picked up again', updatedAt: 905 })
  })

  it('reads every listing when the backend reports no revision or size', async () => {
    // A backend with no stamp cannot tell us a log stayed the same, so nothing is
    // cached for it — a stale activity time would rank the wrong session.
    const opened: string[] = []
    const stampFree: SessionPersistenceLike = {
      list: async () => [{ header: { id: 'old', cwd: '/work', createdAt: 100 } }],
      open: async (id) => {
        opened.push(id)
        return { read: async () => ({ events: [{ type: 'turn/start', time: 700 }] }), close: async () => {} }
      },
    }
    const cache = createSessionDetailCache()
    const noLive = { has: () => false }
    await listSessionsFrom(stampFree, noLive, { cwd: '/work', limit: 5 }, value => value, cache)
    await listSessionsFrom(stampFree, noLive, { cwd: '/work', limit: 5 }, value => value, cache)
    expect(opened).toEqual(['old', 'old'])
    expect(cache.size).toBe(0)
  })

  it('does not cache a log it could not read', async () => {
    const attempts: string[] = []
    let readable = false
    const flaky: SessionPersistenceLike = {
      list: async () => [{ header: { id: 's', cwd: '/work', createdAt: 100 }, revision: 'r1', sizeBytes: 10 }],
      open: async (id) => {
        attempts.push(id)
        if (!readable) throw new Error('unreadable')
        return { read: async () => ({ events: [{ type: 'turn/start', time: 800 }] }), close: async () => {} }
      },
    }
    const cache = createSessionDetailCache()
    const noLive = { has: () => false }
    const broken = await listSessionsFrom(flaky, noLive, { cwd: '/work', limit: 5 }, value => value, cache)
    expect(broken.sessions[0]?.updatedAt).toBeUndefined()
    expect(cache.size).toBe(0)

    readable = true
    const fixed = await listSessionsFrom(flaky, noLive, { cwd: '/work', limit: 5 }, value => value, cache)
    expect(attempts).toEqual(['s', 's'])
    expect(fixed.sessions[0]?.updatedAt).toBe(800)
    expect(cache.size).toBe(1)

    // Now cached: a third listing reads nothing.
    attempts.length = 0
    await listSessionsFrom(flaky, noLive, { cwd: '/work', limit: 5 }, value => value, cache)
    expect(attempts).toEqual([])
  })

  it('keeps hitting with more candidates than any fixed bound, and forgets deleted sessions', async () => {
    // 200 sessions in one directory: a count-bounded LRU below that would evict each
    // entry just before the next listing needed it.
    const ids = Array.from({ length: 200 }, (_, index) => `s${index}`)
    const present = new Set(ids)
    const opened: string[] = []
    const persistence: SessionPersistenceLike = {
      list: async () => [...present].map((id, index) => ({
        header: { id, cwd: '/work', createdAt: index },
        revision: `rev-${id}`,
        sizeBytes: 100,
      })),
      open: async (id) => {
        opened.push(id)
        return { read: async () => ({ events: [] }), close: async () => {} }
      },
    }
    const cache = createSessionDetailCache()
    const noLive = { has: () => false }
    await listSessionsFrom(persistence, noLive, { cwd: '/work', limit: 1 }, value => value, cache)
    expect(opened).toHaveLength(200)
    opened.length = 0
    await listSessionsFrom(persistence, noLive, { cwd: '/work', limit: 1 }, value => value, cache)
    expect(opened).toEqual([])

    // A listing for another directory keeps /work's entries…
    await listSessionsFrom(persistence, noLive, { cwd: '/elsewhere', limit: 1 }, value => value, cache)
    expect(cache.size).toBe(200)
    // …and a session deleted from the store is dropped.
    present.delete('s7')
    await listSessionsFrom(persistence, noLive, { cwd: '/work', limit: 1 }, value => value, cache)
    expect(cache.size).toBe(199)
    expect(cache.get('s7')).toBeUndefined()
  })
})

describe('latest session title and canonical cwd matching (Wave C1)', () => {
  it('keeps the latest non-empty session/title, not the first', () => {
    const events = [
      { type: 'session/title', time: 110, data: { title: 'First name' } },
      { type: 'user/message', time: 120, data: { content: [{ type: 'text', text: 'hi' }], source: { kind: 'user' } } },
      { type: 'session/title', time: 130, data: { title: 'Renamed' } },
      // A blank title never erases the name the session already has.
      { type: 'session/title', time: 140, data: { title: '   ' } },
      // `/fork [name]` appends its own title to the forked log: the newest name wins.
      { type: 'session/title', time: 150, data: { title: 'Fork branch' } },
    ]
    expect(summarizeSessionEvents(events, 100)).toEqual({ updatedAt: 150, title: 'Fork branch', preview: 'hi' })
  })

  it('compares working directories canonically across a symlinked checkout', async () => {
    const root = mkdtempSync(join(tmpdir(), 'dsh-tui-sessions-cwd-'))
    try {
      const real = join(root, 'real')
      mkdirSync(real)
      const link = join(root, 'link')
      symlinkSync(real, link)
      // dsh stores the real path in a session header; the TUI may have been started through
      // the symlink (or the other way round), so both sides resolve to the same directory.
      expect(canonicalPath(link)).toBe(realpathSync(real))
      expect(canonicalPath(real)).toBe(realpathSync(real))

      const persistence: SessionPersistenceLike = {
        list: async () => [{ header: { id: 'stored-under-real', cwd: real, createdAt: 100 } }],
        open: async () => ({ read: async () => ({ events: [] }), close: async () => {} }),
      }
      const noLive = { has: () => false }
      const fromLink = await listSessionsFrom(persistence, noLive, { cwd: link, limit: 5 }, canonicalPath)
      expect(fromLink.sessions.map(entry => entry.sessionId)).toEqual(['stored-under-real'])

      // A header recorded under the symlink still matches a query for the real path.
      const viaReal: SessionPersistenceLike = {
        list: async () => [{ header: { id: 'stored-under-link', cwd: link, createdAt: 100 } }],
        open: async () => ({ read: async () => ({ events: [] }), close: async () => {} }),
      }
      const fromReal = await listSessionsFrom(viaReal, noLive, { cwd: real, limit: 5 }, canonicalPath)
      expect(fromReal.sessions.map(entry => entry.sessionId)).toEqual(['stored-under-link'])
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('falls back to the resolved path when the directory does not exist', () => {
    expect(canonicalPath('/definitely/not/here/dsh-tui-c1')).toBe('/definitely/not/here/dsh-tui-c1')
    // A relative path is resolved against the process cwd before it is canonicalized.
    expect(canonicalPath('./missing-dir/../dsh-tui-c1-missing')).toBe(join(process.cwd(), 'dsh-tui-c1-missing'))
  })
})

describe('fork lineage in session/list and picker ordering (Piece 2)', () => {
  it('extracts parentSession from stored headers and skips subagent children', async () => {
    const persistence: SessionPersistenceLike = {
      list: async () => [
        { header: { id: 'root', cwd: '/work', createdAt: 400 } },
        { header: { id: 'forked', cwd: '/work', createdAt: 200, parentSession: 'root' } },
        { header: { id: 'orphan', cwd: '/work', createdAt: 100, parentSession: 'off-page-parent' } },
        { header: { id: 'sub', cwd: '/work', createdAt: 500, parentSession: 'root', origin: 'subagent' } },
      ],
      open: async () => ({ read: async () => ({ events: [] }), close: async () => {} }),
    }
    const result = await listSessionsFrom(persistence, { has: () => false }, { cwd: '/work', limit: 10 })
    const byId = new Map(result.sessions.map(entry => [entry.sessionId, entry]))
    expect(byId.has('sub')).toBe(false)
    expect(byId.get('root')?.parentSession).toBeUndefined()
    expect(byId.get('forked')?.parentSession).toBe('root')
    expect(byId.get('orphan')?.parentSession).toBe('off-page-parent')
  })

  it('orders roots newest-first and indents forked descendants under their on-page parent', () => {
    const sessions = [
      { sessionId: 'r1', updatedAt: 400 },
      { sessionId: 'r2', updatedAt: 300 },
      { sessionId: 'c1', parentSession: 'r1', updatedAt: 350 },
      { sessionId: 'c2', parentSession: 'r1', updatedAt: 340 },
      { sessionId: 'g1', parentSession: 'c1', updatedAt: 330 },
      { sessionId: 'r2-child', parentSession: 'r2', updatedAt: 320 },
      { sessionId: 'orphan', parentSession: 'aaaa1111-bbbb-2222-cccc-333344445555', updatedAt: 310 },
    ]
    const ordered = orderSessionsByLineage(sessions)
    expect(ordered.map(entry => entry.session.sessionId)).toEqual([
      'r1', 'c1', 'g1', 'c2', 'orphan', 'r2', 'r2-child',
    ])
    const row = (id: string) => ordered.find(entry => entry.session.sessionId === id)!
    expect(row('r1')).toMatchObject({ depth: 0, prefix: '', parentOnPage: false })
    expect(row('c1')).toMatchObject({ depth: 1, prefix: '├─ ', parentOnPage: true })
    expect(row('g1')).toMatchObject({ depth: 2, prefix: '│  └─ ', parentOnPage: true })
    expect(row('c2')).toMatchObject({ depth: 1, prefix: '└─ ', parentOnPage: true })
    expect(row('r2-child')).toMatchObject({ depth: 1, prefix: '└─ ', parentOnPage: true })
    expect(row('orphan')).toMatchObject({ depth: 0, prefix: '', parentOnPage: false, offPageParent: 'aaaa1111-bbbb-2222-cccc-333344445555' })
    expect(sessionForkOfTag(row('orphan').offPageParent!)).toBe('fork of aaaa1111')
    expect(sessionForkOfTag('short')).toBe('fork of short')
    // Root order is newest-first even when the input arrives unsorted.
    const resorted = orderSessionsByLineage([
      { sessionId: 'old-root', updatedAt: 100 },
      { sessionId: 'new-root', updatedAt: 300 },
    ])
    expect(resorted.map(entry => entry.session.sessionId)).toEqual(['new-root', 'old-root'])
  })

  it('survives lineage cycles, self-parents and chains deeper than the indent cap', () => {
    const cyclic = [
      { sessionId: 'a', parentSession: 'b' },
      { sessionId: 'b', parentSession: 'a' },
      { sessionId: 'self', parentSession: 'self' },
      { sessionId: 'plain' },
    ]
    const orderedCycle = orderSessionsByLineage(cyclic)
    expect(orderedCycle).toHaveLength(4)
    expect(new Set(orderedCycle.map(entry => entry.session.sessionId))).toEqual(new Set(['a', 'b', 'self', 'plain']))
    expect(orderedCycle.find(entry => entry.session.sessionId === 'self')).toMatchObject({ depth: 0 })
    expect(orderedCycle.find(entry => entry.session.sessionId === 'plain')).toMatchObject({ depth: 0 })

    const chain = Array.from({ length: SESSION_LINEAGE_MAX_DEPTH + 3 }, (_, index) => ({
      sessionId: `n${index}`,
      ...(index === 0 ? {} : { parentSession: `n${index - 1}` }),
    }))
    const orderedChain = orderSessionsByLineage(chain)
    expect(orderedChain).toHaveLength(chain.length)
    expect(orderedChain.every(entry => entry.depth <= SESSION_LINEAGE_MAX_DEPTH)).toBe(true)
    // The child at the cap boundary is promoted to root level with an off-page parent tag
    // instead of being dropped; the remaining chain stays bounded and present.
    const promoted = orderedChain.filter(entry => entry.depth === 0 && entry.offPageParent !== undefined)
    expect(promoted.length).toBeGreaterThan(0)
    expect(promoted[0]).toMatchObject({ session: { sessionId: `n${SESSION_LINEAGE_MAX_DEPTH + 1}` }, offPageParent: `n${SESSION_LINEAGE_MAX_DEPTH}` })
  })

  it('keeps mergeSessionSearchRows working on lineage-ordered rows', () => {
    const sessions = [
      { sessionId: 'parent-id-0001', updatedAt: 300 },
      { sessionId: 'child-id-0002', parentSession: 'parent-id-0001', updatedAt: 200 },
      { sessionId: 'orphan-id-0003', parentSession: 'missing-parent-9999', updatedAt: 100 },
    ]
    const ordered = orderSessionsByLineage(sessions)
    const baseRows = ordered.map(({ session, prefix, offPageParent }) => ({
      label: `${prefix}${session.sessionId}`,
      detail: offPageParent === undefined ? session.sessionId : `${session.sessionId} · ${sessionForkOfTag(offPageParent)}`,
      value: session.sessionId,
      keywords: session.sessionId,
    }))
    const merged = mergeSessionSearchRows(baseRows, [
      { sessionId: 'body-hit', title: 'Body hit', field: 'response', snippet: 'matched body' },
      { sessionId: 'child-id-0002', title: 'Child', field: 'prompt', snippet: 'child matched' },
    ], { query: 'match', limit: 10 })
    expect(merged.map(row => row.value)).toEqual(['body-hit', 'child-id-0002', 'parent-id-0001', 'orphan-id-0003'])
    expect(merged[1]).toMatchObject({ label: '└─ child-id-0002', detail: '[prompt] child matched', searchMatch: 'match' })
    // Tree-ordered metadata rows and their off-page `fork of <id8>` detail survive unchanged.
    expect(merged[2]).toMatchObject({ label: 'parent-id-0001' })
    expect(merged[3]?.detail).toContain('fork of missing-')
    // Delete-mode picker exclusions drop both metadata rows and body hits for the active id.
    const excluded = mergeSessionSearchRows(baseRows, [
      { sessionId: 'active-id', title: 'Active', field: 'title', snippet: 'active match' },
    ], { query: 'match', excludeSessionIds: ['active-id', 'orphan-id-0003'] })
    expect(excluded.map(row => row.value)).toEqual(['parent-id-0001', 'child-id-0002'])
  })
})
