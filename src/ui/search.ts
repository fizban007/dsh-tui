/**
 * Ctrl+F transcript search: finding matches across the rendered transcript, painting
 * the visible ones and drawing the search bar. Pure: everything here takes rendered
 * lines and returns rendered lines, so it is testable without a terminal.
 */
import { cellWidth, mergeSpans, type RenderedLine, type Span } from './text.js'

/** One match: the transcript row and the `[start, end)` cell columns of the hit. */
export interface SearchMatch {
  row: number
  /** First cell column of the match, never inside the row's decoration. */
  start: number
  /** One past the last cell column of the match. */
  end: number
}

function decorOf(line: RenderedLine): number {
  const decor = line.decor
  return typeof decor === 'number' && Number.isFinite(decor) && decor > 0 ? Math.floor(decor) : 0
}

function plainText(line: RenderedLine): string {
  return line.spans.map(span => span.text).join('')
}

/**
 * Case-insensitive substring matches across the transcript rows, in cell columns
 * (`[start, end)`): the decoration at the head of a row (a gutter, a code rail) is
 * chrome, so a match never starts inside it. Matching is per row — the search does
 * not span a soft wrap — and overlapping hits are all reported.
 */
/** Printable ASCII: one UTF-16 unit per character, one cell each. */
const PRINTABLE_ASCII = /^[\x20-\x7e]*$/
/**
 * `Σ` is the only code point whose default lowercase depends on its neighbours (final sigma:
 * `'ΑΣ'.toLowerCase()` is `'ας'`, while lowercasing character by character keeps `'σ'`).
 */
const FINAL_SIGMA_BASE = '\u03a3'

export function findMatches(lines: readonly RenderedLine[], query: string): SearchMatch[] {
  const queryLower = query.toLowerCase()
  const needle = [...queryLower]
  if (needle.length === 0) return []
  const asciiQuery = PRINTABLE_ASCII.test(queryLower)
  const out: SearchMatch[] = []
  lines.forEach((line, row) => {
    const text = plainText(line)
    if (text.length === 0) return
    // Fast negative (v0.5.6 Phase 2): a row whose lowercased text does not contain the
    // lowercased query cannot hold a match, so it is dropped before its code points are
    // spread and every character's cell width is measured — the whole cost of a search over
    // a long transcript is then paid only by rows that can actually match. Lowercasing is
    // context-free for every code point except `Σ` (final sigma), so a row carrying one
    // skips the pre-filter and reaches the exact per-character loop, where the two can
    // disagree. Whole-string lowercasing may expand a character (`İ` → `i̇`), which only
    // makes `includes` answer true, never falsely false.
    const lowerText = text.toLowerCase()
    const contains = lowerText.includes(queryLower)
    if (!contains && !text.includes(FINAL_SIGMA_BASE)) return
    const decor = decorOf(line)
    // Printable-ASCII row and query: every character is exactly one cell, so the cell column
    // equals the character index and the per-character loop reduces to overlapping substrings
    // of the lowercased text. Reports exactly the matches the general path finds.
    if (asciiQuery && contains && PRINTABLE_ASCII.test(text) && needle.length === queryLower.length) {
      let from = 0
      for (;;) {
        const index = lowerText.indexOf(queryLower, from)
        if (index < 0) break
        const end = index + needle.length
        if (end > decor) out.push({ row, start: Math.max(index, decor), end })
        from = index + 1
      }
      return
    }
    const chars = [...text]
    const lower = chars.map(ch => ch.toLowerCase())
    // Cell column at every character boundary: `columns[i]` is where char `i` starts.
    const columns: number[] = [0]
    for (const ch of chars) columns.push((columns[columns.length - 1] ?? 0) + cellWidth(ch))
    for (let index = 0; index + needle.length <= chars.length; index += 1) {
      let hit = true
      for (let offset = 0; offset < needle.length; offset += 1) {
        if (lower[index + offset] !== needle[offset]) { hit = false; break }
      }
      if (!hit) continue
      const start = columns[index] ?? 0
      const end = columns[index + needle.length] ?? start
      if (end <= decor) continue
      out.push({ row, start: Math.max(start, decor), end })
    }
  })
  return out
}

