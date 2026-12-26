import { describe, expect, it } from 'vitest'
import { applyRail, computeRail, railColumns, railEligible, RAIL_WIDTH, type RailCell, type RailTurn } from '../src/ui/rail.js'
import { cellWidth, plain, sanitizeRow, type RenderedLine, type Span } from '../src/ui/lines.js'
import { safeRows } from '../src/ui/App.js'

const turnsAt = (...lines: number[]): RailTurn[] => lines.map(line => ({ line }))

function cellTexts(cells: readonly RailCell[]): string[] {
  return cells.map(cell => cell.text)
}

describe('railEligible', () => {
  const base = { turnCount: 2, width: 80, viewportHeight: 10, contentHeight: 40 }

  it('accepts a wide terminal, several turns and a transcript that scrolls', () => {
    expect(railEligible(base)).toBe(true)
  })

  it('refuses a narrow terminal', () => {
    expect(railEligible({ ...base, width: 59 })).toBe(false)
    expect(railEligible({ ...base, width: 60 })).toBe(true)
  })

  it('refuses a one-turn session', () => {
    expect(railEligible({ ...base, turnCount: 1 })).toBe(false)
    expect(railEligible({ ...base, turnCount: 0 })).toBe(false)
  })

  it('never draws a rail when the timelineRail knob is off', () => {
    expect(railEligible({ ...base, timelineRail: 'off' })).toBe(false)
    expect(railEligible({ ...base, timelineRail: 'auto' })).toBe(true)
  })

  it('reclaims the two rail columns when timelineRail is off or the mode is not fullscreen', () => {
    expect(railColumns(120, true, 'auto')).toBe(RAIL_WIDTH)
    expect(railColumns(120, true, 'off')).toBe(0)
    expect(railColumns(120, false, 'auto')).toBe(0)
    expect(railColumns(59, true, 'auto')).toBe(0)
    // A missing mode keeps the `auto` default.
    expect(railColumns(60, true)).toBe(RAIL_WIDTH)
  })

  it('refuses a viewport too short for chevrons and a tick', () => {
    expect(railEligible({ ...base, viewportHeight: 2 })).toBe(false)
    expect(railEligible({ ...base, viewportHeight: 3 })).toBe(true)
  })

  it('refuses a transcript that already fits the viewport', () => {
    expect(railEligible({ ...base, contentHeight: base.viewportHeight })).toBe(false)
    expect(railEligible({ ...base, contentHeight: base.viewportHeight + 1 })).toBe(true)
  })
})

describe('computeRail', () => {
  it('draws a chevron at each end and marks the turn the viewport top sits in', () => {
    const rail = computeRail(turnsAt(0, 10, 20), 10, 5, 100)
    expect(rail.cells).toHaveLength(5)
    expect(cellTexts(rail.cells)).toEqual([' ▴', ' ─', '━━', ' ─', ' ▾'])
    // The active tick is the accent one; the rest is rule-coloured chrome.
    expect(rail.cells[2]?.color).toBe('accent')
    expect(rail.cells[1]?.color).toBe('rule')
    // Every tick jumps to the turn it represents.
    expect(rail.cells.slice(1, 4).map(cell => cell.targetLine)).toEqual([0, 10, 20])
  })

  it('targets the nearest turn strictly above the viewport on the top chevron', () => {
    const rail = computeRail(turnsAt(0, 10, 20), 10, 5, 100)
    // 0 is the only turn above row 10.
    expect(rail.cells[0]?.targetLine).toBe(0)
    // At the very top there is no turn above: the chevron does nothing.
    expect(computeRail(turnsAt(0, 10, 20), 0, 5, 100).cells[0]?.targetLine).toBeUndefined()
  })

  it('targets the next turn on the bottom chevron, and the tail when there is none', () => {
    const rail = computeRail(turnsAt(0, 10, 20), 10, 5, 100)
    expect(rail.cells[4]?.targetLine).toBe(20)
    // At the bottom (maxTop 95 > last turn 90) there is no turn below: the tail.
    expect(computeRail(turnsAt(0, 40, 90), 95, 5, 95).cells[4]?.targetLine).toBe('tail')
  })

  it('slides the window around the active turn when there are more turns than rows', () => {
    const turns = turnsAt(0, 10, 20, 30, 40, 50, 60, 70, 80, 90)
    const rail = computeRail(turns, 70, 5, 100)
    // Rows 60, 70, 80: the active one stays in the middle.
    expect(rail.cells.slice(1, 4).map(cell => cell.targetLine)).toEqual([60, 70, 80])
    expect(cellTexts(rail.cells)).toEqual([' ▴', ' ─', '━━', ' ─', ' ▾'])
  })

  it('pins the window to the tail when the viewport is at the bottom', () => {
    const turns = turnsAt(0, 10, 20, 30, 40, 50, 60, 70, 80, 90)
    const rail = computeRail(turns, 95, 5, 95)
    expect(rail.cells.slice(1, 4).map(cell => cell.targetLine)).toEqual([70, 80, 90])
    // The newest turn is the active one: it is what the tail shows.
    expect(cellTexts(rail.cells)[3]).toBe('━━')
    expect(rail.cells[4]?.targetLine).toBe('tail')
  })

  it('works with the minimum three rows (one tick between the chevrons)', () => {
    const rail = computeRail(turnsAt(0, 10), 0, 3, 50)
    expect(rail.cells).toHaveLength(3)
    expect(cellTexts(rail.cells)).toEqual([' ▴', '━━', ' ▾'])
    expect(rail.cells[1]?.targetLine).toBe(0)
    expect(rail.cells[2]?.targetLine).toBe(10)
  })

  it('renders blank cells when there is nothing to show', () => {
    expect(cellTexts(computeRail([], 0, 5, 10).cells)).toEqual(['  ', '  ', '  ', '  ', '  '])
    expect(cellTexts(computeRail(turnsAt(0, 10), 0, 2, 10).cells)).toEqual(['  ', '  '])
    for (const cell of computeRail([], 0, 5, 10).cells) expect(cell.targetLine).toBeUndefined()
  })

  it('leaves empty rows blank in the gap past the last turn', () => {
    // Two turns across three inner rows: the spare row is blank and unclickable.
    const rail = computeRail(turnsAt(0, 10), 0, 5, 100)
    expect(rail.cells.slice(1, 4).map(cell => cell.text)).toEqual(['━━', ' ─', '  '])
    expect(rail.cells[3]?.targetLine).toBeUndefined()
  })
})

