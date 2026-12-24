import { describe, expect, it } from 'vitest'
import { inlineView, safeRows } from '../src/ui/App.js'
import { plain, type RenderedLine } from '../src/ui/text.js'

/**
 * A row whose `spans` getter counts reads: `sanitizeRow` reads the spans, so a counter that
 * stays at zero proves the row was never pushed through the paint gate.
 */
function countingRow(text: string): { row: RenderedLine; reads: () => number } {
  let reads = 0
  const spans = [{ text }]
  const row = {} as RenderedLine
  Object.defineProperty(row, 'spans', {
    enumerable: true,
    get: () => {
      reads += 1
      return spans
    },
  })
  return { row, reads: () => reads }
}

describe('inline-only view sanitization (audit perf: fullscreen render)', () => {
  it('fullscreen does not sanitize the committed transcript or the live tail', () => {
    // Fullscreen paints its viewport from `logLines`, so `<Static>`'s committed rows and the
    // inline live tail are unused there — sanitizing them for a 17k-row transcript every
    // 50 ms tick is exactly the regression this guards.
    const committed = countingRow('committed line\nwith a newline')
    const live = countingRow('live tail')
    expect(inlineView(true, [committed.row], 40)).toEqual([])
    expect(inlineView(true, [live.row], 40)).toEqual([])
    expect(committed.reads()).toBe(0)
    expect(live.reads()).toBe(0)

    // Inline mode is the one that does sanitize them.
    const inlineCommitted = inlineView(false, [committed.row], 40)
    expect(inlineCommitted).toHaveLength(1)
    expect(plain(inlineCommitted[0]!.spans)).toBe('committed line with a newline')
    expect(committed.reads()).toBeGreaterThan(0)
    expect(inlineView(false, [live.row], 40)).toHaveLength(1)
  })

  it('safeRows reuses cached rows across frames and only re-sanitizes on a width change', () => {
    // A row that needs real work (ANSI + overflow), so a cache hit is observable by identity.
    const dirty: RenderedLine = { spans: [{ text: `\x1b[31m${'x'.repeat(30)}\x1b[0m` }] }
    const clean: RenderedLine = { spans: [{ text: 'ok' }] }
    const rows = [clean, dirty]

    const first = safeRows(rows, 10)
    const second = safeRows(rows, 10)
    // Same row objects at the same width: the cached results come back unchanged.
    expect(second[0]).toBe(first[0])
    expect(second[1]).toBe(first[1])
    expect(plain(second[1]!.spans)).toBe('x'.repeat(10))

    // A different width has to re-gate the row.
    const narrow = safeRows(rows, 4)
    expect(narrow[1]).not.toBe(first[1])
    expect(plain(narrow[1]!.spans)).toBe('xxxx')
    // The clean, fitting row is its own identity hit at every width.
    expect(narrow[0]).toBe(clean)
  })
})
