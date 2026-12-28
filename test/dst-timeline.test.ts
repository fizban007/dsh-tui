import { describe, expect, it, vi } from 'vitest'
import { BRIDGE_METHODS, BRIDGE_TIMELINE_NOTIFICATION } from '../src/core/bridge-contract.js'
import { replayEvents } from '../src/core/replay.js'
import type { Item, SessionState, ToolResultItem } from '../src/core/session.js'
import { dstProfile } from '../src/profiles/dst/index.js'
import {
  applyDstNotification, dstState, refreshDstTimeline, type DstState,
} from '../src/profiles/dst/state.js'
import {
  formatProgress, formatProgressChange, formatReportPeriod, normalizeDstTimelineState,
  normalizeTimelineReceipt, normalizeTimelineSnapshot, normalizeTimelineSummary, savedReportPeriod,
  type DstTimelineState,
} from '../src/profiles/dst/timeline.js'
import {
  dstTimelineDockLines, renderTimelineDockLines, renderTimelineProgressBar,
  renderTimelineToolResult, timelineArgSummary,
} from '../src/profiles/dst/timeline-render.js'
import {
  renderTimelineReportsTab, renderTimelineTasksTab, timelineOverlaySpec, timelineOverlayTabs,
  timelineReportsLines, timelineTasksLines,
} from '../src/profiles/dst/timeline-view.js'
import { dstArgSummary } from '../src/profiles/dst/render.js'
import type {
  LogContext, ProfileController, ProfileNotificationHost, ProfileOverlaySpec, ToolEntry,
} from '../src/profiles/types.js'
import { SessionController } from '../src/ui/controller.js'
import { PALETTES, SPINELESS_RAIL } from '../src/ui/theme.js'
import { cellWidth, plain, type RenderedLine, type Span } from '../src/ui/text.js'
import { makeFakeConnection, makeSessionState } from './support/fixtures.js'

const PALETTE = PALETTES.dark
const TIMELINE_METHOD = BRIDGE_METHODS.timelineState

function summaryTree(overrides: Record<string, any> = {}): Record<string, any> {
  return {
    id: 'tree-1',
    title: 'Auth',
    description: 'Ship auth',
    createdAt: 100,
    progress: 0.75,
    status: 'active',
    parts: {
      done: { fraction: 0.5, leaves: 2 },
      active: { fraction: 0.25, leaves: 1 },
      pending: { fraction: 0.25, leaves: 1 },
      blocked: { fraction: 0, leaves: 0 },
    },
    counts: { done: 2, active: 1, pending: 1, blocked: 0, paused: 0, total: 4 },
    ...overrides,
  }
}

function rawSummary(overrides: Record<string, any> = {}): Record<string, any> {
  return {
    sessionId: 's1',
    available: true,
    seq: 3,
    activeTreeId: 'tree-1',
    trees: [summaryTree()],
    reportCounts: [{ level: 0, periodMs: 900_000, periodLabel: '15m', count: 2 }],
    annotationCount: 1,
    error: null,
    ...overrides,
  }
}

function timelineState(overrides: Record<string, any> = {}): DstTimelineState {
  const raw = rawSummary(overrides)
  const summary = normalizeTimelineSummary(raw)
  if (summary === undefined) throw new Error('fixture must normalize')
  return { ...summary, sessionId: String(raw.sessionId ?? 's1'), available: raw.available !== false }
}

function baseDst(overrides: Partial<DstState> = {}): DstState {
  return { planActive: false, todos: [], subagents: {}, ...overrides }
}

function stateWithTimeline(
  timeline: DstTimelineState | undefined,
  overrides: Partial<SessionState> = {},
): SessionState {
  return makeSessionState({
    sessionId: 's1',
    profile: 'dsh-base',
    dshProfile: 'dsh-tui',
    profileExtension: dstProfile,
    bridgeMethods: [TIMELINE_METHOD],
    profileState: baseDst(timeline === undefined ? {} : { timeline }),
    ...overrides,
  })
}

function expectDockRowsFit(lines: RenderedLine[], width: number, label = 'dock'): void {
  for (const line of lines) {
    const text = plain(line.spans)
    expect(text, `${label}: embedded newline in ${JSON.stringify(text)}`).not.toContain('\n')
    expect(cellWidth(text), `${label}: row wider than ${width}: ${JSON.stringify(text)}`).toBeLessThanOrEqual(width)
    if (line.decor !== undefined) expect(line.decor).toBeLessThanOrEqual(width)
  }
}

function logCtx(width: number, expanded = true): LogContext {
  return {
    width,
    thinking: 'titles',
    expanded,
    palette: PALETTE,
    profile: dstProfile,
    rail: SPINELESS_RAIL,
  }
}

function toolEntry(
  name: string,
  args: Record<string, any>,
  output: unknown,
  options: { status?: 'ok' | 'error'; meta?: unknown } = {},
): ToolEntry {
  const text = typeof output === 'string' ? output : JSON.stringify(output)
  return {
    call: {
      id: 1, kind: 'tool-call', callId: 'c1', name,
      args: JSON.stringify(args), startedAt: 0,
    },
    result: {
      id: 2, kind: 'tool-result', callId: 'c1', name,
      status: options.status ?? 'ok', output: text,
      ...(options.meta === undefined ? {} : { meta: options.meta }),
    },
  }
}

function renderCard(
  entry: ToolEntry,
  width = 80,
  open = true,
): RenderedLine[] | undefined {
  return renderTimelineToolResult(entry, logCtx(width, open), open, { kind: 'tool', key: 'c1' })
}

function cardText(lines: RenderedLine[] | undefined): string {
  return (lines ?? []).map(line => plain(line.spans)).join('\n')
}

function expectCardFits(lines: RenderedLine[] | undefined, width: number, label: string): void {
  expect(lines, `${label}: expected a rendered card`).toBeDefined()
  expectDockRowsFit(lines!, width, label)
}

function receipt(overrides: Record<string, any> = {}): Record<string, any> {
  return {
    version: 1,
    tree: 'tree-1',
    title: 'Auth',
    branch: 'main',
    at: 2_000,
    previousAt: 1_000,
    before: 0.5,
    after: 0.75,
    total: 3,
    tasks: [
      {
        id: 't1', title: 'Wire form', note: 'validated',
        status: 'done', before: 0.5, after: 1,
      },
      {
        id: 't2', title: 'Add tests', note: '',
        status: 'blocked', before: 0, after: 0.25,
      },
    ],
    ...overrides,
  }
}

// ---- 1-row dock strip -------------------------------------------------------------------------------------------- //

