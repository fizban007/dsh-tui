import { describe, expect, it } from 'vitest'
import { findMatches, highlightMatches, searchBarLine } from '../src/ui/search.js'
import { cellWidth, plain, type RenderedLine } from '../src/ui/lines.js'

const line = (text: string, extra: Partial<RenderedLine> = {}): RenderedLine => ({ spans: [{ text }], ...extra })

describe('findMatches', () => {
  it('finds case-insensitive matches across rows with their cell columns', () => {
    const lines = [line('Needle here'), line('nothing'), line('a needle and a NEEDLE')]
    expect(findMatches(lines, 'needle')).toEqual([
      { row: 0, start: 0, end: 6 },
      { row: 2, start: 2, end: 8 },
      { row: 2, start: 15, end: 21 },
    ])
  })

  it('reports overlapping matches', () => {
    expect(findMatches([line('aaa')], 'aa')).toEqual([
      { row: 0, start: 0, end: 2 },
      { row: 0, start: 1, end: 3 },
    ])
  })

  it('measures matches in cells, not utf-16 units, for wide characters', () => {
    // Each CJK character is two cells wide.
    const matches = findMatches([line('日本語 needle')], 'needle')
    expect(matches).toEqual([{ row: 0, start: 7, end: 13 }])
  })

  it('never starts a match inside the row decoration', () => {
    // ` │ ` is decoration: the content begins at column 3. A `│` in the gutter must not
    // match, while the same character in the text does.
    const lines = [line(' │ │ pipe', { decor: 3 })]
    const matches = findMatches(lines, '│')
    expect(matches).toEqual([{ row: 0, start: 3, end: 4 }])
  })

  it('searches spans split by style as one string', () => {
    const styled: RenderedLine = {
      spans: [{ text: 'the nee', bold: true }, { text: 'dle', color: 'accent' }],
    }
    expect(findMatches([styled], 'needle')).toEqual([{ row: 0, start: 4, end: 10 }])
  })

  it('returns nothing for an empty query or empty input', () => {
    expect(findMatches([line('anything')], '')).toEqual([])
    expect(findMatches([], 'anything')).toEqual([])
  })

  /**
   * The per-character reference matcher `findMatches` has always used, kept verbatim as the
   * oracle for its fast paths (lowercase pre-filter, ASCII substring scan): the optimised
   * version must report exactly the same rows and cell columns for every input.
   */
  const referenceFindMatches = (lines: readonly RenderedLine[], query: string): Array<{ row: number; start: number; end: number }> => {
    const needle = [...query.toLowerCase()]
    if (needle.length === 0) return []
    const out: Array<{ row: number; start: number; end: number }> = []
    lines.forEach((row, index) => {
      const text = row.spans.map(span => span.text).join('')
      if (text.length === 0) return
      const chars = [...text]
      const lower = chars.map(ch => ch.toLowerCase())
      const columns: number[] = [0]
      for (const ch of chars) columns.push((columns[columns.length - 1] ?? 0) + cellWidth(ch))
      const decor = typeof row.decor === 'number' && row.decor > 0 ? Math.floor(row.decor) : 0
      for (let start = 0; start + needle.length <= chars.length; start += 1) {
        let hit = true
        for (let offset = 0; offset < needle.length; offset += 1) {
          if (lower[start + offset] !== needle[offset]) { hit = false; break }
        }
        if (!hit) continue
        const from = columns[start] ?? 0
        const to = columns[start + needle.length] ?? from
        if (to <= decor) continue
        out.push({ row: index, start: Math.max(from, decor), end: to })
      }
    })
    return out
  }

  it('matches wide, emoji and case-insensitive rows with exact cell columns', () => {
    // CJK is two cells, an emoji (astral, emoji presentation) is two cells, ASCII one.
    expect(findMatches([line('日本語 needle')], 'NEEDLE')).toEqual([{ row: 0, start: 7, end: 13 }])
    expect(findMatches([line('🚀 needle 🚀 needle')], 'needle')).toEqual([
      { row: 0, start: 3, end: 9 },
      { row: 0, start: 13, end: 19 },
    ])
    // Multi-match rows report every hit, overlapping ones included, and non-matching rows
    // contribute nothing.
    const rows = [line('nothing here'), line('AbC abc ABC'), line('unrelated'), line('abcabc')]
    expect(findMatches(rows, 'abc')).toEqual([
      { row: 1, start: 0, end: 3 },
      { row: 1, start: 4, end: 7 },
      { row: 1, start: 8, end: 11 },
      { row: 3, start: 0, end: 3 },
      { row: 3, start: 3, end: 6 },
    ])
  })

  it('keeps context-sensitive and expanding Unicode case mappings exact', () => {
    // Final sigma: `'ΑΣ'.toLowerCase()` is `'ας'`, while lowercasing per character keeps
    // `'σ'` — the row therefore must not be dropped by the lowercase pre-filter when the
    // query is `'Ασ'` (whose lowercase is `'ασ'`).
    expect(findMatches([line('ΑΣ')], 'Ασ')).toEqual([{ row: 0, start: 0, end: 2 }])
    // `İ` lowercases to two code points (`i̇`), which never equals the single code point `i`
    // the per-character matcher compares against — no match for `'i'` on `'İ'`.
    expect(findMatches([line('İ')], 'i')).toEqual([])
    // …while a de-composed `i` + combining dot matches the two code points of `'İ'`.
    expect(findMatches([line(`i${'\u0307'}x`)], 'İ')).toEqual([{ row: 0, start: 0, end: 1 }])
  })

  it('agrees with the per-character reference matcher on every corpus entry', () => {
    const rows: RenderedLine[] = [
      line('plain ascii row with needle and NEEDLE'),
      line('日本語 needle テスト'),
      line('🚀🚀 needle 🚀'),
      line('e\u0301 combining needle'), // e + combining acute
      line('ΑΣ needle ας'), // final sigma in the row
      line('İstanbul needle'),
      line(' │ needle in body', { decor: 3 }),
      line(' │ │ needle', { decor: 3 }),
      line('aaa'),
      line('no hit at all'),
      { spans: [{ text: 'styled nee', bold: true }, { text: 'dle tail', color: 'accent' }] },
    ]
    const queries = ['needle', 'NEEDLE', 'NeEdLe', 'aaa', 'aa', '日', '🚀', 'İ', 'i', 'Ασ', 'ας', 'σ', ' ', 'zzz', '', 'e\u0301', 'missing']
    for (const query of queries) {
      expect(findMatches(rows, query), `query ${JSON.stringify(query)}`).toEqual(referenceFindMatches(rows, query))
    }
  })
})

