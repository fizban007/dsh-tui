import { describe, expect, it } from 'vitest'
import {
  listDstSubagents,
  subscribeSubagentProgress,
  type SubagentProgressEvent,
} from '../src/bridge/dst.js'
import type { SessionState } from '../src/core/session.js'
import { createDstExecEvents } from '../src/profiles/dst/exec-events.js'
import { dstProfile } from '../src/profiles/dst/index.js'
import {
  applyDstNotification,
  applyDstSessionEvent,
  dstState,
  mergeDstSubagentSnapshot,
  normalizeDstSubagentSnapshot,
  orderDstSubagents,
  type DstState,
  type DstSubagentProgress,
} from '../src/profiles/dst/state.js'
import {
  SUBAGENT_DOCK_MIN_WIDTH,
  dstActivityStatus,
  dstSubagentDockLines,
  isDstSubagentTool,
  renderSubagentLane,
} from '../src/profiles/dst/render.js'
import { showDstSubagents, subagentsCardLines } from '../src/profiles/dst/ecosystem.js'
import type { ProfileController, ProfileNotificationHost, ToolEntry } from '../src/profiles/types.js'
import { PALETTES } from '../src/ui/theme.js'
import { cellWidth, plain, type RenderedLine, type Span } from '../src/ui/text.js'
import { shownCommands } from '../src/core/commands.js'
import { makeProfileHost, makeSessionState } from './support/fixtures.js'

// ---- helpers ------------------------------------------------------------------------------------------------------ //

function dstStateWith(
  subagents: Record<string, DstSubagentProgress> = {},
  extra: Partial<SessionState> = {},
): SessionState {
  return makeSessionState({
    sessionId: 'sess-1',
    profile: 'dst',
    dshProfile: 'dst',
    profileExtension: dstProfile,
    bridgeMethods: ['dst/subagents', 'dst/subagent-cancel'],
    profileState: { planActive: false, todos: [], subagents } satisfies DstState,
    ...extra,
  })
}

function child(overrides: Partial<DstSubagentProgress> = {}): DstSubagentProgress {
  return {
    childId: 'kid',
    targetSessionId: 'kid',
    runId: 'r1',
    provider: 'spawn',
    name: 'explorer',
    path: 'explorer',
    label: 'Find retry helper',
    status: 'running',
    steps: [],
    round: 0,
    startedAt: 0,
    ...overrides,
  }
}

function logCtx(
  width: number,
  profileState?: DstState,
  options: { expanded?: boolean; now?: number } = {},
) {
  return {
    width,
    thinking: 'titles' as const,
    expanded: options.expanded ?? false,
    palette: PALETTES.dark,
    profile: dstProfile,
    ...(profileState === undefined ? {} : { profileState }),
    ...(options.now === undefined ? {} : { now: options.now }),
  }
}

function rowTexts(lines: readonly RenderedLine[]): string[] {
  return lines.map(line => plain(line.spans))
}

function textOfLines(lines: readonly Span[][]): string {
  return lines.map(line => line.map(span => span.text).join('')).join('\n')
}

function expectRowsFit(lines: readonly RenderedLine[], width: number, label: string): void {
  for (const line of lines) {
    const text = plain(line.spans)
    expect(text, `${label}: embedded newline`).not.toMatch(/[\r\n]/)
    expect(cellWidth(text), `${label}: width ${cellWidth(text)} > ${width}: ${JSON.stringify(text)}`)
      .toBeLessThanOrEqual(width)
    expect(line.decor ?? 0).toBeLessThanOrEqual(width)
  }
}

interface FakeBridgeCtx {
  ctx: any
  handlers: Map<string, Array<(...args: any[]) => void>>
  emit(event: string, ...args: any[]): void
}

function fakeBridgeCtx(services: Record<string, any>): FakeBridgeCtx {
  const handlers = new Map<string, Array<(...args: any[]) => void>>()
  const ctx: any = {
    get(name: string) { return services[name] },
    on(event: string, handler: (...args: any[]) => void) {
      const list = handlers.get(event) ?? []
      list.push(handler)
      handlers.set(event, list)
      return () => { handlers.set(event, (handlers.get(event) ?? []).filter(entry => entry !== handler)) }
    },
    emit(event: string, ...args: any[]) {
      for (const handler of [...(handlers.get(event) ?? [])]) handler(...args)
    },
  }
  return { ctx, handlers, emit: ctx.emit }
}

// ---- bridge dst/subagents RPC ------------------------------------------------------------------------------------- //

