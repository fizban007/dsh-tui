/** Text selection for the fullscreen transcript: pi's double/triple-click word/line ranges and cell slicing. */
import { cellWidth, graphemeSegments, graphemeWidth, type RenderedLine, type Span } from './text.js'

export interface SelectionPoint { row: number; col: number }

export interface TextSelection {
  start: SelectionPoint
  /** Exclusive when `endBoundary` is true (word/line ranges), else inclusive. */
  end: SelectionPoint
  endBoundary: boolean
}

export interface Range { start: number; end: number }

const WORD_JOINERS = new Set(['/', '-', '+', '\\', '~', '_', '.'])
let wordSegmenter: Intl.Segmenter | undefined

export function lineText(line: RenderedLine | undefined): string {
  return line === undefined ? '' : line.spans.map(span => span.text).join('')
}

/**
 * Leading cells of decoration on a row (its ` │    ` gutter, a ` › ` prompt mark): the
 * part of a rendered line that is framing, not text. 0 when the row carries none.
 */
export function decorWidth(line: RenderedLine | undefined): number {
  const decor = line?.decor
  return typeof decor === 'number' && Number.isFinite(decor) && decor > 0 ? Math.floor(decor) : 0
}

/** A row's text without its leading decoration — what a copy or a triple-click yields. */
export function lineContent(line: RenderedLine | undefined): string {
  const text = lineText(line)
  const decor = decorWidth(line)
  return decor === 0 ? text : textInColumns(text, decor, cellWidth(text))
}

/**
 * The word under *col*, using Intl.Segmenter and pi's terminal word joiners (double click).
 *
 * `decor` is the row's decoration width: a click in the gutter (`col < decor`) picks the
 * first word of the text rather than the `│` of the gutter itself.
 */
export function wordRangeAt(text: string, rawCol: number, decor = 0): Range | undefined {
  const col = Math.max(rawCol, decor > 0 ? decor : 0)
  wordSegmenter ??= new Intl.Segmenter(undefined, { granularity: 'word' })
  const segments: Array<{ start: number; end: number; selectable: boolean; joiner: boolean }> = []
  let start = 0
  for (const segment of wordSegmenter.segment(text)) {
    const end = start + cellWidth(segment.segment)
    const joiner = WORD_JOINERS.has(segment.segment)
    segments.push({ start, end, selectable: segment.isWordLike === true || joiner, joiner })
    start = end
  }
  const index = segments.findIndex(segment => col >= segment.start && col < segment.end)
  if (index < 0) return undefined
  const clicked = segments[index]!
  const canJoin = (left: typeof clicked, right: typeof clicked): boolean =>
    left.selectable && right.selectable && (left.joiner || right.joiner)
  let selectionStart = clicked.start
  let selectionEnd = clicked.end
  for (let i = index; i > 0 && canJoin(segments[i - 1]!, segments[i]!); i--) selectionStart = segments[i - 1]!.start
  for (let i = index; i < segments.length - 1 && canJoin(segments[i]!, segments[i + 1]!); i++) selectionEnd = segments[i + 1]!.end
  return { start: selectionStart, end: selectionEnd }
}

/** The whole line as a range — its text, after any leading decoration (`decor` cells). */
export function lineRangeAt(text: string, decor = 0): Range {
  return { start: decor > 0 ? Math.min(decor, cellWidth(text)) : 0, end: cellWidth(text) }
}

/** Order anchor/focus (pi's getSelectionBounds): undefined when they are the same point. */
export function selectionFromPoints(anchor: SelectionPoint, focus: SelectionPoint, endBoundary: boolean): TextSelection | undefined {
  if (anchor.row === focus.row && anchor.col === focus.col) return undefined
  const anchorBefore = anchor.row < focus.row || (anchor.row === focus.row && anchor.col < focus.col)
  return anchorBefore
    ? { start: anchor, end: focus, endBoundary }
    : { start: focus, end: anchor, endBoundary }
}

/**
 * Columns [start, end) selected on one row, or undefined when the row is outside the
 * selection (or nothing of its text is). `decor` is the row's leading decoration width:
 * the selection starts at the text, never in the gutter, so a drag over an indented block
 * copies the text alone.
 */
export function selectionColumns(lineWidth: number, row: number, selection: TextSelection, decor = 0): Range | undefined {
  if (row < selection.start.row || row > selection.end.row) return undefined
  const floor = decor > 0 ? Math.min(Math.floor(decor), lineWidth) : 0
  let start = floor
  let end = lineWidth
  if (row === selection.start.row) start = Math.min(Math.max(selection.start.col, floor), lineWidth)
  if (row === selection.end.row) {
    end = selection.endBoundary
      ? Math.min(selection.end.col, lineWidth)
      : Math.min(selection.end.col + 1, lineWidth)
  }
  if (end <= start) return undefined
  return { start, end }
}

