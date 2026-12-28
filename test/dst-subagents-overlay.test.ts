import { describe, expect, it, vi } from 'vitest'
import { BRIDGE_METHODS } from '../src/core/bridge-contract.js'
import { dstProfile } from '../src/profiles/dst/index.js'
import {
  normalizeDstSubagentTranscript, openDstSubagentsOverlay, transcriptCardLines,
  type DstTranscriptSnapshot,
} from '../src/profiles/dst/subagents-view.js'
import { showDstSubagents } from '../src/profiles/dst/ecosystem.js'
import type { ProfileController, ProfileNotificationHost, ProfileOverlayKey, ProfileOverlaySpec } from '../src/profiles/types.js'
import { cellWidth, plain, type Span } from '../src/ui/text.js'
import { normalizeProfileOverlayKey } from '../src/ui/profile-overlay.js'
import { orderDstSubagents, type DstSubagentRow } from '../src/profiles/dst/state.js'
import { dstState } from '../src/profiles/dst/state.js'
import { makeSessionState } from './support/fixtures.js'

function stateWithSubagents(bridgeMethods = [
  BRIDGE_METHODS.dstSubagents,
  BRIDGE_METHODS.dstSubagentTranscript,
  BRIDGE_METHODS.dstSubagentCancel,
]): ReturnType<typeof makeSessionState> {
  return makeSessionState({
    sessionId: 'sess-1',
    profile: 'dst',
    dshProfile: 'dst',
    profileExtension: dstProfile,
    bridgeMethods,
    profileState: { planActive: false, todos: [], subagents: {} },
  })
}

function rawChild(id: string, path: string, overrides: Record<string, unknown> = {}): Record<string, any> {
  return {
    kind: 'child',
    id,
    parentId: 'sess-1',
    depth: 1,
    path,
    name: path,
    label: `${path} task`,
    mode: 'continuable',
    provider: 'spawn',
    status: 'running',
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
      { kind: 'user', turn: 1, step: 1, time: 100, text: 'parent prompt', inherited: true },
      { kind: 'assistant', turn: 1, step: 1, time: 200, text: 'parent answer', inherited: true },
      { kind: 'user', turn: 2, step: 1, time: 300, text: 'child prompt' },
      { kind: 'tool-call', turn: 2, step: 1, time: 400, tool: 'read', callId: 'c1', argsSummary: 'src/live.ts' },
      { kind: 'tool-result', turn: 2, step: 1, time: 500, tool: 'read', callId: 'c1', ok: true, text: 'file body' },
      { kind: 'error', turn: 2, step: 2, time: 600, text: 'boom' },
    ],
    ...overrides,
  }
}

interface FakeOverlayController {
  controller: ProfileController
  overlays: ProfileOverlaySpec[]
  info: Span[][][]
  notices: Array<{ text: string; style?: string }>
  requests: Array<[string, unknown]>
  setSnapshot: (patch: Partial<ReturnType<typeof makeSessionState>>) => void
}

function fakeOverlayController(
  initial: ReturnType<typeof makeSessionState>,
  request: (method: string, params?: unknown) => Promise<unknown>,
  options: { openOverlay?: boolean } = {},
): FakeOverlayController {
  let current = initial
  const overlays: ProfileOverlaySpec[] = []
  const info: Span[][][] = []
  const notices: Array<{ text: string; style?: string }> = []
  const requests: Array<[string, unknown]> = []
  const host: ProfileNotificationHost = {
    get state() { return current },
    set(patch) { current = { ...current, ...patch } },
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
    getSnapshot: () => current,
    answerApproval: () => {},
    addInfo: lines => { info.push(lines as Span[][]) },
    flash: () => {},
    ...(options.openOverlay === false
      ? {}
      : { openOverlay: (spec: ProfileOverlaySpec) => { overlays.push(spec) } }),
  }
  return {
    controller, overlays, info, notices, requests,
    setSnapshot: patch => { current = { ...current, ...patch } },
  }
}

const flush = async (): Promise<void> => {
  for (let index = 0; index < 8; index += 1) await Promise.resolve()
}

function key(chunk: string, overrides: Partial<ProfileOverlayKey> = {}): ProfileOverlayKey {
  return normalizeProfileOverlayKey(chunk, {
    ...(overrides.up ? { upArrow: true } : {}),
    ...(overrides.down ? { downArrow: true } : {}),
    ...(overrides.left ? { leftArrow: true } : {}),
    ...(overrides.right ? { rightArrow: true } : {}),
    ...(overrides.pageUp ? { pageUp: true } : {}),
    ...(overrides.pageDown ? { pageDown: true } : {}),
    ...(overrides.home ? { home: true } : {}),
    ...(overrides.end ? { end: true } : {}),
    ...(overrides.tab ? { tab: true } : {}),
    ...(overrides.shift ? { shift: true } : {}),
    ...(overrides.enter ? { return: true } : {}),
    ...(overrides.escape ? { escape: true } : {}),
    ...(overrides.backspace ? { backspace: true } : {}),
    ...(overrides.delete ? { delete: true } : {}),
    ...(overrides.ctrl ? { ctrl: true } : {}),
    ...(overrides.meta ? { meta: true } : {}),
  })
}

function linesText(lines: Array<{ spans: Span[] }>): string {
  return lines.map(line => plain(line.spans)).join('\n')
}

function overlayLines(spec: ProfileOverlaySpec, tabIndex: number, width = 100): ReturnType<ProfileOverlaySpec['tabs'][number]['render']> {
  return spec.tabs[tabIndex]!.render(width)
}

function selectedLineIndex(lines: Array<{ spans: Span[] }>): number {
  return lines.findIndex(line => plain(line.spans).includes('▸'))
}

async function openList(
  snapshot: Record<string, any>,
  transcript: (childSessionId: string) => Promise<unknown> | unknown = id => transcriptReply(id),
): Promise<{ fake: FakeOverlayController; spec: ProfileOverlaySpec; snapshotCalls: () => number; transcriptCalls: () => string[] }> {
  let snapshotCalls = 0
  const transcriptCalls: string[] = []
  const fake = fakeOverlayController(stateWithSubagents(), async (method, params: any) => {
    if (method === BRIDGE_METHODS.dstSubagents) {
      snapshotCalls += 1
      return typeof snapshot === 'function' ? (snapshot as any)(snapshotCalls) : snapshot
    }
    if (method === BRIDGE_METHODS.dstSubagentTranscript) {
      transcriptCalls.push(params.childSessionId)
      return await transcript(params.childSessionId)
    }
    if (method === BRIDGE_METHODS.dstSubagentCancel) return { cancelled: true }
    throw new Error(`unexpected ${method}`)
  })
  await showDstSubagents(fake.controller, '')
  const spec = fake.overlays.at(-1)!
  return { fake, spec, snapshotCalls: () => snapshotCalls, transcriptCalls }
}

