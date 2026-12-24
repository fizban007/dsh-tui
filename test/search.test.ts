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