describe('applyRail', () => {
  const line = (text: string, extra: Partial<RenderedLine> = {}): RenderedLine => ({ spans: [{ text }], ...extra })

  it('pads every row to the content width and appends the 2-cell rail cell', () => {
    const rail = computeRail(turnsAt(0, 10), 0, 3, 50)
    const out = applyRail([line('hello'), line('world!')], rail, 10)
    expect(out).toHaveLength(3)
    for (const row of out) expect(cellWidth(plain(row.spans))).toBe(10 + RAIL_WIDTH)
    expect(plain(out[0]?.spans ?? [])).toBe('hello      ▴')
    expect(plain(out[1]?.spans ?? [])).toBe('world!    ━━')
    expect(plain(out[2]?.spans ?? [])).toBe(`${' '.repeat(10)} ▾`)
  })

  it('clamps a row that is wider than the content column instead of overflowing', () => {
    const rail = computeRail(turnsAt(0, 10), 0, 3, 50)
    const long = line('x'.repeat(40))
    const out = applyRail([long], rail, 10)
    for (const row of out) expect(cellWidth(plain(row.spans))).toBe(12)
    expect(plain(out[0]?.spans ?? [])).toContain('…')
  })

  it('keeps the row metadata a click or a selection relies on', () => {
    const rail = computeRail(turnsAt(0, 10), 0, 3, 50)
    const click = { kind: 'tool', key: 'k', expanded: true } as const
    const out = applyRail([line('hello', { decor: 4, softWrap: true, click })], rail, 10)
    expect(out[0]?.decor).toBe(4)
    expect(out[0]?.softWrap).toBe(true)
    expect(out[0]?.click).toEqual(click)
  })

  it('paints the rail with the palette role the geometry asked for', () => {
    const rail = computeRail(turnsAt(0, 10), 0, 3, 50)
    const out = applyRail([line('hello'), line('x')], rail, 10)
    const lastSpan = out[1]?.spans[out[1].spans.length - 1]
    expect(lastSpan?.text).toBe('━━')
    expect(lastSpan?.color).toBe('accent')
    expect(out[0]?.spans[out[0].spans.length - 1]?.text).toBe(' ▴')
  })
})

