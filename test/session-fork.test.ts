import { describe, expect, it } from 'vitest'
import { forkStoredSession, type ForkSourceLike, type SessionDataServiceLike } from '../src/bridge/fork.js'

interface FakeOptions {
  /** Events in the stored log (`seq` of the read snapshot). */
  total?: number
  /** Stored-event count dsh 0.4.0+ exposes separately from `seq` (read-time repairs excluded). */
  persistedEventCount?: number
  cwd?: string
  /** Replace the fork's rejection (e.g. a `SessionForkError` with a code). */
  forkError?: unknown
  /** Omit `append`/`seq` on the child, as data that cannot be written to would. */
  readOnlyChild?: boolean
  /** Make the child's `flush()` reject. */
  flushError?: unknown
  /** Release hook the read snapshot exposes (dsh's own has none). */
  sourceHook?: 'close' | 'dispose' | 'release'
  /** Make the snapshot's release hook reject. */
  sourceReleaseError?: unknown
}

interface FakeChild {
  seq?: number
  append(events: readonly unknown[]): void
  flush(): Promise<void>
  close(): Promise<void>
}

function fakeSessionData(options: FakeOptions = {}) {
  const total = options.total ?? 5
  const state = {
    opened: [] as Array<[string, string]>,
    forks: [] as Array<{ childId: string; at: number; meta: Record<string, unknown> | undefined }>,
    appended: [] as Array<readonly unknown[]>,
    flushed: 0,
    closed: 0,
    sourceReleased: 0,
    /** Ordering of the calls that matter, so a test can see the snapshot outlives the fork. */
    events: [] as string[],
  }
  // Seed of a fork at `at`: `[0..at]` inherited events plus the `session/end-seed`
  // marker, so the child's next seq is `at + 2`.
  const child: FakeChild = {
    seq: 0,
    append(events) {
      // Keep the array as given, so a test can see it was handed over frozen.
      state.appended.push(events)
      if (typeof child.seq === 'number') child.seq += events.length
    },
    async flush() {
      state.flushed += 1
      if (options.flushError !== undefined) throw options.flushError
    },
    async close() {
      state.closed += 1
    },
  }
  if (options.readOnlyChild === true) {
    delete child.append
    delete child.seq
  }
  const source: ForkSourceLike = {
    header: { cwd: options.cwd ?? '/work' },
    seq: total,
    ...(options.persistedEventCount === undefined ? {} : { persistedEventCount: options.persistedEventCount }),
    async fork(childId, forkOptions) {
      state.events.push('fork')
      state.forks.push({ childId, at: forkOptions.at, meta: forkOptions.meta })
      if (options.forkError !== undefined) throw options.forkError
      child.seq = forkOptions.at + 2
      return child
    },
  }
  if (options.sourceHook !== undefined) {
    source[options.sourceHook] = async () => {
      state.events.push(`source:${options.sourceHook}`)
      state.sourceReleased += 1
      if (options.sourceReleaseError !== undefined) throw options.sourceReleaseError
    }
  }
  const sessionData: SessionDataServiceLike = {
    async open(id, openOptions) {
      state.opened.push([id, openOptions.mode])
      return source
    },
  }
  return { sessionData, state, child }
}

