import { describe, expect, it } from 'vitest'
import { SessionController } from '../src/ui/controller.js'
import type { Connection } from '../src/dsh/connection.js'

function fakeConnection(): { connection: Connection; notify: (method: string, params: unknown) => void; request: (method: string, params: unknown) => Promise<unknown>; answer: (params: unknown) => Promise<unknown> } {
  let onNotification: (method: string, params: unknown) => void = () => {}
  let onRequest: (method: string, params: unknown) => Promise<unknown> = async () => ({})
  const requests: Array<[string, unknown]> = []
  const connection = {
    target: { name: 'flare', profile: 'flare', cwd: '/tmp', dshHome: '/tmp/.dsh', patches: [], env: {} },
    route: { provider: 'flare', model: 'local-model' },
    capabilities: {},
    diagnostics: () => [],
    client: {
      onNotification(handler: (method: string, params: unknown) => void) { onNotification = handler },
      onRequest(handler: (method: string, params: unknown) => Promise<unknown>) { onRequest = handler },
      request(method: string, params: unknown) { requests.push([method, params]); return Promise.resolve({}) },
    },
  } as unknown as Connection
  return {
    connection,
    notify: (method, params) => onNotification(method, params),
    request: (method, params) => onRequest(method, params),
    answer: params => onRequest(params),
  }
}

