import { describe, expect, it } from 'vitest'
import {
  DraftUndoStack, MAX_UNDO_SNAPSHOTS, deleteBackward, deleteForward, deleteWordBackward, deleteWordForward,
  insertText, killToEndOfLine, lineEnd, lineStart, moveCursorDown, moveCursorUp, moveWordBackward,
  moveWordForward, nextCodePoint, normalizePaste, prevCodePoint, restoreStashedAfterSubmit, stashOrSwapDraft,
} from '../src/core/input.js'

describe('Ctrl-K (kill-line, prompt_toolkit semantics)', () => {
  it('kills from the cursor to the end of the line', () => {
    expect(killToEndOfLine('hello world', 5)).toEqual({ value: 'hello', position: 5 })
    expect(killToEndOfLine('hello world', 0)).toEqual({ value: '', position: 0 })
    expect(killToEndOfLine('hello world', 11)).toEqual({ value: 'hello world', position: 11 })
  })
  it('keeps later lines intact', () => {
    expect(killToEndOfLine('one two\nthree\nfour', 4)).toEqual({ value: 'one \nthree\nfour', position: 4 })
  })
  it('at a line end, removes the newline and joins the next line', () => {
    expect(killToEndOfLine('one\ntwo', 3)).toEqual({ value: 'onetwo', position: 3 })
    expect(killToEndOfLine('one\ntwo', 3)).toEqual({ value: 'onetwo', position: 3 })
  })
  it('does nothing past the end', () => {
    expect(killToEndOfLine('abc', 99)).toEqual({ value: 'abc', position: 3 })
  })
})

describe('paste input', () => {
  it('normalizes CR and CRLF pasted text to newlines without dropping blank lines', () => {
    expect(normalizePaste('one\r\ntwo\r\r\nthree\rfour')).toBe('one\ntwo\n\nthree\nfour')
    expect(normalizePaste('alpha\n\nbeta\n')).toBe('alpha\n\nbeta\n')
  })
  it('inserts a multi-line paste at the cursor and places the cursor after it', () => {
    expect(insertText('head\ntail', 4, '\n\nline')).toEqual({ value: 'head\n\nline\ntail', position: 10 })
    expect(insertText('abc', 99, 'XY')).toEqual({ value: 'abcXY', position: 5 })
  })
})

describe('multi-line prompt cursor navigation (Wave 1)', () => {
  it('finds the start and end of the logical line around a position', () => {
    const one = 'hello'
    expect(lineStart(one, 0)).toBe(0)
    expect(lineStart(one, 3)).toBe(0)
    expect(lineEnd(one, 0)).toBe(5)
    expect(lineEnd(one, 5)).toBe(5)

    const three = 'one\ntwo\nthree'
    // offsets: 0-2 'one', 3 the newline, 4-6 'two', 7 the newline, 8-12 'three'
    expect(lineStart(three, 0)).toBe(0)
    expect(lineStart(three, 2)).toBe(0)
    expect(lineStart(three, 3)).toBe(0)
    expect(lineStart(three, 4)).toBe(4)
    expect(lineStart(three, 6)).toBe(4)
    expect(lineStart(three, 8)).toBe(8)
    expect(lineStart(three, 12)).toBe(8)
    expect(lineEnd(three, 0)).toBe(3)
    expect(lineEnd(three, 2)).toBe(3)
    expect(lineEnd(three, 3)).toBe(3)
    expect(lineEnd(three, 4)).toBe(7)
    expect(lineEnd(three, 6)).toBe(7)
    expect(lineEnd(three, 8)).toBe(13)
    expect(lineEnd(three, 13)).toBe(13)
    // positions are clamped to the value
    expect(lineStart(three, -5)).toBe(0)
    expect(lineEnd(three, 999)).toBe(13)
  })

  it('steps up and down holding the column, clamping to a shorter line', () => {
    const three = 'one\ntwo\nthree'
    // column 1 on 'two' (offset 4 + 1 = 5) goes to column 1 of 'one' (offset 1)
    expect(moveCursorUp(three, 5)).toBe(1)
    // and back down to column 1 of 'two' again
    expect(moveCursorDown(three, 1)).toBe(5)
    // the longest column clamps to the shorter line: end of 'three' (13, col 5) up to 'two'
    expect(moveCursorUp(three, 13)).toBe(7)
    expect(moveCursorUp(three, 7)).toBe(3)
    // column 3 (the end of 'one') lands at column 3 of 'two'
    expect(moveCursorDown(three, 3)).toBe(7)
    // and column 3 of 'two' lands at column 3 of 'three'
    expect(moveCursorDown(three, 7)).toBe(11)
  })

  it('answers undefined at the first and last line so history can take the arrow', () => {
    const three = 'one\ntwo\nthree'
    expect(moveCursorUp(three, 0)).toBeUndefined()
    expect(moveCursorUp(three, 2)).toBeUndefined()
    expect(moveCursorUp(three, 3)).toBeUndefined()
    expect(moveCursorDown(three, 13)).toBeUndefined()
    expect(moveCursorDown(three, 8)).toBeUndefined()
    // a single-line draft has nowhere to move either way
    expect(moveCursorUp('one line', 4)).toBeUndefined()
    expect(moveCursorDown('one line', 4)).toBeUndefined()
    // an empty trailing line is reachable, and coming back lands at its column
    expect(moveCursorDown('a\n', 0)).toBe(2)
    expect(moveCursorUp('a\n', 2)).toBe(0)
  })
})

