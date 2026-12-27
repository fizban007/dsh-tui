import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { PassThrough, Writable } from 'node:stream'
import { pathToFileURL } from 'node:url'
import React from 'react'
import { render } from 'ink'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { App } from '../src/ui/App.js'
import { SessionController, type UiControlHandler } from '../src/ui/controller.js'
import {
  BRIDGE_UI_CONTROL_REQUEST, MAX_UI_CONTROL_TEXT_BYTES,
  type TuiClientContext, type UiControlRequest, type UiControlResponse, type UiControlStatusResponse,
} from '../src/core/bridge-contract.js'
import {
  normalizeUiControlText, parseUiControlRequest, sanitizeTuiClientContext, validateUiControlText,
} from '../src/core/ui-control.js'
import { initializeParams, probeTuiTty, tuiClientContext } from '../src/dsh/connection.js'
import { JsonRpcClient } from '../src/protocol/client.js'
import { TuiControlMount, createTuiControlService, uiControlRequested } from '../src/bridge/ui-control.js'
import type { WorkingTreeDiffOk } from '../src/core/gitDiff.js'
import type { readWorkingTreeDiff } from '../src/core/gitDiff.js'
import type { ModelRoute, ResolvedProfile } from '../src/types.js'
import { makeFakeConnection } from './support/fixtures.js'

function sourceOf(relative: string): string {
  return readFileSync(new URL(`../src/${relative}`, import.meta.url), 'utf8')
}

const tick = (): Promise<void> => new Promise(resolve => { setTimeout(resolve, 25) })

async function waitFor(condition: () => boolean, attempts = 200): Promise<void> {
  for (let attempt = 0; attempt < attempts && !condition(); attempt += 1) {
    await tick()
  }
  if (!condition()) throw new Error('condition was not met in time')
}

const PROFILE: ResolvedProfile = {
  name: 'test-profile', dshProfile: 'test-dsh', dshHome: '/tmp/.dsh', cwd: '/work', patches: [], env: {},
}

class Capture extends Writable {
  isTTY = false
  columns = 100
  rows = 30
  private readonly chunks: string[] = []
  override _write(chunk: unknown, _encoding: BufferEncoding, callback: (error?: Error | null) => void): void {
    this.chunks.push(String(chunk))
    callback()
  }
  text(): string { return this.chunks.join('') }
  frames(): string[] { return this.chunks }
}

function plainFrame(text: string): string {
  return text
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '')
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '')
}

function latestPlainFrame(stdout: Capture): string {
  const frame = [...stdout.frames()].reverse().find(chunk => chunk.trim().length > 0) ?? ''
  return plainFrame(frame)
}

function frameContaining(stdout: Capture, needle: string): string {
  return plainFrame([...stdout.frames()].reverse().find(chunk => chunk.includes(needle)) ?? '')
}

function fakeStdin(): PassThrough {
  const stdin = new PassThrough() as PassThrough & {
    isTTY?: boolean; setRawMode?: (mode: boolean) => unknown; ref?: () => unknown; unref?: () => unknown
  }
  stdin.isTTY = true
  stdin.setRawMode = () => stdin
  stdin.ref = () => stdin
  stdin.unref = () => stdin
  return stdin
}

type MountOptions = {
  fullscreen?: boolean
  columns?: number
  rows?: number
  loadGitDiff?: typeof readWorkingTreeDiff
}

function mountApp(controller: SessionController, options: MountOptions = {}): {
  app: ReturnType<typeof render>
  stdin: PassThrough
  stdout: Capture
} {
  const stdin = fakeStdin()
  const stdout = new Capture()
  stdout.columns = options.columns ?? 100
  stdout.rows = options.rows ?? 30
  const app = render(React.createElement(App, {
    controller, profileName: 'test-profile', fullscreen: options.fullscreen ?? false,
    persistPreferences: () => ({ ok: true }),
    ...(options.loadGitDiff === undefined ? {} : { loadGitDiff: options.loadGitDiff }),
  }), {
    stdout: stdout as unknown as NodeJS.WritableStream,
    stdin: stdin as unknown as NodeJS.ReadableStream,
    stderr: new Capture() as unknown as NodeJS.WritableStream,
    exitOnCtrlC: false,
    interactive: false,
    patchConsole: false,
    debug: true,
  })
  return { app, stdin, stdout }
}