describe('bridge dst/subagents (src/bridge/dst.ts)', () => {
  it('lists descendants in catalog pre-order with true live status, enrichment, capacity and diagnostics', async () => {
    const now = Date.now()
    const rootAgent = { id: 'root', status: 'idle', session: { id: 'root' } }
    const runningAgent = { id: 'child-run', status: 'running', session: { id: 'child-run' } }
    const idleAgent = { id: 'child-idle', status: 'idle', session: { id: 'child-idle' } }
    const agents = new Map<string, any>([
      ['root', rootAgent],
      ['child-run', runningAgent],
      ['child-idle', idleAgent],
    ])
    const liveSessions = new Map<string, any>([
      ['child-run', { id: 'child-run' }],
      ['child-idle', { id: 'child-idle' }],
    ])
    const observations: string[] = []
    const disposed: string[] = []
    const descendantsCalls: unknown[][] = []
    const capacityCalls: unknown[] = []
    const rows = [
      {
        kind: 'child', id: 'child-run', parentId: 'root', depth: 1, path: 'explorer',
        label: 'Find retry helper', mode: 'continuable', activity: 'running', hasChildren: true,
        provider: 'spawn',
      },
      {
        kind: 'child', id: 'child-idle', parentId: 'root', depth: 1, path: 'reviewer',
        label: 'Review the diff', mode: 'continuable', activity: 'running',
      },
      {
        kind: 'child', id: 'child-gone', parentId: 'child-run', depth: 2, path: 'explorer/checker',
        label: 'Check nested', mode: 'continuable', activity: 'running',
      },
      { kind: 'child', id: 'child-ext', parentId: 'root', depth: 1, label: 'External run', mode: 'external' },
      { kind: 'diagnostic', id: 'child-bad', parentId: 'child-run', depth: 2, path: 'explorer/broken', reason: 'corrupt' },
    ]
    const { ctx } = fakeBridgeCtx({
      agents: { get: (id: string) => agents.get(id) },
      sessions: { get: (id: string) => liveSessions.get(id) },
      sessionProjections: {
        getProjections: (session: any, keys: string[]) => {
          expect(keys).toEqual(['subagentTiming', 'tokenUsage'])
          if (session.id === 'child-run') {
            return {
              values: {
                subagentTiming: { settledMs: 1000, active: { since: now - 2000, through: now }, lastTurnCompleted: false },
                tokenUsage: { uncachedInputTokens: 10, outputTokens: 2, cacheReadTokens: 3, cacheWriteTokens: 4 },
              },
            }
          }
          return {
            values: {
              subagentTiming: { settledMs: 500, lastTurnCompleted: true },
              tokenUsage: { uncachedInputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 },
            },
          }
        },
      },
      sessionQuery: {
        observeSession: async (id: string) => {
          observations.push(id)
          return {
            projections: {
              values: {
                subagentTiming: { settledMs: 700, active: { since: now - 1000, through: now } },
                tokenUsage: { uncachedInputTokens: 5, outputTokens: 6, cacheReadTokens: 1, cacheWriteTokens: 2 },
              },
            },
            dispose: () => { disposed.push(id) },
          }
        },
      },
      subagents: {
        listDescendants: async (...args: unknown[]) => { descendantsCalls.push(args); return rows },
        capacityOf: (agent: unknown) => { capacityCalls.push(agent); return { running: 2, limit: 8 } },
      },
    })
    const result = await listDstSubagents({ ctx }, { sessionId: ' root ' })
    expect(descendantsCalls).toHaveLength(1)
    expect(descendantsCalls[0]?.[0]).toBe('root')
    expect(descendantsCalls[0]?.[1]).toBeInstanceOf(AbortSignal)
    expect(capacityCalls).toEqual([rootAgent])
    expect(observations).toEqual(['child-gone'])
    expect(disposed).toEqual(['child-gone'])
    expect(result.sessionId).toBe('root')
    expect(result.capacity).toEqual({ running: 2, limit: 8 })
    expect(result.truncated).toBeUndefined()
    expect(result.descendants.map(row => [row.kind, row.id, row.status ?? row.reason])).toEqual([
      ['child', 'child-run', 'running'],
      ['child', 'child-idle', 'idle'],
      ['child', 'child-gone', 'inactive'],
      ['child', 'child-ext', 'external'],
      ['diagnostic', 'child-bad', 'corrupt'],
    ])
    const run = result.descendants[0] as any
    expect(run).toMatchObject({
      kind: 'child', id: 'child-run', parentId: 'root', depth: 1, path: 'explorer', name: 'explorer',
      label: 'Find retry helper', mode: 'continuable', provider: 'spawn', status: 'running',
      activity: 'running', hasChildren: true,
    })
    expect(run.timing).toMatchObject({ settledMs: 1000, activeSince: now - 2000, lastTurnCompleted: false })
    expect(run.timing.elapsedMs).toBeGreaterThanOrEqual(3000)
    expect(run.tokens).toEqual({
      uncachedInputTokens: 10, outputTokens: 2, cacheReadTokens: 3, cacheWriteTokens: 4, total: 19,
    })
    const idle = result.descendants[1] as any
    expect(idle).toMatchObject({ status: 'idle', name: 'reviewer' })
    expect(idle.timing).toMatchObject({ settledMs: 500, elapsedMs: 500, lastTurnCompleted: true })
    expect(idle.tokens.total).toBe(2)
    const gone = result.descendants[2] as any
    expect(gone.status).toBe('inactive')
    expect(gone.parentId).toBe('child-run')
    expect(gone.depth).toBe(2)
    expect(gone.timing.elapsedMs).toBeGreaterThanOrEqual(1700)
    expect(gone.tokens).toEqual({
      uncachedInputTokens: 5, outputTokens: 6, cacheReadTokens: 1, cacheWriteTokens: 2, total: 14,
    })
    const external = result.descendants[3] as any
    expect(external).toMatchObject({
      status: 'external', mode: 'external', name: 'child-ext', label: 'External run',
    })
    expect(external.timing).toBeUndefined()
    expect(external.tokens).toBeUndefined()
    const diagnostic = result.descendants[4] as any
    expect(diagnostic).toMatchObject({
      kind: 'diagnostic', id: 'child-bad', parentId: 'child-run', depth: 2, path: 'explorer/broken', reason: 'corrupt',
    })
  })

  it('bounds rows to 100 and depth to 8 while counting omissions, and tolerates malformed rows', async () => {
    const rows = [
      ...Array.from({ length: 130 }, (_, index) => ({
        kind: 'child', id: `child-${index}`, parentId: 'root', depth: 1, mode: 'continuable',
      })),
      { kind: 'child', id: 'too-deep', parentId: 'child-0', depth: 9, mode: 'continuable' },
      null,
      'bad',
      { kind: 'child', id: '' },
    ]
    const { ctx } = fakeBridgeCtx({
      subagents: { listDescendants: async () => rows },
    })
    const result = await listDstSubagents({ ctx }, { sessionId: 'root' })
    expect(result.descendants).toHaveLength(100)
    expect(result.descendants.at(-1)?.id).toBe('child-99')
    expect(result.truncated).toBe(31)
    expect(result.capacity).toBeUndefined()
  })

  it('sanitizes display strings, redacts env secrets, bounds lengths and never leaks raw row fields', async () => {
    const secret = 'subagent-env-secret-123456'
    const envKey = 'DST_TUI_SUBAGENT_TEST_SECRET'
    const previous = process.env[envKey]
    process.env[envKey] = secret
    try {
      const longLabel = `label-${secret}-${'x'.repeat(400)}`
      const { ctx } = fakeBridgeCtx({
        subagents: {
          listDescendants: async () => [{
            kind: 'child',
            id: 'child-1',
            parentId: 'root',
            depth: 1,
            path: `\u001b]0;evil\u0007\u202e${secret}`,
            label: longLabel,
            mode: 'continuable',
            provider: `\u001b[31mspawn\u2066`,
            activity: 'running',
            toolBody: 'RAW_TOOL_BODY_SHOULD_NOT_LEAK',
            output: 'RAW_OUTPUT_SHOULD_NOT_LEAK',
          }],
        },
      })
      const result = await listDstSubagents({ ctx }, { sessionId: 'root' })
      const row = result.descendants[0] as any
      expect(row.status).toBe('inactive')
      expect(row.name).not.toMatch(/[\u001b\u0007\u202e]/)
      expect(row.path).not.toContain('\u001b')
      expect(row.label).toContain('[redacted]')
      expect(row.label).not.toContain(secret)
      expect(row.label.length).toBeLessThanOrEqual(160)
      expect(row.provider).toBe('spawn')
      expect(JSON.stringify(result)).not.toContain('RAW_TOOL_BODY_SHOULD_NOT_LEAK')
      expect(JSON.stringify(result)).not.toContain('RAW_OUTPUT_SHOULD_NOT_LEAK')
      expect(JSON.stringify(result)).not.toContain(secret)
    } finally {
      if (previous === undefined) delete process.env[envKey]
      else process.env[envKey] = previous
    }
  })

  it('uses the cheap projection cache for a cold child and degrades when a per-row source throws', async () => {
    const cacheCalls: unknown[] = []
    const { ctx } = fakeBridgeCtx({
      sessionProjections: {
        getProjectionsFromCache: (header: unknown, keys: unknown) => {
          cacheCalls.push([header, keys])
          return {
            values: {
              subagentTiming: { settledMs: 321, lastTurnCompleted: true },
              tokenUsage: { uncachedInputTokens: 2, outputTokens: 3, cacheReadTokens: 4, cacheWriteTokens: 5 },
            },
          }
        },
      },
      sessionPersistence: {
        stat: async (id: string) => id === 'child-cache' ? { header: { id } } : { header: { id } },
      },
      subagents: {
        listDescendants: async () => [
          { kind: 'child', id: 'child-cache', parentId: 'root', depth: 1, mode: 'continuable' },
          { kind: 'child', id: 'child-throw', parentId: 'root', depth: 1, mode: 'continuable' },
        ],
      },
    })
    // Second row's stat throws; the row still comes back with no stats.
    const originalStat = (ctx.get('sessionPersistence')).stat as (id: string) => Promise<unknown>
    ;(ctx.get('sessionPersistence')).stat = async (id: string) => {
      if (id === 'child-throw') throw new Error('stat failed')
      return originalStat(id)
    }
    const result = await listDstSubagents({ ctx }, { sessionId: 'root' })
    expect(cacheCalls).toHaveLength(1)
    expect(result.descendants[0]).toMatchObject({
      id: 'child-cache',
      status: 'inactive',
      timing: { settledMs: 321, elapsedMs: 321, lastTurnCompleted: true },
      tokens: { total: 14 },
    })
    expect(result.descendants[1]).toMatchObject({ id: 'child-throw', status: 'inactive' })
    expect((result.descendants[1] as any).timing).toBeUndefined()
  })

  it('validates sessionId and the service function', async () => {
    const { ctx } = fakeBridgeCtx({ subagents: { listDescendants: async () => [] } })
    await expect(listDstSubagents({ ctx }, {})).rejects.toThrow('sessionId must be a non-empty string')
    await expect(listDstSubagents({ ctx }, { sessionId: '  ' })).rejects.toThrow('sessionId must be a non-empty string')
    await expect(listDstSubagents({ ctx: fakeBridgeCtx({}).ctx }, { sessionId: 'root' }))
      .rejects.toThrow('dst/subagents needs the subagents service with listDescendants in this profile')
    await expect(listDstSubagents({ ctx: fakeBridgeCtx({ subagents: { listDescendants: 'yes' } }).ctx }, { sessionId: 'root' }))
      .rejects.toThrow('dst/subagents needs the subagents service with listDescendants in this profile')
  })
})

// ---- bridge progress enrichment ----------------------------------------------------------------------------------- //

