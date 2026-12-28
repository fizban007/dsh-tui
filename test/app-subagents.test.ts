import { PassThrough, Writable } from 'node:stream'
import React from 'react'
import { render } from 'ink'
import { describe, expect, it, vi } from 'vitest'
import { App } from '../src/ui/App.js'
import { SessionController } from '../src/ui/controller.js'
import { BRIDGE_METHODS, BRIDGE_UI_CONTROL_REQUEST, type UiControlResponse } from '../src/core/bridge-contract.js'
import type { ProfileOverlayKeyResult, ProfileOverlaySpec } from '../src/profiles/types.js'
import { makeFakeConnection } from './support/fixtures.js'

class Capture extends Writable {
  isTTY = false
  columns = 100
  rows = 24
  private readonly chunks: string[] = []
  override _write(chunk: unknown, _encoding: BufferEncoding, callback: (error?: Error | null) => void): void {
    this.chunks.push(String(chunk))
    callback()
  }
  text(): string { return this.chunks.join('') }
  frames(): string[] { return this.chunks.filter(chunk => chunk.trim().length > 0) }
  lastFrame(): string { return this.frames().at(-1) ?? '' }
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

const tick = (): Promise<void> => new Promise(resolve => { setTimeout(resolve, 25) })
const escSettle = (): Promise<void> => new Promise(resolve => { setTimeout(resolve, 90) })

function plainFrame(text: string): string {
  return text
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '')
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '')
}

function occurrences(text: string, needle: string): number {
  return text.split(needle).length - 1
}

function rawChild(id: string, path: string, overrides: Record<string, any> = {}): Record<string, any> {
  return {
    kind: 'child', id, parentId: 'root', depth: 1, path, name: path, label: `${path} task`,
    mode: 'continuable', provider: 'spawn', status: 'running',
    timing: { settledMs: 1000, elapsedMs: 3000, lastTurnCompleted: false },
    tokens: { uncachedInputTokens: 10, outputTokens: 20, cacheReadTokens: 0, cacheWriteTokens: 0, total: 30 },
    ...overrides,
  }
}

function snapshotReply(rows: Record<string, any>[], capacity = { running: rows.filter(row => row.status === 'running').length, limit: 8 }): Record<string, unknown> {
  return { sessionId: 'sess-1', capacity, descendants: rows }
}

function transcriptReply(childSessionId: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    sessionId: 'sess-1',
    childSessionId,
    name: 'alpha',
    path: 'alpha',
    label: 'Alpha task',
    mode: 'continuable',
    provider: 'spawn',
    parentId: 'sess-1',
    depth: 1,
    status: 'running',
    timing: { settledMs: 1000, elapsedMs: 3000, lastTurnCompleted: false },
    tokens: { uncachedInputTokens: 10, outputTokens: 20, cacheReadTokens: 0, cacheWriteTokens: 0, total: 30 },
    lastTurnCompleted: false,
    continuable: true,
    canSteer: true,
    inheritedEventCount: 1,
    eventCount: 3,
    truncated: false,
    rows: [
      { kind: 'user', turn: 1, step: 1, text: 'parent prompt', inherited: true },
      { kind: 'assistant', turn: 1, step: 1, text: 'parent answer', inherited: true },
      { kind: 'user', turn: 2, step: 1, text: 'child prompt' },
      { kind: 'tool-call', turn: 2, step: 1, tool: 'read', callId: 'c1', argsSummary: 'src/live.ts' },
      { kind: 'tool-result', turn: 2, step: 1, tool: 'read', callId: 'c1', ok: true, text: 'file body' },
    ],
    ...overrides,
  }
}

function mountApp(
  controller: SessionController,
  options: { fullscreen?: boolean; columns?: number; rows?: number; tty?: boolean; debug?: boolean } = {},
): { app: ReturnType<typeof render>; stdin: PassThrough; stdout: Capture; stderr: Capture } {
  const stdin = fakeStdin()
  const stdout = new Capture()
  const stderr = new Capture()
  stdout.isTTY = options.tty ?? true
  stdout.columns = options.columns ?? 100
  stdout.rows = options.rows ?? 24
  const app = render(React.createElement(App, {
    controller, profileName: 'dst', fullscreen: options.fullscreen ?? true,
    persistPreferences: () => ({ ok: true }),
  }), {
    stdout: stdout as unknown as NodeJS.WritableStream,
    stdin: stdin as unknown as NodeJS.ReadableStream,
    stderr: stderr as unknown as NodeJS.WritableStream,
    exitOnCtrlC: false,
    interactive: false,
    patchConsole: false,
    ...(options.debug === false ? {} : { debug: true }),
  })
  return { app, stdin, stdout, stderr }
}

function screenRows(frame: string): string[] {
  return plainFrame(frame).split('\n').map(row => row.trimEnd())
}

async function runCommand(stdin: PassThrough, command: string): Promise<void> {
  stdin.write(command)
  await tick()
  stdin.write('\r')
  await tick()
  await tick()
}

async function reverseRpc(fake: ReturnType<typeof makeFakeConnection>, request: unknown): Promise<UiControlResponse> {
  return await fake.request(BRIDGE_UI_CONTROL_REQUEST, request) as UiControlResponse
}

