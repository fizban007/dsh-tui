import { describe, expect, it } from 'vitest'
import { applyRail, computeRail, railEligible, RAIL_WIDTH, type RailCell, type RailTurn } from '../src/ui/rail.js'
import { cellWidth, plain, type RenderedLine } from '../src/ui/lines.js'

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

  it('leaves idle ticks unpainted in the gap past the last turn', () => {
    // Two turns but three inner rows: the spare row is an unclickable idle tick.
    const rail = computeRail(turnsAt(0, 10), 0, 5, 100)
    expect(rail.cells.slice(1, 4).map(cell => cell.text)).toEqual(['━━', ' ─', ' ─'])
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
