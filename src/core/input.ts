/** Input editing helpers, following prompt_toolkit's Emacs bindings (FreeHand's editor). */
import type { InlineImage } from './images.js'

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

// ---- word-level movement/deletion -------------------------------------------------------------------------- //
//
// Words are whitespace-delimited runs of code points, exactly the unit Ctrl-W has always
// deleted (`\S+\s*$`): punctuation and emoji belong to the run beside them, while newlines
// and spaces separate words. Every offset is a code-point boundary.

const WHITESPACE_CHAR = /^\s$/u

function isWhitespaceChar(char: string): boolean {
  return WHITESPACE_CHAR.test(char)
}

/** The cursor offset at the start of the word before `position`, skipping whitespace first. */
export function moveWordBackward(value: string, position: number): number {
  let at = snapToBoundary(value, position)
  while (at > 0) {
    const previous = prevCodePoint(value, at)
    if (!isWhitespaceChar(value.slice(previous, at))) break
    at = previous
  }
  while (at > 0) {
    const previous = prevCodePoint(value, at)
    if (isWhitespaceChar(value.slice(previous, at))) break
    at = previous
  }
  return at
}

/**
 * The cursor offset at the end of the word after `position`: from inside a word it moves
 * to that word's end, and from whitespace it skips whitespace and moves past the next word.
 */
export function moveWordForward(value: string, position: number): number {
  const at = snapToBoundary(value, position)
  if (at >= value.length) return value.length
  let index = at
  const next = nextCodePoint(value, index)
  if (isWhitespaceChar(value.slice(index, next))) {
    while (index < value.length) {
      const end = nextCodePoint(value, index)
      if (!isWhitespaceChar(value.slice(index, end))) break
      index = end
    }
  }
  while (index < value.length) {
    const end = nextCodePoint(value, index)
    if (isWhitespaceChar(value.slice(index, end))) break
    index = end
  }
  return index
}

/** Backspace-word (Ctrl-W): delete the word and trailing whitespace before the cursor. */
export function deleteWordBackward(value: string, position: number): EditResult {
  const at = snapToBoundary(value, position)
  const start = moveWordBackward(value, at)
  if (start === at) return { value, position: at }
  return { value: value.slice(0, start) + value.slice(at), position: start }
}

/** Delete-word-forward (Alt-D): delete the word after the cursor, keeping the cursor put. */
export function deleteWordForward(value: string, position: number): EditResult {
  const at = snapToBoundary(value, position)
  const end = moveWordForward(value, at)
  if (end === at) return { value, position: at }
  return { value: value.slice(0, at) + value.slice(end), position: at }
}

// ---- bounded draft undo & stash ---------------------------------------------------------------------------- //

/**
 * One reversible draft state: the text, the cursor offset and any attached image pills
 * (`[Image #N]`) it carries, so undo and stash restore an image with its token.
 */
export interface DraftSnapshot {
  value: string
  cursor: number
  images?: ReadonlyMap<number, InlineImage>
}

/** Maximum undo snapshots retained; the oldest are dropped first. */
export const MAX_UNDO_SNAPSHOTS = 50

function sameDraft(a: DraftSnapshot, b: DraftSnapshot): boolean {
  return a.value === b.value && a.cursor === b.cursor && sameImages(a.images, b.images)
}

function sameImages(
  a: ReadonlyMap<number, InlineImage> | undefined,
  b: ReadonlyMap<number, InlineImage> | undefined,
): boolean {
  if (a === b) return true
  if (a === undefined || b === undefined) return false
  if (a.size !== b.size) return false
  for (const [id, image] of a) if (b.get(id) !== image) return false
  return true
}

function clampSnapshot(snapshot: DraftSnapshot): DraftSnapshot {
  const value = typeof snapshot.value === 'string' ? snapshot.value : ''
  const cursor = Number.isFinite(snapshot.cursor)
    ? Math.max(0, Math.min(value.length, Math.floor(snapshot.cursor)))
    : value.length
  const images = snapshot.images === undefined ? undefined : new Map(snapshot.images)
  return { value, cursor, ...(images === undefined ? {} : { images }) }
}

function codePointLength(text: string): number {
  let count = 0
  for (let index = 0; index < text.length; index = nextCodePoint(text, index)) count += 1
  return count
}

/**
 * Small bounded undo history for the prompt draft (`Ctrl+Z`).
 *
 * Each entry is the snapshot to restore: the state before a distinct edit. Consecutive
 * single-code-point inserts coalesce while they stay in the same run (typing a word is one
 * undo step); a new word after whitespace, a cursor jump, or any destructive/bulk edit
 * starts a fresh undo point. `record()` is for those distinct edits (Ctrl-U/W/K, paste,
 * editor return, Esc clear, deletions).
 */