/** No lone surrogate anywhere: every high surrogate is followed by a low one. */
function wellFormed(text: string): boolean {
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index)
    if (code >= 0xd800 && code <= 0xdbff) {
      const low = text.charCodeAt(index + 1)
      if (!(low >= 0xdc00 && low <= 0xdfff)) return false
      index += 1
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return false
    }
  }
  return true
}

/** Whether `offset` in `text` sits between a high and its low surrogate. */
function splitsPair(text: string, offset: number): boolean {
  const before = text.charCodeAt(offset - 1)
  const after = text.charCodeAt(offset)
  return before >= 0xd800 && before <= 0xdbff && after >= 0xdc00 && after <= 0xdfff
}

describe('UTF-16 surrogate-safe editing (Wave B2)', () => {
  const rocket = '🚀' // two UTF-16 code units
  const value = `a${rocket}b` // a(0) high(1) low(2) b(3): length 4

  it('steps a whole code point with prevCodePoint / nextCodePoint', () => {
    expect(value.length).toBe(4)
    expect(nextCodePoint(value, 0)).toBe(1)
    expect(nextCodePoint(value, 1)).toBe(3)
    expect(nextCodePoint(value, 3)).toBe(4)
    expect(nextCodePoint(value, 4)).toBe(4)
    expect(prevCodePoint(value, 4)).toBe(3)
    expect(prevCodePoint(value, 3)).toBe(1)
    expect(prevCodePoint(value, 1)).toBe(0)
    expect(prevCodePoint(value, 0)).toBe(0)
    // positions are clamped rather than trusted
    expect(prevCodePoint(value, 99)).toBe(3)
    expect(nextCodePoint(value, -4)).toBe(1)
  })

  it('deletes a whole emoji without leaving a lone surrogate', () => {
    expect(deleteBackward(value, 3)).toEqual({ value: 'ab', position: 1 })
    expect(deleteForward(value, 1)).toEqual({ value: 'ab', position: 1 })
    // nothing at the ends
    expect(deleteBackward(value, 0)).toEqual({ value, position: 0 })
    expect(deleteForward(value, 4)).toEqual({ value, position: 4 })
    // a cursor sitting inside the pair snaps back to the boundary before deleting
    expect(deleteBackward(value, 2)).toEqual({ value: `${rocket}b`, position: 0 })
    expect(deleteForward(value, 2)).toEqual({ value: 'ab', position: 1 })
    for (const result of [deleteBackward(value, 3), deleteForward(value, 1), deleteBackward(value, 2), deleteForward(value, 2)]) {
      expect(wellFormed(result.value)).toBe(true)
    }
  })

  it('measures ↑/↓ columns in code points and lands on a boundary', () => {
    // 'a🚀b\nxyz': a=0, 🚀=1-2, b=3, \n=4, x=5, y=6, z=7
    const draft = `a${rocket}b\nxyz`
    // column 2 code points (after 'a🚀') on the second line is offset 7 (after 'xy')
    expect(moveCursorDown(draft, 3)).toBe(7)
    expect(moveCursorUp(draft, 7)).toBe(3)
    // column 1 into a line that starts with an emoji lands AFTER the emoji, never inside it
    const emojiLine = `abc\n${rocket}x`
    const landed = moveCursorDown(emojiLine, 1)
    expect(landed).toBe(6)
    if (landed === undefined) throw new Error('expected a landing offset')
    expect(splitsPair(emojiLine, landed)).toBe(false)
    expect(wellFormed(emojiLine)).toBe(true)
    // a column past the shorter line clamps to its end ('abc\n🚀' is 6 UTF-16 units)
    expect(moveCursorDown(`abc\n${rocket}`, 3)).toBe(6)
    // an offset inside a surrogate pair snaps to the boundary instead of splitting it
    expect(moveCursorUp(draft, 2)).toBeUndefined()
  })
})