describe('DST timeline dock strip', () => {
  it('renders one segmented strip row with progress, counts and hint when wide', () => {
    const state = stateWithTimeline(timelineState())
    const lines = dstProfile.chrome!.dockLines!(state, 100)
    expect(lines).toHaveLength(1)
    expectDockRowsFit(lines, 100, 'dock@100')
    const text = plain(lines[0]!.spans)
    expect(text).toContain('Timeline · ')
    expect(text).toContain('Auth')
    expect(text).toContain('75.00%')
    expect(text).toContain('✓ 2 done')
    expect(text).toContain('◐ 1 active')
    expect(text).toContain('○ 1 pending')
    expect(text).toContain('⊘ 0 blocked')
    expect(text).toContain('/timeline')
    expect(text).not.toContain('paused')
    expect(text).not.toContain('retired')
  })

  it('returns nothing below 24 columns and obeys the width/no-newline invariant at every width', () => {
    const state = stateWithTimeline(timelineState())
    for (const width of [0, 8, 16, 23]) {
      expect(dstProfile.chrome!.dockLines!(state, width), `width ${width}`).toEqual([])
    }
    for (let width = 24; width <= 140; width += 1) {
      const lines = dstProfile.chrome!.dockLines!(state, width)
      expect(lines, `width ${width}`).toHaveLength(1)
      expectDockRowsFit(lines, width, `dock@${width}`)
      expect(plain(lines[0]!.spans).trim().length, `width ${width}`).toBeGreaterThan(0)
    }
    // Narrow degradation keeps the percent and glyph counts once they fit; the hint
    // appears only where there is room for it.
    const narrow = plain(dstProfile.chrome!.dockLines!(state, 40)[0]!.spans)
    expect(narrow).toContain('75.00%')
    expect(narrow).toContain('✓ 2')
    expect(narrow).toContain('◐ 1')
    expect(narrow).not.toContain('/timeline')
    const withHint = plain(dstProfile.chrome!.dockLines!(state, 100)[0]!.spans)
    expect(withHint).toContain('75.00%')
    expect(withHint).toContain('/timeline')
    // The nested progress shape returned by the bridge also normalizes for the strip.
    const nestedRaw = rawSummary({
      trees: [summaryTree({ progress: { progress: 0.75, status: 'active' } })],
    })
    const nested = stateWithTimeline(normalizeDstTimelineState({ ...nestedRaw, sessionId: 's1' })!)
    expect(dstState(nested).timeline?.trees[0]).toMatchObject({ progress: 0.75, status: 'active' })
  })

  it('uses a segmented bar colored by state and handles empty or all-done trees', () => {
    const state = stateWithTimeline(timelineState())
    const bar = renderTimelineProgressBar(dstState(state).timeline!.trees[0]!.parts, 10)
    const barText = plain(bar)
    expect(barText).toHaveLength(10)
    expect(barText).toContain('█')
    expect(barText).toContain('▓')
    expect(barText).toContain('░')
    expect(renderTimelineProgressBar(dstState(state).timeline!.trees[0]!.parts, 0)).toEqual([])
    expect(plain(renderTimelineProgressBar({
      done: { fraction: 0, leaves: 0 }, active: { fraction: 0, leaves: 0 },
      pending: { fraction: 0, leaves: 0 }, blocked: { fraction: 0, leaves: 0 },
    }, 6))).toBe('░░░░░░')

    const done = stateWithTimeline(timelineState({
      trees: [summaryTree({
        title: 'Done tree',
        progress: 1,
        status: 'done',
        parts: {
          done: { fraction: 1, leaves: 3 }, active: { fraction: 0, leaves: 0 },
          pending: { fraction: 0, leaves: 0 }, blocked: { fraction: 0, leaves: 0 },
        },
        counts: { done: 3, active: 0, pending: 0, blocked: 0, paused: 0, total: 3 },
      })],
    }))
    const line = plain(dstProfile.chrome!.dockLines!(done, 124)[0]!.spans)
    expect(line).toContain('Done tree')
    expect(line).toContain('100.00%')
    expect(line).toContain('✓ 3 done')
    expect(line).toContain('◐ 0 active')
  })

  it('hides the strip when empty, disabled, unavailable, stale-session or malformed', () => {
    const noTrees = stateWithTimeline(timelineState({ trees: [], activeTreeId: null }))
    expect(dstProfile.chrome!.dockLines!(noTrees, 100)).toEqual([])
    const noActive = stateWithTimeline(timelineState({ activeTreeId: null }))
    expect(dstProfile.chrome!.dockLines!(noActive, 100)).toEqual([])
    const missingActive = stateWithTimeline(timelineState({ activeTreeId: 'tree-x' }))
    expect(dstProfile.chrome!.dockLines!(missingActive, 100)).toEqual([])
    const disabled = stateWithTimeline(timelineState(), { bridgeMethods: ['session/cancel'] })
    expect(dstProfile.chrome!.dockLines!(disabled, 100)).toEqual([])
    const stale = stateWithTimeline(timelineState(), { sessionId: 'other-session' })
    expect(dstProfile.chrome!.dockLines!(stale, 100)).toEqual([])
    const unavailable = stateWithTimeline(timelineState({ available: false }))
    expect(dstProfile.chrome!.dockLines!(unavailable, 100)).toEqual([])
    expect(renderTimelineDockLines(undefined, 100)).toEqual([])
    expect(renderTimelineDockLines(timelineState({ activeTreeId: null }), 100)).toEqual([])
    // A malformed stored slice is dropped by the state normalizer instead of crashing.
    const malformed = stateWithTimeline(undefined, { profileState: baseDst({ timeline: { id: 'bad' } as any }) })
    expect(dstState(malformed).timeline).toBeUndefined()
    expect(dstProfile.chrome!.dockLines!(malformed, 100)).toEqual([])
  })

  it('sanitizes titles and composes above the todo dock', () => {
    const state = stateWithTimeline(timelineState({
      trees: [summaryTree({ title: '\u001b[31mAuth\u001b[0m\u202e\nPlan' })],
    }), {
      profileState: baseDst({
        timeline: timelineState({
          trees: [summaryTree({ title: '\u001b[31mAuth\u001b[0m\u202e\nPlan' })],
        }),
        todos: [{ content: 'ship it', status: 'pending' }],
      }),
    })
    const lines = dstProfile.chrome!.dockLines!(state, 124)
    expect(lines.length).toBeGreaterThanOrEqual(2)
    expectDockRowsFit(lines, 124, 'composed dock')
    const text = cardText(lines)
    expect(text).toContain('Auth Plan')
    expect(text).not.toContain('\u001b')
    expect(text).not.toContain('\u202e')
    expect(text).toContain('ship it')
  })
})

// ---- notifications / refresh ------------------------------------------------------------------------------------- //