describe('bridge subagent progress enrichment (src/bridge/dst.ts)', () => {
  it('routes nested descendants to the tree root and emits catalog/status/message/end metadata', () => {
    const rootAgent = { id: 'root', status: 'running', session: { id: 'root', header: { id: 'root', cwd: '/tmp' } } }
    const c1Agent = {
      id: 'c1', status: 'running',
      session: { id: 'c1', header: { id: 'c1', origin: 'subagent', parentSession: 'root' } },
    }
    const c2Agent = {
      id: 'c2', status: 'running',
      session: { id: 'c2', header: { id: 'c2', origin: 'subagent', parentSession: 'c1' } },
    }
    const agents = new Map<string, any>([['root', rootAgent], ['c1', c1Agent], ['c2', c2Agent]])
    const sessions = new Map<string, any>([['root', { id: 'root', header: rootAgent.session.header }], ['c1', c1Agent.session], ['c2', c2Agent.session]])
    const { ctx, emit, handlers } = fakeBridgeCtx({
      agents: { get: (id: string) => agents.get(id) },
      sessions: { get: (id: string) => sessions.get(id) },
      sessionProjections: {
        getProjections: (session: any) => ({
          values: session.id === 'c1'
            ? { subagent: { mode: 'continuable', label: 'Find retry helper', seq: 1 } }
            : session.id === 'c2'
              ? { subagent: { mode: 'continuable', label: 'Check nested', seq: 2 } }
              : {},
        }),
      },
      subagents: {
        rootOf: (agent: any) => {
          if (agent === c2Agent || agent === c1Agent) return rootAgent
          return agent
        },
        namesOf: (agent: any) => ({ self: agent.id === 'c1' ? 'explorer' : 'explorer/checker' }),
      },
    })
    const events: SubagentProgressEvent[] = []
    const dispose = subscribeSubagentProgress(ctx, event => { events.push(event) })
    expect(handlers.get('agent/status')).toHaveLength(1)

    emit('subagent/start', {
      id: 'c1', parentSessionId: 'root', runId: 'r1', provider: 'spawn', local: true,
    })
    expect(events.at(-1)).toMatchObject({
      sessionId: 'root', parentSessionId: 'root', childId: 'c1', targetSessionId: 'c1',
      runId: 'r1', provider: 'spawn', depth: 1, local: true,
      name: 'explorer', path: 'explorer', label: 'Find retry helper', mode: 'continuable', phase: 'start',
    })

    // A nested child gets the root as sessionId (so a root TUI receives it) and depth 2.
    emit('subagent/start', {
      id: 'c2', parentSessionId: 'c1', runId: 'r2', provider: 'spawn', local: true,
    })
    expect(events.at(-1)).toMatchObject({
      sessionId: 'root', parentSessionId: 'c1', childId: 'c2', runId: 'r2',
      depth: 2, local: true, name: 'explorer/checker', path: 'explorer/checker',
      label: 'Check nested', phase: 'start',
    })

    // Parent `subagent/catalog` event updates the canonical name/label/mode.
    emit('session/event', { id: 'root' }, {
      type: 'subagent/catalog',
      data: { childId: 'c1', name: 'reviewer', label: 'Renamed helper', mode: 'continuable' },
    })
    expect(events.at(-1)).toMatchObject({
      sessionId: 'root', parentSessionId: 'root', childId: 'c1', targetSessionId: 'c1',
      name: 'reviewer', path: 'reviewer', label: 'Renamed helper', mode: 'continuable', phase: 'catalog',
    })
    // A nested catalog rename combines the parent's path with the child's new segment.
    emit('session/event', { id: 'c1' }, {
      type: 'subagent/catalog',
      data: { childId: 'c2', name: 'inspector', label: 'Inspect nested', mode: 'continuable' },
    })
    expect(events.at(-1)).toMatchObject({
      sessionId: 'root', parentSessionId: 'c1', childId: 'c2', targetSessionId: 'c2',
      name: 'reviewer/inspector', path: 'reviewer/inspector', label: 'Inspect nested', phase: 'catalog',
    })

    // Assistant text excerpt is bounded to 160 chars and control-safe.
    const longText = `\u001b[31m${'a'.repeat(220)}\u202e`
    emit('session/event', { id: 'c1' }, {
      type: 'assistant/message',
      data: { message: { content: [{ type: 'text', text: longText }] } },
    })
    const message = events.at(-1)!
    expect(message.phase).toBe('message')
    expect(message.text?.length).toBe(160)
    expect(message.text?.endsWith('…')).toBe(true)
    expect(message.text).not.toMatch(/[\u001b\u202e]/)

    // Child agent/status transitions relay as `status`.
    emit('agent/status', { agent: c1Agent, status: 'idle' })
    expect(events.at(-1)).toMatchObject({ phase: 'status', status: 'idle', childId: 'c1', sessionId: 'root' })
    emit('agent/status', { agent: { id: 'unrelated' }, status: 'running' })
    expect(events.at(-1)?.phase).toBe('status')

    // Tool activity and failure still relay on the root-scoped base.
    emit('session/event', { id: 'c2' }, {
      type: 'tool/call', data: { name: 'read', arguments: JSON.stringify({ path: 'src/a.ts' }) },
    })
    expect(events.at(-1)).toMatchObject({
      sessionId: 'root', parentSessionId: 'c1', childId: 'c2', depth: 2, phase: 'tool',
      tool: 'read', summary: 'src/a.ts',
    })
    emit('session/event', { id: 'c2' }, { type: 'tool/result', data: { error: { message: 'boom' }, name: 'read' } })
    expect(events.at(-1)).toMatchObject({ phase: 'tool-end', tool: 'read', failed: true })

    // End carries the bounded closing assistant text and server duration.
    const firstStart = Date.now()
    emit('subagent/end', {
      id: 'c2', parentSessionId: 'c1', runId: 'r2', provider: 'spawn', local: true,
      stopReason: 'completed',
      lastAssistantMessage: [{ type: 'text', text: 'closing summary' }],
    })
    const ended = events.at(-1)!
    expect(ended).toMatchObject({
      sessionId: 'root', parentSessionId: 'c1', childId: 'c2', runId: 'r2',
      depth: 2, local: true, name: 'reviewer/inspector', path: 'reviewer/inspector', label: 'Inspect nested',
      phase: 'end', stopReason: 'completed', lastAssistantText: 'closing summary',
    })
    expect(ended.durationMs).toBeGreaterThanOrEqual(0)
    expect(Date.now() - firstStart).toBeLessThan(1000)

    // Child events after end are ignored.
    const count = events.length
    emit('session/event', { id: 'c2' }, { type: 'tool/call', data: { name: 'bash', arguments: '{}' } })
    expect(events).toHaveLength(count)

    dispose()
    expect(handlers.get('agent/status')).toEqual([])
  })

  it('falls back to live header parent-chain ancestry when rootOf is absent', () => {
    const rootSession = { id: 'root', header: { id: 'root', cwd: '/tmp' } }
    const c1Session = { id: 'c1', header: { id: 'c1', origin: 'subagent', parentSession: 'root' } }
    const c2Agent = { id: 'c2', status: 'running', session: { id: 'c2', header: { id: 'c2', origin: 'subagent', parentSession: 'c1' } } }
    const sessions = new Map<string, any>([['root', rootSession], ['c1', c1Session]])
    const { ctx, emit } = fakeBridgeCtx({
      sessions: { get: (id: string) => sessions.get(id) },
      agents: { get: (id: string) => id === 'c2' ? c2Agent : undefined },
      subagents: { listDescendants: async () => [] },
    })
    const events: SubagentProgressEvent[] = []
    subscribeSubagentProgress(ctx, event => { events.push(event) })
    emit('subagent/start', { id: 'c2', parentSessionId: 'c1', runId: 'r9', provider: 'spawn' })
    expect(events[0]).toMatchObject({
      sessionId: 'root', parentSessionId: 'c1', childId: 'c2', runId: 'r9', depth: 2, phase: 'start',
    })
  })

  it('survives malformed lifecycle payloads and keeps the existing end fallback', () => {
    const { ctx, emit } = fakeBridgeCtx({ subagents: { start() {} } })
    const events: SubagentProgressEvent[] = []
    const dispose = subscribeSubagentProgress(ctx, event => { events.push(event) })
    emit('subagent/start', undefined)
    emit('subagent/start', { id: 'child-9' })
    emit('subagent/end', { id: 'child-9' })
    expect(events).toEqual([])
    emit('subagent/start', { id: 'kid', parentSessionId: 'parent', runId: 'r1', provider: 'explorer', local: true })
    emit('subagent/end', { id: 'kid', stopReason: 'aborted' })
    expect(events.at(-1)).toMatchObject({
      sessionId: 'parent', childId: 'kid', runId: 'r1', phase: 'end', stopReason: 'aborted',
    })
    dispose()
  })
})

