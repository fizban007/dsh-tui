import { describe, expect, it } from 'vitest'
import { insertText, killToEndOfLine, normalizePaste } from '../src/core/input.js'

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
