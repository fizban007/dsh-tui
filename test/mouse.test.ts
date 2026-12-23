import { describe, expect, it } from 'vitest'
import { isLeftButton, isMotion, parseMouseChunk, wheelDirection } from '../src/ui/mouse.js'

describe('SGR mouse parsing (pi-style)', () => {
  it('decodes press and release with zero-based coordinates', () => {
    expect(parseMouseChunk('\x1b[<0;12;5M')).toEqual([{ button: 0, x: 11, y: 4, release: false }])
    expect(parseMouseChunk('\x1b[<0;12;5m')).toEqual([{ button: 0, x: 11, y: 4, release: true }])
  })
  it('decodes wheel events and the alt multiplier bit', () => {
    const up = parseMouseChunk('\x1b[<64;3;2M')?.[0]
    const down = parseMouseChunk('\x1b[<65;3;2M')?.[0]
    const altUp = parseMouseChunk('\x1b[<72;3;2M')?.[0]
    expect(up !== undefined && wheelDirection(up.button)).toBe(-1)
    expect(down !== undefined && wheelDirection(down.button)).toBe(1)
    expect(altUp !== undefined && (altUp.button & 8) !== 0 && wheelDirection(altUp.button)).toBe(-1)
    expect(wheelDirection(0)).toBeUndefined()
  })
  it('flags left button and motion', () => {
    const press = parseMouseChunk('\x1b[<0;1;1M')?.[0]
    const drag = parseMouseChunk('\x1b[<32;4;4M')?.[0]
    expect(press !== undefined && isLeftButton(press)).toBe(true)
    expect(drag !== undefined && isMotion(drag)).toBe(true)
    expect(press !== undefined && isMotion(press)).toBe(false)
  })
  it('parses several reports in one chunk and rejects other input', () => {
    expect(parseMouseChunk('\x1b[<0;1;2M\x1b[<0;1;2m')).toHaveLength(2)
    expect(parseMouseChunk('hello')).toBeUndefined()
    expect(parseMouseChunk('\x1b[<0;1;2')).toBeUndefined()
    expect(parseMouseChunk('\x1b[<0;1;2Mhello')).toBeUndefined()
  })
  it('decodes the legacy X10 report', () => {
    const chunk = '\x1b[M' + String.fromCharCode(32, 33, 33)
    expect(parseMouseChunk(chunk)).toEqual([{ button: 0, x: 0, y: 0, release: false }])
  })
})