describe('word-level cursor movement and deletion', () => {
  it('moves backward and forward over ASCII words and clamps at the ends', () => {
    const text = 'hello world'
    expect(moveWordBackward(text, 11)).toBe(6)
    expect(moveWordBackward(text, 8)).toBe(6)
    expect(moveWordBackward(text, 6)).toBe(0)
    expect(moveWordBackward(text, 5)).toBe(0)
    expect(moveWordBackward(text, 3)).toBe(0)
    expect(moveWordBackward(text, 0)).toBe(0)
    expect(moveWordBackward(text, 99)).toBe(6)
    expect(moveWordForward(text, 0)).toBe(5)
    expect(moveWordForward(text, 2)).toBe(5)
    expect(moveWordForward(text, 5)).toBe(11)
    expect(moveWordForward(text, 6)).toBe(11)
    expect(moveWordForward(text, 11)).toBe(11)
    expect(moveWordForward(text, 99)).toBe(11)
  })

  it('operates on code points (astral emoji and CJK stay whole)', () => {
    const rocket = '🚀'
    const text = `a${rocket}b 你好 世界`
    // a=0, rocket=1-2, b=3, space=4, 你=5, 好=6, space=7, 世=8, 界=9
    expect(moveWordForward(text, 0)).toBe(4)
    expect(moveWordForward(text, 4)).toBe(7)
    expect(moveWordForward(text, 7)).toBe(10)
    expect(moveWordBackward(text, 10)).toBe(8)
    expect(moveWordBackward(text, 8)).toBe(5)
    expect(moveWordBackward(text, 5)).toBe(0)
    expect(moveWordBackward(text, 4)).toBe(0)
    // Offsets inside the surrogate pair snap to a code-point boundary.
    expect(moveWordForward(text, 2)).toBe(4)
    expect(moveWordBackward(text, 2)).toBe(0)
    expect(splitsPair(text, 2)).toBe(true)
    expect(splitsPair(text, moveWordForward(text, 0))).toBe(false)
    expect(splitsPair(text, moveWordBackward(text, 10))).toBe(false)
  })

  it('treats punctuation as part of its whitespace-delimited word, matching Ctrl+W', () => {
    const text = 'foo.bar baz'
    expect(moveWordForward(text, 0)).toBe(7)
    expect(moveWordForward(text, 7)).toBe(11)
    expect(moveWordBackward(text, 11)).toBe(8)
    expect(moveWordBackward(text, 8)).toBe(0)
    // Whitespace-only text has no word to land on; both directions clamp.
    expect(moveWordForward('   \n ', 0)).toBe(5)
    expect(moveWordBackward('   \n ', 5)).toBe(0)
  })

  it('crosses lines and indentation cleanly', () => {
    const text = 'one two\nthree four'
    // one=0-2, space=3, two=4-6, \n=7, three=8-12, space=13, four=14-17
    expect(moveWordForward(text, 3)).toBe(7)
    expect(moveWordForward(text, 7)).toBe(13)
    expect(moveWordForward(text, 13)).toBe(18)
    expect(moveWordBackward(text, 18)).toBe(14)
    expect(moveWordBackward(text, 14)).toBe(8)
    expect(moveWordBackward(text, 13)).toBe(8)
    expect(moveWordBackward(text, 9)).toBe(8)
  })

  it('deleteWordBackward keeps the old Ctrl+W semantics and never splits a surrogate pair', () => {
    expect(deleteWordBackward('hello world', 11)).toEqual({ value: 'hello ', position: 6 })
    expect(deleteWordBackward('hello world', 8)).toEqual({ value: 'hello rld', position: 6 })
    expect(deleteWordBackward('one two\nthree four', 13)).toEqual({ value: 'one two\n four', position: 8 })
    expect(deleteWordBackward('foo bar  ', 9)).toEqual({ value: 'foo ', position: 4 })
    expect(deleteWordBackward('abc', 0)).toEqual({ value: 'abc', position: 0 })
    const rocket = '🚀'
    const text = `a${rocket}b`
    const deleted = deleteWordBackward(text, text.length)
    expect(deleted).toEqual({ value: '', position: 0 })
    expect(wellFormed(deleted.value)).toBe(true)
  })

  it('deleteWordForward removes the following word (or whitespace + next word) cleanly', () => {
    expect(deleteWordForward('hello world', 0)).toEqual({ value: ' world', position: 0 })
    expect(deleteWordForward('hello world', 5)).toEqual({ value: 'hello', position: 5 })
    expect(deleteWordForward('hello world', 11)).toEqual({ value: 'hello world', position: 11 })
    expect(deleteWordForward('one two\nthree', 3)).toEqual({ value: 'one\nthree', position: 3 })
    const rocket = '🚀'
    const text = `a${rocket} b`
    const deleted = deleteWordForward(text, 0)
    expect(deleted).toEqual({ value: ' b', position: 0 })
    expect(wellFormed(deleted.value)).toBe(true)
  })
})