// ---- DST state folding, snapshot merge and ordering --------------------------------------------------------------- //

describe('DST subagent state (src/profiles/dst/state.ts)', () => {
  it('folds catalog/status/message/start-run-reset/tool-end/end notifications', () => {
    const { host, snapshot } = makeProfileHost(dstStateWith())
    const send = (params: Record<string, any>): boolean =>
      applyDstNotification('dsh-tui/subagent-progress', params, host)

    send({ sessionId: 'root', childId: 'kid', runId: 'r1', provider: 'spawn', parentSessionId: 'root', depth: 1, local: true, phase: 'start' })
    expect(dstState(snapshot()).subagents['kid']).toMatchObject({
      status: 'running', provider: 'spawn', parentSessionId: 'root', depth: 1, local: true, runId: 'r1',
    })

    send({ childId: 'kid', phase: 'catalog', name: 'explorer', path: 'explorer', label: 'Find retry', mode: 'continuable' })
    expect(dstState(snapshot()).subagents['kid']).toMatchObject({
      name: 'explorer', path: 'explorer', label: 'Find retry', mode: 'continuable', status: 'running',
    })

    send({ childId: 'kid', phase: 'tool', tool: 'read', summary: 'src/a.ts' })
    send({ childId: 'kid', phase: 'message', text: '\u001b[31mthinking\u202e' })
    send({ childId: 'kid', phase: 'status', status: 'idle' })
    let live = dstState(snapshot()).subagents['kid']!
    expect(live.status).toBe('idle')
    expect(live.latestText).toBe('thinking')
    expect(live.steps).toEqual([{ tool: 'read', args: 'src/a.ts', text: 'read src/a.ts' }])

    // Re-starting the same run preserves the step ring; a new run resets it.
    send({ childId: 'kid', runId: 'r1', phase: 'start' })
    expect(dstState(snapshot()).subagents['kid']?.steps).toHaveLength(1)
    send({ childId: 'kid', runId: 'r2', phase: 'start' })
    live = dstState(snapshot()).subagents['kid']!
    expect(live).toMatchObject({ runId: 'r2', status: 'running', steps: [], round: 0 })
    expect(live.latestText).toBeUndefined()
    expect(live.name).toBe('explorer')

    send({ childId: 'kid', phase: 'step' })
    send({ childId: 'kid', phase: 'tool', tool: 'bash', summary: 'pnpm test' })
    send({ childId: 'kid', phase: 'tool-end', tool: 'bash', failed: true })
    live = dstState(snapshot()).subagents['kid']!
    expect(live.round).toBe(1)
    expect(live.steps.at(-1)).toMatchObject({ tool: 'bash', failed: true })
    send({ childId: 'kid', phase: 'end', stopReason: 'completed', durationMs: 900, lastAssistantText: 'all done' })
    live = dstState(snapshot()).subagents['kid']!
    expect(live).toMatchObject({ status: 'done', stopReason: 'completed', durationMs: 900, latestText: 'all done' })

    send({ childId: 'kid', runId: 'r3', phase: 'start' })
    send({ childId: 'kid', phase: 'end', stopReason: 'error', durationMs: 5 })
    expect(dstState(snapshot()).subagents['kid']).toMatchObject({ status: 'error', stopReason: 'error', durationMs: 5 })
    expect(dstState(snapshot()).subagents['kid']?.latestText).toBeUndefined()
  })

  it('normalizes and merges authoritative snapshots without losing live steps', () => {
    const normalized = normalizeDstSubagentSnapshot({
      sessionId: 'root',
      capacity: { running: 1, limit: 8 },
      descendants: [
        {
          kind: 'child', id: 'kid', parentId: 'root', depth: 1, path: 'explorer', label: 'Find retry',
          name: 'explorer', mode: 'continuable', provider: 'spawn', status: 'running',
          timing: { settledMs: 1000, activeSince: 500, elapsedMs: 2000, lastTurnCompleted: false },
          tokens: { uncachedInputTokens: 2, outputTokens: 3, cacheReadTokens: 4, cacheWriteTokens: 5 },
        },
        { kind: 'child', id: 'done-kid', parentId: 'root', depth: 1, path: 'writer', status: 'inactive' },
        { kind: 'child', id: 'bad', parentId: 'root', depth: 2, status: 'idle' },
        { kind: 'diagnostic', id: 'diag-id', parentId: 'root', depth: 2, path: 'broken', reason: 'unavailable' },
      ],
      truncated: 2,
    })
    expect(normalized.capacity).toEqual({ running: 1, limit: 8 })
    expect(normalized.rows).toHaveLength(3)
    expect(normalized.diagnostics).toEqual([{
      kind: 'diagnostic', id: 'diag-id', parentId: 'root', depth: 2, path: 'broken', name: 'broken', reason: 'unavailable',
    }])
    expect(normalized.truncated).toBe(2)
    expect(normalized.rows[0]).toMatchObject({
      id: 'kid', name: 'explorer', path: 'explorer', label: 'Find retry', mode: 'continuable', provider: 'spawn',
      status: 'running', timing: { settledMs: 1000, activeSince: 500, elapsedMs: 2000, lastTurnCompleted: false },
      tokens: { uncachedInputTokens: 2, outputTokens: 3, cacheReadTokens: 4, cacheWriteTokens: 5, total: 14 },
    })
    expect(normalized.rows[1]).toMatchObject({ id: 'done-kid', status: 'inactive', path: 'writer' })
    expect(normalized.rows[2]).toMatchObject({ id: 'bad', status: 'idle' })

    const live: Record<string, DstSubagentProgress> = {
      kid: child({
        provider: 'spawn', status: 'running', round: 2, startedAt: 50,
        steps: [{ tool: 'read', args: 'src/a.ts', text: 'read src/a.ts' }], latestText: 'working',
      }),
      'done-kid': child({
        childId: 'done-kid', targetSessionId: 'done-kid', name: 'writer', path: 'writer',
        status: 'done', stopReason: 'completed', durationMs: 4200, startedAt: 100,
        steps: [{ tool: 'write', args: 'doc.md', text: 'write doc.md' }],
      }),
      'live-only': child({ childId: 'live-only', targetSessionId: 'live-only', name: 'solo', status: 'running' }),
    }
    const merged = mergeDstSubagentSnapshot(normalized.rows, live, normalized.capacity)
    expect(merged['kid']).toMatchObject({
      name: 'explorer', path: 'explorer', label: 'Find retry', mode: 'continuable', provider: 'spawn',
      status: 'running', steps: live['kid']!.steps, round: 2, latestText: 'working',
      startedAt: 50, elapsedMs: 2000, tokens: { total: 14 }, capacity: { running: 1, limit: 8 },
    })
    expect(merged['done-kid']).toMatchObject({
      status: 'done', stopReason: 'completed', durationMs: 4200, steps: live['done-kid']!.steps,
      name: 'writer', path: 'writer',
    })
    expect(merged['live-only']).toMatchObject({ name: 'solo', status: 'running' })
  })

  it('orders running -> idle -> recent finished/inactive with deterministic tie-breaks', () => {
    const rows = orderDstSubagents({
      ext: child({ childId: 'ext', name: 'ext', path: 'ext', status: 'external', startedAt: 0 }),
      inactive: child({ childId: 'inactive', name: 'inactive', path: 'inactive', status: 'inactive', startedAt: 0 }),
      doneOlder: child({ childId: 'doneOlder', name: 'doneOlder', path: 'doneOlder', status: 'done', startedAt: 100 }),
      doneNewer: child({ childId: 'doneNewer', name: 'doneNewer', path: 'doneNewer', status: 'done', startedAt: 300 }),
      idleOld: child({ childId: 'idleOld', name: 'idleOld', path: 'idleOld', status: 'idle', startedAt: 50 }),
      idleNew: child({ childId: 'idleNew', name: 'idleNew', path: 'idleNew', status: 'idle', startedAt: 150 }),
      runOld: child({ childId: 'runOld', name: 'runOld', path: 'runOld', status: 'running', startedAt: 10 }),
      runNew: child({ childId: 'runNew', name: 'runNew', path: 'runNew', status: 'running', startedAt: 20 }),
    })
    expect(rows.map(row => row.childId)).toEqual([
      'runOld', 'runNew', 'idleOld', 'idleNew', 'doneNewer', 'doneOlder', 'ext', 'inactive',
    ])
    expect(rows.map(row => row.index)).toEqual([1, 2, 3, 4, 5, 6, 7, 8])
    const again = orderDstSubagents({
      ext: rows[6]!.entry, inactive: rows[7]!.entry, doneOlder: rows[5]!.entry, doneNewer: rows[4]!.entry,
      idleOld: rows[2]!.entry, idleNew: rows[3]!.entry, runOld: rows[0]!.entry, runNew: rows[1]!.entry,
    })
    expect(again.map(row => row.childId)).toEqual(rows.map(row => row.childId))
  })

  it('retains bounded recent finished rows across turn/end while keeping live rows', () => {
    const subagents: Record<string, DstSubagentProgress> = {
      live: child({ childId: 'live', targetSessionId: 'live', name: 'live', status: 'running', startedAt: 999 }),
    }
    for (let index = 0; index < 60; index += 1) {
      subagents[`done-${index}`] = child({
        childId: `done-${index}`, targetSessionId: `done-${index}`, name: `done-${String(index).padStart(2, '0')}`,
        status: 'done', startedAt: 100 + index, durationMs: 10,
      })
    }
    const { host, snapshot } = makeProfileHost(dstStateWith(subagents))
    applyDstSessionEvent({ type: 'turn/end', data: { reason: 'completed' } }, host)
    const kept = dstState(snapshot()).subagents
    expect(Object.keys(kept)).toHaveLength(51)
    expect(kept['live']?.status).toBe('running')
    // Newest 50 finished survive; the 10 oldest are pruned.
    expect(kept['done-59']).toBeDefined()
    expect(kept['done-10']).toBeDefined()
    expect(kept['done-9']).toBeUndefined()
    expect(kept['done-0']).toBeUndefined()
    // Under the cap, turn/end makes no patch at all.
    const small = makeProfileHost(dstStateWith({ live: subagents['live']!, done: subagents['done-0']! }))
    applyDstSessionEvent({ type: 'turn/end', data: {} }, small.host)
    expect(small.patches).toHaveLength(0)
  })

  it('ticks for background children even with no open lane tool call, and for open fork lanes', () => {
    const running = dstStateWith({ kid: child({ status: 'running' }) })
    expect(dstProfile.isActivityAnimating?.(running)).toBe(true)
    const done = dstStateWith({ kid: child({ status: 'done' }) })
    expect(dstProfile.isActivityAnimating?.(done)).toBe(false)
    const forkCall = {
      id: 1, kind: 'tool-call' as const, callId: 'f1', name: 'subagent_fork',
      args: '{}', startedAt: 0,
    }
    const openFork = dstStateWith({}, { items: [forkCall] })
    expect(dstProfile.isActivityAnimating?.(openFork)).toBe(true)
    expect(dstProfile.tools?.isLaneTool?.('subagent_fork')).toBe(true)
    expect(dstProfile.tools?.isLaneTool?.('subagent')).toBe(true)
    expect(dstProfile.tools?.isLaneTool?.('scout')).toBe(false)
  })
})

