import assert from 'node:assert/strict'
import { existsSync, mkdirSync, statSync, symlinkSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, it } from 'node:test'
import { MAX_LINE_BYTES, MAX_TEXT_BYTES } from '../src/protocol.js'
import {
  connectClient,
  fakeTuiControl,
  makeTempDir,
  removeTempDir,
  sleep,
  startTestServer,
} from './helpers.mjs'

const servers = []
const clients = []
const scratch = []

async function startServer(options) {
  const server = await startTestServer(options)
  servers.push(server)
  return server
}

async function connect(socketPath, options) {
  const client = await connectClient(socketPath, options)
  clients.push(client)
  return client
}

function scratchDir() {
  const dir = makeTempDir('dsh-emacs-cwd-')
  scratch.push(dir)
  return dir
}

afterEach(async () => {
  for (const client of clients.splice(0)) client.close()
  for (const server of servers.splice(0)) {
    try {
      await server.close()
    } catch {
      try { removeTempDir(server.dir) } catch { /* best effort */ }
    }
  }
  for (const dir of scratch.splice(0)) removeTempDir(dir)
})

describe('socket server status and ping', () => {
  it('answers ping and merges canonical live status with instance facts', async () => {
    const root = scratchDir()
    const realCwd = join(root, 'real-cwd')
    mkdirSync(realCwd)
    const cwdLink = join(root, 'cwd-link')
    symlinkSync(realCwd, cwdLink, 'dir')

    let live = {
      ok: true,
      state: 'busy',
      busy: true,
      modalKind: 'approval',
      sessionId: 'session-1',
      title: 'Ship Emacs bridge',
      cwd: cwdLink,
      profile: 'dsh-tui',
      draftLength: 12,
    }
    const { control, calls } = fakeTuiControl({
      async status(signal) {
        calls.status.push({ signal })
        return live
      },
    })
    const server = await startServer({
      tuiControl: control,
      instance: { pid: 111, dshPid: 222, profile: 'dsh-tui', cwd: join(root, 'initial'), tty: '/dev/pts/7' },
    })
    assert.equal(statSync(server.socketPath).mode & 0o777, 0o600)
    const client = await connect(server.socketPath)

    client.sendJson({ op: 'ping' })
    assert.deepEqual(await client.nextLine(), { ok: true, version: 1, pid: 111, dshPid: 222 })

    client.sendJson({ id: 'p1', op: 'ping' })
    assert.deepEqual(await client.nextLine(), { ok: true, version: 1, pid: 111, dshPid: 222, id: 'p1' })

    client.sendJson({ id: 5, op: 'status' })
    assert.deepEqual(await client.nextLine(), {
      ok: true,
      version: 1,
      pid: 111,
      dshPid: 222,
      tty: '/dev/pts/7',
      profile: 'dsh-tui',
      cwd: realCwd,
      sessionId: 'session-1',
      title: 'Ship Emacs bridge',
      state: 'busy',
      busy: true,
      blocker: 'approval',
      draftLength: 12,
      id: 5,
    })
    assert.equal(calls.status.length, 1)
    assert.ok(calls.status[0].signal instanceof AbortSignal)

    live = {
      ok: true,
      state: 'idle',
      busy: false,
      cwd: realCwd,
      profile: 'dsh-tui',
      draftLength: 0,
    }
    client.sendJson({ op: 'status' })
    const idle = await client.nextLine()
    assert.deepEqual(idle, {
      ok: true,
      version: 1,
      pid: 111,
      dshPid: 222,
      tty: '/dev/pts/7',
      profile: 'dsh-tui',
      cwd: realCwd,
      state: 'idle',
      busy: false,
      blocker: null,
      draftLength: 0,
    })
    assert.equal(Object.hasOwn(idle, 'title'), false)
    assert.equal(Object.hasOwn(idle, 'sessionId'), false)
  })

  it('maps status refusals to stable codes', async () => {
    const { control } = fakeTuiControl({
      async status() {
        return { ok: false, reason: 'ui-not-ready', detail: 'app unmounted' }
      },
    })
    const server = await startServer({ tuiControl: control })
    const client = await connect(server.socketPath)
    client.sendJson({ id: 's', op: 'status' })
    assert.deepEqual(await client.nextLine(), {
      ok: false,
      code: 'not-ready',
      error: 'app unmounted',
      id: 's',
    })
  })
})

