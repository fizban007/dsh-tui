import { describe, expect, it, vi } from 'vitest'
import {
  DST_METHODS, isDstMethod, readDstSubagentTranscript,
} from '../src/bridge/dst.js'

function fakeCtx(services: Record<string, any>): any {
  return { get: (name: string) => services[name] }
}

function descendantRow(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    kind: 'child',
    id: 'child-1',
    parentId: 'root',
    depth: 1,
    path: 'explorer',
    name: 'explorer',
    label: 'Explore task',
    mode: 'continuable',
    activity: 'running',
    hasChildren: false,
    ...overrides,
  }
}

function event(type: string, seq: number, data: Record<string, unknown> = {}, time = 1000 + seq): Record<string, unknown> {
  return { type, seq, time, data }
}

function liveSession(events: unknown[], extra: Record<string, unknown> = {}): Record<string, any> {
  return {
    id: 'child-1',
    header: { id: 'child-1', origin: 'subagent', parentSession: 'root' },
    inheritedEventCount: 0,
    seq: events.length,
    readEvents: vi.fn(async (from = 0, to = events.length) => events.slice(from, to)),
    snapshotEvents: vi.fn(() => events),
    ...extra,
  }
}

const projectionValues = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  subagent: { mode: 'continuable', label: 'Explore task', seq: 1 },
  subagentTiming: { settledMs: 1000, active: { since: Date.now() - 2000, through: Date.now() }, lastTurnCompleted: true },
  tokenUsage: { uncachedInputTokens: 10, outputTokens: 20, cacheReadTokens: 30, cacheWriteTokens: 40 },
  ...overrides,
})

