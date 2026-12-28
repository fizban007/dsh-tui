import { PassThrough, Writable } from 'node:stream'
import React from 'react'
import { render } from 'ink'
import { describe, expect, it, vi } from 'vitest'
import { App } from '../src/ui/App.js'
import { SessionController } from '../src/ui/controller.js'
import { BRIDGE_UI_CONTROL_REQUEST, type UiControlResponse } from '../src/core/bridge-contract.js'
import { makeFakeConnection } from './support/fixtures.js'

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

function rangeOf(frame: string): { first: number; last: number; total: number } | undefined {
  const match = /L(\d+)-(\d+)\/(\d+)/.exec(plainFrame(frame))
  if (match === null) return undefined
  return { first: Number(match[1]), last: Number(match[2]), total: Number(match[3]) }
}

function rawTask(overrides: Record<string, any> = {}): Record<string, any> {
  return {
    id: 't1', parent: null, title: 'Root group', description: '', status: 'active',
    progress: 0.5, done: [1, 2], timeShare: 1, remaining: null, mode: 'serial',
    note: '', details: '', priority: null, effectivePriority: null, kind: 'leaf',
    createdAt: 1, updatedAt: 1, ...overrides,
  }
}

function rawTree(overrides: Record<string, any> = {}): Record<string, any> {
  return {
    id: 'tree-1', title: 'Auth', description: 'Ship auth', createdAt: 1,
    progress: { progress: 0.5, status: 'active' },
    parts: {
      done: { fraction: 0.5, leaves: 1 }, active: { fraction: 0.5, leaves: 1 },
      pending: { fraction: 0, leaves: 0 }, blocked: { fraction: 0, leaves: 0 },
    },
    counts: { done: 1, active: 1, pending: 0, blocked: 0, paused: 0, retired: 0, total: 2 },
    tasks: [
      rawTask({ id: 'group', title: 'Root group', status: 'active', kind: 'group', progress: 0.5, effectivePriority: 'P1' }),
      rawTask({
        id: 'leaf', parent: 'group', title: 'Leaf task', status: 'done', kind: 'leaf',
        progress: 1, done: [1, 1], priority: 'P0', effectivePriority: 'P0',
      }),
    ],
    ...overrides,
  }
}

function rawReport(overrides: Record<string, any> = {}): Record<string, any> {
  return {
    id: 'report-1', level: 0, start: 1_000_000, end: 1_900_000,
    policy: JSON.stringify([900_000, 4, 4]), children: [], source: 'model',
    toolCount: 4, covered: 4, contextSeq: 1, workMs: 120_000,
    summary: { progress: ['Did the work'], uncertainties: ['Check edge'], userActions: ['Review'] },
    ...overrides,
  }
}

function rawSnapshot(overrides: Record<string, any> = {}): Record<string, any> {
  return {
    available: true, seq: 5, activeTreeId: 'tree-1',
    trees: [rawTree()],
    reports: [rawReport()],
    reportCounts: [{ level: 0, periodMs: 900_000, periodLabel: '15m', count: 1 }],
    annotationCount: 0, error: null, truncatedReports: 0,
    ...overrides,
  }
}

function tallSnapshot(): Record<string, any> {
  return rawSnapshot({
    trees: [rawTree({
      title: 'Tall tree',
      description: '',
      tasks: Array.from({ length: 45 }, (_, index) => rawTask({
        id: `task-${index}`, title: `Old task ${index}`, status: index === 0 ? 'active' : 'pending',
        kind: 'leaf', done: [0, 1], progress: 0,
      })),
    })],
  })
}

function shortReloadSnapshot(): Record<string, any> {
  return rawSnapshot({
    seq: 9,
    trees: [rawTree({
      title: 'Reloaded tree', description: '',
      tasks: [rawTask({ id: 'only', title: 'Reloaded task', status: 'done', done: [1, 1] })],
    })],
    reports: [],
  })
}