export class DraftUndoStack {
  private entries: DraftSnapshot[] = []
  private typingEnd: DraftSnapshot | undefined
  private readonly limit: number

  constructor(limit: number = MAX_UNDO_SNAPSHOTS) {
    const bounded = Number.isFinite(limit) ? Math.floor(limit) : MAX_UNDO_SNAPSHOTS
    this.limit = Math.max(1, bounded)
  }

  /** Number of retained snapshots (never above the cap). */
  get size(): number {
    return this.entries.length
  }

  clear(): void {
    this.entries = []
    this.typingEnd = undefined
  }

  /** Stop coalescing the next insert with the previous typing run (cursor jump, stash). */
  breakCoalescing(): void {
    this.typingEnd = undefined
  }

  /** Draft values referenced by retained undo steps (paste-pill pruning keeps their pills). */
  referencedValues(): string[] {
    return this.entries.map(entry => entry.value)
  }

  /** Record the state before one distinct destructive or bulk edit. */
  record(before: DraftSnapshot): void {
    this.push(before)
    this.typingEnd = undefined
  }

  /** Record a single-code-point insertion, coalescing consecutive inserts in the same run. */
  recordInsert(before: DraftSnapshot, after: DraftSnapshot, inserted: string): void {
    const single = codePointLength(inserted) === 1
    if (single && this.typingEnd !== undefined && sameDraft(this.typingEnd, before)) {
      const insertedIsSpace = isWhitespaceChar(inserted)
      const beforeChar = before.cursor > 0
        ? before.value.slice(prevCodePoint(before.value, before.cursor), before.cursor)
        : ''
      // Typing a new word after whitespace begins a fresh undo step; whitespace stays
      // coalesced with the word it follows, so undoing removes one word at a time.
      const startsNewWord = !insertedIsSpace && beforeChar.length > 0 && isWhitespaceChar(beforeChar)
      if (!startsNewWord) {
        this.typingEnd = clampSnapshot(after)
        return
      }
    }
    this.push(before)
    this.typingEnd = single ? clampSnapshot(after) : undefined
  }

  /** Pop one undo step: the state to restore, or `undefined` when there is nothing to undo. */
  undo(): DraftSnapshot | undefined {
    const snapshot = this.entries.pop()
    this.typingEnd = undefined
    return snapshot === undefined ? undefined : clampSnapshot(snapshot)
  }

  private push(snapshot: DraftSnapshot): void {
    const next = clampSnapshot(snapshot)
    const top = this.entries[this.entries.length - 1]
    if (top !== undefined && sameDraft(top, next)) return
    this.entries.push(next)
    if (this.entries.length > this.limit) this.entries.splice(0, this.entries.length - this.limit)
  }
}

/** The result of one `Alt+S` stash toggle: the new stash and the draft to show. */
export interface DraftStashResult {
  stash: DraftSnapshot | undefined
  draft: DraftSnapshot
  action: 'stashed' | 'swapped' | 'restored' | 'empty'
}

/**
 * `Alt+S`: stash a non-empty draft (clearing the composer), swap it with an existing stash,
 * or pop an existing stash back into an empty composer.
 */
export function stashOrSwapDraft(stash: DraftSnapshot | undefined, current: DraftSnapshot): DraftStashResult {
  const currentSnap = clampSnapshot(current)
  const stashSnap = stash === undefined ? undefined : clampSnapshot(stash)
  const hasCurrent = currentSnap.value.length > 0
  const hasStash = stashSnap !== undefined && stashSnap.value.length > 0
  if (hasCurrent) {
    if (hasStash) {
      return { stash: currentSnap, draft: stashSnap, action: 'swapped' }
    }
    return { stash: currentSnap, draft: { value: '', cursor: 0 }, action: 'stashed' }
  }
  if (hasStash) {
    return { stash: undefined, draft: stashSnap, action: 'restored' }
  }
  return { stash: stashSnap, draft: currentSnap, action: 'empty' }
}

/**
 * Auto-restore after a prompt submission cleared the composer: pop the stashed draft only
 * when it has text and the composer is empty.
 */
export function restoreStashedAfterSubmit(
  stash: DraftSnapshot | undefined,
  current: DraftSnapshot,
): { stash: DraftSnapshot | undefined; draft: DraftSnapshot; restored: boolean } {
  const currentSnap = clampSnapshot(current)
  if (currentSnap.value.length > 0 || stash === undefined) return { stash, draft: currentSnap, restored: false }
  const stashSnap = clampSnapshot(stash)
  if (stashSnap.value.length === 0) return { stash: undefined, draft: currentSnap, restored: false }
  return { stash: undefined, draft: stashSnap, restored: true }
}
