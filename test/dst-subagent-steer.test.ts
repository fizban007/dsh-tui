import { readFileSync } from 'node:fs'
import { describe, expect, it, vi } from 'vitest'
import {
  createDstBtwRunner,
  drainDstSubagentsForClose,
  DST_METHODS,
  isDstMethod,
  MAX_SUBAGENT_STEER_BYTES,
  steerDstSubagent,
} from '../src/bridge/dst.js'

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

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

function hostWith(options: {
  rows?: unknown[]
  list?: (...args: unknown[]) => unknown
  prompt?: (...args: unknown[]) => unknown
  sendMessage?: (...args: unknown[]) => unknown
  agents?: Record<string, any>
  subagentsExtra?: Record<string, unknown>
} = {}) {
  const listDescendants = options.list ?? vi.fn(async () => options.rows ?? [descendantRow()])
  const prompt = options.prompt === undefined ? vi.fn(async () => ({ messageId: 'msg-1' })) : vi.fn(options.prompt)
  const sendMessage = options.sendMessage === undefined ? undefined : vi.fn(options.sendMessage)
  const subagents: Record<string, any> = {
    listDescendants,
    prompt,
    ...(sendMessage === undefined ? {} : { sendMessage }),
    ...options.subagentsExtra,
  }
  const agents = options.agents ?? { get: vi.fn(() => ({ id: 'root', status: 'idle' })) }
  const ctx = fakeCtx({ subagents, agents })
  return { host: { ctx }, listDescendants, prompt, sendMessage, agents, subagents }
}

function hostWithFallback(options: {
  rows?: unknown[]
  sendMessage?: (...args: unknown[]) => unknown
  agents?: Record<string, any>
} = {}) {
  const listDescendants = vi.fn(async () => options.rows ?? [descendantRow()])
  const sendMessage = vi.fn(options.sendMessage ?? (async () => ({ messageId: 'fallback-msg' })))
  const subagents: Record<string, any> = { listDescendants, sendMessage }
  const agents = options.agents ?? { get: vi.fn(() => ({ id: 'root', status: 'idle' })) }
  const ctx = fakeCtx({ subagents, agents })
  return { host: { ctx }, listDescendants, sendMessage, agents, subagents }
}

