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

/**
 * The largest pill id this module will parse, print or allocate (`1e9`).
 *
 * Prompt history is arbitrary text, so it can carry a pill-shaped token whose number is
 * absurd — `[Pasted #9007199254740993 · 7 lines]` (past `Number.MAX_SAFE_INTEGER`, where
 * `+ 1` silently stops changing anything) or simply gigantic. Such an id is not a pill:
 * reading it into an allocator would either spin forever (`id + 1 === id`) or, once
 * wrapped, hand out an id another paste already owns. Bounding ids keeps every one of them
 * a safe positive integer that increments strictly.
 */
export const MAX_PASTE_ID = 1_000_000_000

/** How many candidate ids one allocation may skip before giving up (never an endless loop). */
const PASTE_ID_ALLOCATION_ATTEMPTS = 10_000

/** Whether `id` is a pill id this module will parse, print, store or allocate. */
export function isPasteId(id: number): boolean {
  return Number.isSafeInteger(id) && id > 0 && id <= MAX_PASTE_ID
}

/** The id after `id`, kept inside `[1, MAX_PASTE_ID]` so it always increments and stays safe. */
export function nextPasteIdAfter(id: number): number {
  return isPasteId(id) && id < MAX_PASTE_ID ? id + 1 : 1
}

/**
 * Allocate an id starting at `from` that `isTaken` rejects, skipping taken candidates in
 * ascending order (wrapping at {@link MAX_PASTE_ID}) for at most
 * {@link PASTE_ID_ALLOCATION_ATTEMPTS} tries.
 *
 * `undefined` means every id in that window is taken — the caller must then refuse to mint
 * a pill rather than reuse an id another paste or a literal token in the draft already
 * names (which would overwrite a stored paste or make the two indistinguishable).
 */
