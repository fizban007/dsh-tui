/**
 * The fullscreen transcript's right-edge timeline rail: a two-cell column showing one
 * tick per user turn, a chevron at each end for jumping a turn up or down, and the turn
 * the viewport top sits in highlighted. Pure: it takes the transcript geometry and
 * returns the cells plus the click targets App routes.
 */
import { cellWidth, fitText, mergeSpans, type RenderedLine, type Span } from './text.js'
import type { TimelineRailMode } from './theme.js'

/** A user turn as the rail sees it: the transcript row its prompt starts on. */
export interface RailTurn {
  line: number
}

/** One rail cell: its 2-cell glyph, colour, and where clicking it jumps. */
export interface RailCell {
  text: string
  color: 'accent' | 'rule'
  /** Transcript row to scroll to; `'tail'` scrolls to the newest rows; undefined does nothing. */
  targetLine: number | 'tail' | undefined
}

/** The rail as App renders it: one cell per viewport row, top to bottom. */
export interface Rail {
  cells: RailCell[]
}

/** Columns the rail owns at the right edge of the transcript. */
export const RAIL_WIDTH = 2

const TOP = ' ▴'
const BOTTOM = ' ▾'
const TICK_ACTIVE = '━━'
const TICK_IDLE = ' ─'
const BLANK = '  '

/**
 * Whether a transcript is worth a rail at all: a narrow terminal spends too much of its
 * width on it, a one-turn session has nothing to jump between, a transcript that fits the
 * viewport never scrolls, and the `timelineRail: 'off'` layout knob disables it outright
 * (the two reserved columns are then reclaimed by the transcript).
 */
export function railEligible(geometry: {
  turnCount: number
  width: number
  viewportHeight: number
  contentHeight: number
  /** The `timelineRail` layout knob: `'off'` never draws a rail. */
  timelineRail?: TimelineRailMode
}): boolean {
  if (geometry.timelineRail === 'off') return false
  return geometry.width >= 60
    && geometry.turnCount >= 2
    && geometry.viewportHeight >= 3
    && geometry.contentHeight > geometry.viewportHeight
}

/**
 * The columns the transcript reserves for the rail: `RAIL_WIDTH` when a fullscreen
 * terminal is wide enough and the `timelineRail` knob is not `'off'`, else zero.
 * {@link railEligible} decides whether a rail is actually drawn inside those columns.
 */
export function railColumns(width: number, fullscreen: boolean, timelineRail: TimelineRailMode = 'auto'): number {
  if (!fullscreen || timelineRail === 'off' || width < 60) return 0
  return RAIL_WIDTH
}

/**
 * The rail cells for one frame.
 *
 * `turns` are the user turns in transcript order. The viewport top belongs to the last
 * turn starting at or above it (the turn being read) and its tick is the bright one.
 * When there are more turns than inner rows the window slides with the active turn and
 * pins to the tail at the bottom, so the newest turn is always represented. The top
 * chevron targets the nearest turn strictly above the viewport, the bottom chevron the
 * nearest turn strictly below it (or the tail when there is none).
 */
export function computeRail(
  turns: readonly RailTurn[],
  viewportTop: number,
  viewportHeight: number,
  maxTop: number,
): Rail {
  const rows = Math.max(1, Math.floor(viewportHeight))
  const cells: RailCell[] = []
  if (rows < 3 || turns.length === 0) {
    for (let row = 0; row < rows; row += 1) cells.push({ text: BLANK, color: 'rule', targetLine: undefined })
    return { cells }
  }
  const inner = rows - 2
  let activeIndex = -1
  for (let index = 0; index < turns.length; index += 1) {
    const turn = turns[index]
    if (turn !== undefined && turn.line <= viewportTop) activeIndex = index
  }
  if (activeIndex < 0) activeIndex = 0
  const atBottom = viewportTop >= maxTop
  let windowStart = Math.max(0, Math.min(turns.length - inner, activeIndex - Math.floor(inner / 2)))
  if (turns.length > inner && atBottom) windowStart = turns.length - inner

  let aboveLine: number | undefined
  for (const turn of turns) if (turn.line < viewportTop) aboveLine = turn.line
  cells.push({ text: TOP, color: 'rule', targetLine: aboveLine })

  for (let row = 0; row < inner; row += 1) {
    const turn = turns[windowStart + row]
    if (turn === undefined) {
      cells.push({ text: BLANK, color: 'rule', targetLine: undefined })
      continue
    }
    const active = windowStart + row === activeIndex
    cells.push({ text: active ? TICK_ACTIVE : TICK_IDLE, color: active ? 'accent' : 'rule', targetLine: turn.line })
  }

  let belowLine: number | 'tail' | undefined = 'tail'
  for (const turn of turns) {
    if (turn.line > viewportTop) { belowLine = turn.line; break }
  }
  cells.push({ text: BOTTOM, color: 'rule', targetLine: belowLine })
  return { cells }
}

/**
 * Lay the rail onto the visible transcript rows: every row is padded (or clamped) to
 * exactly `contentWidth` cells and gets its 2-cell rail cell appended, so the frame is
 * `contentWidth + 2 === width` cells wide on every row and the rail can never wrap a row
 * into a second screen line. Row metadata (click, decor, softWrap) is preserved; the
 * rail cell itself is decoration, added after the selection highlight is painted.
 *
 * The rows handed in are expected to be **already sanitized at `contentWidth`**
 * (`safeRows(rows, contentWidth)`): the padding is plain spaces and the rail cell is one of
 * the static, control-free glyphs this module owns, so the returned rows are final —
 * terminal-safe, `contentWidth + 2` cells wide, no embedded newline — and the paint site
 * does not need to run `sanitizeRow` over every viewport row again on each frame (v0.5.6
 * Phase 2). Spans are merged exactly as `sanitizeRow` would, so the row structure matches
 * the previous `safeRows(applyRail(…), width)` pipeline. A row wider than `contentWidth`
 * (an unsanitized caller) is still clamped with {@link fitText} instead of overflowing.
 */
export function applyRail(lines: readonly RenderedLine[], rail: Rail, contentWidth: number): RenderedLine[] {
  const width = Math.max(4, Math.floor(contentWidth))
  const out: RenderedLine[] = []
  for (let row = 0; row < rail.cells.length; row += 1) {
    const line = lines[row] ?? { spans: [] as Span[] }
    const cell = rail.cells[row] ?? { text: BLANK, color: 'rule' as const, targetLine: undefined }
    const spans: Span[] = [...line.spans]
    let used = cellWidth(spans.map(span => span.text).join(''))
    if (used > width) {
      const clamped: Span[] = [{ text: fitText(spans.map(span => span.text).join(''), width) }]
      spans.length = 0
      spans.push(...clamped)
      used = cellWidth(clamped[0]?.text ?? '')
    }
    if (used < width) spans.push({ text: ' '.repeat(width - used) })
    // The rail cell is static chrome: ` ▴`, ` ▾`, `━━`, ` ─` or two spaces, all single-cell
    // glyphs with no control bytes, so it can never need sanitizing.
    spans.push({ text: cell.text, color: cell.color })
    out.push({ ...line, spans: mergeSpans(spans) })
  }
  return out
}