async function reverseRpc(
  fake: ReturnType<typeof makeFakeConnection>,
  request: unknown,
): Promise<UiControlResponse> {
  return await fake.request(BRIDGE_UI_CONTROL_REQUEST, request) as UiControlResponse
}

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void; reject: (error: unknown) => void } {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

describe('dsh-tui/ui-control pure contract and validation', () => {
  it('normalizes newlines and enforces the 256 KiB UTF-8 cap', () => {
    expect(MAX_UI_CONTROL_TEXT_BYTES).toBe(256 * 1024)
    expect(normalizeUiControlText('a\r\nb\rc')).toBe('a\nb\nc')
    expect(validateUiControlText('a\r\nb\rc')).toEqual({ ok: true, text: 'a\nb\nc' })
    expect(validateUiControlText('   ')).toEqual({ ok: true, text: '   ' })
    expect(validateUiControlText('\tline\nnext')).toEqual({ ok: true, text: '\tline\nnext' })
    expect(validateUiControlText('a'.repeat(MAX_UI_CONTROL_TEXT_BYTES))).toMatchObject({ ok: true })
    expect(validateUiControlText('a'.repeat(MAX_UI_CONTROL_TEXT_BYTES + 1))).toMatchObject({
      ok: false, error: { ok: false, reason: 'invalid-input' },
    })
    // UTF-8 bytes, not JavaScript code units: 'é' is two bytes.
    expect(validateUiControlText('é'.repeat(MAX_UI_CONTROL_TEXT_BYTES / 2))).toMatchObject({ ok: true })
    expect(validateUiControlText(`${'é'.repeat(MAX_UI_CONTROL_TEXT_BYTES / 2)}a`)).toMatchObject({
      ok: false, error: { ok: false, reason: 'invalid-input' },
    })
    expect(validateUiControlText(42)).toMatchObject({ ok: false, error: { reason: 'invalid-input' } })
  })

  it('rejects NUL, ESC and C0/C1 controls, and rejects empty submit', () => {
    for (const bad of ['a\u0000b', 'a\u001bb', 'a\u007fb', 'a\u0085b', 'a\u009bc']) {
      expect(validateUiControlText(bad), JSON.stringify(bad)).toMatchObject({
        ok: false, error: { ok: false, reason: 'invalid-input' },
      })
    }
    for (const blank of ['', '   ', '\t\n']) {
      expect(validateUiControlText(blank, true), JSON.stringify(blank)).toMatchObject({
        ok: false, error: { ok: false, reason: 'invalid-input' },
      })
      expect(validateUiControlText(blank, false)).toMatchObject({ ok: true })
    }
  })

  it('parses valid status and insert requests and rejects malformed shapes', () => {
    expect(parseUiControlRequest({ action: 'status' })).toEqual({
      ok: true, request: { action: 'status' },
    })
    expect(parseUiControlRequest({
      action: 'insert', text: 'a\r\nb', mode: 'append', submit: true, queue: true, force: true,
    })).toEqual({
      ok: true,
      request: { action: 'insert', text: 'a\nb', mode: 'append', submit: true, queue: true, force: true },
    })
    for (const bad of [
      null, undefined, [], 'status', 4,
      { action: 'delete' },
      { action: 'insert', text: 7 },
      { action: 'insert', text: 'x', mode: 'prepend' },
      { action: 'insert', text: 'x', submit: 'yes' },
      { action: 'insert', text: 'x', queue: 1 },
      { action: 'insert', text: 'x', force: 1 },
      { action: 'insert', text: '  ', submit: true },
    ]) {
      expect(parseUiControlRequest(bad), JSON.stringify(bad)).toMatchObject({
        ok: false, error: { ok: false, reason: 'invalid-input' },
      })
    }
  })

  it('sanitizes clientContext fields and bounds metadata', () => {
    expect(sanitizeTuiClientContext({
      pid: 1234, profile: '  dsh-tui  ', tty: '/dev/pts/7', ignored: 'x',
    })).toEqual({ pid: 1234, profile: 'dsh-tui', tty: '/dev/pts/7' })
    expect(sanitizeTuiClientContext({ pid: 0 })).toEqual({})
    expect(sanitizeTuiClientContext({ pid: -4 })).toEqual({})
    expect(sanitizeTuiClientContext({ pid: 1.5 })).toEqual({})
    expect(sanitizeTuiClientContext({ pid: Number.MAX_SAFE_INTEGER + 1 })).toEqual({})
    expect(sanitizeTuiClientContext({ pid: '12' })).toEqual({})
    expect(sanitizeTuiClientContext({ profile: '\u001b[31mred\u001b[0m' })).toEqual({ profile: 'red' })
    expect(sanitizeTuiClientContext({ profile: 'p'.repeat(300) }).profile?.length).toBeLessThanOrEqual(120)
    expect(sanitizeTuiClientContext({ tty: '/dev/pts/7' })).toEqual({ tty: '/dev/pts/7' })
    expect(sanitizeTuiClientContext({ tty: '/tmp/evil' })).toEqual({})
    expect(sanitizeTuiClientContext({ tty: '/dev/../etc/passwd' })).toEqual({})
    expect(sanitizeTuiClientContext({ tty: 'bad tty' })).toEqual({})
    expect(sanitizeTuiClientContext({ tty: 'pts/3' })).toEqual({ tty: 'pts/3' })
    expect(sanitizeTuiClientContext(null)).toEqual({})
    expect(sanitizeTuiClientContext([])).toEqual({})
  })
})

describe('JsonRpcClient reverse requests with string ids', () => {
  it('routes string server-request ids and echoes the same string id in responses', async () => {
    const fromServer = new PassThrough()
    const toServer = new PassThrough()
    const client = new JsonRpcClient(fromServer, toServer)
    client.start()
    const seen: Array<[string, unknown]> = []
    client.onRequest(async (method, params) => {
      seen.push([method, params])
      if (method === 'boom') throw new Error('nope')
      return { ok: true, echo: 'yes' }
    })
    const written: string[] = []
    toServer.on('data', chunk => written.push(String(chunk)))
    fromServer.write(JSON.stringify({
      jsonrpc: '2.0', id: 'req_abc123', method: BRIDGE_UI_CONTROL_REQUEST, params: { action: 'status' },
    }) + '\n')
    await waitFor(() => written.length >= 1)
    expect(seen).toEqual([[BRIDGE_UI_CONTROL_REQUEST, { action: 'status' }]])
    expect(JSON.parse((written[0] ?? '').trim())).toEqual({
      jsonrpc: '2.0', id: 'req_abc123', result: { ok: true, echo: 'yes' },
    })
    fromServer.write(JSON.stringify({ jsonrpc: '2.0', id: 'req_error', method: 'boom' }) + '\n')
    await waitFor(() => written.length >= 2)
    expect(JSON.parse((written[1] ?? '').trim())).toMatchObject({
      id: 'req_error', error: { code: -32603, message: 'nope' },
    })
  })
})

describe('initialize handshake gating for uiControl', () => {
  it('sends uiControl/clientContext only when uiControl is true', () => {
    const route: ModelRoute = { provider: 'p', model: 'm' }
    const clientContext: TuiClientContext = { pid: 77, profile: 'test-profile', tty: '/dev/pts/2' }
    expect(initializeParams(PROFILE, route, { uiControl: true, clientContext })).toEqual({
      cwd: '/work',
      provider: 'p',
      model: 'm',
      approvalRequests: true,
      capabilities: { userQuestions: true, uiControl: true },
      clientContext,
    })
    for (const options of [
      {},
      { uiControl: false, clientContext },
      { clientContext },
    ]) {
      const params = initializeParams(PROFILE, route, options)
      expect(params.capabilities).toEqual({ userQuestions: true })
      expect('clientContext' in params).toBe(false)
    }
    expect(initializeParams(PROFILE, route, { maxTokens: 10, uiControl: true })).toMatchObject({
      maxTokens: 10, capabilities: { userQuestions: true, uiControl: true },
    })
    expect('clientContext' in initializeParams(PROFILE, route, { uiControl: true })).toBe(false)
  })

  it('builds best-effort TUI client context without throwing', () => {
    const tty = probeTuiTty()
    expect(tty === undefined || tty.startsWith('/dev/')).toBe(true)
    const context = tuiClientContext('test-profile')
    expect(context.pid).toBe(process.pid)
    expect(context.profile).toBe('test-profile')
    expect(context.tty === undefined || context.tty.startsWith('/dev/')).toBe(true)
  })

  it('tui and cli opt in while exec/raw/probe stay headless', () => {
    const tui = sourceOf('tui.tsx')
    expect(tui).toContain('uiControl: true')
    expect(tui).toContain('clientContext: tuiClientContext(options.profile.name)')
    const cli = sourceOf('cli.ts')
    expect(cli).toContain('uiControl: true')
    expect(cli).toContain('clientContext: tuiClientContext(profile.name)')
    for (const file of ['commands/exec.ts', 'commands/raw.ts', 'commands/probe.ts']) {
      expect(sourceOf(file), file).not.toContain('uiControl: true')
      expect(sourceOf(file), file).not.toContain('clientContext')
    }
  })
})

function findInstalledCordis(): string | undefined {
  if (process.env.DSH_TUI_DSH_ROOT !== undefined) {
    const local = join(process.env.DSH_TUI_DSH_ROOT, 'node_modules', '@deepseek-ai', 'cordis', 'lib', 'index.js')
    if (existsSync(local)) return local
  }
  try {
    const dshBin = execFileSync('which', ['dsh'], { encoding: 'utf8' }).trim()
    if (dshBin.length === 0) return undefined
    let dir = dirname(realpathSync(dshBin))
    for (let depth = 0; depth < 12; depth += 1) {
      const pkgPath = join(dir, 'package.json')
      if (existsSync(pkgPath)) {
        try {
          const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as { name?: string }
          if (pkg.name === '@deepseek-ai/dsh') {
            const cordis = join(dir, 'node_modules', '@deepseek-ai', 'cordis', 'lib', 'index.js')
            return existsSync(cordis) ? cordis : undefined
          }
        } catch { /* keep walking */ }
      }
      const parent = dirname(dir)
      if (parent === dir) break
      dir = parent
    }
  } catch {
    return undefined
  }
  return undefined
}

describe('bridge tuiControl service and lifecycle', () => {
  it('publishes one sanitized service over the transport and retracts it idempotently', async () => {
    const calls: Array<{ method: string; params: object; signal?: AbortSignal }> = []
    const transport = {
      request: vi.fn(async (method: string, params: object, signal?: AbortSignal) => {
        calls.push({ method, params, ...(signal === undefined ? {} : { signal }) })
        return params && (params as { action?: string }).action === 'status'
          ? { ok: true, state: 'idle', busy: false, draftLength: 0 }
          : { ok: true, applied: 'inserted', submitted: false, queued: false, draftLength: 1 }
      }),
    }
    const provided: Array<{ name: string; service: unknown }> = []
    let disposed = 0
    const ctx = {
      provide(name: string, service: unknown) {
        provided.push({ name, service })
        return async () => { disposed += 1 }
      },
    }
    const mount = new TuiControlMount()
    expect(mount.mounted).toBe(false)
    const service = mount.mount(ctx, transport, {
      pid: 88, profile: 'p', tty: '/dev/pts/4', extra: 'dropped',
    })
    expect(provided).toEqual([{ name: 'tuiControl', service }])
    expect(mount.mounted).toBe(true)
    expect(mount.service).toBe(service)
    expect(service.clientInfo).toEqual({ pid: 88, profile: 'p', tty: '/dev/pts/4' })
    expect(Object.isFrozen(service.clientInfo)).toBe(true)
    expect(mount.mount(ctx, transport, { pid: 9 })).toBe(service)
    expect(provided).toHaveLength(1)

    const signal = new AbortController()
    await expect(service.status(signal.signal)).resolves.toMatchObject({ ok: true, state: 'idle' })
    await expect(service.insert({ text: 'hi', submit: true, queue: false }, signal.signal)).resolves.toMatchObject({
      ok: true, applied: 'inserted',
    })
    expect(calls).toEqual([
      { method: BRIDGE_UI_CONTROL_REQUEST, params: { action: 'status' }, signal: signal.signal },
      { method: BRIDGE_UI_CONTROL_REQUEST, params: { action: 'insert', text: 'hi', submit: true, queue: false }, signal: signal.signal },
    ])

    await mount.retract()
    expect(disposed).toBe(1)
    expect(mount.mounted).toBe(false)
    await mount.retract()
    expect(disposed).toBe(1)
  })

  it('gates bridge publication on initialize capabilities and retracts during shutdown', () => {
    expect(uiControlRequested({ capabilities: { uiControl: true } })).toBe(true)
    expect(uiControlRequested({ capabilities: { uiControl: false } })).toBe(false)
    expect(uiControlRequested({ capabilities: { userQuestions: true } })).toBe(false)
    expect(uiControlRequested({})).toBe(false)
    expect(uiControlRequested(null)).toBe(false)
    const bridge = sourceOf('bridge/plugin.ts')
    expect(bridge).toContain('params?.capabilities?.uiControl === true')
    expect(bridge).toContain('export interface TuiControlService')
    expect(bridge).toContain('this.tuiControl.mount(this.ctxRef, this.transportRef, params?.clientContext)')
    expect(bridge).toContain('await this.tuiControl.retract()')
    expect(bridge).toContain('async shutdown()')
    const helper = sourceOf('bridge/ui-control.ts')
    expect(helper).toContain("ctx.provide('tuiControl', service)")
    expect(helper).toContain('createTuiControlService')
    expect(helper).toContain('uiControlRequested')
  })

  const cordisEntry = findInstalledCordis()
  it.skipIf(cordisEntry === undefined)(
    'real Cordis supplies tuiControl to ctx.inject consumers and unloads them on retract',
    async () => {
      const cordis = await import(pathToFileURL(cordisEntry as string).href)
      const ctx = new cordis.Context()
      const seen: unknown[] = []
      const cleaned: string[] = []
      const early = ctx.inject(['tuiControl'], (scope: any) => {
        seen.push(scope.tuiControl)
        scope.effect(() => () => { cleaned.push('early') })
      })
      await tick()
      expect(seen).toHaveLength(0)
      const transport = { request: vi.fn(async () => ({ ok: true, state: 'idle', busy: false, draftLength: 0 })) }
      const mount = new TuiControlMount()
      const service = mount.mount(ctx, transport, { pid: 5, profile: 'cordis-test' })
      await waitFor(() => seen.length === 1)
      expect(seen[0]).toBe(service)
      expect(ctx.get('tuiControl')).toBe(service)
      let lateSeen: unknown
      ctx.inject(['tuiControl'], (scope: any) => {
        lateSeen = scope.tuiControl
        scope.effect(() => () => { cleaned.push('late') })
      })
      await waitFor(() => lateSeen !== undefined)
      expect(lateSeen).toBe(service)
      await mount.retract()
      await waitFor(() => cleaned.length === 2 && ctx.get('tuiControl') === undefined)
      expect(cleaned.sort()).toEqual(['early', 'late'])
      expect(early.state).toBe(0)
      await expect(service.status()).resolves.toMatchObject({ ok: true })
    },
  )
})

describe('SessionController ui-control boundary', () => {
  it('returns ui-not-ready without a handler or after close and validates action shape', async () => {
    const fake = makeFakeConnection({}, { methods: ['session/cancel'] })
    const controller = new SessionController(fake.connection)
    await expect(reverseRpc(fake, { action: 'status' })).resolves.toEqual({ ok: false, reason: 'ui-not-ready' })
    const seen: UiControlRequest[] = []
    const handler: UiControlHandler = (request) => {
      seen.push(request)
      return { ok: true, state: 'idle', busy: false, draftLength: 3 }
    }
    const dispose = controller.setUiControlHandler(handler)
    await expect(reverseRpc(fake, { action: 'status' })).resolves.toMatchObject({ ok: true, state: 'idle' })
    expect(seen).toEqual([{ action: 'status' }])
    for (const bad of [null, [], 'status', { action: 'delete' }, {}]) {
      await expect(reverseRpc(fake, bad), JSON.stringify(bad)).resolves.toMatchObject({
        ok: false, reason: 'invalid-input',
      })
    }
    expect(seen).toHaveLength(1)

    // Replacing the handler leaves the old disposer harmless; the new disposer clears it.
    const replacement: UiControlHandler = () => ({ ok: true, state: 'idle', busy: true, draftLength: 0 })
    const disposeReplacement = controller.setUiControlHandler(replacement)
    dispose()
    dispose()
    await expect(reverseRpc(fake, { action: 'status' })).resolves.toMatchObject({ ok: true, busy: true })
    disposeReplacement()
    disposeReplacement()
    await expect(reverseRpc(fake, { action: 'status' })).resolves.toEqual({ ok: false, reason: 'ui-not-ready' })

    // A throwing handler is contained as ui-not-ready rather than crashing the RPC loop.
    controller.setUiControlHandler(() => { throw new Error('handler exploded') })
    await expect(reverseRpc(fake, { action: 'status' })).resolves.toEqual({
      ok: false, reason: 'ui-not-ready', detail: 'handler exploded',
    })

    await controller.close()
    await expect(reverseRpc(fake, { action: 'status' })).resolves.toEqual({ ok: false, reason: 'ui-not-ready' })
  })
})

describe('mounted App ui-control handler', () => {
  let home = ''
  let previousStateHome: string | undefined
  let previousTheme: string | undefined

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'dsh-tui-ui-control-'))
    previousStateHome = process.env.XDG_STATE_HOME
    process.env.XDG_STATE_HOME = join(home, 'state')
    previousTheme = process.env.DSH_TUI_THEME
    process.env.DSH_TUI_THEME = 'dark'
  })

  afterEach(() => {
    if (previousStateHome === undefined) delete process.env.XDG_STATE_HOME
    else process.env.XDG_STATE_HOME = previousStateHome
    if (previousTheme === undefined) delete process.env.DSH_TUI_THEME
    else process.env.DSH_TUI_THEME = previousTheme
    rmSync(home, { recursive: true, force: true })
  })

  function mounted(handlers: Record<string, (params: any) => unknown> = {}, options: MountOptions = {}) {
    const fake = makeFakeConnection(handlers, { methods: ['session/cancel'] })
    const controller = new SessionController(fake.connection)
    const view = mountApp(controller, options)
    return { fake, controller, ...view }
  }

  async function waitForStatus(
    fake: ReturnType<typeof makeFakeConnection>,
    predicate: (status: UiControlStatusResponse) => boolean,
  ): Promise<UiControlStatusResponse> {
    let last: UiControlResponse | undefined
    for (let attempt = 0; attempt < 200; attempt += 1) {
      last = await reverseRpc(fake, { action: 'status' })
      if (last.ok && 'state' in last && predicate(last as UiControlStatusResponse)) {
        return last as UiControlStatusResponse
      }
      await tick()
    }
    throw new Error(`status predicate not met: ${JSON.stringify(last)}`)
  }

  it('reports idle and busy status, session fields and live draftLength', async () => {
    const { fake, controller, app } = mounted()
    try {
      await tick()
      const idle = await reverseRpc(fake, { action: 'status' }) as UiControlStatusResponse
      expect(idle).toEqual({
        ok: true, state: 'idle', busy: false,
        sessionId: controller.getSnapshot().sessionId,
        cwd: controller.getSnapshot().cwd,
        profile: 'test-profile',
        draftLength: 0,
      })
      const sessionId = controller.getSnapshot().sessionId
      fake.notify('session.event', {
        sessionId, event: { type: 'session/title', data: { title: 'Named session' } },
      })
      expect(await reverseRpc(fake, { action: 'status' })).toMatchObject({
        ok: true, title: 'Named session', state: 'idle',
      })
      fake.notify('session.status', { sessionId, status: 'running' })
      await tick()
      expect(await reverseRpc(fake, { action: 'status' })).toMatchObject({
        ok: true, state: 'busy', busy: true, draftLength: 0,
      })
      expect(await reverseRpc(fake, { action: 'insert', text: 'draft' })).toEqual({
        ok: true, applied: 'inserted', submitted: false, queued: false, folded: false, draftLength: 5,
      })
      expect(await reverseRpc(fake, { action: 'status' })).toMatchObject({ draftLength: 5 })
    } finally {
      app.unmount()
      await tick()
    }
  })

  it('disposes the controller handler when the App unmounts', async () => {
    const { fake, app } = mounted()
    await tick()
    expect(await reverseRpc(fake, { action: 'status' })).toMatchObject({ ok: true, state: 'idle' })
    app.unmount()
    await tick()
    expect(await reverseRpc(fake, { action: 'status' })).toEqual({ ok: false, reason: 'ui-not-ready' })
  })

  it('ignores a rapid double Enter in /plugins while a toggle is in flight', async () => {
    const list = {
      writable: true,
      hmrActive: true,
      profileName: 'test-profile',
      bundles: [],
      plugins: [{
        id: 'include:tool-x', patchId: 'tool-x', name: '@example/tool-x', title: 'Tool X',
        enabled: true, phase: 'active', tier: 'optional', source: 'profile',
      }],
    }
    const capabilities = {
      version: 1,
      methods: ['session/cancel', 'plugins/list', 'plugins/set-enabled'],
      notifications: [],
    }
    const firstMutation = deferred<unknown>()
    let mutations = 0
    let listCalls = 0
    const fake = makeFakeConnection({
      'plugins/list': () => {
        listCalls += 1
        return list
      },
      'plugins/set-enabled': () => {
        mutations += 1
        if (mutations === 1) return firstMutation.promise
        return { ok: true, changed: true, application: 'applied', capabilities }
      },
    }, { methods: capabilities.methods })
    const controller = new SessionController(fake.connection)
    const { app, stdin, stdout } = mountApp(controller)
    try {
      await tick()
      stdin.write('/plugins')
      await tick()
      stdin.write('\r')
      await tick()
      await tick()
      expect(await reverseRpc(fake, { action: 'status' })).toMatchObject({
        state: 'modal-open', modalKind: 'picker',
      })
      expect(listCalls).toBe(1)
      stdin.write('\r')
      await tick()
      stdin.write('\r')
      await tick()
      expect(mutations).toBe(1)
      expect(frameContaining(stdout, 'Applying plugin change…')).toContain('Applying plugin change…')

      firstMutation.resolve({ ok: true, changed: true, application: 'applied', capabilities })
      await waitFor(() => listCalls >= 2)
      await tick()
      // The guard cleared in finally: Enter can mutate again.
      stdin.write('\r')
      await tick()
      await tick()
      expect(mutations).toBe(2)
    } finally {
      app.unmount()
      await tick()
    }
  })

  it('inserts at the cursor, appends, guards replace, forces replace and records undo snapshots', async () => {
    const { fake, app, stdin, stdout } = mounted()
    try {
      await tick()
      stdin.write('hello')
      await tick()
      // Move the caret left twice so insert must splice at the cursor, not append.
      stdin.write('\x1b[D\x1b[D')
      await tick()
      expect(await reverseRpc(fake, { action: 'insert', text: 'X' })).toEqual({
        ok: true, applied: 'inserted', submitted: false, queued: false, folded: false, draftLength: 6,
      })
      await tick()
      expect(frameContaining(stdout, 'helXlo')).toContain('helXlo')
      expect(await reverseRpc(fake, { action: 'insert', text: 'world', mode: 'append' })).toEqual({
        ok: true, applied: 'appended', submitted: false, queued: false, folded: false, draftLength: 12,
      })
      await tick()
      expect(frameContaining(stdout, 'world')).toContain('world')
      expect(await reverseRpc(fake, { action: 'insert', text: 'replacement', mode: 'replace' })).toEqual({
        ok: false, reason: 'draft-non-empty', detail: 'composer already contains draft text',
      })
      expect(await reverseRpc(fake, { action: 'status' })).toMatchObject({ draftLength: 12 })
      expect(await reverseRpc(fake, { action: 'insert', text: 'fresh', mode: 'replace', force: true })).toEqual({
        ok: true, applied: 'replaced', submitted: false, queued: false, folded: false, draftLength: 5,
      })
      await tick()
      expect(frameContaining(stdout, 'fresh')).toContain('fresh')
      // The external replacement recorded its pre-mutation snapshot for Ctrl+Z.
      stdin.write('\x1a')
      await tick()
      expect(await reverseRpc(fake, { action: 'status' })).toMatchObject({ draftLength: 12 })
      await tick()
      expect(frameContaining(stdout, 'world')).toContain('world')
    } finally {
      app.unmount()
      await tick()
    }
  })

  it('rejects invalid mounted inserts without modifying the draft', async () => {
    const { fake, app, stdout } = mounted()
    try {
      await tick()
      for (const bad of [
        { action: 'insert', text: 42 },
        { action: 'insert', text: 'a\u0000b' },
        { action: 'insert', text: 'a\u001bb' },
        { action: 'insert', text: 'a\u0085b' },
        { action: 'insert', text: 'x'.repeat(MAX_UI_CONTROL_TEXT_BYTES + 1) },
        { action: 'insert', text: '   ', submit: true },
        { action: 'insert', text: 'x', mode: 'nope' },
        { action: 'insert', text: 'x', submit: 'yes' },
      ]) {
        expect(await reverseRpc(fake, bad), JSON.stringify(bad)).toMatchObject({
          ok: false, reason: 'invalid-input',
        })
      }
      expect(await reverseRpc(fake, { action: 'status' })).toMatchObject({ state: 'idle', draftLength: 0 })
      expect(latestPlainFrame(stdout)).not.toContain('a\u0000b')
      expect(await reverseRpc(fake, { action: 'insert', text: 'l1\r\nl2\rl3' })).toEqual({
        ok: true, applied: 'inserted', submitted: false, queued: false, folded: false, draftLength: 8,
      })
    } finally {
      app.unmount()
      await tick()
    }
  })

  it('submits idle text through submitText and queues busy text without touching the draft', async () => {
    const queries: Array<Record<string, unknown>> = []
    const { fake, controller, app, stdin, stdout } = mounted({
      'session/query': (params: Record<string, unknown>) => {
        queries.push(params)
        return { kind: 'prompt', messageId: `m${queries.length}` }
      },
    })
    try {
      await tick()
      const externalPrompt = '<emacs-context>hello from outside</emacs-context>'
      const submitted = await reverseRpc(fake, { action: 'insert', text: externalPrompt, submit: true })
      expect(submitted).toEqual({
        ok: true, applied: 'submitted', submitted: true, queued: false, folded: false, draftLength: 0,
      })
      await waitFor(() => queries.length === 1)
      expect(JSON.stringify(queries[0])).toContain(externalPrompt)
      expect(await reverseRpc(fake, { action: 'status' })).toMatchObject({ draftLength: 0 })
      await tick()
      expect(frameContaining(stdout, 'Submitted from external client')).toContain('Submitted from external client')

      // Local slash commands ride the same submission path.
      const idleSessionId = controller.getSnapshot().sessionId
      fake.notify('session.status', { sessionId: idleSessionId, status: 'idle' })
      await tick()
      const beforeItems = controller.getSnapshot().items.length
      expect(await reverseRpc(fake, { action: 'insert', text: '/status', submit: true })).toMatchObject({
        ok: true, applied: 'submitted', submitted: true, draftLength: 0,
      })
      await waitFor(() => controller.getSnapshot().items.length > beforeItems)
      expect(controller.getSnapshot().items.at(-1)?.kind).toBe('info')

      const sessionId = controller.getSnapshot().sessionId
      fake.notify('session.status', { sessionId, status: 'running' })
      await tick()
      expect(await reverseRpc(fake, { action: 'insert', text: 'my draft' })).toMatchObject({
        ok: true, draftLength: 8,
      })
      const queued = await reverseRpc(fake, {
        action: 'insert', text: 'queued prompt', submit: true, queue: true,
      })
      expect(queued).toEqual({
        ok: true, applied: 'queued', submitted: false, queued: true, folded: false, draftLength: 8,
      })
      await tick()
      expect(controller.getSnapshot().queuedPrompts).toEqual(['queued prompt'])
      expect(await reverseRpc(fake, { action: 'status' })).toMatchObject({ state: 'busy', draftLength: 8 })
      expect(frameContaining(stdout, 'Queued from external client')).toContain('Queued from external client')
      expect(queries).toHaveLength(1)

      // Busy + submit without queue updates the composer and never steers.
      const busyInsert = await reverseRpc(fake, {
        action: 'insert', text: 'busy text', submit: true,
      })
      expect(busyInsert).toEqual({
        ok: true, applied: 'inserted', submitted: false, queued: false,
        reason: 'busy', folded: false, draftLength: 17,
      })
      await tick()
      expect(controller.getSnapshot().queuedPrompts).toEqual(['queued prompt'])
      expect(await reverseRpc(fake, { action: 'status' })).toMatchObject({ draftLength: 17 })
      expect(JSON.stringify(queries)).not.toContain('busy text')
      expect(frameContaining(stdout, 'Inserted into composer (busy)'))
        .toContain('Inserted into composer (busy)')
      const busyAppend = await reverseRpc(fake, {
        action: 'insert', text: 'tail', mode: 'append', submit: true,
      })
      expect(busyAppend).toMatchObject({
        ok: true, applied: 'appended', submitted: false, queued: false,
        reason: 'busy', draftLength: 22,
      })
      expect(queries).toHaveLength(1)
    } finally {
      app.unmount()
      await tick()
    }
  })

  it('reports connecting/switching states and refuses inserts while connecting or switching', async () => {
    // Connecting shell: a deferred attach keeps state.connecting true while the reverse
    // request reaches the controller's bound handlers.
    const profile = makeFakeConnection({}, { methods: ['session/cancel'] }).connection.profile
    const pending = SessionController.pending(profile)
    const pendingMount = mountApp(pending)
    let gate = deferred<boolean>()
    const attachFake = makeFakeConnection({}, { methods: ['session/cancel'] })
    pending.registerStartupTask(() => gate.promise)
    const attachPromise = pending.attach(attachFake.connection)
    try {
      await tick()
      await waitForStatus(attachFake, status => status.state === 'connecting')
      expect(await reverseRpc(attachFake, { action: 'status' })).toMatchObject({
        ok: true, state: 'connecting', busy: false, profile: 'test-profile',
      })
      expect(await reverseRpc(attachFake, { action: 'insert', text: 'blocked' })).toEqual({
        ok: false, reason: 'connecting',
      })
      expect(await reverseRpc(attachFake, { action: 'status' })).toMatchObject({ draftLength: 0 })
    } finally {
      gate.resolve(true)
      await attachPromise
      pendingMount.app.unmount()
      await tick()
      await pending.close().catch(() => {})
    }

    // Switching: hold session/resume open while the reverse RPC inspects/inserts.
    const resumeGate = deferred<Record<string, never>>()
    const switchingFake = makeFakeConnection({
      'session/resume': () => resumeGate.promise,
    }, { methods: ['session/cancel'] })
    const switchingController = new SessionController(switchingFake.connection)
    const switchingMount = mountApp(switchingController)
    const switchPromise = switchingController.resumeSession('next-session')
    try {
      await tick()
      await waitForStatus(switchingFake, status => status.state === 'switching')
      expect(await reverseRpc(switchingFake, { action: 'status' })).toMatchObject({
        ok: true, state: 'switching', busy: false,
      })
      expect(await reverseRpc(switchingFake, { action: 'insert', text: 'blocked' })).toEqual({
        ok: false, reason: 'switching',
      })
      expect(await reverseRpc(switchingFake, { action: 'status' })).toMatchObject({ draftLength: 0 })
    } finally {
      resumeGate.resolve({})
      await switchPromise.catch(() => {})
      switchingMount.app.unmount()
      await tick()
    }
  })

  it('fails closed in approval, question, picker, diff, help and search views without changing draft or modal', async () => {
    const sampleDiff = (): WorkingTreeDiffOk => ({
      ok: true, repoRoot: '/tmp', branch: 'main',
      files: [{ path: 'src/a.ts', added: 1, removed: 1, staged: false, unstaged: true }],
      stagedDiff: '',
      unstagedDiff: 'diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1 @@\n-a\n+b\n',
      untrackedFiles: [], truncated: false,
    })
    const assertBlocked = async (options: {
      kind: 'approval' | 'question' | 'picker' | 'diff' | 'help' | 'search'
      marker: string
      fullscreen?: boolean
      prepareDraft?: boolean
      loadGitDiff?: typeof readWorkingTreeDiff
      open: (ctx: {
        fake: ReturnType<typeof makeFakeConnection>
        controller: SessionController
        stdin: PassThrough
      }) => Promise<void> | void
      cleanup?: () => Promise<void> | void
      untouched?: (controller: SessionController) => void
    }): Promise<void> => {
      const fake = makeFakeConnection({}, { methods: ['session/cancel'] })
      const controller = new SessionController(fake.connection)
      const view = mountApp(controller, {
        fullscreen: options.fullscreen ?? false,
        ...(options.loadGitDiff === undefined ? {} : { loadGitDiff: options.loadGitDiff }),
      })
      try {
        await tick()
        if (options.prepareDraft === true) {
          await reverseRpc(fake, { action: 'insert', text: 'keep me' })
          await tick()
        }
        await options.open({ fake, controller, stdin: view.stdin })
        const before = await waitForStatus(fake, status => status.modalKind === options.kind)
        expect(before).toMatchObject({ ok: true, state: 'modal-open', modalKind: options.kind })
        const blocked = await reverseRpc(fake, { action: 'insert', text: 'blocked from outside' })
        expect(blocked).toEqual({ ok: false, reason: 'ui-blocked', modalKind: options.kind })
        const after = await reverseRpc(fake, { action: 'status' })
        expect(after).toMatchObject({
          ok: true, state: 'modal-open', modalKind: options.kind,
          draftLength: before.draftLength,
        })
        expect(frameContaining(view.stdout, options.marker)).toContain(options.marker)
        options.untouched?.(controller)
      } finally {
        await options.cleanup?.()
        view.app.unmount()
        await tick()
      }
    }

    // Approval.
    let approvalController: SessionController | undefined
    let approvalPending: Promise<unknown> | undefined
    await assertBlocked({
      kind: 'approval',
      marker: 'Allow bash?',
      prepareDraft: true,
      open: ({ fake, controller }) => {
        approvalController = controller
        approvalPending = fake.request('approval/request', {
          toolName: 'bash', reason: 'needs your approval',
        })
        expect(controller.getSnapshot().pendingApproval).toBeDefined()
      },
      untouched: (controller) => {
        expect(controller.getSnapshot().pendingApproval).toBeDefined()
      },
      cleanup: async () => {
        approvalController?.answerApproval('allowed-once')
        await approvalPending
      },
    })

    // Question.
    let questionController: SessionController | undefined
    let questionPending: Promise<unknown> | undefined
    await assertBlocked({
      kind: 'question',
      marker: 'Pick one',
      prepareDraft: true,
      open: ({ fake, controller }) => {
        questionController = controller
        const sessionId = controller.getSnapshot().sessionId
        questionPending = fake.request('user-question/ask', {
          requestId: 'q1', sessionId,
          questions: [{ id: 'q1', question: 'Pick one', options: [{ label: 'A' }, { label: 'B' }] }],
        })
        expect(controller.getSnapshot().pendingQuestion).toBeDefined()
      },
      untouched: (controller) => {
        expect(controller.getSnapshot().pendingQuestion).toBeDefined()
      },
      cleanup: async () => {
        questionController?.answerQuestion([{ id: 'q1', selected: ['A'] }])
        await questionPending
      },
    })

    // Picker.
    await assertBlocked({
      kind: 'picker',
      marker: 'Theme',
      open: async ({ stdin }) => {
        stdin.write('/theme')
        await tick()
        stdin.write('\r')
      },
    })

    // Help.
    await assertBlocked({
      kind: 'help',
      marker: 'shell command',
      open: ({ stdin }) => { stdin.write('?') },
    })

    // Search (fullscreen Ctrl+F).
    await assertBlocked({
      kind: 'search',
      marker: 'esc close',
      fullscreen: true,
      prepareDraft: true,
      open: ({ stdin }) => { stdin.write('\x06') },
    })

    // `/diff` overlay.
    await assertBlocked({
      kind: 'diff',
      marker: 'Diff · main',
      fullscreen: true,
      loadGitDiff: async () => sampleDiff(),
      open: async ({ stdin }) => {
        stdin.write('/diff')
        await tick()
        stdin.write('\r')
      },
    })
  })

  function queryText(params: Record<string, unknown>): string {
    const blocks = params.contentBlocks as Array<{ type?: string; text?: string }> | undefined
    return blocks?.find(block => block.type === 'text')?.text ?? ''
  }

  it('keeps short single-line inserts inline with folded false', async () => {
    const { fake, app, stdout } = mounted()
    try {
      await tick()
      expect(await reverseRpc(fake, { action: 'insert', text: 'plain line' })).toEqual({
        ok: true, applied: 'inserted', submitted: false, queued: false, folded: false, draftLength: 10,
      })
      await tick()
      expect(frameContaining(stdout, 'plain line')).toContain('plain line')
      expect(latestPlainFrame(stdout)).not.toContain('[Pasted #')
      expect(await reverseRpc(fake, { action: 'status' })).toMatchObject({ draftLength: 10 })
    } finally {
      app.unmount()
      await tick()
    }
  })

  it('folds large inserts into pills, preserves existing composer pills and expands them on Enter', async () => {
    const queries: Array<Record<string, unknown>> = []
    const { fake, app, stdin, stdout } = mounted({
      'session/query': (params: Record<string, unknown>) => {
        queries.push(params)
        return { kind: 'prompt', messageId: `m${queries.length}` }
      },
    })
    const imagePath = join(home, 'shot.png')
    writeFileSync(imagePath, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0x0d]))
    const existingPaste = Array.from({ length: 10 }, (_, index) => `existing ${index + 1}`).join('\n')
    const insertedText = [
      '<emacs-context>',
      ...Array.from({ length: 8 }, (_, index) => `(context ${index + 1})`),
      '</emacs-context>',
    ].join('\n')
    const appendedText = [
      '<emacs-context>',
      ...Array.from({ length: 7 }, (_, index) => `(extra ${index + 1})`),
      '</emacs-context>',
    ].join('\n')
    try {
      await tick()
      stdin.write(`\x1b[200~${imagePath}\x1b[201~`)
      await tick()
      stdin.write(`\x1b[200~${existingPaste}\x1b[201~`)
      await tick()
      expect(frameContaining(stdout, '[Image #1]')).toContain('[Image #1]')
      expect(frameContaining(stdout, '[Pasted #1 · 10 lines]')).toContain('[Pasted #1 · 10 lines]')
      const baseLength = '[Image #1][Pasted #1 · 10 lines]'.length
      expect(await reverseRpc(fake, { action: 'status' })).toMatchObject({ draftLength: baseLength })

      const insertedToken = '[Pasted #2 · 10 lines]'
      expect(await reverseRpc(fake, { action: 'insert', text: insertedText })).toEqual({
        ok: true, applied: 'inserted', submitted: false, queued: false,
        folded: true, draftLength: baseLength + insertedToken.length,
      })
      await tick()
      expect(frameContaining(stdout, '[Image #1]')).toContain('[Image #1]')
      expect(frameContaining(stdout, '[Pasted #1 · 10 lines]')).toContain('[Pasted #1 · 10 lines]')
      expect(frameContaining(stdout, insertedToken)).toContain(insertedToken)
      expect(latestPlainFrame(stdout)).not.toContain('(context 8)')

      const appendedToken = '[Pasted #3 · 9 lines]'
      const appendedLength = baseLength + insertedToken.length + 1 + appendedToken.length
      expect(await reverseRpc(fake, { action: 'insert', text: appendedText, mode: 'append' })).toEqual({
        ok: true, applied: 'appended', submitted: false, queued: false,
        folded: true, draftLength: appendedLength,
      })
      await tick()
      expect(await reverseRpc(fake, { action: 'status' })).toMatchObject({ draftLength: appendedLength })
      expect(frameContaining(stdout, appendedToken)).toContain(appendedToken)
      expect(latestPlainFrame(stdout)).not.toContain('(extra 7)')

      // Enter expands every live pill and attaches the kept image; no token reaches the model.
      stdin.write('\r')
      await tick()
      await waitFor(() => queries.length === 1)
      expect(queryText(queries[0]!)).toBe(`${existingPaste}${insertedText}\n${appendedText}`)
      const blocks = queries[0]!.contentBlocks as Array<{ type?: string }> | undefined
      expect(blocks?.filter(block => block.type === 'image')).toHaveLength(1)
      expect(JSON.stringify(queries[0])).not.toContain('[Pasted #')
      expect(JSON.stringify(queries[0])).not.toContain('[Image #')
    } finally {
      app.unmount()
      await tick()
    }
  }, 20_000)

  it('submits a folded idle insert as the full expanded text', async () => {
    const queries: Array<Record<string, unknown>> = []
    const { fake, app, stdout } = mounted({
      'session/query': (params: Record<string, unknown>) => {
        queries.push(params)
        return { kind: 'prompt', messageId: `m${queries.length}` }
      },
    })
    const externalPrompt = [
      '<emacs-context>',
      ...Array.from({ length: 10 }, (_, index) => `(line ${index + 1})`),
      '</emacs-context>',
    ].join('\n')
    try {
      await tick()
      expect(await reverseRpc(fake, { action: 'insert', text: externalPrompt, submit: true })).toEqual({
        ok: true, applied: 'submitted', submitted: true, queued: false, folded: true, draftLength: 0,
      })
      await waitFor(() => queries.length === 1)
      expect(queryText(queries[0]!)).toBe(externalPrompt)
      expect(queryText(queries[0]!)).not.toContain('[Pasted #')
      expect(await reverseRpc(fake, { action: 'status' })).toMatchObject({ draftLength: 0 })
      await tick()
      expect(latestPlainFrame(stdout)).not.toContain('[Pasted #')
    } finally {
      app.unmount()
      await tick()
    }
  }, 20_000)

  it('queues busy folded inserts raw and keeps busy non-queue inserts folded for a later submit', async () => {
    const queries: Array<Record<string, unknown>> = []
    const { fake, controller, app, stdin, stdout } = mounted({
      'session/query': (params: Record<string, unknown>) => {
        queries.push(params)
        return { kind: 'prompt', messageId: `m${queries.length}` }
      },
    })
    const queuedText = [
      '<emacs-context>',
      ...Array.from({ length: 8 }, (_, index) => `(queued ${index + 1})`),
      '</emacs-context>',
    ].join('\n')
    const deferredText = [
      '<emacs-context>',
      ...Array.from({ length: 8 }, (_, index) => `(deferred ${index + 1})`),
      '</emacs-context>',
    ].join('\n')
    try {
      await tick()
      const sessionId = controller.getSnapshot().sessionId
      expect(await reverseRpc(fake, { action: 'insert', text: 'keep' })).toEqual({
        ok: true, applied: 'inserted', submitted: false, queued: false, folded: false, draftLength: 4,
      })
      fake.notify('session.status', { sessionId, status: 'running' })
      await tick()
      expect(await reverseRpc(fake, { action: 'status' })).toMatchObject({ state: 'busy', draftLength: 4 })

      expect(await reverseRpc(fake, {
        action: 'insert', text: queuedText, submit: true, queue: true,
      })).toEqual({
        ok: true, applied: 'queued', submitted: false, queued: true, folded: false, draftLength: 4,
      })
      expect(controller.getSnapshot().queuedPrompts).toEqual([queuedText])
      expect(await reverseRpc(fake, { action: 'status' })).toMatchObject({ state: 'busy', draftLength: 4 })
      await tick()
      expect(latestPlainFrame(stdout)).not.toContain('[Pasted #')

      const token = '[Pasted #1 · 10 lines]'
      expect(await reverseRpc(fake, { action: 'insert', text: deferredText, submit: true })).toEqual({
        ok: true, applied: 'inserted', submitted: false, queued: false,
        reason: 'busy', folded: true, draftLength: 4 + token.length,
      })
      expect(await reverseRpc(fake, { action: 'status' })).toMatchObject({
        state: 'busy', draftLength: 4 + token.length,
      })
      await tick()
      expect(frameContaining(stdout, token)).toContain(token)
      expect(latestPlainFrame(stdout)).not.toContain('(deferred 8)')
      expect(queries).toHaveLength(0)

      // A later manual Enter expands the retained pill to the full payload.
      fake.notify('session.status', { sessionId, status: 'idle' })
      await tick()
      stdin.write('\r')
      await tick()
      await waitFor(() => queries.length === 1)
      expect(queryText(queries[0]!)).toBe(`keep${deferredText}`)
      expect(queryText(queries[0]!)).not.toContain('[Pasted #')
      expect(await reverseRpc(fake, { action: 'status' })).toMatchObject({ draftLength: 0 })
      expect(controller.getSnapshot().queuedPrompts).toEqual([queuedText])
    } finally {
      app.unmount()
      await tick()
    }
  }, 20_000)

  it('restores the previous draft and its pills with Ctrl+Z after a folded insert', async () => {
    const queries: Array<Record<string, unknown>> = []
    const { fake, app, stdin, stdout } = mounted({
      'session/query': (params: Record<string, unknown>) => {
        queries.push(params)
        return { kind: 'prompt', messageId: `m${queries.length}` }
      },
    })
    const existingPaste = Array.from({ length: 10 }, (_, index) => `prior ${index + 1}`).join('\n')
    const appendedText = [
      '<emacs-context>',
      ...Array.from({ length: 8 }, (_, index) => `(undone ${index + 1})`),
      '</emacs-context>',
    ].join('\n')
    try {
      await tick()
      stdin.write(`\x1b[200~${existingPaste}\x1b[201~`)
      await tick()
      expect(frameContaining(stdout, '[Pasted #1 · 10 lines]')).toContain('[Pasted #1 · 10 lines]')
      const baseLength = '[Pasted #1 · 10 lines]'.length
      expect(await reverseRpc(fake, { action: 'status' })).toMatchObject({ draftLength: baseLength })

      const token = '[Pasted #2 · 10 lines]'
      expect(await reverseRpc(fake, { action: 'insert', text: appendedText, mode: 'append' })).toEqual({
        ok: true, applied: 'appended', submitted: false, queued: false,
        folded: true, draftLength: baseLength + 1 + token.length,
      })
      await tick()
      expect(latestPlainFrame(stdout)).toContain('[Pasted #2 · 10 lines]')

      stdin.write('\x1a')
      await tick()
      expect(await reverseRpc(fake, { action: 'status' })).toMatchObject({ draftLength: baseLength })
      await tick()
      expect(latestPlainFrame(stdout)).toContain('[Pasted #1 · 10 lines]')
      expect(latestPlainFrame(stdout)).not.toContain('[Pasted #2')

      // The restored pill is still live; the undone insert's payload was pruned.
      stdin.write('\r')
      await tick()
      await waitFor(() => queries.length === 1)
      expect(queryText(queries[0]!)).toBe(existingPaste)
      expect(JSON.stringify(queries[0])).not.toContain('[Pasted #')
    } finally {
      app.unmount()
      await tick()
    }
  }, 20_000)

  it('folds large mode:replace inserts with force after guarding a non-empty draft', async () => {
    const queries: Array<Record<string, unknown>> = []
    const { fake, app, stdin, stdout } = mounted({
      'session/query': (params: Record<string, unknown>) => {
        queries.push(params)
        return { kind: 'prompt', messageId: `m${queries.length}` }
      },
    })
    const replacement = [
      '<emacs-context>',
      ...Array.from({ length: 8 }, (_, index) => `(replacement ${index + 1})`),
      '</emacs-context>',
    ].join('\n')
    try {
      await tick()
      expect(await reverseRpc(fake, { action: 'insert', text: 'old draft' })).toEqual({
        ok: true, applied: 'inserted', submitted: false, queued: false, folded: false, draftLength: 9,
      })
      expect(await reverseRpc(fake, { action: 'insert', text: replacement, mode: 'replace' })).toEqual({
        ok: false, reason: 'draft-non-empty', detail: 'composer already contains draft text',
      })
      expect(await reverseRpc(fake, { action: 'status' })).toMatchObject({ draftLength: 9 })
      expect(latestPlainFrame(stdout)).not.toContain('[Pasted #')

      const token = '[Pasted #1 · 10 lines]'
      expect(await reverseRpc(fake, {
        action: 'insert', text: replacement, mode: 'replace', force: true,
      })).toEqual({
        ok: true, applied: 'replaced', submitted: false, queued: false,
        folded: true, draftLength: token.length,
      })
      await tick()
      expect(await reverseRpc(fake, { action: 'status' })).toMatchObject({ draftLength: token.length })
      expect(frameContaining(stdout, token)).toContain(token)
      expect(latestPlainFrame(stdout)).not.toContain('old draft')
      expect(latestPlainFrame(stdout)).not.toContain('(replacement 8)')

      stdin.write('\r')
      await tick()
      await waitFor(() => queries.length === 1)
      expect(queryText(queries[0]!)).toBe(replacement)
      expect(queryText(queries[0]!)).not.toContain('[Pasted #')
    } finally {
      app.unmount()
      await tick()
    }
  }, 20_000)
})