function liveContext(options: {
  events?: unknown[]
  row?: Record<string, unknown> | undefined
  rows?: unknown[]
  agent?: unknown
  values?: Record<string, unknown>
  session?: Record<string, any>
  subagents?: Record<string, any>
  sessionProjections?: Record<string, any>
  extra?: Record<string, any>
} = {}) {
  const events = options.events ?? [
    event('subagent/descriptor', 0, { version: 3, mode: 'continuable', provider: 'spawn', label: 'Explore task' }),
    event('user/message', 1, { id: 'm1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'hello' }] }),
  ]
  const row = options.row === undefined ? descendantRow() : options.row
  const rows = options.rows ?? (row === undefined ? [] : [row])
  const session = options.session ?? liveSession(events)
  const getProjections = vi.fn(() => ({ values: options.values ?? projectionValues() }))
  const listDescendants = vi.fn(async () => rows)
  const subagents = {
    listDescendants,
    prompt: vi.fn(),
    ...options.subagents,
  }
  const ctx = fakeCtx({
    subagents,
    agents: { get: (id: string) => id === 'child-1' ? (options.agent === undefined ? { id, status: 'running' } : options.agent) : undefined },
    sessions: { get: (id: string) => id === 'child-1' ? session : undefined },
    sessionProjections: { getProjections, ...options.sessionProjections },
    ...options.extra,
  })
  return { ctx, events, session, subagents, getProjections, listDescendants }
}

describe('bridge dst/subagent-transcript (src/bridge/dst.ts)', () => {
  it('reads a live owned child into bounded, sanitized rows with identity and stats', async () => {
    const secret = 'transcript-env-secret-987654'
    const envKey = 'DST_TUI_TRANSCRIPT_TEST_SECRET'
    const previous = process.env[envKey]
    process.env[envKey] = secret
    try {
      const events = [
        event('subagent/descriptor', 0, { version: 3, mode: 'continuable', provider: 'spawn', label: 'Explore task' }),
        event('user/message', 1, {
          id: 'm1', role: 'user', source: { kind: 'user' },
          content: [{ type: 'text', text: `hello \u001b[31mworld\u001b[0m\u202e\n\tline2 ${secret}` }],
        }, 111),
        event('assistant/message', 2, {
          turn: 1, step: 1, stream: [],
          message: { role: 'assistant', content: [{ type: 'text', text: 'thinking text' }] },
        }, 222),
        event('tool/call', 3, { turn: 1, step: 2, callId: 'c1', name: 'read', arguments: '{"path":"src/a.ts","lines":20}' }, 333),
        event('tool/result', 4, {
          turn: 1, step: 2,
          message: { role: 'tool', toolCallId: 'c1', isError: false, content: [{ type: 'text', text: 'file body\nnext' }] },
        }, 444),
        event('tool/call', 5, { turn: 2, step: 1, callId: 'c2', name: 'bash', arguments: '{"command":"false"}' }, 555),
        event('tool/result', 6, {
          turn: 2, step: 1,
          message: { role: 'tool', toolCallId: 'c2', isError: true, content: [{ type: 'text', text: 'failed body' }] },
          error: { name: 'BashError', code: 'FAIL', reason: 'boom' },
        }, 666),
        event('turn/end', 7, { turn: 2, reason: { kind: 'error', error: { message: 'turn exploded', code: 'E' } } }, 777),
      ]
      const { ctx, session, subagents, getProjections, listDescendants } = liveContext({ events })
      const result = await readDstSubagentTranscript({ ctx }, { sessionId: ' root ', childSessionId: ' child-1 ' })
      expect(listDescendants).toHaveBeenCalledTimes(1)
      expect(listDescendants.mock.calls[0]?.[0]).toBe('root')
      expect(listDescendants.mock.calls[0]?.[1]).toBeInstanceOf(AbortSignal)
      expect(session.readEvents).toHaveBeenCalledWith(0, events.length)
      expect(getProjections).toHaveBeenCalledWith(session, ['subagent', 'subagentTiming', 'tokenUsage'])
      expect(result.sessionId).toBe('root')
      expect(result.childSessionId).toBe('child-1')
      expect(result).toMatchObject({
        name: 'explorer', path: 'explorer', label: 'Explore task', mode: 'continuable', provider: 'spawn',
        parentId: 'root', depth: 1, status: 'running', lastTurnCompleted: true,
        continuable: true, canSteer: true, inheritedEventCount: 0, eventCount: events.length, truncated: false,
      })
      expect(result.timing).toMatchObject({ settledMs: 1000, lastTurnCompleted: true })
      expect(result.timing?.elapsedMs).toBeGreaterThanOrEqual(3000)
      expect(result.tokens).toEqual({
        uncachedInputTokens: 10, outputTokens: 20, cacheReadTokens: 30, cacheWriteTokens: 40, total: 100,
      })
      expect(result.rows.map(row => row.kind)).toEqual([
        'user', 'assistant', 'tool-call', 'tool-result', 'tool-call', 'tool-result', 'error',
      ])
      const user = result.rows[0]!
      expect(user).toMatchObject({ kind: 'user', time: 111 })
      expect(user.text).toContain('hello')
      expect(user.text).toContain('world')
      expect(user.text).toContain('line2 [redacted]')
      expect(user.text).not.toContain(secret)
      expect(user.text).toContain('\n\tline2')
      expect(user.text).not.toMatch(/[\u001b\u202e]/)
      expect(result.rows[1]).toMatchObject({
        kind: 'assistant', turn: 1, step: 1, time: 222, text: 'thinking text',
      })
      expect(result.rows[2]).toMatchObject({
        kind: 'tool-call', turn: 1, step: 2, time: 333, tool: 'read', callId: 'c1',
      })
      expect(result.rows[2]?.argsSummary).toContain('src/a.ts')
      expect(result.rows[3]).toMatchObject({
        kind: 'tool-result', turn: 1, step: 2, time: 444, tool: 'read', callId: 'c1', ok: true,
        text: 'file body\nnext',
      })
      expect(result.rows[5]).toMatchObject({
        kind: 'tool-result', turn: 2, step: 1, time: 666, tool: 'bash', callId: 'c2', ok: false,
        text: 'failed body',
      })
      expect(result.rows[6]).toMatchObject({
        kind: 'error', turn: 2, time: 777, text: 'turn exploded',
      })
      expect(subagents.prompt).toBeDefined()
    } finally {
      if (previous === undefined) delete process.env[envKey]
      else process.env[envKey] = previous
    }
  })

  it('derives status from the agents registry and canSteer from continuable + prompt/sendMessage', async () => {
    const inactive = liveContext({ agent: null, subagents: { prompt: undefined, sendMessage: undefined }, rows: [descendantRow({ mode: 'one-shot' })] })
    const result = await readDstSubagentTranscript({ ctx: inactive.ctx }, { sessionId: 'root', childSessionId: 'child-1' })
    expect(result.status).toBe('inactive')
    expect(result).toMatchObject({ mode: 'one-shot', continuable: false, canSteer: false })

    const idle = liveContext({ agent: { id: 'child-1', status: 'idle' }, subagents: { prompt: undefined, sendMessage: vi.fn() } })
    const idleResult = await readDstSubagentTranscript({ ctx: idle.ctx }, { sessionId: 'root', childSessionId: 'child-1' })
    expect(idleResult.status).toBe('idle')
    expect(idleResult).toMatchObject({ continuable: true, canSteer: true })
  })

  it('marks fork-inherited rows using inheritedEventCount', async () => {
    const events = [
      event('user/message', 0, { source: { kind: 'user' }, content: [{ type: 'text', text: 'parent user' }] }),
      event('assistant/message', 1, { turn: 1, step: 1, message: { content: [{ type: 'text', text: 'parent assistant' }] } }),
      event('user/message', 2, { source: { kind: 'user' }, content: [{ type: 'text', text: 'child user' }] }),
      event('assistant/message', 3, { turn: 1, step: 1, message: { content: [{ type: 'text', text: 'child assistant' }] } }),
    ]
    const session = liveSession(events, { inheritedEventCount: 2 })
    const { ctx } = liveContext({ events, session })
    const result = await readDstSubagentTranscript({ ctx }, { sessionId: 'root', childSessionId: 'child-1' })
    expect(result.inheritedEventCount).toBe(2)
    expect(result.eventCount).toBe(4)
    expect(result.rows).toHaveLength(4)
    expect(result.rows[0]).toMatchObject({ text: 'parent user', inherited: true })
    expect(result.rows[1]).toMatchObject({ text: 'parent assistant', inherited: true })
    expect(result.rows[2]?.inherited).toBeUndefined()
    expect(result.rows[3]?.inherited).toBeUndefined()
  })

  it('reads a cold child through observeSession and always disposes the lease', async () => {
    const dispose = vi.fn()
    const events = [
      event('user/message', 0, { source: { kind: 'user' }, content: [{ type: 'text', text: 'cold parent' }] }),
      event('user/message', 1, { source: { kind: 'user' }, content: [{ type: 'text', text: 'cold child' }] }),
    ]
    const observeSession = vi.fn(async () => ({
      header: { id: 'child-1' },
      inheritedEventCount: 1,
      events,
      projections: { values: projectionValues() },
      [Symbol.dispose]: dispose,
    }))
    const ctx = fakeCtx({
      subagents: { listDescendants: async () => [descendantRow()] },
      agents: { get: () => undefined },
      sessions: { get: () => undefined },
      sessionQuery: { observeSession },
      sessionProjections: { getProjections: vi.fn() },
    })
    const result = await readDstSubagentTranscript({ ctx }, { sessionId: 'root', childSessionId: 'child-1' })
    expect(observeSession).toHaveBeenCalledWith('child-1', { signal: expect.any(AbortSignal) })
    expect(dispose).toHaveBeenCalledTimes(1)
    expect(result.status).toBe('inactive')
    expect(result.rows).toHaveLength(2)
    expect(result.rows[0]).toMatchObject({ text: 'cold parent', inherited: true })
    expect(result.rows[1]?.inherited).toBeUndefined()
    expect(result.tokens?.total).toBe(100)

    // A read failure still disposes the lease in finally.
    const disposeOnError = vi.fn()
    const observation: Record<string, any> = {
      header: { id: 'child-1' },
      inheritedEventCount: 0,
      projections: { values: projectionValues() },
      [Symbol.dispose]: disposeOnError,
    }
    Object.defineProperty(observation, 'events', { get() { throw new Error('read boom') } })
    const errorCtx = fakeCtx({
      subagents: { listDescendants: async () => [descendantRow()] },
      agents: { get: () => undefined },
      sessions: { get: () => undefined },
      sessionQuery: { observeSession: async () => observation },
    })
    await expect(readDstSubagentTranscript({ ctx: errorCtx }, { sessionId: 'root', childSessionId: 'child-1' }))
      .rejects.toThrow('failed to read subagent transcript: read boom')
    expect(disposeOnError).toHaveBeenCalledTimes(1)
  })

  it('falls back to sessionPersistence.open when sessionQuery is absent and closes the handle', async () => {
    const events = [event('user/message', 0, { source: { kind: 'user' }, content: [{ type: 'text', text: 'cold log' }] })]
    const close = vi.fn(async () => {})
    const read = vi.fn(async () => ({ eventState: 'fresh', events }))
    const open = vi.fn(async () => ({
      header: { id: 'child-1' }, inheritedEventCount: 0, read, close,
    }))
    const ctx = fakeCtx({
      subagents: { listDescendants: async () => [descendantRow()] },
      agents: { get: () => undefined },
      sessions: { get: () => undefined },
      sessionPersistence: { open },
    })
    const result = await readDstSubagentTranscript({ ctx }, { sessionId: 'root', childSessionId: 'child-1' })
    expect(open).toHaveBeenCalledWith('child-1', 'read')
    expect(read).toHaveBeenCalledTimes(1)
    expect(close).toHaveBeenCalledTimes(1)
    expect(result.rows[0]).toMatchObject({ kind: 'user', text: 'cold log' })

    const closeOnError = vi.fn(async () => {})
    const failingCtx = fakeCtx({
      subagents: { listDescendants: async () => [descendantRow()] },
      agents: { get: () => undefined },
      sessions: { get: () => undefined },
      sessionPersistence: {
        open: async () => ({
          header: { id: 'child-1' }, inheritedEventCount: 0,
          read: async () => { throw new Error('disk gone') },
          close: closeOnError,
        }),
      },
    })
    await expect(readDstSubagentTranscript({ ctx: failingCtx }, { sessionId: 'root', childSessionId: 'child-1' }))
      .rejects.toThrow('failed to read subagent transcript: disk gone')
    expect(closeOnError).toHaveBeenCalledTimes(1)
  })

  it('fails closed for foreign, diagnostic, external and malformed ownership lookups', async () => {
    await expect(readDstSubagentTranscript({ ctx: fakeCtx({}) }, { sessionId: 'root', childSessionId: 'child-1' }))
      .rejects.toThrow('dst/subagent-transcript needs the subagents service with listDescendants in this profile')
    const base = (rows: unknown[]) => ({ ctx: fakeCtx({ subagents: { listDescendants: async () => rows } }) })
    await expect(readDstSubagentTranscript(base([]), { sessionId: 'root', childSessionId: 'child-1' }))
      .rejects.toThrow('subagent child-1 is not a descendant of session root')
    await expect(readDstSubagentTranscript(base([descendantRow({ id: 'other' })]), {
      sessionId: 'root', childSessionId: 'child-1',
    })).rejects.toThrow('not a descendant')
    await expect(readDstSubagentTranscript(base([{
      kind: 'diagnostic', id: 'child-1', parentId: 'root', depth: 1, reason: 'corrupt',
    }]), { sessionId: 'root', childSessionId: 'child-1' }))
      .rejects.toThrow('diagnostic catalog entry (corrupt) and no readable transcript')
    await expect(readDstSubagentTranscript(base([descendantRow({ mode: 'external' })]), {
      sessionId: 'root', childSessionId: 'child-1',
    })).rejects.toThrow('is external and has no local transcript')
    await expect(readDstSubagentTranscript(base([descendantRow({ mode: 'unknown' })]), {
      sessionId: 'root', childSessionId: 'child-1',
    })).rejects.toThrow('needs a readable session source in this profile')
    const failingList = {
      ctx: fakeCtx({
        subagents: { listDescendants: async () => { throw new Error('catalog broken') } },
      }),
    }
    await expect(readDstSubagentTranscript({ ctx: failingList.ctx }, { sessionId: 'root', childSessionId: 'child-1' }))
      .rejects.toThrow('failed to list subagents: catalog broken')
    const live = liveContext()
    await expect(readDstSubagentTranscript({ ctx: live.ctx }, {}))
      .rejects.toThrow('sessionId must be a non-empty string')
    await expect(readDstSubagentTranscript({ ctx: live.ctx }, { sessionId: 'root' }))
      .rejects.toThrow('childSessionId must be a non-empty string')
    await expect(readDstSubagentTranscript({ ctx: live.ctx }, {
      sessionId: 'root', childSessionId: 'child-1', limit: 0,
    })).rejects.toThrow('limit must be a positive integer')
    await expect(readDstSubagentTranscript({ ctx: live.ctx }, {
      sessionId: 'root', childSessionId: 'child-1', limit: '2',
    })).rejects.toThrow('limit must be a positive integer')
  })

  it('reads nested descendants with their path/parent/depth and falls back to snapshotEvents', async () => {
    const events = [event('user/message', 0, { source: { kind: 'user' }, content: [{ type: 'text', text: 'nested' }] })]
    const session = {
      id: 'child-1', inheritedEventCount: 0, seq: events.length,
      readEvents: vi.fn(async () => { throw new Error('readEvents broken') }),
      snapshotEvents: vi.fn(() => events),
    }
    const ctx = fakeCtx({
      subagents: { listDescendants: async () => [descendantRow({
        parentId: 'parent-1', depth: 2, path: 'explorer/checker', name: 'explorer/checker', label: 'Nested task',
      })] },
      agents: { get: () => ({ id: 'child-1', status: 'running' }) },
      sessions: { get: () => session },
      sessionProjections: { getProjections: () => ({ values: {} }) },
    })
    const result = await readDstSubagentTranscript({ ctx }, { sessionId: 'root', childSessionId: 'child-1' })
    expect(session.snapshotEvents).toHaveBeenCalled()
    expect(result).toMatchObject({
      name: 'explorer/checker', path: 'explorer/checker', label: 'Nested task',
      parentId: 'parent-1', depth: 2, status: 'running', continuable: true,
    })
    expect(result.rows[0]).toMatchObject({ kind: 'user', text: 'nested' })
  })

  it('caps rows at 250, per-row text at 2 KiB, total text at 64 KiB and honors limit', async () => {
    const many = Array.from({ length: 300 }, (_, index) => event('user/message', index, {
      source: { kind: 'user' }, content: [{ type: 'text', text: `msg-${index}` }],
    }, 1000 + index))
    const manyCtx = liveContext({ events: many, session: liveSession(many) })
    const capped = await readDstSubagentTranscript({ ctx: manyCtx.ctx }, {
      sessionId: 'root', childSessionId: 'child-1',
    })
    expect(capped.eventCount).toBe(300)
    expect(capped.rows).toHaveLength(250)
    expect(capped.rows[0]).toMatchObject({ text: 'msg-50' })
    expect(capped.rows.at(-1)).toMatchObject({ text: 'msg-299' })
    expect(capped.truncated).toBe(true)

    const limited = await readDstSubagentTranscript({ ctx: manyCtx.ctx }, {
      sessionId: 'root', childSessionId: 'child-1', limit: 2,
    })
    expect(limited.rows.map(row => row.text)).toEqual(['msg-298', 'msg-299'])
    expect(limited.truncated).toBe(true)

    const longEvents = [event('user/message', 0, {
      source: { kind: 'user' }, content: [{ type: 'text', text: 'a'.repeat(5000) }],
    })]
    const long = await readDstSubagentTranscript({
      ctx: liveContext({ events: longEvents, session: liveSession(longEvents) }).ctx,
    }, { sessionId: 'root', childSessionId: 'child-1' })
    expect(Buffer.byteLength(long.rows[0]?.text ?? '', 'utf8')).toBeLessThanOrEqual(2048)
    expect(long.rows[0]?.text?.endsWith('…')).toBe(true)
    expect(long.truncated).toBe(true)

    const bigEvents = Array.from({ length: 120 }, (_, index) => event('user/message', index, {
      source: { kind: 'user' },
      content: [{ type: 'text', text: `${'x'.repeat(1488)}${String(index).padStart(4, '0')}` }],
    }))
    const big = await readDstSubagentTranscript({
      ctx: liveContext({ events: bigEvents, session: liveSession(bigEvents) }).ctx,
    }, { sessionId: 'root', childSessionId: 'child-1' })
    const totalBytes = big.rows.reduce((sum, row) => sum + Buffer.byteLength(row.text ?? '', 'utf8')
      + Buffer.byteLength(row.argsSummary ?? '', 'utf8'), 0)
    expect(totalBytes).toBeLessThanOrEqual(64 * 1024)
    expect(big.rows.at(-1)?.text?.endsWith('0119')).toBe(true)
    expect(big.rows.length).toBeLessThan(120)
    expect(big.truncated).toBe(true)
  })

  it('extracts identity from descriptor events, synthetic notices, assistant tool calls and notices', async () => {
    const events = [
      event('subagent/descriptor', 0, { version: 3, mode: 'one-shot', provider: 'fork', label: 'Descriptor label' }),
      event('user/message', 1, {
        source: { kind: 'goal', form: 'notice', summary: 'Goal round 1' },
        content: [{ type: 'text', text: 'Goal content' }],
      }),
      event('assistant/message', 2, {
        turn: 1, step: 1,
        message: { content: [
          { type: 'reasoning', text: 'hidden reasoning' },
          { type: 'tool-call', id: 'implicit-call', name: 'grep', arguments: '{"pattern":"x"}' },
        ] },
      }),
      event('tool/call', 3, { turn: 1, step: 1, callId: 'explicit-call', name: 'read', arguments: '{"path":"a"}' }),
      event('tool/result', 4, {
        turn: 1, step: 1,
        message: { toolCallId: 'implicit-call', content: [{ type: 'text', text: 'implicit result' }] },
      }),
      event('notice', 5, { message: 'background notice' }),
    ]
    const { ctx } = liveContext({ events, session: liveSession(events), row: descendantRow({
      mode: undefined, label: undefined, path: undefined, name: undefined,
    }), values: {} })
    const result = await readDstSubagentTranscript({ ctx }, { sessionId: 'root', childSessionId: 'child-1' })
    expect(result).toMatchObject({
      name: 'child-1', mode: 'one-shot', provider: 'fork', label: 'Descriptor label',
      continuable: false, canSteer: false,
    })
    expect(result.rows.map(row => row.kind)).toEqual([
      'notice', 'assistant', 'tool-call', 'tool-call', 'tool-result', 'notice',
    ])
    expect(result.rows[0]).toMatchObject({ kind: 'notice', text: 'Goal content' })
    expect(result.rows[1]).toMatchObject({ kind: 'assistant', text: 'hidden reasoning' })
    expect(result.rows[2]).toMatchObject({ kind: 'tool-call', tool: 'grep', callId: 'implicit-call' })
    expect(result.rows[2]?.argsSummary).toContain('x')
    expect(result.rows[4]).toMatchObject({ kind: 'tool-result', tool: 'grep', callId: 'implicit-call', ok: true })
    expect(result.rows[5]).toMatchObject({ kind: 'notice', text: 'background notice' })
  })
})

describe('dst/subagent-transcript wire registration', () => {
  it('registers the verb in DST_METHODS and isDstMethod', () => {
    expect(DST_METHODS).toContain('dst/subagent-transcript')
    expect(isDstMethod('dst/subagent-transcript')).toBe(true)
  })
})
