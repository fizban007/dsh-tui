import { describe, expect, it, vi } from 'vitest'
import {
  formatPeriod, formatProgress, measureAll, prioritiesOf, readTimelineState, reportPeriods,
  savedPeriod, summarizeTimelineView, timelineRequest,
} from '../src/bridge/timeline.js'

function task(overrides: Record<string, any> = {}): Record<string, any> {
  return {
    id: 'a',
    parent: null,
    title: 'Task A',
    description: '',
    status: 'pending',
    done: [0, 1],
    timeShare: 1,
    remaining: null,
    mode: 'serial',
    note: '',
    details: '',
    priority: null,
    history: [],
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  }
}

function report(overrides: Record<string, any> = {}): Record<string, any> {
  return {
    id: 'report-1',
    level: 0,
    start: 1_000,
    end: 2_000,
    policy: JSON.stringify([900000, 4, 4]),
    children: [],
    source: 'model',
    toolCount: 3,
    covered: 3,
    contextSeq: 1,
    summary: { progress: ['Did a thing'], uncertainties: [], userActions: [] },
    ...overrides,
  }
}

function view(overrides: Record<string, any> = {}): Record<string, any> {
  return {
    trees: [{
      id: 'tree-1',
      title: 'Plan',
      description: 'Goal',
      createdAt: 100,
      tasks: [
        task({ id: 'done-1', title: 'Done task', status: 'done', done: [1, 1], timeShare: 3, priority: 'P2' }),
        task({ id: 'group-1', title: 'Active group', status: 'active', done: [0, 1], timeShare: 1, priority: 'P2' }),
        task({ id: 'active-1', title: 'Active task', status: 'active', done: [1, 2], timeShare: 1, priority: null, parent: 'group-1' }),
      ],
      history: ['strip me'],
    }],
    annotations: [{ id: 'note-1', target: { kind: 'tree', tree: 'tree-1' }, text: 'note', createdAt: 1, reply: null }],
    activeTreeId: 'tree-1',
    reports: [report()],
    error: null,
    ...overrides,
  }
}

function hostFor(session: any, projections: any, lookup: 'sessionFor' | 'sessionsMap' = 'sessionFor') {
  const ctx = {
    get: (name: string): unknown => name === 'sessionProjections' ? projections : undefined,
  }
  const record = { handle: { agent: { session } } }
  if (lookup === 'sessionsMap') {
    return { ctx, sessionsMap: () => new Map([[session.id, record]]) }
  }
  return { ctx, sessionFor: (id: string) => id === session.id ? record : undefined }
}

