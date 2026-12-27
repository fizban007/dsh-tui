import { describe, expect, it } from 'vitest'
import {
  MAX_SESSION_TITLE_CHARS,
  normalizeSessionTitle,
  renameSessionTitle,
  type RenameSessionHost,
} from '../src/bridge/rename.js'
import { summarizeSessionEvents } from '../src/bridge/sessions.js'
import { SessionController } from '../src/ui/controller.js'
import { FLARE_BRIDGE_METHODS, makeFakeConnection } from './support/fixtures.js'

describe('session title sanitization', () => {
  it('produces one terminal-safe line and strips escapes, controls and bidi overrides', () => {
    expect(normalizeSessionTitle('  Fix \n\t login   bug  ')).toBe('Fix login bug')
    expect(normalizeSessionTitle('\x1b]8;;https://example.invalid\x07\x1b[31mRed\x1b[0m title')).toBe('Red title')
    expect(normalizeSessionTitle('a\x00b\x07c\x7fd')).toBe('abcd')
    expect(normalizeSessionTitle('safe\u202Eevil\u202C\u200B\u2066join\u2069')).toBe('safeeviljoin')
    expect(normalizeSessionTitle('line\u2028separator\u2029here')).toBe('line separator here')
  })

  it('rejects blank or non-string titles and bounds length on code-point boundaries', () => {
    expect(normalizeSessionTitle('')).toBeUndefined()
    expect(normalizeSessionTitle('   \n\t ')).toBeUndefined()
    expect(normalizeSessionTitle('\x00\x07\u202E')).toBeUndefined()
    expect(normalizeSessionTitle(undefined)).toBeUndefined()
    expect(normalizeSessionTitle(null)).toBeUndefined()
    expect(normalizeSessionTitle(42)).toBeUndefined()
    const long = 'x'.repeat(300)
    expect(normalizeSessionTitle(long)).toBe('x'.repeat(MAX_SESSION_TITLE_CHARS))
    // Truncation never splits a surrogate pair.
    const emoji = normalizeSessionTitle('😀'.repeat(MAX_SESSION_TITLE_CHARS + 5))
    expect(emoji).toBeDefined()
    expect((emoji ?? '').length).toBeLessThanOrEqual(MAX_SESSION_TITLE_CHARS)
    expect(emoji?.includes('\uFFFD')).toBe(false)
  })
})