describe('DST timeline state updates', () => {
  function hostFor(
    initial: SessionState,
    request: (method: string, params: any) => Promise<unknown>,
  ) {
    let state = initial
    const patches: Array<Partial<SessionState>> = []
    const calls: Array<[string, any]> = []
    const host: ProfileNotificationHost = {
      get state() { return state },
      set(patch) {
        patches.push(patch)
        state = { ...state, ...patch }
      },
      addNotice() {},
      append() {},
      nextItemId: () => 1,
      request: (method, params) => {
        calls.push([method, params])
        return request(method, params)
      },
    }
    return {
      host, patches, calls,
      get state() { return state },
    }
  }

  it('folds dsh-tui/timeline into DstState with session and capability guards', () => {
    const initial = stateWithTimeline(undefined)
    const fake = hostFor(initial, async () => ({}))
    const payload = rawSummary()
    expect(applyDstNotification(BRIDGE_TIMELINE_NOTIFICATION, payload, fake.host)).toBe(true)
    expect(fake.patches).toHaveLength(1)
    const stored = dstState(fake.state).timeline
    expect(stored).toMatchObject({
      sessionId: 's1', seq: 3, activeTreeId: 'tree-1', available: true,
    })
    expect(stored?.trees[0]).toMatchObject({
      id: 'tree-1', title: 'Auth', progress: 0.75,
      counts: { done: 2, active: 1, pending: 1, blocked: 0, total: 4 },
    })
    expect(fake.patches).toHaveLength(1)
    // Redundant payload: no state churn.
    applyDstNotification(BRIDGE_TIMELINE_NOTIFICATION, payload, fake.host)
    expect(fake.patches).toHaveLength(1)
    // Stale session: ignored, no state churn.
    applyDstNotification(BRIDGE_TIMELINE_NOTIFICATION, rawSummary({ sessionId: 'old', seq: 9 }), fake.host)
    expect(fake.patches).toHaveLength(1)
    expect(dstState(fake.state).timeline?.seq).toBe(3)
    // Capability retracted: ignored.
    const withoutCap = hostFor(stateWithTimeline(undefined, { bridgeMethods: [] }), async () => ({}))
    applyDstNotification(BRIDGE_TIMELINE_NOTIFICATION, payload, withoutCap.host)
    expect(withoutCap.patches).toHaveLength(0)
    // Malformed payloads are harmless.
    for (const bad of [null, [], 'nope', 42]) {
      expect(applyDstNotification(BRIDGE_TIMELINE_NOTIFICATION, bad as any, fake.host)).toBe(true)
    }
    expect(fake.patches).toHaveLength(1)
    // Non-timeline notifications fall through to the subagent handler.
    expect(applyDstNotification('dsh-tui/other', {}, fake.host)).toBe(false)
  })

  it('routes dsh-tui/timeline through dstProfile.onNotification', () => {
    const fake = hostFor(stateWithTimeline(undefined), async () => ({}))
    expect(dstProfile.onNotification?.(
      BRIDGE_TIMELINE_NOTIFICATION,
      rawSummary({ seq: 7, activeTreeId: 'tree-1' }),
      fake.host,
    )).toBe(true)
    expect(dstState(fake.state).timeline?.seq).toBe(7)
  })

  it('refreshes summary state through timeline/state with race and capability guards', async () => {
    const initial = stateWithTimeline(undefined)
    const ok = hostFor(initial, async () => rawSummary({ seq: 5 }))
    await refreshDstTimeline(ok.host)
    expect(ok.calls).toEqual([[TIMELINE_METHOD, { sessionId: 's1', detail: 'summary' }]])
    expect(dstState(ok.state).timeline).toMatchObject({ sessionId: 's1', seq: 5, available: true })
    expect(ok.patches).toHaveLength(1)
    // Structural equality avoids a second patch on an identical refresh.
    await refreshDstTimeline(ok.host)
    expect(ok.patches).toHaveLength(1)

    // A capability-absent state clears without issuing any request.
    const stale = stateWithTimeline(timelineState(), { bridgeMethods: [] })
    const cleared = hostFor(stale, async () => rawSummary())
    await refreshDstTimeline(cleared.host)
    expect(cleared.calls).toEqual([])
    expect(dstState(cleared.state).timeline).toBeUndefined()
    expect(cleared.patches).toHaveLength(1)
    // Clearing again is a no-op.
    await refreshDstTimeline(cleared.host)
    expect(cleared.patches).toHaveLength(1)

    // A reply for a replaced session is discarded.
    const raced = hostFor(initial, async () => rawSummary({ seq: 9 }))
    const pending = refreshDstTimeline(raced.host)
    await Promise.resolve()
    raced.host.set({
      sessionId: 's2',
      profileState: baseDst({ timeline: timelineState({ sessionId: 's2', seq: 1 }) }),
    })
    await pending
    expect(dstState(raced.state).timeline).toMatchObject({ sessionId: 's2', seq: 1 })
    expect(raced.calls).toHaveLength(1)

    // Capability removed mid-flight: the late reply clears the old strip.
    const retracted = hostFor(stateWithTimeline(timelineState()), async (method) => {
      retracted.host.set({ bridgeMethods: [] })
      return rawSummary({ seq: 6 })
    })
    await refreshDstTimeline(retracted.host)
    expect(dstState(retracted.state).timeline).toBeUndefined()
    // One patch for the test's manual capability retraction, one for the clear.
    expect(retracted.patches).toHaveLength(2)

    // available:false clears the strip; RPC errors and malformed replies are safe.
    const unavailable = hostFor(stateWithTimeline(timelineState()), async () => ({
      available: false, seq: -1, activeTreeId: null, trees: [], reportCounts: [], reports: [],
    }))
    await refreshDstTimeline(unavailable.host)
    expect(dstState(unavailable.state).timeline).toBeUndefined()

    const failed = hostFor(stateWithTimeline(timelineState()), async () => { throw new Error('boom') })
    await expect(refreshDstTimeline(failed.host)).resolves.toBeUndefined()
    expect(dstState(failed.state).timeline).toBeDefined()

    const malformed = hostFor(stateWithTimeline(timelineState()), async () => 'not-an-object')
    await expect(refreshDstTimeline(malformed.host)).resolves.toBeUndefined()
    expect(dstState(malformed.state).timeline).toBeUndefined()
  })

  it('refreshes and clears the live strip when bridge capabilities change', async () => {
    const connection = makeFakeConnection({
      [TIMELINE_METHOD]: (params: any) => rawSummary({ sessionId: params.sessionId, seq: 4 }),
    }, {
      methods: ['session/cancel'],
      profile: { name: 'dst', dshProfile: 'dst' },
    })
    const controller = new SessionController(connection.connection)
    expect(controller.profile.id).toBe('dst')
    const sessionId = controller.getSnapshot().sessionId
    try {
      await vi.waitFor(() => {
        expect(connection.calls.some(([method]) => method === TIMELINE_METHOD)).toBe(false)
      })
      expect(dstState(controller.getSnapshot()).timeline).toBeUndefined()
      expect(dstProfile.chrome!.dockLines!(controller.getSnapshot(), 100)).toEqual([])

      connection.notify('dsh-tui/capabilities-changed', {
        version: 1,
        methods: ['session/cancel', TIMELINE_METHOD],
      })
      await vi.waitFor(() => {
        expect(dstState(controller.getSnapshot()).timeline).toMatchObject({
          sessionId, seq: 4, available: true,
        })
      })
      expect(connection.calls).toContainEqual([
        TIMELINE_METHOD, { sessionId, detail: 'summary' },
      ])
      const lines = dstProfile.chrome!.dockLines!(controller.getSnapshot(), 100)
      expect(lines).toHaveLength(1)
      expect(plain(lines[0]!.spans)).toContain('75.00%')

      // Live summary notifications update the same strip.
      connection.notify(BRIDGE_TIMELINE_NOTIFICATION, rawSummary({
        sessionId,
        seq: 5,
        trees: [summaryTree({ title: 'V2', progress: 1, status: 'done' })],
      }))
      expect(dstState(controller.getSnapshot()).timeline?.seq).toBe(5)
      const updated = plain(dstProfile.chrome!.dockLines!(controller.getSnapshot(), 100)[0]!.spans)
      expect(updated).toContain('V2')
      expect(updated).toContain('100.00%')

      // Retracting the capability clears the strip immediately.
      connection.notify('dsh-tui/capabilities-changed', {
        version: 1,
        methods: ['session/cancel'],
      })
      await vi.waitFor(() => {
        expect(dstState(controller.getSnapshot()).timeline).toBeUndefined()
      })
      expect(dstProfile.chrome!.dockLines!(controller.getSnapshot(), 100)).toEqual([])
    } finally {
      await controller.close()
    }
  })
})

// ---- tool argument summaries & cards ----------------------------------------------------------------------------- //

