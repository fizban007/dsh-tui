import { describe, expect, it } from 'vitest'
import {
  PASTE_FOLD_MIN_CHARS,
  PASTE_FOLD_MIN_LINES,
  countPasteLines,
  deleteBackwardWithPills,
  deleteForwardWithPills,
  expandPastePills,
  findPastePills,
  formatPastePill,
  pruneUnusedPills,
  segmentTextWithPills,
  shouldFoldPaste,
} from '../src/core/paste.js'

/** A store holding one folded paste of `count` numbered lines. */
function lines(count: number): string {
  return Array.from({ length: count }, (_, index) => `line ${index + 1}`).join('\n')
}

describe('smart paste folding (Wave 2C)', () => {
  it('pins the fold thresholds and counts lines', () => {
    expect(PASTE_FOLD_MIN_LINES).toBe(7)
    expect(PASTE_FOLD_MIN_CHARS).toBe(600)
    expect(countPasteLines('')).toBe(1)
    expect(countPasteLines('one\ntwo')).toBe(2)
    expect(countPasteLines('one\ntwo\n')).toBe(3)
    expect(countPasteLines(lines(10))).toBe(10)
  })

  it('folds by line count, by size for short multi-line pastes, and never single-line text', () => {
    // Six short lines stay inline: the pill would hide more than it saves.
    expect(shouldFoldPaste(lines(6))).toBe(false)
    expect(shouldFoldPaste(lines(7))).toBe(true)
    expect(shouldFoldPaste(lines(10))).toBe(true)
    // Two lines of 600+ characters fold even though they are short in lines.
    const long = `${'a'.repeat(PASTE_FOLD_MIN_CHARS - 1)}\n${'b'.repeat(2)}`
    expect(countPasteLines(long)).toBe(2)
    expect(long.length).toBeGreaterThanOrEqual(PASTE_FOLD_MIN_CHARS)
    expect(shouldFoldPaste(long)).toBe(true)
    // One character under the size threshold, two lines: inline.
    const short = `${'a'.repeat(PASTE_FOLD_MIN_CHARS - 3)}\n${'b'}`
    expect(countPasteLines(short)).toBe(2)
    expect(short.length).toBe(PASTE_FOLD_MIN_CHARS - 1)
    expect(shouldFoldPaste(short)).toBe(false)
    // A single very long line is all prose on one row: never folded by size.
    expect(shouldFoldPaste('x'.repeat(PASTE_FOLD_MIN_CHARS * 2))).toBe(false)
    expect(shouldFoldPaste('')).toBe(false)
    expect(shouldFoldPaste('one line')).toBe(false)
  })

  it('formats the pill token, singular for one line', () => {
    expect(formatPastePill(1, 10)).toBe('[Pasted #1 · 10 lines]')
    expect(formatPastePill(42, 2)).toBe('[Pasted #42 · 2 lines]')
    expect(formatPastePill(7, 1)).toBe('[Pasted #7 · 1 line]')
  })

  it('finds only pills whose id is tracked in the store', () => {
    const store = new Map<number, string>([
      [1, lines(10)],
      [2, lines(8)],
    ])
    const value = `see ${formatPastePill(1, 10)} and ${formatPastePill(2, 8)} end`
    const matches = findPastePills(value, store)
    expect(matches.map(match => match.id)).toEqual([1, 2])
    expect(matches.map(match => match.token)).toEqual(['[Pasted #1 · 10 lines]', '[Pasted #2 · 8 lines]'])
    // Offsets slice the exact token out of the draft.
    for (const match of matches) expect(value.slice(match.start, match.end)).toBe(match.token)
    expect(matches[0]?.start).toBe(4)
    // A literal pill with an untracked id is ordinary text and never matches.
    const literal = 'typing [Pasted #99 · 10 lines] by hand'
    expect(findPastePills(literal, store)).toEqual([])
    // A tracked id with no pill in the draft is not a match either.
    expect(findPastePills('nothing pasted here', store)).toEqual([])
    // An empty store cannot match even a well-formed token.
    expect(findPastePills(formatPastePill(1, 10), new Map())).toEqual([])
    expect(findPastePills('', store)).toEqual([])
  })

  it('matches only the exact issued token, never a typed lookalike for a tracked id', () => {
    const store = new Map<number, string>([
      [1, lines(10)],
      [7, 'single line'],
    ])
    // The issued token for #1 says 10 lines; a typed `2 lines` lookalike is ordinary text.
    const lookalike = 'typed [Pasted #1 · 2 lines] by hand'
    expect(findPastePills(lookalike, store)).toEqual([])
    expect(expandPastePills(lookalike, store)).toBe(lookalike)
    // Same for a singular/plural mismatch on a tracked id.
    expect(findPastePills('[Pasted #7 · 1 lines]', store)).toEqual([])
    expect(findPastePills(formatPastePill(7, 1), store).map(match => match.id)).toEqual([7])
    // The lookalike is not atomic either: Backspace inside it deletes one character.
    const literal = '[Pasted #1 · 2 lines]'
    expect(deleteBackwardWithPills(literal, literal.length, store)).toEqual({
      value: literal.slice(0, literal.length - 1),
      position: literal.length - 1,
    })
    expect(segmentTextWithPills(`x ${literal} y`, store)).toEqual([{ text: `x ${literal} y`, isPill: false }])
    // An exact pill beside the lookalike still matches, expands and styles as itself.
    const mixed = `${formatPastePill(1, 10)} and ${literal}`
    expect(findPastePills(mixed, store).map(match => match.token)).toEqual(['[Pasted #1 · 10 lines]'])
    expect(expandPastePills(mixed, store)).toBe(`${lines(10)} and ${literal}`)
    expect(segmentTextWithPills(mixed, store)).toEqual([
      { text: '[Pasted #1 · 10 lines]', isPill: true },
      { text: ` and ${literal}`, isPill: false },
    ])
    // Only the lookalike in the draft leaves the store entry unused: pruning drops it.
    const pruned = new Map<number, string>([[1, lines(10)]])
    pruneUnusedPills(lookalike, pruned)
    expect(pruned.size).toBe(0)
  })

  it('expands tracked pills verbatim, leaving untracked literals and $ patterns alone', () => {
    // `$&`, `$$`, `$1` and `$'` are replacement-string metacharacters: they must survive
    // byte for byte, which a `String.replace` implementation would mangle.
    const tricky = "cost is $& and $$ plus $1 and $' and $`"
    const store = new Map<number, string>([
      // `tricky` is one line, so its issued token is the singular `1 line` form.
      [1, tricky],
      [2, 'git status\ngit diff'],
    ])
    const draft = `before ${formatPastePill(1, 1)} mid ${formatPastePill(2, 2)} after`
    expect(expandPastePills(draft, store)).toBe(`before ${tricky} mid git status\ngit diff after`)
    // An untracked token stays exactly as typed.
    const literal = `keep [Pasted #99 · 10 lines] and ${formatPastePill(2, 2)}`
    expect(expandPastePills(literal, store)).toBe('keep [Pasted #99 · 10 lines] and git status\ngit diff')
    // No pills at all: identity, including metacharacters in the text itself.
    expect(expandPastePills(tricky, store)).toBe(tricky)
    expect(expandPastePills('', store)).toBe('')
  })

  it('Backspace removes a whole active pill from inside or just after it, else one character', () => {
    const store = new Map<number, string>([[1, lines(10)]])
    const pill = formatPastePill(1, 10)
    const value = `ab${pill}cd`
    const start = 2
    const end = start + pill.length
    // Cursor right after the pill: the whole token goes, cursor lands at its start.
    expect(deleteBackwardWithPills(value, end, store)).toEqual({ value: 'abcd', position: start })
    // Cursor in the middle of the pill: still the whole token.
    expect(deleteBackwardWithPills(value, start + 4, store)).toEqual({ value: 'abcd', position: start })
    // Cursor at the pill's first character: that is ordinary text before it, so `b` goes.
    expect(deleteBackwardWithPills(value, start, store)).toEqual({ value: `a${pill}cd`, position: start - 1 })
    // Outside any pill: plain character delete (and the pill stays intact).
    expect(deleteBackwardWithPills(value, 1, store)).toEqual({ value: value.slice(1), position: 0 })
    // An untracked literal pill is not atomic: Backspace deletes one character of it.
    const literal = '[Pasted #99 · 10 lines]'
    expect(deleteBackwardWithPills(literal, literal.length, store)).toEqual({
      value: literal.slice(0, literal.length - 1),
      position: literal.length - 1,
    })
  })

  it('Delete removes a whole active pill at its first character or inside it, else one character', () => {
    const store = new Map<number, string>([[1, lines(10)]])
    const pill = formatPastePill(1, 10)
    const value = `ab${pill}cd`
    const start = 2
    const end = start + pill.length
    // Cursor on the pill's first character: the whole token goes.
    expect(deleteForwardWithPills(value, start, store)).toEqual({ value: 'abcd', position: start })
    // Cursor inside the pill: same atomic removal, cursor pinned to the pill's start.
    expect(deleteForwardWithPills(value, start + pill.length - 1, store)).toEqual({ value: 'abcd', position: start })
    // Cursor just past the pill: ordinary forward delete of the following character.
    expect(deleteForwardWithPills(value, end, store)).toEqual({ value: `ab${pill}d`, position: end })
    // Outside any pill: plain character delete, pill intact.
    expect(deleteForwardWithPills(value, 0, store)).toEqual({ value: `b${pill}cd`, position: 0 })
  })

  it('prunes stored pastes that no longer appear in the draft', () => {
    const store = new Map<number, string>([
      [1, lines(10)],
      [2, lines(8)],
      [3, lines(9)],
    ])
    const value = `kept ${formatPastePill(1, 10)} and ${formatPastePill(3, 9)}`
    pruneUnusedPills(value, store)
    expect([...store.keys()].sort()).toEqual([1, 3])
    // Pruning again with nothing gone keeps everything.
    pruneUnusedPills(value, store)
    expect([...store.keys()].sort()).toEqual([1, 3])
    // An empty draft clears the whole store.
    pruneUnusedPills('', store)
    expect(store.size).toBe(0)
    // An empty store is a no-op (and never throws).
    const empty = new Map<number, string>()
    pruneUnusedPills(formatPastePill(5, 10), empty)
    expect(empty.size).toBe(0)
  })

  it('segments the draft into plain and pill runs for styling', () => {
    const store = new Map<number, string>([
      [1, lines(10)],
      [2, lines(8)],
    ])
    const pill1 = formatPastePill(1, 10)
    const pill2 = formatPastePill(2, 8)
    expect(segmentTextWithPills(`${pill1} then ${pill2}`, store)).toEqual([
      { text: pill1, isPill: true },
      { text: ' then ', isPill: false },
      { text: pill2, isPill: true },
    ])
    expect(segmentTextWithPills(`lead ${pill1}`, store)).toEqual([
      { text: 'lead ', isPill: false },
      { text: pill1, isPill: true },
    ])
    expect(segmentTextWithPills(`${pill1} tail`, store)).toEqual([
      { text: pill1, isPill: true },
      { text: ' tail', isPill: false },
    ])
    // No active pill: one plain segment, untracked literals included.
    expect(segmentTextWithPills('text [Pasted #99 · 10 lines]', store)).toEqual([
      { text: 'text [Pasted #99 · 10 lines]', isPill: false },
    ])
    expect(segmentTextWithPills('', store)).toEqual([])
  })
})
