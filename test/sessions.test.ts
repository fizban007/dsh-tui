import { describe, expect, it } from 'vitest'
import {
  listSessionsFrom,
  rankSessionsByActivity,
  selectSessionPage,
  sessionActivityTime,
  summarizeSessionEvents,
  type SessionPersistenceLike,
} from '../src/bridge/sessions.js'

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