/** Paint `[start, end)` cells of a row with the highlight style, keeping the rest as is. */
function paintRange(spans: Span[], start: number, end: number, highlight: { bg: string; color?: string; bold?: boolean }): Span[] {
  const out: Span[] = []
  let column = 0
  for (const span of spans) {
    let run = ''
    let runPainted: boolean | undefined
    const flush = (): void => {
      if (run.length === 0) return
      if (runPainted === true) {
        out.push({
          ...span,
          text: run,
          bg: highlight.bg,
          ...(highlight.color === undefined ? {} : { color: highlight.color }),
          ...(highlight.bold === true ? { bold: true } : {}),
        })
      } else {
        out.push({ ...span, text: run })
      }
      run = ''
    }
    for (const ch of span.text) {
      const painted = column >= start && column < end
      if (runPainted !== undefined && painted !== runPainted) flush()
      runPainted = painted
      run += ch
      column += cellWidth(ch)
    }
    flush()
  }
  return mergeSpans(out)
}

/**
 * Highlight the matches that fall inside the visible window: the active match goes
 * reverse-video-ish (`bg: 'accent'`, bold) and every other visible one on the band in
 * the accent colour. `lines` is the visible slice, `sliceTop` the transcript row index
 * of its first entry — so matches outside the window are left alone and rows without a
 * match keep their identity.
 */
export function highlightMatches(
  lines: readonly RenderedLine[],
  matches: readonly SearchMatch[],
  activeIndex: number,
  sliceTop: number,
): RenderedLine[] {
  const out = [...lines]
  const active = matches[activeIndex]
  for (const match of matches) {
    const row = match.row - sliceTop
    if (row < 0 || row >= out.length) continue
    const line = out[row]
    if (line === undefined) continue
    const isActive = active !== undefined
      && active.row === match.row && active.start === match.start && active.end === match.end
    const style = isActive
      ? { bg: 'accent', bold: true }
      : { bg: 'band', color: 'accent' }
    out[row] = { ...line, spans: paintRange(line.spans, match.start, match.end, style) }
  }
  return out
}

function clipSpans(spans: Span[], width: number): Span[] {
  const clipped: Span[] = []
  let used = 0
  for (const span of spans) {
    let text = ''
    for (const ch of span.text) {
      const cell = cellWidth(ch)
      if (used + cell > width) break
      text += ch
      used += cell
    }
    if (text.length > 0) clipped.push({ ...span, text })
  }
  return clipped
}

/**
 * The bottom-row search bar: the query, where the cursor is in the matches and the
 * keys that move it. One row, never wider than `width`, never a newline.
 */
export function searchBarLine(
  query: string,
  matchCount: number,
  activeIndex: number,
  width: number,
): RenderedLine {
  const safeWidth = Math.max(4, Math.floor(width))
  const head: Span[] = [{ text: ' / ', color: 'accent', bold: true }]
  const querySpan: Span = { text: query, bold: true }
  const typed = query.trim().length > 0
  const status: Span = !typed
    ? { text: 'type to search · enter next · esc close', dim: true }
    : matchCount === 0
      ? { text: 'no matches · esc close', color: 'warn' }
      : {
          text: `${Math.min(matchCount, Math.max(1, activeIndex + 1))}/${matchCount} · enter next · ctrl+p prev · esc close`,
          dim: true,
        }
  const spans: Span[] = [...head, querySpan, { text: '  ' }, status]
  // The query is the only part that can be arbitrarily long: shorten it first so the
  // count and the key hints stay visible, then clip whatever does not fit at all.
  const used = cellWidth(' / ') + cellWidth('  ') + cellWidth(status.text)
  const queryRoom = safeWidth - used
  if (queryRoom < cellWidth(query)) {
    const chars = [...query]
    let fitted = ''
    let column = 0
    for (let index = 0; index < chars.length; index += 1) {
      const cell = cellWidth(chars[index] ?? '')
      if (column + cell > Math.max(1, queryRoom - 1)) break
      fitted += chars[index] ?? ''
      column += cell
    }
    querySpan.text = queryRoom >= 4 ? `${fitted}…` : ''
  }
  return { spans: clipSpans(spans.filter(span => span.text.length > 0), safeWidth), decor: Math.min(3, safeWidth) }
}