describe('DST interactive /subagents overlay (subagents-view.ts)', () => {
  it('opens on the Subagents tab with counts, capacity, selected row, nested indent and running auto-refresh', async () => {
    const snapshot = snapshotReply([
      rawChild('aaaaaaaa-1111', 'alpha', { timing: { settledMs: 1000, elapsedMs: 3000, lastTurnCompleted: false } }),
      rawChild('bbbbbbbb-2222', 'alpha/beta', {
        parentId: 'aaaaaaaa-1111', depth: 2,
        timing: { settledMs: 500, elapsedMs: 1500, lastTurnCompleted: false },
        activity: 'running',
      }),
      rawChild('cccccccc-3333', 'writer', { status: 'inactive', timing: { settledMs: 500, elapsedMs: 500, lastTurnCompleted: true } }),
    ])
    const { fake, spec } = await openList(snapshot)
    expect(spec.title).toBe('Subagents')
    expect(spec.tabs.map(tab => [tab.id, tab.label])).toEqual([['subagents', 'Subagents'], ['transcript', 'Transcript']])
    expect(spec.autoRefreshMs).toBe(1000)
    expect(spec.footerHints).toEqual(expect.arrayContaining(['j/k select', 'Enter transcript', 'c cancel']))
    expect(spec.initialTabIndex).toBe(0)
    const text = linesText(overlayLines(spec, 0))
    expect(text).toContain('Subagents (2 running · 1 recent)')
    expect(text).toContain('capacity 2/8')
    expect(text).toContain('▸ #1')
    expect(text).toContain('aaaaaaaa')
    expect(text).toContain('alpha')
    expect(text).toContain('3.0s')
    expect(text).toContain('30 tok')
    expect(text).toContain('#2')
    expect(text).toContain('alpha/beta')
    expect(text).toContain('#3')
    expect(text).toContain('writer')
    expect(fake.requests).toEqual([[BRIDGE_METHODS.dstSubagents, { sessionId: 'sess-1' }]])
    // Every line obeys the overlay single-line/width invariant.
    for (const width of [60, 100, 140]) {
      for (const line of overlayLines(spec, 0, width)) {
        expect(plain(line.spans)).not.toMatch(/[\r\n]/)
        expect(cellWidth(plain(line.spans))).toBeLessThanOrEqual(width)
      }
    }
  })

  it('moves selection with j/k and arrows, keeps the selected row visible and preserves selection across refresh', async () => {
    const rows = Array.from({ length: 24 }, (_, index) => rawChild(
      `id-${String(index).padStart(2, '0')}-xxxx`,
      `agent-${String(index).padStart(2, '0')}`,
      {
        parentId: 'sess-1',
        timing: { settledMs: 1000, elapsedMs: 3000 + index * 100, lastTurnCompleted: false },
      },
    ))
    let currentRows = rows
    let snapshotCalls = 0
    const fake = fakeOverlayController(stateWithSubagents(), async (method) => {
      if (method === BRIDGE_METHODS.dstSubagents) {
        snapshotCalls += 1
        return snapshotReply(currentRows)
      }
      if (method === BRIDGE_METHODS.dstSubagentTranscript) return transcriptReply('id-02-xxxx')
      return { cancelled: true }
    })
    await showDstSubagents(fake.controller, '')
    let spec = fake.overlays.at(-1)!
    const viewportRows = 8
    // Down arrow moves selection one row.
    let result = await spec.onKey?.(key('', { down: true }), { tabIndex: 0, scroll: 0, viewportRows })
    expect(result).toMatchObject({ handled: true, tabIndex: 0 })
    spec = (result as any).spec
    expect(linesText(overlayLines(spec, 0))).toContain('▸ #2')
    // j moves down, k moves back up.
    result = await spec.onKey?.(key('j'), { tabIndex: 0, scroll: 0, viewportRows })
    spec = (result as any).spec
    expect(linesText(overlayLines(spec, 0))).toContain('▸ #3')
    result = await spec.onKey?.(key('k'), { tabIndex: 0, scroll: 0, viewportRows })
    spec = (result as any).spec
    expect(linesText(overlayLines(spec, 0))).toContain('▸ #2')
    // End jumps to the last row and computes a scroll offset that keeps it visible.
    result = await spec.onKey?.(key('', { end: true }), { tabIndex: 0, scroll: 0, viewportRows })
    expect(result).toMatchObject({ handled: true, tabIndex: 0 })
    const endResult = result as any
    expect(endResult.scroll).toBeGreaterThan(0)
    spec = endResult.spec
    const endLines = overlayLines(spec, 0)
    const selectedAtEnd = selectedLineIndex(endLines)
    expect(selectedAtEnd).toBeGreaterThanOrEqual(endResult.scroll)
    expect(selectedAtEnd).toBeLessThan(endResult.scroll + viewportRows)
    expect(linesText(endLines)).toContain('▸ #24')
    // Refresh with a reordered snapshot keeps the selected child id (id-23) selected.
    currentRows = [
      rawChild('new-0000', 'new-first', { timing: { settledMs: 1000, elapsedMs: 100, lastTurnCompleted: false } }),
      ...rows,
    ]
    const reloaded = await spec.reload?.()
    expect(reloaded).toBeDefined()
    spec = reloaded!
    const reloadedText = linesText(overlayLines(spec, 0))
    const selectedLine = overlayLines(spec, 0).find(line => plain(line.spans).includes('▸'))!
    expect(plain(selectedLine.spans)).toContain('▸ #24')
    expect(plain(selectedLine.spans)).toContain('id-23-x')
    expect(reloadedText).toContain('new-first')
    expect(snapshotCalls).toBeGreaterThanOrEqual(2)
    // Home jumps back to the first row.
    result = await spec.onKey?.(key('', { home: true }), { tabIndex: 0, scroll: endResult.scroll, viewportRows })
    expect(result).toMatchObject({ handled: true, tabIndex: 0, scroll: 0 })
  })

  it('loads the selected transcript on Enter, shows loading then rows, and b/Backspace returns to the list', async () => {
    let resolveTranscript: ((value: unknown) => void) | undefined
    const snapshot = snapshotReply([
      rawChild('aaaaaaaa-1111', 'alpha'),
      rawChild('bbbbbbbb-2222', 'beta', { status: 'done', timing: { settledMs: 1000, elapsedMs: 2000, lastTurnCompleted: true } }),
    ])
    const { fake, spec, transcriptCalls } = await openList(snapshot, childId => new Promise(resolve => {
      resolveTranscript = () => resolve(transcriptReply(childId))
    }))
    const before = fake.overlays.length
    const enter = await spec.onKey?.(key('', { enter: true }), { tabIndex: 0, scroll: 0, viewportRows: 10 }) as any
    expect(enter).toMatchObject({ handled: true, tabIndex: 1, scroll: 0 })
    const loadingSpec = enter.spec as ProfileOverlaySpec
    expect(fake.overlays.length).toBe(before)
    const loadingText = linesText(overlayLines(loadingSpec, 1))
    expect(loadingText).toContain('Loading transcript…')
    expect(loadingText).toContain('alpha')
    expect(loadingText).toContain('id aaaaaaaa')
    expect(transcriptCalls).toEqual(['aaaaaaaa-1111'])
    resolveTranscript?.(undefined)
    await flush()
    expect(fake.overlays.length).toBe(before + 1)
    const loadedSpec = fake.overlays.at(-1)!
    expect(loadedSpec.initialTabIndex).toBe(1)
    const loadedText = linesText(overlayLines(loadedSpec, 1))
    expect(loadedText).toContain('parent prompt')
    expect(loadedText).toContain('parent answer')
    expect(loadedText).toContain('child prompt')
    expect(loadedText).toContain('inherited from fork parent')
    expect(loadedText).toContain('child transcript')
    expect(loadedText).toContain('[inherited]')
    expect(loadedText).toContain('read')
    expect(loadedText).toContain('src/live.ts')
    expect(loadedText).toContain('file body')
    expect(loadedText).toContain('boom')
    expect(loadedText).toContain('events 3')
    expect(loadedText).toContain('inherited 1')
    // The selected transcript's status is running, so auto-refresh stays enabled on Tab 1.
    expect(loadedSpec.autoRefreshMs).toBe(1000)
    expect(loadedSpec.footerHints).toEqual(expect.arrayContaining(['b back', 'c cancel']))
    // b and Backspace return to the list, keeping selection.
    const back = await loadedSpec.onKey?.(key('b'), { tabIndex: 1, scroll: 4, viewportRows: 10 }) as any
    expect(back).toMatchObject({ handled: true, tabIndex: 0 })
    const listText = linesText(overlayLines(back.spec, 0))
    expect(listText).toContain('▸ #1')
    const backAgain = await loadedSpec.onKey?.(key('', { backspace: true }), { tabIndex: 1, scroll: 0, viewportRows: 10 }) as any
    expect(backAgain).toMatchObject({ handled: true, tabIndex: 0 })
    expect(ac_ok(backAgain.spec)).toBe(true)
  })

  it('switches tabs with Tab/Shift+Tab and l, and supports transcript scroll keys through generic fallback', async () => {
    const snapshot = snapshotReply([rawChild('aaaaaaaa-1111', 'alpha')])
    const { spec, transcriptCalls } = await openList(snapshot, async () => transcriptReply('aaaaaaaa-1111'))
    const tab = await spec.onKey?.(key('', { tab: true }), { tabIndex: 0, scroll: 0, viewportRows: 10 }) as any
    expect(tab).toMatchObject({ handled: true, tabIndex: 1, scroll: 0 })
    expect(linesText(overlayLines(tab.spec, 1))).toContain('Loading transcript…')
    await flush()
    const loaded = tab.spec as ProfileOverlaySpec
    // On Transcript, scroll keys fall through to the core.
    for (const keyObj of [
      key('j'), key('k'), key('', { up: true }), key('', { down: true }),
      key('', { pageUp: true }), key('', { pageDown: true }), key('', { home: true }), key('', { end: true }),
      key('r'), key('', { escape: true }),
    ]) {
      expect(await loaded.onKey?.(keyObj, { tabIndex: 1, scroll: 0, viewportRows: 10 })).toEqual({ handled: false })
    }
    const backTab = await loaded.onKey?.(key('', { tab: true }), { tabIndex: 1, scroll: 5, viewportRows: 10 }) as any
    expect(backTab).toMatchObject({ handled: true, tabIndex: 0 })
    // l on the list opens the transcript.
    const byL = await spec.onKey?.(key('l'), { tabIndex: 0, scroll: 0, viewportRows: 10 }) as any
    expect(byL).toMatchObject({ handled: true, tabIndex: 1 })
    expect(transcriptCalls.length).toBeGreaterThanOrEqual(2)
    // Shift+Tab cycles to the other tab too.
    const shiftTab = await spec.onKey?.(key('', { tab: true, shift: true }), { tabIndex: 0, scroll: 0, viewportRows: 10 }) as any
    expect(shiftTab).toMatchObject({ handled: true, tabIndex: 1 })
  })

  it('cancels the selected running child with a flash notice and refreshes rows; polite otherwise', async () => {
    let running = true
    let snapshotCalls = 0
    const fake = fakeOverlayController(stateWithSubagents(), async (method, params: any) => {
      if (method === BRIDGE_METHODS.dstSubagents) {
        snapshotCalls += 1
        return snapshotReply([rawChild('aaaaaaaa-1111', 'alpha', { status: running ? 'running' : 'idle' })])
      }
      if (method === BRIDGE_METHODS.dstSubagentCancel) {
        running = false
        return { cancelled: true }
      }
      if (method === BRIDGE_METHODS.dstSubagentTranscript) return transcriptReply('aaaaaaaa-1111')
      throw new Error(`unexpected ${method}`)
    })
    await showDstSubagents(fake.controller, '')
    const spec = fake.overlays.at(-1)!
    const beforeSnapshots = snapshotCalls
    const pending = spec.onKey?.(key('c'), { tabIndex: 0, scroll: 0, viewportRows: 10 })
    expect(pending).toBeInstanceOf(Promise)
    const result = await pending as any
    expect(result.handled).toBe(true)
    expect(fake.requests).toEqual([
      [BRIDGE_METHODS.dstSubagents, { sessionId: 'sess-1' }],
      [BRIDGE_METHODS.dstSubagentCancel, { sessionId: 'sess-1', targetSessionId: 'aaaaaaaa-1111' }],
      [BRIDGE_METHODS.dstSubagents, { sessionId: 'sess-1' }],
    ])
    expect(snapshotCalls).toBe(beforeSnapshots + 1)
    const text = linesText(overlayLines(result.spec, 0))
    expect(text).toContain('Cancellation requested for subagent #1 (aaaaaaaa)')
    // Now the child is idle, cancel is polite and sends no request.
    const again = await result.spec.onKey?.(key('c'), { tabIndex: 0, scroll: 0, viewportRows: 10 }) as any
    expect(again.handled).toBe(true)
    expect(linesText(overlayLines(again.spec, 0))).toContain('is not running')
    expect(fake.requests).toHaveLength(3)

    // Missing cancel capability is reported without a request.
    const noCancel = fakeOverlayController(stateWithSubagents([
      BRIDGE_METHODS.dstSubagents, BRIDGE_METHODS.dstSubagentTranscript,
    ]), async (method) => method === BRIDGE_METHODS.dstSubagents
      ? snapshotReply([rawChild('aaaaaaaa-1111', 'alpha')])
      : transcriptReply('aaaaaaaa-1111'))
    await showDstSubagents(noCancel.controller, '')
    const noCancelSpec = noCancel.overlays.at(-1)!
    const noCancelResult = await noCancelSpec.onKey?.(key('c'), {
      tabIndex: 0, scroll: 0, viewportRows: 10,
    }) as any
    expect(linesText(overlayLines(noCancelResult.spec, 0))).toContain('cancel is unavailable')
    expect(noCancel.requests.map(([method]) => method)).toEqual([BRIDGE_METHODS.dstSubagents])
  })

  it('shows transcript error, empty, external and loading states cleanly', async () => {
    const snapshot = snapshotReply([
      rawChild('aaaaaaaa-1111', 'alpha'),
      rawChild('bbbbbbbb-2222', 'external-bot', { mode: 'external', status: 'external', provider: undefined }),
      rawChild('cccccccc-3333', 'empty'),
    ])
    const fake = fakeOverlayController(stateWithSubagents(), async (method, params: any) => {
      if (method === BRIDGE_METHODS.dstSubagents) return snapshot
      if (method === BRIDGE_METHODS.dstSubagentTranscript) {
        if (params.childSessionId === 'aaaaaaaa-1111') throw new Error('transcript boom')
        if (params.childSessionId === 'cccccccc-3333') return transcriptReply('cccccccc-3333', { rows: [] })
        throw new Error('external should not be fetched')
      }
      return { cancelled: true }
    })
    await showDstSubagents(fake.controller, '')
    let spec = fake.overlays.at(-1)!
    // Select alpha (#1), Enter -> error state after deferred failure.
    const enter = await spec.onKey?.(key('', { enter: true }), { tabIndex: 0, scroll: 0, viewportRows: 10 }) as any
    await flush()
    spec = fake.overlays.at(-1)!
    expect(enter.handled).toBe(true)
    const errorText = linesText(overlayLines(spec, 1))
    expect(errorText).toContain('Transcript failed: transcript boom')
    // Back, select #3 (empty) and load it.
    await spec.onKey?.(key('b'), { tabIndex: 1, scroll: 0, viewportRows: 10 })
    const selectSecond = await spec.onKey?.(key('j'), { tabIndex: 0, scroll: 0, viewportRows: 10 }) as any
    // selectSecond has selected #2 (cccccccc, the empty child)
    const enterEmpty = await selectSecond.spec.onKey?.(key('l'), { tabIndex: 0, scroll: 0, viewportRows: 10 }) as any
    expect(enterEmpty.handled).toBe(true)
    await flush()
    spec = fake.overlays.at(-1)!
    expect(linesText(overlayLines(spec, 1))).toContain('(no transcript rows)')
    // Back and move up to external row (#2); Enter shows the external state and skips RPC.
    // Rows are #1 alpha (running), #2 empty (running), #3 external-bot (external).
    await spec.onKey?.(key('b'), { tabIndex: 1, scroll: 0, viewportRows: 10 })
    const down = await spec.onKey?.(key('j'), { tabIndex: 0, scroll: 0, viewportRows: 10 }) as any
    const enterExternal = await down.spec.onKey?.(key('', { enter: true }), { tabIndex: 0, scroll: 0, viewportRows: 10 }) as any
    expect(enterExternal.handled).toBe(true)
    const externalText = linesText(overlayLines(enterExternal.spec, 1))
    expect(externalText).toContain('External subagent · no local transcript')
    const transcriptRequests = fake.requests.filter(([method]) => method === BRIDGE_METHODS.dstSubagentTranscript)
    expect(transcriptRequests.map(([, params]) => (params as any).childSessionId)).toEqual([
      'aaaaaaaa-1111', 'cccccccc-3333',
    ])
    // Empty list state.
    const emptyRows = orderDstSubagents({})
    const emptyFake = fakeOverlayController(stateWithSubagents(), async () => snapshotReply([]))
    await showDstSubagents(emptyFake.controller, '')
    expect(linesText(overlayLines(emptyFake.overlays.at(-1)!, 0))).toContain('No subagents in this session.')
    expect(emptyRows).toEqual([])
  })

  it('omits autoRefreshMs when nothing is running on either tab', async () => {
    const snapshot = snapshotReply([
      rawChild('aaaaaaaa-1111', 'alpha', {
        status: 'inactive', timing: { settledMs: 500, elapsedMs: 500, lastTurnCompleted: true },
      }),
    ])
    const { spec } = await openList(snapshot, id => transcriptReply(id, {
      status: 'inactive', rows: [{ kind: 'user', text: 'done' }],
    }))
    expect(spec.autoRefreshMs).toBeUndefined()
    const enter = await spec.onKey?.(key('', { enter: true }), { tabIndex: 0, scroll: 0, viewportRows: 10 }) as any
    await flush()
    const loaded = spec.tabs[1] && enter.spec
    expect(loaded.autoRefreshMs).toBeUndefined()
  })

  it('keeps direct transcript open loading, reopens on completion, and fences onClose/session switch', async () => {
    let resolveTranscript: ((value: unknown) => void) | undefined
    let resolveSnapshot: ((value: unknown) => void) | undefined
    const fake = fakeOverlayController(stateWithSubagents(), async (method, params: any) => {
      if (method === BRIDGE_METHODS.dstSubagents) return snapshotReply([rawChild('aaaaaaaa-1111', 'alpha')])
      if (method === BRIDGE_METHODS.dstSubagentTranscript) {
        return await new Promise(resolve => { resolveTranscript = resolve })
      }
      return { cancelled: true }
    })
    await showDstSubagents(fake.controller, '#1')
    expect(fake.overlays).toHaveLength(1)
    expect(fake.overlays[0]!.initialTabIndex).toBe(1)
    expect(linesText(overlayLines(fake.overlays[0]!, 1))).toContain('Loading transcript…')
    expect(fake.requests).toEqual([
      [BRIDGE_METHODS.dstSubagents, { sessionId: 'sess-1' }],
      [BRIDGE_METHODS.dstSubagentTranscript, { sessionId: 'sess-1', childSessionId: 'aaaaaaaa-1111' }],
    ])
    resolveTranscript?.(transcriptReply('aaaaaaaa-1111'))
    await flush()
    expect(fake.overlays).toHaveLength(2)
    expect(fake.overlays[1]!.initialTabIndex).toBe(1)
    expect(linesText(overlayLines(fake.overlays[1]!, 1))).toContain('child prompt')

    // Closing while a direct transcript is loading discards the late completion.
    const closed = fakeOverlayController(stateWithSubagents(), async (method) => {
      if (method === BRIDGE_METHODS.dstSubagents) return snapshotReply([rawChild('aaaaaaaa-1111', 'alpha')])
      if (method === BRIDGE_METHODS.dstSubagentTranscript) {
        return await new Promise(resolve => { resolveTranscript = resolve })
      }
      return { cancelled: true }
    })
    await showDstSubagents(closed.controller, '#1')
    const before = closed.overlays.length
    closed.overlays[0]!.onClose?.()
    resolveTranscript?.(transcriptReply('aaaaaaaa-1111'))
    await flush()
    expect(closed.overlays).toHaveLength(before)

    // Stale snapshot after a session switch never opens or notices.
    const staleFake = fakeOverlayController(stateWithSubagents(), async (method) => {
      if (method === BRIDGE_METHODS.dstSubagents) {
        return await new Promise(resolve => { resolveSnapshot = resolve })
      }
      return transcriptReply('aaaaaaaa-1111')
    })
    const staleCommand = showDstSubagents(staleFake.controller, '')
    staleFake.setSnapshot({ sessionId: 'sess-2' })
    resolveSnapshot?.(snapshotReply([rawChild('aaaaaaaa-1111', 'alpha')]))
    await staleCommand
    expect(staleFake.overlays).toEqual([])
    expect(staleFake.info).toEqual([])
    expect(staleFake.notices).toEqual([])
  })

  it('normalizes untrusted transcript snapshots and renders bounded fallback cards', () => {
    const normalized = normalizeDstSubagentTranscript({
      sessionId: '\u001b[31msess-1\u001b[0m',
      childSessionId: 'kid',
      name: '\u001b[31mexplorer\u202e',
      status: 'running',
      eventCount: 4,
      inheritedEventCount: 1,
      rows: [
        { kind: 'user', text: '\u001b[31mhi\u001b[0m\u202e\nnext', inherited: true },
        { kind: 'tool-result', tool: 'read', callId: 'c1', ok: false, text: 'bad' },
        { kind: 'unknown', text: 'skip me' },
        'not-an-object',
      ],
    })
    expect(normalized.name).toBe('explorer')
    expect(normalized.rows).toHaveLength(2)
    expect(normalized.rows[0]?.text).toBe('hi\nnext')
    expect(normalized.rows[0]?.inherited).toBe(true)
    expect(normalized.rows[1]).toMatchObject({ kind: 'tool-result', tool: 'read', callId: 'c1', ok: false })
    const transcript: DstTranscriptSnapshot = {
      sessionId: 'sess-1', childSessionId: 'kid', name: 'alpha', path: 'alpha', label: 'Task',
      mode: 'continuable', provider: 'spawn', status: 'running', continuable: true, canSteer: true,
      lastTurnCompleted: false, inheritedEventCount: 1, eventCount: 2, truncated: false,
      tokens: { uncachedInputTokens: 1, outputTokens: 2, cacheReadTokens: 0, cacheWriteTokens: 0, total: 3 },
      rows: [
        { kind: 'user', text: 'parent row', inherited: true },
        { kind: 'assistant', text: 'child row\nwith wrap' },
        ...Array.from({ length: 200 }, (_, index) => ({ kind: 'notice' as const, text: `notice ${index}` })),
      ],
    }
    const row: DstSubagentRow = {
      index: 1,
      childId: 'kid',
      entry: {
        childId: 'kid', targetSessionId: 'kid', runId: 'r1', provider: 'spawn', name: 'alpha', path: 'alpha',
        label: 'Task', status: 'running', round: 1, startedAt: 1, steps: [],
      },
    }
    const card = transcriptCardLines(transcript, 80, row)
    const cardText = card.map(line => plain(line as Span[])).join('\n')
    expect(cardText).toContain('Subagent') // title is supplied by the overlay chrome; card has id/name
    expect(cardText).toContain('alpha')
    expect(cardText).toContain('inherited from fork parent')
    expect(cardText).toContain('child transcript')
    expect(cardText).toContain('parent row')
    expect(cardText).toContain('child row')
    expect(cardText).toContain('… +')
    for (const line of card) {
      expect(plain(line as Span[])).not.toMatch(/[\r\n]/)
      expect(cellWidth(plain(line as Span[]))).toBeLessThanOrEqual(80)
    }
    // Normalized transcript caps rows/text defensively.
    const huge = normalizeDstSubagentTranscript({
      sessionId: 's', childSessionId: 'c', status: 'running',
      rows: Array.from({ length: 600 }, (_, index) => ({ kind: 'user', text: `row-${index}` })),
    })
    expect(huge.rows.length).toBeLessThanOrEqual(250)
    expect(huge.truncated).toBe(true)
    const longRow = normalizeDstSubagentTranscript({
      sessionId: 's', childSessionId: 'c', status: 'running',
      rows: [{ kind: 'user', text: 'x'.repeat(5000) }],
    })
    expect(Buffer.byteLength(longRow.rows[0]?.text ?? '', 'utf8')).toBeLessThanOrEqual(2048)
  })
})

