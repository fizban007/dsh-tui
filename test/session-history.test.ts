import { describe, expect, it } from 'vitest'
import { createHistoryLogCache, readSessionHistory } from '../src/bridge/history.js'

interface FakeOptions {
  /**
   * How the backend reports the log length from `stat`: `'live'` (the default — the
   * current log length, like a metadata-capable backend), a fixed number (stale
   * metadata), `'missing'` (no `stat` at all) or `'throw'` (stat fails).
   */
  eventCount?: number | 'live' | 'throw' | 'missing'
  header?: unknown
}

function fakePersistence(events: unknown[], options: FakeOptions = {}) {
  const log = [...events]
  const state = {
    closed: 0,
    opened: 0,
    reads: [] as Array<[number | undefined, number | undefined]>,
  }
  const handle = {
    header: options.header ?? { id: 'sess', cwd: '/work' },
    async read(offset?: number, length?: number) {
      state.reads.push([offset, length])
      if (offset === undefined && length === undefined) return { events: [...log] }
      const start = offset ?? 0
      const len = length ?? log.length
      return { events: log.slice(start, start + len) }
    },
    async close() {
      state.closed += 1
    },
  }
  const persistence: {
    open(id: string, access: 'read'): Promise<typeof handle>
    stat?(id: string): Promise<{ eventCount?: number } | undefined>
  } = {
    async open(_id: string, access: 'read') {
      expect(access).toBe('read')
      state.opened += 1
      return handle
    },
  }
  const mode = options.eventCount ?? 'live'
  if (mode !== 'missing') {
    persistence.stat = async () => {
      if (mode === 'throw') throw new Error('stat unavailable')
      return { eventCount: typeof mode === 'number' ? mode : log.length }
    }
  }
  return { persistence, state, log }
}

const numbered = (count: number): unknown[] => Array.from({ length: count }, (_, index) => ({ seq: index, type: 'turn/start' }))

const seqs = (events: readonly unknown[]): number[] => events.map(event => (event as { seq: number }).seq)