describe('DST timeline tool summaries and cards', () => {
  it('summarizes the five timeline_* tool calls', () => {
    expect(timelineArgSummary('timeline_tree', { action: 'start', title: 'Auth' })).toBe('start · Auth')
    expect(timelineArgSummary('timeline_tree', { action: 'select', id: 'tree-1' })).toBe('select · tree-1')
    expect(timelineArgSummary('timeline_tree', {})).toBeUndefined()
    expect(timelineArgSummary('timeline_tasks', {
      tasks: [{ title: 'Wire form', status: 'done' }, { id: 't2', status: 'blocked' }, { title: 'Third' }],
    })).toBe('3 tasks · Wire form → done · t2 → blocked · +1 more')
    expect(timelineArgSummary('timeline_tasks', { tasks: [] })).toBeUndefined()
    expect(timelineArgSummary('timeline_pull', { tree: 'tree-1', limit: 3 })).toBe('tree tree-1 · limit 3')
    expect(timelineArgSummary('timeline_pull', {})).toBe('next work')
    expect(timelineArgSummary('timeline_read', { annotation: 'note-1' })).toBe('annotation note-1')
    expect(timelineArgSummary('timeline_read', { report: 'report-1' })).toBe('report report-1')
    expect(timelineArgSummary('timeline_read', { task: 't1' })).toBe('task t1')
    expect(timelineArgSummary('timeline_read', { status: 'blocked' })).toBe('status blocked')
    expect(timelineArgSummary('timeline_read', { tree: 'tree-1' })).toBe('tree tree-1')
    expect(timelineArgSummary('timeline_read', {})).toBe('plan')
    expect(timelineArgSummary('timeline_reply', { id: 'note-1', text: 'Done' })).toBe('reply · note-1 · Done')
    expect(timelineArgSummary('timeline_reply', { id: 'note-1' })).toBe('reply · note-1')
    expect(timelineArgSummary('timeline_reply', {})).toBe('reply')
    expect(timelineArgSummary('bash', { command: 'ls' })).toBeUndefined()
    // The DST arg summary falls through to the timeline summaries.
    expect(dstArgSummary('timeline_pull', { tree: 'tree-1' })).toBe('tree tree-1')
  })

  it('renders a timeline_tasks receipt card from meta (delta, tasks, notes, +N more)', () => {
    const full = receipt({
      total: 5,
      tasks: [
        { id: 't1', title: 'Wire form', status: 'done', before: 0.5, after: 1, note: 'done\nwith care' },
        { id: 't2', title: 'Add tests', status: 'blocked', before: 0, after: 0.25, note: '' },
      ],
    })
    const entry = toolEntry('timeline_tasks', {}, { bug: 'missing' }, { meta: { timeline: full } })
    const lines = renderCard(entry, 80)
    expectCardFits(lines, 80, 'receipt@80')
    const text = cardText(lines)
    expect(text).toContain('Auth')
    expect(text).toContain('50.00% → 75.00%')
    expect(text).toContain('Wire form')
    expect(text).toContain('Wire form  50.00% → 100.00%')
    expect(text).toContain('done with care')
    expect(text).toContain('⊘ Add tests')
    expect(text).toContain('25.00%')
    expect(text).toContain('blocked')
    expect(text).toContain('… +3 more tasks')
    expect(text).not.toContain('"version"')
    for (const width of [40, 60, 100, 120]) {
      expectCardFits(renderCard(entry, width), width, `receipt@${width}`)
    }

    // Same rounded progress prints one percentage, not a fake arrow.
    const flat = receipt({ before: 0.5, after: 0.500001 })
    expect(formatProgressChange(flat.before, flat.after)).toBe('50.00%')
    const flatEntry = toolEntry('timeline_tasks', {}, {}, { meta: { timeline: flat } })
    const flatHeader = plain(renderCard(flatEntry, 80)![0]!.spans)
    expect(flatHeader).toContain('50.00%')
    expect(flatHeader).not.toContain('→')

    // Compact (folded) rows still summarize the delta.
    const compact = cardText(renderCard(entry, 80, false))
    expect(compact).toContain('▸ Auth')
    expect(compact).toContain('50.00% → 75.00%')
  })

  it('falls back to the JSON result when the receipt meta is missing or invalid', () => {
    const output = {
      tree: 'tree-1',
      progress: { progress: 0.5, status: 'active' },
      priorities: [
        { tree: 'tree-1', task: 't1', title: 'Task A', priority: 'P1', status: 'active' },
        { tree: 'tree-1', task: 't2', title: 'Task B', priority: 'P0', status: 'blocked' },
      ],
    }
    const plainEntry = toolEntry('timeline_tasks', {}, output)
    const lines = renderCard(plainEntry, 80)
    expectCardFits(lines, 80, 'tasks-fallback')
    const text = cardText(lines)
    expect(text).toContain('Tree tree-1')
    expect(text).toContain('50.00%')
    expect(text).toContain('active')
    expect(text).toContain('P1 Task A')
    expect(text).toContain('P0 Task B')
    expect(text).not.toContain('"priorities"')
    // Invalid meta also falls back.
    const badMeta = toolEntry('timeline_tasks', {}, output, {
      meta: { timeline: { ...receipt(), version: 2 } },
    })
    expect(cardText(renderCard(badMeta, 80))).toContain('Tree tree-1')
    // Unparseable output and error results return undefined (core raw rendering).
    expect(renderCard(toolEntry('timeline_tasks', {}, 'not json'))).toBeUndefined()
    expect(renderCard(toolEntry('timeline_tasks', {}, output, {
      status: 'error', meta: { timeline: receipt() },
    }))).toBeUndefined()
    expect(renderCard(toolEntry('timeline_tasks', {}, '   '))).toBeUndefined()
    // Non-timeline tool names are left alone.
    expect(renderCard(toolEntry('bash', {}, {}))).toBeUndefined()
  })

  it('renders pull, tree, read and reply cards with sanitized bounded rows', () => {
    const pull = toolEntry('timeline_pull', { tree: 'tree-1', limit: 2 }, {
      tree: {
        id: 'tree-1', title: 'Auth', status: 'active',
        progress: { progress: 0.6, status: 'active' },
      },
      next: 't2',
      counts: { done: 2, active: 1, pending: 1, blocked: 0, paused: 0, total: 4 },
      tasks: [
        { id: 't2', title: '\u001b[31mAdd tests\u001b[0m', status: 'active', priority: 'P0', note: 'use vitest' },
        { id: 't3', title: 'Docs', status: 'pending', priority: null, note: '' },
      ],
      hasMore: true,
      total: 5,
    })
    const pullLines = renderCard(pull, 80)
    expectCardFits(pullLines, 80, 'pull')
    const pullText = cardText(pullLines)
    expect(pullText).toContain('Auth')
    expect(pullText).toContain('60.00%')
    expect(pullText).toContain('next: t2')
    expect(pullText).toContain('done 2 · active 1 · pending 1 · paused 0 · blocked 0')
    expect(pullText).toContain('P0 Add tests')
    expect(pullText).toContain('use vitest')
    expect(pullText).toContain('… +3 tasks')
    expect(pullText).not.toContain('\u001b')
    for (const width of [40, 70, 120]) {
      expectCardFits(renderCard(pull, width), width, `pull@${width}`)
    }
    const emptyPull = cardText(renderCard(toolEntry('timeline_pull', {}, { next: null }), 80))
    expect(emptyPull).toContain('No active task tree')

    const tree = toolEntry('timeline_tree', {}, {
      activeTree: 'tree-2',
      trees: [
        { id: 'tree-1', title: 'Old plan', description: '', status: 'done' },
        { id: 'tree-2', title: 'Auth', description: '', status: 'active' },
      ],
    })
    const treeText = cardText(renderCard(tree, 80))
    expect(treeText).toContain('Active tree: Auth (tree-2)')
    expect(treeText).toContain('Old plan (tree-1)')
    expect(treeText).toContain('▸ Auth (tree-2)')
    expectCardFits(renderCard(tree, 80), 80, 'tree')

    const taskRead = toolEntry('timeline_read', { task: 't1' }, {
      tree: { id: 'tree-1', title: 'Auth', progress: { progress: 0.75, status: 'active' } },
      task: {
        id: 't1', title: 'Wire form', status: 'active', progress: 0.5,
        effectivePriority: 'P1', note: 'long note that wraps across rows '.repeat(4),
        details: 'line one\nline two',
      },
    })
    for (const width of [40, 80, 120]) {
      const lines = renderCard(taskRead, width)
      expectCardFits(lines, width, `read-task@${width}`)
    }
    const taskText = cardText(renderCard(taskRead, 80))
    expect(taskText).toContain('Auth')
    expect(taskText).toContain('Wire form')
    expect(taskText).toContain('50.00%')
    expect(taskText).toContain('P1')
    expect(taskText).toContain('long note that wraps')
    expect(taskText).toContain('line one')
    expect(taskText).toContain('line two')

    const treeRead = toolEntry('timeline_read', { tree: 'tree-1' }, {
      tree: {
        id: 'tree-1', title: 'Auth', description: 'Ship auth safely',
        progress: { progress: 0.5, status: 'active' },
        tasks: [
          { id: 't1', parent: null, title: 'Parent', status: 'active', progress: 0.5 },
          { id: 't2', parent: 't1', title: 'Child', status: 'pending', progress: 0, note: 'child note' },
          { id: 't3', parent: null, title: 'Retired', status: 'retired', progress: 0 },
        ],
      },
      errors: [],
    })
    const treeReadText = cardText(renderCard(treeRead, 80))
    expect(treeReadText).toContain('Ship auth safely')
    expect(treeReadText).toContain('Parent')
    expect(treeReadText).toContain('Child')
    expect(treeReadText).toContain('child note')
    expect(treeReadText).not.toContain('Retired')
    expectCardFits(renderCard(treeRead, 40), 40, 'read-tree@40')

    const reportRead = toolEntry('timeline_read', { report: 'r1' }, {
      report: {
        id: 'r1', level: 0, start: 1_000, end: 2_000,
        source: 'model', toolCount: 4, periodLabel: '15m',
        summary: {
          progress: ['Finished auth flow', 'Long progress text '.repeat(6)],
          uncertainties: ['Token refresh?'],
          userActions: ['Confirm scope'],
        },
      },
      annotations: [{ id: 'n1' }],
    })
    for (const width of [40, 80]) {
      expectCardFits(renderCard(reportRead, width), width, `read-report@${width}`)
    }
    const reportText = cardText(renderCard(reportRead, 80))
    expect(reportText).toContain('[15m]')
    expect(reportText).toContain('4 tools')
    expect(reportText).toContain('1 notes')
    expect(reportText).toContain('Finished auth flow')
    expect(reportText).toContain('uncertainties:')
    expect(reportText).toContain('Confirm scope')

    const annotationRead = toolEntry('timeline_read', { annotation: 'n1' }, {
      annotation: {
        id: 'n1',
        text: '\u001b[31mCheck scope\u001b[0m\nplease',
        reply: { text: 'Confirmed' },
        control: { action: 'resume', delivery: 'injected', outcome: { status: 'applied' } },
      },
      context: { id: 'tree-1', title: 'Auth' },
    })
    const annotationText = cardText(renderCard(annotationRead, 80))
    expect(annotationText).toContain('Annotation n1')
    expect(annotationText).toContain('Check scope')
    expect(annotationText).toContain('reply: Confirmed')
    expect(annotationText).toContain('control: resume · injected · applied')
    expect(annotationText).toContain('context: Auth')
    expect(annotationText).not.toContain('\u001b')
    expectCardFits(renderCard(annotationRead, 40), 40, 'read-annotation@40')

    const reply = toolEntry('timeline_reply', { id: 'n1', text: 'ok' }, {
      annotation: 'n1', replied: true, planState: 'active',
    })
    const replyText = cardText(renderCard(reply, 80))
    expect(replyText).toContain('Annotation n1')
    expect(replyText).toContain('replied')
    expect(replyText).toContain('plan active')
    expectCardFits(renderCard(reply, 40), 40, 'reply')
    const saved = cardText(renderCard(toolEntry('timeline_reply', {}, {
      annotation: 'n2', resolved: true,
    }), 80))
    expect(saved).toContain('resolved')
  })

  it('normalizes receipts strictly and keeps long notes within the row width', () => {
    expect(normalizeTimelineReceipt(receipt())).toMatchObject({
      version: 1, tree: 'tree-1', title: 'Auth', total: 3,
    })
    expect(normalizeTimelineReceipt({ ...receipt(), version: 2 })).toBeUndefined()
    expect(normalizeTimelineReceipt({ ...receipt(), tree: '' })).toBeUndefined()
    expect(normalizeTimelineReceipt({ ...receipt(), tasks: [] })).toBeUndefined()
    expect(normalizeTimelineReceipt({ ...receipt(), total: 1 })).toBeUndefined()
    expect(normalizeTimelineReceipt({ ...receipt(), previousAt: null })).toMatchObject({ previousAt: null })
    expect(normalizeTimelineReceipt({ ...receipt(), previousAt: 'bad' })).toBeUndefined()
    expect(normalizeTimelineReceipt({
      ...receipt(),
      tasks: Array.from({ length: 8 }, (_, index) => ({
        id: `t${index}`, title: `Task ${index}`, status: 'active',
        before: 0, after: 0.5, note: `note ${index} `.repeat(30),
      })),
      total: 8,
    })?.tasks).toHaveLength(6)
    const longNote = 'note '.repeat(200)
    const entry = toolEntry('timeline_tasks', {}, {}, {
      meta: {
        timeline: receipt({
          title: 'Long title '.repeat(20),
          total: 2,
          tasks: [{ id: 't1', title: 'Task', status: 'active', before: 0, after: 0.5, note: longNote }],
        }),
      },
    })
    for (const width of [24, 36, 50, 80]) {
      expectCardFits(renderCard(entry, width), width, `long-note@${width}`)
    }
    // Carrying no meta still renders the JSON fallback rather than returning undefined.
    expect(renderCard(toolEntry('timeline_tasks', {}, { tree: 'x', progress: { progress: 0.1 } }), 80))
      .toBeDefined()
  })
})