// ---- truthful lanes ----------------------------------------------------------------------------------------------- //

describe('DST subagent lanes with immediate DSH results', () => {
  const now = 1_700_000_000_000
  const subagentEntry = (
    name: 'subagent' | 'subagent_fork',
    args: Record<string, unknown>,
    result?: { output?: string; meta?: unknown; status?: 'ok' | 'error'; durationMs?: number },
  ): ToolEntry => ({
    call: {
      id: 1, kind: 'tool-call', callId: 'sub-1', name, args: JSON.stringify(args), startedAt: 0,
    },
    ...(result === undefined ? {} : {
      result: {
        id: 2, kind: 'tool-result', callId: 'sub-1', name,
        status: result.status ?? 'ok', output: result.output ?? '',
        ...(result.meta === undefined ? {} : { meta: result.meta }),
        ...(result.durationMs === undefined ? {} : { durationMs: result.durationMs }),
      },
    }),
  })

  it('keeps an immediate subagent result live while the matched child runs', () => {
    const state: DstState = {
      planActive: false, todos: [],
      subagents: {
        kid: child({
          childId: 'kid', name: 'explorer', path: 'explorer', provider: 'spawn', status: 'running',
          round: 2, startedAt: now - 12_000,
          steps: [
            { tool: 'read', args: 'src/a.ts', text: 'read src/a.ts' },
            { tool: 'bash', args: 'pnpm test', text: 'bash pnpm test' },
          ],
        }),
      },
    }
    const entry = subagentEntry(
      'subagent',
      { description: 'Find retry helper', name: 'explorer', prompt: 'Find the retry helper' },
      { output: 'started subagent explorer', meta: { kind: 'activation', name: 'explorer' }, durationMs: 4 },
    )
    const lines = renderSubagentLane(entry, logCtx(120, state, { now }), {})!
    const rows = rowTexts(lines)
    expect(rows[0]).toContain('⠋ Explorer')
    expect(rows[0]).toContain('Find retry helper')
    expect(rows[0]).toContain('running')
    expect(rows[0]).toContain('r2')
    expect(rows[0]).toContain('#1')
    expect(rows[0]).toContain('12.0s')
    expect(rows.join('\n')).toContain('Read src/a.ts')
    expect(rows.join('\n')).toContain('Run pnpm test')
    expectRowsFit(lines, 120, 'live immediate lane')
  })

  it('parses started-subagent output when meta is absent and matches paths/labels', () => {
    const state: DstState = {
      planActive: false, todos: [],
      subagents: {
        nested: child({
          childId: 'nested', name: 'reviewer/checker', path: 'reviewer/checker', label: 'Check the patch',
          provider: 'spawn', status: 'running', round: 1, startedAt: now - 1000,
          steps: [{ tool: 'grep', args: 'retry', text: 'grep retry' }],
        }),
      },
    }
    const byOutput = renderSubagentLane(
      subagentEntry('subagent', { description: 'Check the patch' }, { output: 'started subagent reviewer/checker' }),
      logCtx(120, state, { now }),
      {},
    )!
    expect(rowTexts(byOutput)[0]).toContain('Reviewer/checker')
    expect(rowTexts(byOutput)[0]).toContain('#1')
    expect(rowTexts(byOutput).join('\n')).toContain('Grep retry')
    const byLabel = renderSubagentLane(
      subagentEntry('subagent', { description: 'Check the patch', label: 'Check the patch' }),
      logCtx(120, state, { now }),
      {},
    )!
    expect(rowTexts(byLabel).join('\n')).toContain('Grep retry')
  })

  it('disambiguates parallel children by activation name and never blends their steps', () => {
    const state: DstState = {
      planActive: false, todos: [],
      subagents: {
        a: child({
          childId: 'a', name: 'explorer', path: 'explorer', status: 'running', startedAt: 1,
          steps: [{ tool: 'read', args: 'explore.ts', text: 'read explore.ts' }],
        }),
        b: child({
          childId: 'b', name: 'reviewer', path: 'reviewer', status: 'running', startedAt: 2,
          steps: [{ tool: 'bash', args: 'review.ts', text: 'bash review.ts' }],
        }),
      },
    }
    const explore = renderSubagentLane(
      subagentEntry('subagent', { name: 'explorer', description: 'Explore' }, {
        output: 'started subagent explorer', meta: { kind: 'activation', name: 'explorer' },
      }),
      logCtx(120, state),
      {},
    )!
    const review = renderSubagentLane(
      subagentEntry('subagent', { name: 'reviewer', description: 'Review' }, {
        output: 'started subagent reviewer', meta: { kind: 'activation', name: 'reviewer' },
      }),
      logCtx(120, state),
      {},
    )!
    const exploreText = rowTexts(explore).join('\n')
    const reviewText = rowTexts(review).join('\n')
    expect(exploreText).toContain('Read explore.ts')
    expect(exploreText).not.toContain('review.ts')
    expect(reviewText).toContain('Run review.ts')
    expect(reviewText).not.toContain('explore.ts')
    expect(rowTexts(explore)[0]).toContain('#1')
    expect(rowTexts(review)[0]).toContain('#2')
  })

  it('renders subagent_fork as a lane and summarizes its arguments', () => {
    const state: DstState = {
      planActive: false, todos: [],
      subagents: {
        kid: child({ childId: 'kid', name: 'reviewer', path: 'reviewer', status: 'running', steps: [] }),
      },
    }
    const entry = subagentEntry('subagent_fork', { name: 'reviewer', description: 'Review diff' }, {
      output: 'started subagent reviewer', meta: { kind: 'activation', name: 'reviewer' },
    })
    const lines = renderSubagentLane(entry, logCtx(120, state), {})!
    expect(rowTexts(lines)[0]).toContain('Reviewer')
    expect(rowTexts(lines)[0]).toContain('Review diff')
    expect(dstProfile.tools?.toolArgSummary?.('subagent_fork', { name: 'reviewer', description: 'Review diff' }))
      .toBe('reviewer · Review diff')
    expect(isDstSubagentTool('subagent_fork')).toBe(true)
  })

  it('renders terminal status and duration once the child ends and falls back when no child matched', () => {
    const doneState: DstState = {
      planActive: false, todos: [],
      subagents: { kid: child({ status: 'done', durationMs: 4200, latestText: 'final answer' }) },
    }
    const done = renderSubagentLane(
      subagentEntry('subagent', { name: 'explorer', description: 'Done task' }, {
        output: 'started subagent explorer', meta: { kind: 'activation', name: 'explorer' },
      }),
      logCtx(120, doneState, { expanded: true }),
      {},
    )!
    expect(rowTexts(done)[0]).toContain('done')
    expect(rowTexts(done)[0]).toContain('4.2s')
    expect(rowTexts(done)[0]).not.toContain('⠋')
    expect(rowTexts(done).join('\n')).toContain('final answer')

    const errorState: DstState = {
      planActive: false, todos: [],
      subagents: { kid: child({ status: 'error', stopReason: 'error', durationMs: 1500, latestText: 'failed hard' }) },
    }
    const failed = renderSubagentLane(
      subagentEntry('subagent', { name: 'explorer', description: 'Fail task' }, {
        output: 'started subagent explorer', meta: { kind: 'activation', name: 'explorer' },
      }),
      logCtx(120, errorState),
      {},
    )!
    expect(rowTexts(failed)[0]).toContain('error')
    expect(rowTexts(failed)[0]).toContain('1.5s')
    expect(rowTexts(failed)[0]).toContain('✗')
    expect(rowTexts(failed).join('\n')).toContain('failed hard')

    // Legacy fallback: a result with no matching child renders the raw result as before.
    const fallback = renderSubagentLane(
      subagentEntry('subagent', { agent: 'explorer', task: 'find x' }, { output: 'raw result text', durationMs: 4200 }),
      logCtx(120, { planActive: false, todos: [], subagents: {} }, { expanded: true }),
      {},
    )!
    expect(rowTexts(fallback)[0]).toContain('4.2s')
    expect(rowTexts(fallback).join('\n')).toContain('raw result text')
  })

  it('keeps an idle resident child live after the immediate result', () => {
    const state: DstState = {
      planActive: false, todos: [],
      subagents: {
        kid: child({
          status: 'idle', round: 0, startedAt: now - 500, steps: [],
        }),
      },
    }
    const lines = renderSubagentLane(
      subagentEntry('subagent', { name: 'explorer', description: 'Waiting task' }, {
        output: 'started subagent explorer', meta: { kind: 'activation', name: 'explorer' },
      }),
      logCtx(120, state, { now }),
      {},
    )!
    const rows = rowTexts(lines)
    expect(rows[0]).toContain('idle')
    expect(rows[0]).toContain('#1')
    expect(rows[0]).not.toContain('done')
    expect(rows[0]).toContain('⠋')
    expect(rows[0]).toContain('500ms')
  })

  it('uses the newest running child only while the call is still open', () => {
    const state: DstState = {
      planActive: false, todos: [],
      subagents: {
        old: child({ childId: 'old', name: 'old', status: 'running', startedAt: 1, steps: [{ tool: 'read', args: 'old.ts', text: 'read old.ts' }] }),
        newest: child({ childId: 'newest', name: 'newest', status: 'running', startedAt: 2, steps: [{ tool: 'read', args: 'new.ts', text: 'read new.ts' }] }),
      },
    }
    const open = renderSubagentLane(
      subagentEntry('subagent', { description: 'Legacy' }),
      logCtx(120, state),
      {},
    )!
    expect(rowTexts(open).join('\n')).toContain('Read new.ts')
    const closed = renderSubagentLane(
      subagentEntry('subagent', { description: 'Legacy' }, { output: 'started subagent unknown' }),
      logCtx(120, state),
      {},
    )!
    expect(rowTexts(closed).join('\n')).not.toContain('Read new.ts')
  })

  it('reports activity status for fork tools and live children only', () => {
    const state = dstStateWith({
      kid: child({ name: 'explorer', provider: 'explorer', status: 'running', steps: [{ tool: 'read', args: 'src/a.ts', text: 'read src/a.ts' }] }),
    })
    const call = {
      id: 1, kind: 'tool-call' as const, callId: 'c', name: 'subagent_fork', args: '{}', startedAt: 0,
    }
    expect(dstActivityStatus(state, call, 1000)).toEqual({ doing: 'Subagent · read src/a.ts' })
    const done = dstStateWith({ kid: child({ status: 'done' }) })
    expect(dstActivityStatus(done, call, 1000)).toBeUndefined()
  })
})

