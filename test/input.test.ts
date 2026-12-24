import { describe, expect, it } from 'vitest'
import {
  insertText, killToEndOfLine, lineEnd, lineStart, moveCursorDown, moveCursorUp, normalizePaste,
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