describe('timeline progress math port (parity with dsh-timeline)', () => {
  it('weights siblings by timeShare relative to the largest sibling (3:1 = 75%)', () => {
    const tasks = [
      task({ id: 'heavy', status: 'done', done: [1, 1], timeShare: 3 }),
      task({ id: 'light', status: 'pending', done: [0, 1], timeShare: 1 }),
    ]
    const measures = measureAll(tasks, true)
    const root = measures.get(null)
    expect(root?.progress).toBeCloseTo(0.75, 12)
    expect(root?.status).toBe('pending')
    expect(root?.parts?.done.fraction).toBeCloseTo(0.75, 12)
    expect(root?.parts?.done.leaves).toBe(1)
    expect(root?.parts?.pending.fraction).toBeCloseTo(0.25, 12)
    expect(root?.parts?.pending.leaves).toBe(1)
    expect(formatProgress(root!.progress, 2)).toBe('75.00')
  })

  it('divides a group share among its children without changing the group share', () => {
    const split = [
      task({ id: 'group', status: 'active', done: [0, 1], timeShare: 3 }),
      task({ id: 'c1', parent: 'group', status: 'done', done: [1, 1], timeShare: 1 }),
      task({ id: 'c2', parent: 'group', status: 'done', done: [1, 1], timeShare: 1 }),
      task({ id: 'sibling', status: 'pending', done: [0, 1], timeShare: 1 }),
    ]
    const measures = measureAll(split, true)
    expect(measures.get('group')?.status).toBe('done')
    expect(measures.get('group')?.progress).toBe(1)
    expect(measures.get(null)?.progress).toBeCloseTo(0.75, 12)
    // A partially done group divides its own share across children.
    const partial = [
      task({ id: 'group', status: 'active', timeShare: 3 }),
      task({ id: 'c1', parent: 'group', status: 'done', done: [1, 1], timeShare: 1 }),
      task({ id: 'c2', parent: 'group', status: 'pending', done: [0, 1], timeShare: 1 }),
      task({ id: 'sibling', status: 'pending', done: [0, 1], timeShare: 1 }),
    ]
    const partialMeasures = measureAll(partial, true)
    expect(partialMeasures.get('group')?.progress).toBeCloseTo(0.5, 12)
    expect(partialMeasures.get(null)?.progress).toBeCloseTo(0.375, 12)
  })

  it('derives group status with done > active > blocked > paused > pending precedence', () => {
    const statusOf = (states: string[]): string | undefined => {
      const tasks = [
        task({ id: 'g', status: 'pending', done: [0, 1] }),
        ...states.map((state, index) => task({
          id: `c${index}`, parent: 'g', status: state,
          done: state === 'done' ? [1, 1] : [0, 1],
        })),
      ]
      return measureAll(tasks).get('g')?.status
    }
    expect(statusOf(['done', 'done'])).toBe('done')
    expect(statusOf(['done', 'blocked'])).toBe('blocked')
    expect(statusOf(['blocked', 'active'])).toBe('active')
    expect(statusOf(['paused', 'pending'])).toBe('paused')
    expect(statusOf(['pending', 'pending'])).toBe('pending')
  })

  it('caps incomplete progress at 99.99% default precision and matches formatProgress edge cases', () => {
    expect(formatProgress(0.9999, 2)).toBe('99.99')
    expect(formatProgress(0.99999, 2)).toBe('99.99')
    expect(formatProgress(1, 2)).toBe('100.00')
    expect(formatProgress(0.9999, 3)).toBe('99.990')
    expect(formatProgress(0.99999, 3)).toBe('99.999')
    expect(formatProgress(0, 2)).toBe('0.00')
    expect(formatProgress(1.2, 2)).toBe('100.00')
    expect(formatProgress(-1, 2)).toBe('0.00')
    const nearDone = measureAll([
      task({ id: 'almost', status: 'active', done: [9999, 10000], timeShare: 1 }),
    ], true).get(null)
    expect(nearDone?.progress).toBeCloseTo(0.9999, 12)
    expect(formatProgress(nearDone!.progress, 2)).toBe('99.99')
  })

  it('excludes retired tasks and their subtrees from progress, status and counts', () => {
    const tasks = [
      task({ id: 'done', status: 'done', done: [1, 1], timeShare: 1 }),
      task({ id: 'retired', status: 'retired', done: [1, 1], timeShare: 100 }),
      task({ id: 'retired-child', parent: 'retired', status: 'active', done: [0, 1], timeShare: 100 }),
      task({ id: 'pending', status: 'pending', done: [0, 1], timeShare: 1 }),
    ]
    const measures = measureAll(tasks, true)
    const root = measures.get(null)
    expect(root?.progress).toBeCloseTo(0.5, 12)
    expect(root?.status).toBe('pending')
    expect(root?.parts?.done.leaves).toBe(1)
    expect(root?.parts?.pending.leaves).toBe(1)
    expect(root?.parts?.done.fraction).toBeCloseTo(0.5, 12)
    expect(measures.has('retired')).toBe(false)
    expect(measures.has('retired-child')).toBe(false)
  })

  it('maps paused leaves into the pending segment while exposing paused counts', () => {
    const viewData = {
      trees: [{
        id: 't', title: 'Tree', description: '', createdAt: 1,
        tasks: [
          task({ id: 'a', status: 'paused', done: [1, 2], timeShare: 1 }),
          task({ id: 'b', status: 'blocked', done: [0, 1], timeShare: 1 }),
          task({ id: 'c', status: 'done', done: [1, 1], timeShare: 2 }),
        ],
      }],
      activeTreeId: 't',
      annotations: [],
      reports: [],
      error: null,
    }
    const summary = summarizeTimelineView(viewData, 3)
    const tree = summary.trees[0]!
    expect(tree.parts.pending.leaves).toBe(1)
    expect(tree.parts.blocked.leaves).toBe(1)
    expect(tree.parts.done.leaves).toBe(1)
    expect(tree.counts).toMatchObject({ done: 1, active: 0, pending: 1, blocked: 1, paused: 1, total: 3 })
  })

  it('inherits effective priorities from parents with explicit child overrides', () => {
    const tasks = [
      task({ id: 'root', priority: 'P1' }),
      task({ id: 'child', parent: 'root', priority: null }),
      task({ id: 'grandchild', parent: 'child', priority: 'P0' }),
      task({ id: 'other', priority: null }),
    ]
    const priorities = prioritiesOf(tasks)
    expect(priorities.get('root')).toBe('P1')
    expect(priorities.get('child')).toBe('P1')
    expect(priorities.get('grandchild')).toBe('P0')
    expect(priorities.get('other')).toBeNull()
  })

  it('parses saved report periods and formats 15m/1h/4h labels', () => {
    const policy = JSON.stringify([900000, 4, 4])
    expect(savedPeriod({ level: 0, policy })).toBe(900000)
    expect(savedPeriod({ level: 1, policy })).toBe(3600000)
    expect(savedPeriod({ level: 2, policy })).toBe(14400000)
    expect(savedPeriod({ level: 3, policy })).toBeUndefined()
    expect(savedPeriod({ level: 0, policy: 'bad' })).toBeUndefined()
    expect(savedPeriod({ level: 0, policy: '[0,4]' })).toBeUndefined()
    expect(reportPeriods({ intervalMs: 900000, rollupFactors: [4, 4] })).toEqual([900000, 3600000, 14400000])
    expect([900000, 3600000, 14400000].map(formatPeriod)).toEqual(['15m', '1h', '4h'])
    expect(formatPeriod(86400000)).toBe('1d')
    expect(formatPeriod(30000)).toBe('30s')
  })
})

