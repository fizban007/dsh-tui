/** Input editing helpers, following prompt_toolkit's Emacs bindings (FreeHand's editor). */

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

// ---- UTF-16-safe cursor arithmetic ------------------------------------------------------------------------- //
//
// A JS string is indexed by UTF-16 code units, so an emoji (or any astral character) is two
// of them. Naive `position - 1` / `position + 1` steps land *inside* the surrogate pair and
// leave a lone surrogate behind when the cursor is deleted around — the terminal then prints
// a replacement glyph and the draft is corrupted. Every cursor move goes through a code
// point, never a single unit.

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff
}

/** Clamp `position` into the string and snap it off the middle of a surrogate pair. */
function snapToBoundary(value: string, position: number): number {
  const at = Math.max(0, Math.min(position, value.length))
  if (at > 0 && at < value.length && isHighSurrogate(value.charCodeAt(at - 1)) && isLowSurrogate(value.charCodeAt(at))) {
    return at - 1
  }
  return at
}

/** The cursor offset one code point to the left of `position` (never 0 or below). */
export function prevCodePoint(value: string, position: number): number {
  const at = Math.max(0, Math.min(position, value.length))
  if (at === 0) return 0
  if (at >= 2 && isLowSurrogate(value.charCodeAt(at - 1)) && isHighSurrogate(value.charCodeAt(at - 2))) return at - 2
  return at - 1
}

/** The cursor offset one code point to the right of `position` (never past `value.length`). */
export function nextCodePoint(value: string, position: number): number {
  const at = Math.max(0, Math.min(position, value.length))
  if (at >= value.length) return value.length
  if (at + 1 < value.length && isHighSurrogate(value.charCodeAt(at)) && isLowSurrogate(value.charCodeAt(at + 1))) return at + 2
  return at + 1
}

/** Backspace: delete the whole code point before the cursor. */
export function deleteBackward(value: string, position: number): EditResult {
  const at = snapToBoundary(value, position)
  const start = prevCodePoint(value, at)
  return { value: value.slice(0, start) + value.slice(at), position: start }
}

/** Delete: remove the whole code point at the cursor. */
export function deleteForward(value: string, position: number): EditResult {
  const at = snapToBoundary(value, position)
  const end = nextCodePoint(value, at)
  return { value: value.slice(0, at) + value.slice(end), position: at }
}

/** How many code points `value[start, end)` holds: the column unit `↑`/`↓` keeps. */
function countCodePoints(value: string, start: number, end: number): number {
  let count = 0
  for (let index = start; index < end; index = nextCodePoint(value, index)) count += 1
  return count
}

/** The offset `count` code points into `value[start, end)`, clamped to the line and to a boundary. */
function offsetAtColumn(value: string, start: number, end: number, count: number): number {
  let index = start
  for (let step = 0; step < count && index < end; step += 1) index = Math.min(nextCodePoint(value, index), end)
  return snapToBoundary(value, index)
}

/**
 * One line up in a multi-line draft, keeping the column (clamped to the shorter line).
 * Columns count code points, and the landing offset is always a code-point boundary, so an
 * emoji never gets cut in half by an arrow key. `undefined` when the cursor is already on
 * the first line, so the caller can fall back to prompt history.
 */
export function moveCursorUp(value: string, position: number): number | undefined {
  const at = snapToBoundary(value, position)
  const start = lineStart(value, at)
  if (start === 0) return undefined
  const column = countCodePoints(value, start, at)
  const previousEnd = start - 1
  const previousStart = lineStart(value, previousEnd)
  return offsetAtColumn(value, previousStart, previousEnd, column)
}

/**
 * One line down in a multi-line draft, keeping the column (clamped to the shorter line).
 * Columns count code points, and the landing offset is always a code-point boundary.
 * `undefined` when the cursor is already on the last line, so the caller can fall back to
 * prompt history.
 */
export function moveCursorDown(value: string, position: number): number | undefined {
  const at = snapToBoundary(value, position)
  const end = lineEnd(value, at)
  if (end >= value.length) return undefined
  const column = countCodePoints(value, lineStart(value, at), at)
  const nextStart = end + 1
  const nextEnd = lineEnd(value, nextStart)
  return offsetAtColumn(value, nextStart, nextEnd, column)
}