describe('socket server insert operations', () => {
  it('forwards normalized insert/append/replace/submit/queue payloads and reports busy reason', async () => {
    const requests = []
    const { control } = fakeTuiControl({
      async insert(request, signal) {
        requests.push({ request, signal })
        if (request.text === 'busy') {
          return { ok: true, applied: 'queued', submitted: false, queued: true, draftLength: 4, reason: 'busy' }
        }
        return {
          ok: true,
          applied: request.mode === 'append' ? 'appended' : request.mode === 'replace' ? 'replaced' : 'inserted',
          submitted: request.submit === true,
          queued: request.queue === true,
          draftLength: request.text.length,
        }
      },
    })
    const server = await startServer({ tuiControl: control })
    const client = await connect(server.socketPath)

    client.sendJson({ id: 'i1', op: 'insert', text: 'hello' })
    assert.deepEqual(await client.nextLine(), {
      ok: true,
      applied: 'inserted',
      submitted: false,
      queued: false,
      draftLength: 5,
      id: 'i1',
    })

    client.sendJson({
      id: 2,
      op: 'insert',
      text: 'line1\r\nline2\rline3',
      mode: 'append',
      submit: true,
      queue: false,
      force: true,
    })
    assert.deepEqual(await client.nextLine(), {
      ok: true,
      applied: 'appended',
      submitted: true,
      queued: false,
      draftLength: 'line1\nline2\nline3'.length,
      id: 2,
    })

    client.sendJson({ id: 'r', op: 'insert', text: 'replacement', mode: 'replace', queue: true })
    assert.deepEqual(await client.nextLine(), {
      ok: true,
      applied: 'replaced',
      submitted: false,
      queued: true,
      draftLength: 'replacement'.length,
      id: 'r',
    })

    client.sendJson({ id: 'q', op: 'insert', text: 'busy', submit: true })
    assert.deepEqual(await client.nextLine(), {
      ok: true,
      applied: 'queued',
      submitted: false,
      queued: true,
      draftLength: 4,
      reason: 'busy',
      id: 'q',
    })

    assert.deepEqual(requests.map(entry => entry.request), [
      { text: 'hello' },
      { text: 'line1\nline2\nline3', mode: 'append', submit: true, queue: false, force: true },
      { text: 'replacement', mode: 'replace', queue: true },
      { text: 'busy', submit: true },
    ])
    assert.ok(requests.every(entry => entry.signal instanceof AbortSignal))
  })

  it('maps TUI refusals and validation failures to stable codes', async () => {
    const { control, calls } = fakeTuiControl({
      async insert(request) {
        calls.insert.push({ request })
        switch (request.text) {
          case 'blocked':
            return { ok: false, reason: 'ui-blocked', modalKind: 'approval' }
          case 'question':
            return { ok: false, reason: 'ui-blocked', modalKind: 'question' }
          case 'not-ready':
            return { ok: false, reason: 'ui-not-ready', detail: 'not ready yet' }
          case 'switching':
            return { ok: false, reason: 'switching' }
          case 'connecting':
            return { ok: false, reason: 'connecting' }
          case 'draft':
            return { ok: false, reason: 'draft-non-empty', detail: 'draft has text' }
          case 'tui-invalid':
            return { ok: false, reason: 'invalid-input', detail: 'some invalid detail' }
          case 'tui-large':
            return { ok: false, reason: 'invalid-input', detail: 'text exceeds 262144 UTF-8 bytes' }
          default:
            return { ok: true, applied: 'inserted', submitted: false, queued: false, draftLength: 1 }
        }
      },
    })
    const server = await startServer({ tuiControl: control })
    const client = await connect(server.socketPath)

    client.sendJson({ id: 'b', op: 'insert', text: 'blocked' })
    assert.deepEqual(await client.nextLine(), {
      ok: false,
      code: 'ui-blocked',
      blocker: 'approval',
      error: 'TUI input is blocked by approval',
      id: 'b',
    })
    client.sendJson({ id: 'b2', op: 'insert', text: 'question' })
    assert.deepEqual(await client.nextLine(), {
      ok: false,
      code: 'ui-blocked',
      blocker: 'question',
      error: 'TUI input is blocked by question',
      id: 'b2',
    })
    client.sendJson({ op: 'insert', text: 'not-ready' })
    assert.deepEqual(await client.nextLine(), { ok: false, code: 'not-ready', error: 'not ready yet' })
    client.sendJson({ op: 'insert', text: 'switching' })
    assert.deepEqual(await client.nextLine(), {
      ok: false,
      code: 'switching',
      error: 'TUI is switching sessions',
    })
    client.sendJson({ op: 'insert', text: 'connecting' })
    assert.deepEqual(await client.nextLine(), {
      ok: false,
      code: 'connecting',
      error: 'TUI is connecting',
    })
    client.sendJson({ op: 'insert', text: 'draft' })
    assert.deepEqual(await client.nextLine(), {
      ok: false,
      code: 'draft-non-empty',
      error: 'draft has text',
    })
    client.sendJson({ op: 'insert', text: 'tui-invalid' })
    assert.deepEqual(await client.nextLine(), {
      ok: false,
      code: 'invalid-request',
      error: 'some invalid detail',
    })
    client.sendJson({ op: 'insert', text: 'tui-large' })
    assert.deepEqual(await client.nextLine(), {
      ok: false,
      code: 'text-too-large',
      error: 'text exceeds 262144 UTF-8 bytes',
    })
    assert.equal(calls.insert.length, 8)
  })
})