function setup(options: {
  snapshot?: (params: any, call: number) => unknown
  transcript?: (params: any, call: number) => unknown
  cancel?: (params: any) => unknown
  steer?: (params: any) => unknown
  methods?: readonly string[]
  initialSnapshot?: Record<string, any>
} = {}) {
  let snapshotCalls = 0
  const transcriptCalls: any[] = []
  const cancelCalls: any[] = []
  const steerCalls: any[] = []
  let currentSessionId = ''
  const stamp = (reply: unknown): unknown => {
    if (reply !== null && typeof reply === 'object' && typeof (reply as any).then === 'function') {
      return (reply as Promise<unknown>).then(stamp)
    }
    if (currentSessionId.length === 0 || reply === null || typeof reply !== 'object') return reply
    return { ...(reply as Record<string, unknown>), sessionId: currentSessionId }
  }
  const initial = options.initialSnapshot ?? snapshotReply([
    rawChild('aaaaaaaa-1111', 'alpha'),
    rawChild('cccccccc-3333', 'writer', { status: 'inactive', timing: { settledMs: 500, elapsedMs: 500, lastTurnCompleted: true } }),
  ])
  const fake = makeFakeConnection({
    [BRIDGE_METHODS.dstSubagents]: (params: any) => {
      snapshotCalls += 1
      if (options.snapshot !== undefined) return stamp(options.snapshot(params, snapshotCalls))
      return stamp(initial)
    },
    [BRIDGE_METHODS.dstSubagentTranscript]: (params: any) => {
      transcriptCalls.push(params)
      if (options.transcript !== undefined) {
        const result = options.transcript(params, transcriptCalls.length)
        if (result !== null && typeof result === 'object' && typeof (result as any).then === 'function') {
          return (result as Promise<unknown>).then(stamp)
        }
        return stamp(result)
      }
      return stamp(transcriptReply(params.childSessionId, {
        name: params.childSessionId === 'cccccccc-3333' ? 'writer' : 'alpha',
      }))
    },
    [BRIDGE_METHODS.dstSubagentCancel]: (params: any) => {
      cancelCalls.push(params)
      return options.cancel === undefined ? { cancelled: true } : options.cancel(params)
    },
    [BRIDGE_METHODS.dstSubagentSteer]: (params: any) => {
      steerCalls.push(params)
      if (options.steer === undefined) return stamp({ messageId: 'steer-msg' })
      const result = options.steer(params)
      if (result !== null && typeof result === 'object' && typeof (result as any).then === 'function') {
        return (result as Promise<unknown>).then(stamp)
      }
      return stamp(result)
    },
    'session/close': () => ({}),
    'session/query': () => ({ kind: 'prompt', messageId: 'm1' }),
  }, {
    methods: options.methods ?? [
      'session/cancel', 'session/close', BRIDGE_METHODS.dstSubagents,
      BRIDGE_METHODS.dstSubagentTranscript, BRIDGE_METHODS.dstSubagentCancel,
      BRIDGE_METHODS.dstSubagentSteer,
    ],
    profile: { name: 'dst', dshProfile: 'dst', cwd: '/tmp', dshHome: '/tmp/.dsh', patches: [], env: {} },
  })
  const controller = new SessionController(fake.connection)
  currentSessionId = controller.getSnapshot().sessionId
  return {
    fake, controller, transcriptCalls, cancelCalls, steerCalls,
    snapshotCalls: () => snapshotCalls,
  }
}

