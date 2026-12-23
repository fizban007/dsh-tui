/** Text selection for the fullscreen transcript: pi's double/triple-click word/line ranges and cell slicing. */
import { cellWidth, type RenderedLine, type Span } from './lines.js'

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

/** The word under *col*, using Intl.Segmenter and pi's terminal word joiners (double click). */
export function wordRangeAt(text: string, col: number): Range | undefined {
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

export function lineRangeAt(text: string): Range {
  return { start: 0, end: cellWidth(text) }
}

/** Order anchor/focus (pi's getSelectionBounds): undefined when they are the same point. */
export function selectionFromPoints(anchor: SelectionPoint, focus: SelectionPoint, endBoundary: boolean): TextSelection | undefined {
  if (anchor.row === focus.row && anchor.col === focus.col) return undefined
  const anchorBefore = anchor.row < focus.row || (anchor.row === focus.row && anchor.col < focus.col)
  return anchorBefore
    ? { start: anchor, end: focus, endBoundary }
    : { start: focus, end: anchor, endBoundary }
}

/** Columns [start, end) selected on one row, or undefined when the row is outside the selection. */
export function selectionColumns(lineWidth: number, row: number, selection: TextSelection): Range | undefined {
  if (row < selection.start.row || row > selection.end.row) return undefined
  let start = 0
  let end = lineWidth
  if (row === selection.start.row) start = Math.min(selection.start.col, lineWidth)
  if (row === selection.end.row) {
    end = selection.endBoundary
      ? Math.min(selection.end.col, lineWidth)
      : Math.min(selection.end.col + 1, lineWidth)
  }
  if (end <= start) return undefined
  return { start, end }
}

/** Characters of *text* whose cells overlap [start, end). */
export function textInColumns(text: string, start: number, end: number): string {
  let out = ''
  let col = 0
  for (const ch of text) {
    const width = cellWidth(ch)
    if (col >= start && col < end) out += ch
    col += width
  }
  return out
}

/** What a drag selects: rows joined with newlines, each trimmed at the end (pi's getActiveSelectionText). */
export function selectionText(lines: RenderedLine[], selection: TextSelection): string | undefined {
  if (selection.start.row === selection.end.row && selection.start.col === selection.end.col) return undefined
  const parts: string[] = []
  for (let row = selection.start.row; row <= selection.end.row; row++) {
    const text = lineText(lines[row])
    const columns = selectionColumns(cellWidth(text), row, selection)
    parts.push(columns === undefined ? '' : textInColumns(text, columns.start, columns.end).trimEnd())
  }
  const text = parts.join('\n')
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
    for (const ch of span.text) {
      const selected = col >= start && col < end
      if (runSelected !== undefined && selected !== runSelected) {
        push(span, run, runSelected)
        run = ''
      }
      runSelected = selected
      run += ch
      col += cellWidth(ch)
    }
    if (run.length > 0 && runSelected !== undefined) push(span, run, runSelected)
  }
  return out
}

/** Paint the selection inverse onto the visible lines (freehand's reverse-video selection). */
export function applySelection(lines: RenderedLine[], selection: TextSelection): RenderedLine[] {
  return lines.map((line, row) => {
    const text = lineText(line)
    const columns = selectionColumns(cellWidth(text), row, selection)
    if (columns === undefined) return line
    return { ...line, spans: inverseSpans(line.spans, columns.start, columns.end) }
  })
}