describe('applyRail over pre-sanitized rows (v0.5.6 Phase 2)', () => {
  const row = (spans: Span[], extra: Partial<RenderedLine> = {}): RenderedLine => ({ spans, ...extra })
  /** No control bytes, no embedded newline: a row that is final for the terminal. */
  const expectTerminalSafe = (rows: readonly RenderedLine[], width: number): void => {
    for (const line of rows) {
      for (const span of line.spans) {
        // eslint-disable-next-line no-control-regex
        expect(/[\x00-\x1f\x7f-\x9f]/.test(span.text)).toBe(false)
        expect(span.text.includes('\n')).toBe(false)
      }
      expect(cellWidth(plain(line.spans))).toBeLessThanOrEqual(width)
    }
  }

  it('matches the old sanitize-after-rail pipeline row for row', () => {
    const rail = computeRail(turnsAt(0, 10), 0, 5, 50)
    const contentWidth = 18
    const width = contentWidth + RAIL_WIDTH
    const click = { kind: 'tool', key: 'k', expanded: false } as const
    const rows: RenderedLine[] = [
      row([{ text: 'plain ascii' }], { decor: 2 }),
      row([{ text: 'bold', bold: true }, { text: ' and ' }, { text: 'dim', dim: true }], { click, softWrap: true }),
      row([{ text: 'box ── ▸ ✓ ok' }]),
      // A zero-width control byte that fits the content column: stripped by the sanitize pass,
      // whichever side of the rail it runs on, and it never changes the cell count.
      row([{ text: 'bell \x07 ok' }]),
      row([{ text: 'wide 日本語 ok' }]),
      row([{ text: 'link', href: 'https://example.test/x' }, { text: ' text' }]),
      row([{ text: 'unsafe', href: 'javascript:alert(1)' }]),
      row([{ text: 'x'.repeat(40) }]),
      row([{ text: 'short' }, { text: 'é' }]),
    ]
    const oldPipeline = safeRows(applyRail(rows, rail, contentWidth), width)
    const newPipeline = applyRail(safeRows(rows, contentWidth), rail, contentWidth)
    expect(newPipeline).toHaveLength(oldPipeline.length)
    for (let index = 0; index < oldPipeline.length; index += 1) {
      const before = oldPipeline[index]!
      const after = newPipeline[index]!
      expect(after.spans, `row ${index}`).toEqual(before.spans)
      expect(after.decor, `row ${index}`).toBe(before.decor)
      expect(after.click, `row ${index}`).toEqual(before.click)
      expect(after.softWrap, `row ${index}`).toBe(before.softWrap)
    }
    expectTerminalSafe(newPipeline, width)
    for (const line of newPipeline) expect(cellWidth(plain(line.spans))).toBe(width)
  })

  it('returns rows that need no further sanitizeRow pass', () => {
    const rail = computeRail(turnsAt(0, 10), 0, 4, 50)
    const contentWidth = 20
    const width = contentWidth + RAIL_WIDTH
    const rows: RenderedLine[] = [
      row([{ text: 'hello' }]),
      row([{ text: 'ctrl \x1b[31m', color: 'accent' }]),
      row([{ text: 'wide 日本語' }]),
      row([{ text: 'link', href: 'https://example.test/x' }]),
    ]
    const out = applyRail(safeRows(rows, contentWidth), rail, contentWidth)
    for (const line of out) {
      // Running the last gate again is a no-op: spans (already merged) and decor are unchanged.
      const resanitized = sanitizeRow(line, width)
      expect(resanitized.spans).toEqual(line.spans)
      expect(resanitized.decor).toBe(line.decor)
    }
    expectTerminalSafe(out, width)
  })

  it('pads an ANSI-sequence row to the full content column before the rail', () => {
    const rail = computeRail(turnsAt(0, 10), 0, 3, 50)
    const contentWidth = 18
    const width = contentWidth + RAIL_WIDTH
    // The old order padded before stripping the escape, so the visible cells came up short and
    // the rail glyph sat left of every other row's. Sanitizing first measures the real text.
    const line = row([{ text: 'ansi \x1b[31mred\x1b[0m' }])
    const out = applyRail(safeRows([line], contentWidth), rail, contentWidth)
    expect(plain(out[0]!.spans)).toBe(`ansi red${' '.repeat(contentWidth - 'ansi red'.length)} ▴`)
    expect(cellWidth(plain(out[0]!.spans))).toBe(width)
    expect(plain(out[0]!.spans)).not.toContain('\x1b')
    expect(/[\x00-\x1f\x7f-\x9f]/.test(plain(out[0]!.spans))).toBe(false)
  })

  it('keeps sanitizeRowCached WeakMap hits for the stable content rows every frame', () => {
    const contentWidth = 20
    const rows: RenderedLine[] = [
      row([{ text: 'plain ascii row' }]),
      row([{ text: 'styled', color: 'accent', bold: true }, { text: ' tail' }]),
      row([{ text: 'wide 日本語' }]),
      row([{ text: 'ctrl \x1b[31mred', dim: true }]),
    ]
    const first = safeRows(rows, contentWidth)
    const second = safeRows(rows, contentWidth)
    // Every row is answered from the WeakMap on the second pass: the very same objects come
    // back (a re-sanitize would build new rows for anything the slow path touched).
    for (let index = 0; index < first.length; index += 1) expect(second[index]).toBe(first[index])
    // Pure ASCII rows that already fit need no sanitizing at all: the original row is the hit.
    expect(first[0]).toBe(rows[0])
    // The slow-path rows were sanitized once and cached (the CSI sequence is removed whole).
    expect(plain(first[3]!.spans)).toBe('ctrl red')
    expect(second[3]).toBe(first[3])
    // The rail is laid over those cached rows without touching the cache or mutating them.
    const rail = computeRail(turnsAt(0, 10), 0, rows.length, 50)
    const framed = applyRail(first, rail, contentWidth)
    expect(framed).toHaveLength(rows.length)
    for (const line of framed) expect(cellWidth(plain(line.spans))).toBe(contentWidth + RAIL_WIDTH)
    expect(rows[3]!.spans.map(span => span.text).join('')).toBe('ctrl \x1b[31mred')
    expectTerminalSafe(framed, contentWidth + RAIL_WIDTH)
  })
})