describe('mounted App subagents overlay', () => {
  it('opens /subagents, moves selection with j/k, loads the transcript on Enter and returns with b', async () => {
    let resolveTranscript: ((value: unknown) => void) | undefined
    const { controller, transcriptCalls } = setup({
      transcript: (params, call) => call === 1
        ? new Promise(resolve => { resolveTranscript = () => resolve(transcriptReply(params.childSessionId)) })
        : transcriptReply(params.childSessionId),
    })
    expect(controller.profile.id).toBe('dst')
    const { app, stdin, stdout } = mountApp(controller, { columns: 100, rows: 24 })
    try {
      await tick()
      await runCommand(stdin, '/subagents')
      await vi.waitFor(() => expect(plainFrame(stdout.lastFrame())).toContain('[Subagents]'))
      let frame = plainFrame(stdout.lastFrame())
      expect(frame).toContain('Subagents (1 running · 1 recent)')
      expect(frame).toContain('capacity 1/8')
      expect(frame).toContain('▸ #1')
      expect(frame).toContain('alpha')
      expect(frame).toContain('#2')
      expect(frame).toContain('writer')
      expect(frame).toContain('j/k select')
      expect(frame).toContain('Enter transcript')
      expect(frame).toContain('c cancel')
      expect(frame).toContain('Esc close')
      expect(frame).not.toContain('Ask anything')
      expect(screenRows(stdout.lastFrame())).toHaveLength(24)
      // j selects the second row, k returns to the first.
      stdin.write('j')
      await tick()
      frame = plainFrame(stdout.lastFrame())
      expect(frame).toContain('▸ #2')
      stdin.write('k')
      await tick()
      frame = plainFrame(stdout.lastFrame())
      expect(frame).toContain('▸ #1')
      // Enter switches to Transcript and shows a loading state until the RPC resolves.
      stdin.write('\r')
      await vi.waitFor(() => expect(plainFrame(stdout.lastFrame())).toContain('[Transcript]'))
      frame = plainFrame(stdout.lastFrame())
      expect(frame).toContain('Loading transcript…')
      expect(transcriptCalls).toEqual([{ sessionId: controller.getSnapshot().sessionId, childSessionId: 'aaaaaaaa-1111' }])
      expect(screenRows(stdout.lastFrame())).toHaveLength(24)
      resolveTranscript?.(undefined)
      await vi.waitFor(() => expect(plainFrame(stdout.lastFrame())).toContain('child prompt'))
      frame = plainFrame(stdout.lastFrame())
      expect(frame).toContain('parent prompt')
      expect(frame).toContain('inherited from fork parent')
      expect(frame).toContain('child transcript')
      expect(frame).toContain('file body')
      expect(screenRows(stdout.lastFrame())).toHaveLength(24)
      // b returns to the list with the selection preserved.
      stdin.write('b')
      await vi.waitFor(() => expect(plainFrame(stdout.lastFrame())).toContain('[Subagents]'))
      frame = plainFrame(stdout.lastFrame())
      expect(frame).toContain('▸ #1')
      expect(frame).toContain('capacity 1/8')
      // Tab switches to Transcript and loads immediately when the transcript resolves.
      stdin.write('\t')
      await vi.waitFor(() => expect(plainFrame(stdout.lastFrame())).toContain('[Transcript]'))
      await vi.waitFor(() => expect(plainFrame(stdout.lastFrame())).toContain('child prompt'))
      stdin.write('\t')
      await vi.waitFor(() => expect(plainFrame(stdout.lastFrame())).toContain('[Subagents]'))
      // q closes the overlay and returns to the composer.
      stdin.write('q')
      await vi.waitFor(() => expect(plainFrame(stdout.lastFrame())).toContain('Ask anything'))
      frame = plainFrame(stdout.lastFrame())
      expect(frame).not.toContain('[Subagents]')
      expect(frame).not.toContain('[Transcript]')
      expect(screenRows(stdout.lastFrame())).toHaveLength(24)
    } finally {
      app.unmount()
      await tick()
    }
  }, 30_000)

  it('cancels the selected running child with a flash notice and refresh, and is polite when not running', async () => {
    let running = true
    const { controller, cancelCalls, snapshotCalls } = setup({
      snapshot: () => snapshotReply([
        rawChild('aaaaaaaa-1111', 'alpha', {
          status: running ? 'running' : 'idle',
          timing: { settledMs: 1000, elapsedMs: 3000, lastTurnCompleted: false },
        }),
      ]),
      cancel: () => {
        running = false
        return { cancelled: true }
      },
    })
    const { app, stdin, stdout } = mountApp(controller, { columns: 100, rows: 24 })
    try {
      await tick()
      await runCommand(stdin, '/subagents')
      await vi.waitFor(() => expect(plainFrame(stdout.lastFrame())).toContain('[Subagents]'))
      const initialSnapshots = snapshotCalls()
      stdin.write('c')
      await vi.waitFor(() => expect(plainFrame(stdout.lastFrame())).toContain('Cancellation requested'))
      const frame = plainFrame(stdout.lastFrame())
      expect(frame).toContain('Cancellation requested for subagent #1 (aaaaaaaa)')
      expect(cancelCalls).toEqual([{
        sessionId: controller.getSnapshot().sessionId,
        targetSessionId: 'aaaaaaaa-1111',
      }])
      expect(snapshotCalls()).toBeGreaterThan(initialSnapshots)
      expect(frame).toContain('idle')
      expect(frame).toContain('▸ #1')
      // A second c on the now-idle child is polite and sends no new cancel request.
      stdin.write('c')
      await vi.waitFor(() => expect(plainFrame(stdout.lastFrame())).toContain('is not running'))
      expect(cancelCalls).toHaveLength(1)
      expect(plainFrame(stdout.lastFrame())).toContain('Subagent #1 (aaaaaaaa) is not running')
      expect(screenRows(stdout.lastFrame())).toHaveLength(24)
    } finally {
      app.unmount()
      await tick()
    }
  }, 30_000)

  it('opens directly on Transcript for /subagents <target> and skips RPC for an external row', async () => {
    const { controller, transcriptCalls } = setup({
      initialSnapshot: snapshotReply([
        rawChild('aaaaaaaa-1111', 'alpha'),
        rawChild('bbbbbbbb-2222', 'alpha/beta', {
          parentId: 'aaaaaaaa-1111', depth: 2,
          timing: { settledMs: 500, elapsedMs: 1500, lastTurnCompleted: false },
        }),
      ]),
      transcript: (params) => transcriptReply(params.childSessionId, {
        name: 'alpha/beta',
        path: 'alpha/beta',
        label: 'Beta task',
        depth: 2,
      }),
    })
    const { app, stdin, stdout } = mountApp(controller, { columns: 100, rows: 24 })
    try {
      await tick()
      await runCommand(stdin, '/subagents alpha/beta')
      await vi.waitFor(() => expect(plainFrame(stdout.lastFrame())).toContain('[Transcript]'))
      await vi.waitFor(() => expect(plainFrame(stdout.lastFrame())).toContain('child prompt'))
      const frame = plainFrame(stdout.lastFrame())
      expect(frame).toContain('Subagent')
      expect(frame).not.toContain('[Subagents]') // only the inactive tab label is painted for Transcript? header shows both tabs
      expect(transcriptCalls).toEqual([{
        sessionId: controller.getSnapshot().sessionId,
        childSessionId: 'bbbbbbbb-2222',
      }])
      expect(screenRows(stdout.lastFrame())).toHaveLength(24)
    } finally {
      app.unmount()
      await tick()
    }
    const external = setup({
      initialSnapshot: snapshotReply([
        rawChild('eeeeeeee-4444', 'external-bot', { mode: 'external', status: 'external' }),
      ]),
    })
    const second = mountApp(external.controller, { columns: 100, rows: 24 })
    try {
      await tick()
      await runCommand(second.stdin, '/subagents external-bot')
      await vi.waitFor(() => expect(plainFrame(second.stdout.lastFrame())).toContain('External subagent'))
      expect(plainFrame(second.stdout.lastFrame())).toContain('no local transcript')
      expect(external.transcriptCalls).toEqual([])
    } finally {
      second.app.unmount()
      await tick()
    }
  }, 30_000)

  it('always closes with Ctrl+C even during loading and never reopens from a late response', async () => {
    let resolveTranscript: ((value: unknown) => void) | undefined
    const { controller } = setup({
      initialSnapshot: snapshotReply([rawChild('aaaaaaaa-1111', 'alpha')]),
      transcript: (params) => new Promise(resolve => {
        resolveTranscript = () => resolve(transcriptReply(params.childSessionId))
      }),
    })
    const { app, stdin, stdout } = mountApp(controller, { columns: 100, rows: 24 })
    try {
      await tick()
      await runCommand(stdin, '/subagents #1')
      await vi.waitFor(() => expect(plainFrame(stdout.lastFrame())).toContain('Loading transcript…'))
      stdin.write('\x03')
      await vi.waitFor(() => expect(plainFrame(stdout.lastFrame())).toContain('Ask anything'))
      resolveTranscript?.(undefined)
      await tick()
      await tick()
      const frame = plainFrame(stdout.lastFrame())
      expect(frame).not.toContain('[Transcript]')
      expect(frame).not.toContain('Loading transcript')
      expect(frame).toContain('Ask anything')
    } finally {
      app.unmount()
      await tick()
    }
  }, 30_000)

  it('fails closed for uiControl, preempts cleanly for approvals, and never reprints inline output', async () => {
    const { fake, controller } = setup({
      initialSnapshot: snapshotReply([rawChild('aaaaaaaa-1111', 'alpha')]),
    })
    const { app, stdin, stdout } = mountApp(controller, { columns: 100, rows: 24 })
    try {
      await tick()
      await runCommand(stdin, '/subagents')
      await vi.waitFor(() => expect(plainFrame(stdout.lastFrame())).toContain('[Subagents]'))
      expect(await reverseRpc(fake, { action: 'status' })).toMatchObject({
        ok: true, state: 'modal-open', modalKind: 'overlay', draftLength: 0,
      })
      expect(await reverseRpc(fake, { action: 'insert', text: 'blocked' })).toEqual({
        ok: false, reason: 'ui-blocked', modalKind: 'overlay',
      })
      const approvalPromise = fake.request('approval/request', { toolName: 'bash', reason: 'needs approval' })
      await vi.waitFor(() => {
        expect(controller.getSnapshot().pendingApproval).toBeDefined()
        expect(plainFrame(stdout.lastFrame())).toContain('Allow bash?')
      })
      expect(plainFrame(stdout.lastFrame())).not.toContain('[Subagents]')
      controller.answerApproval('rejected')
      await approvalPromise
      await vi.waitFor(() => expect(plainFrame(stdout.lastFrame())).toContain('[Subagents]'))
      stdin.write('\x1b')
      await escSettle()
      await vi.waitFor(() => expect(plainFrame(stdout.lastFrame())).toContain('Ask anything'))
      expect(await reverseRpc(fake, { action: 'status' })).toMatchObject({ ok: true, state: 'idle' })
    } finally {
      app.unmount()
      await tick()
    }

    // Inline: refreshing while the overlay is open never reprints settled rows.
    const inline = setup({
      initialSnapshot: snapshotReply([
        rawChild('aaaaaaaa-1111', 'alpha', { status: 'inactive', timing: { settledMs: 500, elapsedMs: 500, lastTurnCompleted: true } }),
      ]),
    })
    const mounted = mountApp(inline.controller, {
      fullscreen: false, columns: 100, rows: 30, tty: false, debug: false,
    })
    try {
      await tick()
      inline.controller.addInfo([[{ text: 'ENDMARK' }]])
      await tick()
      await tick()
      expect(occurrences(mounted.stdout.text(), 'ENDMARK')).toBe(1)
      await runCommand(mounted.stdin, '/subagents')
      await vi.waitFor(() => expect(inline.snapshotCalls()).toBeGreaterThanOrEqual(1))
      await tick()
      await tick()
      expect(occurrences(mounted.stdout.text(), 'ENDMARK')).toBe(1)
      mounted.stdin.write('r')
      await vi.waitFor(() => expect(inline.snapshotCalls()).toBeGreaterThanOrEqual(2))
      await tick()
      await tick()
      expect(occurrences(mounted.stdout.text(), 'ENDMARK')).toBe(1)
      mounted.stdin.write('q')
      await tick()
      await tick()
      expect(occurrences(mounted.stdout.text(), 'ENDMARK')).toBe(1)
    } finally {
      mounted.app.unmount()
      await tick()
    }
  }, 30_000)

  it('falls back to the static card on an older cancel-only bridge', async () => {
    const { fake, controller } = setup({
      methods: ['session/cancel', BRIDGE_METHODS.dstSubagentCancel],
    })
    const sessionId = controller.getSnapshot().sessionId
    fake.notify('dsh-tui/subagent-progress', {
      sessionId, childId: 'aaaaaaaa-1111', targetSessionId: 'aaaaaaaa-1111',
      runId: 'r1', provider: 'explorer', phase: 'start',
    })
    const { app, stdin, stdout } = mountApp(controller, { columns: 100, rows: 24 })
    try {
      await tick()
      await runCommand(stdin, '/subagents')
      await vi.waitFor(() => expect(plainFrame(stdout.lastFrame())).toContain('Subagents (1 running)'))
      const frame = plainFrame(stdout.lastFrame())
      expect(frame).not.toContain('[Subagents]')
      expect(frame).toContain('#1')
      expect(frame).toContain('explorer')
      expect(fake.calls.filter(([method]) => method === BRIDGE_METHODS.dstSubagents)).toEqual([])
    } finally {
      app.unmount()
      await tick()
    }
  }, 30_000)

  it('chains auto-refresh without overlap and stops on close, approval preemption and session switch', async () => {
    vi.useFakeTimers()
    let resolveSecond: ((value: unknown) => void) | undefined
    const runningSnapshot = () => snapshotReply([rawChild('aaaaaaaa-1111', 'alpha')])
    const { fake, controller, snapshotCalls } = setup({
      snapshot: (_params, call) => {
        if (call === 1) return runningSnapshot()
        if (call === 2) return new Promise(resolve => { resolveSecond = () => resolve(runningSnapshot()) })
        return runningSnapshot()
      },
    })
    const { app, stdin, stdout } = mountApp(controller, { columns: 100, rows: 24 })
    try {
      await vi.advanceTimersByTimeAsync(40)
      stdin.write('/subagents')
      await vi.advanceTimersByTimeAsync(40)
      stdin.write('\r')
      await vi.advanceTimersByTimeAsync(80)
      await vi.waitFor(() => expect(plainFrame(stdout.lastFrame())).toContain('[Subagents]'))
      expect(snapshotCalls()).toBe(1)
      // The overlays's 1000ms auto-refresh starts one refresh; while it is pending no
      // further refresh may overlap even across several intervals.
      await vi.advanceTimersByTimeAsync(1000)
      expect(snapshotCalls()).toBe(2)
      await vi.advanceTimersByTimeAsync(5000)
      expect(snapshotCalls()).toBe(2)
      resolveSecond?.(undefined)
      await vi.advanceTimersByTimeAsync(0)
      await vi.advanceTimersByTimeAsync(999)
      expect(snapshotCalls()).toBe(2)
      await vi.advanceTimersByTimeAsync(1)
      expect(snapshotCalls()).toBe(3)
      // Approval preemption pauses the timer.
      const approvalPromise = fake.request('approval/request', { toolName: 'bash', reason: 'pause refresh' })
      await vi.advanceTimersByTimeAsync(20)
      expect(controller.getSnapshot().pendingApproval).toBeDefined()
      await vi.advanceTimersByTimeAsync(3000)
      expect(snapshotCalls()).toBe(3)
      controller.answerApproval('rejected')
      await approvalPromise
      await vi.advanceTimersByTimeAsync(10)
      await vi.advanceTimersByTimeAsync(1000)
      expect(snapshotCalls()).toBe(4)
      // Closing stops all refreshes.
      stdin.write('q')
      await vi.advanceTimersByTimeAsync(50)
      await vi.advanceTimersByTimeAsync(3000)
      expect(snapshotCalls()).toBe(4)
      expect(plainFrame(stdout.lastFrame())).toContain('Ask anything')
    } finally {
      app.unmount()
      await vi.advanceTimersByTimeAsync(30)
      vi.useRealTimers()
    }
  }, 30_000)

  it('stops auto-refresh on session switch and discards a late refresh reply', async () => {
    vi.useFakeTimers()
    let resolveRefresh: ((value: unknown) => void) | undefined
    const runningSnapshot = () => snapshotReply([rawChild('aaaaaaaa-1111', 'alpha')])
    const { controller, snapshotCalls } = setup({
      snapshot: (_params, call) => call === 1
        ? runningSnapshot()
        : new Promise(resolve => { resolveRefresh = () => resolve(runningSnapshot()) }),
    })
    const { app, stdin, stdout } = mountApp(controller, { columns: 100, rows: 24 })
    try {
      await vi.advanceTimersByTimeAsync(40)
      stdin.write('/subagents')
      await vi.advanceTimersByTimeAsync(40)
      stdin.write('\r')
      await vi.advanceTimersByTimeAsync(80)
      await vi.waitFor(() => expect(plainFrame(stdout.lastFrame())).toContain('[Subagents]'))
      await vi.advanceTimersByTimeAsync(1000)
      expect(snapshotCalls()).toBe(2)
      await controller.newSession()
      await vi.advanceTimersByTimeAsync(80)
      expect(plainFrame(stdout.lastFrame())).toContain('Ask anything')
      expect(plainFrame(stdout.lastFrame())).not.toContain('[Subagents]')
      resolveRefresh?.(undefined)
      await vi.advanceTimersByTimeAsync(3000)
      expect(snapshotCalls()).toBe(2)
      expect(plainFrame(stdout.lastFrame())).not.toContain('[Subagents]')
    } finally {
      app.unmount()
      await vi.advanceTimersByTimeAsync(30)
      vi.useRealTimers()
    }
  }, 30_000)

  it('omits auto-refresh entirely when the snapshot has no running children', async () => {
    vi.useFakeTimers()
    const { controller, snapshotCalls } = setup({
      initialSnapshot: snapshotReply([
        rawChild('aaaaaaaa-1111', 'alpha', {
          status: 'inactive', timing: { settledMs: 500, elapsedMs: 500, lastTurnCompleted: true },
        }),
      ]),
    })
    const { app, stdin, stdout } = mountApp(controller, { columns: 100, rows: 24 })
    try {
      await vi.advanceTimersByTimeAsync(40)
      stdin.write('/subagents')
      await vi.advanceTimersByTimeAsync(40)
      stdin.write('\r')
      await vi.advanceTimersByTimeAsync(80)
      await vi.waitFor(() => expect(plainFrame(stdout.lastFrame())).toContain('[Subagents]'))
      expect(snapshotCalls()).toBe(1)
      await vi.advanceTimersByTimeAsync(5000)
      expect(snapshotCalls()).toBe(1)
    } finally {
      app.unmount()
      await vi.advanceTimersByTimeAsync(30)
      vi.useRealTimers()
    }
  }, 30_000)

  it('gives a custom profile onKey first refusal, honors explicit close, and fences async key results', async () => {
    const { controller } = setup()
    const seen: Array<{ key: any; ctx: any }> = []
    let resolveAsyncKey: (() => void) | undefined
    const makeSpec = (title: string, body: string): ProfileOverlaySpec => ({
      title,
      tabs: [{ id: 'a', label: 'A', render: () => [{ spans: [{ text: body }] }] }],
      onKey: (key, ctx) => {
        seen.push({ key, ctx })
        if (key.chunk === 'x') return { handled: true, spec: makeSpec('Updated', 'UPDATED BODY') }
        if (key.chunk === 'w') {
          return new Promise(resolve => {
            resolveAsyncKey = () => resolve({ handled: true, spec: makeSpec('Async', 'ASYNC BODY') })
          })
        }
        // Even a profile that claims Ctrl+C must not stop the core from closing.
        if (key.ctrl && key.chunk === 'c') return { handled: true, close: false }
        return { handled: false }
      },
    })
    controller.profile = {
      ...controller.profile,
      commands: [
        ...(controller.profile.commands ?? []),
        { name: '/custom', about: 'custom overlay', group: 'Session', kind: 'local' },
      ],
      handleCommand: (name, _raw, _args, ctrl) => {
        if (name !== '/custom') return false
        ctrl.openOverlay?.(makeSpec('Custom', 'CUSTOM BODY'))
        return true
      },
    }
    const { app, stdin, stdout } = mountApp(controller, { columns: 100, rows: 24 })
    try {
      await tick()
      await runCommand(stdin, '/custom')
      await vi.waitFor(() => expect(plainFrame(stdout.lastFrame())).toContain('CUSTOM BODY'))
      stdin.write('x')
      await vi.waitFor(() => expect(plainFrame(stdout.lastFrame())).toContain('UPDATED BODY'))
      expect(seen[0]?.key).toMatchObject({ chunk: 'x', enter: false, tab: false, shiftTab: false })
      expect(seen[0]?.ctx).toMatchObject({ tabIndex: 0, scroll: 0 })
      expect(seen[0]?.ctx.viewportRows).toBeGreaterThan(0)
      // Start an async key handler, close via Ctrl+C, then resolve: no stale update reopens.
      stdin.write('w')
      await tick()
      expect(seen.at(-1)?.key.chunk).toBe('w')
      stdin.write('\x03')
      await vi.waitFor(() => expect(plainFrame(stdout.lastFrame())).toContain('Ask anything'))
      resolveAsyncKey?.()
      await tick()
      await tick()
      expect(plainFrame(stdout.lastFrame())).not.toContain('ASYNC BODY')
      expect(plainFrame(stdout.lastFrame())).toContain('Ask anything')
    } finally {
      app.unmount()
      await tick()
    }
  }, 30_000)

  it('edits/pastes inline steer input, toggles delivery, and Enter sends with a receipt and refresh', async () => {
    let resolveSteer: ((value: unknown) => void) | undefined
    const { controller, steerCalls, snapshotCalls } = setup({
      initialSnapshot: snapshotReply([rawChild('aaaaaaaa-1111', 'alpha')]),
      steer: () => new Promise(resolve => { resolveSteer = resolve }),
    })
    const sessionId = controller.getSnapshot().sessionId
    const { app, stdin, stdout } = mountApp(controller, { columns: 100, rows: 24 })
    try {
      await tick()
      await runCommand(stdin, '/subagents')
      await vi.waitFor(() => expect(plainFrame(stdout.lastFrame())).toContain('[Subagents]'))
      expect(plainFrame(stdout.lastFrame())).not.toContain('Steer ▸')

      stdin.write('i')
      await vi.waitFor(() => expect(plainFrame(stdout.lastFrame())).toContain('Steer ▸'))
      let frame = plainFrame(stdout.lastFrame())
      expect(frame).toContain('Enter send')
      expect(frame).toContain('Tab steer/queue')
      expect(frame).toContain('Esc cancel')
      expect(frame).not.toContain('Ask anything')

      stdin.write('hello')
      await vi.waitFor(() => expect(plainFrame(stdout.lastFrame())).toContain('Steer ▸ hello▏'))
      stdin.write('\x1b[200~ world\x1b[201~')
      await vi.waitFor(() => expect(plainFrame(stdout.lastFrame())).toContain('Steer ▸ hello world▏'))
      stdin.write('\x7f')
      await vi.waitFor(() => expect(plainFrame(stdout.lastFrame())).toContain('Steer ▸ hello worl▏'))
      stdin.write('d')
      await vi.waitFor(() => expect(plainFrame(stdout.lastFrame())).toContain('Steer ▸ hello world▏'))
      stdin.write('\t')
      await vi.waitFor(() => expect(plainFrame(stdout.lastFrame())).toContain('Queue ▸ hello world▏'))

      const before = snapshotCalls()
      stdin.write('\r')
      await vi.waitFor(() => expect(plainFrame(stdout.lastFrame())).toContain('Sending…'))
      frame = plainFrame(stdout.lastFrame())
      expect(frame).toContain('Queue ▸ hello world▏')
      expect(steerCalls).toEqual([{
        sessionId, childSessionId: 'aaaaaaaa-1111', text: 'hello world', delivery: 'queue',
      }])

      resolveSteer?.({ messageId: 'msg-7' })
      await vi.waitFor(() => {
        expect(plainFrame(stdout.lastFrame())).toContain('Queue sent to subagent #1 (aaaaaaaa) · msg-7')
      })
      await vi.waitFor(() => expect(snapshotCalls()).toBeGreaterThan(before))
      frame = plainFrame(stdout.lastFrame())
      expect(frame).not.toContain('Queue ▸')
      expect(frame).toContain('[Subagents]')
      expect(frame).not.toContain('Ask anything')
      expect(screenRows(stdout.lastFrame())).toHaveLength(24)
    } finally {
      app.unmount()
      await tick()
    }
  }, 30_000)

  it('cancels input with Esc without closing, closes with Ctrl+C from input mode, and flashes on non-continuable children', async () => {
    const { controller, steerCalls } = setup({
      initialSnapshot: snapshotReply([rawChild('aaaaaaaa-1111', 'alpha')]),
    })
    const { app, stdin, stdout } = mountApp(controller, { columns: 100, rows: 24 })
    try {
      await tick()
      await runCommand(stdin, '/subagents')
      await vi.waitFor(() => expect(plainFrame(stdout.lastFrame())).toContain('[Subagents]'))
      stdin.write('i')
      await vi.waitFor(() => expect(plainFrame(stdout.lastFrame())).toContain('Steer ▸'))
      stdin.write('draft')
      await vi.waitFor(() => expect(plainFrame(stdout.lastFrame())).toContain('Steer ▸ draft▏'))
      stdin.write('\x1b')
      await escSettle()
      await tick()
      let frame = plainFrame(stdout.lastFrame())
      expect(frame).toContain('[Subagents]')
      expect(frame).not.toContain('Steer ▸')
      expect(frame).not.toContain('Ask anything')
      expect(frame).toContain('j/k select')

      stdin.write('s')
      await vi.waitFor(() => expect(plainFrame(stdout.lastFrame())).toContain('Steer ▸'))
      stdin.write('x')
      await vi.waitFor(() => expect(plainFrame(stdout.lastFrame())).toContain('Steer ▸ x▏'))
      stdin.write('\x03')
      await vi.waitFor(() => expect(plainFrame(stdout.lastFrame())).toContain('Ask anything'))
      frame = plainFrame(stdout.lastFrame())
      expect(frame).not.toContain('[Subagents]')
      expect(steerCalls).toEqual([])
    } finally {
      app.unmount()
      await tick()
    }

    const external = setup({
      initialSnapshot: snapshotReply([
        rawChild('ext-1', 'external-bot', { mode: 'external', status: 'external' }),
      ]),
    })
    const mounted = mountApp(external.controller, { columns: 100, rows: 24 })
    try {
      await tick()
      await runCommand(mounted.stdin, '/subagents')
      await vi.waitFor(() => expect(plainFrame(mounted.stdout.lastFrame())).toContain('[Subagents]'))
      mounted.stdin.write('i')
      await vi.waitFor(() => {
        expect(plainFrame(mounted.stdout.lastFrame())).toContain('is not continuable (mode external)')
      })
      const frame = plainFrame(mounted.stdout.lastFrame())
      expect(frame).not.toContain('Steer ▸')
      expect(external.steerCalls).toEqual([])
    } finally {
      mounted.app.unmount()
      await tick()
    }
  }, 30_000)

  it('pauses auto-refresh while inline input is active and resumes after Esc and after sending', async () => {
    vi.useFakeTimers()
    const runningSnapshot = () => snapshotReply([rawChild('aaaaaaaa-1111', 'alpha')])
    const { controller, snapshotCalls, steerCalls } = setup({ snapshot: () => runningSnapshot() })
    const { app, stdin, stdout } = mountApp(controller, { columns: 100, rows: 24 })
    try {
      await vi.advanceTimersByTimeAsync(40)
      stdin.write('/subagents')
      await vi.advanceTimersByTimeAsync(40)
      stdin.write('\r')
      await vi.advanceTimersByTimeAsync(80)
      await vi.waitFor(() => expect(plainFrame(stdout.lastFrame())).toContain('[Subagents]'))
      expect(snapshotCalls()).toBe(1)
      await vi.advanceTimersByTimeAsync(1000)
      expect(snapshotCalls()).toBe(2)

      stdin.write('i')
      await vi.advanceTimersByTimeAsync(20)
      expect(plainFrame(stdout.lastFrame())).toContain('Steer ▸')
      await vi.advanceTimersByTimeAsync(5000)
      expect(snapshotCalls()).toBe(2)
      stdin.write('typed')
      await vi.advanceTimersByTimeAsync(2000)
      expect(snapshotCalls()).toBe(2)

      stdin.write('\x1b')
      await vi.advanceTimersByTimeAsync(100)
      expect(plainFrame(stdout.lastFrame())).toContain('[Subagents]')
      expect(plainFrame(stdout.lastFrame())).not.toContain('Steer ▸')
      await vi.advanceTimersByTimeAsync(1000)
      expect(snapshotCalls()).toBe(3)

      stdin.write('i')
      await vi.advanceTimersByTimeAsync(20)
      stdin.write('done')
      await vi.advanceTimersByTimeAsync(20)
      stdin.write('\r')
      await vi.advanceTimersByTimeAsync(50)
      expect(steerCalls).toHaveLength(1)
      expect(steerCalls[0]).toMatchObject({ text: 'done', delivery: 'steer' })
      expect(plainFrame(stdout.lastFrame())).toContain('Steer sent to subagent #1 (aaaaaaaa)')
      expect(snapshotCalls()).toBe(4)
      await vi.advanceTimersByTimeAsync(1000)
      expect(snapshotCalls()).toBe(5)

      stdin.write('\x03')
      await vi.advanceTimersByTimeAsync(50)
      expect(plainFrame(stdout.lastFrame())).toContain('Ask anything')
    } finally {
      app.unmount()
      await vi.advanceTimersByTimeAsync(30)
      vi.useRealTimers()
    }
  }, 30_000)

  it('routes bracketed paste to a custom profile onPaste hook, fences stale async results, and ignores overlays without it', async () => {
    const { controller } = setup()
    const seen: Array<{ text: string; ctx: any }> = []
    let resolveAsyncPaste: (() => void) | undefined
    const makeSpec = (body: string, onPaste?: ProfileOverlaySpec['onPaste']): ProfileOverlaySpec => ({
      title: 'Paste',
      tabs: [{ id: 'a', label: 'A', render: () => [{ spans: [{ text: body }] }] }],
      ...(onPaste === undefined ? {} : { onPaste }),
    })
    const onPaste = (text: string, ctx: { tabIndex: number; scroll: number; viewportRows: number }): ProfileOverlayKeyResult | Promise<ProfileOverlayKeyResult> => {
      seen.push({ text, ctx })
      if (text === 'SYNC') return { handled: true, spec: makeSpec('PASTED SYNC', onPaste) }
      if (text === 'ASYNC') {
        return new Promise(resolve => {
          resolveAsyncPaste = () => resolve({ handled: true, spec: makeSpec('PASTED ASYNC', onPaste) })
        })
      }
      return { handled: true, spec: makeSpec(`PASTED ${text}`, onPaste) }
    }
    const hooked = makeSpec('PASTE BASE', onPaste)
    controller.profile = {
      ...controller.profile,
      commands: [
        ...(controller.profile.commands ?? []),
        { name: '/paste1', about: 'paste hook', group: 'Session', kind: 'local' },
        { name: '/paste2', about: 'no paste hook', group: 'Session', kind: 'local' },
      ],
      handleCommand: (name, _raw, _args, ctrl) => {
        if (name === '/paste1') {
          ctrl.openOverlay?.(hooked)
          return true
        }
        if (name === '/paste2') {
          ctrl.openOverlay?.(makeSpec('NO HOOK'))
          return true
        }
        return false
      },
    }
    const { app, stdin, stdout } = mountApp(controller, { columns: 100, rows: 24 })
    try {
      await tick()
      await runCommand(stdin, '/paste1')
      await vi.waitFor(() => expect(plainFrame(stdout.lastFrame())).toContain('PASTE BASE'))
      stdin.write('\x1b[200~SYNC\x1b[201~')
      await vi.waitFor(() => expect(plainFrame(stdout.lastFrame())).toContain('PASTED SYNC'))
      expect(seen[0]?.text).toBe('SYNC')
      expect(seen[0]?.ctx).toMatchObject({ tabIndex: 0, scroll: 0 })
      expect(seen[0]?.ctx.viewportRows).toBeGreaterThan(0)

      stdin.write('\x1b[200~ASYNC\x1b[201~')
      await vi.waitFor(() => expect(seen.map(entry => entry.text)).toContain('ASYNC'))
      stdin.write('\x03')
      await vi.waitFor(() => expect(plainFrame(stdout.lastFrame())).toContain('Ask anything'))
      resolveAsyncPaste?.()
      await tick()
      await tick()
      expect(plainFrame(stdout.lastFrame())).toContain('Ask anything')
      expect(plainFrame(stdout.lastFrame())).not.toContain('PASTED ASYNC')

      await runCommand(stdin, '/paste2')
      await vi.waitFor(() => expect(plainFrame(stdout.lastFrame())).toContain('NO HOOK'))
      stdin.write('\x1b[200~LEAK\x1b[201~')
      await tick()
      await tick()
      expect(plainFrame(stdout.lastFrame())).toContain('NO HOOK')
      expect(plainFrame(stdout.lastFrame())).not.toContain('LEAK')
      stdin.write('\x03')
      await vi.waitFor(() => expect(plainFrame(stdout.lastFrame())).toContain('Ask anything'))
    } finally {
      app.unmount()
      await tick()
    }
  }, 30_000)
})