function ac_ok(spec: ProfileOverlaySpec): boolean {
  return spec.initialTabIndex === 0 && spec.tabs.length === 2
}

describe('DST /subagents command fallbacks and direct transcript cards', () => {
  it('keeps the snapshot-backed card fallback when openOverlay is unavailable', async () => {
    const fake = fakeOverlayController(stateWithSubagents(), async (method) => {
      if (method === BRIDGE_METHODS.dstSubagents) return snapshotReply([rawChild('aaaaaaaa-1111', 'alpha')])
      if (method === BRIDGE_METHODS.dstSubagentTranscript) return transcriptReply('aaaaaaaa-1111')
      return { cancelled: true }
    }, { openOverlay: false })
    await showDstSubagents(fake.controller, '')
    expect(fake.overlays).toEqual([])
    expect(fake.info).toHaveLength(1)
    expect(fake.info[0]!.map(line => plain(line as Span[])).join('\n')).toContain('Subagents (1 running)')
    await showDstSubagents(fake.controller, '#1')
    expect(fake.info).toHaveLength(2)
    const card = fake.info[1]!.map(line => plain(line as Span[])).join('\n')
    expect(card).toContain('alpha')
    expect(card).toContain('parent prompt')
    expect(card).toContain('child transcript')
    expect(fake.requests.map(([method]) => method)).toEqual([
      BRIDGE_METHODS.dstSubagents,
      BRIDGE_METHODS.dstSubagents,
      BRIDGE_METHODS.dstSubagentTranscript,
    ])
  })

  it('falls back to live rows on an older cancel-only bridge and reports unsupported transcript targets', async () => {
    const live = makeSessionState({
      sessionId: 'sess-1',
      profile: 'dst',
      dshProfile: 'dst',
      profileExtension: dstProfile,
      bridgeMethods: [BRIDGE_METHODS.dstSubagentCancel],
      profileState: {
        planActive: false,
        todos: [],
        subagents: {
          kid: {
            childId: 'kid', targetSessionId: 'kid', runId: 'r1', provider: 'explorer', status: 'running',
            steps: [], round: 0, startedAt: 1,
          },
        },
      },
    })
    const fake = fakeOverlayController(live, async () => { throw new Error('no requests expected') })
    await showDstSubagents(fake.controller, '')
    expect(fake.overlays).toEqual([])
    expect(fake.info).toHaveLength(1)
    expect(fake.info[0]!.map(line => plain(line as Span[])).join('\n')).toContain('Subagents (1 running)')
    await showDstSubagents(fake.controller, '#1')
    expect(fake.notices.at(-1)).toEqual({
      text: 'subagent transcript needs the dsh-tui bridge with the subagent transcript capability in this profile',
      style: 'warn',
    })
    // External target with the transcript verb but no overlay seam: clear message.
    const external = rawChild('ext-1', 'external-bot', { mode: 'external', status: 'external' })
    const externalFake = fakeOverlayController(stateWithSubagents(), async () => snapshotReply([external]), {
      openOverlay: false,
    })
    await showDstSubagents(externalFake.controller, 'external-bot')
    expect(externalFake.notices.at(-1)).toMatchObject({ style: 'warn' })
    expect(externalFake.notices.at(-1)?.text).toContain('is external and has no local transcript')
    expect(externalFake.requests.filter(([method]) => method === BRIDGE_METHODS.dstSubagentTranscript)).toEqual([])
  })

  it('opens directly on Transcript for <#|id|path>, resolves prefix/name/path and handles unknown/ambiguous', async () => {
    const alpha = rawChild('aaaaaaaa-1111', 'alpha')
    const nested = rawChild('bbbbbbbb-2222', 'alpha/beta', {
      parentId: 'aaaaaaaa-1111', depth: 2,
      timing: { settledMs: 500, elapsedMs: 1500, lastTurnCompleted: false },
    })
    const snapshot = snapshotReply([alpha, nested])
    const fake = fakeOverlayController(stateWithSubagents(), async (method, params: any) => {
      if (method === BRIDGE_METHODS.dstSubagents) return snapshot
      if (method === BRIDGE_METHODS.dstSubagentTranscript) return transcriptReply(params.childSessionId, {
        name: params.childSessionId === 'bbbbbbbb-2222' ? 'alpha/beta' : 'alpha',
      })
      return { cancelled: true }
    })
    await showDstSubagents(fake.controller, '#2')
    expect(fake.overlays.at(-1)?.initialTabIndex).toBe(1)
    expect(fake.requests.at(-1)).toEqual([
      BRIDGE_METHODS.dstSubagentTranscript, { sessionId: 'sess-1', childSessionId: 'bbbbbbbb-2222' },
    ])
    await flush()
    expect(linesText(overlayLines(fake.overlays.at(-1)!, 1))).toContain('alpha/beta')
    await showDstSubagents(fake.controller, 'alpha/beta')
    await flush()
    expect(fake.requests.at(-1)).toEqual([
      BRIDGE_METHODS.dstSubagentTranscript, { sessionId: 'sess-1', childSessionId: 'bbbbbbbb-2222' },
    ])
    await showDstSubagents(fake.controller, 'bbbb')
    await flush()
    expect(fake.requests.at(-1)).toEqual([
      BRIDGE_METHODS.dstSubagentTranscript, { sessionId: 'sess-1', childSessionId: 'bbbbbbbb-2222' },
    ])
    await showDstSubagents(fake.controller, 'alpha')
    await flush()
    expect(fake.requests.at(-1)).toEqual([
      BRIDGE_METHODS.dstSubagentTranscript, { sessionId: 'sess-1', childSessionId: 'aaaaaaaa-1111' },
    ])
    const beforeOverlays = fake.overlays.length
    await showDstSubagents(fake.controller, 'zzz')
    expect(fake.notices.at(-1)).toEqual({ text: 'no subagent matches "zzz"', style: 'warn' })
    expect(fake.overlays.length).toBe(beforeOverlays)

    // Ambiguous prefix.
    const ambiguous = fakeOverlayController(stateWithSubagents(), async () => snapshotReply([
      rawChild('prefix-a', 'one'),
      rawChild('prefix-b', 'two'),
    ]))
    await showDstSubagents(ambiguous.controller, 'prefix-')
    expect(ambiguous.notices.at(-1)).toMatchObject({ style: 'warn' })
    expect(ambiguous.notices.at(-1)?.text).toContain('ambiguous')
    expect(ambiguous.overlays).toEqual([])

    // Snapshot errors surface cleanly and do not open.
    const failed = fakeOverlayController(stateWithSubagents(), async () => { throw new Error('snap boom') })
    await showDstSubagents(failed.controller, '')
    expect(failed.notices).toEqual([{ text: 'subagents failed: snap boom', style: 'err' }])
    expect(failed.overlays).toEqual([])
  })

  it('opens an external direct target on Transcript with no transcript RPC', async () => {
    const external = rawChild('ext-1', 'external-bot', { mode: 'external', status: 'external' })
    const fake = fakeOverlayController(stateWithSubagents(), async (method) => {
      if (method === BRIDGE_METHODS.dstSubagents) return snapshotReply([external])
      if (method === BRIDGE_METHODS.dstSubagentTranscript) throw new Error('external transcript should not be requested')
      return { cancelled: true }
    })
    await showDstSubagents(fake.controller, '#1')
    expect(fake.overlays).toHaveLength(1)
    expect(fake.overlays[0]!.initialTabIndex).toBe(1)
    const text = linesText(overlayLines(fake.overlays[0]!, 1))
    expect(text).toContain('External subagent · no local transcript')
    expect(fake.requests.map(([method]) => method)).toEqual([BRIDGE_METHODS.dstSubagents])
  })
})