describe('bridge dst/subagent-steer (src/bridge/dst.ts)', () => {
  it('sends a steer message through subagents.prompt with a fresh requestId and sanitized reply', async () => {
    const { host, listDescendants, prompt } = hostWith()
    const result = await steerDstSubagent(host, {
      sessionId: ' root ',
      childSessionId: ' child-1 ',
      text: '  focus on tests\n\tand report  ',
    })
    expect(listDescendants).toHaveBeenCalledTimes(1)
    expect(listDescendants.mock.calls[0]?.[0]).toBe('root')
    expect(listDescendants.mock.calls[0]?.[1]).toBeInstanceOf(AbortSignal)
    expect(prompt).toHaveBeenCalledTimes(1)
    const [payload, signal] = prompt.mock.calls[0]!
    expect(payload).toMatchObject({
      childSessionId: 'child-1',
      delivery: 'steer',
      content: [{ type: 'text', text: '  focus on tests\n\tand report  ' }],
    })
    expect((payload as any).requestId).toMatch(UUID_RE)
    expect(signal).toBeInstanceOf(AbortSignal)
    expect(result).toEqual({
      sessionId: 'root',
      childSessionId: 'child-1',
      delivery: 'steer',
      messageId: 'msg-1',
    })
  })

  it('accepts explicit queue delivery and rejects unknown delivery values', async () => {
    const queued = hostWith({ prompt: async () => ({ messageId: 'msg-q' }) })
    await expect(steerDstSubagent(queued.host, {
      sessionId: 'root', childSessionId: 'child-1', text: 'later', delivery: 'queue',
    })).resolves.toMatchObject({ delivery: 'queue', messageId: 'msg-q' })
    expect(queued.prompt.mock.calls[0]?.[0]).toMatchObject({ delivery: 'queue' })

    for (const bad of ['later', 'STEER', null, 1, {}]) {
      const { host, prompt } = hostWith()
      await expect(steerDstSubagent(host, {
        sessionId: 'root', childSessionId: 'child-1', text: 'hi', delivery: bad,
      })).rejects.toThrow(/delivery must be "steer" or "queue"/)
      expect(prompt).not.toHaveBeenCalled()
    }
  })

  it('strips terminal controls, OSC/CSI sequences and bidi while preserving newlines and tabs', async () => {
    const { host, prompt } = hostWith()
    const dirty = 'hello \u001b[31mred\u001b[0m \u009b32mgreen\u009b0m '
      + '\u001b]0;title\u0007\u202e\u0007\n\tline2\r\nline3\rline4'
    const result = await steerDstSubagent(host, {
      sessionId: 'root', childSessionId: 'child-1', text: dirty,
    })
    expect(result.delivery).toBe('steer')
    const sent = (prompt.mock.calls[0]?.[0] as any).content[0].text as string
    expect(sent).toContain('\n\tline2')
    expect(sent).toContain('line3\nline4')
    expect(sent).toContain('hello red green')
    expect(sent).not.toMatch(/[\u001b\u009b\u0007\u202e\u202c\r]/)
  })

  it('validates sessionId, childSessionId and text (non-string, NUL, empty, oversized)', async () => {
    const base = { sessionId: 'root', childSessionId: 'child-1', text: 'hi' }
    for (const [patch, pattern] of [
      [{ sessionId: undefined }, /sessionId must be a non-empty string/],
      [{ sessionId: '   ' }, /sessionId must be a non-empty string/],
      [{ childSessionId: undefined }, /childSessionId must be a non-empty string/],
      [{ childSessionId: '' }, /childSessionId must be a non-empty string/],
      [{ text: undefined }, /text must be a string/],
      [{ text: 42 }, /text must be a string/],
      [{ text: 'a\u0000b' }, /NUL/],
      [{ text: '   ' }, /text must not be empty/],
      [{ text: '\u001b[31m\u001b[0m\u202e\t ' }, /text must not be empty/],
      [{ text: 'a'.repeat(MAX_SUBAGENT_STEER_BYTES + 1) }, /exceeds 16384 UTF-8 bytes/],
      [{ text: 'é'.repeat(MAX_SUBAGENT_STEER_BYTES / 2 + 1) }, /exceeds 16384 UTF-8 bytes/],
    ] as Array<[Record<string, unknown>, RegExp]>) {
      const { host, listDescendants, prompt } = hostWith()
      await expect(steerDstSubagent(host, { ...base, ...patch })).rejects.toThrow(pattern)
      expect(listDescendants).not.toHaveBeenCalled()
      expect(prompt).not.toHaveBeenCalled()
    }
    // Exact 16 KiB (ASCII and multi-byte) is accepted.
    const ascii = hostWith()
    await expect(steerDstSubagent(ascii.host, {
      sessionId: 'root', childSessionId: 'child-1', text: 'a'.repeat(MAX_SUBAGENT_STEER_BYTES),
    })).resolves.toMatchObject({ delivery: 'steer' })
    const multi = hostWith()
    await expect(steerDstSubagent(multi.host, {
      sessionId: 'root', childSessionId: 'child-1', text: 'é'.repeat(MAX_SUBAGENT_STEER_BYTES / 2),
    })).resolves.toMatchObject({ delivery: 'steer' })
  })

  it('requires the subagents service functions it needs', async () => {
    const noList = { ctx: fakeCtx({ subagents: { prompt: vi.fn() }, agents: {} }) }
    await expect(steerDstSubagent(noList, {
      sessionId: 'root', childSessionId: 'child-1', text: 'hi',
    })).rejects.toThrow(/needs the subagents service with listDescendants/)
    const noSend = { ctx: fakeCtx({ subagents: { listDescendants: vi.fn(async () => [descendantRow()]) }, agents: {} }) }
    await expect(steerDstSubagent(noSend, {
      sessionId: 'root', childSessionId: 'child-1', text: 'hi',
    })).rejects.toThrow(/needs the subagents service with prompt or sendMessage/)
    const nonFn = hostWith({ subagentsExtra: { prompt: 'nope', sendMessage: undefined } })
    nonFn.subagents.prompt = 'nope'
    await expect(steerDstSubagent(nonFn.host, {
      sessionId: 'root', childSessionId: 'child-1', text: 'hi',
    })).rejects.toThrow(/needs the subagents service with prompt or sendMessage/)
  })

  it('proves ownership fail-closed and permits nested descendants', async () => {
    const nested = hostWith({
      rows: [descendantRow({ id: 'grandchild-1', parentId: 'child-mid', depth: 2, path: 'a/b' })],
    })
    await expect(steerDstSubagent(nested.host, {
      sessionId: 'root', childSessionId: 'grandchild-1', text: 'deep',
    })).resolves.toMatchObject({ childSessionId: 'grandchild-1' })
    expect(nested.prompt.mock.calls[0]?.[0]).toMatchObject({ childSessionId: 'grandchild-1' })

    const foreign = hostWith({ rows: [descendantRow({ id: 'other-child' })] })
    await expect(steerDstSubagent(foreign.host, {
      sessionId: 'root', childSessionId: 'child-1', text: 'hi',
    })).rejects.toThrow(/child-1 is not a descendant of session root/)
    expect(foreign.prompt).not.toHaveBeenCalled()

    const missingRoot = hostWith({ rows: [] })
    await expect(steerDstSubagent(missingRoot.host, {
      sessionId: 'missing-root', childSessionId: 'child-1', text: 'hi',
    })).rejects.toThrow(/child-1 is not a descendant of session missing-root/)
    expect(missingRoot.prompt).not.toHaveBeenCalled()

    const listFails = hostWith({ list: async () => { throw new Error('catalog offline') } })
    await expect(steerDstSubagent(listFails.host, {
      sessionId: 'root', childSessionId: 'child-1', text: 'hi',
    })).rejects.toThrow(/failed to list subagents: catalog offline/)
    expect(listFails.prompt).not.toHaveBeenCalled()
  })

  it('rejects diagnostic rows and every non-continuable mode', async () => {
    const diagnostic = hostWith({
      rows: [{ kind: 'diagnostic', id: 'diag-1', parentId: 'root', depth: 1, reason: 'corrupt', name: 'bad' }],
    })
    await expect(steerDstSubagent(diagnostic.host, {
      sessionId: 'root', childSessionId: 'diag-1', text: 'hi',
    })).rejects.toThrow(/diagnostic catalog entry \(corrupt\) and cannot receive messages/)
    expect(diagnostic.prompt).not.toHaveBeenCalled()

    for (const [mode, shown] of [
      ['external', 'external'],
      ['one-shot', 'one-shot'],
      ['unknown', 'unknown'],
      [undefined, 'unknown'],
    ] as Array<[string | undefined, string]>) {
      const { host, prompt } = hostWith({
        rows: [descendantRow(mode === undefined ? { mode: undefined } : { mode })],
      })
      await expect(steerDstSubagent(host, {
        sessionId: 'root', childSessionId: 'child-1', text: 'hi',
      })).rejects.toThrow(new RegExp(`not continuable \\(mode ${shown}\\)`))
      expect(prompt).not.toHaveBeenCalled()
    }
  })

  it('falls back to sendMessage with the live root agent when prompt is absent', async () => {
    const { host, sendMessage, agents } = hostWithFallback({
      sendMessage: async () => ({ messageId: 'fallback-1' }),
    })
    await expect(steerDstSubagent(host, {
      sessionId: 'root', childSessionId: 'child-1', text: 'queued', delivery: 'queue',
    })).resolves.toEqual({
      sessionId: 'root', childSessionId: 'child-1', delivery: 'queue', messageId: 'fallback-1',
    })
    expect(agents.get).toHaveBeenCalledWith('root')
    expect(sendMessage).toHaveBeenCalledTimes(1)
    const [rootAgent, childId, blocks, options] = sendMessage.mock.calls[0]!
    expect(rootAgent).toEqual({ id: 'root', status: 'idle' })
    expect(childId).toBe('child-1')
    expect(blocks).toEqual([{ type: 'text', text: 'queued' }])
    expect((options as any).signal).toBeInstanceOf(AbortSignal)

    // A dead or absent root agent never calls sendMessage.
    for (const agentsService of [
      { get: () => undefined },
      {},
      { get: () => { throw new Error('lookup failed') } },
    ]) {
      const dead = hostWithFallback({ agents: agentsService as any })
      await expect(steerDstSubagent(dead.host, {
        sessionId: 'root', childSessionId: 'child-1', text: 'hi',
      })).rejects.toThrow(/root session root is not live/)
      expect(dead.sendMessage).not.toHaveBeenCalled()
    }
  })

  it('prefers prompt when both prompt and sendMessage are mounted', async () => {
    let sendCalls = 0
    const { host, prompt } = hostWith({
      sendMessage: async () => { sendCalls += 1; return { messageId: 'wrong' } },
    })
    await expect(steerDstSubagent(host, {
      sessionId: 'root', childSessionId: 'child-1', text: 'hi',
    })).resolves.toMatchObject({ messageId: 'msg-1' })
    expect(prompt).toHaveBeenCalledTimes(1)
    expect(sendCalls).toBe(0)
  })

  it('redacts environment secrets and terminal escapes in RPC errors, and sanitizes messageId', async () => {
    const secret = 'steer-env-secret-987654'
    const envKey = 'DST_TUI_STEER_TEST_SECRET'
    const previous = process.env[envKey]
    process.env[envKey] = secret
    try {
      const list = hostWith({
        list: async () => { throw new Error(`boom ${secret} \u001b[31mred\u001b[0m`) },
      })
      await expect(steerDstSubagent(list.host, {
        sessionId: 'root', childSessionId: 'child-1', text: 'hi',
      })).rejects.toThrow(/failed to list subagents: boom \[redacted\] red/)

      const fails = hostWith({
        prompt: async () => { throw new Error(`prompt exploded ${secret}\u202e`) },
      })
      const error = await steerDstSubagent(fails.host, {
        sessionId: 'root', childSessionId: 'child-1', text: 'hi',
      }).catch(err => err as Error)
      expect(error.message).toContain('subagent steer failed:')
      expect(error.message).toContain('[redacted]')
      expect(error.message).not.toContain(secret)
      expect(error.message).not.toMatch(/[\u001b\u202e]/)
    } finally {
      if (previous === undefined) delete process.env[envKey]
      else process.env[envKey] = previous
    }

    const dirtyId = hostWith({
      prompt: async () => ({ messageId: '\u001b[31mmsg-1\u001b[0m\u202e\nnext' }),
    })
    await expect(steerDstSubagent(dirtyId.host, {
      sessionId: 'root', childSessionId: 'child-1', text: 'hi',
    })).resolves.toMatchObject({ messageId: 'msg-1 next' })

    const noId = hostWith({ prompt: async () => ({}) })
    const fallback = await steerDstSubagent(noId.host, {
      sessionId: 'root', childSessionId: 'child-1', text: 'hi',
    })
    expect(fallback.messageId).toMatch(UUID_RE)
    const noIdResponse = hostWith({ prompt: async () => undefined })
    const fallbackAgain = await steerDstSubagent(noIdResponse.host, {
      sessionId: 'root', childSessionId: 'child-1', text: 'hi',
    })
    expect(fallbackAgain.messageId).toMatch(UUID_RE)
  })

  it('dispatches through the DST runner and registers after transcript', async () => {
    expect(DST_METHODS).toContain('dst/subagent-steer')
    expect(DST_METHODS.indexOf('dst/subagent-steer'))
      .toBe(DST_METHODS.indexOf('dst/subagent-transcript') + 1)
    expect(isDstMethod('dst/subagent-steer')).toBe(true)
    const { host } = hostWith({ prompt: async () => ({ messageId: 'via-runner' }) })
    const runner = createDstBtwRunner({
      ctx: host.ctx,
      agentFor: async () => undefined,
      notify: () => {},
      dsh: {} as any,
    })
    await expect(runner.request('dst/subagent-steer', {
      sessionId: 'root', childSessionId: 'child-1', text: 'through runner',
    })).resolves.toMatchObject({ delivery: 'steer', messageId: 'via-runner' })
  })
})

