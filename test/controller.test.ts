import { describe, expect, it } from 'vitest'
import { SessionController } from '../src/ui/controller.js'
import type { Connection } from '../src/dsh/connection.js'

function fakeConnection(): { connection: Connection; notify: (method: string, params: unknown) => void; request: (method: string, params: unknown) => Promise<unknown>; answer: (params: unknown) => Promise<unknown> } {
  let onNotification: (method: string, params: unknown) => void = () => {}
  let onRequest: (method: string, params: unknown) => Promise<unknown> = async () => ({})
  const requests: Array<[string, unknown]> = []
  const connection = {
    route: { provider: 'flare', model: 'local-model' },
    capabilities: {},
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
    await controller.submit('hi')
    expect(controller.getSnapshot().items[0]).toMatchObject({ kind: 'user', text: 'hi' })
    notify('session.status', { sessionId, status: 'running' })
    notify('dsh-tui/stream', { sessionId, chunk: { type: 'reasoning-delta', text: 'think' } })
    notify('dsh-tui/stream', { sessionId, chunk: { type: 'text-delta', text: 'hel' } })
    notify('dsh-tui/stream', { sessionId, chunk: { type: 'text-delta', text: 'lo' } })
    expect(controller.getSnapshot().live).toMatchObject({ reasoning: 'think', text: 'hello' })
    notify('session.event', { sessionId, event: { type: 'assistant/message', data: { message: { content: [{ type: 'reasoning', text: 'think' }, { type: 'text', text: 'hello' }] }, usage: { inputTokens: 5, outputTokens: 2 } } } })
    const state = controller.getSnapshot()
    expect(state.live).toEqual({ reasoning: '', text: '', tools: {} })
    expect(state.items.map(item => item.kind)).toEqual(['user', 'reasoning', 'assistant'])
    expect(state.usage).toEqual({ inputTokens: 5, outputTokens: 2 })
    notify('session.status', { sessionId, status: 'idle' })
    expect(controller.getSnapshot().status).toBe('idle')
  })

  it('tracks tool calls and results', async () => {
    const { connection, notify } = fakeConnection()
    const controller = new SessionController(connection)
    const sessionId = controller.getSnapshot().sessionId
    notify('session.event', { sessionId, event: { type: 'tool/call', data: { callId: 'c1', name: 'bash', arguments: '{"command":"ls"}' } } })
    notify('session.event', { sessionId, event: { type: 'tool/result', data: { message: { toolCallId: 'c1', content: [{ type: 'text', text: 'file.txt' }] } } } })
    const tool = controller.getSnapshot().items.find(item => item.kind === 'tool')
    expect(tool).toMatchObject({ callId: 'c1', name: 'bash', status: 'ok', output: 'file.txt' })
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