describe('socket server framing and validation', () => {
  it('echoes ids and handles multiple pipelined lines in one chunk', async () => {
    const { control } = fakeTuiControl()
    const server = await startServer({ tuiControl: control })
    const client = await connect(server.socketPath)
    client.sendRaw([
      JSON.stringify({ id: 'one', op: 'ping' }),
      JSON.stringify({ id: 0, op: 'ping' }),
      JSON.stringify({ op: 'ping' }),
      JSON.stringify({ id: true, op: 'ping' }),
      '',
      JSON.stringify({ op: 'ping' }),
      '',
    ].join('\n'))
    assert.equal((await client.nextLine()).id, 'one')
    assert.equal((await client.nextLine()).id, 0)
    const third = await client.nextLine()
    assert.equal(Object.hasOwn(third, 'id'), false)
    const fourth = await client.nextLine()
    assert.equal(Object.hasOwn(fourth, 'id'), false)
    const fifth = await client.nextLine()
    assert.equal(Object.hasOwn(fifth, 'id'), false)
  })

  it('reassembles arbitrary byte-split chunks including multi-byte UTF-8', async () => {
    const requests = []
    const { control } = fakeTuiControl({
      async insert(request) {
        requests.push(request)
        return {
          ok: true,
          applied: 'appended',
          submitted: false,
          queued: false,
          draftLength: [...request.text].length,
        }
      },
    })
    const server = await startServer({ tuiControl: control })
    const client = await connect(server.socketPath)
    const raw = `${JSON.stringify({ id: 'split', op: 'insert', text: 'héllo 🚀', mode: 'append' })}\n${JSON.stringify({ id: 'next', op: 'ping' })}\n`
    const bytes = Buffer.from(raw, 'utf8')
    for (let offset = 0; offset < bytes.length; offset += 3) {
      client.socket.write(bytes.subarray(offset, offset + 3))
      await sleep(1)
    }
    const first = await client.nextLine()
    assert.equal(first.id, 'split')
    assert.equal(first.ok, true)
    assert.equal(first.applied, 'appended')
    const second = await client.nextLine()
    assert.deepEqual(second, { ok: true, version: 1, pid: 4321, dshPid: 8765, id: 'next' })
    assert.deepEqual(requests, [{ text: 'héllo 🚀', mode: 'append' }])
  })

  it('answers a final unterminated line when the client half-closes', async () => {
    const { control } = fakeTuiControl()
    const server = await startServer({ tuiControl: control })
    const client = await connect(server.socketPath)
    client.socket.end(JSON.stringify({ id: 'eof', op: 'ping' }))
    assert.deepEqual(await client.nextLine(), {
      ok: true,
      version: 1,
      pid: 4321,
      dshPid: 8765,
      id: 'eof',
    })
    await client.waitForEnd()
  })

  it('returns invalid-json and invalid-request without closing a healthy connection', async () => {
    const { control, calls } = fakeTuiControl()
    const server = await startServer({ tuiControl: control })
    const client = await connect(server.socketPath)

    client.sendRaw('{not json\n')
    assert.deepEqual(await client.nextLine(), {
      ok: false,
      code: 'invalid-json',
      error: 'invalid JSON',
    })

    client.sendRaw('[]\n')
    assert.equal((await client.nextLine()).code, 'invalid-request')

    client.sendJson({ id: 'u', op: 'missing' })
    assert.deepEqual(await client.nextLine(), {
      ok: false,
      code: 'invalid-request',
      error: 'unknown op: missing',
      id: 'u',
    })

    const badRequests = [
      { id: 1, op: 'insert' },
      { id: 2, op: 'insert', text: 5 },
      { id: 3, op: 'insert', text: 'x', mode: 'sideways' },
      { id: 4, op: 'insert', text: 'x', submit: 'yes' },
      { id: 5, op: 'insert', text: 'x', queue: 1 },
      { id: 6, op: 'insert', text: 'x', force: 0 },
      { id: 7, op: 'insert', text: 'bad\u0000text' },
      { id: 8, op: 'insert', text: '   ', submit: true },
    ]
    for (const request of badRequests) {
      client.sendJson(request)
      const reply = await client.nextLine()
      assert.equal(reply.ok, false)
      assert.equal(reply.code, 'invalid-request')
      assert.equal(reply.id, request.id)
    }
    assert.equal(calls.insert.length, 0)

    client.sendJson({ op: 'ping' })
    assert.equal((await client.nextLine()).ok, true)
  })
})

