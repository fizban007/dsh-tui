import { describe, expect, it } from 'vitest'
import {
  applySelection, decorWidth, lineContent, lineRangeAt, selectionColumns, selectionFromPoints, selectionText,
  textInColumns, wordRangeAt,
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

describe('leading decoration is not selectable', () => {
  // ` ├─ ` (4) and ` │    ` (6) gutters, a bare ` │` spacer (2), and a row with no gutter.
  const decorated: RenderedLine[] = [
    { spans: [{ text: ' ├─ ', color: 'rule' }, { text: 'shell ls', dim: true }], decor: 4 },
    { spans: [{ text: ' │    ', color: 'rule' }, { text: 'out.txt', dim: true }], decor: 6 },
    { spans: [{ text: ' │', color: 'rule' }], decor: 2 },
    { spans: [{ text: 'plain' }] },
  ]

  it('reports the decoration width and the text alone', () => {
    expect(decorWidth(decorated[0])).toBe(4)
    expect(decorWidth(decorated[3])).toBe(0)
    expect(decorWidth(undefined)).toBe(0)
    expect(decorWidth({ spans: [], decor: -3 })).toBe(0)
    expect(lineContent(decorated[0])).toBe('shell ls')
    expect(lineContent(decorated[1])).toBe('out.txt')
    expect(lineContent(decorated[2])).toBe('')
    expect(lineContent(decorated[3])).toBe('plain')
    expect(lineContent(undefined)).toBe('')
  })

  it('copies each row without its gutter and a bare gutter row as an empty line', () => {
    const whole = { start: { row: 0, col: 0 }, end: { row: 3, col: 4 }, endBoundary: false }
    expect(selectionText(decorated, whole)).toBe('shell ls\nout.txt\n\nplain')
    // a drag that begins inside the gutter still yields the row's text alone
    expect(selectionText(decorated, { start: { row: 0, col: 0 }, end: { row: 0, col: 11 }, endBoundary: false })).toBe('shell ls')
    // a selection wholly inside decoration has nothing to copy
    expect(selectionText(decorated, { start: { row: 2, col: 0 }, end: { row: 2, col: 1 }, endBoundary: false })).toBeUndefined()
  })

  it('never paints the gutter as selected', () => {
    const painted = applySelection(decorated, { start: { row: 0, col: 0 }, end: { row: 1, col: 12 }, endBoundary: false })
    const marks = (line: RenderedLine | undefined): string[] =>
      (line?.spans ?? []).map(span => `${span.inverse === true ? 'I' : '-'}${span.text}`)
    expect(marks(painted[0])).toEqual(['- ├─ ', 'Ishell ls'])
    expect(marks(painted[1])).toEqual(['- │    ', 'Iout.txt'])
    expect(painted[2]).toBe(decorated[2])
  })

  it('starts word and line ranges at the text', () => {
    const text = ' ├─ shell ls'
    // clicking in the gutter picks the first word of the text, not the `├─` mark
    expect(wordRangeAt(text, 0, 4)).toEqual({ start: 4, end: 9 })
    expect(wordRangeAt(text, 7, 4)).toEqual({ start: 4, end: 9 })
    expect(lineRangeAt(text, 4)).toEqual({ start: 4, end: 12 })
    expect(lineRangeAt(text)).toEqual({ start: 0, end: 12 })
  })

  it('clamps selection columns to the decoration floor', () => {
    const sel = { start: { row: 0, col: 0 }, end: { row: 2, col: 0 }, endBoundary: false }
    expect(selectionColumns(12, 0, sel, 4)).toEqual({ start: 4, end: 12 })
    expect(selectionColumns(13, 1, sel, 6)).toEqual({ start: 6, end: 13 })
    // row 2 is decoration only: none of it is selected
    expect(selectionColumns(2, 2, sel, 2)).toBeUndefined()
  })
})