// ---- running-only dock strip -------------------------------------------------------------------------------------- //

describe('DST running-only subagent dock strip', () => {
  const dockState = (subagents: Record<string, DstSubagentProgress>): SessionState => dstStateWith(subagents)
  const running = (): Record<string, DstSubagentProgress> => ({
    a: child({
      childId: 'a', name: 'explorer', path: 'explorer', status: 'running', round: 2, startedAt: 0, elapsedMs: 12_000,
      steps: [{ tool: 'read', args: 'src/a.ts', text: 'read src/a.ts' }],
    }),
    b: child({
      childId: 'b', name: 'reviewer', path: 'reviewer', status: 'running', round: 1, startedAt: 0,
      steps: [{ tool: 'bash', args: 'pnpm test', text: 'bash pnpm test' }],
    }),
    idle: child({ childId: 'idle', name: 'idle', status: 'idle', steps: [] }),
    done: child({ childId: 'done', name: 'done', status: 'done' }),
  })

  it('renders zero rows when no subagent is running or below the width floor', () => {
    expect(dstSubagentDockLines(dockState({}), 120)).toEqual([])
    expect(dstSubagentDockLines(dockState({ done: running().done!, idle: running().idle! }), 120)).toEqual([])
    expect(dstSubagentDockLines(dockState(running()), SUBAGENT_DOCK_MIN_WIDTH - 1)).toEqual([])
    expect(dstSubagentDockLines(dockState(running()), Number.NaN)).toEqual([])
  })

  it('adapts the one-row strip across wide, medium and narrow widths', () => {
    const state = dockState(running())
    const wide = dstSubagentDockLines(state, 140)
    expect(wide).toHaveLength(1)
    expect(wide[0]!.decor).toBe(2)
    const wideText = plain(wide[0]!.spans)
    expect(wideText).toContain('Subagents 2 running')
    expect(wideText).toContain('#1 explorer')
    expect(wideText).toContain('read src/a.ts')
    expect(wideText).toContain('r2, 12s')
    expect(wideText).toContain('/subagents')
    expectRowsFit(wide, 140, 'dock wide')

    const medium = dstSubagentDockLines(state, 64)
    expect(medium).toHaveLength(1)
    const mediumText = plain(medium[0]!.spans)
    expect(mediumText).toContain('2 agents')
    expect(mediumText).toContain('explorer')
    expect(mediumText).toContain('read src/a.ts')
    expect(mediumText).toContain('/subagents')
    expect(mediumText).not.toContain('Subagents 2 running')
    expectRowsFit(medium, 64, 'dock medium')

    const narrow = dstSubagentDockLines(state, 30)
    expect(narrow).toHaveLength(1)
    const narrowText = plain(narrow[0]!.spans)
    expect(narrowText).toContain('2 agents')
    expect(narrowText).toContain('/subagents')
    expectRowsFit(narrow, 30, 'dock narrow')

    const floor = dstSubagentDockLines(state, SUBAGENT_DOCK_MIN_WIDTH)
    expect(floor).toHaveLength(1)
    expectRowsFit(floor, SUBAGENT_DOCK_MIN_WIDTH, 'dock floor')
  })

  it('sanitizes unsafe names/activity and stays width-safe at every width', () => {
    const unsafe = dockState({
      kid: child({
        childId: 'kid', name: '\u001b[31mexplorer\u202e', path: '\u001b[31mexplorer\u202e', status: 'running',
        steps: [{ tool: 'bash', args: 'x', text: '\u001b]0;evil\u0007\u202eread src/a.ts\nnext' }], elapsedMs: 500,
      }),
    })
    for (let width = 0; width <= 140; width += 1) {
      const lines = dstSubagentDockLines(unsafe, width)
      if (width < SUBAGENT_DOCK_MIN_WIDTH) expect(lines).toEqual([])
      else expect(lines).toHaveLength(1)
      expectRowsFit(lines, width, `dock@${width}`)
      const text = lines.map(line => plain(line.spans)).join('\n')
      expect(text).not.toMatch(/[\u001b\u0007\u202e]/)
      expect(text).not.toMatch(/[\r\n]/)
    }
  })

  it('is wired into the DST composer dock alongside timeline and todos', () => {
    const state = dockState(running())
    const lines = dstProfile.chrome!.dockLines!(state, 120)
    expect(lines.some(line => plain(line.spans).includes('Subagents 2 running'))).toBe(true)
    const idle = dstStateWith({ done: running().done! })
    expect(dstProfile.chrome!.dockLines!(idle, 120).some(line => plain(line.spans).startsWith('  ▊ Subagents'))).toBe(false)
  })
})

