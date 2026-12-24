import { describe, expect, it } from 'vitest'
import {
  cellWidth, fitText, graphemeWidth, plain, sanitizeRow, sanitizeRowCached, sanitizeTerminalText,
  stripTerminalControls, wrapParagraphs, wrapSpans,
} from '../src/ui/text.js'

/**
 * The expected widths are what Ink's `string-width` (the module that decides whether a row
 * actually overflows the terminal) reports for the same strings.
 */
const WIDTH_CASES: Array<[string, number]> = [
  ['1️⃣', 2],
  ['#️⃣', 2],
  ['❤️', 2],
  ['✔️', 2],
  ['☀️', 2],
  ['▶️', 2],
  ['👨‍👩‍👧‍👦', 2],
  ['🇺🇸', 2],
  ['👍🏽', 2],
  ['⚠', 1],
  ['⚠️', 2],
  ['☐', 1],
  ['☑', 1],
  ['✓', 1],
  ['e\u0301', 1],
  ['日本', 4],
  ['＊', 2],
  ['ab1️⃣', 4],
  ['ab❤️', 4],
  ['a🇺🇸', 3],
  ['a👨‍👩‍👧‍👦', 3],
  ['a👍🏽', 3],
  ['a⚠️', 3],
  // Indic text: spacing marks (`\p{Mc}` — Devanagari `ा ि ी ः`) are drawn in a cell of their
  // own, so a cluster is its base plus each trailing spacing mark (`हि` is 2, not 1).
  ['हिन्दी में परीक्षण', 12],
  ['हि', 2],
  ['न्दी', 2],
  ['री', 2],
  ['क्ष', 1],
  ['में', 1],
  ['ा', 1],
]

const CLUSTERS = ['1️⃣', '#️⃣', '❤️', '✔️', '☀️', '▶️', '👨‍👩‍👧‍👦', '🇺🇸', '👍🏽', '⚠', '⚠️', '☐', '☑', '✓'] as const

function rowText(text: string, width: number): { text: string; width: number } {
  const row = sanitizeRow({ spans: [{ text }] }, width)
  const kept = plain(row.spans)
  return { text: kept, width: cellWidth(kept) }
}

describe('grapheme cluster widths (Ink parity)', () => {
  it('measures every cluster the way string-width does', () => {
    for (const [text, expected] of WIDTH_CASES) {
      expect(cellWidth(text), JSON.stringify(text)).toBe(expected)
    }
  })

  it('keeps the ASCII fast path identical to per-character length', () => {
    expect(cellWidth('hello world')).toBe(11)
    expect(cellWidth('')).toBe(0)
  })

  it('counts a lone combining mark as zero cells and attaches it to its base', () => {
    expect(graphemeWidth('\u0301')).toBe(0)
    expect(cellWidth('e\u0301')).toBe(1)
    expect(cellWidth('e\u0301e\u0301')).toBe(2)
  })

  it('treats VS15 as text presentation (1) and VS16 as emoji presentation (2)', () => {
    expect(graphemeWidth('☀\uFE0E')).toBe(1)
    expect(graphemeWidth('☀\uFE0F')).toBe(2)
  })

  it('counts keycaps, flags, ZWJ families and skin-tone emoji as two cells', () => {
    expect(graphemeWidth('1\uFE0F\u20E3')).toBe(2)
    expect(graphemeWidth('#\u20E3')).toBe(2)
    expect(graphemeWidth('🇺🇸')).toBe(2)
    expect(graphemeWidth('👨‍👩‍👧‍👦')).toBe(2)
    expect(graphemeWidth('👍🏽')).toBe(2)
  })

  it('counts Indic spacing marks like string-width, so Hindi rows do not overflow', () => {
    // `\p{Mc}` (Devanagari ा ि ी ः …) is a *spacing* mark: a terminal draws it in its own
    // cell, and Ink's `string-width` adds the East Asian Width of every trailing spacing
    // mark. Zeroing them (the old `/\p{Mark}/u`) undercounted Hindi text and let a row it
    // measured as 9 cells arrive at Ink as 12 — overflowing the terminal.
    expect(cellWidth('हिन्दी में परीक्षण')).toBe(12)
    expect(graphemeWidth('हि')).toBe(2)
    expect(graphemeWidth('न्दी')).toBe(2)
    expect(graphemeWidth('री')).toBe(2)
    expect(graphemeWidth('क्ष')).toBe(1)
    expect(graphemeWidth('में')).toBe(1)
    // A spacing mark on its own is visible (1 cell); a nonspacing one still takes none.
    expect(graphemeWidth('ा')).toBe(1)
    expect(graphemeWidth('\u0301')).toBe(0)

    // The phrase fits a 12-cell row untouched and at 11 cells the row stays inside its limit.
    expect(rowText('हिन्दी में परीक्षण', 12)).toEqual({ text: 'हिन्दी में परीक्षण', width: 12 })
    expect(rowText('हिन्दी में परीक्षण', 11).width).toBeLessThanOrEqual(11)
    // A mixed Latin + Hindi row measures additively and never exceeds its limit either.
    expect(cellWidth('abc हिन्दी')).toBe(8)
    for (const limit of [4, 6, 8, 10]) {
      expect(rowText('abc हिन्दी', limit).width, `limit ${limit}`).toBeLessThanOrEqual(limit)
    }
  })
})