describe('bounded draft undo (Ctrl+Z)', () => {
  const typeString = (undo: DraftUndoStack, start: { value: string; cursor: number }, text: string): { value: string; cursor: number } => {
    let before = start
    for (const ch of text) {
      const after = { value: before.value + ch, cursor: before.cursor + ch.length }
      undo.recordInsert(before, after, ch)
      before = after
    }
    return before
  }

  it('coalesces consecutive single-character inserts in one run into a single step', () => {
    const undo = new DraftUndoStack()
    const end = typeString(undo, { value: '', cursor: 0 }, 'hello')
    expect(end).toEqual({ value: 'hello', cursor: 5 })
    expect(undo.size).toBe(1)
    expect(undo.referencedValues()).toEqual([''])
    expect(undo.undo()).toEqual({ value: '', cursor: 0 })
    expect(undo.undo()).toBeUndefined()
  })

  it('starts a new step at a new word after whitespace while keeping spaces with the prior run', () => {
    const undo = new DraftUndoStack()
    const end = typeString(undo, { value: '', cursor: 0 }, 'hello world')
    expect(end).toEqual({ value: 'hello world', cursor: 11 })
    expect(undo.size).toBe(2)
    expect(undo.undo()).toEqual({ value: 'hello ', cursor: 6 })
    expect(undo.undo()).toEqual({ value: '', cursor: 0 })
    expect(undo.undo()).toBeUndefined()
  })

  it('breaks coalescing on cursor moves, multi-character inserts and breakCoalescing', () => {
    const undo = new DraftUndoStack()
    undo.recordInsert({ value: '', cursor: 0 }, { value: 'a', cursor: 1 }, 'a')
    // The cursor moved to the start before typing: before no longer matches the run end.
    undo.recordInsert({ value: 'a', cursor: 0 }, { value: 'ba', cursor: 1 }, 'b')
    expect(undo.size).toBe(2)
    undo.recordInsert({ value: 'ba', cursor: 1 }, { value: 'baXY', cursor: 3 }, 'XY')
    expect(undo.size).toBe(3)
    undo.breakCoalescing()
    undo.recordInsert({ value: 'baXY', cursor: 3 }, { value: 'baXYZ', cursor: 4 }, 'Z')
    expect(undo.size).toBe(4)
    expect(undo.undo()?.value).toBe('baXY')
  })

  it('records distinct bulk edit steps and caps retained snapshots at 50', () => {
    expect(MAX_UNDO_SNAPSHOTS).toBe(50)
    const undo = new DraftUndoStack()
    for (let index = 0; index < 60; index += 1) {
      undo.record({ value: `v${index}`, cursor: index % 3 })
    }
    expect(undo.size).toBe(50)
    expect(undo.referencedValues()).toHaveLength(50)
    expect(undo.referencedValues()[0]).toBe('v10')
    expect(undo.undo()?.value).toBe('v59')
    for (let index = 0; index < 49; index += 1) expect(undo.undo()).toBeDefined()
    expect(undo.undo()).toBeUndefined()

    const tiny = new DraftUndoStack(2)
    tiny.record({ value: 'a', cursor: 1 })
    tiny.record({ value: 'b', cursor: 1 })
    tiny.record({ value: 'c', cursor: 1 })
    expect(tiny.size).toBe(2)
    expect(tiny.referencedValues()).toEqual(['b', 'c'])
    tiny.clear()
    expect(tiny.size).toBe(0)
    expect(tiny.undo()).toBeUndefined()
    // Recording the same state twice does not add a duplicate no-op step.
    const duplicate = new DraftUndoStack()
    duplicate.record({ value: 'same', cursor: 2 })
    duplicate.record({ value: 'same', cursor: 2 })
    expect(duplicate.size).toBe(1)
  })
})