// ---- progress formatting + tool result meta preservation -------------------------------------------------------- //

describe('DST timeline progress formatting and tool-result meta', () => {
  it('matches the web progress formatting edge cases', () => {
    expect(formatProgress(0)).toBe('0.00')
    expect(formatProgress(0.5)).toBe('50.00')
    expect(formatProgress(1)).toBe('100.00')
    expect(formatProgress(0.99999)).toBe('99.99')
    expect(formatProgress(-1)).toBe('0.00')
    expect(formatProgress(2)).toBe('100.00')
    expect(formatProgress(0.99999, 3)).toBe('99.999')
    expect(formatProgressChange(0.5, 0.75)).toBe('50.00% → 75.00%')
  })

  it('preserves tool/result meta in replay and live session events', async () => {
    const meta = { timeline: receipt() }
    const events = [
      { type: 'turn/start', seq: 1, data: { turn: 1 } },
      { type: 'tool/call', seq: 2, data: { callId: 'c1', name: 'timeline_tasks', arguments: '{}' } },
      {
        type: 'tool/result', seq: 3,
        data: {
          message: { toolCallId: 'c1', content: [{ type: 'text', text: '{"tree":"tree-1"}' }] },
          meta,
        },
      },
      { type: 'turn/end', seq: 4, data: { turn: 1, reason: { kind: 'completed' } } },
    ]
    let id = 1
    const replayed = replayEvents(events, () => id++)
    const replayedResult = replayed.items.find(
      (item): item is ToolResultItem => item.kind === 'tool-result',
    )
    expect(replayedResult?.meta).toEqual(meta)

    const connection = makeFakeConnection({}, {
      methods: ['session/cancel'],
      profile: { name: 'dst', dshProfile: 'dst' },
    })
    const controller = new SessionController(connection.connection)
    const sessionId = controller.getSnapshot().sessionId
    try {
      connection.notify('session.event', {
        sessionId,
        event: { type: 'tool/call', seq: 1, data: { callId: 'c9', name: 'timeline_tasks', arguments: '{}' } },
      })
      connection.notify('session.event', {
        sessionId,
        event: {
          type: 'tool/result', seq: 2,
          data: {
            message: { toolCallId: 'c9', content: [{ type: 'text', text: '{"tree":"tree-1"}' }] },
            meta,
          },
        },
      })
      const items: Item[] = controller.getSnapshot().items
      const result = items.find((item): item is ToolResultItem => item.kind === 'tool-result')
      expect(result?.meta).toEqual(meta)
    } finally {
      await controller.close()
    }
  })
})