describe('SessionController', () => {
  it('turns a prompt and stream deltas into transcript items', async () => {
    const { connection, notify } = fakeConnection()
    const controller = new SessionController(connection)
    const sessionId = controller.getSnapshot().sessionId
    expect(controller.getSnapshot().items[0]).toMatchObject({ kind: 'banner', target: 'flare', profile: 'flare', model: 'local-model', provider: 'flare' })
    expect(controller.getSnapshot().target).toBe('flare')
    await controller.submit('hi')
    expect(controller.getSnapshot().items.find(item => item.kind === 'user')).toMatchObject({ kind: 'user', text: 'hi' })
    notify('session.status', { sessionId, status: 'running' })
    notify('dsh-tui/stream', { sessionId, chunk: { type: 'reasoning-delta', text: 'think' } })
    notify('dsh-tui/stream', { sessionId, chunk: { type: 'text-delta', text: 'hel' } })
    notify('dsh-tui/stream', { sessionId, chunk: { type: 'text-delta', text: 'lo' } })
    expect(controller.getSnapshot().live).toMatchObject({ reasoning: 'think', text: 'hello' })
    notify('session.event', { sessionId, event: { type: 'assistant/message', data: { message: { content: [{ type: 'reasoning', text: 'think' }, { type: 'text', text: 'hello' }] }, usage: { inputTokens: 5, outputTokens: 2 } } } })
    const state = controller.getSnapshot()
    expect(state.live).toEqual({ reasoning: '', text: '', tools: {} })
    expect(state.items.filter(item => item.kind !== 'banner').map(item => item.kind)).toEqual(['user', 'reasoning', 'assistant'])
    expect(state.usage).toEqual({ inputTokens: 5, outputTokens: 2 })
    controller.setThinking('off')
    expect(controller.getSnapshot().thinking).toBe('off')
    notify('session.status', { sessionId, status: 'idle' })
    expect(controller.getSnapshot().status).toBe('idle')
  })

  it('appends tool calls and results with diffs', async () => {
    const { connection, notify } = fakeConnection()
    const controller = new SessionController(connection)
    const sessionId = controller.getSnapshot().sessionId
    notify('session.event', { sessionId, event: { type: 'tool/call', data: { callId: 'c1', name: 'bash', arguments: '{"command":"ls"}' } } })
    notify('session.event', { sessionId, event: { type: 'tool/result', data: { message: { toolCallId: 'c1', content: [{ type: 'text', text: 'file.txt' }] } } } })
    const items = controller.getSnapshot().items.filter(item => item.kind !== 'banner')
    expect(items.map(item => item.kind)).toEqual(['tool-call', 'tool-result'])
    expect(items[1]).toMatchObject({ callId: 'c1', name: 'bash', status: 'ok', output: 'file.txt' })
    notify('session.event', { sessionId, event: { type: 'tool/call', data: { callId: 'c2', name: 'edit', arguments: '{"file_path":"a.txt"}' } } })
    notify('session.event', { sessionId, event: { type: 'tool/result', data: { message: { toolCallId: 'c2', content: [{ type: 'text', text: 'Updated file' }] }, meta: { diffs: [{ path: '/tmp/a.txt', oldText: 'a', newText: 'b' }] } } } })
    const edited = controller.getSnapshot().items.find(item => item.kind === 'tool-result' && item.callId === 'c2')
    expect(edited).toMatchObject({ name: 'edit', status: 'ok', diffs: [{ path: '/tmp/a.txt', oldText: 'a', newText: 'b' }] })
  })

  it('closes a turn with a turn-end item and starts a new session on /new', async () => {
    const { connection, notify } = fakeConnection()
    const controller = new SessionController(connection)
    const sessionId = controller.getSnapshot().sessionId
    notify('session.status', { sessionId, status: 'running' })
    notify('session.event', { sessionId, event: { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } } })
    const end = controller.getSnapshot().items.find(item => item.kind === 'turn-end')
    expect(end).toMatchObject({ kind: 'turn-end', outcome: 'completed' })
    notify('session.status', { sessionId, status: 'idle' })
    await controller.newSession()
    const fresh = controller.getSnapshot()
    expect(fresh.sessionId).not.toBe(sessionId)
    expect(fresh.items.map(item => item.kind)).toEqual(['banner', 'info'])
  })

  it('computes tokens per second from a step timing and usage', () => {
    const { connection, notify } = fakeConnection()
    const controller = new SessionController(connection)
    const sessionId = controller.getSnapshot().sessionId
    notify('session.event', { sessionId, event: { type: 'step/start', time: 1000, data: { turn: 1, step: 1 } } })
    notify('session.event', { sessionId, event: { type: 'assistant/message', time: 3000, data: { message: { content: [{ type: 'text', text: 'hi' }] }, usage: { inputTokens: 10, outputTokens: 100 } } } })
    expect(controller.getSnapshot().tokensPerSec).toBeCloseTo(50)
  })

  it('tracks stream time and chars per model step so tool waits do not dilute the rate', () => {
    const { connection, notify } = fakeConnection()
    const controller = new SessionController(connection)
    const sessionId = controller.getSnapshot().sessionId
    notify('session.status', { sessionId, status: 'running' })
    notify('session.event', { sessionId, event: { type: 'step/start', time: 1000, data: { turn: 1, step: 1 } } })
    notify('dsh-tui/stream', { sessionId, chunk: { type: 'text-delta', text: 'a'.repeat(40) } })
    let state = controller.getSnapshot()
    expect(state.streamStartedAt).toEqual(expect.any(Number))
    expect(state.stepChars).toBe(40)
    notify('dsh-tui/stream', { sessionId, chunk: { type: 'finish' } })
    state = controller.getSnapshot()
    expect(state.streamStartedAt).toBeUndefined()
    expect(state.stepChars).toBe(0)
    notify('session.event', { sessionId, event: { type: 'assistant/message', time: 3000, data: { message: { content: [{ type: 'text', text: 'a'.repeat(40) }] }, usage: { inputTokens: 10, outputTokens: 100 } } } })
    notify('session.event', { sessionId, event: { type: 'tool/call', data: { callId: 't1', name: 'bash', arguments: '{"command":"sleep 5"}' } } })
    state = controller.getSnapshot()
    expect(state.tokensPerSec).toBeCloseTo(50)
    expect(state.streamStartedAt).toBeUndefined()
    // the next step counts its own chars, while the turn total keeps accumulating
    notify('dsh-tui/stream', { sessionId, chunk: { type: 'reasoning-delta', text: 'b'.repeat(20) } })
    state = controller.getSnapshot()
    expect(state.stepChars).toBe(20)
    expect(state.streamChars).toBe(60)
  })

  it('counts prompt tokens as input + cached in /status rows', () => {
    const { connection, notify } = fakeConnection()
    const controller = new SessionController(connection)
    const sessionId = controller.getSnapshot().sessionId
    notify('session.event', { sessionId, event: { type: 'assistant/message', time: 2000, data: { message: { content: [{ type: 'text', text: 'hi' }] }, usage: { inputTokens: 2_000, outputTokens: 40, cacheReadTokens: 98_000, totalTokens: 100_040 } } } })
    const rows = Object.fromEntries(controller.statusRows())
    expect(rows.Context).toContain('100,000 tokens')
    expect(rows.Tokens).toContain('in 100,000 (98% cached)')
  })

  it('asks for approval and resolves with the chosen outcome', async () => {
    const { connection, request } = fakeConnection()
    const controller = new SessionController(connection)
    const pending = request('approval/request', { toolName: 'bash', reason: 'run a command' })
    expect(controller.getSnapshot().pendingApproval?.toolName).toBe('bash')
    controller.answerApproval('allowed-once')
    await expect(pending).resolves.toEqual({ outcome: 'allowed-once' })
    expect(controller.getSnapshot().pendingApproval).toBeUndefined()
  })
})