describe('closeSession descendant drain (src/bridge/dst.ts + plugin.ts)', () => {
  it('drains descendants for a live root agent and swallows absent, dead or throwing services', async () => {
    const root = { id: 'root', status: 'idle' }
    const drainDescendants = vi.fn(async () => {})
    const agents = { get: vi.fn((id: string) => id === 'root' ? root : undefined) }
    await drainDstSubagentsForClose(fakeCtx({ subagents: { drainDescendants }, agents }), 'root')
    expect(drainDescendants).toHaveBeenCalledTimes(1)
    expect(drainDescendants).toHaveBeenCalledWith([root])

    // No drainDescendants, no live agent, no session id, or no agents service: harmless no-ops.
    await drainDstSubagentsForClose(fakeCtx({ agents }), 'root')
    await drainDstSubagentsForClose(fakeCtx({ subagents: { drainDescendants }, agents: { get: () => undefined } }), 'other')
    await drainDstSubagentsForClose(fakeCtx({ subagents: { drainDescendants }, agents: {} }), 'root')
    await drainDstSubagentsForClose(fakeCtx({ subagents: { drainDescendants }, agents }), '')
    expect(drainDescendants).toHaveBeenCalledTimes(1)

    // Throwing drain and throwing agent lookup are swallowed.
    const throwingDrain = vi.fn(async () => { throw new Error('drain boom') })
    await expect(drainDstSubagentsForClose(
      fakeCtx({ subagents: { drainDescendants: throwingDrain }, agents: { get: () => root } }), 'root',
    )).resolves.toBeUndefined()
    expect(throwingDrain).toHaveBeenCalledTimes(1)
    await expect(drainDstSubagentsForClose(
      fakeCtx({
        subagents: { drainDescendants },
        agents: { get: () => { throw new Error('lookup boom') } },
      }), 'root',
    )).resolves.toBeUndefined()
    await expect(drainDstSubagentsForClose({
      get: () => { throw new Error('service boom') },
    }, 'root')).resolves.toBeUndefined()

    // A rejected/delayed drain still resolves only once the host drain settles.
    let resolveDrain: (() => void) | undefined
    const deferred = vi.fn(() => new Promise<void>(resolve => { resolveDrain = resolve }))
    const pending = drainDstSubagentsForClose(
      fakeCtx({ subagents: { drainDescendants: deferred }, agents: { get: () => root } }), 'root',
    )
    expect(deferred).toHaveBeenCalledTimes(1)
    resolveDrain?.()
    await expect(pending).resolves.toBeUndefined()
  })

  it('awaits the best-effort drain in BridgeServer.closeSession before dropping/disposing the record', () => {
    const source = readFileSync(new URL('../src/bridge/plugin.ts', import.meta.url), 'utf8')
    const start = source.indexOf('private async closeSession')
    const end = source.indexOf('private async listSessions', start)
    expect(start).toBeGreaterThan(0)
    expect(end).toBeGreaterThan(start)
    const closeSession = source.slice(start, end)
    const drainIndex = closeSession.indexOf('await drainDstSubagentsForClose(this.ctxRef, sessionId)')
    expect(drainIndex).toBeGreaterThan(closeSession.indexOf('clearFlareSessionState'))
    expect(closeSession).toContain('try {')
    expect(closeSession.slice(drainIndex)).toContain('catch { /* descendant drain is best-effort')
    expect(drainIndex).toBeLessThan(closeSession.indexOf('sessions.delete(sessionId)'))
    expect(closeSession.indexOf('sessions.delete(sessionId)'))
      .toBeLessThan(closeSession.indexOf('record.handle.dispose()'))
  })
})
