import { describe, expect, it } from 'vitest'
import {
  cellWidth, fitText, formatOsc8, graphemeSegments, graphemeWidth, hyperlinksSupported, mergeSpans, plain, safeHref,
  sanitizeRow, sanitizeRowCached, sanitizeTerminalText, stripTerminalControls, wrapParagraphs, wrapSpans,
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

  it('iterates grapheme clusters so callers walk the same units cellWidth measures', () => {
    // What selection copies and highlights has to be the clusters a row was measured in: a
    // ZWJ emoji, a flag or a decomposed accent is one cluster, never split.
    expect([...graphemeSegments('👩‍💻 abc.txt')]).toEqual(['👩‍💻', ' ', 'a', 'b', 'c', '.', 't', 'x', 't'])
    expect([...graphemeSegments('cafe\u0301')]).toEqual(['c', 'a', 'f', 'e\u0301'])
    expect([...graphemeSegments('a👨‍👩‍👧‍👦b')]).toEqual(['a', '👨‍👩‍👧‍👦', 'b'])
    expect([...graphemeSegments('')]).toEqual([])
    expect([...graphemeSegments('plain ascii')].join('')).toBe('plain ascii')
    // The clusters' widths add up to the row's measured width, whatever the text holds.
    for (const text of ['👩‍💻 abc.txt', 'cafe\u0301', 'हिन्दी में परीक्षण', '1\uFE0F\u20E3 🇺🇸']) {
      const clusterWidth = [...graphemeSegments(text)].reduce((sum, cluster) => sum + graphemeWidth(cluster), 0)
      expect(clusterWidth, JSON.stringify(text)).toBe(cellWidth(text))
    }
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

  it('sanitizeTerminalText strips Unicode bidi override and isolate controls', () => {
    // `evil\u202Egnp.exe` paints as `evil exe.png`: an override reorders the visible row.
    expect(sanitizeTerminalText('evil\u202Egnp.exe')).toBe('evilgnp.exe')
    expect(sanitizeTerminalText('\u202Aleft\u202C|\u2066iso\u2069')).toBe('left|iso')
    for (const ch of ['\u202A', '\u202B', '\u202C', '\u202D', '\u202E', '\u2066', '\u2067', '\u2068', '\u2069']) {
      expect(sanitizeTerminalText(`a${ch}b`), JSON.stringify(ch)).toBe('ab')
    }
    // The printable-ASCII fast path is untouched: an ordinary row still comes back as-is.
    const clean = { spans: [{ text: 'plain ascii' }] }
    expect(sanitizeRow(clean, 40)).toBe(clean)
    // A row carrying a bidi control cannot take the ASCII fast path, so it is rebuilt
    // without the override (its text, and every other character, survives).
    const bidi = { spans: [{ text: 'evil\u202Egnp.exe' }] }
    const gated = sanitizeRow(bidi, 40)
    expect(plain(gated.spans)).toBe('evilgnp.exe')
    // A real non-ASCII neighbour is not mistaken for a bidi control.
    expect(sanitizeTerminalText('café\u202E!')).toBe('café!')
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

describe('hyperlinks: structural targets emitted only at paint time (Wave 1C)', () => {
  it('safeHref accepts trimmed http, https and file URLs only', () => {
    expect(safeHref('https://example.com/path?q=1#frag')).toBe('https://example.com/path?q=1#frag')
    expect(safeHref('  http://127.0.0.1:8001/  ')).toBe('http://127.0.0.1:8001/')
    expect(safeHref('file:///home/user/src/app.ts')).toBe('file:///home/user/src/app.ts')
    // Anything the terminal would open blindly, or that is not a URL at all, is dropped.
    expect(safeHref('javascript:alert(1)')).toBeUndefined()
    expect(safeHref('data:text/html,<script>')).toBeUndefined()
    expect(safeHref('ftp://example.com/file')).toBeUndefined()
    expect(safeHref('/relative/path.ts')).toBeUndefined()
    expect(safeHref('example.com')).toBeUndefined()
    expect(safeHref('')).toBeUndefined()
    expect(safeHref('   ')).toBeUndefined()
    expect(safeHref(undefined)).toBeUndefined()
  })

  it('safeHref rejects control bytes and embedded whitespace', () => {
    // An OSC 8 target is written verbatim: an ESC/BEL inside it would end the sequence
    // early and leave the rest of the URL as live terminal input.
    expect(safeHref('https://example.com/\x1b]8;;evil\x07')).toBeUndefined()
    expect(safeHref('https://example.com/\x07')).toBeUndefined()
    expect(safeHref('https://example.com/a\nb')).toBeUndefined()
    expect(safeHref('https://example.com/a b')).toBeUndefined()
    expect(safeHref('https://example.com/\u009bmatch')).toBeUndefined()
  })

  it('safeHref returns the canonical ASCII url.href and caps the length', () => {
    // The WHATWG serializer: default ports dropped, root slash added, host punycoded and
    // every non-ASCII path byte percent-encoded — so a bidi override or zero-width space in
    // the input can never reach the OSC 8 payload raw.
    expect(safeHref('https://example.com:443')).toBe('https://example.com/')
    expect(safeHref('https://exämple.test/p')).toBe('https://xn--exmple-cua.test/p')
    expect(safeHref('https://example.com/a\u202eb')).toBe('https://example.com/a%E2%80%AEb')
    expect(safeHref('https://example.com/a\u200bb')).toBe('https://example.com/a%E2%80%8Bb')
    // A target past 2048 characters is refused outright; one inside the budget is kept.
    const long = `https://example.com/${'a'.repeat(2048 - 'https://example.com/'.length)}`
    expect(long.length).toBe(2048)
    expect(safeHref(long)).toBe(long)
    expect(safeHref(`${long}a`)).toBeUndefined()
  })

  it('formatOsc8 wraps text in a BEL-terminated OSC 8 pair', () => {
    expect(formatOsc8('docs', 'https://example.com/docs')).toBe('\x1b]8;;https://example.com/docs\x07docs\x1b]8;;\x07')
  })

  it('hyperlinksSupported honours the env override above every heuristic', () => {
    expect(hyperlinksSupported({ DSH_TUI_HYPERLINKS: '0', TERM_PROGRAM: 'ghostty' }, true)).toBe(false)
    expect(hyperlinksSupported({ DSH_TUI_HYPERLINKS: '1', TERM: 'dumb' }, false)).toBe(true)
  })

  it('hyperlinksSupported gates on TTY, TERM and Apple Terminal', () => {
    expect(hyperlinksSupported({ TERM_PROGRAM: 'ghostty' }, false)).toBe(false)
    expect(hyperlinksSupported({ TERM: 'dumb', TERM_PROGRAM: 'ghostty' }, true)).toBe(false)
    expect(hyperlinksSupported({ TERM_PROGRAM: 'Apple_Terminal', COLORTERM: 'truecolor' }, true)).toBe(false)
  })

  it('hyperlinksSupported recognizes the OSC 8 terminals and env markers', () => {
    for (const program of ['ghostty', 'kitty', 'WezTerm', 'iTerm.app', 'vscode', 'Orca', 'alacritty', 'rio', 'hyper', 'tabby', 'foot', 'konsole']) {
      expect(hyperlinksSupported({ TERM_PROGRAM: program }, true), program).toBe(true)
    }
    expect(hyperlinksSupported({ WT_SESSION: 'abc' }, true)).toBe(true)
    expect(hyperlinksSupported({ KITTY_WINDOW_ID: '1' }, true)).toBe(true)
    expect(hyperlinksSupported({ GHOSTTY_RESOURCES_DIR: '/x' }, true)).toBe(true)
    expect(hyperlinksSupported({ WEZTERM_EXECUTABLE: '/x' }, true)).toBe(true)
    expect(hyperlinksSupported({ VTE_VERSION: '5000' }, true)).toBe(true)
    expect(hyperlinksSupported({ VTE_VERSION: '6200' }, true)).toBe(true)
    expect(hyperlinksSupported({ COLORTERM: 'truecolor' }, true)).toBe(true)
    expect(hyperlinksSupported({ COLORTERM: '24bit' }, true)).toBe(true)
    // An older VTE or a bare xterm has no link support: plain text only.
    expect(hyperlinksSupported({ VTE_VERSION: '4900' }, true)).toBe(false)
    expect(hyperlinksSupported({ TERM: 'xterm-256color' }, true)).toBe(false)
  })

  it('sanitizeRow keeps a safe href on both the fast path and the slow path', () => {
    const clean = { spans: [{ text: 'docs', href: 'https://example.com/docs', underline: true }] }
    expect(sanitizeRow(clean, 40)).toBe(clean)
    expect(sanitizeRow(clean, 40).spans[0]?.href).toBe('https://example.com/docs')
    // A row that has to be rebuilt (a tab, say) carries the validated target along — in its
    // canonical form (`safeHref` serializes through `URL`, which adds the root slash).
    const slow = sanitizeRow({ spans: [{ text: 'a\tb', href: 'https://example.com' }] }, 40)
    expect(plain(slow.spans)).toBe('a  b')
    expect(slow.spans.every(span => span.href === 'https://example.com/')).toBe(true)
    // Wrapping carries the target through untouched; the gate canonicalizes it when the
    // row is rebuilt (`sanitizeRow` above).
    const wrapped = wrapParagraphs([{ text: 'one two three four', href: 'https://example.com' }], 8)
    expect(wrapped.length).toBeGreaterThan(1)
    expect(wrapped.every(row => row.spans.every(span => span.href === 'https://example.com'))).toBe(true)
    expect(sanitizeRow(wrapped[0]!, 8).spans.every(span => span.href === 'https://example.com/')).toBe(true)
  })

  it('sanitizeRow drops an unsafe href even when the text alone would take the fast path', () => {
    const plainAscii = { spans: [{ text: 'click', href: 'javascript:alert(1)' }] }
    const result = sanitizeRow(plainAscii, 40)
    // Not the fast-path identity: the href had to be removed.
    expect(result).not.toBe(plainAscii)
    expect(plain(result.spans)).toBe('click')
    expect('href' in (result.spans[0] ?? {})).toBe(false)
    // Control bytes in a target are dropped the same way, while the text survives.
    const smuggled = { spans: [{ text: 'x', href: 'https://example.com/\x07evil' }] }
    const cleaned = sanitizeRow(smuggled, 40)
    expect(plain(cleaned.spans)).toBe('x')
    expect(cleaned.spans.every(span => span.href === undefined)).toBe(true)
  })

  it('mergeSpans keeps spans with different targets apart and joins matching ones', () => {
    const merged = mergeSpans([
      { text: 'a', href: 'https://one.example/' },
      { text: 'b', href: 'https://two.example/' },
      { text: 'c', href: 'https://two.example/' },
    ])
    expect(merged.map(span => span.text)).toEqual(['a', 'bc'])
    expect(merged.map(span => span.href)).toEqual(['https://one.example/', 'https://two.example/'])
  })

  it('plain() and wrapped rows never contain OSC 8 bytes', () => {
    const row = { spans: [{ text: 'docs', href: 'https://example.com/docs' }] }
    const gated = sanitizeRow(row, 40)
    expect(plain(gated.spans)).toBe('docs')
    expect(plain(gated.spans)).not.toContain('\x1b')
    const rows = wrapSpans([{ text: 'docs', href: 'https://example.com/docs' }], 40)
    expect(plain(rows[0]?.spans ?? [])).toBe('docs')
  })
})

describe('measurement and wrapping fast paths (v0.5.6 Phase 2)', () => {
  /** The grapheme-segmenter reference: whatever `cellWidth` must answer for any input. */
  const slowCellWidth = (text: string): number =>
    [...graphemeSegments(text)].reduce((sum, segment) => sum + graphemeWidth(segment), 0)

  /** The single-cell markers `cellWidth`'s char-code fast scan accepts beyond printable ASCII. */
  const SAFE_UI_GLYPHS = ['·', '…', '›', '▸', '▾', '◇', '●', '✓', '✗']

  it('measures every fast-scan glyph as one cell, matching Ink and the segmenter', () => {
    for (let code = 0x20; code <= 0x7e; code += 1) {
      const ch = String.fromCodePoint(code)
      expect(cellWidth(ch), `U+${code.toString(16)}`).toBe(1)
      expect(graphemeWidth(ch), `U+${code.toString(16)}`).toBe(1)
    }
    for (const glyph of SAFE_UI_GLYPHS) {
      expect(cellWidth(glyph), glyph).toBe(1)
      expect(graphemeWidth(glyph), glyph).toBe(1)
    }
    // Box drawing (2500–257f), block elements (2580–259f) and braille (2800–28ff) are all
    // single-width under Ink's `string-width` (verified for every code point in the ranges).
    for (const [from, to] of [[0x2500, 0x259f], [0x2800, 0x28ff]] as const) {
      for (let code = from; code <= to; code += 1) {
        const ch = String.fromCodePoint(code)
        expect(cellWidth(ch), `U+${code.toString(16)}`).toBe(1)
        expect(graphemeWidth(ch), `U+${code.toString(16)}`).toBe(1)
      }
    }
  })

  it('agrees with the grapheme segmenter on mixed text, never counting a cluster twice', () => {
    const corpus = [
      'plain ascii', '', '───┼───', '┌─ ts ────┐', ' │    ✓ Run pnpm test (exit 0)  155ms',
      '⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏ Thinking…', '▸ Thought (4 lines) · Ctrl-T to expand', '▾ Thought (1 line)',
      '│ › prompt', '· … › ▸ ▾ ◇ ● ✓ ✗', '⚠️', 'a👨‍👩‍👧‍👦b', 'cafe\u0301', 'हिन्दी में परीक्षण', '日本',
      'a\u0007b', 'a\tb', 'a\nb', '👩‍💻 abc', '🇺🇸🇺🇸', '1️⃣x', 'ab❤️', 'a👍🏽',
    ]
    for (const text of corpus) {
      expect(cellWidth(text), JSON.stringify(text)).toBe(slowCellWidth(text))
    }
    // A safe glyph beside a combining mark, variation selector or ZWJ drops to the segmenter:
    // the fast scan must never claim the whole string is one cell per code unit.
    for (const text of ['●\u0301', '✓\uFE0F', '─\u200D─', '▸\uFE0E', '●\u20E3']) {
      expect(cellWidth(text), JSON.stringify(text)).toBe(slowCellWidth(text))
    }
    // A row built only from safe glyphs is exactly its length: box frames, braille and markers.
    expect(cellWidth('───┼───')).toBe(7)
    expect(cellWidth('┌─ ts ──────┐')).toBe(13)
    expect(cellWidth('⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏')).toBe(10)
  })

  it('wraps overflowing printable-ASCII spans in whole chunks without changing the rows', () => {
    const rows = wrapSpans([{ text: 'abcdefghij' }], 4)
    expect(rows.map(row => plain(row.spans))).toEqual(['abcd', 'efgh', 'ij'])
    expect(rows.map(row => row.softWrap === true)).toEqual([false, true, true])
    // One merged span per row: the chunk slices fold back to the run the per-character path
    // produced through `mergeSpans`.
    expect(rows.map(row => row.spans.length)).toEqual([1, 1, 1])

    // A span starting mid-row fills the room left, then continues on a fresh row.
    const mixed = wrapSpans([{ text: 'ab' }, { text: 'cdefgh', color: 'accent' }], 5)
    expect(mixed.map(row => plain(row.spans))).toEqual(['abcde', 'fgh'])
    expect(mixed[0]?.spans.map(span => [span.text, span.color])).toEqual([['ab', undefined], ['cde', 'accent']])
    expect(mixed[1]?.spans.map(span => [span.text, span.color])).toEqual([['fgh', 'accent']])

    // A span that fills the row exactly puts the next span on a fresh row.
    const exact = wrapSpans([{ text: 'abcd' }, { text: 'ef' }], 4)
    expect(exact.map(row => plain(row.spans))).toEqual(['abcd', 'ef'])

    // Chunked ASCII rows stay inside every width 4..120 and reassemble to the input.
    const longAscii = 'the quick brown fox jumps over the lazy dog '.repeat(4)
    for (let width = 4; width <= 120; width += 1) {
      const wrapped = wrapSpans([{ text: longAscii }], width)
      expect(wrapped.map(row => plain(row.spans)).join(''), `width ${width}`).toBe(longAscii)
      for (const row of wrapped) {
        expect(cellWidth(plain(row.spans)), `width ${width}`).toBeLessThanOrEqual(width)
      }
    }
    // Mixed ASCII + UI glyphs wrap and reassemble the same way on the segmenter path.
    const longMixed = '├─ ✓ Scout find the parsers · ───┼─── · ' + '⠋⠙⠹⠸'.repeat(8)
    for (let width = 4; width <= 120; width += 1) {
      const wrapped = wrapSpans([{ text: longMixed }], width)
      expect(wrapped.map(row => plain(row.spans)).join(''), `width ${width}`).toBe(longMixed)
      for (const row of wrapped) {
        expect(cellWidth(plain(row.spans)), `width ${width}`).toBeLessThanOrEqual(width)
      }
    }
  })
})