function rawSummaryOf(raw: Record<string, any>): Record<string, any> {
  return {
    ...raw,
    trees: (raw.trees as Record<string, any>[]).map(tree => ({
      ...tree,
      tasks: undefined,
    })),
  }
}

function mountApp(
  controller: SessionController,
  options: {
    fullscreen?: boolean
    columns?: number
    rows?: number
    tty?: boolean
    debug?: boolean
  } = {},
): {
  app: ReturnType<typeof render>
  stdin: PassThrough
  stdout: Capture
} {
  const stdin = fakeStdin()
  const stdout = new Capture()
  stdout.isTTY = options.tty ?? true
  stdout.columns = options.columns ?? 100
  stdout.rows = options.rows ?? 20
  const app = render(React.createElement(App, {
    controller, profileName: 'dst', fullscreen: options.fullscreen ?? true,
    persistPreferences: () => ({ ok: true }),
  }), {
    stdout: stdout as unknown as NodeJS.WritableStream,
    stdin: stdin as unknown as NodeJS.ReadableStream,
    stderr: new Capture() as unknown as NodeJS.WritableStream,
    exitOnCtrlC: false,
    interactive: false,
    patchConsole: false,
    ...(options.debug === false ? {} : { debug: true }),
  })
  return { app, stdin, stdout }
}

function setup(options: {
  initial?: Record<string, any>
  fullProvider?: (index: number, params: any) => unknown
} = {}) {
  const initial = options.initial ?? rawSnapshot()
  const requests: Array<{ method: string; params: any }> = []
  const fullRequests: any[] = []
  const queries: any[] = []
  const provider = options.fullProvider ?? (() => initial)
  const fake = makeFakeConnection({
    'timeline/state': (params: any) => {
      requests.push({ method: 'timeline/state', params })
      if (params?.detail === 'full') {
        const index = fullRequests.length
        fullRequests.push(params)
        return provider(index, params)
      }
      return rawSummaryOf(initial)
    },
    'session/query': (params: any) => {
      queries.push(params)
      return { kind: 'prompt', messageId: 'm1' }
    },
  }, {
    methods: ['session/cancel', 'timeline/state', 'session/set-permission'],
    profile: { name: 'dst', dshProfile: 'dst', cwd: '/tmp', dshHome: '/tmp/.dsh', patches: [], env: {} },
  })
  const controller = new SessionController(fake.connection)
  return { fake, controller, requests, fullRequests, queries }
}

async function runCommand(stdin: PassThrough, command: string): Promise<void> {
  stdin.write(command)
  await tick()
  stdin.write('\r')
  await tick()
  await tick()
  await tick()
}

async function reverseRpc(
  fake: ReturnType<typeof makeFakeConnection>,
  request: unknown,
): Promise<UiControlResponse> {
  return await fake.request(BRIDGE_UI_CONTROL_REQUEST, request) as UiControlResponse
}

