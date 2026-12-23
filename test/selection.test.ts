import { describe, expect, it } from 'vitest'
import {
  applySelection, lineRangeAt, selectionColumns, selectionFromPoints, selectionText, textInColumns, wordRangeAt,
} from '../src/ui/selection.js'
import type { RenderedLine } from '../src/ui/lines.js'

const lines: RenderedLine[] = [
  { spans: [{ text: 'first line', color: 'accent' }] },
  { spans: [{ text: 'second ', dim: true }, { text: 'line', bold: true }] },
  { spans: [{ text: 'third' }] },
]

describe('word and line ranges (pi semantics)', () => {
  it('selects the word under the column and joins with pi’s joiners', () => {
    expect(wordRangeAt('hello world', 2)).toEqual({ start: 0, end: 5 })
    expect(wordRangeAt('hello world', 7)).toEqual({ start: 6, end: 11 })
    expect(wordRangeAt('see foo/bar-baz now', 5)).toEqual({ start: 4, end: 15 })
    expect(wordRangeAt('hello world', 5)).toEqual({ start: 5, end: 6 })
  })
  it('selects a whole line on triple click', () => {
    expect(lineRangeAt('hello world')).toEqual({ start: 0, end: 11 })
  })
})

describe('selection bounds', () => {
  it('orders anchor and focus and drops empty selections', () => {
    expect(selectionFromPoints({ row: 1, col: 4 }, { row: 0, col: 2 }, false)).toEqual({ start: { row: 0, col: 2 }, end: { row: 1, col: 4 }, endBoundary: false })
    expect(selectionFromPoints({ row: 0, col: 2 }, { row: 0, col: 2 }, false)).toBeUndefined()
  })
  it('computes inclusive start and boundary-aware end columns', () => {
    const sel = { start: { row: 0, col: 6 }, end: { row: 1, col: 6 }, endBoundary: false }
    expect(selectionColumns(11, 0, sel)).toEqual({ start: 6, end: 11 })
    expect(selectionColumns(11, 1, sel)).toEqual({ start: 0, end: 7 })
    expect(selectionColumns(11, 2, sel)).toBeUndefined()
    expect(selectionColumns(11, 1, { ...sel, endBoundary: true })).toEqual({ start: 0, end: 6 })
  })
  it('slices characters by cell column', () => {
    expect(textInColumns('hello world', 0, 5)).toBe('hello')
    expect(textInColumns('hello world', 6, 11)).toBe('world')
  })
})

describe('selection text and painting', () => {
  it('joins rows with newlines and trims row ends', () => {
    const sel = { start: { row: 0, col: 6 }, end: { row: 2, col: 4 }, endBoundary: false }
    expect(selectionText(lines, sel)).toBe('line\nsecond line\nthird')
  })
  it('returns undefined for an empty selection', () => {
    expect(selectionText(lines, { start: { row: 0, col: 0 }, end: { row: 0, col: 0 }, endBoundary: false })).toBeUndefined()
  })
  it('paints selection inverse, splitting spans at the boundaries', () => {
    const sel = { start: { row: 1, col: 2 }, end: { row: 1, col: 8 }, endBoundary: false }
    const painted = applySelection(lines, sel)
    expect(painted[0]).toBe(lines[0])
    const spans = painted[1]?.spans ?? []
    expect(spans.map(span => `${span.inverse === true ? 'I' : '-'}${span.text}`)).toEqual(['-se', 'Icond ', 'Ili', '-ne'])
  })
})
