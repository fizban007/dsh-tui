import { describe, expect, it } from 'vitest'
import { buildLogLines, buildLogLinesSplit, createLogRenderCache, mutableTailStart, type FoldOverrides, type LogRenderCache, type RenderedLine } from '../src/ui/lines.js'

/** Total items held in the per-turn cache units (the settled prefix). */
function cachedItems(cache: LogRenderCache): number {
  return (cache.units ?? []).reduce((count, unit) => count + (unit?.items.length ?? 0), 0)
}

/** Every row the per-turn cache holds, in transcript order. */
function cachedRows(cache: LogRenderCache): RenderedLine[] {
  return (cache.units ?? []).flatMap(unit => unit?.lines ?? [])
}
import { dstProfile } from '../src/profiles/dst/index.js'
import { flareProfile } from '../src/profiles/flare/index.js'
import { FREEHAND_RAIL, PALETTES, SPINELESS_RAIL } from '../src/ui/theme.js'
import type { Item, SessionState } from '../src/ui/controller.js'
import { stateWith } from './support/fixtures.js'
import { ciBudget } from './support/timing.js'

const p = PALETTES.dark

function textOf(lines: RenderedLine[]): string[] {
  return lines.map(line => line.spans.map(span => span.text).join(''))
}

/** A turn the way the session records one: prompt, thinking, a shell call, the reply, the receipt. */
function turnItems(turn: number, firstId: number): Item[] {
  return [
    { id: firstId, kind: 'user', text: `Turn ${turn}: look at src/parser.ts and fix the retry helper so the tests pass` },
    { id: firstId + 1, kind: 'reasoning', title: 'Planning', body: 'body', text: '**Planning the fix**\n\nLook at the file.\nThen check the tests.' },
    { id: firstId + 2, kind: 'tool-call', callId: `c${turn}`, name: 'bash', args: JSON.stringify({ command: 'grep -rn retry src | head -20' }), startedAt: 0 },
    { id: firstId + 3, kind: 'tool-result', callId: `c${turn}`, name: 'bash', status: 'ok', output: 'src/a.ts:12: retry()\nsrc/b.ts:7: retry()\n' },
    { id: firstId + 4, kind: 'assistant', text: 'Fixed the retry helper. **Changes**: one line.\n\n- item a\n- item b\n\n```ts\nconst x = 1\n```' },
    { id: firstId + 5, kind: 'turn-end', outcome: 'completed', durationMs: 4200 },
  ]
}

function transcript(turns: number, id = 2): { items: Item[]; nextId: number } {
  const items: Item[] = [{ id: 1, kind: 'banner', profile: 'flare', dshProfile: 'flare', model: 'local-model', provider: 'flare', cwd: '/tmp/x', version: '0.1.0' }]
  let next = id
  for (let turn = 0; turn < turns; turn += 1) {
    items.push(...turnItems(turn, next))
    next += 6
  }
  return { items, nextId: next }
}