describe('sanitizeRow with grapheme clusters', () => {
  it('never leaves a row wider than Ink measures it', () => {
    for (const cluster of CLUSTERS) {
      const padded = `ab${cluster}cd${cluster}`
      for (const limit of [1, 2, 3, 4, 5, 6, 7, 8, 10]) {
        const { text, width } = rowText(padded, limit)
        expect(width, `${JSON.stringify(padded)} at ${limit}: ${JSON.stringify(text)}`).toBeLessThanOrEqual(limit)
      }
    }
  })

  it('drops a cluster whole instead of splitting it ("ab1️⃣" at 3 fits in 3 cells)', () => {
    // 1 + 1 = 2 cells used; the keycap is 2 more and would need 4 > 3, so it is dropped
    // entirely rather than emitting the base `1` (which Ink would then measure as 1 cell
    // followed by an orphaned U+20E3 cluster).
    const { text, width } = rowText('ab1️⃣', 3)
    expect(text).toBe('ab')
    expect(width).toBeLessThanOrEqual(3)
  })

  it('keeps a cluster whole when it fits exactly', () => {
    expect(rowText('ab❤️', 4)).toEqual({ text: 'ab❤️', width: 4 })
    expect(rowText('a🇺🇸', 3)).toEqual({ text: 'a🇺🇸', width: 3 })
    expect(rowText('a👨‍👩‍👧‍👦', 3)).toEqual({ text: 'a👨‍👩‍👧‍👦', width: 3 })
  })

  it('truncates the ASCII tail precisely at the cell limit', () => {
    expect(rowText('abcdef', 3)).toEqual({ text: 'abc', width: 3 })
  })

  it('never splits a flag, keycap or ZWJ emoji across a wrap', () => {
    const rows = wrapSpans([{ text: '🇺🇸🇺🇸🇺🇸' }], 5).map(row => plain(row.spans))
    expect(rows).toEqual(['🇺🇸🇺🇸', '🇺🇸'])
    for (const row of rows) {
      // A flag is a regional-indicator PAIR: a row must never carry a lone indicator.
      const indicators = [...row].filter(ch => /\p{Regional_Indicator}/u.test(ch)).length
      expect(indicators % 2, JSON.stringify(row)).toBe(0)
      expect(cellWidth(row), JSON.stringify(row)).toBeLessThanOrEqual(5)
    }
    const keycaps = wrapSpans([{ text: 'a1️⃣b1️⃣c' }], 4).map(row => plain(row.spans))
    for (const row of keycaps) {
      expect(cellWidth(row)).toBeLessThanOrEqual(4)
      // No row holds a U+20E3 without its base digit/symbol.
      expect(/(?<![0-9#*]\uFE0F?)\u20E3/u.test(row)).toBe(false)
    }
  })

  it('keeps fitText from splitting a cluster', () => {
    expect(fitText('a🇺🇸', 3)).toBe('a🇺🇸')
    expect(fitText('a🇺🇸b', 3)).toBe('a…')
    expect(cellWidth(fitText('a👍🏽b', 3))).toBeLessThanOrEqual(3)
    expect(fitText('abcdef', 4)).toBe('abc…')
  })
})

describe('terminal controls, tabs and carriage returns', () => {
  it('stripTerminalControls keeps tabs and newlines but turns a carriage return into a line break', () => {
    expect(stripTerminalControls('a\tb\nc')).toBe('a\tb\nc')
    // A lone CR is a line break in tool output/prompts, not a word-joining character.
    expect(stripTerminalControls('line one\rline two')).toBe('line one\nline two')
    expect(stripTerminalControls('one\r\ntwo')).toBe('one\ntwo')
    expect(stripTerminalControls('\x1b[31mred\x1b[0m\x1b[2J!')).toBe('red!')
    expect(stripTerminalControls('a\x1bPq#0\x1b\\b\x07c\x9bd')).toBe('abcd')
    // A tab is not the sanitizer's job here: a tab-indented code block keeps its indent.
    expect(stripTerminalControls('\tconst x = 1')).toBe('\tconst x = 1')
    // Text with no control bytes at all takes the fast path and comes back unchanged.
    expect(stripTerminalControls('plain ascii')).toBe('plain ascii')
  })

  it('sanitizeTerminalText is stripTerminalControls plus two-space tabs', () => {
    expect(sanitizeTerminalText('\tconst x = 1')).toBe('  const x = 1')
    expect(sanitizeTerminalText('a\tb\r\nc')).toBe('a  b\nc')
    expect(sanitizeTerminalText('line one\rline two')).toBe('line one\nline two')
  })

  it('renders a lone carriage return as two rows instead of gluing the words', () => {
    const rows = wrapParagraphs([{ text: 'line one\rline two' }], 40).map(row => plain(row.spans))
    expect(rows).toEqual(['line one', 'line two'])
    // Two rows, and the second is not a soft wrap of the first: the CR was a real break.
    const rendered = wrapParagraphs([{ text: 'line one\rline two' }], 40)
    expect(rendered).toHaveLength(2)
    expect(rendered[1]?.softWrap).toBeUndefined()
  })

  it('wraps a tab-containing tool line without losing text at the gate', () => {
    const line = 'code\tsample\twith\ttabs\tand\tmore\ttext\there'
    const rows = wrapParagraphs([{ text: line }], 24)
    for (const row of rows) {
      const rendered = plain(row.spans)
      expect(rendered.includes('\t')).toBe(false)
      expect(cellWidth(rendered)).toBeLessThanOrEqual(24)
      // The last gate would print exactly what was wrapped: nothing is truncated there.
      expect(plain(sanitizeRow(row, 24).spans)).toBe(rendered)
    }
    // The tab counted as its two printed cells while wrapping, so the whole line survives.
    expect(rows.map(row => plain(row.spans)).join('')).toBe(line.replace(/\t/g, '  '))
  })

  it('sanitizes span text before measuring, so a tab or ANSI code cannot overflow a row', () => {
    // 'a  b' is four cells: it fits at width 4, where the tab used to measure 0 and then
    // expand to two cells at the gate, pushing the row over the limit.
    const tabRow = wrapSpans([{ text: 'a\tb', color: 'accent' }], 4)
    expect(tabRow.map(row => plain(row.spans))).toEqual(['a  b'])
    expect(tabRow.every(row => plain(row.spans).includes('\t'))).toBe(false)
    // The escape sequences are gone before the cells are counted.
    const ansi = wrapSpans([{ text: '\x1b[31mred\x1b[0m' }], 3).map(row => plain(row.spans))
    expect(ansi).toEqual(['red'])
    // A span that is only controls contributes nothing.
    expect(wrapSpans([{ text: '\x1b[0m' }, { text: 'x' }], 10).map(row => plain(row.spans))).toEqual(['x'])
  })

  it('fits a label by what will actually be printed', () => {
    expect(fitText('a\tb', 10)).toBe('a  b')
    expect(fitText('\x1b[31mred\x1b[0m', 10)).toBe('red')
    expect(fitText('a\nb', 10)).toBe('a b')
    // The tab counts as its two cells, so the fit is computed on the expanded text.
    expect(fitText('abc\tdef', 6)).toBe('abc  …')
  })
})

describe('sanitizeRow fast path and per-row cache', () => {
  it('returns an already-clean printable-ASCII row untouched (no rebuild)', () => {
    const row = { spans: [{ text: 'plain ascii' }, { text: ' ok', color: 'ok' }] }
    // Identity: the gate had nothing to do, so it allocates nothing.
    expect(sanitizeRow(row, 40)).toBe(row)
    // A decoration inside the row is kept as-is too.
    const decorated = { spans: [{ text: ' ab' }], decor: 3 }
    expect(sanitizeRow(decorated, 10)).toBe(decorated)
  })

  it('still sanitizes a row that needs work (non-ASCII, controls, overflow, decor)', () => {
    const ansi = { spans: [{ text: '\x1b[31mred\x1b[0m' }] }
    expect(sanitizeRow(ansi, 10)).not.toBe(ansi)
    expect(plain(sanitizeRow(ansi, 10).spans)).toBe('red')
    const emoji = { spans: [{ text: 'a❤️' }] }
    expect(sanitizeRow(emoji, 10)).not.toBe(emoji)
    const wide = { spans: [{ text: 'abcdef' }] }
    expect(plain(sanitizeRow(wide, 4).spans)).toBe('abcd')
    const badDecor = { spans: [{ text: 'ab' }], decor: 9 }
    expect(sanitizeRow(badDecor, 10).decor).toBe(2)
  })

  it('memoises per row object and width: repeated frames are identity hits', () => {
    // A row that needs real work, so a cache miss is observable by object identity.
    const row = { spans: [{ text: '\x1b[31m' + 'x'.repeat(40) + '\x1b[0m' }] }
    const first = sanitizeRowCached(row, 10)
    const second = sanitizeRowCached(row, 10)
    expect(second).toBe(first)
    expect(plain(second.spans)).toBe('x'.repeat(10))
    // A different width recomputes (same row object, different gate).
    const narrower = sanitizeRowCached(row, 4)
    expect(narrower).not.toBe(first)
    expect(plain(narrower.spans)).toBe('xxxx')
    // And the width it was last cached at now hits.
    expect(sanitizeRowCached(row, 4)).toBe(narrower)
  })
})