describe('highlightMatches', () => {
  it('paints the active match bright and the others on the band', () => {
    const lines = [line('one needle here'), line('second needle')]
    const matches = findMatches(lines, 'needle')
    const painted = highlightMatches(lines, matches, 1, 0)
    const findSpan = (row: RenderedLine, text: string): { bg?: string; color?: string; bold?: boolean } | undefined =>
      row.spans.find(span => span.text === text)
    expect(findSpan(painted[0]!, 'needle')).toEqual({ text: 'needle', bg: 'band', color: 'accent' })
    expect(findSpan(painted[1]!, 'needle')).toEqual({ text: 'needle', bg: 'accent', bold: true })
    // The surrounding text is untouched.
    expect(painted[0]!.spans.find(span => span.text.startsWith('one '))).toBeDefined()
  })

  it('only paints the rows inside the visible window', () => {
    const lines = [line('needle a'), line('needle b'), line('needle c')]
    const matches = findMatches(lines, 'needle')
    // The window starts at transcript row 1, and the active match (index 1) is the one
    // on that row: it is bright, the row below it carries the band, and the row above
    // the window is not part of the painted slice at all.
    const painted = highlightMatches(lines.slice(1), matches, 1, 1)
    expect(painted[0]!.spans.find(span => span.text === 'needle')?.bg).toBe('accent')
    expect(painted[1]!.spans.find(span => span.text === 'needle')?.bg).toBe('band')
    // Nothing painted a row that is not in the window.
    expect(painted).toHaveLength(2)
  })

  it('paints two matches on the same row independently', () => {
    const lines = [line('needle and needle')]
    const matches = findMatches(lines, 'needle')
    const painted = highlightMatches(lines, matches, 0, 0)
    expect(painted[0]!.spans.filter(span => span.bg === 'accent' || span.bg === 'band')).toHaveLength(2)
    expect(painted[0]!.spans.filter(span => span.bg === 'accent')).toHaveLength(1)
    expect(painted[0]!.spans.filter(span => span.bg === 'band')).toHaveLength(1)
  })

  it('leaves rows without a match identical (identity preserved)', () => {
    const lines = [line('plain'), line('needle')]
    const matches = findMatches(lines, 'needle')
    const painted = highlightMatches(lines, matches, 0, 0)
    expect(painted[0]).toBe(lines[0])
    expect(painted[1]).not.toBe(lines[1])
  })
})

describe('searchBarLine', () => {
  it('shows the query, the active position and the keys', () => {
    const bar = searchBarLine('needle', 12, 2, 100)
    const text = plain(bar.spans)
    expect(text).toContain(' / needle')
    expect(text).toContain('3/12')
    expect(text).toContain('enter next')
    expect(text).toContain('ctrl+p prev')
    expect(text).toContain('esc close')
  })

  it('says so when nothing matches', () => {
    const text = plain(searchBarLine('zzz', 0, 0, 80).spans)
    expect(text).toContain(' / zzz')
    expect(text).toContain('no matches')
    expect(text).toContain('esc close')
  })

  it('prompts for a query while the query is empty or blank', () => {
    expect(plain(searchBarLine('', 0, 0, 80).spans)).toContain('type to search')
    expect(plain(searchBarLine('   ', 0, 0, 80).spans)).toContain('type to search')
  })

  it('never exceeds the width and never carries a newline, at any terminal size', () => {
    for (const width of [8, 16, 24, 40, 63, 100]) {
      for (const [query, count] of [['', 0], ['x', 0], ['needle', 12], ['a'.repeat(120), 3]] as const) {
        const bar = searchBarLine(query, count, 1, width)
        const text = plain(bar.spans)
        expect(text.includes('\n')).toBe(false)
        expect(cellWidth(text)).toBeLessThanOrEqual(width)
      }
    }
  })

  it('keeps the count visible by shortening a long query', () => {
    const text = plain(searchBarLine('n'.repeat(80), 7, 0, 60).spans)
    expect(cellWidth(text)).toBeLessThanOrEqual(60)
    expect(text).toContain('1/7')
  })
})