// ---- durable /subagents card and cancel --------------------------------------------------------------------------- //

function fakeSubagentController(
  initial: SessionState,
  request: (method: string, params?: unknown) => Promise<unknown>,
): {
  controller: ProfileController
  info: Span[][][]
  notices: Array<{ text: string; style?: string }>
  requests: Array<[string, unknown]>
  setSnapshot: (patch: Partial<SessionState>) => void
} {
  let state = initial
  const info: Span[][][] = []
  const notices: Array<{ text: string; style?: string }> = []
  const requests: Array<[string, unknown]> = []
  const host: ProfileNotificationHost = {
    get state() { return state },
    set(patch) { state = { ...state, ...patch } },
    addNotice(text, style) { notices.push({ text, ...(style === undefined ? {} : { style }) }) },
    append() {},
    nextItemId: () => 1,
    request: (method, params) => {
      requests.push([method, params])
      return request(method, params)
    },
  }
  const controller: ProfileController = {
    profileHost: host,
    getSnapshot: () => state,
    answerApproval: () => {},
    addInfo: lines => { info.push(lines as Span[][]) },
    flash: () => {},
  }
  return {
    controller, info, notices, requests,
    setSnapshot: patch => { state = { ...state, ...patch } },
  }
}

function snapshotReply(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    sessionId: 'sess-1',
    capacity: { running: 2, limit: 8 },
    descendants: [
      {
        kind: 'child', id: 'aaaaaaaa-1111', parentId: 'sess-1', depth: 1, path: 'alpha',
        name: 'alpha', label: 'Alpha task', mode: 'continuable', provider: 'spawn', status: 'running',
        timing: { settledMs: 1000, elapsedMs: 3000, lastTurnCompleted: false },
        tokens: { uncachedInputTokens: 10, outputTokens: 20, cacheReadTokens: 0, cacheWriteTokens: 0, total: 30 },
      },
      {
        kind: 'child', id: 'bbbbbbbb-2222', parentId: 'aaaaaaaa-1111', depth: 2, path: 'alpha/beta',
        name: 'alpha/beta', label: 'Beta nested task', mode: 'continuable', provider: 'spawn', status: 'running',
      },
      {
        kind: 'child', id: 'cccccccc-3333', parentId: 'sess-1', depth: 1, path: 'writer',
        name: 'writer', label: 'Write summary', mode: 'continuable', provider: 'spawn', status: 'inactive',
        timing: { settledMs: 500, elapsedMs: 500, lastTurnCompleted: true },
        tokens: { uncachedInputTokens: 1, outputTokens: 2, cacheReadTokens: 0, cacheWriteTokens: 0, total: 3 },
      },
      { kind: 'diagnostic', id: 'dddddddd-4444', parentId: 'aaaaaaaa-1111', depth: 2, path: 'alpha/broken', reason: 'corrupt' },
    ],
    ...overrides,
  }
}