export function allocatePasteId(
  from: number,
  isTaken: (id: number) => boolean,
): { id: number; next: number } | undefined {
  let candidate = isPasteId(from) ? Math.floor(from) : 1
  for (let attempt = 0; attempt < PASTE_ID_ALLOCATION_ATTEMPTS; attempt += 1) {
    if (!isTaken(candidate)) return { id: candidate, next: nextPasteIdAfter(candidate) }
    candidate = nextPasteIdAfter(candidate)
  }
  return undefined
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
    // A token naming an id outside the allocator's range can never be a tracked pill.
    if (!isPasteId(id)) continue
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

/** One genuine pill re-keyed because an edit introduced a literal copy of its token. */
export interface PastePillRekey {
  /** The id the genuine pill had before the re-key (its store entry moved to `id`). */
  oldId: number
  /** The fresh id allocated for the genuine pill's stored text. */
  id: number
  /** The replaced token's span in the value the edit produced. */
  oldStart: number
  oldEnd: number
  /** The new token's span in the reconciled value. */
  start: number
  end: number
}

/**
 * Locate the single contiguous replacement between an old and a new draft: the common
 * prefix, where the old value's untouched tail starts, and the length delta. Every edit the
 * composer makes (insert, delete, paste) is one such replacement.
 *
 * When the composer hands over the pre-edit cursor position (`anchor`) and the edit is a
 * pure insertion exactly there, that anchor is authoritative: prefix/suffix matching alone
 * is ambiguous when the inserted text repeats what already sits at the cursor (pasting the
 * literal token `[Pasted #1 · 7 lines]` at offset 0 in front of the genuine `#1` pill makes
 * the common prefix cover the whole old value, which would misplace the genuine pill onto
 * the freshly pasted literal). Checking the anchored split first resolves that case: every
 * offset before `anchor` is unchanged and every offset at or after it shifts by the delta.
 */
function editMapping(
  oldValue: string,
  newValue: string,
  anchor?: number,
): { prefix: number; oldEnd: number; delta: number } {
  if (typeof anchor === 'number' && Number.isFinite(anchor)) {
    const at = Math.max(0, Math.min(oldValue.length, Math.floor(anchor)))
    const head = oldValue.slice(0, at)
    const tail = oldValue.slice(at)
    if (newValue.length >= oldValue.length && newValue.startsWith(head) && newValue.endsWith(tail)) {
      return { prefix: at, oldEnd: at, delta: newValue.length - oldValue.length }
    }
  }
  const min = Math.min(oldValue.length, newValue.length)
  let prefix = 0
  while (prefix < min && oldValue.charCodeAt(prefix) === newValue.charCodeAt(prefix)) prefix += 1
  let suffix = 0
  while (
    suffix < min - prefix
    && oldValue.charCodeAt(oldValue.length - 1 - suffix) === newValue.charCodeAt(newValue.length - 1 - suffix)
  ) suffix += 1
  return { prefix, oldEnd: oldValue.length - suffix, delta: newValue.length - oldValue.length }
}

/**
 * Re-key a genuine pill when an edit inserts a literal copy of its exact token.
 *
 * The token only names its paste through the store, so once the user has typed the exact
 * same text beside the real pill, the two occurrences are byte-identical: no value-only
 * matcher can tell them apart. Re-keying resolves the ambiguity without touching what the
 * user typed: the genuine pill is moved to a fresh id (same stored text, fresh token) and
 * only its token is rewritten in the draft, so the typed copy keeps the old token — which
 * now names nothing — and stays ordinary text (never expanded, never deleted atomically).
 *
 * The genuine occurrences are identified by mapping the pre-edit matches through the
 * edit's single contiguous replacement (anchored on the pre-edit cursor when the caller
 * passes `anchor`, so an insertion at the cursor can never be mistaken for the old text that
 * happens to equal it); an occurrence whose token was edited (or which cannot be found at
 * its mapped offset) is treated as destroyed and left to pruning. Re-keys are applied right
 * to left and reported with their spans so the caller can move the cursor the way a length
 * change demands. A fresh id whose token already appears literally in the draft is skipped
 * — re-keying must never mint an id that a hand-typed copy would then match.
 */
export function reconcilePastePills(
  oldValue: string,
  newValue: string,
  store: Map<number, string>,
  allocateId: () => number,
  anchor?: number,
): { value: string; rekeys: PastePillRekey[] } {
  if (oldValue === newValue || store.size === 0) return { value: newValue, rekeys: [] }
  const { prefix, oldEnd, delta } = editMapping(oldValue, newValue, anchor)
  const genuine: Array<{ id: number; start: number; end: number; token: string }> = []
  for (const match of findPastePills(oldValue, store)) {
    let mapped: number | undefined
    if (match.end <= prefix) mapped = match.start
    else if (match.start >= oldEnd) mapped = match.start + delta
    if (mapped === undefined || mapped < 0 || mapped > newValue.length) continue
    // The token must still be whole at its mapped offset; anything else was edited away.
    if (!newValue.startsWith(match.token, mapped)) continue
    genuine.push({ id: match.id, start: mapped, end: mapped + match.token.length, token: match.token })
  }
  if (genuine.length === 0) return { value: newValue, rekeys: [] }
  // Right to left: a re-keyed token on the right may change length without disturbing the
  // offsets of the matches still to the left of it.
  genuine.sort((a, b) => b.start - a.start)
  let value = newValue
  const rekeys: PastePillRekey[] = []
  for (const entry of genuine) {
    const occurrences = findPastePills(value, store).filter(match => match.id === entry.id)
    // One occurrence is just the genuine pill: nothing was copied, nothing to re-key.
    if (occurrences.length <= 1) continue
    const text = store.get(entry.id)
    if (text === undefined) continue
    const lineCount = countPasteLines(text)
    // Never re-key onto an id whose token is already sitting in the draft as typed literal
    // text (or one still tracked, or this pill's own id): the re-keyed pill would be
    // indistinguishable from it, or the store entry would be overwritten. The search is
    // bounded and every candidate is a safe, bounded id, so a hostile allocation source can
    // neither spin forever nor make us overwrite another paste's stored text.
    const free = (candidate: number): boolean =>
      candidate !== entry.id
      && !store.has(candidate)
      && !value.includes(formatPastePill(candidate, lineCount))
    let nextId: number | undefined
    let walk = 1
    for (let attempt = 0; attempt < PASTE_ID_ALLOCATION_ATTEMPTS && nextId === undefined; attempt += 1) {
      const raw = allocateId()
      if (isPasteId(raw) && free(Math.floor(raw))) {
        nextId = Math.floor(raw)
        break
      }
      // The source handed out an unusable id (out of range, this pill's own, or one another
      // paste / a literal copy in the draft already names): fall back to a bounded ascending
      // walk, so the search always terminates and never reuses an occupied id.
      if (free(walk)) {
        nextId = walk
        break
      }
      walk = nextPasteIdAfter(walk)
    }
    // No free id inside the bound: leave the genuine pill where it is rather than clobbering
    // another paste or minting a token the draft already shows literally.
    if (nextId === undefined) continue
    const nextToken = formatPastePill(nextId, lineCount)
    store.delete(entry.id)
    store.set(nextId, text)
    value = value.slice(0, entry.start) + nextToken + value.slice(entry.end)
    rekeys.push({
      oldId: entry.id,
      id: nextId,
      oldStart: entry.start,
      oldEnd: entry.end,
      start: entry.start,
      end: entry.start + nextToken.length,
    })
  }
  rekeys.sort((a, b) => a.oldStart - b.oldStart)
  return { value, rekeys }
}

/**
 * The highest `#N` named by any pill-shaped token in `text`, tracked or not.
 *
 * Prompt history is plain text that can carry a literal `[Pasted #1 · 7 lines]` (typed by
 * hand, or recorded by an earlier session). Moving the allocator past every such id means a
 * fresh pill is never born with an id whose token the draft already displays — the two would
 * be indistinguishable once the history entry is loaded.
 */
export function highestPasteIdIn(text: string): number {
  const value = String(text ?? '')
  if (value.length === 0) return 0
  let highest = 0
  const pattern = new RegExp(PILL_SOURCE, 'g')
  for (let match = pattern.exec(value); match !== null; match = pattern.exec(value)) {
    const id = Number.parseInt(match[1] ?? '', 10)
    // Only a real pill id moves the allocator: a history entry carrying an absurd number
    // (`#9007199254740993`, where `+ 1` is a no-op) is text, not a pill, and must never
    // wedge or wrap the allocation counter.
    if (isPasteId(id) && id > highest) highest = id
  }
  return highest
}

/**
 * Drop stored pastes whose pill no longer appears in the draft (deleted or replaced).
 * `keepValues` carries other live texts — undo snapshots and a stashed draft — whose pill
 * tokens still name stored payloads, so those payloads survive pruning too.
 */
export function pruneUnusedPills(
  value: string,
  store: Map<number, string>,
  keepValues: readonly string[] = [],
): void {
  if (store.size === 0) return
  const used = new Set(findPastePills(value, store).map(match => match.id))
  for (const kept of keepValues) {
    for (const match of findPastePills(kept, store)) used.add(match.id)
  }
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
