import { describe, expect, it } from 'vitest'
import {
  deleteBackward, deleteForward, insertText, killToEndOfLine, lineEnd, lineStart, moveCursorDown, moveCursorUp,
  nextCodePoint, normalizePaste, prevCodePoint,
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