describe('draft stash (Alt+S)', () => {
  it('stashes a non-empty draft, restores into an empty composer, and swaps when both are non-empty', () => {
    const stashed = stashOrSwapDraft(undefined, { value: 'draft', cursor: 5 })
    expect(stashed).toEqual({
      stash: { value: 'draft', cursor: 5 },
      draft: { value: '', cursor: 0 },
      action: 'stashed',
    })
    expect(stashOrSwapDraft(stashed.stash, { value: '', cursor: 0 })).toEqual({
      stash: undefined,
      draft: { value: 'draft', cursor: 5 },
      action: 'restored',
    })
    expect(stashOrSwapDraft({ value: 'old', cursor: 1 }, { value: 'new', cursor: 3 })).toEqual({
      stash: { value: 'new', cursor: 3 },
      draft: { value: 'old', cursor: 1 },
      action: 'swapped',
    })
    expect(stashOrSwapDraft(undefined, { value: '', cursor: 0 }).action).toBe('empty')
  })

  it('clamps cursor offsets and auto-restores only into an empty composer after submit', () => {
    const stashed = stashOrSwapDraft(undefined, { value: 'abc', cursor: 99 })
    expect(stashed.stash).toEqual({ value: 'abc', cursor: 3 })
    expect(restoreStashedAfterSubmit({ value: 'stashed', cursor: 2 }, { value: '', cursor: 0 })).toEqual({
      stash: undefined,
      draft: { value: 'stashed', cursor: 2 },
      restored: true,
    })
    expect(restoreStashedAfterSubmit({ value: 'stashed', cursor: 2 }, { value: 'current', cursor: 3 }))
      .toMatchObject({ restored: false })
    expect(restoreStashedAfterSubmit(undefined, { value: '', cursor: 0 }).restored).toBe(false)
  })
})
