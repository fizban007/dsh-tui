/**
 * Smart paste folding: a big multi-line paste collapses into a `[Pasted #N · M lines]`
 * pill in the prompt, while the verbatim text lives in a small in-memory store until the
 * prompt is submitted (or handed to `$EDITOR`).
 *
 * Pill recognition is deliberately anchored to the store: a `[Pasted #…]` token matches
 * only when its numeric id is actually tracked, so text the user typed (or a model wrote)
 * that merely looks like a pill is never expanded or deleted atomically.
 *
 * Imports only `./input.js` — no UI or profile dependency, so there is no import cycle.
 */
import { deleteBackward, deleteForward, type EditResult } from './input.js'

/** A paste with this many lines or more folds (more than six lines). */
export const PASTE_FOLD_MIN_LINES = 7
/** A multi-line paste at least this long also folds, even with only two or three lines. */
export const PASTE_FOLD_MIN_CHARS = 600

/** How many lines `text` spans (`''` is one line, a trailing newline adds one). */
export function countPasteLines(text: string): number {
  return text.split('\n').length
}

/** Whether a pasted blob should collapse into a pill instead of landing in the prompt. */
export function shouldFoldPaste(text: string): boolean {
  const lines = countPasteLines(text)
  return lines >= PASTE_FOLD_MIN_LINES || (lines >= 2 && text.length >= PASTE_FOLD_MIN_CHARS)
}

/** The pill token shown in the prompt for one folded paste. */
export function formatPastePill(id: number, lineCount: number): string {
  return `[Pasted #${id} · ${lineCount} ${lineCount === 1 ? 'line' : 'lines'}]`
}

/** One active pill token found in a draft: its store id and its `[start, end)` offsets. */
export interface PastePillMatch {
  id: number
  start: number
  end: number
  token: string
}

/** The pill grammar `formatPastePill` writes (singular `line` accepted for completeness). */
const PILL_SOURCE = '\\[Pasted #(\\d+) · \\d+ lines?\\]'

/**
 * Every pill token in `value` that is the exact token issued for its stored paste, in order.
 *
 * Two guards keep typed text ordinary:
 *
 * - a literal `[Pasted #99 · 10 lines]` with no store entry is not a pill at all;
 * - a lookalike for a TRACKED id (`[Pasted #1 · 2 lines]` typed by hand while `#1` holds ten
 *   lines) is not the token that was issued for `#1`, so it is never expanded or deleted
 *   atomically either — only the byte-exact `formatPastePill(id, countPasteLines(text))` is.
 */
export function findPastePills(value: string, store: ReadonlyMap<number, string>): PastePillMatch[] {
  if (value.length === 0 || store.size === 0) return []
  const matches: PastePillMatch[] = []
  // A fresh regex per call: a shared /g instance would carry `lastIndex` between calls.
  const pattern = new RegExp(PILL_SOURCE, 'g')
  for (let match = pattern.exec(value); match !== null; match = pattern.exec(value)) {
    const id = Number.parseInt(match[1] ?? '', 10)
    if (!Number.isFinite(id)) continue
    const text = store.get(id)
    if (text === undefined) continue
    // Exact issued-token match: a hand-typed token with the same id but another line count
    // is ordinary text, not the pill that stands for the stored paste.
    if (match[0] !== formatPastePill(id, countPasteLines(text))) continue
    matches.push({ id, start: match.index, end: match.index + match[0].length, token: match[0] })
  }
  return matches
}

/**
 * Replace every active pill with its verbatim stored text.
 *
 * Built by slicing, never by `String.prototype.replace`: a pasted string containing `$&`,
 * `$$` or `$1` must come back exactly as it was pasted, not as a replacement pattern.
 */
export function expandPastePills(value: string, store: ReadonlyMap<number, string>): string {
  const matches = findPastePills(value, store)
  if (matches.length === 0) return value
  let out = ''
  let at = 0
  for (const match of matches) {
    out += value.slice(at, match.start)
    out += store.get(match.id) ?? match.token
    at = match.end
  }
  out += value.slice(at)
  return out
}

/**
 * Backspace that treats an active pill as one unit: a cursor anywhere inside or just after
 * the pill removes the whole token and lands at its start. Anywhere else it is a normal
 * one-code-point delete.
 */
export function deleteBackwardWithPills(
  value: string,
  position: number,
  store: ReadonlyMap<number, string>,
): EditResult {
  const at = Math.max(0, Math.min(position, value.length))
  const pill = findPastePills(value, store).find(match => match.start < at && at <= match.end)
  if (pill !== undefined) {
    return { value: value.slice(0, pill.start) + value.slice(pill.end), position: pill.start }
  }
  return deleteBackward(value, position)
}

/**
 * Delete that treats an active pill as one unit: a cursor at the pill's first character or
 * inside it removes the whole token and lands at its start. At the pill's end (the cursor
 * after it) it is a normal one-code-point delete of whatever follows.
 */
export function deleteForwardWithPills(
  value: string,
  position: number,
  store: ReadonlyMap<number, string>,
): EditResult {
  const at = Math.max(0, Math.min(position, value.length))
  const pill = findPastePills(value, store).find(match => match.start <= at && at < match.end)
  if (pill !== undefined) {
    return { value: value.slice(0, pill.start) + value.slice(pill.end), position: pill.start }
  }
  return deleteForward(value, position)
}

/** Drop stored pastes whose pill no longer appears in the draft (deleted or replaced). */
export function pruneUnusedPills(value: string, store: Map<number, string>): void {
  if (store.size === 0) return
  const used = new Set(findPastePills(value, store).map(match => match.id))
  for (const id of [...store.keys()]) {
    if (!used.has(id)) store.delete(id)
  }
}

/**
 * Split `value` into alternating plain and pill segments so a renderer can style pills
 * without this module knowing anything about `Span`. The empty string yields no segments.
 */
export function segmentTextWithPills(
  value: string,
  store: ReadonlyMap<number, string>,
): Array<{ text: string; isPill: boolean }> {
  if (value.length === 0) return []
  const matches = findPastePills(value, store)
  if (matches.length === 0) return [{ text: value, isPill: false }]
  const segments: Array<{ text: string; isPill: boolean }> = []
  let at = 0
  for (const match of matches) {
    if (match.start > at) segments.push({ text: value.slice(at, match.start), isPill: false })
    segments.push({ text: match.token, isPill: true })
    at = match.end
  }
  if (at < value.length) segments.push({ text: value.slice(at), isPill: false })
  return segments
}
