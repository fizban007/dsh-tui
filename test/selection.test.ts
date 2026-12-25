import { describe, expect, it } from 'vitest'
import {
  applySelection, decorWidth, lineContent, lineRangeAt, selectionColumns, selectionFromPoints, selectionText,
  textInColumns, wordRangeAt, type TextSelection,
} from '../src/ui/selection.js'
import { cellWidth, gutter, wrapParagraphs, wrapSpans, type RenderedLine } from '../src/ui/lines.js'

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

describe('soft-wrapped rows join on copy (Wave 1)', () => {
  const textOf = (line: RenderedLine | undefined): string => (line?.spans ?? []).map(span => span.text).join('')
  /** A selection running from the first row's start to the last row's last character. */
  const whole = (rows: RenderedLine[]): TextSelection => {
    const last = Math.max(0, rows.length - 1)
    const width = cellWidth(textOf(rows[last]))
    return { start: { row: 0, col: 0 }, end: { row: last, col: Math.max(0, width - 1) }, endBoundary: false }
  }

  it('marks continuation rows from wrapSpans and wrapParagraphs, and keeps the flag through a gutter', () => {
    const wrapped = wrapSpans([{ text: 'hello world foo bar' }], 12)
    expect(wrapped.map(textOf)).toEqual(['hello world ', 'foo bar'])
    expect(wrapped[0]?.softWrap).toBeUndefined()
    expect(wrapped[1]?.softWrap).toBe(true)

    // a hard newline starts a fresh paragraph: its first row is not a soft wrap
    const paragraphs = wrapParagraphs([{ text: 'one\ntwo' }], 40)
    expect(paragraphs.map(textOf)).toEqual(['one', 'two'])
    expect(paragraphs.map(line => line.softWrap === true)).toEqual([false, false])

    // a gutter only changes the mark: the wrapped row is still the same logical line
    const gutted = gutter([{ text: ' │  ', color: 'rule' }], [{ text: 'hello world foo' }], 14)
    expect(gutted.length).toBe(2)
    expect(gutted.map(line => line.softWrap === true)).toEqual([false, true])
  })

  it('copies a URL that wrapped across rows as one string', () => {
    const rows: RenderedLine[] = [
      { spans: [{ text: 'see https://example.com/' }] },
      { spans: [{ text: 'very/long/path' }], softWrap: true },
    ]
    expect(selectionText(rows, whole(rows))).toBe('see https://example.com/very/long/path')
  })

  it('keeps the space at a word wrap instead of turning the width into a newline', () => {
    const rows = wrapSpans([{ text: 'hello world foo bar' }], 12)
    expect(selectionText(rows, whole(rows))).toBe('hello world foo bar')
  })

  it('joins a selection that starts or ends part-way through the wrapped line', () => {
    const rows = wrapSpans([{ text: 'hello world foo bar' }], 12)
    // starting mid first row, ending mid second row: the wrap still disappears
    expect(selectionText(rows, { start: { row: 0, col: 6 }, end: { row: 1, col: 2 }, endBoundary: false }))
      .toBe('world foo')
    // a selection that stops on the first row never picks up the continuation
    expect(selectionText(rows, { start: { row: 0, col: 6 }, end: { row: 0, col: 11 }, endBoundary: false }))
      .toBe('world')
    // starting inside the continuation row does not glue it onto the row above
    expect(selectionText(rows, { start: { row: 1, col: 0 }, end: { row: 1, col: 6 }, endBoundary: false }))
      .toBe('foo bar')
  })

  it('only joins when the row above was selected to its end', () => {
    const rows: RenderedLine[] = [
      { spans: [{ text: 'alpha beta' }] },
      { spans: [{ text: 'gamma' }], softWrap: true },
    ]
    // rows 0 is covered to its last cell, so the continuation glues straight on
    expect(selectionText(rows, { start: { row: 0, col: 0 }, end: { row: 1, col: 4 }, endBoundary: false }))
      .toBe('alpha betagamma')
    // an empty row never reaches an end: the continuation stays its own line
    const blankAbove: RenderedLine[] = [
      { spans: [] },
      { spans: [{ text: 'gamma' }], softWrap: true },
    ]
    expect(selectionText(blankAbove, { start: { row: 0, col: 0 }, end: { row: 1, col: 4 }, endBoundary: false }))
      .toBe('\ngamma')
  })

  it('keeps hard line breaks and strips each row’s decoration while joining wraps', () => {
    // width 14 with a 4-cell gutter leaves 10 for the body: both paragraphs wrap
    const gutted = gutter([{ text: ' │  ', color: 'rule' }], [{ text: 'hello world foo bar\nsecond line' }], 14)
    expect(gutted.map(line => line.softWrap === true)).toEqual([false, true, false, true])
    // the first row carries the mark, the continuation rows the alignment spaces
    expect(gutted.map(textOf)).toEqual([' │  hello worl', '    d foo bar', '    second lin', '    e'])
    expect(selectionText(gutted, whole(gutted))).toBe('hello world foo bar\nsecond line')
  })
})