describe('session/rename bridge handler helper', () => {
  function fakeHost(overrides: Partial<RenameSessionHost> = {}): {
    host: RenameSessionHost
    events: string[]
    calls: {
      renamed: Array<[unknown, string]>
      flushed: unknown[]
      requested: string[]
      onRenamed: string[]
    }
  } {
    const events: string[] = []
    const calls = {
      renamed: [] as Array<[unknown, string]>,
      flushed: [] as unknown[],
      requested: [] as string[],
      onRenamed: [] as string[],
    }
    const session = { id: 'sess-1' }
    const host: RenameSessionHost = {
      sessionTitle: {
        rename(seen: unknown, title: string) {
          events.push('rename')
          calls.renamed.push([seen, title])
          return { title, eventSeq: 7 }
        },
      },
      sessions: {
        async flush(seen: unknown) {
          events.push('flush')
          calls.flushed.push(seen)
        },
      },
      sessionId: 'sess-1',
      title: '  Fix\nlogin\tbug  ',
      sessionFor: async (sessionId: string) => {
        events.push('sessionFor')
        calls.requested.push(sessionId)
        return session
      },
      onRenamed: (sessionId: string) => {
        events.push('onRenamed')
        calls.onRenamed.push(sessionId)
      },
      ...overrides,
    }
    return { host, events, calls }
  }

  it('sanitizes, appends through sessionTitle.rename, flushes and clears the listing cache', async () => {
    const { host, events, calls } = fakeHost()
    const result = await renameSessionTitle(host)
    expect(result).toEqual({ title: 'Fix login bug' })
    expect(events).toEqual(['sessionFor', 'rename', 'flush', 'onRenamed'])
    expect(calls.requested).toEqual(['sess-1'])
    expect(calls.renamed).toEqual([[{ id: 'sess-1' }, 'Fix login bug']])
    expect(calls.flushed).toEqual([{ id: 'sess-1' }])
    expect(calls.onRenamed).toEqual(['sess-1'])
  })

  it('returns the title accepted by DSH (which may truncate to its byte budget)', async () => {
    const { host } = fakeHost({
      sessionTitle: {
        rename: () => ({ title: 'DSH accepted', eventSeq: 9 }),
      },
    })
    await expect(renameSessionTitle(host)).resolves.toEqual({ title: 'DSH accepted' })
  })

  it('persists the title as the latest session/title event that session/list folds', async () => {
    const log: Array<Record<string, unknown>> = [{ seq: 0, time: 1, type: 'turn/start', data: {} }]
    const session = {
      id: 'sess-log',
      append(type: string, data: Record<string, unknown>) {
        log.push({ seq: log.length, time: 100, type, data })
      },
    }
    await renameSessionTitle({
      sessionTitle: {
        rename(target: typeof session, title: string) {
          target.append('session/title', { title, messageSeqs: [], source: { kind: 'user' } })
          return { title, eventSeq: 1 }
        },
      },
      sessions: { async flush() {} },
      sessionId: 'sess-log',
      title: 'Fix login bug',
      sessionFor: () => session,
    })
    const detail = summarizeSessionEvents(log, 1)
    expect(detail.title).toBe('Fix login bug')
  })

  it('validates sessionId, service presence, title and live session before renaming', async () => {
    const base = fakeHost()
    await expect(renameSessionTitle({ ...base.host, sessionId: '' })).rejects.toThrow(
      'sessionId must be a non-empty string',
    )
    await expect(renameSessionTitle({ ...base.host, sessionTitle: undefined })).rejects.toThrow(
      'session/rename needs the sessionTitle service in this profile',
    )
    await expect(renameSessionTitle({ ...base.host, sessionTitle: { rename: 'yes' } })).rejects.toThrow(
      'session/rename needs the sessionTitle service in this profile',
    )
    await expect(renameSessionTitle({ ...base.host, title: '   \u202E  ' })).rejects.toThrow(
      'session/rename needs a non-empty title',
    )
    await expect(renameSessionTitle({ ...base.host, sessionFor: async () => undefined })).rejects.toThrow(
      'session/rename requires a live session',
    )
    expect(base.events).toEqual([])
  })

  it('reports a flush failure without claiming success', async () => {
    const { host, calls } = fakeHost({
      sessions: { flush: async () => { throw new Error('disk full') } },
    })
    await expect(renameSessionTitle(host)).rejects.toThrow(/failed to persist title: disk full/)
    expect(calls.renamed).toHaveLength(1)
    expect(calls.onRenamed).toEqual([])
  })
})

describe('controller renameSession', () => {
  it('sends session/rename and updates the live session title', async () => {
    const fake = makeFakeConnection({
      'session/rename': (params: { title: string }) => ({ title: params.title.replace(/\s+/g, ' ').trim() }),
    }, { methods: [...FLARE_BRIDGE_METHODS, 'session/rename'] })
    const controller = new SessionController(fake.connection)
    const sessionId = controller.getSnapshot().sessionId
    const result = await controller.renameSession('  New   title  ')
    expect(result).toEqual({ title: 'New title' })
    expect(controller.getSnapshot().title).toBe('New title')
    expect(fake.calls.find(([method]) => method === 'session/rename')).toEqual([
      'session/rename', { sessionId, title: 'New   title' },
    ])
  })

  it('refuses without the capability or with a blank title', async () => {
    const noCapability = makeFakeConnection({})
    const controller = new SessionController(noCapability.connection)
    await expect(controller.renameSession('New title')).rejects.toThrow('does not support session renaming')
    expect(noCapability.calls.some(([method]) => method === 'session/rename')).toBe(false)

    const fake = makeFakeConnection({}, { methods: [...FLARE_BRIDGE_METHODS, 'session/rename'] })
    const withCapability = new SessionController(fake.connection)
    await expect(withCapability.renameSession('   ')).rejects.toThrow('rename needs a non-empty title')
    expect(fake.calls.some(([method]) => method === 'session/rename')).toBe(false)
  })
})