describe('session/history paging', () => {
  it('returns the newest page with a limit-only request and keeps the old reply shape', async () => {
    const { persistence, state } = fakePersistence(numbered(10))
    const page = await readSessionHistory(persistence, { sessionId: 'sess', limit: 4 })
    expect(page.sessionId).toBe('sess')
    expect(page.header).toEqual({ id: 'sess', cwd: '/work' })
    expect(page.total).toBe(10)
    expect(seqs(page.events)).toEqual([6, 7, 8, 9])
    expect(page.nextCursor).toBe(6)
    expect(state.closed).toBe(1)
    // A backend that knows its length is asked for the window, not the whole log.
    expect(state.reads).toEqual([[6, 4]])
  })

  it('walks backward through the log with nextCursor until the start', async () => {
    const { persistence } = fakePersistence(numbered(10))
    const newest = await readSessionHistory(persistence, { sessionId: 'sess', limit: 4 })
    expect(seqs(newest.events)).toEqual([6, 7, 8, 9])

    const earlier = await readSessionHistory(persistence, { sessionId: 'sess', limit: 4, before: newest.nextCursor ?? undefined })
    expect(seqs(earlier.events)).toEqual([2, 3, 4, 5])
    expect(earlier.nextCursor).toBe(2)
    expect(earlier.total).toBe(10)

    const oldest = await readSessionHistory(persistence, { sessionId: 'sess', limit: 4, before: earlier.nextCursor ?? undefined })
    expect(seqs(oldest.events)).toEqual([0, 1])
    expect(oldest.nextCursor).toBeNull()
  })

  it('returns an empty page with no cursor at the start of the log', async () => {
    const { persistence } = fakePersistence(numbered(5))
    const page = await readSessionHistory(persistence, { sessionId: 'sess', limit: 3, before: 0 })
    expect(page.events).toEqual([])
    expect(page.nextCursor).toBeNull()
    expect(page.total).toBe(5)
  })

  it('keeps a cursor stable when the session grows', async () => {
    const { persistence, log } = fakePersistence(numbered(10))
    const first = await readSessionHistory(persistence, { sessionId: 'sess', limit: 3 })
    expect(seqs(first.events)).toEqual([7, 8, 9])
    log.push({ seq: 10, type: 'turn/start' }, { seq: 11, type: 'turn/start' })
    // Same cursor, newer log: the same events come back (indices do not move when
    // events are appended), while `total` reflects the growth.
    const again = await readSessionHistory(persistence, { sessionId: 'sess', limit: 3, before: first.nextCursor ?? undefined })
    expect(seqs(again.events)).toEqual([4, 5, 6])
    const whole = await readSessionHistory(persistence, { sessionId: 'sess', limit: 3 })
    expect(seqs(whole.events)).toEqual([9, 10, 11])
  })

  it('pages forward from an offset when no cursor is given', async () => {
    const { persistence } = fakePersistence(numbered(10))
    const page = await readSessionHistory(persistence, { sessionId: 'sess', limit: 3, offset: 1 })
    expect(seqs(page.events)).toEqual([1, 2, 3])
    expect(page.nextCursor).toBe(1)
    const past = await readSessionHistory(persistence, { sessionId: 'sess', limit: 3, offset: 99 })
    expect(past.events).toEqual([])
    // Clamped to the end of the log, so the cursor still walks back into the newest page.
    expect(past.nextCursor).toBe(10)
    const newest = await readSessionHistory(persistence, { sessionId: 'sess', limit: 3, before: past.nextCursor ?? undefined })
    expect(seqs(newest.events)).toEqual([7, 8, 9])
  })

  it('reports the backend metadata count as total when it disagrees with the log', async () => {
    const { persistence } = fakePersistence(numbered(10), { eventCount: 4 })
    const page = await readSessionHistory(persistence, { sessionId: 'sess', limit: 2 })
    expect(page.total).toBe(4)
    expect(seqs(page.events)).toEqual([2, 3])
    expect(page.nextCursor).toBe(2)
  })

  it('defaults the limit to 500 and clamps oversized requests to the log', async () => {
    const { persistence } = fakePersistence(numbered(600))
    const page = await readSessionHistory(persistence, { sessionId: 'sess' })
    expect(page.events).toHaveLength(500)
    expect(seqs(page.events).at(0)).toBe(100)
    expect(page.nextCursor).toBe(100)
    const small = await readSessionHistory(persistence, { sessionId: 'sess', limit: 10_000 })
    expect(small.events).toHaveLength(600)
    expect(small.nextCursor).toBeNull()
    const invalid = await readSessionHistory(persistence, { sessionId: 'sess', limit: 0 })
    expect(invalid.events).toHaveLength(500)
  })

  it('pages the same way when the backend cannot report its event count', async () => {
    for (const mode of ['missing', 'throw'] as const) {
      const { persistence, state } = fakePersistence(numbered(10), { eventCount: mode })
      const page = await readSessionHistory(persistence, { sessionId: 'sess', limit: 4 })
      expect(seqs(page.events)).toEqual([6, 7, 8, 9])
      expect(page.total).toBe(10)
      expect(page.nextCursor).toBe(6)
      // No metadata: one full read supplies both the total and the page.
      expect(state.reads).toEqual([[undefined, undefined]])
      const earlier = await readSessionHistory(persistence, { sessionId: 'sess', limit: 4, before: 6 })
      expect(seqs(earlier.events)).toEqual([2, 3, 4, 5])
      expect(earlier.total).toBe(10)
    }
  })

  it('reads a stat-less log once for a whole resume walk (cached)', async () => {
    const { persistence, state } = fakePersistence(numbered(20), { eventCount: 'missing' })
    const cache = createHistoryLogCache()
    // The newest page reads the log whole and keeps it.
    const newest = await readSessionHistory(persistence, { sessionId: 'sess', limit: 5 }, cache)
    expect(seqs(newest.events)).toEqual([15, 16, 17, 18, 19])
    expect(newest.nextCursor).toBe(15)
    expect(newest.total).toBe(20)
    expect(state.reads).toEqual([[undefined, undefined]])
    expect(cache.size).toBe(1)

    // Every older page slices the cached log: no further reads, same totals.
    const pages: number[][] = []
    let cursor: number | null = newest.nextCursor
    while (cursor !== null) {
      const page = await readSessionHistory(persistence, { sessionId: 'sess', limit: 5, before: cursor }, cache)
      pages.push(seqs(page.events))
      expect(page.total).toBe(20)
      cursor = page.nextCursor
    }
    expect(pages).toEqual([[10, 11, 12, 13, 14], [5, 6, 7, 8, 9], [0, 1, 2, 3, 4]])
    // One full read for the entire walk, not one per page.
    expect(state.reads).toEqual([[undefined, undefined]])
  })

  it('refreshes the cached log when the newest page is asked for again', async () => {
    const { persistence, state, log } = fakePersistence(numbered(10), { eventCount: 'missing' })
    const cache = createHistoryLogCache()
    const first = await readSessionHistory(persistence, { sessionId: 'sess', limit: 4 }, cache)
    expect(seqs(first.events)).toEqual([6, 7, 8, 9])
    expect(state.reads).toHaveLength(1)

    // The session grew: the newest page rereads and replaces the cached log.
    log.push({ seq: 10, type: 'turn/start' }, { seq: 11, type: 'turn/start' })
    const grown = await readSessionHistory(persistence, { sessionId: 'sess', limit: 4 }, cache)
    expect(seqs(grown.events)).toEqual([8, 9, 10, 11])
    expect(grown.total).toBe(12)
    expect(state.reads).toHaveLength(2)

    // The older page now walks the refreshed log, without another read.
    const older = await readSessionHistory(persistence, { sessionId: 'sess', limit: 4, before: grown.nextCursor ?? undefined }, cache)
    expect(seqs(older.events)).toEqual([4, 5, 6, 7])
    expect(older.total).toBe(12)
    expect(state.reads).toHaveLength(2)
  })

  it('bounds the cache and evicts the least recently used session', async () => {
    const cache = createHistoryLogCache(2)
    cache.set('a', { events: numbered(2), total: 2 })
    cache.set('b', { events: numbered(2), total: 2 })
    // Touching `a` makes `b` the least recently used entry.
    expect(cache.get('a')).toBeDefined()
    cache.set('c', { events: numbered(2), total: 2 })
    expect(cache.size).toBe(2)
    expect(cache.get('a')).toBeDefined()
    expect(cache.get('c')).toBeDefined()
    expect(cache.get('b')).toBeUndefined()
    cache.delete('a')
    expect(cache.size).toBe(1)
    expect(cache.get('a')).toBeUndefined()
  })

  it('does not cache when the backend reports its event count', async () => {
    const { persistence, state } = fakePersistence(numbered(10))
    const cache = createHistoryLogCache()
    const page = await readSessionHistory(persistence, { sessionId: 'sess', limit: 4 }, cache)
    expect(seqs(page.events)).toEqual([6, 7, 8, 9])
    // Window reads only, nothing read whole, so nothing to cache.
    expect(state.reads).toEqual([[6, 4]])
    expect(cache.size).toBe(0)
  })

  it('rejects bad parameters and always closes the handle', async () => {
    const { persistence, state } = fakePersistence(numbered(3))
    await expect(readSessionHistory(persistence, {})).rejects.toThrow(/sessionId/)
    await expect(readSessionHistory(persistence, { sessionId: '' })).rejects.toThrow(/sessionId/)
    expect(state.opened).toBe(0)
    await expect(readSessionHistory(persistence, { sessionId: 'sess', before: -1 })).rejects.toThrow(/before/)
    await expect(readSessionHistory(persistence, { sessionId: 'sess', before: '3' })).rejects.toThrow(/before/)
    await expect(readSessionHistory(persistence, { sessionId: 'sess', offset: -2 })).rejects.toThrow(/offset/)
    expect(state.opened).toBe(0)
    expect(state.closed).toBe(0)
    const ok = await readSessionHistory(persistence, { sessionId: 'sess', limit: 1 })
    expect(ok.events).toHaveLength(1)
    expect(state.closed).toBe(1)
  })
})