describe('log render cache', () => {
  it('reuses the whole render when only the clock moved (the 50 ms activity tick)', () => {
    const cache = createLogRenderCache()
    const { items } = transcript(3)
    const first = buildLogLines(stateWith(items), 100, false, p, {}, cache)
    // Every tick builds a fresh state object, but `items` is the same array.
    const tick = buildLogLines(stateWith(items), 100, false, p, {}, cache)
    expect(tick).toBe(first)
    expect(tick.every((line, index) => line === first[index])).toBe(true)
  })

  it('produces exactly the uncached rows, before and after items arrive', () => {
    const cache = createLogRenderCache()
    const { items, nextId } = transcript(3)
    const uncached = (state: SessionState, extra: Parameters<typeof buildLogLines> extends never ? never : Partial<SessionState> = {}): string[] =>
      textOf(buildLogLines(stateWith(state.items, extra), 100, false, p))

    expect(textOf(buildLogLines(stateWith(items), 100, false, p, {}, cache))).toEqual(uncached(stateWith(items)))

    // a new turn, appended the way the session appends one (same objects, plus new ones)
    const appended = [...items, ...turnItems(3, nextId)]
    expect(textOf(buildLogLines(stateWith(appended), 100, false, p, {}, cache))).toEqual(uncached(stateWith(appended)))
    expect(textOf(buildLogLines(stateWith(appended), 100, false, p, {}, cache))).toEqual(uncached(stateWith(appended)))

    // and a turn in progress: its items change while the prefix stays put
    const streaming = [...appended, { id: nextId + 6, kind: 'user', text: 'and now?' }, { id: nextId + 7, kind: 'assistant', text: 'Working on it.' }] as Item[]
    expect(textOf(buildLogLines(stateWith(streaming), 100, false, p, {}, cache))).toEqual(uncached(stateWith(streaming)))
  })

  it('re-renders a completed turn whose open tool call is answered after the turn closed', () => {
    const cache = createLogRenderCache()
    const { items, nextId } = transcript(2)
    // A cancelled turn: the call never got its result before the receipt.
    const cancelled: Item[] = [
      ...items,
      { id: nextId, kind: 'user', text: 'run the slow thing' },
      { id: nextId + 1, kind: 'tool-call', callId: 'late', name: 'bash', args: JSON.stringify({ command: 'sleep 100' }), startedAt: 0 },
      { id: nextId + 2, kind: 'turn-end', outcome: 'aborted' },
    ]
    const before = textOf(buildLogLines(stateWith(cancelled), 100, false, p, {}, cache))
    expect(before).toEqual(textOf(buildLogLines(stateWith(cancelled), 100, false, p)))
    // The tool settles after the receipt.
    const settled: Item[] = [
      ...cancelled,
      { id: nextId + 3, kind: 'tool-result', callId: 'late', name: 'bash', status: 'error', output: 'killed' },
    ]
    const after = textOf(buildLogLines(stateWith(settled), 100, false, p, {}, cache))
    expect(after).toEqual(textOf(buildLogLines(stateWith(settled), 100, false, p)))
    expect(after).not.toEqual(before)
  })

  it('caches only up to the last completed turn', () => {
    const cache = createLogRenderCache()
    const { items, nextId } = transcript(2)
    buildLogLines(stateWith(items), 100, false, p, {}, cache)
    expect(cachedItems(cache)).toBe(items.length)

    // A turn that has not produced its receipt yet is not part of the prefix, so the
    // prefix does not grow while the turn streams.
    const open = [...items, { id: nextId, kind: 'user', text: 'next' } as Item, { id: nextId + 1, kind: 'tool-call', callId: 'x', name: 'bash', args: '{"command":"ls"}', startedAt: 0 } as Item]
    buildLogLines(stateWith(open), 100, false, p, {}, cache)
    expect(cachedItems(cache)).toBe(items.length)

    // Its receipt extends the prefix to the whole transcript.
    const closed = [...open, { id: nextId + 2, kind: 'turn-end', outcome: 'completed', durationMs: 10 } as Item]
    buildLogLines(stateWith(closed), 100, false, p, {}, cache)
    expect(cachedItems(cache)).toBe(closed.length)
  })

  it('re-renders a prefix item that changed, and ignores a different transcript', () => {
    const cache = createLogRenderCache()
    const { items, nextId } = transcript(1)
    const btw: Item = { id: nextId, kind: 'btw', btwId: 'b1', question: 'what does the retry helper do?', status: 'running', steps: ['read src/parser.ts'], startedAt: 0 }
    const withBtw: Item[] = [...items.slice(0, -1), btw, { id: nextId + 1, kind: 'turn-end', outcome: 'completed', durationMs: 10 }]
    const before = textOf(buildLogLines(stateWith(withBtw), 100, false, p, {}, cache))
    expect(before.some(line => line.includes('read src/parser.ts'))).toBe(true)

    // The card is replaced by a new object as its steps arrive — a prefix mutation.
    const updated: Item = { ...btw, steps: ['read src/parser.ts', 'shell pnpm test'] } as Item
    const changed: Item[] = [...items.slice(0, -1), updated, { id: nextId + 1, kind: 'turn-end', outcome: 'completed', durationMs: 10 }]
    const after = textOf(buildLogLines(stateWith(changed), 100, false, p, {}, cache))
    expect(after.join('\n')).toContain('shell pnpm test')
    expect(after).toEqual(textOf(buildLogLines(stateWith(changed), 100, false, p)))

    // A transcript that shares nothing with the cached one (a resumed session) is rendered whole.
    const other = transcript(2, 500).items
    expect(textOf(buildLogLines(stateWith(other), 100, false, p, {}, cache))).toEqual(textOf(buildLogLines(stateWith(other), 100, false, p)))
  })

  it('re-renders a running worker lane when its live progress changes', () => {
    const cache = createLogRenderCache()
    const items: Item[] = [
      { id: 1, kind: 'user', text: 'audit the parser' },
      { id: 2, kind: 'tool-call', callId: 'w1', name: 'scout', args: '{"question":"Where is the parser?"}', startedAt: 0 },
    ]
    const first = textOf(buildLogLines(stateWith(items, {
      workerProgress: { w1: { kind: 'scout', phase: 'tool', round: 1, steps: ['read src/parser.ts'], roll: [{ kind: 'step', text: 'read src/parser.ts', tool: 'read', args: 'src/parser.ts' }] } },
    }), 100, false, p, {}, cache))
    expect(first.join('\n')).toContain(' │    ⠋ Read src/parser.ts')

    // The controller replaces `workerProgress` (a new object, same `items` array) as
    // each progress event lands — that has to invalidate the memo.
    const next = textOf(buildLogLines(stateWith(items, {
      workerProgress: { w1: { kind: 'scout', phase: 'tool', round: 2, steps: ['read src/parser.ts', 'shell pnpm test'], roll: [
        { kind: 'step', text: 'read src/parser.ts', tool: 'read', args: 'src/parser.ts' },
        { kind: 'step', text: 'shell pnpm test', tool: 'shell', args: 'pnpm test' },
      ] } },
    }), 100, false, p, {}, cache))
    expect(next.join('\n')).toContain('pnpm test')

    // A worker that has started its reasoning shows it on the activity line only.
    const thinking = textOf(buildLogLines(stateWith(items, {
      workerProgress: { w1: { kind: 'scout', phase: 'reasoning', round: 2, steps: ['read src/parser.ts'], reasoning: 'Checking the retry helper.' } },
    }), 100, false, p, {}, cache))
    expect(thinking).toEqual(textOf(buildLogLines(stateWith(items, {
      workerProgress: { w1: { kind: 'scout', phase: 'reasoning', round: 2, steps: ['read src/parser.ts'], reasoning: 'Checking the retry helper.' } },
    }), 100, false, p)))
  })

  it('invalidates the whole cache when the width, folding, thinking or palette changes', () => {
    const cache = createLogRenderCache()
    const { items } = transcript(3)
    buildLogLines(stateWith(items), 100, false, p, {}, cache)

    const cases: Array<[string, () => string[], () => string[]]> = [
      ['width', () => textOf(buildLogLines(stateWith(items), 60, false, p, {}, cache)), () => textOf(buildLogLines(stateWith(items), 60, false, p))],
      ['expanded', () => textOf(buildLogLines(stateWith(items), 100, true, p, {}, cache)), () => textOf(buildLogLines(stateWith(items), 100, true, p))],
      ['thinking', () => textOf(buildLogLines(stateWith(items, { thinking: 'full' }), 100, false, p, {}, cache)), () => textOf(buildLogLines(stateWith(items, { thinking: 'full' }), 100, false, p))],
      ['palette', () => textOf(buildLogLines(stateWith(items), 100, false, PALETTES.light, {}, cache)), () => textOf(buildLogLines(stateWith(items), 100, false, PALETTES.light))],
      ['turns fold', () => textOf(buildLogLines(stateWith(items), 100, false, p, { turns: new Map([[2, false]]) }, cache)), () => textOf(buildLogLines(stateWith(items), 100, false, p, { turns: new Map([[2, false]]) }))],
      ['reasoning fold', () => textOf(buildLogLines(stateWith(items), 100, false, p, { reasoning: new Map([[3, true]]) }, cache)), () => textOf(buildLogLines(stateWith(items), 100, false, p, { reasoning: new Map([[3, true]]) }))],
    ]
    for (const [name, cached, fresh] of cases) {
      expect({ name, lines: cached() }).toEqual({ name, lines: fresh() })
    }
  })

  it('invalidates the whole cache on rail, banner and density changes while keeping the layout identity fast path', () => {
    const cache = createLogRenderCache()
    const { items } = transcript(2)
    const state = stateWith(items)
    const layouts = [
      ['default', {}],
      ['spineless rail', { rail: SPINELESS_RAIL }],
      ['compact banner', { banner: 'compact' as const }],
      ['hidden banner', { banner: 'hidden' as const }],
      ['compact density', { density: 'compact' as const }],
      ['spineless + compact + compact banner', { rail: SPINELESS_RAIL, banner: 'compact' as const, density: 'compact' as const }],
    ] as const
    const rendered: Record<string, string[]> = {}
    for (const [name, options] of layouts) {
      // Cached render must equal the uncached render for this layout: a stale layout must
      // never leak through the cache.
      const first = buildLogLinesSplit(state, 100, false, p, {}, cache, undefined, undefined, options)
      const fresh = buildLogLinesSplit(state, 100, false, p, {}, undefined, undefined, undefined, options)
      expect({ name, lines: textOf(first.lines) }).toEqual({ name, lines: textOf(fresh.lines) })
      rendered[name] = textOf(first.lines)
      // The structural layout fields are recorded on the cache.
      expect(cache.rail).toBe(options.rail ?? FREEHAND_RAIL)
      expect(cache.banner).toBe(options.banner ?? 'full')
      expect(cache.density).toBe(options.density ?? 'comfortable')
      // Same layout again on a fresh state object (same items array): the whole render
      // answers on the O(1) identity fast path and hands back the very same array.
      const again = buildLogLinesSplit(stateWith(items), 100, false, p, {}, cache, undefined, undefined, options)
      expect(again.lines).toBe(first.lines)
    }
    // Each layout really produced different rows (so the equality above was not vacuous).
    // The transcript's markdown code fence keeps its own `│` rail in either mode, so the
    // spineless assertion is on the turn grammar's own gutter (` │`, ` ├─ `, ` ╰─ `).
    expect(rendered['spineless rail']).not.toEqual(rendered['default'])
    expect(rendered['spineless rail'].some(line => /^ [├╰│]/.test(line))).toBe(false)
    expect(rendered['default'].some(line => line.startsWith(' ├─ '))).toBe(true)
    expect(rendered['compact banner'].length).toBeLessThan(rendered['default'].length)
    expect(rendered['hidden banner'].length).toBeLessThan(rendered['compact banner'].length)
    expect(rendered['compact density'].length).toBeLessThan(rendered['default'].length)

    // Switching back to a previously used layout re-renders (the cache holds the last one).
    const back = buildLogLinesSplit(state, 100, false, p, {}, cache, undefined, undefined, {})
    expect(textOf(back.lines)).toEqual(rendered['default'])
    expect(back.lines).not.toBe(buildLogLinesSplit(state, 100, false, p, {}, undefined, undefined, undefined, {}).lines)
  })

  it('keeps a 2 000-turn transcript far below the tick budget once cached', () => {
    const { items, nextId } = transcript(2000)
    const best = (run: () => void): number => {
      let fastest = Number.POSITIVE_INFINITY
      for (let attempt = 0; attempt < 3; attempt += 1) {
        const started = performance.now()
        run()
        fastest = Math.min(fastest, performance.now() - started)
      }
      return fastest
    }
    const cold = best(() => { buildLogLines(stateWith(items), 100, false, p) })
    expect(cold).toBeGreaterThan(0)

    const cache = createLogRenderCache()
    buildLogLines(stateWith(items), 100, false, p, {}, cache)
    const tick = best(() => { buildLogLines(stateWith(items), 100, false, p, {}, cache) })
    // Only the clock changed: the memo answers on an identity check, so a tick is microseconds
    // against a cold render of seconds. CI scheduling noise is the only thing that can push a
    // sub-millisecond identity hit over its ceiling, so the budget widens there and nowhere else.
    expect(tick).toBeLessThan(ciBudget(1, 10))

    // Each attempt appends one more finished turn, so every one really rebuilds a
    // tail (the prefix keeps the previous turns by identity).
    let current = items
    let turn = 2000
    const append = best(() => {
      current = [...current, ...turnItems(turn, nextId + (turn - 2000) * 6)]
      turn += 1
      buildLogLines(stateWith(current), 100, false, p, {}, cache)
    })
    // Re-rendering the tail (and the prefix check) is a fraction of the full render.
    expect(append).toBeLessThan(Math.max(4, cold / 2))
    // And well inside the 50 ms tick that drives the activity line.
    expect(append).toBeLessThan(ciBudget(40, 100))
    // The cached path still returns the right rows: the whole grown transcript, matching
    // an uncached render of the same items.
    expect(textOf(buildLogLines(stateWith(current), 100, false, p, {}, cache)))
      .toEqual(textOf(buildLogLines(stateWith(current), 100, false, p)))
    expect(textOf(buildLogLines(stateWith(current), 100, false, p, {}, cache)).length)
      .toBeGreaterThan(textOf(buildLogLines(stateWith(items), 100, false, p)).length)
  })

  it('re-renders only the open turn when worker progress changes', () => {
    const cache = createLogRenderCache()
    const { items, nextId } = transcript(3)
    const withOpen: Item[] = [
      ...items,
      { id: nextId, kind: 'user', text: 'audit the parser' },
      { id: nextId + 1, kind: 'tool-call', callId: 'w1', name: 'scout', args: '{"question":"Where is the parser?"}', startedAt: 0 },
    ]
    const progress = (round: number, command: string) => ({
      w1: {
        kind: 'scout', phase: 'tool', round, steps: [],
        roll: [{ kind: 'step' as const, text: `shell ${command}`, tool: 'shell', args: command }],
      },
    })
    const before = buildLogLines(stateWith(withOpen, { workerProgress: progress(1, 'ls') }), 100, false, p, {}, cache)
    expect(textOf(before).join('\n')).toContain(' │    ⠋ Run ls')
    // The three closed turns are the finalized prefix; the open turn (and its lane) is live.
    const prefixLines = cachedRows(cache).length
    expect(prefixLines).toBeGreaterThan(0)
    expect(prefixLines).toBeLessThan(before.length)

    // A progress event replaces `workerProgress` and leaves `items` alone: the prefix is
    // reused (the very same row objects) and only the open turn is rendered again.
    const after = buildLogLines(stateWith(withOpen, { workerProgress: progress(2, 'pnpm test') }), 100, false, p, {}, cache)
    expect(textOf(after).join('\n')).toContain(' │    ⠋ Run pnpm test')
    for (let index = 0; index < prefixLines; index += 1) expect(after[index]).toBe(before[index])
    expect(textOf(after)).toEqual(textOf(buildLogLines(stateWith(withOpen, { workerProgress: progress(2, 'pnpm test') }), 100, false, p)))
  })

  it('re-renders the prefix when a still-running lane sits inside it', () => {
    const cache = createLogRenderCache()
    const { items, nextId } = transcript(1)
    // A worker call with no result yet, closed off by a turn receipt: the prefix holds a
    // lane that reads live progress, so a progress change cannot reuse it.
    const withRunning: Item[] = [
      ...items,
      { id: nextId, kind: 'tool-call', callId: 'w1', name: 'scout', args: '{"question":"Where is the parser?"}', startedAt: 0 },
      { id: nextId + 1, kind: 'turn-end', outcome: 'completed', durationMs: 10 },
    ]
    const progress = (command: string) => ({
      w1: {
        kind: 'scout', phase: 'tool', round: 1, steps: [],
        roll: [{ kind: 'step' as const, text: `shell ${command}`, tool: 'shell', args: command }],
      },
    })
    const first = textOf(buildLogLines(stateWith(withRunning, { workerProgress: progress('ls') }), 100, false, p, {}, cache))
    expect(first.join('\n')).toContain(' │    ⠋ Run ls')
    const second = textOf(buildLogLines(stateWith(withRunning, { workerProgress: progress('pnpm test') }), 100, false, p, {}, cache))
    expect(second.join('\n')).toContain(' │    ⠋ Run pnpm test')
    expect(second).toEqual(textOf(buildLogLines(stateWith(withRunning, { workerProgress: progress('pnpm test') }), 100, false, p)))
  })

  it('keeps a worker progress update inside the tick budget on a 2 000-turn transcript', () => {
    const { items, nextId } = transcript(2000)
    const withOpen: Item[] = [
      ...items,
      { id: nextId, kind: 'user', text: 'audit the parser' },
      { id: nextId + 1, kind: 'tool-call', callId: 'w1', name: 'scout', args: '{"question":"Where is the parser?"}', startedAt: 0 },
    ]
    const progress = (round: number) => ({
      w1: {
        kind: 'scout', phase: 'tool', round, steps: [],
        roll: [{ kind: 'step' as const, text: `shell cmd-${round}`, tool: 'shell', args: `cmd-${round}` }],
      },
    })
    const best = (run: () => void): number => {
      let fastest = Number.POSITIVE_INFINITY
      for (let attempt = 0; attempt < 3; attempt += 1) {
        const started = performance.now()
        run()
        fastest = Math.min(fastest, performance.now() - started)
      }
      return fastest
    }
    const cold = best(() => { buildLogLines(stateWith(withOpen, { workerProgress: progress(0) }), 100, false, p) })
    expect(cold).toBeGreaterThan(0)

    const cache = createLogRenderCache()
    buildLogLines(stateWith(withOpen, { workerProgress: progress(0) }), 100, false, p, {}, cache)
    let round = 1
    // Every call replaces `workerProgress` with a new object (what a progress event does)
    // while leaving the transcript alone.
    const update = best(() => {
      buildLogLines(stateWith(withOpen, { workerProgress: progress(round) }), 100, false, p, {}, cache)
      round += 1
    })
    // Only the open turn re-renders: a fraction of the full render and well inside the
    // 50 ms tick that drives the activity line.
    expect(update).toBeLessThan(Math.max(4, cold / 2))
    expect(update).toBeLessThan(ciBudget(40, 100))
  })

  it('re-renders only the animating worker lane on a clock tick, keeping settled turns memoized', () => {
    const cache = createLogRenderCache()
    const { items, nextId } = transcript(2000)
    const withOpen: Item[] = [
      ...items,
      { id: nextId, kind: 'user', text: 'audit the parser' },
      { id: nextId + 1, kind: 'tool-call', callId: 'w1', name: 'scout', args: '{"question":"Where is the parser?"}', startedAt: 0 },
    ]
    // A worker waiting on a long tool call: the worker reported the call's start, and no
    // further progress event arrives while it executes.
    const progress = {
      w1: {
        kind: 'scout', phase: 'tool', round: 1, steps: [],
        roll: [{ kind: 'step' as const, text: 'shell pnpm test', tool: 'shell', args: 'pnpm test', startedAt: 1000 }],
        toolStartedAt: 1000,
      },
    }
    const state = stateWith(withOpen, { workerProgress: progress })
    const before = buildLogLinesSplit(state, 100, false, p, {}, cache, undefined, 1000)
    const prefixLines = cachedRows(cache).length
    expect(prefixLines).toBeGreaterThan(0)
    expect(prefixLines).toBeLessThan(before.lines.length)

    // A clock-only tick with the lane still running re-renders — the cached array cannot
    // answer, because the lane's rows animate from the clock.
    const after = buildLogLinesSplit(state, 100, false, p, {}, cache, undefined, 1060)
    expect(after.lines).not.toBe(before.lines)
    // Every settled turn before the lane is reused by identity: only the tail re-renders.
    for (let index = 0; index < prefixLines; index += 1) expect(after.lines[index]).toBe(before.lines[index])
    // And the re-rendered transcript equals an uncached render at the same clock.
    expect(textOf(after.lines)).toEqual(textOf(buildLogLinesSplit(state, 100, false, p, {}, undefined, undefined, 1060).lines))

    // The lane itself visibly moves with the clock while NO progress event arrived: a tick a
    // few frames later turns the header and pending-call spinner glyphs and advances the
    // elapsed counter, so a worker waiting on a tool call never freezes (v0.5.4).
    const braille = '⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏'
    const glyphsOf = (lines: RenderedLine[]): Set<string> =>
      new Set(textOf(lines).join('').split('').filter(glyph => braille.includes(glyph)))
    const later = buildLogLinesSplit(state, 100, false, p, {}, cache, undefined, 1300)
    const beforeGlyphs = glyphsOf(before.lines.slice(prefixLines))
    const laterGlyphs = glyphsOf(later.lines.slice(prefixLines))
    expect(beforeGlyphs.size).toBeGreaterThan(0)
    expect([...beforeGlyphs].some(glyph => laterGlyphs.has(glyph))).toBe(false)
    const tailBefore = textOf(before.lines.slice(prefixLines))
    const tailLater = textOf(later.lines.slice(prefixLines))
    const laneHeader = (rows: string[]): string => rows.find(row => row.includes('Scout Where is the parser?')) ?? ''
    const pendingRun = (rows: string[]): string => rows.find(row => row.includes('Run pnpm test')) ?? ''
    // The lane header's spinner glyph turns with the clock…
    expect(laneHeader(tailLater)).not.toBe(laneHeader(tailBefore))
    // …and the pending Run row counts up from the call's own start (1000 → 0ms / 300ms).
    expect(pendingRun(tailBefore)).toContain('  0ms')
    expect(pendingRun(tailLater)).toContain('  300ms')
    // Still only the tail re-rendered: every settled row before the lane is the same object.
    for (let index = 0; index < prefixLines; index += 1) expect(later.lines[index]).toBe(before.lines[index])
  })

  it('keeps the identity fast path on a clock tick when no lane is animating', () => {
    const cache = createLogRenderCache()
    const { items } = transcript(2000)
    const first = buildLogLinesSplit(stateWith(items), 100, false, p, {}, cache, undefined, 1000)
    // Settled transcript, no running lane: the 50 ms tick hands back the very same rows.
    const tick = buildLogLinesSplit(stateWith(items), 100, false, p, {}, cache, undefined, 1060)
    expect(tick.lines).toBe(first.lines)
  })

  it('treats a running worker or subagent lane as activity that animates', () => {
    const open: Item[] = [
      { id: 1, kind: 'user', text: 'audit the parser' },
      { id: 2, kind: 'tool-call', callId: 'w1', name: 'scout', args: '{"question":"Where?"}', startedAt: 0 },
    ]
    expect(flareProfile.isActivityAnimating?.(stateWith(open))).toBe(true)
    // Once the worker's result lands the lane is settled: no animation, no tick.
    const settled = stateWith([...open, { id: 3, kind: 'tool-result', callId: 'w1', name: 'scout', status: 'ok', output: 'ok' }])
    expect(flareProfile.isActivityAnimating?.(settled)).toBe(false)
    const subagent = stateWith(
      [{ id: 1, kind: 'tool-call', callId: 's1', name: 'subagent', args: '{}', startedAt: 0 }],
      { profileExtension: dstProfile, profile: 'dst' },
    )
    expect(dstProfile.isActivityAnimating?.(subagent)).toBe(true)
    // Profile isolation: neither profile animates on the other's lane tool.
    expect(flareProfile.isActivityAnimating?.(subagent)).toBe(false)
    expect(dstProfile.isActivityAnimating?.(stateWith(open))).toBe(false)
  })

  it('reports the same live-tail split for a consumed tool-result after turn-end, cached or not (audit M1)', () => {
    // A cancelled turn whose shell result lands after its receipt. The result is consumed by
    // the group whose rows sit inside the finalized prefix, so the live tail starts at the
    // group's first row — whether or not that prefix is reused from the cache.
    const lateItems: Item[] = [
      { id: 1, kind: 'user', text: 'run slow' },
      { id: 2, kind: 'tool-call', callId: 'late', name: 'bash', args: JSON.stringify({ command: 'sleep 10' }), startedAt: 0 },
      { id: 3, kind: 'turn-end', outcome: 'aborted' },
      { id: 4, kind: 'tool-result', callId: 'late', name: 'bash', status: 'error', output: 'killed' },
    ]
    const cache = createLogRenderCache()
    // First render builds and caches the prefix up to the receipt.
    buildLogLinesSplit(stateWith(lateItems), 80, false, p, {}, cache, flareProfile, 100, { includeStreaming: true })
    expect(cache.units?.length ?? 0).toBeGreaterThan(0)

    const withDraft = stateWith(lateItems, { draft: { attemptId: 'd1', reasoning: '', text: 'after', startedAt: 200 } })
    expect(mutableTailStart(withDraft)).toBe(3)
    const uncached = buildLogLinesSplit(withDraft, 80, false, p, undefined, undefined, flareProfile, 200, { includeStreaming: true })
    const cached = buildLogLinesSplit(withDraft, 80, false, p, {}, cache, flareProfile, 200, { includeStreaming: true })

    // The consumed result's group starts at line 1; the cached prefix reuse must not point
    // past the receipt instead.
    expect(uncached.liveStart).toBe(1)
    expect(cached.liveStart).toBe(1)
    expect(cached.liveStart).toBe(uncached.liveStart)
    expect(textOf(cached.lines)).toEqual(textOf(uncached.lines))
    // The prefix rows are still the very same objects on the second render.
    const prefixRows = cachedRows(cache)
    expect(prefixRows.length).toBeGreaterThan(0)
    for (let index = 0; index < prefixRows.length; index += 1) {
      expect(cached.lines[index]).toBe(prefixRows[index])
    }
  })
})