describe('session/fork', () => {
  it('forks at the newest event when `at` is omitted and releases the child', async () => {
    const { sessionData, state } = fakeSessionData({ total: 5, cwd: '/repo' })
    const result = await forkStoredSession(sessionData, { sessionId: 'sess' }, { newId: () => 'child-1' })
    expect(result).toEqual({ sessionId: 'child-1', at: 4 })
    expect(state.opened).toEqual([['sess', 'read']])
    expect(state.forks).toEqual([{
      childId: 'child-1',
      at: 4,
      meta: { parentSession: 'sess', origin: 'side', cwd: '/repo' },
    }])
    // The write handle is flushed and released so a later session/resume can own it.
    expect(state.flushed).toBe(1)
    expect(state.closed).toBe(1)
    expect(state.appended).toEqual([])
  })

  it('forks at the newest stored event when a snapshot has read-time repair closers', async () => {
    const { sessionData, state } = fakeSessionData({ total: 16, persistedEventCount: 14 })
    const result = await forkStoredSession(sessionData, { sessionId: 'sess' }, { newId: () => 'child-1' })
    expect(result).toEqual({ sessionId: 'child-1', at: 13 })
    expect(state.forks[0]?.at).toBe(13)
  })

  it('treats a zero stored-event count as empty even when read-time repairs make seq positive', async () => {
    const { sessionData, state } = fakeSessionData({ total: 2, persistedEventCount: 0 })
    await expect(forkStoredSession(sessionData, { sessionId: 'sess' }, { newId: () => 'c' }))
      .rejects.toThrow(/has no events to fork yet/)
    expect(state.forks).toEqual([])
  })

  it('falls back to seq when persistedEventCount is absent (dsh 0.3.x snapshots)', async () => {
    const { sessionData, state } = fakeSessionData({ total: 5 })
    const result = await forkStoredSession(sessionData, { sessionId: 'sess' }, { newId: () => 'c' })
    expect(result).toEqual({ sessionId: 'c', at: 4 })
    expect(state.forks[0]?.at).toBe(4)
  })

  it('passes an explicit fork point and origin through', async () => {
    const { sessionData, state } = fakeSessionData({ total: 9 })
    const result = await forkStoredSession(sessionData, { sessionId: 'sess', at: 2, origin: 'rewind' }, { newId: () => 'c' })
    expect(result).toEqual({ sessionId: 'c', at: 2 })
    expect(state.forks[0]?.at).toBe(2)
    expect(state.forks[0]?.meta?.origin).toBe('rewind')
    expect(state.forks[0]?.meta?.parentSession).toBe('sess')
  })

  it('treats an unknown origin as a plain side fork', async () => {
    const { sessionData, state } = fakeSessionData()
    await forkStoredSession(sessionData, { sessionId: 'sess', origin: 'subagent' }, { newId: () => 'c' })
    expect(state.forks[0]?.meta?.origin).toBe('side')
  })

  it('titles the child with a session/title event when a name is given', async () => {
    const { sessionData, state } = fakeSessionData({ total: 5 })
    const result = await forkStoredSession(sessionData, { sessionId: 'sess', name: '  Try the\n parser  ' }, { newId: () => 'c' })
    expect(result).toEqual({ sessionId: 'c', at: 4, title: 'Try the parser' })
    expect(state.appended).toHaveLength(1)
    const [event] = state.appended[0] ?? []
    expect(event).toEqual({
      type: 'session/title',
      // The next seq of the child: prefix [0..at] plus the end-seed marker.
      seq: 6,
      time: expect.any(Number),
      data: { title: 'Try the parser', messageSeqs: [], source: { kind: 'user' } },
    })
    expect(Object.isFrozen(event)).toBe(true)
    expect(Object.isFrozen(state.appended[0])).toBe(true)
    // The title reaches storage through the flush, then the handle is released.
    expect(state.flushed).toBe(1)
    expect(state.closed).toBe(1)
  })

  it('writes no title event for a blank name', async () => {
    const { sessionData, state } = fakeSessionData()
    const result = await forkStoredSession(sessionData, { sessionId: 'sess', name: '   ' }, { newId: () => 'c' })
    expect(result).toEqual({ sessionId: 'c', at: 4 })
    expect(state.appended).toEqual([])
    expect('title' in result).toBe(false)
  })

  it('clips a long name to a one-line title', async () => {
    const { sessionData, state } = fakeSessionData()
    const long = 'x'.repeat(300)
    const result = await forkStoredSession(sessionData, { sessionId: 'sess', name: long }, { newId: () => 'c' })
    expect(result.title?.length).toBeLessThanOrEqual(100)
    expect(result.title?.endsWith('…')).toBe(true)
    expect((state.appended[0]?.[0] as { data: { title: string } }).data.title).toBe(result.title)
  })

  it('maps an invalid fork boundary to a clean error naming the session and event', async () => {
    const forkError = Object.assign(new Error('fork boundary 9 does not exist in session "sess"'), { code: 'INVALID_BOUNDARY', name: 'SessionForkError' })
    const { sessionData, state } = fakeSessionData({ forkError })
    await expect(forkStoredSession(sessionData, { sessionId: 'sess', at: 9 }, { newId: () => 'c' }))
      .rejects.toThrow(/fork point 9 is not an event of session sess/)
    // Nothing was created, so nothing is flushed or closed.
    expect(state.flushed).toBe(0)
    expect(state.closed).toBe(0)
  })

  it('rethrows another fork failure unchanged', async () => {
    const forkError = Object.assign(new Error('service expired'), { code: 'SESSION_DATA_SERVICE_UNAVAILABLE' })
    const { sessionData } = fakeSessionData({ forkError })
    await expect(forkStoredSession(sessionData, { sessionId: 'sess' }, { newId: () => 'c' })).rejects.toThrow('service expired')
  })

  it('rejects a session with no events to fork yet', async () => {
    const { sessionData, state } = fakeSessionData({ total: 0 })
    await expect(forkStoredSession(sessionData, { sessionId: 'sess' }, { newId: () => 'c' })).rejects.toThrow(/has no events to fork yet/)
    expect(state.forks).toEqual([])
  })

  it('rejects a missing sessionId and a bad `at` before opening anything', async () => {
    const { sessionData, state } = fakeSessionData()
    await expect(forkStoredSession(sessionData, {}, { newId: () => 'c' })).rejects.toThrow(/sessionId must be a non-empty string/)
    await expect(forkStoredSession(sessionData, { sessionId: 'sess', at: -1 }, { newId: () => 'c' })).rejects.toThrow(/at must be a non-negative integer/)
    await expect(forkStoredSession(sessionData, { sessionId: 'sess', at: '3' }, { newId: () => 'c' })).rejects.toThrow(/at must be a non-negative integer/)
    expect(state.opened).toEqual([])
  })

  it('still closes the child when the flush fails', async () => {
    const { sessionData, state } = fakeSessionData({ flushError: new Error('disk full') })
    await expect(forkStoredSession(sessionData, { sessionId: 'sess' }, { newId: () => 'c' })).rejects.toThrow('disk full')
    expect(state.flushed).toBe(1)
    expect(state.closed).toBe(1)
  })

  it('refuses a name when the child data cannot be appended to', async () => {
    const { sessionData, state } = fakeSessionData({ readOnlyChild: true })
    await expect(forkStoredSession(sessionData, { sessionId: 'sess', name: 'Named' }, { newId: () => 'c' }))
      .rejects.toThrow(/could not be named/)
    // Even so, the child's handle is released.
    expect(state.closed).toBe(1)
  })

  it('generates a child id when none is injected', async () => {
    const { sessionData, state } = fakeSessionData()
    const result = await forkStoredSession(sessionData, { sessionId: 'sess' })
    expect(result.sessionId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/)
    expect(state.forks[0]?.childId).toBe(result.sessionId)
  })

  it('releases the read snapshot after the fork, when the backend offers a close hook', async () => {
    const { sessionData, state } = fakeSessionData({ total: 5, sourceHook: 'close' })
    const result = await forkStoredSession(sessionData, { sessionId: 'sess' }, { newId: () => 'c' })
    expect(result).toEqual({ sessionId: 'c', at: 4 })
    expect(state.sourceReleased).toBe(1)
    // The snapshot has to outlive the fork call it was opened for.
    expect(state.events).toEqual(['fork', 'source:close'])
    // The child's own handle is released as before.
    expect(state.closed).toBe(1)
  })

  it('falls back to dispose/release when the snapshot has no close', async () => {
    const disposal = fakeSessionData({ sourceHook: 'dispose' })
    await forkStoredSession(disposal.sessionData, { sessionId: 'sess' }, { newId: () => 'c' })
    expect(disposal.state.sourceReleased).toBe(1)
    const released = fakeSessionData({ sourceHook: 'release' })
    await forkStoredSession(released.sessionData, { sessionId: 'sess' }, { newId: () => 'c' })
    expect(released.state.sourceReleased).toBe(1)
    // dsh's own ReadonlySessionData exposes none of them: nothing is called, nothing breaks.
    const plain = fakeSessionData()
    await forkStoredSession(plain.sessionData, { sessionId: 'sess' }, { newId: () => 'c' })
    expect(plain.state.sourceReleased).toBe(0)
    expect(plain.state.closed).toBe(1)
  })

  it('releases the read snapshot when the fork itself fails', async () => {
    const forkError = Object.assign(new Error('fork boundary 9 does not exist in session "sess"'), { code: 'INVALID_BOUNDARY' })
    const { sessionData, state } = fakeSessionData({ forkError, sourceHook: 'close' })
    await expect(forkStoredSession(sessionData, { sessionId: 'sess', at: 9 }, { newId: () => 'c' }))
      .rejects.toThrow(/fork point 9 is not an event of session sess/)
    expect(state.sourceReleased).toBe(1)
    expect(state.events).toEqual(['fork', 'source:close'])
  })

  it('releases the read snapshot when the child cannot be flushed or named', async () => {
    const flushFailure = fakeSessionData({ flushError: new Error('disk full'), sourceHook: 'close' })
    await expect(forkStoredSession(flushFailure.sessionData, { sessionId: 'sess' }, { newId: () => 'c' }))
      .rejects.toThrow('disk full')
    expect(flushFailure.state.sourceReleased).toBe(1)
    const unnamed = fakeSessionData({ readOnlyChild: true, sourceHook: 'close' })
    await expect(forkStoredSession(unnamed.sessionData, { sessionId: 'sess', name: 'Named' }, { newId: () => 'c' }))
      .rejects.toThrow(/could not be named/)
    expect(unnamed.state.sourceReleased).toBe(1)
  })

  it('swallows a failing release hook — the fork outcome is what counts', async () => {
    const { sessionData, state } = fakeSessionData({ sourceHook: 'close', sourceReleaseError: new Error('already closed') })
    const result = await forkStoredSession(sessionData, { sessionId: 'sess' }, { newId: () => 'c' })
    expect(result).toEqual({ sessionId: 'c', at: 4 })
    expect(state.sourceReleased).toBe(1)
    expect(state.closed).toBe(1)
  })
})