// ---- /timeline read-only Tasks / Reports viewer + command routing ----------------------------------------------- //

describe('DST /timeline overlay viewer and command', () => {
  function snapTask(overrides: Record<string, any> = {}): Record<string, any> {
    return {
      id: 't1', parent: null, title: 'Task', description: '', status: 'active',
      progress: 0.5, done: [1, 2], timeShare: 1, remaining: null, mode: 'serial',
      note: '', details: '', priority: null, effectivePriority: null, kind: 'leaf',
      createdAt: 1, updatedAt: 1, ...overrides,
    }
  }

  function snapReport(overrides: Record<string, any> = {}): Record<string, any> {
    return {
      id: 'report-1', level: 0, start: 1_000_000, end: 1_900_000,
      policy: JSON.stringify([900_000, 4, 4]), children: [], source: 'model',
      toolCount: 5, covered: 5, contextSeq: 1, workMs: 120_000,
      summary: { progress: ['Did the work'], uncertainties: [], userActions: [] },
      ...overrides,
    }
  }

  function snapTree(overrides: Record<string, any> = {}): Record<string, any> {
    return {
      id: 'tree-1', title: 'Auth', description: 'Ship auth', createdAt: 1,
      progress: { progress: 0.5, status: 'active' },
      parts: {
        done: { fraction: 0.5, leaves: 1 }, active: { fraction: 0.5, leaves: 1 },
        pending: { fraction: 0, leaves: 0 }, blocked: { fraction: 0, leaves: 0 },
      },
      counts: { done: 1, active: 1, pending: 0, blocked: 0, paused: 0, retired: 0, total: 2 },
      tasks: [
        snapTask({
          id: 'group', title: 'Root group', status: 'active', kind: 'group', progress: 0.5,
          effectivePriority: 'P1', done: [0, 1],
        }),
        snapTask({
          id: 'leaf', parent: 'group', title: 'Leaf task', status: 'done', kind: 'leaf',
          progress: 1, priority: 'P0', effectivePriority: 'P0', done: [1, 1],
          note: 'Finished leaf', details: 'Leaf details',
        }),
        snapTask({ id: 'retired', title: 'Retired task', status: 'retired', done: [0, 1] }),
      ],
      ...overrides,
    }
  }

  function rawFull(overrides: Record<string, any> = {}): Record<string, any> {
    return {
      available: true, seq: 4, activeTreeId: 'tree-1',
      trees: [snapTree()],
      reports: [snapReport()],
      reportCounts: [{ level: 0, periodMs: 900_000, periodLabel: '15m', count: 1 }],
      annotationCount: 0, error: null, truncatedReports: 0,
      ...overrides,
    }
  }

  function rowsFit(lines: RenderedLine[], width: number, label: string): void {
    for (const line of lines) {
      const text = plain(line.spans)
      expect(text, `${label}: embedded newline`).not.toMatch(/[\r\n]/)
      expect(cellWidth(text), `${label}: overflow ${JSON.stringify(text)}`).toBeLessThanOrEqual(width)
      if (line.decor !== undefined) expect(line.decor).toBeLessThanOrEqual(width)
    }
  }

  function commandState(overrides: Partial<SessionState> = {}): SessionState {
    return makeSessionState({
      sessionId: 's1', profile: 'dst', dshProfile: 'dst',
      profileExtension: dstProfile,
      bridgeMethods: [TIMELINE_METHOD],
      profileState: baseDst(),
      ...overrides,
    })
  }

  function fakeCommandController(options: {
    state?: SessionState
    request?: (method: string, params: any) => Promise<unknown>
    noOpenOverlay?: boolean
    noSubmitNative?: boolean
  } = {}) {
    let state = options.state ?? commandState()
    const notices: Array<{ text: string; style?: string }> = []
    const requests: Array<[string, any]> = []
    const opened: ProfileOverlaySpec[] = []
    const submitted: Array<[string, string]> = []
    const info: Span[][] = []
    const host: ProfileNotificationHost = {
      get state() { return state },
      set(patch) { state = { ...state, ...patch } },
      addNotice(text, style) { notices.push({ text, ...(style === undefined ? {} : { style }) }) },
      append() {},
      nextItemId: () => 1,
      request: (method, params) => {
        requests.push([method, params])
        return options.request === undefined
          ? Promise.resolve(rawFull())
          : options.request(method, params)
      },
    }
    const controller: ProfileController = {
      profileHost: host,
      getSnapshot: () => state,
      answerApproval() {},
      addInfo(lines) { info.push(...lines) },
      ...(options.noOpenOverlay === true ? {} : { openOverlay: (spec: ProfileOverlaySpec) => { opened.push(spec) } }),
      ...(options.noSubmitNative === true
        ? {}
        : {
            submitNative: (command: string, raw: string) => {
              submitted.push([command, raw])
            },
          }),
      flash() {},
    }
    return {
      controller, notices, requests, opened, submitted, info,
      setState(next: SessionState) { state = next },
      get state() { return state },
    }
  }

  it('renders the Tasks tab: empty state, multi-tree active-first, hierarchy, priorities, notes/details and retired hidden', () => {
    const empty = normalizeTimelineSnapshot(rawFull({ trees: [], activeTreeId: null }))!
    const emptyText = cardText(renderTimelineTasksTab(empty, 80))
    expect(emptyText).toContain('No task tree in this session yet')
    expect(emptyText).toContain('/timeline @plan.timeline.json')

    const noTasks = normalizeTimelineSnapshot(rawFull({
      trees: [snapTree({ id: 'empty-tree', title: 'Empty', tasks: [] })],
      activeTreeId: 'empty-tree',
    }))!
    expect(cardText(renderTimelineTasksTab(noTasks, 80))).toContain('No tasks in this tree yet')

    const raw = rawFull({
      activeTreeId: 'tree-2',
      trees: [
        snapTree({ id: 'tree-1', title: 'Older plan', description: 'Old', tasks: [] }),
        snapTree({
          id: 'tree-2', title: 'Auth', description: 'Ship auth',
          tasks: [
            snapTask({
              id: 'group', title: 'Root group', status: 'active', kind: 'group', progress: 0.5,
              effectivePriority: 'P1', done: [0, 1],
            }),
            snapTask({
              id: 'leaf', parent: 'group', title: 'Leaf task', status: 'done', kind: 'leaf',
              progress: 1, priority: 'P0', effectivePriority: 'P0', done: [1, 1],
              note: 'Finished leaf', details: 'Leaf details with a long wrapped sentence '.repeat(6),
            }),
            snapTask({
              id: 'note', parent: 'group', title: 'Blocked task', status: 'blocked', kind: 'leaf',
              done: [0, 2], note: 'waiting\r\non\tapi', details: 'blocked details',
            }),
            snapTask({ id: 'retired', title: 'Retired task', status: 'retired', done: [0, 1] }),
            snapTask({ id: 'retired-parent', title: 'Retired group', status: 'retired' }),
            snapTask({ id: 'orphan', parent: 'retired-parent', title: 'Orphan child', status: 'pending', done: [0, 1] }),
          ],
        }),
      ],
    })
    const snapshot = normalizeTimelineSnapshot(raw)!
    const lines = renderTimelineTasksTab(snapshot, 80)
    const text = cardText(lines)
    expect(text).toContain('Auth')
    expect(text).toContain('[active]')
    expect(text).toContain('Ship auth')
    expect(text).toContain('Older plan')
    // Active tree comes first, and non-active trees follow below.
    expect(text.indexOf('Auth')).toBeLessThan(text.indexOf('Older plan'))
    expect(text).toContain('50.00%')
    expect(text).toContain('✓ 1 done')
    expect(text).toContain('◐ 1 active')
    expect(text).toContain('P1 Root group')
    expect(text).toContain('P0 Leaf task')
    expect(text).toContain('50.00%')
    expect(text).toContain('1/1')
    expect(text).toContain('Finished leaf')
    expect(text).toContain('Leaf details')
    expect(text).toContain('waiting on api')
    expect(text).not.toContain('Retired task')
    expect(text).not.toContain('Retired group')
    expect(text).toContain('Orphan child')
    // Indentation marks the child below its parent.
    const rootLine = lines.find(line => plain(line.spans).includes('Root group'))!
    const childLine = lines.find(line => plain(line.spans).includes('Leaf task'))!
    const indentOf = (line: RenderedLine): number => plain(line.spans).search(/\S/)
    expect(indentOf(childLine)).toBeGreaterThan(indentOf(rootLine))
    for (const width of [20, 32, 50, 80, 120]) {
      rowsFit(renderTimelineTasksTab(snapshot, width), width, `tasks@${width}`)
    }
    expect(renderTimelineTasksTab(snapshot, 0)).toEqual([])
    expect(timelineTasksLines).toBe(renderTimelineTasksTab)
  })

  it('sanitizes Tasks tab titles, notes and details across ANSI, bidi and newlines', () => {
    const raw = rawFull({
      trees: [snapTree({
        title: '\u001b[31mAuth\u001b[0m\u202e\nPlan',
        description: 'Goal\u202c\nline',
        tasks: [snapTask({
          title: '\u001b[32mTask\u001b[0m\u2066 title',
          note: 'note\u0007\u001b[31mred\u001b[0m\nsecond',
          details: 'details\u202e\nline two',
          status: 'active',
        })],
      })],
    })
    const snapshot = normalizeTimelineSnapshot(raw)!
    for (const width of [20, 40, 80]) {
      const lines = renderTimelineTasksTab(snapshot, width)
      rowsFit(lines, width, `dirty-tasks@${width}`)
      const text = cardText(lines)
      expect(text).not.toMatch(/[\u001b\u202e\u202c\u2066\u0007]/)
      if (width === 80) {
        expect(text).toContain('Auth')
        expect(text).toContain('Task')
        expect(text).toContain('note')
        expect(text).toContain('details')
      }
    }
  })

  it('renders the Reports tab: error banner, empty state, period groups newest-first, headers, bullets and truncation', () => {
    const errorSnap = normalizeTimelineSnapshot(rawFull({
      reports: [],
      error: '\u001b[31mreport failed\u001b[0m\u202e\nline',
    }))!
    const emptyLines = renderTimelineReportsTab(errorSnap, 80)
    rowsFit(emptyLines, 80, 'reports-empty')
    const emptyText = cardText(emptyLines)
    expect(emptyText).toContain('report failed')
    expect(emptyText).not.toContain('\u001b')
    expect(emptyText).not.toContain('\u202e')
    expect(emptyText).toContain('No timed reports yet (default 15m / 1h / 4h)')
    expect(renderTimelineReportsTab(normalizeTimelineSnapshot(rawFull())!, 0)).toEqual([])

    const reports = [
      snapReport({
        id: 'r15-old', level: 0, start: 1_000_000, end: 1_900_000,
        toolCount: 3, workMs: 120_000,
        summary: { progress: ['old progress'], uncertainties: [], userActions: [] },
      }),
      snapReport({
        id: 'r1h', level: 1, start: 2_000_000, end: 5_600_000,
        policy: JSON.stringify([900_000, 4, 4]), toolCount: 12, workMs: 900_000,
        children: ['r15-old', 'r15-new'], source: 'no-activity',
        summary: { progress: ['hour rollup'], uncertainties: ['hour uncertainty'], userActions: ['hour action'] },
      }),
      snapReport({
        id: 'r15-new', level: 0, start: 6_000_000, end: 6_900_000,
        policy: JSON.stringify([900_000, 4, 4]), toolCount: 4, workMs: 60_000,
        summary: {
          progress: ['new progress', 'second progress '.repeat(20)],
          uncertainties: ['open question'],
          userActions: ['ask user'],
        },
      }),
    ]
    const snap = normalizeTimelineSnapshot(rawFull({ reports, truncatedReports: 3 }))!
    const lines = renderTimelineReportsTab(snap, 100)
    rowsFit(lines, 100, 'reports')
    const text = cardText(lines)
    // Grouped by saved period: both 15m reports before the 1h rollup, newest first inside 15m.
    expect(text).toContain('[15m]')
    expect(text).toContain('[1h]')
    expect(text.indexOf('[15m]')).toBeLessThan(text.indexOf('[1h]'))
    expect(text.indexOf('new progress')).toBeLessThan(text.indexOf('old progress'))
    expect(text).toContain('3 tools')
    expect(text).toContain('12 tools')
    expect(text).toContain('work 2m')
    expect(text).toContain('work 15m')
    expect(text).toContain('children 2')
    expect(text).toContain('no-activity')
    expect(text).toContain('progress:')
    expect(text).toContain('• old progress')
    expect(text).toContain('uncertainties:')
    expect(text).toContain('• hour uncertainty')
    expect(text).toContain('userActions:')
    expect(text).toContain('• ask user')
    expect(text).toContain('3 older reports truncated')
    const truncation = lines.find(line => plain(line.spans).includes('truncated'))!
    expect(truncation.spans.every(span => span.dim === true)).toBe(true)
    expect(timelineReportsLines).toBe(renderTimelineReportsTab)
    for (const width of [24, 40, 80, 120]) {
      rowsFit(renderTimelineReportsTab(snap, width), width, `reports@${width}`)
    }
  })

  it('derives report period labels from saved policy with the default 15m/1h/4h cadence fallback', () => {
    const policy = JSON.stringify([900_000, 4, 4])
    expect(savedReportPeriod({ level: 0, policy })).toBe(900_000)
    expect(savedReportPeriod({ level: 1, policy })).toBe(3_600_000)
    expect(savedReportPeriod({ level: 2, policy })).toBe(14_400_000)
    expect(savedReportPeriod({ level: 3, policy })).toBeUndefined()
    expect(savedReportPeriod({ level: 1, policy: 'bad' })).toBe(3_600_000)
    expect(savedReportPeriod({ level: 1 })).toBe(3_600_000)
    expect([900_000, 3_600_000, 14_400_000].map(formatReportPeriod)).toEqual(['15m', '1h', '4h'])
    const snap = normalizeTimelineSnapshot(rawFull({
      reports: [
        snapReport({ id: 'p-no-policy', level: 1, policy: '', periodLabel: undefined, periodMs: undefined }),
      ],
    }))!
    expect(snap.reports[0]).toMatchObject({ periodMs: 3_600_000, periodLabel: '1h' })
    expect(cardText(renderTimelineReportsTab(snap, 80))).toContain('[1h]')
  })

  it('registers /timeline with the exact local command spec and gates it on timeline/state', () => {
    expect(dstProfile.commands?.find(command => command.name === '/timeline')).toEqual({
      name: '/timeline',
      about: 'view the session timeline (Tasks / Reports); /timeline @file imports a checkpoint',
      group: 'Session',
      kind: 'local',
      requires: TIMELINE_METHOD,
    })
  })

  it('shows a dim notice without leaking to the model when timeline/state is absent', async () => {
    const fake = fakeCommandController({
      state: commandState({ bridgeMethods: [] }),
    })
    expect(await dstProfile.handleCommand?.('/timeline', '/timeline', '', fake.controller)).toBe(true)
    expect(fake.notices).toHaveLength(1)
    expect(fake.notices[0]?.style).toBe('dim')
    expect(fake.notices[0]?.text).toContain('@deepseek-ai/dsh-timeline')
    expect(fake.notices[0]?.text).toContain('/plugins')
    expect(fake.requests).toEqual([])
    expect(fake.opened).toEqual([])
    expect(fake.submitted).toEqual([])
    // `/timeline @file` with the capability absent never reaches submitNative either.
    expect(await dstProfile.handleCommand?.('/timeline', '/timeline @plan.timeline.json', '@plan.timeline.json', fake.controller)).toBe(true)
    expect(fake.submitted).toEqual([])
    expect(fake.notices).toHaveLength(2)
  })

  it('forwards /timeline @file arguments to submitNative with the raw display text', async () => {
    const fake = fakeCommandController()
    const raw = '/timeline @"my plan.timeline.json" --continue --copy'
    expect(await dstProfile.handleCommand?.(
      '/timeline', raw, ' @"my plan.timeline.json" --continue --copy', fake.controller,
    )).toBe(true)
    expect(fake.submitted).toEqual([
      ['/timeline @"my plan.timeline.json" --continue --copy', raw],
    ])
    expect(fake.requests).toEqual([])
    expect(fake.opened).toEqual([])
    expect(fake.notices).toEqual([])
    // A stub controller without submitNative gets a calm fallback notice.
    const noSubmit = fakeCommandController({ noSubmitNative: true })
    expect(await dstProfile.handleCommand?.(
      '/timeline', '/timeline @plan.timeline.json', '@plan.timeline.json', noSubmit.controller,
    )).toBe(true)
    expect(noSubmit.notices).toHaveLength(1)
    expect(noSubmit.notices[0]?.text.toLowerCase()).toContain('timeline import')
  })

  it('fetches the full snapshot and opens the Tasks/Reports overlay with a same-session reload', async () => {
    const snapshots = [rawFull(), rawFull({
      trees: [snapTree({ title: 'Reloaded tree', tasks: [] })],
      reports: [],
    })]
    let call = 0
    const fake = fakeCommandController({
      request: async () => snapshots[Math.min(call++, snapshots.length - 1)],
    })
    expect(await dstProfile.handleCommand?.('/timeline', '/timeline', '', fake.controller)).toBe(true)
    expect(fake.requests).toEqual([[TIMELINE_METHOD, { sessionId: 's1', detail: 'full' }]])
    expect(fake.opened).toHaveLength(1)
    const spec = fake.opened[0]!
    expect(spec.title).toBe('Timeline')
    expect(spec.tabs.map(tab => [tab.id, tab.label])).toEqual([['tasks', 'Tasks'], ['reports', 'Reports']])
    const tasks = spec.tabs[0]!.render(80)
    expect(cardText(tasks)).toContain('Root group')
    expect(spec.tabs[1]!.render(80).map(line => plain(line.spans)).join('\n')).toContain('Did the work')
    expect(typeof spec.reload).toBe('function')
    const reloaded = await spec.reload!()
    expect(reloaded).toBeDefined()
    expect(fake.requests).toHaveLength(2)
    expect(fake.requests[1]).toEqual([TIMELINE_METHOD, { sessionId: 's1', detail: 'full' }])
    expect(cardText(reloaded!.tabs[0]!.render(80))).toContain('Reloaded tree')
    expect(cardText(reloaded!.tabs[1]!.render(80))).toContain('No timed reports')
    // A reload after a session switch returns undefined (does not paint the old session).
    fake.setState(commandState({ sessionId: 's2' }))
    expect(await spec.reload!()).toBeUndefined()
    expect(fake.requests).toHaveLength(2)
    expect(timelineOverlaySpec).toBeTypeOf('function')
    expect(timelineOverlayTabs(normalizeTimelineSnapshot(rawFull())!).map(tab => tab.label)).toEqual(['Tasks', 'Reports'])
  })

  it('discards a late snapshot after a session switch and falls back to an info card', async () => {
    let resolveRequest: ((value: unknown) => void) | undefined
    const fake = fakeCommandController({
      request: () => new Promise(resolve => { resolveRequest = resolve }),
    })
    const pending = dstProfile.handleCommand?.('/timeline', '/timeline', '', fake.controller)
    await Promise.resolve()
    fake.setState(commandState({ sessionId: 's2' }))
    resolveRequest?.(rawFull({ seq: 9 }))
    expect(await pending).toBe(true)
    expect(fake.opened).toEqual([])
    expect(fake.notices).toEqual([])

    const noOverlay = fakeCommandController({ noOpenOverlay: true })
    expect(await dstProfile.handleCommand?.('/timeline', '/timeline', '', noOverlay.controller)).toBe(true)
    expect(noOverlay.opened).toEqual([])
    expect(noOverlay.info.length).toBeGreaterThan(2)
    const infoText = noOverlay.info.map(spans => plain(spans)).join('\n')
    expect(infoText).toContain('Timeline · Tasks')
    expect(infoText).toContain('Auth')
    expect(infoText).toContain('Timeline · Reports')
  })

  it('reports RPC failures and unavailable snapshots with calm notices instead of opening an overlay', async () => {
    const failed = fakeCommandController({
      request: async () => { throw new Error('\u001b[31mboom\u001b[0m') },
    })
    expect(await dstProfile.handleCommand?.('/timeline', '/timeline', '', failed.controller)).toBe(true)
    expect(failed.opened).toEqual([])
    expect(failed.notices).toEqual([{ text: 'timeline failed: boom', style: 'err' }])

    const unavailable = fakeCommandController({
      request: async () => ({
        available: false, seq: 2, activeTreeId: null, trees: [], reportCounts: [],
        annotationCount: 0, reports: [], error: 'Timeline projection is not registered',
      }),
    })
    expect(await dstProfile.handleCommand?.('/timeline', '/timeline', '', unavailable.controller)).toBe(true)
    expect(unavailable.opened).toEqual([])
    expect(unavailable.notices[0]?.style).toBe('warn')
    expect(unavailable.notices[0]?.text).toContain('Timeline projection is not registered')
  })
})