describe('mounted App profile overlay (/timeline)', () => {
  it('opens /timeline as a fullscreen overlay with Tasks and Reports tabs and hides the composer', async () => {
    const { controller, fullRequests } = setup()
    expect(controller.profile.id).toBe('dst')
    const { app, stdin, stdout } = mountApp(controller, { columns: 100, rows: 20 })
    try {
      await tick()
      await runCommand(stdin, '/timeline')
      await vi.waitFor(() => {
        expect(plainFrame(stdout.lastFrame())).toContain('[Tasks]')
      })
      const frame = plainFrame(stdout.lastFrame())
      expect(frame).toContain('Timeline')
      expect(frame).toContain('[Tasks]')
      expect(frame).toContain('Reports')
      expect(frame).toContain('Auth')
      expect(frame).toContain('Root group')
      expect(frame).toContain('P0 Leaf task')
      expect(frame).toContain('Tab switch · r refresh · Esc close')
      expect(frame).toMatch(/L1-\d+\/\d+/)
      expect(frame).not.toContain('Ask anything')
      expect(fullRequests).toEqual([{ sessionId: controller.getSnapshot().sessionId, detail: 'full' }])
      // Fullscreen paints exactly `rows` lines: header + body + footer.
      const painted = frame.split('\n')
      expect(painted.filter((line, index) => index < painted.length - 1 || line.length > 0)).toHaveLength(20)
    } finally {
      app.unmount()
      await tick()
    }
  }, 20_000)

  it('cycles Tasks/Reports with Tab and Shift+Tab without cycling permission presets', async () => {
    const { controller } = setup()
    let cycles = 0
    ;(controller as unknown as { cyclePermission: () => Promise<unknown> }).cyclePermission = async () => {
      cycles += 1
      return { preset: 'read-only', label: 'read-only' }
    }
    const { app, stdin, stdout } = mountApp(controller, { columns: 100, rows: 20 })
    try {
      await tick()
      await runCommand(stdin, '/timeline')
      await vi.waitFor(() => expect(plainFrame(stdout.lastFrame())).toContain('[Tasks]'))
      stdin.write('\t')
      await tick()
      let frame = plainFrame(stdout.lastFrame())
      expect(frame).toContain('[Reports]')
      expect(frame).toContain('Did the work')
      expect(frame).toContain('Check edge')
      stdin.write('\t')
      await tick()
      expect(plainFrame(stdout.lastFrame())).toContain('[Tasks]')
      stdin.write('\x1b[Z')
      await tick()
      frame = plainFrame(stdout.lastFrame())
      expect(frame).toContain('[Reports]')
      expect(cycles).toBe(0)
      stdin.write('\x1b[Z')
      await tick()
      expect(plainFrame(stdout.lastFrame())).toContain('[Tasks]')
      expect(cycles).toBe(0)
    } finally {
      app.unmount()
      await tick()
    }
  }, 20_000)

  it('scrolls with arrows/j/k, pages with PgUp/PgDn/u/d/Space and jumps with Home/End/g/G', async () => {
    const { controller } = setup({ initial: tallSnapshot() })
    const { app, stdin, stdout } = mountApp(controller, { columns: 100, rows: 12 })
    try {
      await tick()
      await runCommand(stdin, '/timeline')
      await vi.waitFor(() => expect(plainFrame(stdout.lastFrame())).toContain('[Tasks]'))
      const at = (): { first: number; last: number; total: number } => {
        const range = rangeOf(stdout.lastFrame())
        expect(range).toBeDefined()
        return range!
      }
      const start = at()
      expect(start).toMatchObject({ first: 1, last: 10 })
      expect(start.total).toBeGreaterThan(10)
      stdin.write('j')
      await tick()
      expect(at()).toMatchObject({ first: 2, last: 11 })
      stdin.write('\x1b[B')
      await tick()
      expect(at()).toMatchObject({ first: 3, last: 12 })
      stdin.write('k')
      await tick()
      expect(at()).toMatchObject({ first: 2, last: 11 })
      stdin.write('\x1b[6~')
      await tick()
      expect(at()).toMatchObject({ first: 12, last: 21 })
      stdin.write(' ')
      await tick()
      expect(at()).toMatchObject({ first: 22, last: 31 })
      stdin.write('\x1b[5~')
      await tick()
      expect(at()).toMatchObject({ first: 12, last: 21 })
      stdin.write('u')
      await tick()
      expect(at()).toMatchObject({ first: 2, last: 11 })
      stdin.write('G')
      await tick()
      expect(at()).toMatchObject({ last: start.total, first: start.total - 9 })
      stdin.write('g')
      await tick()
      expect(at()).toMatchObject({ first: 1, last: 10 })
      stdin.write('\x1b[F')
      await tick()
      expect(at()).toMatchObject({ last: start.total, first: start.total - 9 })
      stdin.write('\x1b[H')
      await tick()
      expect(at()).toMatchObject({ first: 1, last: 10 })
    } finally {
      app.unmount()
      await tick()
    }
  }, 20_000)

  it('reloads with r, clamps scroll to refreshed content and ignores a reload after close', async () => {
    let deferredResolve: ((value: unknown) => void) | undefined
    const { controller, fullRequests } = setup({
      initial: tallSnapshot(),
      fullProvider: (index) => {
        if (index === 0) return tallSnapshot()
        if (index === 1) return shortReloadSnapshot()
        return new Promise(resolve => { deferredResolve = resolve })
      },
    })
    const { app, stdin, stdout } = mountApp(controller, { columns: 100, rows: 12 })
    try {
      await tick()
      await runCommand(stdin, '/timeline')
      await vi.waitFor(() => expect(plainFrame(stdout.lastFrame())).toContain('[Tasks]'))
      stdin.write('G')
      await tick()
      const tallRange = rangeOf(stdout.lastFrame())!
      expect(tallRange.last).toBe(tallRange.total)
      expect(tallRange.total).toBeGreaterThan(20)
      stdin.write('r')
      await vi.waitFor(() => {
        expect(fullRequests).toHaveLength(2)
        expect(plainFrame(stdout.lastFrame())).toContain('Reloaded tree')
      })
      const frame = plainFrame(stdout.lastFrame())
      expect(frame).toContain('Reloaded task')
      expect(frame).not.toContain('Old task')
      const reloadedRange = rangeOf(frame)!
      expect(reloadedRange.first).toBe(1)
      expect(reloadedRange.total).toBeLessThan(tallRange.total)
      expect(reloadedRange.last).toBe(reloadedRange.total)
      // Reload again with a deferred response, then close before it resolves: it is ignored.
      stdin.write('r')
      await vi.waitFor(() => expect(fullRequests).toHaveLength(3))
      stdin.write('q')
      await tick()
      expect(plainFrame(stdout.lastFrame())).not.toContain('[Tasks]')
      deferredResolve?.(shortReloadSnapshot({
        trees: [rawTree({ title: 'Stale Reload' })],
      }))
      await tick()
      await tick()
      const after = plainFrame(stdout.lastFrame())
      expect(after).not.toContain('Stale Reload')
      expect(after).not.toContain('[Tasks]')
      expect(after).toContain('Ask anything')
    } finally {
      app.unmount()
      await tick()
    }
  }, 20_000)

  it('closes with q and with Esc', async () => {
    for (const [name, close] of [['q', 'q'], ['Esc', '\x1b'], ['Ctrl+C', '\x03']] as const) {
      const { controller } = setup()
      const { app, stdin, stdout } = mountApp(controller, { columns: 100, rows: 20 })
      try {
        await tick()
        await runCommand(stdin, '/timeline')
        await vi.waitFor(() => expect(plainFrame(stdout.lastFrame())).toContain('[Tasks]'))
        stdin.write(close)
        if (close === '\x1b') await escSettle()
        await tick()
        const frame = plainFrame(stdout.lastFrame())
        expect(frame, `${name} closes the overlay`).not.toContain('[Tasks]')
        expect(frame, `${name} returns to the composer`).toContain('Ask anything')
      } finally {
        app.unmount()
        await tick()
      }
    }
  }, 30_000)

  it('does not reprint settled inline output when the profile overlay closes', async () => {
    const { controller, fullRequests } = setup()
    const { app, stdin, stdout } = mountApp(controller, {
      fullscreen: false, columns: 100, rows: 30, tty: false, debug: false,
    })
    try {
      await tick()
      controller.addInfo([[{ text: 'ENDMARK' }]])
      await tick()
      await tick()
      expect(occurrences(stdout.text(), 'ENDMARK')).toBe(1)
      stdin.write('/timeline')
      await tick()
      stdin.write('\r')
      await vi.waitFor(() => expect(fullRequests.length).toBeGreaterThan(0))
      await tick()
      await tick()
      stdin.write('q')
      await tick()
      await tick()
      app.unmount()
      await tick()
      const output = stdout.text()
      expect(occurrences(output, 'ENDMARK')).toBe(1)
    } finally {
      app.unmount()
    }
  }, 20_000)

  it('fails closed for uiControl reverse RPC and keeps composer input from leaking', async () => {
    const { fake, controller, queries } = setup()
    const { app, stdin, stdout } = mountApp(controller, { columns: 100, rows: 20 })
    try {
      await tick()
      await runCommand(stdin, '/timeline')
      await vi.waitFor(() => expect(plainFrame(stdout.lastFrame())).toContain('[Tasks]'))
      expect(await reverseRpc(fake, { action: 'status' })).toMatchObject({
        ok: true, state: 'modal-open', modalKind: 'overlay', draftLength: 0,
      })
      expect(await reverseRpc(fake, { action: 'insert', text: 'blocked from outside' })).toEqual({
        ok: false, reason: 'ui-blocked', modalKind: 'overlay',
      })
      // Typing, Enter, paste and !shell keys are all consumed by the overlay.
      stdin.write('hello world\r')
      await tick()
      stdin.write('\x1b[200~pasted text\x1b[201~')
      await tick()
      stdin.write('!echo hi\r')
      await tick()
      expect(queries).toEqual([])
      expect(await reverseRpc(fake, { action: 'status' })).toMatchObject({
        ok: true, state: 'modal-open', modalKind: 'overlay', draftLength: 0,
      })
      stdin.write('q')
      await tick()
      expect(plainFrame(stdout.lastFrame())).not.toContain('[Tasks]')
      expect(await reverseRpc(fake, { action: 'status' })).toMatchObject({
        ok: true, state: 'idle', draftLength: 0,
      })
      expect(queries).toEqual([])
    } finally {
      app.unmount()
      await tick()
    }
  }, 20_000)

  it('lets an approval modal preempt the overlay and returns to the overlay afterwards', async () => {
    const { fake, controller } = setup()
    const { app, stdin, stdout } = mountApp(controller, { columns: 100, rows: 20 })
    try {
      await tick()
      await runCommand(stdin, '/timeline')
      await vi.waitFor(() => expect(plainFrame(stdout.lastFrame())).toContain('[Tasks]'))
      const approvalPromise = fake.request('approval/request', {
        toolName: 'bash', reason: 'needs your approval',
      })
      await vi.waitFor(() => {
        expect(controller.getSnapshot().pendingApproval).toBeDefined()
        expect(plainFrame(stdout.lastFrame())).toContain('Allow bash?')
      })
      expect(plainFrame(stdout.lastFrame())).not.toContain('[Tasks]')
      controller.answerApproval('rejected')
      await approvalPromise
      await vi.waitFor(() => {
        expect(plainFrame(stdout.lastFrame())).toContain('[Tasks]')
      })
    } finally {
      app.unmount()
      await tick()
    }
  }, 20_000)

  it('routes /timeline @file through controller.submit and refuses while busy', async () => {
    const { fake, controller, queries, fullRequests } = setup()
    const { app, stdin, stdout } = mountApp(controller, { columns: 100, rows: 20 })
    try {
      await tick()
      await runCommand(stdin, '/timeline @plan.timeline.json --continue --copy')
      await vi.waitFor(() => expect(queries).toHaveLength(1))
      const text = (queries[0]?.contentBlocks as Array<{ type?: string; text?: string }> | undefined)
        ?.find(block => block.type === 'text')?.text
      expect(text).toBe('/timeline @plan.timeline.json --continue --copy')
      expect(fullRequests).toEqual([])
      expect(plainFrame(stdout.lastFrame())).not.toContain('[Tasks]')

      const sessionId = controller.getSnapshot().sessionId
      fake.notify('session.status', { sessionId, status: 'running' })
      await tick()
      expect(controller.getSnapshot().status).toBe('running')
      await runCommand(stdin, '/timeline @plan.timeline.json')
      await tick()
      expect(queries).toHaveLength(1)
      expect(plainFrame(stdout.lastFrame())).toContain('Still running — wait for the turn to finish')
    } finally {
      app.unmount()
      await tick()
    }
  }, 20_000)
})
