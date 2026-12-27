import { createConnection } from 'node:net'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { once } from 'node:events'
import { startSocketServer } from '../src/socket-server.js'

export function makeTempDir(prefix = 'dsh-emacs-test-') {
  return mkdtempSync(join(tmpdir(), prefix))
}

export function removeTempDir(path) {
  rmSync(path, { recursive: true, force: true })
}

export const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms))

export async function waitFor(check, label = 'condition', timeoutMs = 3000) {
  const start = Date.now()
  for (;;) {
    const value = await check()
    if (value) return value
    if (Date.now() - start > timeoutMs) throw new Error(`timed out waiting for ${label}`)
    await sleep(10)
  }
}

export function defaultInstance(socketPath, overrides = {}) {
  return {
    version: 1,
    socket: socketPath,
    pid: 4321,
    dshPid: 8765,
    profile: 'dsh-tui',
    cwd: '/canonical/work',
    tty: '/dev/pts/9',
    startedAt: '2026-12-27T12:00:00.000Z',
    ...overrides,
  }
}

export async function startTestServer({ tuiControl, instance = {}, serverOptions = {} } = {}) {
  const dir = makeTempDir('dsh-emacs-server-')
  const socketPath = join(dir, 'instance.sock')
  const resolvedInstance = defaultInstance(socketPath, instance)
  const server = await startSocketServer({
    socketPath,
    context: { tuiControl, instance: resolvedInstance },
    ...serverOptions,
  })
  return {
    dir,
    socketPath,
    server,
    instance: resolvedInstance,
    async close() {
      await server.close()
      removeTempDir(dir)
    },
  }
}

export function fakeTuiControl(overrides = {}) {
  const calls = { status: [], insert: [] }
  const control = {
    clientInfo: { pid: 4321, profile: 'dsh-tui', tty: '/dev/pts/9' },
    async status(signal) {
      calls.status.push({ signal })
      return {
        ok: true,
        state: 'idle',
        busy: false,
        sessionId: 'session-1',
        cwd: '/canonical/work',
        profile: 'dsh-tui',
        draftLength: 0,
      }
    },
    async insert(request, signal) {
      calls.insert.push({ request, signal })
      return {
        ok: true,
        applied: request.mode === 'append' ? 'appended' : request.mode === 'replace' ? 'replaced' : 'inserted',
        submitted: request.submit === true,
        queued: request.queue === true,
        draftLength: request.text.length,
      }
    },
    ...overrides,
  }
  return { control, calls }
}

/**
 * Minimal NDJSON test client: line queue, timeout-aware waiting, and explicit
 * close/end observation so teardown and timeout tests never hang.
 */
export async function connectClient(socketPath, options = {}) {
  const socket = createConnection({ path: socketPath })
  await once(socket, 'connect')
  const defaultTimeout = options.timeoutMs ?? 2500
  const rawLines = []
  const lineWaiters = []
  const endWaiters = []
  let buffer = ''
  let ended = false
  let terminalError

  const settleTerminal = (error) => {
    if (ended) return
    ended = true
    terminalError = error
    for (const waiter of lineWaiters.splice(0)) waiter.reject(error ?? new Error('socket ended'))
    for (const waiter of endWaiters.splice(0)) waiter.resolve()
  }

  socket.on('data', chunk => {
    buffer += chunk.toString('utf8')
    let newlineIndex
    while ((newlineIndex = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0, newlineIndex)
      buffer = buffer.slice(newlineIndex + 1)
      if (lineWaiters.length > 0) lineWaiters.shift().resolve(line)
      else rawLines.push(line)
    }
  })
  socket.on('end', () => settleTerminal())
  socket.on('close', () => settleTerminal())
  socket.on('error', (error) => {
    if (!ended) settleTerminal(error)
  })

  const client = {
    socket,
    sendRaw(text) {
      socket.write(text)
    },
    sendJson(value) {
      socket.write(`${JSON.stringify(value)}\n`)
    },
    nextLineRaw(timeoutMs = defaultTimeout) {
      if (rawLines.length > 0) return Promise.resolve(rawLines.shift())
      if (ended) return Promise.reject(terminalError ?? new Error('socket ended'))
      return new Promise((resolve, reject) => {
        let timer
        const waiter = {
          resolve(line) {
            clearTimeout(timer)
            resolve(line)
          },
          reject(error) {
            clearTimeout(timer)
            reject(error)
          },
        }
        timer = setTimeout(() => {
          const index = lineWaiters.indexOf(waiter)
          if (index >= 0) lineWaiters.splice(index, 1)
          reject(new Error('timed out waiting for response line'))
        }, timeoutMs)
        timer.unref?.()
        lineWaiters.push(waiter)
      })
    },
    async nextLine(timeoutMs = defaultTimeout) {
      const raw = await client.nextLineRaw(timeoutMs)
      return JSON.parse(raw)
    },
    waitForEnd(timeoutMs = defaultTimeout) {
      if (ended) return Promise.resolve()
      return new Promise((resolve, reject) => {
        let timer
        const waiter = {
          resolve() {
            clearTimeout(timer)
            resolve()
          },
          reject(error) {
            clearTimeout(timer)
            reject(error)
          },
        }
        timer = setTimeout(() => {
          const index = endWaiters.indexOf(waiter)
          if (index >= 0) endWaiters.splice(index, 1)
          reject(new Error('timed out waiting for socket end'))
        }, timeoutMs)
        timer.unref?.()
        endWaiters.push(waiter)
      })
    },
    close() {
      if (!socket.destroyed) socket.destroy()
    },
  }
  return client
}