describe('DST /subagents snapshot UX', () => {
  it('fetches dst/subagents, merges live steps and renders active, nested, completed and diagnostic rows', async () => {
    const live = child({
      childId: 'aaaaaaaa-1111', targetSessionId: 'aaaaaaaa-1111', name: 'alpha', path: 'alpha',
      status: 'running', round: 2,
      steps: [{ tool: 'read', args: 'src/live.ts', text: 'read src/live.ts' }], latestText: 'live step',
    })
    const state = dstStateWith({ 'aaaaaaaa-1111': live })
    const pending = fakeSubagentController(state, async (method) => {
      if (method === 'dst/subagents') return snapshotReply()
      throw new Error('unexpected method')
    })
    // A live row retains its live steps after the durable snapshot is merged.
    await showDstSubagents(pending.controller, '')
    expect(pending.requests).toEqual([['dst/subagents', { sessionId: 'sess-1' }]])
    const card = textOfLines(pending.info[0]!)
    expect(card).toContain('Subagents (2 running · 1 recent · 1 diagnostic)')
    expect(card).toContain('capacity 2/8')
    expect(card).toContain('alpha')
    expect(card).toContain('Alpha task')
    expect(card).toContain('spawn')
    expect(card).toContain('continuable')
    expect(card).toContain('read src/live.ts')
    expect(card).toContain('3.0s')
    expect(card).toContain('30 tok')
    expect(card).toContain('alpha/beta')
    expect(card).toContain('Beta nested task')
    expect(card).toContain('writer')
    expect(card).toContain('Write summary')
    expect(card).toContain('corrupt')
    expect(card).toContain('/subagents cancel <#|id|path>')
    expect(card).not.toContain('aaaaaaaa-1111')
  })

  it('lists completed snapshot rows after a turn ends and on resume with empty live state', async () => {
    const state = dstStateWith({})
    const pending = fakeSubagentController(state, async () => snapshotReply())
    await showDstSubagents(pending.controller, '')
    expect(textOfLines(pending.info[0]!)).toContain('writer')
    // The snapshot also boots the live profile state so lanes/dock matching sees the rows.
    expect(dstState(pending.controller.getSnapshot()).subagents['cccccccc-3333']).toMatchObject({
      name: 'writer', path: 'writer', status: 'inactive',
    })
    expect(dstState(pending.controller.getSnapshot()).subagents['aaaaaaaa-1111']?.status).toBe('running')
    expect(dstState(pending.controller.getSnapshot()).subagents['bbbbbbbb-2222']).toMatchObject({
      name: 'alpha/beta', depth: 2, status: 'running',
    })
    // A turn/end with retained live rows keeps them for older bridges too.
    const { host, snapshot } = makeProfileHost(dstStateWith({
      'cccccccc-3333': child({
        childId: 'cccccccc-3333', targetSessionId: 'cccccccc-3333', name: 'writer', path: 'writer',
        status: 'done', durationMs: 900, steps: [{ tool: 'write', args: 'doc.md', text: 'write doc.md' }],
      }),
    }))
    applyDstSessionEvent({ type: 'turn/end', data: { reason: 'completed' } }, host)
    expect(dstState(snapshot()).subagents['cccccccc-3333']?.status).toBe('done')
  })

  it('resolves cancel by #n, id, prefix, name and path from the merged snapshot', async () => {
    const cases: Array<[string, string]> = [
      ['cancel #2', 'bbbbbbbb-2222'],
      ['cancel aaaaaaaa-1111', 'aaaaaaaa-1111'],
      ['cancel bbbb', 'bbbbbbbb-2222'],
      ['cancel alpha/beta', 'bbbbbbbb-2222'],
      ['cancel alpha', 'aaaaaaaa-1111'],
    ]
    for (const [command, target] of cases) {
      const pending = fakeSubagentController(dstStateWith({}), async (method) => {
        if (method === 'dst/subagents') return snapshotReply()
        if (method === 'dst/subagent-cancel') return { cancelled: true, targetSessionId: target }
        throw new Error(`unexpected ${method}`)
      })
      await showDstSubagents(pending.controller, command)
      expect(pending.requests.map(([method]) => method), command).toEqual(['dst/subagents', 'dst/subagent-cancel'])
      expect(pending.requests[1]?.[1], command).toEqual({ sessionId: 'sess-1', targetSessionId: target })
      expect(pending.notices[0]?.text, command).toContain('Cancellation requested for subagent')
    }
    // A completed row is not running.
    const done = fakeSubagentController(dstStateWith({}), async (method) => {
      if (method === 'dst/subagents') return snapshotReply()
      throw new Error('cancel should not run')
    })
    await showDstSubagents(done.controller, 'cancel cccccccc-3333')
    expect(done.requests.map(([method]) => method)).toEqual(['dst/subagents'])
    expect(done.notices[0]).toEqual({ text: 'Subagent #3 (cccccccc) is not running', style: 'dim' })
  })

  it('bare cancel uses the sole running snapshot row and asks when several run', async () => {
    const sole = snapshotReply({
      descendants: [
        { kind: 'child', id: 'only-running', parentId: 'sess-1', depth: 1, path: 'explorer', mode: 'continuable', status: 'running' },
        { kind: 'child', id: 'finished', parentId: 'sess-1', depth: 1, path: 'writer', mode: 'continuable', status: 'inactive' },
      ],
    })
    const auto = fakeSubagentController(dstStateWith({}), async (method) => {
      if (method === 'dst/subagents') return sole
      return { cancelled: true }
    })
    await showDstSubagents(auto.controller, 'cancel')
    expect(auto.requests.at(-1)).toEqual(['dst/subagent-cancel', { sessionId: 'sess-1', targetSessionId: 'only-running' }])

    const multiple = fakeSubagentController(dstStateWith({}), async () => snapshotReply())
    await showDstSubagents(multiple.controller, 'cancel')
    expect(multiple.notices[0]?.text).toContain('/subagents cancel <#|id|path>')
    expect(multiple.requests.map(([method]) => method)).toEqual(['dst/subagents'])
  })

  it('falls back to live rows on an older bridge, surfaces snapshot errors and fences stale replies', async () => {
    const live = dstStateWith({
      kid: child({
        childId: 'kid', targetSessionId: 'kid', name: 'explorer', path: 'explorer', status: 'running',
        steps: [{ tool: 'read', args: 'src/a.ts', text: 'read src/a.ts' }],
      }),
    }, { bridgeMethods: ['dst/subagent-cancel'] })
    const older = fakeSubagentController(live, async () => { throw new Error('should not request snapshot') })
    await showDstSubagents(older.controller, '')
    expect(older.requests).toEqual([])
    expect(textOfLines(older.info[0]!)).toContain('read src/a.ts')
    await showDstSubagents(older.controller, 'cancel explorer')
    expect(older.requests).toEqual([['dst/subagent-cancel', { sessionId: 'sess-1', targetSessionId: 'kid' }]])

    const failed = fakeSubagentController(dstStateWith({}), async (method) => {
      if (method === 'dst/subagents') throw new Error('boom')
      throw new Error('no cancel')
    })
    await showDstSubagents(failed.controller, '')
    expect(failed.notices).toEqual([{ text: 'subagents failed: boom', style: 'err' }])
    expect(failed.info).toEqual([])

    let release: ((value: unknown) => void) | undefined
    const stale = fakeSubagentController(dstStateWith({}), async () => new Promise(resolve => { release = resolve }))
    const pending = showDstSubagents(stale.controller, '')
    stale.setSnapshot({ sessionId: 'sess-2' })
    release?.(snapshotReply())
    await pending
    expect(stale.info).toEqual([])
    expect(stale.notices).toEqual([])
    expect(dstState(stale.controller.getSnapshot()).subagents).toEqual({})

    const mismatched = fakeSubagentController(dstStateWith({}), async () => snapshotReply({ sessionId: 'other-session' }))
    await showDstSubagents(mismatched.controller, '')
    expect(mismatched.info).toEqual([])
    expect(mismatched.notices).toEqual([])
    expect(mismatched.requests.map(([method]) => method)).toEqual(['dst/subagents'])
  })

  it('supports list-only bridges and warns when cancel is not advertised', async () => {
    const listOnly = dstStateWith({}, { bridgeMethods: ['dst/subagents'] })
    const pending = fakeSubagentController(listOnly, async () => snapshotReply())
    await showDstSubagents(pending.controller, '')
    expect(pending.info).toHaveLength(1)
    await showDstSubagents(pending.controller, 'cancel alpha')
    expect(pending.notices.at(-1)).toEqual({
      text: 'subagent cancel needs the dsh-tui bridge with the subagent interrupt capability in this profile',
      style: 'warn',
    })
  })

  it('renders diagnostic-only snapshots instead of the empty message', () => {
    const rows = orderDstSubagents({})
    const card = textOfLines(subagentsCardLines(rows, {
      canCancel: false,
      diagnostics: [{ kind: 'diagnostic', id: 'bad-id', path: 'broken/path', name: 'broken/path', reason: 'unavailable' }],
    }))
    expect(card).toContain('Subagents (1 diagnostic)')
    expect(card).toContain('broken/path')
    expect(card).toContain('unavailable')
    expect(card).not.toContain('No subagents in this session.')
  })
})

// ---- commands, exec events and profile isolation ----------------------------------------------------------------- //

describe('DST subagent command gating and NDJSON compatibility', () => {
  it('shows /subagents when a cancel, snapshot or steer verb is advertised', () => {
    const command = dstProfile.commands?.find(entry => entry.name === '/subagents')
    expect(command?.requires).toEqual(['dst/subagent-cancel', 'dst/subagents', 'dst/subagent-steer'])
    expect(command?.about).toContain('steer|queue')
    const names = (capabilities?: string[]): string[] =>
      shownCommands(undefined, dstProfile.commands, capabilities).map(entry => entry.name)
    expect(names(['dst/subagent-cancel'])).toContain('/subagents')
    expect(names(['dst/subagents'])).toContain('/subagents')
    expect(names(['dst/subagent-steer'])).toContain('/subagents')
    expect(names(['dst/subagents', 'dst/subagent-cancel'])).toContain('/subagents')
    expect(names(['session/cancel'])).not.toContain('/subagents')
    expect(names(undefined)).toContain('/subagents')
  })

  it('ignores catalog/status/message phases in headless NDJSON while preserving the old events', () => {
    const translator = createDstExecEvents()
    const notify = (params: Record<string, unknown>) =>
      translator.notification?.('dsh-tui/subagent-progress', { childId: 'kid', ...params })
    expect(notify({ phase: 'catalog', name: 'explorer', label: 'task', mode: 'continuable' })).toEqual([])
    expect(notify({ phase: 'status', status: 'idle' })).toEqual([])
    expect(notify({ phase: 'message', text: 'hello' })).toEqual([])
    expect(notify({ phase: 'start', runId: 'r1', provider: 'spawn' }))
      .toEqual([{ type: 'subagent_started', childId: 'kid', runId: 'r1', provider: 'spawn' }])
    expect(notify({ phase: 'tool', tool: 'read', summary: 'src/a.ts' }))
      .toEqual([{ type: 'subagent_tool_call', childId: 'kid', tool: 'read', summary: 'src/a.ts' }])
    expect(notify({ phase: 'tool-end', tool: 'read', failed: true }))
      .toEqual([{ type: 'subagent_tool_result', childId: 'kid', tool: 'read', failed: true }])
    expect(notify({ phase: 'end', stopReason: 'completed', durationMs: 42 }))
      .toEqual([{ type: 'subagent_completed', childId: 'kid', stopReason: 'completed', durationMs: 42 }])
  })
})