describe('live-tail split (audit B8)', () => {
  it('commits everything once the transcript is final', () => {
    const { items } = transcript(2)
    const state = stateWith(items)
    expect(mutableTailStart(state)).toBe(items.length)
    const split = buildLogLinesSplit(state, 100, false, p)
    expect(split.liveStart).toBe(split.lines.length)
  })

  it('holds a running tool call and its whole group back from the committed prefix', () => {
    const { items, nextId } = transcript(1)
    const running: Item[] = [
      { id: nextId, kind: 'user', text: 'run the tests' },
      { id: nextId + 1, kind: 'tool-call', callId: 'c2', name: 'bash', args: JSON.stringify({ command: 'pnpm test' }), startedAt: 0 },
      { id: nextId + 2, kind: 'tool-call', callId: 'c3', name: 'bash', args: JSON.stringify({ command: 'ls' }), startedAt: 0 },
    ]
    const state = stateWith([...items, ...running])
    const split = buildLogLinesSplit(state, 100, false, p)
    const committed = textOf(split.lines.slice(0, split.liveStart))
    // The committed rows are exactly what the transcript before the running group renders to.
    expect(committed).toEqual(textOf(buildLogLines(stateWith([...items, running[0]!]), 100, false, p)))
    // Both calls of the group are live — the group renders as one block.
    expect(mutableTailStart(state)).toBe(items.length + 1)
    expect(textOf(split.lines.slice(split.liveStart)).join('\n')).toContain('running 1 shell command')
  })

  it('holds back a trailing group even after its result lands, until something closes it', () => {
    const { items, nextId } = transcript(1)
    const closed: Item[] = [
      { id: nextId, kind: 'user', text: 'run the tests' },
      { id: nextId + 1, kind: 'tool-call', callId: 'c2', name: 'bash', args: JSON.stringify({ command: 'pnpm test' }), startedAt: 0 },
      { id: nextId + 2, kind: 'tool-result', callId: 'c2', name: 'bash', status: 'ok', output: 'ok' },
    ]
    const trailing = stateWith([...items, ...closed])
    expect(mutableTailStart(trailing)).toBe(items.length + 1)
    // The reply closes the group, so the whole turn is final.
    const settled = stateWith([...items, ...closed, { id: nextId + 3, kind: 'assistant', text: 'all green' }])
    expect(mutableTailStart(settled)).toBe(settled.items.length)
    const split = buildLogLinesSplit(settled, 100, false, p)
    expect(split.liveStart).toBe(split.lines.length)
  })

  it('keeps a running /btw card live, and commits it once it settles', () => {
    const { items, nextId } = transcript(1)
    const running = stateWith([...items, { id: nextId, kind: 'btw', btwId: 'btw-1', question: 'where?', status: 'running', steps: ['read a.ts'], startedAt: 0 }])
    expect(mutableTailStart(running)).toBe(items.length)
    const liveSplit = buildLogLinesSplit(running, 100, false, p)
    expect(liveSplit.liveStart).toBeLessThan(liveSplit.lines.length)
    expect(textOf(liveSplit.lines.slice(liveSplit.liveStart)).join('\n')).toContain('◇ btw · where?')

    const settled = stateWith([...items, { id: nextId, kind: 'btw', btwId: 'btw-1', question: 'where?', status: 'done', steps: [], startedAt: 0, output: 'success: true\nSummary: in a.ts' }])
    expect(mutableTailStart(settled)).toBe(settled.items.length)
    expect(buildLogLinesSplit(settled, 100, false, p).liveStart).toBe(buildLogLines(settled, 100, false, p).length)
  })

  it('reports the same split with a cache, including when the split sits inside the reused prefix', () => {
    const cache = createLogRenderCache()
    const { items, nextId } = transcript(1)
    // A /btw card starts between turns and is still running when the next turn closes.
    const withBtw: Item[] = [
      ...items,
      { id: nextId, kind: 'btw', btwId: 'btw-1', question: 'where?', status: 'running', steps: ['read a.ts'], startedAt: 0 },
      ...turnItems(9, nextId + 1),
    ]
    const cached = buildLogLinesSplit(stateWith(withBtw), 100, false, p, {}, cache)
    const uncached = buildLogLinesSplit(stateWith(withBtw), 100, false, p)
    expect(cached.liveStart).toBe(uncached.liveStart)
    expect(cached.liveStart).toBeLessThan(cached.lines.length)
    expect(textOf(cached.lines)).toEqual(textOf(uncached.lines))

    // Once the card settles, the split moves to the end — still matching the uncached render.
    const settled: Item[] = withBtw.map(item => item.kind === 'btw' ? { ...item, status: 'done' as const, steps: [], output: 'success: true\nSummary: in a.ts' } : item)
    const after = buildLogLinesSplit(stateWith(settled), 100, false, p, {}, cache)
    expect(after.liveStart).toBe(buildLogLinesSplit(stateWith(settled), 100, false, p).liveStart)
    expect(after.liveStart).toBe(after.lines.length)
  })

  it('reuses the 2,000-turn prefix by identity across streaming deltas and live-reasoning clock ticks', () => {
    const cache = createLogRenderCache()
    const { items, nextId } = transcript(2000)
    const withOpen: Item[] = [
      ...items,
      { id: nextId, kind: 'user', text: 'stream it' },
      { id: nextId + 1, kind: 'tool-call', callId: 's9', name: 'scout', args: '{"question":"Where is the parser?"}', startedAt: 0 },
      { id: nextId + 2, kind: 'tool-result', callId: 's9', name: 'scout', status: 'ok', output: 'success: true\nSummary: done' },
    ]
    const opts = { includeStreaming: true }
    const first = buildLogLinesSplit(stateWith(withOpen, { live: { reasoning: 'hmm', text: 'partial', tools: {} } }), 100, false, p, {}, cache, undefined, 1000, opts)
    const prefixLines = cachedRows(cache).length
    expect(prefixLines).toBeGreaterThan(0)
    expect(prefixLines).toBeLessThan(first.lines.length)

    // A streaming delta re-renders only the tail; every settled row before it is the very
    // same `RenderedLine` object (`sanitizeRowCached` keeps its WeakMap hits).
    const grown = buildLogLinesSplit(stateWith(withOpen, { live: { reasoning: 'hmm', text: 'partial answer with more', tools: {} } }), 100, false, p, {}, cache, undefined, 1000, opts)
    expect(grown.lines).not.toBe(first.lines)
    for (let index = 0; index < prefixLines; index += 1) expect(grown.lines[index]).toBe(first.lines[index])

    // A clock tick while live reasoning streams re-renders the tail (the spinner turns) and
    // still keeps the whole settled prefix by identity.
    const tick = buildLogLinesSplit(stateWith(withOpen, { live: { reasoning: 'hmm', text: 'partial', tools: {} } }), 100, false, p, {}, cache, undefined, 1200, opts)
    expect(tick.lines).not.toBe(first.lines)
    for (let index = 0; index < prefixLines; index += 1) expect(tick.lines[index]).toBe(first.lines[index])
    expect(textOf(tick.lines.slice(prefixLines))).not.toEqual(textOf(first.lines.slice(prefixLines)))

    // The trunk draft streams through the same tail and the same prefix reuse.
    const draftState = stateWith(withOpen, { draft: { attemptId: 't1', text: 'draft text', reasoning: '', startedAt: 1000 } })
    const draft = buildLogLinesSplit(draftState, 100, false, p, {}, cache, undefined, 1200, opts)
    for (let index = 0; index < prefixLines; index += 1) expect(draft.lines[index]).toBe(first.lines[index])
    expect(textOf(draft.lines)).toEqual(textOf(buildLogLinesSplit(draftState, 100, false, p, {}, undefined, undefined, 1200, opts).lines))

    // Idle again: with no streaming text and no animating lane the clock tick answers on
    // the identity fast path with the very same array.
    const settled = buildLogLinesSplit(stateWith(withOpen), 100, false, p, {}, cache, undefined, 1300, opts)
    const idleTick = buildLogLinesSplit(stateWith(withOpen), 100, false, p, {}, cache, undefined, 1360, opts)
    expect(idleTick.lines).toBe(settled.lines)
  })
})

