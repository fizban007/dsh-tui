import { describe, expect, it } from 'vitest'
import {
  buildTranscript, itemToLines, markdownToLines, parseInline, plainTranscript,
  sliceViewport, wrapParagraphs, wrapSpans, type RenderedLine,
} from '../src/ui/lines.js'
import type { Item, SessionState } from '../src/ui/controller.js'

function joined(lines: RenderedLine[]): string[] {
  return lines.map(line => line.spans.map(span => span.text).join(''))
}

function stateWith(items: Item[]): SessionState {
  return {
    sessionId: 's', profile: 'flare', cwd: '/tmp', title: '', route: { provider: 'flare', model: 'local-model' },
    status: 'idle', inFlight: false, items, live: { reasoning: '', text: '', tools: {} }, hint: '',
    showThinking: true, bridgeMethods: [],
  }
}

describe('parseInline', () => {
  it('splits bold and inline code spans', () => {
    expect(parseInline('a **b** c `d` e')).toEqual([
      { text: 'a ' }, { text: 'b', bold: true }, { text: ' c ' }, { text: 'd', code: true }, { text: ' e' },
    ])
  })
})

describe('wrapping', () => {
  it('wraps spans at the width and keeps styles', () => {
    const lines = wrapSpans([{ text: 'abcdefgh', color: 'cyan' }], 4)
    expect(joined(lines)).toEqual(['abcd', 'efgh'])
    expect(lines[1]?.spans[0]).toMatchObject({ color: 'cyan' })
  })
  it('splits paragraphs on newlines', () => {
    expect(joined(wrapParagraphs([{ text: 'one\ntwo' }], 20))).toEqual(['one', 'two'])
  })
  it('renders markdown-lite with code fences and headings', () => {
    const lines = joined(markdownToLines('# Title\n```ts\nlet x = 1\n```\n- item', 40))
    expect(lines).toContain('Title')
    expect(lines).toContain('let x = 1')
    expect(lines).toContain('  - item')
  })
})

describe('item lines', () => {
  it('renders tool results with diffs and turn receipts', () => {
    const items: Item[] = [
      { id: 1, kind: 'tool-result', callId: 'c', name: 'edit', status: 'ok', output: '', diffs: [{ path: '/tmp/a', oldText: 'old', newText: 'new' }] },
      { id: 2, kind: 'turn-end', reason: 'completed', durationMs: 1500 },
    ]
    const lines = joined(buildTranscript(stateWith(items), 60))
    expect(lines.some(line => line.includes('+ new'))).toBe(true)
    expect(lines.some(line => line.includes('- old'))).toBe(true)
    expect(lines).toContain('╰─ done · 1.5s')
  })
  it('hides reasoning when thinking is off', () => {
    const item: Item = { id: 1, kind: 'reasoning', text: 'think' }
    expect(itemToLines(item, 60, false)).toEqual([])
    expect(joined(itemToLines(item, 60, true))).toEqual(['│ · think'])
  })
})

describe('viewport slicing', () => {
  const lines: RenderedLine[] = Array.from({ length: 20 }, (_, i) => ({ spans: [{ text: `line ${i}` }] }))
  it('follows the tail when anchor is null', () => {
    const slice = sliceViewport(lines, 5, null)
    expect(joined(slice.lines)).toEqual(['line 15', 'line 16', 'line 17', 'line 18', 'line 19'])
    expect(slice).toMatchObject({ above: 15, below: 0, maxTop: 15 })
  })
  it('anchors when scrolled and reports lines above and below', () => {
    const slice = sliceViewport(lines, 5, 3)
    expect(joined(slice.lines)).toEqual(['line 3', 'line 4', 'line 5', 'line 6', 'line 7'])
    expect(slice).toMatchObject({ above: 3, below: 12 })
  })
  it('treats an anchor past the last page as following the tail', () => {
    expect(sliceViewport(lines, 5, 99)).toMatchObject({ above: 15, below: 0 })
  })
})

describe('plainTranscript', () => {
  it('joins lines for the scrollback dump', () => {
    const text = plainTranscript(stateWith([{ id: 1, kind: 'user', text: 'hi' }, { id: 2, kind: 'assistant', text: '**hello**' }]), 60)
    expect(text).toBe('› hi\nhello')
  })
})