describe('socket server size limits and timeouts', () => {
  it('rejects text over 256 KiB with text-too-large without closing the connection', async () => {
    const { control, calls } = fakeTuiControl()
    const server = await startServer({ tuiControl: control })
    const client = await connect(server.socketPath)
    client.sendJson({ id: 'big', op: 'insert', text: 'b'.repeat(MAX_TEXT_BYTES + 1) })
    assert.deepEqual(await client.nextLine(), {
      ok: false,
      code: 'text-too-large',
      error: `text exceeds ${MAX_TEXT_BYTES} UTF-8 bytes`,
      id: 'big',
    })
    assert.equal(calls.insert.length, 0)
    client.sendJson({ op: 'ping' })
    assert.equal((await client.nextLine()).ok, true)
  })

  it('replies with the exact 512 KiB line error and ends the connection', async () => {
    const { control, calls } = fakeTuiControl()
    const server = await startServer({ tuiControl: control })
    const expected = '{"ok":false,"code":"text-too-large","error":"request exceeds 512 KiB limit"}'

    const newlineClient = await connect(server.socketPath)
    newlineClient.socket.write(Buffer.from(`{"op":"insert","text":"${'a'.repeat(MAX_LINE_BYTES)}"}\n`))
    assert.equal(await newlineClient.nextLineRaw(), expected)
    await newlineClient.waitForEnd()

    const partialClient = await connect(server.socketPath)
    partialClient.socket.write(Buffer.from(`{"op":"insert","text":"${'b'.repeat(MAX_LINE_BYTES)}"`))
    assert.equal(await partialClient.nextLineRaw(), expected)
    await partialClient.waitForEnd()

    assert.equal(calls.insert.length, 0)
    const healthy = await connect(server.socketPath)
    healthy.sendJson({ op: 'ping' })
    assert.equal((await healthy.nextLine()).ok, true)
  })

  it('aborts a wedged tuiControl request at the per-request timeout', async () => {
    let observedSignal
    let called
    const callSeen = new Promise(resolve => { called = resolve })
    const { control } = fakeTuiControl({
      insert(request, signal) {
        observedSignal = signal
        called()
        return new Promise(() => {})
      },
    })
    const server = await startServer({
      tuiControl: control,
      serverOptions: { requestTimeoutMs: 60, idleTimeoutMs: 5000 },
    })
    const client = await connect(server.socketPath)
    client.sendJson({ id: 'slow', op: 'insert', text: 'slow' })
    await callSeen
    assert.deepEqual(await client.nextLine(), {
      ok: false,
      code: 'internal-error',
      error: 'request timed out',
      id: 'slow',
    })
    assert.equal(observedSignal.aborted, true)
    client.sendJson({ op: 'ping' })
    assert.equal((await client.nextLine()).ok, true)
  })

  it('closes idle connections after the idle read timeout', async () => {
    const { control } = fakeTuiControl()
    const server = await startServer({
      tuiControl: control,
      serverOptions: { idleTimeoutMs: 50, requestTimeoutMs: 500 },
    })
    const idleClient = await connect(server.socketPath)
    await idleClient.waitForEnd(1500)

    const healthy = await connect(server.socketPath)
    healthy.sendJson({ op: 'ping' })
    assert.equal((await healthy.nextLine()).ok, true)
  })

  it('tears down active connections and removes the socket file', async () => {
    let insertSeen
    const called = new Promise(resolve => { insertSeen = resolve })
    const { control } = fakeTuiControl({
      insert() {
        insertSeen()
        return new Promise(() => {})
      },
    })
    const server = await startServer({
      tuiControl: control,
      serverOptions: { requestTimeoutMs: 5000, idleTimeoutMs: 5000 },
    })
    const client = await connect(server.socketPath)
    client.sendJson({ id: 'pending', op: 'insert', text: 'pending' })
    await called
    assert.ok(insertSeen !== undefined)
    assert.equal(existsSync(server.socketPath), true)

    const closeStart = Date.now()
    await server.server.close()
    await client.waitForEnd(1000)
    assert.ok(Date.now() - closeStart < 1500, 'server.close should not wait for request timeout')
    assert.equal(existsSync(server.socketPath), false)
    assert.equal(server.server.server.listening, false)
  })
})