describe('DST /subagents steer|queue commands (ecosystem.ts)', () => {
  const allMethods = [
    BRIDGE_METHODS.dstSubagents,
    BRIDGE_METHODS.dstSubagentTranscript,
    BRIDGE_METHODS.dstSubagentCancel,
    BRIDGE_METHODS.dstSubagentSteer,
  ]

  it('sends steer and queue for #n, exact id, unique prefix and name/path with crisp receipts', async () => {
    const rows = [
      rawChild('aaaaaaaa-1111', 'alpha'),
      rawChild('bbbbbbbb-2222', 'alpha/beta', { parentId: 'aaaaaaaa-1111', depth: 2 }),
      rawChild('cccccccc-3333', 'writer', { mode: 'one-shot' }),
    ]
    const send = async (args: string) => {
      const fake = fakeOverlayController(stateWithSubagents(allMethods), async (method) => {
        if (method === BRIDGE_METHODS.dstSubagents) return snapshotReply(rows)
        if (method === BRIDGE_METHODS.dstSubagentSteer) return { messageId: 'msg-42' }
        throw new Error(`unexpected ${method}`)
      })
      await showDstSubagents(fake.controller, args)
      return fake
    }
    const byIndex = await send('steer #1 focus on tests')
    expect(byIndex.requests).toEqual([
      [BRIDGE_METHODS.dstSubagents, { sessionId: 'sess-1' }],
      [BRIDGE_METHODS.dstSubagentSteer, {
        sessionId: 'sess-1', childSessionId: 'aaaaaaaa-1111', text: 'focus on tests', delivery: 'steer',
      }],
    ])
    expect(byIndex.notices).toEqual([
      { text: 'Steer sent to subagent #1 (aaaaaaaa) · msg-42', style: 'dim' },
    ])

    const byPrefix = await send('queue bbbb later\nwith detail')
    expect(byPrefix.requests.at(-1)).toEqual([
      BRIDGE_METHODS.dstSubagentSteer,
      { sessionId: 'sess-1', childSessionId: 'bbbbbbbb-2222', text: 'later\nwith detail', delivery: 'queue' },
    ])
    expect(byPrefix.notices.at(-1)).toEqual({
      text: 'Queue sent to subagent #3 (bbbbbbbb) · msg-42', style: 'dim',
    })

    const byPath = await send('steer alpha/beta follow up')
    expect(byPath.requests.at(-1)).toEqual([
      BRIDGE_METHODS.dstSubagentSteer,
      { sessionId: 'sess-1', childSessionId: 'bbbbbbbb-2222', text: 'follow up', delivery: 'steer' },
    ])
    const byName = await send('queue alpha queue text')
    expect(byName.requests.at(-1)).toEqual([
      BRIDGE_METHODS.dstSubagentSteer,
      { sessionId: 'sess-1', childSessionId: 'aaaaaaaa-1111', text: 'queue text', delivery: 'queue' },
    ])
    const byExactId = await send('steer aaaaaaaa-1111 exact id text')
    expect(byExactId.requests.at(-1)).toEqual([
      BRIDGE_METHODS.dstSubagentSteer,
      { sessionId: 'sess-1', childSessionId: 'aaaaaaaa-1111', text: 'exact id text', delivery: 'steer' },
    ])
    // Non-running continuable children can still receive queued user messages.
    const idle = fakeOverlayController(stateWithSubagents(allMethods), async (method) => {
      if (method === BRIDGE_METHODS.dstSubagents) {
        return snapshotReply([rawChild('dddddddd-4444', 'idle-bot', { status: 'inactive' })])
      }
      if (method === BRIDGE_METHODS.dstSubagentSteer) return { messageId: 'msg-idle' }
      throw new Error(`unexpected ${method}`)
    })
    await showDstSubagents(idle.controller, 'queue idle-bot resume work')
    expect(idle.requests.at(-1)).toEqual([
      BRIDGE_METHODS.dstSubagentSteer,
      { sessionId: 'sess-1', childSessionId: 'dddddddd-4444', text: 'resume work', delivery: 'queue' },
    ])
    expect(idle.notices.at(-1)?.text).toContain('Queue sent to subagent #1 (dddddddd) · msg-idle')
  })

  it('shows usage for missing targets or text and gates on the steer capability first', async () => {
    const rows = [rawChild('aaaaaaaa-1111', 'alpha')]
    const usage = fakeOverlayController(stateWithSubagents(allMethods), async (method) => {
      if (method === BRIDGE_METHODS.dstSubagents) return snapshotReply(rows)
      return { messageId: 'unused' }
    })
    await showDstSubagents(usage.controller, 'steer')
    expect(usage.notices.at(-1)).toEqual({ text: 'Usage: /subagents steer <#|id|path> <text>', style: 'dim' })
    await showDstSubagents(usage.controller, 'queue #1')
    expect(usage.notices.at(-1)).toEqual({ text: 'Usage: /subagents queue <#|id|path> <text>', style: 'dim' })
    await showDstSubagents(usage.controller, 'steer #1    ')
    expect(usage.notices.at(-1)).toEqual({ text: 'Usage: /subagents steer <#|id|path> <text>', style: 'dim' })
    expect(usage.requests.filter(([method]) => method === BRIDGE_METHODS.dstSubagentSteer)).toEqual([])

    const noSteer = fakeOverlayController(stateWithSubagents([BRIDGE_METHODS.dstSubagents]), async () => snapshotReply(rows))
    await showDstSubagents(noSteer.controller, 'steer #1 hi')
    expect(noSteer.requests).toEqual([])
    expect(noSteer.notices).toEqual([{
      text: 'subagent steer needs the dsh-tui bridge with the subagent steer capability in this profile',
      style: 'warn',
    }])
    const nothing = fakeOverlayController(stateWithSubagents(['session/cancel']), async () => ({}))
    await showDstSubagents(nothing.controller, 'queue #1 hi')
    expect(nothing.notices).toEqual([{
      text: 'subagent steer needs the dsh-tui bridge with the subagent steer capability in this profile',
      style: 'warn',
    }])
    await showDstSubagents(nothing.controller, '')
    expect(nothing.notices.at(-1)).toEqual({
      text: 'subagents need the dsh-tui bridge with the subagent interrupt capability in this profile',
      style: 'warn',
    })
  })

  it('resolves against live rows when only the steer verb is advertised', async () => {
    const live = makeSessionState({
      sessionId: 'sess-1',
      profile: 'dst',
      dshProfile: 'dst',
      profileExtension: dstProfile,
      bridgeMethods: [BRIDGE_METHODS.dstSubagentSteer],
      profileState: {
        planActive: false,
        todos: [],
        subagents: {
          kid: {
            childId: 'kid', targetSessionId: 'kid-target', runId: 'r1', provider: 'explorer',
            name: 'explorer', path: 'explorer', mode: 'continuable', status: 'running',
            steps: [], round: 0, startedAt: 1,
          },
        },
      },
    })
    const fake = fakeOverlayController(live, async (method) => {
      if (method === BRIDGE_METHODS.dstSubagentSteer) return { messageId: 'live-msg' }
      throw new Error(`unexpected ${method}`)
    })
    await showDstSubagents(fake.controller, 'steer #1 from live rows')
    expect(fake.requests).toEqual([[
      BRIDGE_METHODS.dstSubagentSteer,
      { sessionId: 'sess-1', childSessionId: 'kid-target', text: 'from live rows', delivery: 'steer' },
    ]])
    expect(fake.notices.at(-1)).toEqual({
      text: 'Steer sent to subagent #1 (kid-targ) · live-msg', style: 'dim',
    })
  })

  it('rejects non-continuable targets, unresolved/ambiguous refs, snapshot errors and redacts RPC failures', async () => {
    const rows = [
      rawChild('ext-1', 'external-bot', { mode: 'external', status: 'external' }),
      rawChild('one-1', 'one-shot-bot', { mode: 'one-shot' }),
      rawChild('amb-1', 'prefix-one'),
      rawChild('amb-2', 'prefix-two'),
    ]
    const fake = fakeOverlayController(stateWithSubagents(allMethods), async (method) => {
      if (method === BRIDGE_METHODS.dstSubagents) return snapshotReply(rows)
      if (method === BRIDGE_METHODS.dstSubagentSteer) return { messageId: 'msg-1' }
      throw new Error(`unexpected ${method}`)
    })
    await showDstSubagents(fake.controller, 'steer external-bot hello')
    expect(fake.notices.at(-1)).toMatchObject({ style: 'warn' })
    expect(fake.notices.at(-1)?.text).toContain('is not continuable (mode external)')
    await showDstSubagents(fake.controller, 'queue one-shot-bot hello')
    expect(fake.notices.at(-1)?.text).toContain('is not continuable (mode one-shot)')
    await showDstSubagents(fake.controller, 'steer #99 hello')
    expect(fake.notices.at(-1)).toEqual({ text: 'no subagent matches "#99"', style: 'warn' })
    await showDstSubagents(fake.controller, 'queue prefix- hello')
    expect(fake.notices.at(-1)?.text).toContain('ambiguous')
    expect(fake.requests.filter(([method]) => method === BRIDGE_METHODS.dstSubagentSteer)).toEqual([])

    const snapshotFailed = fakeOverlayController(stateWithSubagents(allMethods), async () => {
      throw new Error('snap boom')
    })
    await showDstSubagents(snapshotFailed.controller, 'steer #1 hi')
    expect(snapshotFailed.notices).toEqual([{ text: 'subagents failed: snap boom', style: 'err' }])
    expect(snapshotFailed.requests.map(([method]) => method)).toEqual([BRIDGE_METHODS.dstSubagents])

    const secret = 'subagent-steer-secret-123456'
    const envKey = 'DST_TUI_STEER_COMMAND_SECRET'
    const previous = process.env[envKey]
    process.env[envKey] = secret
    try {
      const failed = fakeOverlayController(stateWithSubagents(allMethods), async (method) => {
        if (method === BRIDGE_METHODS.dstSubagents) return snapshotReply([rawChild('aaaaaaaa-1111', 'alpha')])
        if (method === BRIDGE_METHODS.dstSubagentSteer) {
          throw new Error(`bridge failed ${secret} \u001b[31mboom\u001b[0m`)
        }
        throw new Error(`unexpected ${method}`)
      })
      await showDstSubagents(failed.controller, 'queue #1 redact me')
      const notice = failed.notices.at(-1)!
      expect(notice.style).toBe('err')
      expect(notice.text).toContain('subagent queue failed:')
      expect(notice.text).toContain('[redacted]')
      expect(notice.text).not.toContain(secret)
      expect(notice.text).not.toMatch(/[\u001b\u202e]/)
    } finally {
      if (previous === undefined) delete process.env[envKey]
      else process.env[envKey] = previous
    }

    // A session switch while the steer RPC is in flight drops the late receipt.
    let resolveSteer: ((value: unknown) => void) | undefined
    const fenced = fakeOverlayController(stateWithSubagents(allMethods), async (method) => {
      if (method === BRIDGE_METHODS.dstSubagents) return snapshotReply([rawChild('aaaaaaaa-1111', 'alpha')])
      if (method === BRIDGE_METHODS.dstSubagentSteer) {
        return await new Promise(resolve => { resolveSteer = resolve })
      }
      throw new Error(`unexpected ${method}`)
    })
    const pending = showDstSubagents(fenced.controller, 'steer #1 fenced')
    await flush()
    expect(fenced.requests.filter(([method]) => method === BRIDGE_METHODS.dstSubagentSteer)).toHaveLength(1)
    fenced.setSnapshot({ sessionId: 'sess-2' })
    resolveSteer?.({ messageId: 'late' })
    await pending
    expect(fenced.notices).toEqual([])
  })
})

