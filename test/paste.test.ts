import { describe, expect, it } from 'vitest'
import {
  MAX_PASTE_ID,
  PASTE_FOLD_MIN_CHARS,
  PASTE_FOLD_MIN_LINES,
  allocatePasteId,
  countPasteLines,
  deleteBackwardWithPills,
  deleteForwardWithPills,
  expandPastePills,
  findPastePills,
  formatPastePill,
  highestPasteIdIn,
  isPasteId,
  nextPasteIdAfter,
  pruneUnusedPills,
  reconcilePastePills,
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

  it('keeps pastes referenced by undo snapshots or a stashed draft when pruning', () => {
    const store = new Map<number, string>([
      [1, lines(10)],
      [2, lines(8)],
      [3, lines(9)],
    ])
    const undoValue = `undo ${formatPastePill(1, 10)}`
    const stashValue = `stash ${formatPastePill(2, 8)}`
    pruneUnusedPills(`live ${formatPastePill(3, 9)}`, store, [undoValue, stashValue])
    expect([...store.keys()].sort()).toEqual([1, 2, 3])
    // Without the stash reference, only the undo snapshot keeps its pill alive.
    pruneUnusedPills('', store, [undoValue])
    expect([...store.keys()].sort()).toEqual([1])
    // No keep values: everything unreferenced is dropped as before.
    pruneUnusedPills('', store)
    expect(store.size).toBe(0)
  })

  it('re-keys the genuine pill when a literal copy of its exact token is typed beside it', () => {
    const text = lines(10)
    const store = new Map<number, string>([[1, text]])
    const pill = formatPastePill(1, 10)
    let next = 2
    // The user pasted the block (pill #1), then typed the exact token text after it.
    const before = pill
    const after = `${pill} typed ${pill}`
    const reconciled = reconcilePastePills(before, after, store, () => next++)
    const rekeyed = formatPastePill(2, 10)
    // Only the genuine (left-hand) pill changed: the typed copy is untouched literal text.
    expect(reconciled.value).toBe(`${rekeyed} typed ${pill}`)
    expect(reconciled.rekeys).toEqual([{
      oldId: 1,
      id: 2,
      oldStart: 0,
      oldEnd: pill.length,
      start: 0,
      end: rekeyed.length,
    }])
    // The stored paste moved to the fresh id, with the old id gone from the store.
    expect([...store.keys()]).toEqual([2])
    expect(store.get(2)).toBe(text)
    expect(next).toBe(3)
    // Only the genuine pill is active: expanding yields the block plus the typed literal.
    expect(findPastePills(reconciled.value, store).map(match => match.id)).toEqual([2])
    expect(expandPastePills(reconciled.value, store)).toBe(`${text} typed ${pill}`)
    expect(segmentTextWithPills(reconciled.value, store)).toEqual([
      { text: rekeyed, isPill: true },
      { text: ` typed ${pill}`, isPill: false },
    ])
    // The typed copy is ordinary text: Backspace inside it deletes one character.
    const copyStart = rekeyed.length + ' typed '.length
    const atEnd = copyStart + pill.length
    expect(deleteBackwardWithPills(reconciled.value, atEnd, store)).toEqual({
      value: reconciled.value.slice(0, atEnd - 1),
      position: atEnd - 1,
    })
    // The genuine pill keeps its atomic deletion.
    expect(deleteBackwardWithPills(reconciled.value, rekeyed.length, store)).toEqual({
      value: ` typed ${pill}`,
      position: 0,
    })
  })

  it('finds the genuine pill when the literal copy is typed before it, and shifts offsets', () => {
    const text = lines(10)
    const pill = formatPastePill(1, 10)
    const store = new Map<number, string>([[1, text]])
    let next = 2
    const before = `end ${pill}`
    // Typed at the start of the draft (cursor moved home first): the genuine pill shifted right.
    const after = `${pill} end ${pill}`
    const reconciled = reconcilePastePills(before, after, store, () => next++)
    const rekeyed = formatPastePill(2, 10)
    const genuineStart = pill.length + ' end '.length
    expect(reconciled.value).toBe(`${pill} end ${rekeyed}`)
    expect(reconciled.rekeys).toEqual([{
      oldId: 1,
      id: 2,
      oldStart: genuineStart,
      oldEnd: genuineStart + pill.length,
      start: genuineStart,
      end: genuineStart + rekeyed.length,
    }])
    expect(findPastePills(reconciled.value, store).map(match => match.start)).toEqual([genuineStart])
    // The leading typed copy stays literal; the genuine pill still expands to the block.
    expect(expandPastePills(reconciled.value, store)).toBe(`${pill} end ${text}`)
  })

  it('never re-keys onto an id whose token is already typed literally, and only the real pill expands', () => {
    // Repro 1: a typed `[Pasted #2 · 7 lines]` is sitting in the draft while #1 is live.
    // Typing a literal copy of #1 re-keys the genuine pill — it must skip id 2 (whose token
    // is already in the buffer) and land on #3, or the typed literal would become live.
    const bigA = lines(7)
    const store = new Map<number, string>([[1, bigA]])
    let next = 2
    const pill1 = formatPastePill(1, 7)
    const literal2 = formatPastePill(2, 7)
    const typed = ` ${literal2} `
    // Typing the literal #2 block: nothing is tracked under id 2, so no re-key happens and
    // no id is allocated (the composer's counter is still 2).
    const afterTyped = `${pill1}${typed}`
    const typing = reconcilePastePills(pill1, afterTyped, store, () => next++, pill1.length)
    expect(typing).toEqual({ value: afterTyped, rekeys: [] })
    expect(next).toBe(2)
    expect([...store.keys()]).toEqual([1])
    // Typing the literal copy of the #1 token at the end of the draft.
    const after = `${afterTyped}${pill1}`
    const reconciled = reconcilePastePills(afterTyped, after, store, () => next++, afterTyped.length)
    const pill3 = formatPastePill(3, 7)
    expect(reconciled.value).toBe(`${pill3}${typed}${pill1}`)
    expect(reconciled.rekeys).toEqual([{
      oldId: 1,
      id: 3,
      oldStart: 0,
      oldEnd: pill1.length,
      start: 0,
      end: pill3.length,
    }])
    // The allocator was asked twice (2 collided with the typed literal, 3 was free).
    expect(next).toBe(4)
    expect([...store.keys()]).toEqual([3])
    // Only the genuine pill is live: neither the typed #2 literal nor the typed #1 copy expands.
    expect(findPastePills(reconciled.value, store).map(match => match.id)).toEqual([3])
    expect(expandPastePills(reconciled.value, store)).toBe(`${bigA}${typed}${pill1}`)
  })

  it('anchors the mapping on the pre-edit cursor so a literal pasted at offset 0 re-keys the real pill', () => {
    // Repro 2: cursor at 0, the literal `[Pasted #1 · 7 lines]` is pasted directly in front
    // of the genuine #1 pill (no separator). Common-prefix mapping alone would cover the
    // whole old value and re-key the pasted literal; the anchored mapping shifts the real
    // pill to its new offset and leaves the pasted copy literal.
    const bigA = lines(7)
    const store = new Map<number, string>([[1, bigA]])
    let next = 2
    const pill1 = formatPastePill(1, 7)
    const before = pill1
    const after = `${pill1}${pill1}`
    const reconciled = reconcilePastePills(before, after, store, () => next++, 0)
    const pill2 = formatPastePill(2, 7)
    const genuineStart = pill1.length
    expect(reconciled.value).toBe(`${pill1}${pill2}`)
    expect(reconciled.rekeys).toEqual([{
      oldId: 1,
      id: 2,
      oldStart: genuineStart,
      oldEnd: genuineStart + pill1.length,
      start: genuineStart,
      end: genuineStart + pill2.length,
    }])
    // The pasted literal at offset 0 stays literal; the re-keyed genuine pill expands.
    expect(expandPastePills(reconciled.value, store)).toBe(`${pill1}${bigA}`)
    expect(next).toBe(3)
  })

  it('leaves the pill and store alone when an edit does not duplicate a token', () => {
    const text = lines(10)
    const pill = formatPastePill(1, 10)
    const store = new Map<number, string>([[1, text]])
    let next = 2
    // Plain typing after the pill, a deletion before it, and a no-op edit.
    const appended = reconcilePastePills(pill, `${pill}x`, store, () => next++)
    expect(appended).toEqual({ value: `${pill}x`, rekeys: [] })
    const deleted = reconcilePastePills(`ab${pill}`, `a${pill}`, store, () => next++)
    expect(deleted).toEqual({ value: `a${pill}`, rekeys: [] })
    expect(reconcilePastePills(pill, pill, store, () => next++)).toEqual({ value: pill, rekeys: [] })
    // Nothing was re-keyed: the same id and text are still stored and allocated next.
    expect([...store.keys()]).toEqual([1])
    expect(next).toBe(2)
  })

  it('treats an edit that breaks the pill as destroyed and leaves re-keying to pruning', () => {
    const text = lines(10)
    const pill = formatPastePill(1, 10)
    const store = new Map<number, string>([[1, text]])
    let next = 2
    const broken = pill.slice(0, 6) + 'X' + pill.slice(7)
    const reconciled = reconcilePastePills(pill, broken, store, () => next++)
    expect(reconciled).toEqual({ value: broken, rekeys: [] })
    expect(next).toBe(2)
    // Pruning is what drops the now-unreferenced paste.
    pruneUnusedPills(reconciled.value, store)
    expect(store.size).toBe(0)
  })

  it('reports growing token lengths and re-keys only the duplicated pill of two', () => {
    // Id 9 -> 10 grows the token by one character: the reported spans carry the real delta.
    const store9 = new Map<number, string>([[9, lines(10)]])
    const pill9 = formatPastePill(9, 10)
    const grown = reconcilePastePills(pill9, `${pill9} ${pill9}`, store9, () => 10)
    const pill10 = formatPastePill(10, 10)
    expect(pill10.length).toBe(pill9.length + 1)
    expect(grown.value).toBe(`${pill10} ${pill9}`)
    expect(grown.rekeys).toEqual([{
      oldId: 9,
      id: 10,
      oldStart: 0,
      oldEnd: pill9.length,
      start: 0,
      end: pill10.length,
    }])
    expect(expandPastePills(grown.value, store9)).toBe(`${lines(10)} ${pill9}`)

    // Two real pills, only the second gets a literal copy: the first is never touched.
    const store = new Map<number, string>([[1, lines(10)], [2, lines(8)]])
    const pill1 = formatPastePill(1, 10)
    const pill2 = formatPastePill(2, 8)
    const before = `${pill1} ${pill2}`
    const after = `${pill1} ${pill2} copy ${pill2}`
    const both = reconcilePastePills(before, after, store, () => 3)
    const rekeyed2 = formatPastePill(3, 8)
    expect(both.value).toBe(`${pill1} ${rekeyed2} copy ${pill2}`)
    expect(both.rekeys).toEqual([{
      oldId: 2,
      id: 3,
      oldStart: pill1.length + 1,
      oldEnd: pill1.length + 1 + pill2.length,
      start: pill1.length + 1,
      end: pill1.length + 1 + rekeyed2.length,
    }])
    expect([...store.keys()].sort()).toEqual([1, 3])
    expect(expandPastePills(both.value, store)).toBe(`${lines(10)} ${lines(8)} copy ${pill2}`)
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

describe('highestPasteIdIn', () => {
  it('finds the highest #N named by any pill-shaped token, tracked or literal', () => {
    expect(highestPasteIdIn('')).toBe(0)
    expect(highestPasteIdIn('no pills here')).toBe(0)
    expect(highestPasteIdIn('compare with [Pasted #1 · 7 lines] from yesterday')).toBe(1)
    expect(highestPasteIdIn('[Pasted #3 · 2 lines] and [Pasted #12 · 9 lines]')).toBe(12)
    // Singular `line` and a token embedded in running text both count: it is the literal
    // shape history can carry, not a store lookup.
    expect(highestPasteIdIn('x[Pasted #4 · 1 line]y')).toBe(4)
  })

  it('ignores ids the allocator can never issue (M5: past MAX_SAFE_INTEGER or the 1e9 cap)', () => {
    // `[Pasted #9007199254740993 · 7 lines]` parses to 9007199254740992, where `+ 1` rounds
    // back to the same value: parking the allocator there used to freeze it, so every later
    // paste was handed the same id and overwrote the previous one. Such an id is not a pill.
    expect(highestPasteIdIn('[Pasted #9007199254740993 · 7 lines]')).toBe(0)
    expect(highestPasteIdIn('[Pasted #9007199254740992 · 7 lines]')).toBe(0)
    expect(highestPasteIdIn(`[Pasted #${MAX_PASTE_ID + 1} · 7 lines]`)).toBe(0)
    expect(highestPasteIdIn(`[Pasted #1${'0'.repeat(400)} · 7 lines]`)).toBe(0)
    // The bounds themselves are real ids: MAX_PASTE_ID still counts, and a valid token beside
    // an absurd one is still seen.
    expect(highestPasteIdIn(`[Pasted #${MAX_PASTE_ID} · 7 lines]`)).toBe(MAX_PASTE_ID)
    expect(highestPasteIdIn('[Pasted #9007199254740993 · 7 lines] then [Pasted #5 · 9 lines]')).toBe(5)
  })
})

describe('paste-id allocation is bounded and safe (M5)', () => {
  it('accepts only safe positive ids up to the 1e9 cap and wraps cleanly', () => {
    expect(isPasteId(1)).toBe(true)
    expect(isPasteId(MAX_PASTE_ID)).toBe(true)
    expect(isPasteId(0)).toBe(false)
    expect(isPasteId(-1)).toBe(false)
    expect(isPasteId(1.5)).toBe(false)
    expect(isPasteId(Number.NaN)).toBe(false)
    expect(isPasteId(Number.POSITIVE_INFINITY)).toBe(false)
    expect(isPasteId(MAX_PASTE_ID + 1)).toBe(false)
    expect(isPasteId(9_007_199_254_740_993)).toBe(false)
    // Incrementing always yields a safe id, wrapping to 1 at the cap rather than leaving it.
    expect(nextPasteIdAfter(1)).toBe(2)
    expect(nextPasteIdAfter(MAX_PASTE_ID - 1)).toBe(MAX_PASTE_ID)
    expect(nextPasteIdAfter(MAX_PASTE_ID)).toBe(1)
    expect(nextPasteIdAfter(9_007_199_254_740_993)).toBe(1)
  })

  it('allocates the first free id from a starting hint, skipping taken ones', () => {
    expect(allocatePasteId(1, () => false)).toEqual({ id: 1, next: 2 })
    // An out-of-range hint is pulled back to 1 instead of being handed out verbatim.
    expect(allocatePasteId(9_007_199_254_740_993, () => false)).toEqual({ id: 1, next: 2 })
    expect(allocatePasteId(0, () => false)).toEqual({ id: 1, next: 2 })
    const taken = new Set([1, 2, 3])
    expect(allocatePasteId(1, id => taken.has(id))).toEqual({ id: 4, next: 5 })
    // Wrapping at the cap keeps going from 1.
    expect(allocatePasteId(MAX_PASTE_ID, id => id === MAX_PASTE_ID)).toEqual({ id: 1, next: 2 })
  })

  it('gives up after a hard iteration bound instead of spinning forever', () => {
    // Every candidate is taken: the search must stop (fast) and report that it found nothing,
    // never loop without end and never return a taken id.
    const started = performance.now()
    expect(allocatePasteId(1, () => true)).toBeUndefined()
    expect(performance.now() - started).toBeLessThan(1_000)
  })

  it('never overwrites an existing paste when no id is free', () => {
    // A store holding ids 1..10001 leaves no free candidate inside the bounded window: the
    // genuine pill is left where it is (id 1, its stored text intact) instead of the re-key
    // clobbering id 10001's paste or minting an id the draft already shows literally.
    const store = new Map<number, string>()
    for (let id = 1; id <= 10_001; id += 1) store.set(id, `stored ${id}`)
    const pill1 = formatPastePill(1, 1)
    const before = pill1
    const after = `${pill1} ${pill1}`
    const reconciled = reconcilePastePills(before, after, store, () => 1)
    expect(reconciled.rekeys).toEqual([])
    expect(reconciled.value).toBe(after)
    expect(store.get(1)).toBe('stored 1')
    expect(store.get(10_001)).toBe('stored 10001')
    expect(store.size).toBe(10_001)
  })
})