/**
 * Whether a grapheme cluster of `width` cells that begins at column `col` is part of the
 * selected range [start, end).
 *
 * Selection walks the same units the row was measured in (`graphemeSegments` +
 * `graphemeWidth`), so a wide cluster — a ZWJ emoji like `👩‍💻`, a flag, a CJK ideograph, or
 * a base with its combining mark (`e\u0301`) — is selected whole when any of its cells is
 * and never half-copied (`👩‍💻 abc.t`). A zero-width cluster (a combining mark with no base
 * of its own) belongs to the cell it sits at, so it is kept when that cell is selected.
 */
function clusterSelected(col: number, width: number, start: number, end: number): boolean {
  if (col >= end) return false
  return width === 0 ? col >= start : col + width > start
}

/** Characters of *text* whose cells overlap [start, end), one grapheme cluster at a time. */
export function textInColumns(text: string, start: number, end: number): string {
  let out = ''
  let col = 0
  for (const cluster of graphemeSegments(text)) {
    const width = graphemeWidth(cluster)
    if (clusterSelected(col, width, start, end)) out += cluster
    col += width
  }
  return out
}

/**
 * What a drag selects: the rows joined the way they were written: hard breaks become
 * newlines, each line trimmed at the end (pi's getActiveSelectionText), while a soft-wrapped
 * continuation joins onto the row above with nothing between them — the break was only the
 * terminal's width, so a copied URL or sentence comes out whole.
 *
 * A row's leading decoration (its gutter) is never copied, and a row that is nothing but
 * decoration — a bare ` │` spacer — contributes an empty line.
 */
export function selectionText(lines: RenderedLine[], selection: TextSelection): string | undefined {
  if (selection.start.row === selection.end.row && selection.start.col === selection.end.col) return undefined
  const chunks: string[] = []
  /** Whether the row before this one was selected all the way to its last cell. */
  let previousToEnd = false
  for (let row = selection.start.row; row <= selection.end.row; row++) {
    const line = lines[row]
    const text = lineText(line)
    const lineWidth = cellWidth(text)
    const columns = selectionColumns(lineWidth, row, selection, decorWidth(line))
    const piece = columns === undefined ? '' : textInColumns(text, columns.start, columns.end)
    // A wrapped continuation of a row that was selected to its end is the same logical
    // line: glue it on and keep the previous row's trailing space (the word break).
    const continues = row > selection.start.row && line?.softWrap === true && previousToEnd
    if (continues && chunks.length > 0) {
      chunks[chunks.length - 1] += piece
    } else {
      const last = chunks.length - 1
      if (last >= 0) chunks[last] = chunks[last]!.trimEnd()
      chunks.push(piece)
    }
    previousToEnd = columns !== undefined && columns.end >= lineWidth
  }
  const last = chunks.length - 1
  if (last >= 0) chunks[last] = chunks[last]!.trimEnd()
  const text = chunks.join('\n')
  return text.length === 0 ? undefined : text
}

function inverseSpans(spans: Span[], start: number, end: number): Span[] {
  const out: Span[] = []
  const push = (base: Span, text: string, selected: boolean): void => {
    if (text.length === 0) return
    const style: Span = { ...base, text }
    if (selected) style.inverse = true
    const last = out[out.length - 1]
    if (last !== undefined && last.inverse === style.inverse && last.color === style.color && last.bg === style.bg
      && last.bold === style.bold && last.dim === style.dim && last.italic === style.italic && last.underline === style.underline) {
      last.text += text
      return
    }
    out.push(style)
  }
  let col = 0
  for (const span of spans) {
    let run = ''
    let runSelected: boolean | undefined
    // Grapheme clusters, not code points: the highlight has to split where the row was
    // measured (`cellWidth`), so a ZWJ emoji or a base with its combining mark is painted
    // as one unit and matches what a copy of the same columns yields.
    for (const cluster of graphemeSegments(span.text)) {
      const width = graphemeWidth(cluster)
      const selected = clusterSelected(col, width, start, end)
      if (runSelected !== undefined && selected !== runSelected) {
        push(span, run, runSelected)
        run = ''
      }
      runSelected = selected
      run += cluster
      col += width
    }
    if (run.length > 0 && runSelected !== undefined) push(span, run, runSelected)
  }
  return out
}

/**
 * Paint the selection inverse onto the visible lines (FreeHand's reverse-video selection).
 * The highlight starts at the row's text: the gutter is never painted as selected, which
 * is what gets copied.
 */
export function applySelection(lines: RenderedLine[], selection: TextSelection): RenderedLine[] {
  return lines.map((line, row) => {
    const text = lineText(line)
    const columns = selectionColumns(cellWidth(text), row, selection, decorWidth(line))
    if (columns === undefined) return line
    return { ...line, spans: inverseSpans(line.spans, columns.start, columns.end) }
  })
}
