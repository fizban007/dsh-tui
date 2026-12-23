import { PassThrough } from 'node:stream'
import { describe, expect, it } from 'vitest'
import { JsonRpcClient, RpcError } from '../src/protocol/client.js'

function connected(): { client: JsonRpcClient; fromServer: PassThrough; toServer: PassThrough } {
  const fromServer = new PassThrough()
  const toServer = new PassThrough()
  const client = new JsonRpcClient(fromServer, toServer)
  client.start()
  return { client, fromServer, toServer }
}

describe('JsonRpcClient', () => {
  it('correlates responses and emits notifications', async () => {
    const { client, fromServer, toServer } = connected()
    const notifications: Array<[string, unknown]> = []
    client.onNotification((method, params) => { notifications.push([method, params]) })
    const pending = client.request('session/query', { a: 1 })
    const raw: string[] = []
    toServer.on('data', chunk => raw.push(String(chunk)))
    await new Promise(resolve => setTimeout(resolve, 1))
    const sent = JSON.parse(raw.join('').trim()) as { id: number; method: string; params: unknown }
    expect(sent).toMatchObject({ method: 'session/query', params: { a: 1 } })
    fromServer.write(JSON.stringify({ jsonrpc: '2.0', method: 'session.status', params: { status: 'running' } }) + '\n')
    fromServer.write(JSON.stringify({ jsonrpc: '2.0', id: sent.id, result: { ok: true } }) + '\n')
    await expect(pending).resolves.toEqual({ ok: true })
    expect(notifications).toEqual([['session.status', { status: 'running' }]])
  })

  it('maps error responses to RpcError and ignores malformed lines', async () => {
    const { client, fromServer, toServer } = connected()
    const pending = client.request('thing')
    const sent: string[] = []
    toServer.on('data', chunk => sent.push(String(chunk)))
    await new Promise(resolve => setTimeout(resolve, 1))
    fromServer.write('not json\n')
    const id = (JSON.parse(sent.join('').trim()) as { id: number }).id
    fromServer.write(JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32603, message: 'boom' } }) + '\n')
    await expect(pending).rejects.toBeInstanceOf(RpcError)
    await expect(pending).rejects.toMatchObject({ code: -32603, message: 'boom' })
  })

  it('reports malformed protocol lines to the protocol error handler', async () => {
    const { client, fromServer } = connected()
    const bad: string[] = []
    client.onProtocolError(line => { bad.push(line) })
    fromServer.write('not json\n')
    fromServer.write('42\n')
    await new Promise(resolve => setTimeout(resolve, 5))
    expect(bad).toEqual(['not json', '42'])
  })

  it('answers server requests and reports handler failures', async () => {
    const { client, fromServer, toServer } = connected()
    client.onRequest(async (method) => {
      if (method === 'approval/request') return { outcome: 'allowed-once' }
      throw new Error('nope')
    })
    const written: string[] = []
    toServer.on('data', chunk => written.push(String(chunk)))
    fromServer.write(JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'approval/request', params: { toolName: 'bash' } }) + '\n')
    await new Promise(resolve => setTimeout(resolve, 5))
    expect(JSON.parse(written[0] ?? '{}')).toEqual({ jsonrpc: '2.0', id: 7, result: { outcome: 'allowed-once' } })
    fromServer.write(JSON.stringify({ jsonrpc: '2.0', id: 8, method: 'other' }) + '\n')
    await new Promise(resolve => setTimeout(resolve, 5))
    expect(JSON.parse(written[1] ?? '{}')).toMatchObject({ id: 8, error: { code: -32603, message: 'nope' } })
  })
})