describe('selection walks grapheme clusters (v0.5.3 S14)', () => {
  const marks = (line: RenderedLine | undefined): string[] =>
    (line?.spans ?? []).map(span => `${span.inverse === true ? 'I' : '-'}${span.text}`)

  it('copies a whole row that starts with a ZWJ emoji instead of stopping a cell short', () => {
    const rows: RenderedLine[] = [{ spans: [{ text: '👩‍💻 abc.txt' }] }]
    const width = cellWidth('👩‍💻 abc.txt')
    expect(width).toBe(10)
    // The old code-point walk added the emoji's two code points as 4 cells, so the last
    // column fell outside the selection and `abc.txt` came back as `abc.t`.
    expect(textInColumns('👩‍💻 abc.txt', 0, width)).toBe('👩‍💻 abc.txt')
    const selection: TextSelection = {
      start: { row: 0, col: 0 }, end: { row: 0, col: width - 1 }, endBoundary: false,
    }
    expect(selectionText(rows, selection)).toBe('👩‍💻 abc.txt')
    // The highlight takes the cluster whole and leaves the rest of the row unselected.
    const painted = applySelection(rows, { start: { row: 0, col: 0 }, end: { row: 0, col: 1 }, endBoundary: false })
    expect(marks(painted[0])).toEqual(['I👩‍💻', '- abc.txt'])
    // A highlight in the middle of a row starts and ends on cluster boundaries too.
    const mid: RenderedLine[] = [{ spans: [{ text: 'say 👩‍💻 ok' }] }]
    const midPainted = applySelection(mid, { start: { row: 0, col: 4 }, end: { row: 0, col: 5 }, endBoundary: false })
    expect(marks(midPainted[0])).toEqual(['-say ', 'I👩‍💻', '- ok'])
    expect(textInColumns('say 👩‍💻 ok', 4, 6)).toBe('👩‍💻')
  })

  it('keeps a combining mark with the letter it modifies', () => {
    const text = 'cafe\u0301'
    expect(cellWidth(text)).toBe(4)
    expect(textInColumns(text, 0, 4)).toBe('cafe\u0301')
    // Selecting only the last cell keeps the decomposed accent with its base letter.
    expect(textInColumns(text, 3, 4)).toBe('e\u0301')
    const rows: RenderedLine[] = [{ spans: [{ text }] }]
    expect(selectionText(rows, { start: { row: 0, col: 2 }, end: { row: 0, col: 3 }, endBoundary: false }))
      .toBe('fe\u0301')
  })

  it('selects a wide cluster whole when the drag starts or ends inside it', () => {
    // A drag that begins on the emoji's second cell still copies the whole cluster…
    expect(textInColumns('👩‍💻 abc.txt', 1, 10)).toBe('👩‍💻 abc.txt')
    // …and one that stops inside the cluster keeps the cluster and nothing after it.
    expect(textInColumns('👩‍💻 abc.txt', 0, 1)).toBe('👩‍💻')
    // An ideograph is one 2-cell cluster for the same reason.
    expect(textInColumns('中文 x', 0, cellWidth('中文 x'))).toBe('中文 x')
    expect(textInColumns('中文 x', 1, 2)).toBe('中')
  })
})