describe('per-turn render cache (v0.5.6 Phase 1)', () => {
  /**
   * A transcript of `turns` turns with turn `workerTurn` carrying a finished Flare worker
   * lane (scout call + recorded result) instead of the plain bash call.
   */
  function mixedTranscript(turns: number, workerTurn: number, id = 2): { items: Item[]; nextId: number } {
    const items: Item[] = [{ id: 1, kind: 'banner', profile: 'flare', dshProfile: 'flare', model: 'local-model', provider: 'flare', cwd: '/tmp/x', version: '0.1.0' }]
    let next = id
    for (let turn = 0; turn < turns; turn += 1) {
      const built = turnItems(turn, next)
      if (turn === workerTurn) {
        built.splice(2, 2,
          { id: next + 2, kind: 'tool-call', callId: `w${turn}`, name: 'scout', args: JSON.stringify({ question: 'where is it?' }), startedAt: 0 },
          { id: next + 3, kind: 'tool-result', callId: `w${turn}`, name: 'scout', status: 'ok', output: 'success: true\nSummary: done\n' },
        )
      }
      items.push(...built)
      next += 6
    }
    return { items, nextId: next }
  }

  /** The first line of each cached unit in a flat row list. */
  function unitOffsets(cache: LogRenderCache): number[] {
    const offsets: number[] = []
    let line = 0
    for (const unit of cache.units ?? []) {
      offsets.push(line)
      line += unit?.lines.length ?? 0
    }
    return offsets
  }

  it('re-renders only the toggled turn at the top, middle or bottom and reuses every untouched turn by identity', () => {
    const { items } = mixedTranscript(5, 2)
    const user = (turn: number): number => 2 + turn * 6
    const cases: Array<{ name: string; unit: number; folds: FoldOverrides }> = [
      { name: 'reasoning fold at the top', unit: 0, folds: { reasoning: new Map([[user(0) + 1, true]]) } },
      { name: 'reasoning fold in the middle', unit: 2, folds: { reasoning: new Map([[user(2) + 1, true]]) } },
      { name: 'reasoning fold at the bottom', unit: 4, folds: { reasoning: new Map([[user(4) + 1, true]]) } },
      { name: 'tool-group fold at the top', unit: 0, folds: { tools: new Map([['c0', true]]) } },
      { name: 'tool-group fold at the bottom', unit: 4, folds: { tools: new Map([['c4', true]]) } },
      { name: 'worker lane fold in the middle', unit: 2, folds: { tools: new Map([['w2', true]]) } },
      { name: 'turn fold in the middle', unit: 2, folds: { turns: new Map([[user(2), false]]) } },
      { name: 'turn fold at the bottom', unit: 4, folds: { turns: new Map([[user(4), false]]) } },
    ]
    for (const { name, unit, folds } of cases) {
      const cache = createLogRenderCache()
      const baseline = buildLogLinesSplit(stateWith(items), 100, false, p, {}, cache)
      const beforeUnits = cache.units ?? []
      expect(beforeUnits.length, name).toBe(5)

      const after = buildLogLinesSplit(stateWith(items), 100, false, p, folds, cache)
      const afterUnits = cache.units ?? []
      const uncached = buildLogLinesSplit(stateWith(items), 100, false, p, folds)

      // Exact cached-vs-uncached parity on rows, the live-tail split and the turn offsets.
      expect({ name, lines: textOf(after.lines) }).toEqual({ name, lines: textOf(uncached.lines) })
      expect(after.liveStart, name).toBe(uncached.liveStart)
      expect(after.turnOffsets, name).toEqual(uncached.turnOffsets)

      // Only the toggled turn re-rendered; every other turn is the very same cached unit and
      // its rows are the very same `RenderedLine` objects (so `sanitizeRowCached` keeps its
      // WeakMap hits), shifted only by the line count of the turns before them.
      expect(afterUnits.length, name).toBe(beforeUnits.length)
      const beforeOffsets = unitOffsets({ units: beforeUnits } as LogRenderCache)
      const afterOffsets = unitOffsets(cache)
      for (let index = 0; index < beforeUnits.length; index += 1) {
        if (index === unit) {
          expect(afterUnits[index], `${name}: toggled turn re-rendered`).not.toBe(beforeUnits[index])
          expect(textOf(afterUnits[index]!.lines), `${name}: toggled turn changed`).not.toEqual(textOf(beforeUnits[index]!.lines))
          continue
        }
        expect(afterUnits[index], `${name}: untouched turn ${index}`).toBe(beforeUnits[index])
        for (let row = 0; row < beforeUnits[index]!.lines.length; row += 1) {
          expect(after.lines[afterOffsets[index]! + row], `${name}: row ${row} of turn ${index}`)
            .toBe(afterUnits[index]!.lines[row])
          expect(after.lines[afterOffsets[index]! + row], `${name}: row object of turn ${index}`)
            .toBe(beforeUnits[index]!.lines[row])
        }
      }
      // Untouched turns that came before the toggled one sit at the same absolute lines.
      for (let index = 0; index < unit; index += 1) {
        expect(afterOffsets[index], `${name}: offset of turn ${index}`).toBe(beforeOffsets[index])
      }
    }
  })

  it('keeps parity and untouched-turn identity with a late tool-result after turn-end and Flare worker lanes', () => {
    const { items, nextId } = mixedTranscript(4, 1)
    const late: Item[] = [
      ...items,
      { id: nextId, kind: 'user', text: 'run slow' },
      { id: nextId + 1, kind: 'tool-call', callId: 'late', name: 'bash', args: JSON.stringify({ command: 'sleep 10' }), startedAt: 0 },
      { id: nextId + 2, kind: 'turn-end', outcome: 'aborted' },
      { id: nextId + 3, kind: 'tool-result', callId: 'late', name: 'bash', status: 'error', output: 'killed' },
    ]
    const draftState = stateWith(late, { draft: { attemptId: 't1', reasoning: '', text: 'after', startedAt: 200 } })
    const opts = { includeStreaming: true }
    const cache = createLogRenderCache()
    // Cold render: every closed turn (the Flare worker lane included) is cached, and the
    // streaming draft sits in the live tail behind the late result.
    const before = buildLogLinesSplit(draftState, 100, false, p, {}, cache, undefined, 200, opts)
    const beforeUnits = cache.units ?? []
    expect(beforeUnits.length).toBe(5)

    // Toggling the worker lane's fold re-renders only turn 1; the late-result turn (which
    // consumed its open call's rows) and the other settled turns stay by identity, and the
    // live-tail split still names the group's first row (audit M1).
    const folds: FoldOverrides = { tools: new Map([['w1', true]]) }
    const after = buildLogLinesSplit(draftState, 100, false, p, folds, cache, undefined, 200, opts)
    const uncached = buildLogLinesSplit(draftState, 100, false, p, folds, undefined, undefined, 200, opts)
    expect(textOf(after.lines)).toEqual(textOf(uncached.lines))
    expect(after.liveStart).toBe(uncached.liveStart)
    expect(after.turnOffsets).toEqual(uncached.turnOffsets)
    expect(after.liveStart).toBeLessThan(after.lines.length)
    const afterUnits = cache.units ?? []
    expect(afterUnits.length).toBe(beforeUnits.length)
    for (let index = 0; index < beforeUnits.length; index += 1) {
      if (index === 1) expect(afterUnits[index]).not.toBe(beforeUnits[index])
      else expect(afterUnits[index], `turn ${index}`).toBe(beforeUnits[index])
    }
    // The streaming draft still produced new rows at the very end of the transcript.
    expect(after.lines.length).toBeGreaterThan(before.lines.length)
  })
})

