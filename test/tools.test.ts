import { describe, expect, it } from 'vitest'
import { cleanToolOutput, diffCounts, diffLines, diffsFromMeta, parseArgs, toolArgSummary } from '../src/core/tools.js'

describe('tool argument summaries', () => {
  it('summarizes known tools by their salient argument', () => {
    expect(toolArgSummary('bash', '{"command":"echo hello"}')).toBe('echo hello')
    expect(toolArgSummary('read', '{"file_path":"/tmp/a.txt","limit":5}')).toBe('/tmp/a.txt')
    expect(toolArgSummary('grep', '{"pattern":"foo","path":"src"}')).toBe('foo in src')
    expect(toolArgSummary('unknown_tool', '{"thing":"value"}')).toBe('thing: value')
  })
  it('falls back to raw text when arguments are not JSON', () => {
    expect(parseArgs('not json')).toBeUndefined()
    expect(toolArgSummary('bash', 'not json')).toBe('not json')
  })
})

describe('diffs', () => {
  it('narrows tool meta to file diffs', () => {
    expect(diffsFromMeta({ diffs: [{ path: '/a', oldText: 'x', newText: 'y' }, { path: 3 }] })).toEqual([{ path: '/a', oldText: 'x', newText: 'y' }])
    expect(diffsFromMeta({})).toBeUndefined()
    expect(diffsFromMeta(null)).toBeUndefined()
  })
  it('marks added, removed and context lines', () => {
    const lines = diffLines('a\nb\nc', 'a\nB\nc')
    expect(lines).toEqual([
      { type: 'ctx', text: 'a' },
      { type: 'del', text: 'b' },
      { type: 'add', text: 'B' },
      { type: 'ctx', text: 'c' },
    ])
    expect(diffCounts(lines)).toEqual({ added: 1, removed: 1 })
  })
  it('treats a null oldText as a new file', () => {
    expect(diffLines(null, 'x\ny')).toEqual([{ type: 'add', text: 'x' }, { type: 'add', text: 'y' }])
  })
  it('collapses long unchanged middles to a gap', () => {
    const oldText = ['top', ...Array.from({ length: 12 }, (_, i) => `same${i}`), 'bottom'].join('\n')
    const newText = oldText.replace('top', 'TOP').replace('bottom', 'BOTTOM')
    const lines = diffLines(oldText, newText)
    expect(lines.some(line => line.text === '…')).toBe(true)
    expect(diffCounts(lines)).toEqual({ added: 2, removed: 2 })
  })
})

describe('cleanToolOutput', () => {
  it('unwraps the fs tools envelope', () => {
    expect(cleanToolOutput('<path>/tmp/a.txt</path>\n<type>file</type>\n<content>\nCreated file\n</content>')).toBe('/tmp/a.txt\nCreated file')
    expect(cleanToolOutput('plain output')).toBe('plain output')
  })
})