describe('DST /subagents inline steer/queue input (subagents-view.ts)', () => {
  const steerMethods = [
    BRIDGE_METHODS.dstSubagents,
    BRIDGE_METHODS.dstSubagentTranscript,
    BRIDGE_METHODS.dstSubagentCancel,
    BRIDGE_METHODS.dstSubagentSteer,
  ]
  const ctx = { tabIndex: 0, scroll: 0, viewportRows: 12 }

  function simpleOverlay(rows: Record<string, any>[], options: {
    methods?: string[]
    steer?: (params: any) => unknown
    snapshot?: () => unknown
  } = {}) {
    const fake = fakeOverlayController(stateWithSubagents(options.methods ?? steerMethods), async (method, params: any) => {
      if (method === BRIDGE_METHODS.dstSubagents) {
        return options.snapshot === undefined ? snapshotReply(rows) : options.snapshot()
      }
      if (method === BRIDGE_METHODS.dstSubagentTranscript) return transcriptReply(params.childSessionId)
      if (method === BRIDGE_METHODS.dstSubagentSteer) {
        return options.steer === undefined ? { messageId: 'steer-msg' } : options.steer(params)
      }
      if (method === BRIDGE_METHODS.dstSubagentCancel) return { cancelled: true }
      throw new Error(`unexpected ${method}`)
    })
    return fake
  }

  it('opens with i/s, edits/pastes/toggles delivery, pauses auto-refresh and Esc cancels without closing', async () => {
    const fake = simpleOverlay([rawChild('aaaaaaaa-1111', 'alpha')])
    await showDstSubagents(fake.controller, '')
    let spec = fake.overlays.at(-1)!
    expect(spec.autoRefreshMs).toBe(1000)
    expect(await spec.onPaste?.('ignored outside input', ctx)).toEqual({ handled: false })

    let result = await spec.onKey?.(key('i'), ctx) as any
    expect(result).toMatchObject({ handled: true, tabIndex: 0 })
    spec = result.spec
    expect(spec.autoRefreshMs).toBeUndefined()
    expect(spec.reload).toBeUndefined()
    expect(spec.footerHints).toEqual(expect.arrayContaining(['Enter send', 'Tab steer/queue', 'Esc cancel']))
    expect(linesText(overlayLines(spec, 0, 60))).toContain('Steer ▸ ▏')

    for (const ch of ['h', 'e', 'l', 'l', 'o']) {
      result = await spec.onKey?.(key(ch), ctx) as any
      spec = result.spec
    }
    expect(linesText(overlayLines(spec, 0, 60))).toContain('Steer ▸ hello▏')
    result = await spec.onKey?.(key('', { backspace: true }), ctx) as any
    spec = result.spec
    expect(linesText(overlayLines(spec, 0, 60))).toContain('Steer ▸ hell▏')

    result = await spec.onKey?.(key('', { tab: true }), ctx) as any
    spec = result.spec
    expect(linesText(overlayLines(spec, 0, 60))).toContain('Queue ▸ hell▏')
    result = await spec.onKey?.(key('', { tab: true, shift: true }), ctx) as any
    spec = result.spec
    expect(linesText(overlayLines(spec, 0, 60))).toContain('Steer ▸ hell▏')

    const pasted = await spec.onPaste?.('o\n\u001b[31mworld\u001b[0m\u202e', ctx) as any
    expect(pasted).toMatchObject({ handled: true, tabIndex: 0 })
    spec = pasted.spec
    const wideText = linesText(overlayLines(spec, 0, 40))
    expect(wideText).toContain('hello')
    expect(wideText).toContain('world')
    expect(wideText).not.toMatch(/[\u001b\u202e]/)
    for (const line of overlayLines(spec, 0, 40)) {
      expect(plain(line.spans)).not.toMatch(/[\r\n]/)
      expect(cellWidth(plain(line.spans))).toBeLessThanOrEqual(40)
    }
    expect(spec.autoRefreshMs).toBeUndefined()

    result = await spec.onKey?.(key('', { escape: true }), ctx) as any
    expect(result).toMatchObject({ handled: true, tabIndex: 0 })
    spec = result.spec
    expect(spec.autoRefreshMs).toBe(1000)
    expect(spec.reload).toBeDefined()
    expect(spec.footerHints).toEqual(expect.arrayContaining(['j/k select', 'Enter transcript', 'c cancel']))
    expect(linesText(overlayLines(spec, 0))).not.toContain('Steer ▸')
    expect(linesText(overlayLines(spec, 0))).toContain('▸ #1')

    // `s` opens input from Tab 0 and Tab 1.
    result = await spec.onKey?.(key('s'), ctx) as any
    spec = result.spec
    expect(linesText(overlayLines(spec, 0, 60))).toContain('Steer ▸ ▏')
    spec = (await spec.onKey?.(key('', { escape: true }), ctx) as any).spec
    const enter = await spec.onKey?.(key('', { enter: true }), ctx) as any
    await flush()
    spec = fake.overlays.at(-1)!
    expect(spec.initialTabIndex).toBe(1)
    const tabOne = { tabIndex: 1, scroll: 0, viewportRows: 12 }
    result = await spec.onKey?.(key('s'), tabOne) as any
    expect(result).toMatchObject({ handled: true, tabIndex: 1 })
    expect(linesText(overlayLines(result.spec, 1, 60))).toContain('Steer ▸ ▏')
    expect(result.spec.autoRefreshMs).toBeUndefined()
  })

  it('flashes for non-continuable children, missing capability and no selection without entering input', async () => {
    const external = simpleOverlay([rawChild('ext-1', 'external-bot', { mode: 'external', status: 'external' })])
    await showDstSubagents(external.controller, '')
    let result = await external.overlays.at(-1)!.onKey?.(key('i'), ctx) as any
    expect(result.handled).toBe(true)
    let text = linesText(overlayLines(result.spec, 0))
    expect(text).toContain('Subagent #1 (ext-1) is not continuable (mode external)')
    expect(text).not.toContain('Steer ▸')
    expect(external.requests.map(([method]) => method)).toEqual([BRIDGE_METHODS.dstSubagents])

    const oneShot = simpleOverlay([rawChild('one-1', 'one-shot-bot', { mode: 'one-shot' })])
    await showDstSubagents(oneShot.controller, '')
    result = await oneShot.overlays.at(-1)!.onKey?.(key('s'), ctx) as any
    text = linesText(overlayLines(result.spec, 0))
    expect(text).toContain('Subagent #1 (one-1) is not continuable (mode one-shot)')
    expect(text).not.toContain('Steer ▸')

    const unavailable = simpleOverlay([rawChild('aaaaaaaa-1111', 'alpha')], {
      methods: [BRIDGE_METHODS.dstSubagents, BRIDGE_METHODS.dstSubagentTranscript, BRIDGE_METHODS.dstSubagentCancel],
    })
    await showDstSubagents(unavailable.controller, '')
    result = await unavailable.overlays.at(-1)!.onKey?.(key('s'), ctx) as any
    expect(linesText(overlayLines(result.spec, 0))).toContain('Subagent steer is unavailable in this bridge')
    expect(linesText(overlayLines(result.spec, 0))).not.toContain('Steer ▸')

    const empty = simpleOverlay([])
    await showDstSubagents(empty.controller, '')
    result = await empty.overlays.at(-1)!.onKey?.(key('i'), ctx) as any
    expect(linesText(overlayLines(result.spec, 0))).toContain('No subagent selected')
    expect(linesText(overlayLines(result.spec, 0))).not.toContain('Steer ▸')
  })

  it('submits with Enter, shows Sending…, refreshes and shows a receipt; failures keep the buffer and error', async () => {
    let snapshotCalls = 0
    let resolveSteer: ((value: unknown) => void) | undefined
    let shouldFail = false
    const fake = simpleOverlay([rawChild('aaaaaaaa-1111', 'alpha')], {
      snapshot: () => {
        snapshotCalls += 1
        return snapshotReply([rawChild('aaaaaaaa-1111', 'alpha')])
      },
      steer: async () => {
        if (shouldFail) throw new Error('steer boom secret-free')
        return await new Promise(resolve => { resolveSteer = resolve })
      },
    })
    await showDstSubagents(fake.controller, '')
    let spec = fake.overlays.at(-1)!

    // Empty submit stays in input mode with a crisp inline error.
    let result = await spec.onKey?.(key('i'), ctx) as any
    spec = result.spec
    const emptySubmit = await spec.onKey?.(key('', { enter: true }), ctx) as any
    expect(emptySubmit.handled).toBe(true)
    spec = emptySubmit.spec
    expect(linesText(overlayLines(spec, 0))).toContain('Enter a message to send')
    expect(linesText(overlayLines(spec, 0))).toContain('Steer ▸ ▏')
    expect(fake.requests.filter(([method]) => method === BRIDGE_METHODS.dstSubagentSteer)).toEqual([])

    spec = (await spec.onKey?.(key('h'), ctx) as any).spec
    spec = (await spec.onKey?.(key('i'), ctx) as any).spec
    spec = (await spec.onKey?.(key('', { tab: true }), ctx) as any).spec
    expect(linesText(overlayLines(spec, 0, 60))).toContain('Queue ▸ hi▏')
    const beforeSend = snapshotCalls
    const sending = await spec.onKey?.(key('', { enter: true }), ctx) as any
    spec = sending.spec
    expect(linesText(overlayLines(spec, 0, 60))).toContain('Sending…')
    expect(spec.autoRefreshMs).toBeUndefined()
    // Keys are consumed while the send is in flight; Esc cannot discard the buffer yet.
    const ignored = await spec.onKey?.(key('x'), ctx) as any
    expect(ignored.handled).toBe(true)
    expect(linesText(overlayLines(ignored.spec, 0, 60))).toContain('Queue ▸ hi▏')
    expect(linesText(overlayLines(ignored.spec, 0, 60))).not.toContain('Queue ▸ hix')
    const ignoredEsc = await spec.onKey?.(key('', { escape: true }), ctx) as any
    expect(linesText(overlayLines(ignoredEsc.spec, 0, 60))).toContain('Sending…')

    resolveSteer?.({ messageId: 'msg-99' })
    await flush()
    spec = fake.overlays.at(-1)!
    expect(fake.requests.filter(([method]) => method === BRIDGE_METHODS.dstSubagentSteer).at(-1)).toEqual([
      BRIDGE_METHODS.dstSubagentSteer,
      { sessionId: 'sess-1', childSessionId: 'aaaaaaaa-1111', text: 'hi', delivery: 'queue' },
    ])
    expect(snapshotCalls).toBe(beforeSend + 1)
    expect(spec.autoRefreshMs).toBe(1000)
    expect(spec.reload).toBeDefined()
    const receiptText = linesText(overlayLines(spec, 0, 120))
    expect(receiptText).toContain('Queue sent to subagent #1 (aaaaaaaa) · msg-99')
    expect(receiptText).not.toContain('Queue ▸')
    expect(receiptText).toContain('▸ #1')

    // Failure path: buffer and error stay visible, refresh stays paused until Esc.
    shouldFail = true
    result = await spec.onKey?.(key('s'), ctx) as any
    spec = result.spec
    spec = (await spec.onKey?.(key('o'), ctx) as any).spec
    spec = (await spec.onKey?.(key('k'), ctx) as any).spec
    const failedPending = await spec.onKey?.(key('', { enter: true }), ctx) as any
    expect(failedPending.handled).toBe(true)
    await flush()
    spec = fake.overlays.at(-1)!
    expect(fake.requests.at(-1)).toEqual([
      BRIDGE_METHODS.dstSubagentSteer,
      { sessionId: 'sess-1', childSessionId: 'aaaaaaaa-1111', text: 'ok', delivery: 'steer' },
    ])
    const failedText = linesText(overlayLines(spec, 0, 60))
    expect(failedText).toContain('Steer ▸ ok▏')
    expect(failedText).toContain('subagent steer failed: steer boom secret-free')
    expect(spec.autoRefreshMs).toBeUndefined()
    expect(spec.reload).toBeUndefined()
    spec = (await spec.onKey?.(key('', { escape: true }), ctx) as any).spec
    expect(spec.autoRefreshMs).toBe(1000)
    expect(linesText(overlayLines(spec, 0))).not.toContain('Steer ▸')

  })
})