describe('per-turn cache with a live item inside a reused turn (goblin audit HIGH #1, LOW #2)', () => {
  /**
   * Turn 0 of a one-turn transcript with `live` inserted just before its turn-end receipt:
   * the card or call is still live, but the turn closes with nothing streaming (no reasoning
   * or assistant after it), so the whole turn is cached with `liveItem` inside it.
   */
  function turnZeroWithLive(live: Item): { items: Item[]; nextId: number } {
    const base = transcript(1)
    const receipt = base.items[base.items.length - 1]!
    return { items: [...base.items.slice(0, -1), live, receipt], nextId: base.nextId }
  }

  /** Cached and uncached renders must agree on every row and on where the live tail begins. */
  function expectSplitParity(state: SessionState, cache: LogRenderCache, folds: FoldOverrides = {}): {
    cached: ReturnType<typeof buildLogLinesSplit>
    uncached: ReturnType<typeof buildLogLinesSplit>
  } {
    const cached = buildLogLinesSplit(state, 100, false, p, folds, cache, flareProfile)
    const uncached = buildLogLinesSplit(state, 100, false, p, folds, undefined, flareProfile)
    expect(textOf(cached.lines)).toEqual(textOf(uncached.lines))
    expect(cached.liveStart).toBe(uncached.liveStart)
    expect(cached.turnOffsets).toEqual(uncached.turnOffsets)
    return { cached, uncached }
  }

  it('keeps the /btw card live when Turn 0 is reused as Turn 1 is appended', () => {
    const btw: Item = { id: 900, kind: 'btw', btwId: 'btw-1', question: 'why?', status: 'running', steps: ['read a.ts'], startedAt: 0 }
    const { items, nextId } = turnZeroWithLive(btw)
    const cache = createLogRenderCache()
    buildLogLinesSplit(stateWith(items), 100, false, p, {}, cache, flareProfile)
    const beforeUnits = cache.units ?? []
    expect(beforeUnits.length).toBe(1)
    expect(beforeUnits[0], 'the turn closes with the card still live, so it is cached').toBeDefined()

    // Turn 1's user prompt lands while the /btw card still runs: Turn 0 is served from cache.
    const appended: Item[] = [...items, { id: nextId, kind: 'user', text: 'next question' }]
    const { cached } = expectSplitParity(stateWith(appended), cache)
    expect(cache.units?.[0]).toBe(beforeUnits[0])
    expect(cached.liveStart).toBeLessThan(cached.lines.length)
    expect(textOf(cached.lines.slice(cached.liveStart)).join('\n')).toContain('◇ btw · why?')
  })

  it('keeps a running !shell card live when a later turn is folded', () => {
    const base = transcript(2)
    const receipt = base.items[6]! // turn 0's turn-end
    const shell: Item = { id: 900, kind: 'shell', command: 'sleep 30', cwd: '/tmp/x', status: 'running', output: '', startedAt: 0 }
    const items: Item[] = [...base.items.slice(0, 6), shell, receipt, ...base.items.slice(7)]
    const cache = createLogRenderCache()
    buildLogLinesSplit(stateWith(items), 100, false, p, {}, cache, flareProfile)
    expect(cache.units?.[0]).toBeDefined()

    // Folding Turn 1 re-renders that turn only; Turn 0 is reused with its live shell card.
    const { cached } = expectSplitParity(stateWith(items), cache, { turns: new Map([[8, false]]) })
    expect(cached.liveStart).toBeLessThan(cached.lines.length)
    expect(textOf(cached.lines.slice(cached.liveStart)).join('\n')).toContain('sleep 30')
  })

  it('keeps an open tool call live when a later turn is folded', () => {
    const base = transcript(2)
    const receipt = base.items[6]! // turn 0's turn-end
    const openCall: Item = { id: 900, kind: 'tool-call', callId: 'open-1', name: 'bash', args: JSON.stringify({ command: 'sleep 9' }), startedAt: 0 }
    const items: Item[] = [...base.items.slice(0, 6), openCall, receipt, ...base.items.slice(7)]
    const cache = createLogRenderCache()
    buildLogLinesSplit(stateWith(items), 100, false, p, {}, cache, flareProfile)
    expect(cache.units?.[0]).toBeDefined()

    const { cached } = expectSplitParity(stateWith(items), cache, { turns: new Map([[8, false]]) })
    expect(cached.liveStart).toBeLessThan(cached.lines.length)
    expect(textOf(cached.lines.slice(cached.liveStart)).join('\n')).toContain('Running 1 shell command')
  })

  it('keeps a later turn live item exact when its consumed tool-result came from an earlier reused turn', () => {
    // Turn 0's call is answered inside Turn 1 (a result after the receipt, audit M1), and
    // Turn 1 also holds the live item: a running `!shell` card after the result. Both turns
    // are cached; reusing them for the next appended prompt must keep the cross-turn
    // consumed result and the live-tail split identical to an uncached render.
    const banner: Item = { id: 1, kind: 'banner', profile: 'flare', dshProfile: 'flare', model: 'local-model', provider: 'flare', cwd: '/tmp/x', version: '0.1.0' }
    const items: Item[] = [
      banner,
      { id: 2, kind: 'user', text: 'run slow thing' },
      { id: 3, kind: 'tool-call', callId: 'late-x', name: 'bash', args: JSON.stringify({ command: 'sleep 5' }), startedAt: 0 },
      { id: 4, kind: 'turn-end', outcome: 'aborted' },
      { id: 5, kind: 'user', text: 'next' },
      { id: 6, kind: 'tool-result', callId: 'late-x', name: 'bash', status: 'error', output: 'killed' },
      { id: 7, kind: 'shell', command: 'echo hi', cwd: '/tmp/x', status: 'running', output: '', startedAt: 0 },
      { id: 8, kind: 'turn-end', outcome: 'completed', durationMs: 10 },
    ]
    const cache = createLogRenderCache()
    buildLogLinesSplit(stateWith(items), 100, false, p, {}, cache, flareProfile)
    const beforeUnits = cache.units ?? []
    expect(beforeUnits.length).toBe(2)
    expect(beforeUnits[0]).toBeDefined()
    expect(beforeUnits[1]).toBeDefined()

    // The next prompt lands while the shell card still runs: both turns are served from cache.
    const appended: Item[] = [...items, { id: 9, kind: 'user', text: 'another question' }]
    const { cached } = expectSplitParity(stateWith(appended), cache)
    expect(cache.units?.[0]).toBe(beforeUnits[0])
    expect(cache.units?.[1]).toBe(beforeUnits[1])
    expect(cached.liveStart).toBeLessThan(cached.lines.length)
    expect(textOf(cached.lines.slice(cached.liveStart)).join('\n')).toContain('echo hi')
  })

  it('keeps a pending prompt echo live when a later turn is folded', () => {
    const base = transcript(1)
    const echo: Item = { id: 900, kind: 'user', text: 'echoed prompt' }
    const echoReceipt: Item = { id: 901, kind: 'turn-end', outcome: 'completed', durationMs: 10 }
    const turn2 = turnItems(2, 910)
    const items: Item[] = [...base.items, echo, echoReceipt, ...turn2]
    const state = stateWith(items, { pendingEchoIds: [900] })
    const cache = createLogRenderCache()
    buildLogLinesSplit(state, 100, false, p, {}, cache, flareProfile)
    const beforeUnits = cache.units ?? []
    expect(beforeUnits.length).toBe(3)
    expect(beforeUnits[1], 'the pending echo turn is cached with its live item inside').toBeDefined()

    // Folding Turn 2 re-renders that turn; the echo turn is reused and its row is the split.
    const { cached } = expectSplitParity(state, cache, { turns: new Map([[910, false]]) })
    expect(cached.liveStart).toBeLessThan(cached.lines.length)
    expect(textOf(cached.lines.slice(cached.liveStart)).join('\n')).toContain('echoed prompt')
  })

  it('keeps later turns aligned with their own cache slot after an uncached turn (audit LOW #2)', () => {
    const base = transcript(1)
    const shell: Item = { id: 900, kind: 'shell', command: 'sleep 30', cwd: '/tmp/x', status: 'running', output: '', startedAt: 0 }
    // Turn 1 holds a running shell with an assistant reply after it: streaming rows inside
    // the live tail, so the turn is not cacheable (`finalUnit = false`).
    const turn1: Item[] = [
      { id: 901, kind: 'user', text: 'Turn one prompt' },
      shell,
      { id: 902, kind: 'assistant', text: 'still going' },
      { id: 903, kind: 'turn-end', outcome: 'completed', durationMs: 10 },
    ]
    // Turn 2 is an ordinary closed turn (reasoning, a shell call, an assistant reply): it is
    // cacheable at its own ordinal even though the live item sits in Turn 1.
    const items: Item[] = [...base.items, ...turn1, ...turnItems(2, 910)]
    const cache = createLogRenderCache()
    buildLogLinesSplit(stateWith(items), 100, false, p, {}, cache, flareProfile)
    const beforeUnits = cache.units ?? []
    // Turn 1 is a placeholder slot, not a dropped entry: Turn 2 sits at index 2 either way.
    expect(beforeUnits.length).toBe(3)
    expect(beforeUnits[1]).toBeUndefined()
    expect(beforeUnits[2], 'Turn 2 is cached at its own ordinal').toBeDefined()

    // Toggling a fold in Turn 0 forces a fresh render past the identity fast path; Turn 2
    // must still hit its cache slot and reuse its RenderedLine objects by identity.
    const { cached } = expectSplitParity(stateWith(items), cache, { reasoning: new Map([[3, true]]) })
    const afterUnits = cache.units ?? []
    expect(afterUnits.length).toBe(3)
    expect(afterUnits[1]).toBeUndefined()
    expect(afterUnits[2], 'Turn 2 is reused from its own slot').toBe(beforeUnits[2])
    const turn2Rows = beforeUnits[2]!.lines
    const start = cached.lines.indexOf(turn2Rows[0]!)
    expect(start, 'Turn 2 rows are in the render').toBeGreaterThanOrEqual(0)
    for (let row = 0; row < turn2Rows.length; row += 1) {
      expect(cached.lines[start + row], `Turn 2 row ${row}`).toBe(turn2Rows[row])
    }
  })
})
