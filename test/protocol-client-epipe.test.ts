import { spawn } from 'node:child_process'
import { PassThrough } from 'node:stream'
import { describe, expect, it } from 'vitest'
import { JsonRpcClient } from '../src/protocol/client.js'

/**
 * B06 — a child that closes its stdin must not crash the client.
 *
 * Writing to a pipe whose read end is gone fails as an asynchronous `error` event on the
 * writable (`EPIPE`), not as a throw from `write()`. The old client caught only synchronous
 * throws, so `write()` looked fine and Node terminated on the unhandled `error` event —
 * even when the request itself had a rejection handler. The client now subscribes to
 * writable errors before the first write and funnels them through its own failure path, so
 * every pending request rejects and the process survives.
 */

/** Wait for the child to announce readiness on its stdout. */
function waitForReady(child: ReturnType<typeof spawn>): Promise<void> {
  return new Promise((resolve, reject) => {
    let seen = ''
    const onData = (chunk: Buffer | string): void => {
      seen += String(chunk)
      if (!seen.includes('ready')) return
      child.stdout?.off('data', onData)
      resolve()
    }
    child.stdout?.on('data', onData)
    child.once('error', reject)
  })
}

describe('JsonRpcClient writable errors (B06)', () => {
  it('rejects pending requests when a real child closes stdin instead of dying on EPIPE', async () => {
    // A real child that closes its stdin (fd 0, the read end of the parent's writable
    // pipe), announces readiness on stdout and stays alive: the parent's next write gets
    // EPIPE while the child is still running, exactly the shutdown race the review hit.
    const script = [
      "const fs = require('node:fs');",
      'try { fs.closeSync(0) } catch {}',
      "process.stdout.write('ready\\n');",
      'setTimeout(() => {}, 10_000);',
    ].join(' ')
    const child = spawn(process.execPath, ['-e', script], { stdio: ['pipe', 'pipe', 'pipe'] })
    const uncaught: Error[] = []
    const onUncaught = (error: Error): void => { uncaught.push(error) }
    process.on('uncaughtException', onUncaught)
    try {
      await waitForReady(child)
      const client = new JsonRpcClient(child.stdout!, child.stdin!)
      client.start()
      // Give the child a moment to actually close its read end after readiness.
      await new Promise(resolve => setTimeout(resolve, 50))

      const first = client.request('shutdown', {})
      // A rejection handler installed up front, as `connection.close()` does — the crash
      // happened even with one, because the throw was never part of the promise chain.
      const handled = client.request('ping', {}).catch((error: Error) => error)
      const rejected = await first.then(
        () => undefined,
        (error: Error) => error,
      )
      expect(rejected, 'the request must reject').toBeInstanceOf(Error)
      const code = (rejected as Error & { code?: string }).code
      expect(code === 'EPIPE' || /EPIPE|connection closed/.test((rejected as Error).message)).toBe(true)
      // The second pending request fails through the same path (never left hanging).
      const second = await handled
      expect(second).toBeInstanceOf(Error)

      // The failure is latched: a later request rejects without writing again, and a
      // notification is a quiet no-op.
      const later = await client.request('ping', {}).then(
        () => undefined,
        (error: Error) => error,
      )
      expect(later).toBeInstanceOf(Error)
      expect(() => { client.notify('session.event', {}) }).not.toThrow()

      // Node survived: no unhandled `error` event reached the process, and the child was
      // still alive the whole time (the EPIPE came from its closed stdin, not its exit).
      await new Promise(resolve => setTimeout(resolve, 50))
      expect(uncaught).toEqual([])
      expect(child.exitCode).toBeNull()
    } finally {
      process.off('uncaughtException', onUncaught)
      child.kill('SIGKILL')
    }
  }, 20_000)

  it('funnels a writable error emitted before start() into the pending request failure', async () => {
    const fromServer = new PassThrough()
    const toServer = new PassThrough()
    // No start() call: the writable subscription has to exist from construction, because
    // the first write can already hit a closed pipe.
    const client = new JsonRpcClient(fromServer, toServer)
    const uncaught: Error[] = []
    const onUncaught = (error: Error): void => { uncaught.push(error) }
    process.on('uncaughtException', onUncaught)
    try {
      const pending = client.request('session/query', { contentBlocks: [] })
      const pipeError = Object.assign(new Error('write EPIPE'), { code: 'EPIPE' })
      // The asynchronous error a dead child stdin delivers after `write()` returned.
      toServer.emit('error', pipeError)
      await expect(pending).rejects.toBe(pipeError)
      await expect(client.request('ping')).rejects.toBe(pipeError)
      await new Promise(resolve => setTimeout(resolve, 20))
      expect(uncaught).toEqual([])
    } finally {
      process.off('uncaughtException', onUncaught)
    }
  })

  it('fails fast without writing when the writable is already destroyed', async () => {
    const fromServer = new PassThrough()
    const toServer = new PassThrough()
    const client = new JsonRpcClient(fromServer, toServer)
    let writes = 0
    toServer.on('data', () => { writes += 1 })
    toServer.destroy()
    const rejected = await client.request('ping').then(
      () => undefined,
      (error: Error) => error,
    )
    expect(rejected).toBeInstanceOf(Error)
    expect((rejected as Error).message).toContain('connection closed')
    expect(writes).toBe(0)
  })
})