describe('readTimelineState / summarizeTimelineView', () => {
  it('validates params strictly', () => {
    const host = hostFor({ id: 'sess-1' }, { getProjections: () => ({ values: {} }) })
    expect(() => readTimelineState(host, null)).toThrow(TypeError)
    expect(() => readTimelineState(host, {})).toThrow(/sessionId/)
    expect(() => readTimelineState(host, { sessionId: '   ' })).toThrow(/sessionId/)
    expect(() => readTimelineState(host, { sessionId: 'sess-1', detail: 'brief' })).toThrow(/detail/)
    expect(() => readTimelineState(host, { sessionId: 'sess-1', extra: true })).toThrow(/unknown/)
    expect(() => readTimelineState(host, { sessionId: 'sess-1\u0000' })).toThrow(/sessionId/)
  })

  it('returns the exact empty snapshot for an unknown session without creating one', () => {
    const getProjections = vi.fn()
    const host = {
      ctx: { get: (name: string) => name === 'sessionProjections' ? { getProjections } : undefined },
      sessionFor: () => undefined,
      sessionsMap: () => new Map(),
    }
    expect(readTimelineState(host, { sessionId: 'missing' })).toEqual({
      available: true,
      seq: -1,
      activeTreeId: null,
      trees: [],
      reportCounts: [],
      reports: [],
    })
    expect(getProjections).not.toHaveBeenCalled()
  })

  it('reads the explicit timeline projection key and strips history/annotations', () => {
    const session = { id: 'sess-1' }
    const snapshot = {
      asOfSeq: 9,
      meta: { timeline: { seq: 9 } },
      values: { timeline: view() },
    }
    const getProjections = vi.fn((subject: unknown, keys: unknown) => {
      expect(subject).toBe(session)
      expect(keys).toEqual(['timeline'])
      return snapshot
    })
    const host = hostFor(session, { getProjections })
    const full = readTimelineState(host, { sessionId: 'sess-1', detail: 'full' })
    expect(getProjections).toHaveBeenCalledTimes(1)
    expect(getProjections.mock.calls[0]?.[1]).toEqual(['timeline'])
    expect(full.available).toBe(true)
    expect(full.seq).toBe(9)
    expect(full.activeTreeId).toBe('tree-1')
    expect(full.annotationCount).toBe(1)
    expect(full.error).toBeNull()
    expect(full.reports).toHaveLength(1)
    expect(full.reports?.[0]).toMatchObject({
      id: 'report-1',
      periodMs: 900000,
      periodLabel: '15m',
      summary: { progress: ['Did a thing'] },
    })
    expect(full.reportCounts).toEqual([
      { level: 0, periodMs: 900000, periodLabel: '15m', count: 1 },
    ])
    const tree = full.trees[0]!
    expect(tree).toMatchObject({
      id: 'tree-1',
      title: 'Plan',
      progress: { status: 'active' },
      counts: { done: 1, active: 1, pending: 0, blocked: 0, paused: 0, total: 2 },
    })
    expect(tree.progress.progress).toBeCloseTo(0.875, 12)
    const tasks = (tree as any).tasks as any[]
    expect(tasks).toHaveLength(3)
    expect(tasks[0]).not.toHaveProperty('history')
    expect(tasks.find(item => item.id === 'active-1')).toMatchObject({
      parent: 'group-1',
      effectivePriority: 'P2',
      kind: 'leaf',
      status: 'active',
      progress: 0.5,
      weight: 1,
    })
    expect(tasks.find(item => item.id === 'group-1')).toMatchObject({
      kind: 'group',
      progress: 0.5,
      effectivePriority: 'P2',
    })
    expect(JSON.stringify(full)).not.toContain('annotations')
    expect(JSON.stringify(full)).not.toContain('strip me')
  })

  it('summary omits tasks and reports while keeping derived progress and report counts', () => {
    const session = { id: 'sess-1' }
    const snapshot = { asOfSeq: 4, meta: { timeline: { seq: 4 } }, values: { timeline: view() } }
    const host = hostFor(session, { getProjections: () => snapshot })
    const summary = readTimelineState(host, { sessionId: 'sess-1', detail: 'summary' })
    expect(summary.available).toBe(true)
    expect(summary.seq).toBe(4)
    expect(summary.trees[0]).not.toHaveProperty('tasks')
    expect(summary).not.toHaveProperty('reports')
    expect(summary.reportCounts).toEqual([
      { level: 0, periodMs: 900000, periodLabel: '15m', count: 1 },
    ])
    expect(summary.trees[0]?.progress.progress).toBeCloseTo(0.875, 12)
    expect(summary.trees[0]?.progress.status).toBe('active')
    // summarizeTimelineView is the same compact shape used by dsh-tui/timeline.
    const shared = summarizeTimelineView(view(), 4)
    expect(shared).toEqual({
      seq: 4,
      activeTreeId: summary.activeTreeId,
      trees: summary.trees,
      reportCounts: summary.reportCounts,
      annotationCount: summary.annotationCount,
      error: summary.error,
    })
  })

  it('supports the sessionsMap lookup shape and minted session records', () => {
    const session = { id: 'sess-mapped' }
    const snapshot = { asOfSeq: 1, meta: { timeline: { seq: 1 } }, values: { timeline: view({ activeTreeId: null }) } }
    const host = hostFor(session, { getProjections: () => snapshot }, 'sessionsMap')
    const state = readTimelineState(host, { sessionId: 'sess-mapped', detail: 'summary' })
    expect(state.available).toBe(true)
    expect(state.activeTreeId).toBeNull()
  })

  it('caps trees at 30, tasks at 500, and reports newest-first at 150 with truncatedReports', () => {
    const session = { id: 'sess-caps' }
    const trees = Array.from({ length: 35 }, (_, t) => ({
      id: `tree-${t}`,
      title: `Tree ${t}`,
      description: '',
      createdAt: t,
      tasks: Array.from({ length: 520 }, (_, index) => task({
        id: `t${t}-task-${index}`,
        title: `Task ${index}`,
        status: 'pending',
        timeShare: 1,
      })),
    }))
    const reports = Array.from({ length: 160 }, (_, index) => report({
      id: `report-${index}`,
      level: index % 3,
      start: 1000 + index * 1000,
      end: 2000 + index * 1000,
      createdAt: 2000 + index * 1000,
    }))
    const snapshot = {
      asOfSeq: 20,
      meta: { timeline: { seq: 20 } },
      values: { timeline: { trees, annotations: [], activeTreeId: 'tree-0', reports, error: null } },
    }
    const host = hostFor(session, { getProjections: () => snapshot })
    const full = readTimelineState(host, { sessionId: 'sess-caps', detail: 'full' })
    expect(full.trees).toHaveLength(30)
    expect((full.trees[0] as any).tasks).toHaveLength(500)
    expect(full.reports).toHaveLength(150)
    expect(full.truncatedReports).toBe(10)
    expect(full.reports?.[0]?.id).toBe('report-159')
    expect(full.reports?.[149]?.id).toBe('report-10')
    expect(full.reportCounts.reduce((sum, item) => sum + item.count, 0)).toBe(160)
    expect(full.reportCounts.map(item => item.periodLabel)).toEqual(['15m', '1h', '4h'])

    // Duplicate report ids are counted and returned once, matching rawReportCounts.
    const duplicate = hostFor(session, {
      getProjections: () => ({
        ...snapshot,
        values: {
          timeline: {
            ...snapshot.values.timeline,
            reports: [report({ id: 'dup', end: 2000 }), report({ id: 'dup', end: 5000 })],
          },
        },
      }),
    })
    const deduped = readTimelineState(duplicate, { sessionId: 'sess-caps', detail: 'full' })
    expect(deduped.reports?.map(item => item.id)).toEqual(['dup'])
    expect(deduped.reports?.[0]?.end).toBe(5000)
    expect(deduped.reportCounts).toEqual([
      { level: 0, periodMs: 900000, periodLabel: '15m', count: 1 },
    ])
  })

  it('sanitizes untrusted strings and bounds terminal controls in the summary', () => {
    const session = { id: 'sess-x' }
    const snapshot = {
      asOfSeq: 2,
      meta: { timeline: { seq: 2 } },
      values: {
        timeline: {
          trees: [{
            id: 't',
            title: '\u001b[31mRed\u001b[0m\u202eTitle',
            description: 'desc',
            createdAt: 1,
            tasks: [task({
              id: 'a', title: '\u001b[31mTask\u001b[0m', note: 'note\u0000' + 'x'.repeat(500),
              details: 'line1\r\nline2\u0007', status: 'done', done: [1, 1],
            })],
          }],
          activeTreeId: 't',
          annotations: [],
          reports: [],
          error: '\u001b[31mboom\u001b[0m',
        },
      },
    }
    const host = hostFor(session, { getProjections: () => snapshot })
    const summary = readTimelineState(host, { sessionId: 'sess-x', detail: 'full' })
    expect(summary.error).toBe('boom')
    expect(summary.trees[0]?.title).toBe('Red Title')
    const taskRow = (summary.trees[0] as any).tasks[0]
    expect(taskRow.title).toBe('Task')
    expect(taskRow.note.length).toBeLessThanOrEqual(400)
    expect(taskRow.details).toBe('line1\nline2')
    expect(JSON.stringify(summary)).not.toMatch(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u202a-\u202e]/)
  })

  it('reports view errors, projection failures and unregistered projections as structured availability', () => {
    const session = { id: 's' }
    const base = { asOfSeq: 1, meta: { timeline: { seq: 1 } } }
    const withError = hostFor(session, {
      getProjections: () => ({ ...base, values: { timeline: view({ error: '\u001b[31mreport failed\u001b[0m' }) } }),
    })
    expect(readTimelineState(withError, { sessionId: 's' }).error).toBe('report failed')

    const snapshotError = hostFor(session, {
      getProjections: () => ({ ...base, values: { timeline: view() }, error: new Error('projection exploded') }),
    })
    expect(readTimelineState(snapshotError, { sessionId: 's' }).error).toContain('projection exploded')

    const throwing = hostFor(session, {
      getProjections: () => { throw new Error('bad fold') },
    })
    const thrown = readTimelineState(throwing, { sessionId: 's' })
    expect(thrown).toMatchObject({ available: false, trees: [], reports: [], reportCounts: [] })
    expect(thrown.error).toContain('bad fold')

    const missing = hostFor(session, { getProjections: () => ({ ...base, values: {} }) })
    const unregistered = readTimelineState(missing, { sessionId: 's' })
    expect(unregistered.available).toBe(false)
    expect(unregistered.error).toContain('not registered')

    const noService = hostFor(session, { getProjections: () => ({ ...base, values: {} }) })
    noService.ctx = { get: () => undefined } as any
    expect(() => readTimelineState(noService, { sessionId: 's' })).toThrow(/sessionProjections/)
  })

  it('dispatches through timelineRequest', () => {
    const session = { id: 's' }
    const host = hostFor(session, {
      getProjections: () => ({ asOfSeq: 0, meta: { timeline: { seq: 0 } }, values: { timeline: view() } }),
    })
    expect(timelineRequest(host, 'timeline/state', { sessionId: 's', detail: 'summary' }).available).toBe(true)
    expect(() => timelineRequest(host, 'other/method', { sessionId: 's' })).toThrow(/unhandled/)
  })
})
