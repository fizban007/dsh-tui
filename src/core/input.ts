/** Input editing helpers, following prompt_toolkit's Emacs bindings (freehand's editor). */

export interface EditResult { value: string; position: number }

/** Ctrl-K / kill-line: delete from the cursor to the end of the line; at a newline, delete the newline itself. */
export function killToEndOfLine(value: string, position: number): EditResult {
  const at = Math.max(0, Math.min(position, value.length))
  if (at >= value.length) return { value, position: at }
  if (value[at] === '\n') return { value: value.slice(0, at) + value.slice(at + 1), position: at }
  const lineEnd = value.indexOf('\n', at)
  return { value: value.slice(0, at) + (lineEnd === -1 ? '' : value.slice(lineEnd)), position: at }
}

/** Normalize terminal pastes: some send CR or CRLF inside pasted text. LF is the input's line separator. */
export function normalizePaste(text: string): string {
  return text.replace(/\r\n?/g, '\n')
}

/** Insert literal text at the cursor, keeping the cursor after the insertion. */
export function insertText(value: string, position: number, text: string): EditResult {
  const at = Math.max(0, Math.min(position, value.length))
  return { value: value.slice(0, at) + text + value.slice(at), position: at + text.length }
}

/** Offset of the first character of the logical line that contains *position*. */
export function lineStart(value: string, position: number): number {
  const at = Math.max(0, Math.min(position, value.length))
  if (at === 0) return 0
  const newline = value.lastIndexOf('\n', at - 1)
  return newline === -1 ? 0 : newline + 1
}

/** Offset of the end of the logical line that contains *position* (its `\n`, or the end). */
export function lineEnd(value: string, position: number): number {
  const at = Math.max(0, Math.min(position, value.length))
  if (at < value.length && value[at] === '\n') return at
  const newline = value.indexOf('\n', at)
  return newline === -1 ? value.length : newline
}

/**
 * One line up in a multi-line draft, keeping the column (clamped to the shorter line).
 * `undefined` when the cursor is already on the first line, so the caller can fall back
 * to prompt history.
 */
export function moveCursorUp(value: string, position: number): number | undefined {
  const at = Math.max(0, Math.min(position, value.length))
  const start = lineStart(value, at)
  if (start === 0) return undefined
  const column = at - start
  const previousEnd = start - 1
  const previousStart = lineStart(value, previousEnd)
  return previousStart + Math.min(column, previousEnd - previousStart)
}

/**
 * One line down in a multi-line draft, keeping the column (clamped to the shorter line).
 * `undefined` when the cursor is already on the last line, so the caller can fall back to
 * prompt history.
 */
export function moveCursorDown(value: string, position: number): number | undefined {
  const at = Math.max(0, Math.min(position, value.length))
  const end = lineEnd(value, at)
  if (end >= value.length) return undefined
  const column = at - lineStart(value, at)
  const nextStart = end + 1
  const nextEnd = lineEnd(value, nextStart)
  return nextStart + Math.min(column, nextEnd - nextStart)
}
