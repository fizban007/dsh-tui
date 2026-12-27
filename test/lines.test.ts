import { describe, expect, it, vi } from 'vitest'
import {
  buildLogLines, buildLogLinesSplit, cellWidth, commandKind, createLogRenderCache, diffViewLines, duration, fitText, formatTurnTimestamp,
  inlineSpans, markdownLines, mutableTailStart, pastTense, plainTranscript, reasoningTitle, sanitizeRow,
  sanitizeTerminalText, sliceViewport, streamingLines, summarySpans, wrapSpans,
  type RenderedLine, type Span,
} from '../src/ui/lines.js'
import {
  BUILTIN_THEMES, FREEHAND_RAIL, LOGO_GRADIENT_STOPS, LOGO_MARK, LOGO_WIDTH, PALETTES, SPINELESS_RAIL, logoRowSpans, logoRows,
} from '../src/ui/theme.js'
import { renderUnifiedDiff } from '../src/ui/diff.js'
import { todoListLines } from '../src/profiles/dst/render.js'
import { selectionText } from '../src/ui/selection.js'
import type { Item, ShellItem } from '../src/ui/controller.js'
import { LOCAL_SHELL_MAX_BYTES, LOCAL_SHELL_TAIL_LINES } from '../src/core/shell.js'
import { btwLines, flareResultLines } from '../src/profiles/flare/render.js'
import { flareWorkerResult } from '../src/profiles/flare/tools.js'
import { dstProfile } from '../src/profiles/dst/index.js'
import { stateWith } from './support/fixtures.js'

const p = PALETTES.dark

function textOf(lines: RenderedLine[]): string[] {
  return lines.map(line => line.spans.map(span => span.text).join(''))
}

function spansOf(lines: RenderedLine[]): Span[] {
  return lines.flatMap(line => line.spans)
}

describe('text helpers (FreeHand)', () => {
  it('fits and wraps by terminal cells', () => {
    expect(fitText('abcdef', 4)).toBe('abc…')
    expect(cellWidth('日本')).toBe(4)
    expect(textOf(wrapSpans([{ text: 'abcdef', color: 'cyan' }], 4))).toEqual(['abcd', 'ef'])
  })
  it('past tense follows FreeHand IRREGULAR rules', () => {
    expect(pastTense('Clarifying the task')).toBe('Clarified the task')
    expect(pastTense('Reading and writing files')).toBe('Read and wrote files')
    expect(pastTense('Something')).toBe('Something')
  })
  it('duration and reasoning titles follow FreeHand', () => {
    expect(duration(12)).toBe('12s')
    expect(duration(65)).toBe('1m 05s')
    expect(reasoningTitle('**Planning the fix**\n\nLook at the file')).toEqual({ title: 'Planning the fix', body: 'Look at the file' })
    expect(reasoningTitle('Plain first line\nrest')).toEqual({ title: 'Plain first line', body: 'rest' })
    expect(reasoningTitle('One line only')).toEqual({ title: 'One line only', body: 'One line only' })
  })
  it('summarizes bash commands by kind', () => {
    expect(commandKind('grep -r foo .')).toBe('search')
    expect(commandKind('ls -la')).toBe('list')
    expect(commandKind('cat x')).toBe('read')
    expect(commandKind('echo hi > x')).toBe('run')
    const spans = summarySpans(['grep a .', 'grep b .', 'ls'], true)
    expect(spans.map(span => span.text).join('')).toBe('Searching for 2 patterns, listing 1 directory…')
    expect(summarySpans(['ls'], false).map(span => span.text).join('')).toBe('Listed 1 directory')
  })
})

describe('markdown', () => {
  it('styles inline bold, code and links', () => {
    expect(inlineSpans('a **b** `c`')).toEqual([{ text: 'a ' }, { text: 'b', bold: true }, { text: ' ' }, { text: 'c', color: 'code' }])
    expect(inlineSpans('[docs](https://x)')[0]).toMatchObject({ text: 'docs', underline: true, color: 'accent' })
  })
  it('renders headings, bullets and framed code fences', () => {
    const rows = markdownLines('# Title\n- item one\n```\ncode line\n```', 40)
    const lines = textOf(rows)
    expect(lines[0]).toBe('Title')
    expect(lines[1]).toBe('- item one')
    expect(lines[2]?.startsWith('┌─ code ')).toBe(true)
    expect(lines[2]?.length).toBe(40)
    expect(lines[3]).toBe('│ code line')
  })
  it('renders GFM tables with aligned columns, bold headers and right alignment', () => {
    const table = ['| Name | Count |', '| :--- | ---: |', '| alpha | 1 |', '| beta | 22 |'].join('\n')
    const rendered = markdownLines(table, 50)
    const lines = textOf(rendered)
    // Header, the header rule, the two body rows and the rule between them.
    expect(lines).toHaveLength(5)
    expect(lines[0]).toContain('Name')
    expect(lines[0]).toContain('Count')
    expect(lines[0]).toContain(' │ ')
    const headerSpans = rendered[0]?.spans.filter(span => span.text.includes('Name') || span.text.includes('Count')) ?? []
    expect(headerSpans.length).toBeGreaterThan(0)
    expect(headerSpans.every(span => span.bold === true)).toBe(true)
    expect(lines[1]).toMatch(/^─+┼─+$/)
    expect(lines[2]).toContain('alpha')
    expect(lines[2]?.endsWith('1')).toBe(true)
    expect(lines[3]).toMatch(/^─+┼─+$/)
    expect(lines[3]).toBe(lines[1])
    expect(lines[4]?.endsWith('22')).toBe(true)
    expect(lines[2]?.length).toBe(lines[4]?.length)
  })
  it('wraps table cells to the terminal width without breaking the column layout', () => {
    const table = [
      '| Feature | Details |',
      '| --- | --- |',
      `| ${'alpha beta gamma delta epsilon zeta eta theta'.replace(/ /g, ' ')} | ${'word '.repeat(18).trim()} |`,
      '| short | tail |',
    ].join('\n')
    const lines = markdownLines(table, 44).map(line => line.spans.map(span => span.text).join(''))
    expect(lines.length).toBeGreaterThan(4)
    expect(lines.every(line => cellWidth(line) <= 44)).toBe(true)
    expect(lines.filter(line => line.includes('│')).every(line => (line.match(/│/g) ?? []).length === 1)).toBe(true)
    expect(lines.some(line => line.includes('short'))).toBe(true)
    expect(lines.some(line => line.includes('tail'))).toBe(true)
  })
  it('keeps escaped pipes and pipes inside inline code in one cell', () => {
    const table = ['| Left | Right |', '| --- | :---: |', '| a \\| b | `x | y` |'].join('\n')
    const lines = textOf(markdownLines(table, 60))
    expect(lines).toHaveLength(3)
    expect(lines[2]).toContain('a | b')
    expect(lines[2]).toContain('x | y')
    expect((lines[2]?.match(/│/g) ?? []).length).toBe(1)
  })
  it('leaves piped lines without a delimiter row as ordinary text', () => {
    const lines = textOf(markdownLines('one | two\nthree | four', 60))
    expect(lines).toEqual(['one | two', 'three | four'])
  })
})

/** Every rendered row is one screen row: no embedded newline, never wider than the terminal. */
function expectRowsFit(rows: RenderedLine[], width: number): void {
  for (const row of rows) {
    const text = textOf([row])[0] ?? ''
    expect(text.includes('\n')).toBe(false)
    expect(cellWidth(text)).toBeLessThanOrEqual(width)
  }
}

describe('code block framing (Wave 2)', () => {
  it('opens with a rule header named by the fence language and rails every code row', () => {
    const rows = markdownLines('```ts\nconst x = 1\n```', 60)
    const lines = textOf(rows)
    expect(lines).toHaveLength(3)
    expect(lines[0]).toBe(`┌─ ts ${'─'.repeat(60 - 6)}`)
    // The header is pure decoration, so a copy over the block skips it entirely.
    expect(rows[0]?.decor).toBe(60)
    expect(rows[0]?.spans).toEqual([{ text: lines[0], color: 'rule', dim: true }])
    expect(lines[1]).toBe('│ const x = 1')
    expect(rows[1]?.decor).toBe(2)
    expect(rows[1]?.spans[0]).toEqual({ text: '│ ', color: 'rule' })
    // The frame closes under the last code row with a rule as wide as the header.
    expect(lines[2]).toBe(`└${'─'.repeat(60 - 1)}`)
    expect(rows[2]?.decor).toBe(60)
    expect(rows[2]?.spans).toEqual([{ text: lines[2], color: 'rule', dim: true }])
    expectRowsFit(rows, 60)
  })

  it('defaults a blank fence to `code` and colours plain code bodies', () => {
    const plain = markdownLines('```\nplain text\n```', 30)
    expect(textOf(plain)[0]?.startsWith('┌─ code ')).toBe(true)
    const body = plain[1]?.spans.filter(span => span.text.includes('plain')) ?? []
    expect(body.length).toBeGreaterThan(0)
    expect(body.every(span => span.color === 'code')).toBe(true)
    // A typed fence is highlighted by palette role: keywords accent, numbers num, and
    // plain identifiers left in the terminal's default colour.
    const typed = markdownLines('```ts\nlet a = 1\n```', 30)
    expect(textOf(typed)[0]).toBe(`┌─ ts ${'─'.repeat(30 - 6)}`)
    const typedBody = typed[1]?.spans.slice(1) ?? []
    expect(typedBody.find(span => span.text.includes('let'))?.color).toBe('accent')
    expect(typedBody.find(span => span.text.includes('1'))?.color).toBe('num')
    const identifier = typedBody.find(span => span.text.includes('a'))
    expect(identifier?.color).toBeUndefined()
    // An unknown language is never mis-highlighted: its body keeps the default colour.
    const unknown = markdownLines('```unknownlang\nlet a = 1\n```', 30)
    expect(unknown[1]?.spans.slice(1).every(span => span.color === undefined)).toBe(true)
    // `text` is a plaintext fence too.
    const textFence = markdownLines('```text\nbody\n```', 30)
    expect(textFence[1]?.spans.filter(span => span.text.includes('body')).every(span => span.color === 'code')).toBe(true)
    expectRowsFit(plain, 30)
    expectRowsFit(typed, 30)
    expectRowsFit(unknown, 30)
  })

  it('wraps long code rows behind the rail, keeping softWrap and decor', () => {
    const long = 'const value = someFunction(alpha, beta, gamma, delta, epsilon, zeta, eta, theta)'
    const rows = markdownLines(`\`\`\`ts\n${long}\n\`\`\``, 40)
    expectRowsFit(rows, 40)
    // Header above, closing border below: the code rows are what sits between them.
    const body = rows.slice(1, -1)
    expect(body.length).toBeGreaterThan(1)
    expect(body.every(row => row.decor === 2)).toBe(true)
    expect(body[0]?.softWrap).toBeUndefined()
    expect(body.slice(1).every(row => row.softWrap === true)).toBe(true)
    expect(body.every(row => textOf([row])[0]?.startsWith('│ ') === true)).toBe(true)
    expect(textOf([rows[rows.length - 1]!])[0]?.startsWith('└')).toBe(true)
  })

  it('keeps the rail on an empty line inside a fence', () => {
    const rows = markdownLines('```\nfirst\n\nsecond\n```', 40)
    const lines = textOf(rows)
    expect(lines.filter(line => line === '│ ')).toHaveLength(1)
    expect(lines).toContain('│ first')
    expect(lines).toContain('│ second')
    expect(rows.filter(row => row.decor === 2)).toHaveLength(3)
    expectRowsFit(rows, 40)
  })

  it('stops the header rule at 64 cells on a wide terminal', () => {
    const rows = markdownLines('```js\nx = 1\n```', 120)
    expect(cellWidth(textOf(rows)[0] ?? '')).toBe(64)
    expect(textOf(rows)[0]?.startsWith('┌─ js ')).toBe(true)
    expectRowsFit(rows, 120)
  })

  it('falls back to plain wrapped code on a narrow terminal', () => {
    const rows = markdownLines('```ts\nconst x = 1\n```', 12)
    const lines = textOf(rows)
    expect(lines.some(line => line.includes('┌─'))).toBe(false)
    expect(lines.some(line => line.startsWith('│ '))).toBe(false)
    expect(lines.join(' ')).toContain('const')
    expectRowsFit(rows, 12)
  })

  it('keeps the frame out of a drag-copy of an assistant reply', () => {
    const rows = buildLogLines(stateWith([
      { id: 1, kind: 'assistant', text: 'before\n\n```ts\nconst x = 1\n```' },
    ]), 60, false, p)
    const index = rows.findIndex(row => textOf([row])[0]?.includes('│ const x = 1') === true)
    expect(index).toBeGreaterThan(0)
    const row = rows[index]!
    const text = textOf([row])[0] ?? ''
    // The branch gutter (4) and the code rail (2) are both decoration.
    expect(row.decor).toBe(6)
    const copied = selectionText(rows, {
      start: { row: index, col: 0 },
      end: { row: index, col: cellWidth(text) - 1 },
      endBoundary: false,
    })
    expect(copied).toBe('const x = 1')
  })
})

describe('narrow tables fall back to a vertical list (Wave 2)', () => {
  // Four columns need 4 * 4 + 3 * 3 = 25 cells; these tests render below that.
  const table = [
    '| Name | Count | Note | Owner |',
    '| --- | --- | --- | --- |',
    '| alpha | 1 | first note | ada |',
    '| beta | 22 | a fairly long note that has to wrap cleanly | bob |',
  ].join('\n')

  it('renders Header: value rows instead of raw pipes when the columns do not fit', () => {
    const rows = markdownLines(table, 22)
    const lines = textOf(rows)
    expectRowsFit(rows, 22)
    expect(lines.some(line => line.includes('|'))).toBe(false)
    expect(lines.some(line => line.startsWith('Name: '))).toBe(true)
    expect(lines.some(line => line.startsWith('Count: '))).toBe(true)
    expect(lines.some(line => line.includes('first note'))).toBe(true)
    // One dim rule separates the body rows.
    const rules = rows.filter(row => (textOf([row])[0] ?? '').startsWith('─'))
    expect(rules).toHaveLength(1)
    expect(rules[0]?.spans.every(span => span.color === 'rule' && span.dim === true)).toBe(true)
    expect(rules[0]?.decor).toBe(22)
  })

  it('labels each value in bold and hangs wrapped values off their label', () => {
    const rows = markdownLines(table, 22)
    const label = rows.find(row => (textOf([row])[0] ?? '').startsWith('Note: '))
    expect(label?.spans[0]).toMatchObject({ text: 'Note: ', bold: true })
    // The long note wraps; its continuation rows indent past the label and stay decoration.
    const note = rows.findIndex(row => {
      const line = textOf([row])[0] ?? ''
      return line.startsWith('Note: ') && line.includes('fairly')
    })
    expect(note).toBeGreaterThan(0)
    const continuation = rows[note + 1]
    expect(textOf([continuation!])[0]?.startsWith('      ')).toBe(true)
    expect(continuation?.decor).toBe(cellWidth('Note: '))
    expect(continuation?.softWrap).toBe(true)
  })

  it('keeps the column layout when the table does fit', () => {
    const rows = markdownLines(table, 100)
    const lines = textOf(rows)
    expect(lines.some(line => line.includes(' │ '))).toBe(true)
    expect(lines.some(line => line.startsWith('Name: '))).toBe(false)
    expectRowsFit(rows, 100)
  })
})

describe('log grammar', () => {
  it('bands your message and threads the reply with a receipt', () => {
    const items: Item[] = [
      { id: 1, kind: 'user', text: 'hello' },
      { id: 2, kind: 'assistant', text: '**hi**' },
      { id: 3, kind: 'turn-end', outcome: 'completed', durationMs: 1500 },
    ]
    const lines = buildLogLines(stateWith(items), 60, false, p)
    expect(textOf(lines).map(line => line.trimEnd())).toEqual([' › hello', ' │', ' ├─ hi', ' │', ' ╰─ ✓ Worked for 1s'])
    const band = lines[0]?.spans ?? []
    expect(band.every(span => span.bg === 'band')).toBe(true)
    expect(band.map(span => span.text).join('').length).toBe(60)
    expect(lines[1]?.spans[0]).toEqual({ text: ' │', color: 'rule' })
  })
  it('folds a whole turn response when the user prompt arrow is clicked', () => {
    const items: Item[] = [
      { id: 1, kind: 'user', text: 'first question' },
      { id: 2, kind: 'assistant', text: 'first answer' },
      { id: 3, kind: 'tool-call', callId: 'c1', name: 'bash', args: '{"command":"ls"}', startedAt: 0 },
      { id: 4, kind: 'tool-result', callId: 'c1', name: 'bash', status: 'ok', output: 'file.txt' },
      { id: 5, kind: 'turn-end', outcome: 'completed', durationMs: 1200 },
      { id: 6, kind: 'user', text: 'second question' },
      { id: 7, kind: 'assistant', text: 'second answer' },
      { id: 8, kind: 'turn-end', outcome: 'completed', durationMs: 800 },
    ]
    const state = stateWith(items)
    const open = buildLogLines(state, 60, false, p)
    const openLines = textOf(open)
    const openPromptRow = openLines.findIndex(line => line.includes('first question'))
    expect(openPromptRow).toBeGreaterThanOrEqual(0)
    expect(open[openPromptRow]?.click).toEqual({ kind: 'turn', id: 1, expanded: true })
    expect(open[openPromptRow]?.clickCols).toEqual([0, 3])
    expect(openLines.join('\n')).toContain('first answer')

    const folded = buildLogLines(state, 60, false, p, { turns: new Map([[1, false]]) })
    const foldedLines = textOf(folded)
    const foldedPromptRow = foldedLines.findIndex(line => line.includes('first question'))
    expect(folded[foldedPromptRow]?.click).toEqual({ kind: 'turn', id: 1, expanded: false })
    const joined = foldedLines.join('\n')
    expect(joined).toContain('first question')
    expect(joined).not.toContain('first answer')
    expect(joined).not.toContain('file.txt')
    expect(joined).not.toContain('Worked for 1s')
    expect(joined).toContain('second question')
    expect(joined).toContain('second answer')
    const secondPromptRow = foldedLines.findIndex(line => line.includes('second question'))
    expect(folded[secondPromptRow]?.click).toEqual({ kind: 'turn', id: 6, expanded: true })
  })
  it('keeps live streaming text out of the committed transcript and in its own tail', () => {
    const running = stateWith([{ id: 1, kind: 'user', text: 'live question' }], {
      status: 'running', inFlight: true, live: { reasoning: 'hmm', text: 'partial answer', tools: {} }, streamChars: 10,
    })
    // The committed log (what `<Static>` prints, once and for all) never carries provisional text.
    const committed = textOf(buildLogLines(running, 60, false, p)).join('\n')
    expect(committed).toContain('live question')
    expect(committed).not.toContain('partial answer')
    // The provisional tail is its own render, so it can grow, be replaced or vanish.
    const tail = textOf(streamingLines(running, 60)).join('\n')
    expect(tail).toContain('partial answer')
    expect(tail).not.toContain('live question')
  })
  it('renders the trunk draft when no official stream text has arrived yet', () => {
    const drafting = stateWith([{ id: 1, kind: 'user', text: 'live question' }], {
      status: 'running', inFlight: true, draft: { attemptId: 't1', text: 'draft answer', reasoning: 'hmm', startedAt: 0 },
    })
    expect(textOf(streamingLines(drafting, 60)).join('\n')).toContain('draft answer')
    // The official stream wins once it starts.
    const official = stateWith([{ id: 1, kind: 'user', text: 'live question' }], {
      status: 'running', inFlight: true, live: { reasoning: '', text: 'official answer', tools: {} },
      draft: { attemptId: 't1', text: 'draft answer', reasoning: 'hmm', startedAt: 0 },
    })
    const tail = textOf(streamingLines(official, 60)).join('\n')
    expect(tail).toContain('official answer')
    expect(tail).not.toContain('draft answer')
  })
  it('hides the streaming tail when the active turn is folded', () => {
    const running = stateWith([{ id: 1, kind: 'user', text: 'live question' }], {
      status: 'running', inFlight: true, live: { reasoning: 'hmm', text: 'partial answer', tools: {} }, streamChars: 10,
    })
    expect(textOf(streamingLines(running, 60)).join('\n')).toContain('partial answer')
    expect(textOf(streamingLines(running, 60, { turns: new Map([[1, false]]) }))).toEqual([])
    // A closed turn is never collapsed by the live tail.
    const closed = stateWith([
      { id: 1, kind: 'user', text: 'live question' },
      { id: 2, kind: 'turn-end', outcome: 'completed' },
    ], { live: { reasoning: '', text: 'late text', tools: {} } })
    expect(textOf(streamingLines(closed, 60, { turns: new Map([[1, false]]) })).join('\n')).toContain('late text')
  })
  it('drops the streaming tail once the assistant message commits', () => {
    const streaming = stateWith([{ id: 1, kind: 'user', text: 'q' }], {
      status: 'running', inFlight: true, live: { reasoning: '', text: 'hello', tools: {} },
    })
    expect(textOf(streamingLines(streaming, 60)).join('\n')).toContain('hello')
    const committed = stateWith([
      { id: 1, kind: 'user', text: 'q' },
      { id: 2, kind: 'assistant', text: 'hello' },
    ], { live: { reasoning: '', text: '', tools: {} } })
    expect(streamingLines(committed, 60)).toEqual([])
    expect(textOf(buildLogLines(committed, 60, false, p)).join('\n')).toContain('hello')
  })
  it('folds reasoning to the “Thought” header and expands to the whole block', () => {
    const items: Item[] = [{ id: 1, kind: 'reasoning', title: 'Checking the logs', body: 'Detailed steps', text: 'Checking the logs\nDetailed steps' }]
    const folded = buildLogLines(stateWith(items, { thinking: 'titles' }), 60, false, p)
    expect(textOf(folded)).toEqual([' ├─ ▸ Thought (2 lines) · Ctrl-T to expand'])
    expect(folded[0]?.click).toEqual({ kind: 'reasoning', id: 1, expanded: false })
    const labelSpans = folded[0]?.spans ?? []
    expect(labelSpans.every(span => span.dim === true)).toBe(true)
    // The triangle is upright: it is a glyph, not the italic label the block used to print.
    expect(labelSpans.find(span => span.text.includes('▸'))?.italic).not.toBe(true)
    expect(textOf(buildLogLines(stateWith(items, { thinking: 'off' }), 60, false, p))).toEqual([])
    expect(textOf(buildLogLines(stateWith(items, { thinking: 'full' }), 60, false, p))).toEqual([' ├─ ▾ Thought (2 lines) · Ctrl-T to collapse', ' │    Checking the logs', ' │    Detailed steps'])
  })
  it('counts a single thinking line as “1 line” and four as “4 lines”', () => {
    const one: Item[] = [{ id: 1, kind: 'reasoning', title: 'Only one line', body: '', text: 'Only one line' }]
    expect(textOf(buildLogLines(stateWith(one, { thinking: 'titles' }), 60, false, p))).toEqual([' ├─ ▸ Thought (1 line) · Ctrl-T to expand'])
    expect(textOf(buildLogLines(stateWith(one, { thinking: 'full' }), 60, false, p))).toEqual([' ├─ ▾ Thought (1 line) · Ctrl-T to collapse', ' │    Only one line'])
    const four: Item[] = [{ id: 2, kind: 'reasoning', title: 'one', body: '', text: 'one\ntwo\n\nthree\nfour' }]
    const folded = buildLogLines(stateWith(four, { thinking: 'titles' }), 60, false, p)
    expect(textOf(folded)).toEqual([' ├─ ▸ Thought (4 lines) · Ctrl-T to expand'])
    // Expanded: the header names the count and every non-blank line sits on the turn spine.
    const open = buildLogLines(stateWith(four, { thinking: 'full' }), 60, false, p)
    expect(textOf(open)).toEqual([' ├─ ▾ Thought (4 lines) · Ctrl-T to collapse', ' │    one', ' │    two', ' │    three', ' │    four'])
    expect(open.every(line => line.click?.kind === 'reasoning' && line.click.expanded === true)).toBe(true)
    // A block with no content prints nothing at all, in every mode.
    const empty: Item[] = [{ id: 3, kind: 'reasoning', title: '', body: '', text: '   \n\n' }]
    expect(textOf(buildLogLines(stateWith(empty, { thinking: 'full' }), 60, false, p))).toEqual([])
  })
  it('clamps the Thought header to the viewport at narrow widths', () => {
    const four: Item[] = [{ id: 2, kind: 'reasoning', title: 'one', body: '', text: 'one\ntwo\nthree\nfour' }]
    // The folded header is 42 cells wide at full length (` ├─ ▸ Thought (4 lines) · Ctrl-T to
    // expand`): narrow terminals used to emit a row wider than the viewport, which wraps and
    // corrupts every row below on the fullscreen viewport.
    for (const width of [10, 20, 35, 60, 120]) {
      for (const mode of ['titles', 'full'] as const) {
        const lines = buildLogLines(stateWith(four, { thinking: mode }), width, false, p)
        expect(lines.length).toBeGreaterThan(0)
        for (const line of lines) {
          expect(cellWidth(line.spans.map(span => span.text).join(''))).toBeLessThanOrEqual(width)
        }
        // The header stays one muted click target after clamping (clampRow collapses it to a
        // single plain span; the muted style is re-applied).
        const header = lines[0]
        expect(header?.click).toEqual({ kind: 'reasoning', id: 2, expanded: mode === 'full' })
        expect(header?.spans.every(span => span.dim === true)).toBe(true)
        expect(cellWidth(header?.spans.map(span => span.text).join('') ?? '')).toBeLessThanOrEqual(width)
      }
    }
    // The header fits whole at 60 cells and is shortened at 20 and 35.
    expect(textOf(buildLogLines(stateWith(four, { thinking: 'titles' }), 60, false, p)))
      .toEqual([' ├─ ▸ Thought (4 lines) · Ctrl-T to expand'])
    expect(cellWidth(textOf(buildLogLines(stateWith(four, { thinking: 'titles' }), 20, false, p))[0] ?? '')).toBeLessThanOrEqual(20)
    expect(cellWidth(textOf(buildLogLines(stateWith(four, { thinking: 'titles' }), 35, false, p))[0] ?? '')).toBeLessThanOrEqual(35)
  })
  it('draws the Thought header and its expanded body on the shared turn spine', () => {
    const four: Item[] = [{ id: 2, kind: 'reasoning', title: 'one', body: '', text: 'one\ntwo' }]
    const folded = buildLogLines(stateWith(four, { thinking: 'titles' }), 60, false, p)
    const opened = buildLogLines(stateWith(four, { thinking: 'full' }), 60, false, p)
    // The header opens with the turn's branch connector — the `│` at column 1 never breaks.
    expect(textOf(folded)[0]?.startsWith(' ├─ ▸ Thought')).toBe(true)
    expect(textOf(opened)[0]?.startsWith(' ├─ ▾ Thought')).toBe(true)
    // Expanded content rows hang off the rail's subrow gutter: the one `│` spine stays at
    // column 1 and no row draws a second, shifted vertical bar.
    for (const row of textOf(opened).slice(1)) {
      expect(row.startsWith(' │    ')).toBe(true)
      expect(row.indexOf('│')).toBe(1)
      expect(row.slice(2).includes('│')).toBe(false)
    }
    // Expanded header names the collapse shortcut.
    expect(textOf(opened)[0]).toContain('· Ctrl-T to collapse')
    // The decoration a copy skips is the gutter: the branch on the header, the subrow on rows.
    expect(folded[0]?.decor).toBe(cellWidth(' ├─ '))
    expect(opened.slice(1).every(line => line.decor === cellWidth(' │    '))).toBe(true)
    // Every row stays one screen row inside the viewport from 4 to 120 cells wide.
    const long: Item[] = [{ id: 3, kind: 'reasoning', title: '', body: '', text: 'a long thought line that would wrap at a narrow width' }]
    for (let width = 4; width <= 120; width += 1) {
      for (const mode of ['titles', 'full'] as const) {
        for (const line of buildLogLines(stateWith(long, { thinking: mode }), width, false, p)) {
          expect(cellWidth(line.spans.map(span => span.text).join(''))).toBeLessThanOrEqual(width)
          expect(line.decor ?? 0).toBeLessThanOrEqual(width)
        }
      }
    }
  })
  it('wraps long expanded Thinking lines inside the width on the shared subrow gutter', () => {
    const thought = 'the parser pipeline rewrote the retry helper and then checked every invariant in the suite before finishing'
    const item: Item[] = [{ id: 4, kind: 'reasoning', title: 'long', body: '', text: thought }]
    for (const width of [20, 60, 100]) {
      const lines = buildLogLines(stateWith(item, { thinking: 'full' }), width, false, p)
      const rows = textOf(lines)
      // Header stays on the turn spine, clickable and muted.
      expect(rows[0]?.startsWith(' ├─ ▾ Thought (1 line) · Ctrl-T to collapse') || rows[0]?.startsWith(' ├─ ▾ Thought')).toBe(true)
      expect(lines[0]?.click).toEqual({ kind: 'reasoning', id: 4, expanded: true })
      // The content wraps into several viewport-width rows, each on the shared ` │    `
      // subrow gutter: the one spine at column 1, no second shifted bar.
      const body = rows.slice(1)
      expect(body.length).toBeGreaterThan(1)
      for (const row of body) {
        expect(row.startsWith(' │    ')).toBe(true)
        expect(row.indexOf('│')).toBe(1)
        expect(row.slice(2).includes('│')).toBe(false)
        expect(cellWidth(row)).toBeLessThanOrEqual(width)
      }
      for (const line of lines) {
        expect(line.spans.some(span => span.text.length > 1)).toBe(true)
        expect(line.decor ?? 0).toBeLessThanOrEqual(width)
      }
      // Continuation rows are soft wraps of the same logical line, so a copy joins them back.
      expect(lines.slice(2).every(line => line.softWrap === true)).toBe(true)
      // Every character of the thought survives the wrap; nothing is dropped or truncated.
      // The wrapped rows are contiguous slices of the one logical line.
      expect(body.map(row => row.slice(' │    '.length)).join('')).toBe(thought)
      // Body text stays muted italic (the subrow gutter itself is the rule-coloured first span).
      for (const line of lines.slice(1)) {
        expect(line.spans[0]?.text).toBe(' │    ')
        for (const span of line.spans.slice(1)) {
          if (span.text.trim().length === 0) continue
          expect(span.dim).toBe(true)
          expect(span.italic).toBe(true)
        }
      }
    }
  })
  it('draws Thought body rows on whichever rail is active (FreeHand spine, spineless spaces)', () => {
    // One long thought so both settled-expanded and live-streaming rows wrap onto several rows.
    const thought = 'the parser pipeline rewrote the retry helper and then checked every invariant in the suite before finishing'
    const settled: Item[] = [{ id: 4, kind: 'reasoning', title: 'long', body: '', text: thought }]
    const live = stateWith([{ id: 1, kind: 'user', text: 'q' }], {
      status: 'running', inFlight: true, live: { reasoning: thought, text: '', tools: {} },
    })
    // FreeHand: the shared ` │    ` subrow gutter on every wrapped body row, header on the branch.
    for (const width of [20, 60, 100]) {
      const settledRows = buildLogLinesSplit(stateWith(settled, { thinking: 'full' }), width, false, p, {}, undefined, undefined, 0, { rail: FREEHAND_RAIL }).lines
      const settledText = textOf(settledRows)
      expect(settledText[0]?.startsWith(' ├─ ▾ Thought')).toBe(true)
      expect(settledRows[0]?.decor).toBe(cellWidth(' ├─ '))
      for (const line of settledRows.slice(1)) {
        const row = textOf([line])[0] ?? ''
        expect(row.startsWith(' │    ')).toBe(true)
        expect(row.indexOf('│')).toBe(1)
        expect(row.slice(2).includes('│')).toBe(false)
        expect(line.decor).toBe(cellWidth(' │    '))
        expect(cellWidth(row)).toBeLessThanOrEqual(width)
      }
      // Continuations of the wrapped logical line are soft wraps of the same row.
      expect(settledRows.slice(2).every(line => line.softWrap === true)).toBe(true)
      // A drag-copy skips the gutter and reassembles the thought text alone.
      expect(settledText.slice(1).map(row => row.slice(' │    '.length)).join('')).toBe(thought)

      const streamingRows = streamingLines(live, width, {}, 0, FREEHAND_RAIL)
      const streamingText = textOf(streamingRows)
      expect(streamingText[0]?.startsWith(' ├─ ⠋ Thinking…')).toBe(true)
      for (const line of streamingRows.slice(1)) {
        const row = textOf([line])[0] ?? ''
        expect(row.startsWith(' │    ')).toBe(true)
        expect(row.indexOf('│')).toBe(1)
        expect(row.slice(2).includes('│')).toBe(false)
        expect(line.decor).toBe(cellWidth(' │    '))
        expect(cellWidth(row)).toBeLessThanOrEqual(width)
      }
      expect(streamingRows.slice(2).every(line => line.softWrap === true)).toBe(true)
    }
    // Spineless: the same grammar drawn with plain spaces — no spine glyph anywhere.
    const spinelessSettled = buildLogLinesSplit(
      stateWith(settled, { thinking: 'full' }), 60, false, p, {}, undefined, undefined, 0, { rail: SPINELESS_RAIL },
    ).lines
    expect(textOf(spinelessSettled)[0]?.startsWith('  ▾ Thought')).toBe(true)
    for (const line of spinelessSettled.slice(1)) {
      const row = textOf([line])[0] ?? ''
      expect(row.startsWith('    ')).toBe(true)
      expect(row).not.toMatch(/[│├╰]/)
      expect(line.decor).toBe(cellWidth('    '))
    }
    expect(textOf(spinelessSettled).slice(1).map(row => row.slice('    '.length)).join('')).toBe(thought)
    const spinelessStreaming = streamingLines(live, 60, {}, 0, SPINELESS_RAIL)
    expect(textOf(spinelessStreaming)[0]?.startsWith('  ⠋ Thinking…')).toBe(true)
    for (const line of spinelessStreaming.slice(1)) {
      const row = textOf([line])[0] ?? ''
      expect(row.startsWith('    ')).toBe(true)
      expect(row).not.toMatch(/[│├╰]/)
      expect(line.decor).toBe(cellWidth('    '))
    }
    // Every width from 4 to 120 keeps every thought row one screen row inside the viewport.
    for (const rail of [FREEHAND_RAIL, SPINELESS_RAIL]) {
      for (let width = 4; width <= 120; width += 1) {
        const rows = buildLogLinesSplit(stateWith(settled, { thinking: 'full' }), width, false, p, {}, undefined, undefined, 0, { rail }).lines
        for (const line of rows) {
          expect(cellWidth(textOf([line])[0] ?? '')).toBeLessThanOrEqual(width)
          expect(line.decor ?? 0).toBeLessThanOrEqual(width)
        }
        for (const line of streamingLines(live, width, {}, 0, rail)) {
          expect(cellWidth(textOf([line])[0] ?? '')).toBeLessThanOrEqual(width)
          expect(line.decor ?? 0).toBeLessThanOrEqual(width)
        }
      }
    }
  })
  it('previews live streaming thinking behind the same spine (newest four lines, or all when full)', () => {
    const reasoning = ['thought one', 'thought two', 'thought three', 'thought four', 'thought five', 'thought six'].join('\n')
    const running = stateWith([{ id: 1, kind: 'user', text: 'live question' }], {
      status: 'running', inFlight: true, live: { reasoning, text: '', tools: {} },
    })
    const collapsed = textOf(streamingLines(running, 80, {}, 0))
    // Header on the turn's branch with the spinner frame for the clock reading.
    expect(collapsed[0]).toBe(' ├─ ⠋ Thinking…')
    // Collapsed (`titles`): the newest four wrapped lines on the subrow gutter — no earlier ones.
    expect(collapsed.slice(1)).toEqual([' │    thought three', ' │    thought four', ' │    thought five', ' │    thought six'])
    // The spinner frame follows the clock at the footer's 100 ms cadence.
    expect(textOf(streamingLines(running, 80, {}, 100))[0]).toBe(' ├─ ⠙ Thinking…')
    expect(textOf(streamingLines(running, 80, {}, 1_000))[0]).toBe(' ├─ ⠋ Thinking…')
    // Expanded (`full`): every line.
    const full = textOf(streamingLines(stateWith([{ id: 1, kind: 'user', text: 'q' }], {
      status: 'running', inFlight: true, thinking: 'full', live: { reasoning, text: '', tools: {} },
    }), 80, {}, 0))
    expect(full.slice(1)).toEqual([' │    thought one', ' │    thought two', ' │    thought three', ' │    thought four', ' │    thought five', ' │    thought six'])
    // `/thinking off` hides the preview entirely.
    expect(streamingLines(stateWith([{ id: 1, kind: 'user', text: 'q' }], {
      status: 'running', inFlight: true, thinking: 'off', live: { reasoning, text: '', tools: {} },
    }), 80, {}, 0)).toEqual([])
    // The trunk draft's reasoning renders before any official stream text arrives.
    const draft = textOf(streamingLines(stateWith([{ id: 1, kind: 'user', text: 'q' }], {
      status: 'running', inFlight: true, draft: { attemptId: 't1', text: '', reasoning: 'draft thought', startedAt: 0 },
    }), 80, {}, 0))
    expect(draft).toEqual([' ├─ ⠋ Thinking…', ' │    draft thought'])
    // Thinking previews first, then the streamed reply text on the same spine.
    const both = textOf(streamingLines(stateWith([{ id: 1, kind: 'user', text: 'q' }], {
      status: 'running', inFlight: true, live: { reasoning: 'pondering', text: 'partial answer', tools: {} },
    }), 80, {}, 0))
    expect(both[0]).toBe(' ├─ ⠋ Thinking…')
    expect(both[1]).toBe(' │    pondering')
    expect(both.some(row => row.startsWith(' ├─ ') && row.includes('partial answer'))).toBe(true)
    // Hidden while the active turn is folded, like the rest of the live tail.
    expect(streamingLines(running, 80, { turns: new Map([[1, false]]) }, 0)).toEqual([])
    // Every row stays inside the viewport from 4 to 120 cells wide, and no streaming
    // thinking span ever drops its accent/dim style: an over-wide row is truncated span by
    // span (the ellipsis keeps the style of the span it cuts) instead of flattening to one
    // unstyled white span.
    for (let width = 4; width <= 120; width += 1) {
      for (const line of streamingLines(running, width, {}, 0)) {
        expect(cellWidth(line.spans.map(span => span.text).join(''))).toBeLessThanOrEqual(width)
        for (const span of line.spans) {
          if (span.text.trim().length === 0) continue
          expect(span.color !== undefined || span.dim === true, `w=${width}: ${JSON.stringify(span)}`).toBe(true)
        }
      }
    }
  })
  it('folds non-bash tool calls to a summary like shell commands and expands to the call and output', () => {
    const items: Item[] = [
      { id: 1, kind: 'tool-call', callId: 'c1', name: 'read', args: '{"file_path":"/tmp/a.txt"}', startedAt: 0 },
      { id: 2, kind: 'tool-result', callId: 'c1', name: 'read', status: 'ok', output: 'line1\nline2\nline3\nline4' },
    ]
    const folded = buildLogLines(stateWith(items), 80, false, p)
    expect(textOf(folded)).toEqual([' ├─ Read 1 file'])
    expect(folded[0]?.click).toEqual({ kind: 'tool', key: 'c1', expanded: false })
    const open = buildLogLines(stateWith(items), 80, false, p, { tools: new Map([['c1', true]]) })
    const lines = textOf(open)
    expect(lines[0]).toContain(' ├─ read({"file_path":"/tmp/a.txt"})')
    expect(lines.slice(1, 5).map(line => line.slice(0, 7))).toEqual([' │    l', ' │    l', ' │    l', ' │    l'])
    expect(lines.some(line => line.includes('line4'))).toBe(true)
    expect(open.every(line => line.click?.kind === 'tool' && line.click.expanded === true)).toBe(true)
    const failed = buildLogLines(stateWith([
      items[0]!,
      { id: 2, kind: 'tool-result', callId: 'c1', name: 'read', status: 'error', output: 'boom', errorText: 'ENOENT' },
    ]), 80, false, p)
    const failedText = textOf(failed)
    expect(failedText[0]).toContain(' ├─ Read 1 file · 1 failed')
    expect(failedText.some(line => line.includes('read({"file_path":"/tmp/a.txt"})'))).toBe(true)
    expect(failedText.some(line => line.includes(' │      boom'))).toBe(true)
    expect(spansOf(failed).some(span => span.text.includes('ENOENT') && span.color === 'err')).toBe(true)
  })
  it('groups adjacent non-bash calls by kind and summarizes running and edited calls', () => {
    const calls: Item[] = [
      { id: 1, kind: 'tool-call', callId: 'c1', name: 'read', args: '{"file_path":"/a"}', startedAt: 0 },
      { id: 2, kind: 'tool-result', callId: 'c1', name: 'read', status: 'ok', output: 'a' },
      { id: 3, kind: 'tool-call', callId: 'c2', name: 'read', args: '{"file_path":"/b"}', startedAt: 0 },
      { id: 4, kind: 'tool-result', callId: 'c2', name: 'read', status: 'ok', output: 'b' },
      { id: 5, kind: 'tool-call', callId: 'c3', name: 'grep', args: '{"pattern":"x"}', startedAt: 0 },
    ]
    expect(textOf(buildLogLines(stateWith(calls), 90, false, p))).toEqual([' ├─ Searching for 1 pattern, reading 2 files…'])
    const done: Item[] = [...calls, { id: 6, kind: 'tool-result', callId: 'c3', name: 'grep', status: 'ok', output: 'match' }]
    expect(textOf(buildLogLines(stateWith(done), 90, false, p))).toEqual([' ├─ Searched for 1 pattern, read 2 files'])
    const edited: Item[] = [
      { id: 1, kind: 'tool-call', callId: 'e', name: 'edit', args: '{"file_path":"a"}', startedAt: 0 },
      { id: 2, kind: 'tool-result', callId: 'e', name: 'edit', status: 'ok', output: 'Updated file', diffs: [{ path: '/tmp/a', oldText: 'old', newText: 'new' }] },
    ]
    expect(textOf(buildLogLines(stateWith(edited), 80, false, p))).toEqual([' ├─ Edited 1 file +1 −1'])
  })
  it('summarizes a run of bash calls and lists failed commands', () => {
    const items: Item[] = [
      { id: 1, kind: 'tool-call', callId: 'a', name: 'bash', args: '{"command":"ls"}', startedAt: 0 },
      { id: 2, kind: 'tool-result', callId: 'a', name: 'bash', status: 'ok', output: 'x', durationMs: 200 },
      { id: 3, kind: 'tool-call', callId: 'b', name: 'bash', args: '{"command":"cat nope"}', startedAt: 0 },
      { id: 4, kind: 'tool-result', callId: 'b', name: 'bash', status: 'error', output: 'no such file', errorText: 'exit 1', durationMs: 300 },
    ]
    const lines = textOf(buildLogLines(stateWith(items), 90, false, p))
    expect(lines[0]).toContain(' ├─ Read 1 file, listed 1 directory · 1 failed')
    expect(lines.some(line => line.includes('$ cat nope'))).toBe(true)
    expect(lines.some(line => line.includes('no such file'))).toBe(true)
    const detail = textOf(buildLogLines(stateWith(items), 90, true, p))
    expect(detail.some(line => line.includes('(no output)') === false && line.includes(' │    x'))).toBe(true)
    expect(detail.some(line => line.includes('$ ls'))).toBe(true)
  })
  it('shades added and removed diff lines to the full width', () => {
    const items: Item[] = [
      { id: 1, kind: 'tool-call', callId: 'c', name: 'edit', args: '{"file_path":"a"}', startedAt: 0 },
      { id: 2, kind: 'tool-result', callId: 'c', name: 'edit', status: 'ok', output: 'Updated file', diffs: [{ path: '/tmp/a', oldText: 'old', newText: 'new' }] },
    ]
    expect(textOf(buildLogLines(stateWith(items), 50, false, p))).toEqual([' ├─ Edited 1 file +1 −1'])
    const lines = buildLogLines(stateWith(items), 50, true, p)
    const add = lines.find(line => textOf([line])[0]?.includes('+ new') === true)
    expect(add).toBeDefined()
    expect(add?.spans.every(span => span.bg === 'add_bg')).toBe(true)
    expect(add?.spans.map(span => span.text).join('').length).toBe(50)
    const del = lines.find(line => textOf([line])[0]?.includes('- old') === true)
    expect(del?.spans.every(span => span.bg === 'del_bg')).toBe(true)
  })
  it('tags lines with click targets and expands reasoning and tool blocks through fold overrides', () => {
    const reasoning: Item[] = [{ id: 7, kind: 'reasoning', title: 'Checking logs', body: 'detail here', text: 'Checking logs\ndetail here' }]
    const folded = buildLogLines(stateWith(reasoning), 60, false, p)
    expect(folded).toHaveLength(1)
    expect(textOf(folded)).toEqual([' ├─ ▸ Thought (2 lines) · Ctrl-T to expand'])
    expect(folded[0]?.click).toEqual({ kind: 'reasoning', id: 7, expanded: false })
    const opened = buildLogLines(stateWith(reasoning), 60, false, p, { reasoning: new Map([[7, true]]) })
    expect(textOf(opened)).toEqual([' ├─ ▾ Thought (2 lines) · Ctrl-T to collapse', ' │    Checking logs', ' │    detail here'])
    expect(opened.every(line => line.click?.kind === 'reasoning' && line.click.expanded === true)).toBe(true)

    const tool: Item[] = [
      { id: 1, kind: 'tool-call', callId: 'c1', name: 'read', args: '{"file_path":"a"}', startedAt: 0 },
      { id: 2, kind: 'tool-result', callId: 'c1', name: 'read', status: 'ok', output: 'one\ntwo\nthree\nfour\nfive' },
    ]
    const foldedTool = buildLogLines(stateWith(tool), 80, false, p)
    expect(foldedTool.every(line => line.click?.kind === 'tool' && line.click.key === 'c1' && line.click.expanded === false)).toBe(true)
    expect(textOf(foldedTool)).toEqual([' ├─ Read 1 file'])
    const openTool = buildLogLines(stateWith(tool), 80, false, p, { tools: new Map([['c1', true]]) })
    expect(textOf(openTool).some(line => line.includes('five'))).toBe(true)
    expect(openTool.every(line => line.click?.kind === 'tool' && line.click.expanded === true)).toBe(true)
  })
  it('shows a click hint on folded bash summaries and expands them through the same override', () => {
    const items: Item[] = [
      { id: 1, kind: 'tool-call', callId: 'b1', name: 'bash', args: '{"command":"echo hi"}', startedAt: 0 },
      { id: 2, kind: 'tool-result', callId: 'b1', name: 'bash', status: 'ok', output: 'hi' },
    ]
    const folded = buildLogLines(stateWith(items), 80, false, p)
    expect(folded[0]?.click).toEqual({ kind: 'tool', key: 'b1', expanded: false })
    const open = buildLogLines(stateWith(items), 80, false, p, { tools: new Map([['b1', true]]) })
    expect(textOf(open).join('\n')).toContain('$ echo hi')
    expect(textOf(open).join('\n')).toContain(' │    hi')
  })
  it('wraps long info lines under the thread lead', () => {
    const items: Item[] = [{ id: 1, kind: 'info', lines: [[{ text: 'x'.repeat(90) }]] }]
    const lines = textOf(buildLogLines(stateWith(items), 40, false, p))
    expect(lines.length).toBeGreaterThan(1)
    expect(lines.every(line => line.startsWith('  ') && line.length <= 40)).toBe(true)
    expect(lines.map(line => line.slice(2)).join('')).toBe('x'.repeat(90))
  })
  it('draws the welcome banner with the dsh wordmark', () => {
    const items: Item[] = [{ id: 1, kind: 'banner', profile: 'flare', dshProfile: 'flare', model: 'local-model', effort: 'high', provider: 'flare', cwd: '/home/x/proj', version: '0.0.0', dshVersion: '0.4.2' }]
    const text = textOf(buildLogLines(stateWith(items), 90, false, p)).join('\n')
    expect(text).toContain('dsh-tui')
    expect(text).toContain('v0.0.0 · dsh v0.4.2')
    // The banner carries no slogan line (it used to read "Give the model a freehand!").
    expect(text).not.toContain('freehand')
    expect(text).toContain('profile flare')
    expect(text).toContain('local-model · high · flare')
    expect(text).toContain('██████╗')
    expect(text).toContain('╚══════╝')
    expect(text).not.toContain('⢰⠋⢳')
    const aliased: Item[] = [{ id: 1, kind: 'banner', profile: 'fast', dshProfile: 'flare', model: 'local-model', provider: 'flare', cwd: '/home/x/proj', version: '0.0.0' }]
    const aliasedText = textOf(buildLogLines(stateWith(aliased), 90, false, p)).join('\n')
    expect(aliasedText).toContain('profile fast · dsh profile flare')
    // Without a server version the banner still shows dsh-tui's own version, never a placeholder.
    expect(aliasedText).toContain('v0.0.0')
    expect(aliasedText).not.toContain('dsh v')
  })
  it('coalesces the banner wordmark into quantized gradient stops', () => {
    const banner = (): Item => ({
      id: 1, kind: 'banner', profile: 'flare', dshProfile: 'flare', model: 'local-model', effort: 'high', provider: 'flare', cwd: '/home/x/proj', version: '0.0.0',
    })
    const cells = logoRows(p)
    const logoText = cells.map(row => row.map(cell => cell.ch).join(''))
    const lines = buildLogLines(stateWith([banner()]), 90, false, p)
    let totalLogoSpans = 0
    for (let row = 0; row < LOGO_MARK.length; row += 1) {
      const line = lines[row]!
      const text = textOf([line])[0]!
      // Identical geometry and alignment: the two-cell margin, the 24-cell wordmark, and
      // the beside column starting at the same offset as before.
      expect(text.startsWith(`  ${logoText[row]}`)).toBe(true)
      expect(cellWidth(text.slice(0, 2 + LOGO_WIDTH))).toBe(2 + LOGO_WIDTH)
      expect(cellWidth(text)).toBeLessThanOrEqual(90)
      // The first span is the margin; the logo itself is drawn as exactly one span per
      // gradient band (8), the same spans logoRowSpans builds for the row's cells.
      expect(line.spans[0]).toEqual({ text: '  ' })
      const logoSpans = line.spans.slice(1, 1 + LOGO_GRADIENT_STOPS)
      expect(logoSpans).toEqual(logoRowSpans(cells[row]!))
      expect(logoSpans).toHaveLength(LOGO_GRADIENT_STOPS)
      totalLogoSpans += logoSpans.length
      // Each band carries its first coloured cell's spectrum colour, and the colours
      // advance across the ribbon instead of repeating one flat tint.
      for (let band = 0; band < LOGO_GRADIENT_STOPS; band += 1) {
        const firstColored = cells[row]!.find((cell, index) =>
          cell.color !== undefined
          && Math.min(LOGO_GRADIENT_STOPS - 1, Math.floor((index * LOGO_GRADIENT_STOPS) / LOGO_WIDTH)) === band)
        expect(logoSpans[band]?.color).toBe(firstColored?.color)
      }
      expect(new Set(logoSpans.map(span => span.color)).size).toBe(LOGO_GRADIENT_STOPS)
      // The ribbon's first row opens on the palette's first spectrum stop (later rows
      // drift down the ramp with the row index, exactly as logoRows colours them).
      if (row === 0) expect(logoSpans[0]?.color?.toLowerCase()).toBe(p.s1.toLowerCase())
    }
    // The per-character cells (~130 coloured cells) collapse to one span per band per row.
    const perChar = cells.reduce((count, row) => count + row.filter(cell => cell.color !== undefined).length, 0)
    expect(perChar).toBeGreaterThan(100)
    expect(totalLogoSpans).toBe(LOGO_GRADIENT_STOPS * LOGO_MARK.length)
    expect(totalLogoSpans).toBeLessThan(perChar / 2)
    // The light palette keeps the same band geometry with its own spectrum colours.
    const light = PALETTES.light
    const lightLines = buildLogLines(stateWith([banner()]), 90, false, light)
    const lightSpans = lightLines[0]!.spans.slice(1, 1 + LOGO_GRADIENT_STOPS)
    expect(lightSpans).toEqual(logoRowSpans(logoRows(light)[0]!))
    expect(lightSpans[0]?.color?.toLowerCase()).toBe(light.s1.toLowerCase())
    expect(lightSpans[0]?.color).not.toBe(p.s1)
  })
  it('prints command echoes and info answers under the thread lead', () => {
    const items: Item[] = [
      { id: 1, kind: 'command', text: '/status' },
      { id: 2, kind: 'info', lines: [[{ text: 'Model' }, { text: ' x' }]] },
    ]
    expect(textOf(buildLogLines(stateWith(items), 60, false, p))).toEqual([' › /status', '  Model x'])
  })
})

describe('flare worker tools', () => {
  const scoutOutput = [
    'success: true',
    'Summary: Two files matched.',
    '',
    'Pins (verbatim from disk):',
    '',
    '--- src/a.ts:1-2 (entry) ---',
    'L1: one',
    'L2: two',
  ].join('\n')
  const modifyOutput = [
    'success: true',
    'Summary: Renamed the helper.',
    '',
    'Changed files (1, +1 -1): src/a.ts (+1 -1)',
    '```diff',
    '--- a/src/a.ts',
    '+++ b/src/a.ts',
    '@@ -1 +1 @@',
    '-old',
    '+new',
    '```',
  ].join('\n')
  const workerItems: Item[] = [
    { id: 1, kind: 'tool-call', callId: 's1', name: 'scout', args: '{"question":"Find two files"}', startedAt: 0 },
    { id: 2, kind: 'tool-result', callId: 's1', name: 'scout', status: 'ok', output: scoutOutput, durationMs: 1200 },
    { id: 3, kind: 'tool-call', callId: 'm1', name: 'modify', args: '{"task":"Rename the helper"}', startedAt: 0 },
    { id: 4, kind: 'tool-result', callId: 'm1', name: 'modify', status: 'ok', output: modifyOutput, durationMs: 4200 },
  ]
  it('renders and expands scout/audit/modify lanes with mission args, pins, and colored diffs', () => {
    const folded = buildLogLines(stateWith(workerItems), 100, false, p)
    const foldedText = textOf(folded)
    expect(foldedText).toHaveLength(2)
    // The stock-Flare header grammar: status glyph, bold Title-Case role, the mission
    // (no elbows, no parentheses), then the muted counts and duration.
    expect(foldedText[0]).toBe(' ├─ ✓ Scout Find two files  (1 pin)  1.2s')
    expect(foldedText[1]).toContain(' ├─ ✓ Modify Rename the helper')
    expect(foldedText[1]).toContain('(overlayfs)')
    expect(foldedText[1]).toContain('4.2s')
    expect(foldedText[1]).toContain('+1')
    expect(foldedText[1]).toContain('−1')
    expect(folded[0]?.click).toEqual({ kind: 'tool', key: 's1', expanded: false })
    const open = buildLogLines(stateWith(workerItems), 100, false, p, { tools: new Map([['s1', true], ['m1', true]]) })
    const text = textOf(open)
    expect(text[0]).toBe(' ├─ ✓ Scout Find two files  (1 pin)  1.2s')
    // The result body hangs off the same single rail as the call rows.
    expect(text[1]).toBe(' │    Two files matched.')
    expect(text.some(line => line.includes('Pins (1)'))).toBe(true)
    expect(text.some(line => line.includes('--- src/a.ts:1-2 (entry) ---'))).toBe(true)
    expect(text.some(line => line.includes('L1: one'))).toBe(true)
    expect(text.some(line => line.includes(' ├─ ✓ Modify Rename the helper'))).toBe(true)
    expect(text.some(line => line.includes('Changed files (1, +1 −1): src/a.ts'))).toBe(true)
    const added = open.find(line => textOf([line])[0]?.includes('+ new') === true)
    expect(added).toBeDefined()
    expect(added?.spans.every(span => span.bg === 'add_bg')).toBe(true)
    const removed = open.find(line => textOf([line])[0]?.includes('- old') === true)
    expect(removed).toBeDefined()
    expect(removed?.spans.every(span => span.bg === 'del_bg')).toBe(true)
  })
  it('shows running worker tools and treats success:false output as failed even when the tool status is ok', () => {
    const running: Item[] = [
      { id: 1, kind: 'tool-call', callId: 'a1', name: 'audit', args: '{"question":"Check invariants"}', startedAt: 0 },
    ]
    const runningLines = textOf(buildLogLines(stateWith(running), 80, false, p))
    // A running lane is its header plus the single reserved thinking row on the rail:
    // no box elbows and no fixed reserved call window.
    expect(runningLines).toEqual([' ├─ ⠋ Audit Check invariants', ' │    ⠋ Thinking…'])
    const failedItems: Item[] = [
      { id: 1, kind: 'tool-call', callId: 'm2', name: 'modify', args: '{"task":"Boom task"}', startedAt: 0 },
      {
        id: 2, kind: 'tool-result', callId: 'm2', name: 'modify', status: 'ok',
        output: 'success: false\nSummary: worker error: boom\n\n[worker reported failure; 0 file changes were applied to the repository]',
      },
    ]
    const failed = textOf(buildLogLines(stateWith(failedItems), 90, false, p))
    expect(failed[0]).toBe(' ├─ ✗ Modify Boom task  worker failed (overlayfs)')
    expect(failed.some(line => line.includes('worker error: boom'))).toBe(true)
  })
  it('surfaces merge conflicts instead of a clean success', () => {
    const conflicted: Item[] = [
      { id: 1, kind: 'tool-call', callId: 'm3', name: 'modify', args: '{"task":"Edit the asset"}', startedAt: 0 },
      {
        id: 2, kind: 'tool-result', callId: 'm3', name: 'modify', status: 'ok',
        output: [
          'success: false',
          'Summary: Edited the asset.',
          '',
          'Changed files (1, +1 -1): logo.png (+1 -1)',
          '',
          "Conflicts (1) — this worker's change was merged with sibling modify workers and did not apply cleanly:",
          '- logo.png — binary conflict — kept ours in place, no markers written; candidates: logo.png.base, logo.png.theirs',
        ].join('\n'),
      },
    ]
    const folded = textOf(buildLogLines(stateWith(conflicted), 100, false, p))
    expect(folded[0]).toContain('merge conflicts')
    const open = buildLogLines(stateWith(conflicted), 100, false, p, { tools: new Map([['m3', true]]) })
    const openText = textOf(open)
    expect(openText.some(line => line.includes('Conflicts (1): logo.png'))).toBe(true)
    expect(openText.some(line => line.includes('logo.png — binary conflict'))).toBe(true)
    expect(openText.some(line => line.includes('candidates: logo.png.base, logo.png.theirs'))).toBe(true)
    const row = open.find(line => textOf([line])[0]?.includes('Conflicts (1): logo.png') === true)
    expect(row?.spans.some(span => span.color === 'err')).toBe(true)
  })
  it('names a sibling worker\'s conflict without failing the lane', () => {
    const items: Item[] = [
      { id: 1, kind: 'tool-call', callId: 'm4', name: 'modify', args: '{"task":"Edit the second file"}', startedAt: 0 },
      {
        id: 2, kind: 'tool-result', callId: 'm4', name: 'modify', status: 'ok',
        output: [
          'success: true',
          'Summary: Edited the second file.',
          '',
          'Changed files (1, +1 -0): b.txt (+1 -0)',
          '',
          "Sibling conflicts (1) — other modify workers in this batch did not merge cleanly (this worker's own change applied):",
          '- lines.txt — 1 merge conflict(s) — conflict markers written (owner: modify(First edit))',
        ].join('\n'),
      },
    ]
    // Its own change applied, so the lane is not marked as conflicted.
    const folded = textOf(buildLogLines(stateWith(items), 100, false, p))
    expect(folded[0]).toContain(' ├─ ✓ Modify Edit the second file')
    expect(folded[0]).not.toContain('merge conflicts')

    const open = buildLogLines(stateWith(items), 100, false, p, { tools: new Map([['m4', true]]) })
    const openText = textOf(open)
    expect(openText.some(line => line.includes('Sibling conflicts (1): lines.txt'))).toBe(true)
    expect(openText.some(line => line.includes('lines.txt — 1 merge conflict(s) — conflict markers written (owner: modify(First edit))'))).toBe(true)
    const row = open.find(line => textOf([line])[0]?.includes('Sibling conflicts (1): lines.txt') === true)
    expect(row?.spans.some(span => span.color === 'warn')).toBe(true)
    expect(row?.spans.some(span => span.color === 'err')).toBe(false)
  })
})

describe('flare worker live progress', () => {

  it('shows the newest calls in the compact tail and every call once expanded', () => {
    const items: Item[] = [{ id: 1, kind: 'tool-call', callId: 'w1', name: 'modify', args: '{"task":"Fix it"}', startedAt: 0 }]
    const state = stateWith(items, {
      workerProgress: {
        w1: { kind: 'modify', phase: 'tool', round: 2, tool: 'edit', summary: 'src/a.ts', steps: ['round 2', 'read src/a.ts', 'edit src/a.ts'] },
      },
    })
    const rolling = buildLogLines(state, 100, false, p)
    const rollingText = textOf(rolling)
    // The header names the worker and its mission; each recorded call is one rail row with
    // a status glyph, a bold Title-Case verb and its arguments; the thinking preview stays
    // a fixed single row at the foot.
    expect(rollingText).toEqual([
      ' ├─ ⠋ Modify Fix it',
      ' │    ⠋ Read src/a.ts',
      ' │    ⠋ Edit src/a.ts',
      ' │    ⠋ Thinking…',
    ])
    // no box elbows anywhere: every row under the header hangs off the one thin rail
    expect(rollingText.slice(1).every(line => line.startsWith(' │    '))).toBe(true)
    expect(rolling.every(line => line.click?.kind === 'tool' && line.click.expanded === false)).toBe(true)
    // the round counter is bookkeeping, never an activity row
    expect(rollingText.some(line => line.includes('round 2'))).toBe(false)

    // Clicking (or ctrl+o) expands the lane: with every call already inside the compact
    // tail the rows are the same, and the click target now folds them back.
    const opened = buildLogLines(state, 100, false, p, { tools: new Map([['w1', true]]) })
    expect(textOf(opened)).toEqual(rollingText)
    expect(opened.every(line => line.click?.kind === 'tool' && line.click.expanded === true)).toBe(true)

    // A round that has not called a tool yet is the header and the reserved thinking row.
    const justStarted = stateWith(items, {
      workerProgress: { w1: { kind: 'modify', phase: 'round', round: 3, steps: ['round 3'], roll: [{ kind: 'step', text: 'round 3' }] } },
    })
    expect(textOf(buildLogLines(justStarted, 100, false, p))).toEqual([
      ' ├─ ⠋ Modify Fix it',
      ' │    ⠋ Thinking…',
    ])
  })

  it('keeps the thinking row fixed while the compact call tail grows and elides', () => {
    const items: Item[] = [{ id: 1, kind: 'tool-call', callId: 'w1', name: 'scout', args: '{"question":"Where x"}', startedAt: 0 }]
    const withCalls = (count: number) => stateWith(items, {
      workerProgress: {
        w1: {
          kind: 'scout', phase: 'tool', round: 7, steps: [],
          roll: Array.from({ length: count }, (_, i) => ({ kind: 'step' as const, text: `read src/f${i}.ts`, tool: 'read', args: `src/f${i}.ts` })),
        },
      },
    })
    // The thinking preview stays a fixed one row at the foot of every lane; the call tail
    // grows to five rows and then elides the earlier calls behind a muted row.
    for (const count of [0, 1, 5, 9]) {
      const rows = textOf(buildLogLines(withCalls(count), 100, false, p))
      expect(rows[0]).toBe(' ├─ ⠋ Scout Where x')
      expect(rows[rows.length - 1]).toBe(' │    ⠋ Thinking…')
      const expectedCalls = Math.min(count, 5)
      const elided = count - expectedCalls
      expect(rows, `count=${count}`).toHaveLength(1 + (elided > 0 ? 1 : 0) + expectedCalls + 1)
      if (elided > 0) expect(rows[1]).toBe(` │    … ${elided} earlier row${elided === 1 ? '' : 's'}`)
    }
    // No fixed reserved call window: with no calls the lane is the header and one row.
    expect(textOf(buildLogLines(withCalls(0), 100, false, p))).toEqual([' ├─ ⠋ Scout Where x', ' │    ⠋ Thinking…'])
    // An expanded lane lists every call — no elision row survives.
    const expanded = textOf(buildLogLines(withCalls(9), 100, false, p, { tools: new Map([['w1', true]]) }))
    expect(expanded).toHaveLength(1 + 9 + 1)
    expect(expanded[1]).toBe(' │    ⠋ Read src/f0.ts')
    expect(expanded[9]).toBe(' │    ⠋ Read src/f8.ts')
    expect(expanded.some(line => line.includes('earlier row'))).toBe(false)

    // The worker's live reasoning feeds the activity line, never a lane row.
    const thinking = stateWith(items, {
      workerProgress: {
        w1: {
          kind: 'scout', phase: 'reasoning', round: 7,
          steps: ['round 7', 'shell rg x'], roll: [{ kind: 'step' as const, text: 'shell rg x', tool: 'shell', args: 'rg x' }],
          reasoning: '**Tracing the retry helper**\nthe read showed nothing',
        },
      },
    })
    const thinkingText = textOf(buildLogLines(thinking, 100, false, p))
    expect(thinkingText).toEqual([' ├─ ⠋ Scout Where x', ' │    ⠋ Run rg x', ' │    ⠋ Thinking…'])
    expect(thinkingText.join('\n')).not.toContain('Tracing the retry helper')
    expect(thinkingText.join('\n')).not.toContain('read showed nothing')
  })

  it('shows one row per tool call and keeps the newest calls', () => {
    const items: Item[] = [{ id: 1, kind: 'tool-call', callId: 'w1', name: 'scout', args: '{"question":"Where x"}', startedAt: 0 }]
    const roll = [
      { kind: 'step' as const, text: 'round 1' },
      { kind: 'step' as const, text: 'shell rg x' },
      { kind: 'output' as const, text: 'src/a.ts:1:x' },
      { kind: 'output' as const, text: 'src/b.ts:2:x' },
      { kind: 'step' as const, text: 'read src/a.ts' },
    ]
    const state = stateWith(items, {
      workerProgress: {
        w1: {
          kind: 'scout', phase: 'tool', round: 2, tool: 'read', summary: 'src/a.ts',
          steps: ['round 1', 'shell rg x', 'read src/a.ts'], output: ['src/a.ts:1:x', 'src/b.ts:2:x'], roll,
        },
      },
    })
    const rolling = textOf(buildLogLines(state, 100, false, p))
    // One row per tool call: Run for the shell step, Read for the file read; shell output
    // and round counters never take a row of their own.
    expect(rolling).toEqual([
      ' ├─ ⠋ Scout Where x',
      ' │    ⠋ Run rg x',
      ' │    ⠋ Read src/a.ts',
      ' │    ⠋ Thinking…',
    ])
    expect(rolling.join('\n')).not.toContain('src/a.ts:1:x')
    expect(rolling.some(line => line.includes('round 1'))).toBe(false)
    const fullRoll = textOf(buildLogLines(state, 100, false, p, { tools: new Map([['w1', true]]) }))
    expect(fullRoll).toEqual(rolling)
    expect(fullRoll.some(line => line.includes('round 1'))).toBe(false)

    // A lane with more calls than the compact tail keeps the newest five and counts the rest.
    const longRoll = Array.from({ length: 12 }, (_, i) => ({ kind: 'step' as const, text: `shell entry ${i}` }))
    const longState = stateWith(items, {
      workerProgress: { w1: { kind: 'scout', phase: 'tool', round: 2, steps: [], roll: longRoll } },
    })
    const windowed = textOf(buildLogLines(longState, 100, false, p))
    expect(windowed[0]).toBe(' ├─ ⠋ Scout Where x')
    expect(windowed[1]).toBe(' │    … 7 earlier rows')
    expect(windowed[2]).toBe(' │    ⠋ Run entry 7')
    expect(windowed[6]).toBe(' │    ⠋ Run entry 11')
    expect(windowed[7]).toBe(' │    ⠋ Thinking…')
    expect(windowed.some(line => line.includes('entry 6'))).toBe(false)
    const full = textOf(buildLogLines(longState, 100, false, p, { tools: new Map([['w1', true]]) }))
    expect(full).toHaveLength(1 + 12 + 1)
    expect(full[1]).toBe(' │    ⠋ Run entry 0')
    expect(full[12]).toBe(' │    ⠋ Run entry 11')
  })

  it('renders no worker prose rows: shell output rides the active Run row inline', () => {
    const items: Item[] = [{ id: 1, kind: 'tool-call', callId: 'w1', name: 'scout', args: '{"question":"Where x"}', startedAt: 0 }]
    const failure = 'src/a.test.ts:12:1  expected 1 to be 2'
    const state = stateWith(items, {
      workerProgress: {
        w1: {
          kind: 'scout', phase: 'tool', round: 3, steps: ['round 3', 'shell pnpm test'], output: [failure],
          roll: [{ kind: 'step', text: 'shell pnpm test' }, { kind: 'output', text: failure }],
        },
      },
    })
    const rollingLines = buildLogLines(state, 110, false, p)
    const rolling = textOf(rollingLines)
    // The newest live shell output line rides the active Run row itself — never a row of its
    // own — clipped to the hint's own budget (v0.5.4).
    expect(rolling).toEqual([
      ' ├─ ⠋ Scout Where x',
      ' │    ⠋ Run pnpm test · src/a.test.ts:12:1 expe…',
      ' │    ⠋ Thinking…',
    ])
    const joined = rolling.join('\n')
    // no prose row of any kind, and the shell output never takes a row of its own
    expect(joined).not.toContain('~')
    expect(joined).not.toContain(failure)
    expect(rollingLines.every(line => line.click?.kind === 'tool' && line.click.expanded === false)).toBe(true)

    // Expanding adds roll rows only (there is one call, already in the tail).
    const expanded = textOf(buildLogLines(state, 110, false, p, { tools: new Map([['w1', true]]) }))
    expect(expanded).toEqual(rolling)
    expect(expanded.some(line => line.includes('~'))).toBe(false)

    // Clicking the lane shut keeps the compact tail and the reserved thinking row.
    const collapsed = textOf(buildLogLines(state, 110, false, p, { tools: new Map([['w1', false]]) }))
    expect(collapsed).toEqual(rolling)

    // a lane with no tool activity is its header plus the reserved thinking row
    const quietState = stateWith(items, {
      workerProgress: {
        w1: { kind: 'scout', phase: 'round', round: 2, steps: ['round 2'], roll: [{ kind: 'step', text: 'round 2' }] },
      },
    })
    expect(textOf(buildLogLines(quietState, 110, false, p))).toEqual([' ├─ ⠋ Scout Where x', ' │    ⠋ Thinking…'])
  })

  it('renders rolled tool steps with Title-Case verbs and their argument text', () => {
    const items: Item[] = [{ id: 1, kind: 'tool-call', callId: 'w1', name: 'modify', args: '{"task":"Fix it"}', startedAt: 0 }]
    const state = stateWith(items, {
      workerProgress: {
        w1: {
          kind: 'modify', phase: 'tool', round: 3,
          steps: ['round 3', 'shell pnpm test', 'read src/a.ts:1-20', 'nudge: repetition loop — restarting worker'],
          roll: [
            { kind: 'step', text: 'shell pnpm test', tool: 'shell', args: 'pnpm test' },
            { kind: 'step', text: 'read src/a.ts:1-20', tool: 'read', args: 'src/a.ts:1-20' },
            { kind: 'step', text: 'nudge: repetition loop — restarting worker' },
          ],
        },
      },
    })
    const lines = buildLogLines(state, 100, false, p)
    const text = textOf(lines)
    // two tool calls, two rail rows; the round counter and the loop-guard nudge are not
    // tool calls, so neither takes a row
    expect(text).toEqual([
      ' ├─ ⠋ Modify Fix it',
      ' │    ⠋ Run pnpm test',
      ' │    ⠋ Read src/a.ts:1-20',
      ' │    ⠋ Thinking…',
    ])
    const runLine = lines.find(line => textOf([line])[0]?.includes('Run pnpm test'))
    expect(runLine?.spans.find(span => span.text === 'Run')?.bold).toBe(true)
    expect(runLine?.spans.find(span => span.text.includes('pnpm test'))?.color).toBe('accent')
    const readLine = lines.find(line => textOf([line])[0]?.includes('Read src/a.ts:1-20'))
    expect(readLine?.spans.find(span => span.text === 'Read')?.bold).toBe(true)
    expect(text.join('\n')).not.toContain('nudge')

    // the same grammar applies when only the text step exists (a `steps`-ring fallback)
    const fallback = stateWith(items, {
      workerProgress: { w1: { kind: 'modify', phase: 'tool', round: 3, steps: ['shell pnpm test'] } },
    })
    const fallbackText = textOf(buildLogLines(fallback, 100, false, p))
    expect(fallbackText).toEqual([
      ' ├─ ⠋ Modify Fix it',
      ' │    ⠋ Run pnpm test',
      ' │    ⠋ Thinking…',
    ])
  })
})

describe('flare worker lanes', () => {

  it('renders parallel workers as separate lanes with live shell output', () => {
    const items: Item[] = [
      { id: 1, kind: 'tool-call', callId: 's1', name: 'scout', args: '{"question":"Locate x"}', startedAt: 0 },
      { id: 2, kind: 'tool-call', callId: 'm1', name: 'modify', args: '{"task":"Fix y"}', startedAt: 0 },
    ]
    const state = stateWith(items, {
      workerProgress: {
        s1: { kind: 'scout', phase: 'output', round: 3, tool: 'shell', steps: ['round 3', 'shell rg x'], output: ['src/a.ts:1:x', 'src/b.ts:2:x'] },
        m1: { kind: 'modify', phase: 'tool', round: 2, tool: 'edit', summary: 'src/c.ts', steps: ['round 2', 'edit src/c.ts'] },
      },
    })
    // Each lane is its header plus one thin rail of its own newest calls: the newest live
    // shell output line rides the active Run row inline (never a row of its own), and no
    // round counter appears in a header or as a row.
    const rolling = textOf(buildLogLines(state, 110, false, p))
    expect(rolling).toEqual([
      ' ├─ ⠋ Scout Locate x',
      ' │    ⠋ Run rg x · src/b.ts:2:x',
      ' │    ⠋ Thinking…',
      ' ├─ ⠋ Modify Fix y',
      ' │    ⠋ Edit src/c.ts',
      ' │    ⠋ Thinking…',
    ])
    expect(rolling.join('\n')).not.toContain('src/a.ts:1:x')
    expect(rolling.some(line => line.includes('round 3'))).toBe(false)
    expect(rolling.some(line => line.includes('round 2'))).toBe(false)
    // Each header carries the turn's own branch connector, so the `│` spine is unbroken;
    // every other row is a subrow on that same spine (` │    `), never a second elbow or a
    // shifted vertical bar.
    for (const line of rolling) {
      if (line.startsWith(' ├─ ')) continue
      expect(line.startsWith(' │    '), line).toBe(true)
      expect(line.slice(2).includes('│'), line).toBe(false)
      expect(line.includes('├') || line.includes('╰'), line).toBe(false)
    }

    // A lane with more calls than the compact tail elides its earlier calls behind a row;
    // expanding that lane lists them all while the other lane is untouched.
    const many = stateWith(items, {
      workerProgress: {
        s1: {
          kind: 'scout', phase: 'tool', round: 3, steps: [],
          roll: Array.from({ length: 7 }, (_, i) => ({ kind: 'step' as const, text: `shell rg pat${i}`, tool: 'shell', args: `rg pat${i}` })),
        },
        m1: { kind: 'modify', phase: 'tool', round: 2, tool: 'edit', summary: 'src/c.ts', steps: ['round 2', 'edit src/c.ts'] },
      },
    })
    const compact = textOf(buildLogLines(many, 110, false, p))
    expect(compact).toContain(' │    … 2 earlier rows')
    expect(compact.filter(line => line.includes('rg pat'))).toHaveLength(5)
    expect(compact.some(line => line.includes('Edit src/c.ts'))).toBe(true)
    const expanded = textOf(buildLogLines(many, 110, false, p, { tools: new Map([['s1', true]]) }))
    expect(expanded.filter(line => line.includes('rg pat'))).toHaveLength(7)
    expect(expanded.some(line => line.includes('earlier row'))).toBe(false)
    expect(expanded.some(line => line.includes('Edit src/c.ts'))).toBe(true)
    expect(expanded.some(line => line.includes('src/a.ts:1:x'))).toBe(false)
  })

  it('keeps each tool-call row on a single line at any width', () => {
    const items: Item[] = [{ id: 1, kind: 'tool-call', callId: 'w1', name: 'scout', args: '{"question":"Where x"}', startedAt: 0 }]
    const longCommand = `rg -n ${'--glob "src/**/*.ts" '.repeat(6)}retry src`
    const state = stateWith(items, {
      workerProgress: {
        w1: {
          kind: 'scout', phase: 'tool', round: 2, steps: [],
          roll: [{ kind: 'step', text: `shell ${longCommand}`, tool: 'shell', args: longCommand }],
        },
      },
    })
    for (const width of [120, 80, 40, 24]) {
      const lines = buildLogLines(state, width, false, p)
      expect(lines).toHaveLength(3)
      // one row per tool call, and never a wrapped continuation row
      const row = lines[1]!
      const text = row.spans.map(span => span.text).join('')
      expect(text).toContain(' │    ⠋ Run ')
      // the header and the call row both fit the width, so nothing can wrap
      for (const line of lines) {
        expect(line.spans.map(span => span.text).join('').length).toBeLessThanOrEqual(width)
      }
    }
    // a lane with more calls than the compact tail lists them all once expanded
    const many = stateWith(items, {
      workerProgress: {
        w1: {
          kind: 'scout', phase: 'tool', round: 2, steps: [],
          roll: Array.from({ length: 12 }, (_, i) => ({ kind: 'step' as const, text: `read src/f${i}.ts`, tool: 'read', args: `src/f${i}.ts` })),
        },
      },
    })
    const expanded = textOf(buildLogLines(many, 100, false, p, { tools: new Map([['w1', true]]) }))
    expect(expanded).toHaveLength(1 + 12 + 1)
    expect(expanded[1]).toBe(' │    ⠋ Read src/f0.ts')
    expect(expanded[12]).toBe(' │    ⠋ Read src/f11.ts')
  })
})


describe('btw cards', () => {
  type BtwItem = Extract<Item, { kind: 'btw' }>
  const btw = (patch: Partial<BtwItem>): Item => ({
    id: 1, kind: 'btw', btwId: 'btw-1', question: 'where is the parser?', status: 'done', steps: [], startedAt: 0, ...patch,
  })
  const pinnedOutput = [
    'success: true',
    'Summary: The parser lives in **src/parser.ts** and reads the token stream.',
    '',
    'Pins (verbatim from disk):',
    '',
    '--- src/profiles/resolve.ts:24-42 (entry) ---',
    'L24: const profile = resolveProfile({ profile: state.profile })',
    'L25: return profile ?? DST_PROFILE',
    '',
    '--- src/ui/lines.ts:1-22 ---',
    "L1: import { describe, expect, it } from 'vitest'",
  ].join('\n')

  it('frames the card, streams live steps, and closes with the answer', () => {
    const running = stateWith([
      btw({ status: 'running', steps: ['round 1', 'read src/parser.ts:1-40'] }),
    ])
    const live = textOf(buildLogLines(running, 100, false, p))
    expect(live[0]).toBe('    ╭─ ▾ ◇ btw · where is the parser?')
    // `round N` is bookkeeping, not activity: only the live step streams on the card.
    expect(live.join('\n')).toContain('↳ read src/parser.ts:1-40')
    expect(live.join('\n')).not.toContain('round 1')
    expect(live.at(-1)).toBe('    ╰─ running · esc to cancel')

    const done = stateWith([
      btw({ status: 'done', durationMs: 3200, output: 'success: true\nSummary: It lives in src/parser.ts.' }),
    ])
    const finished = textOf(buildLogLines(done, 100, false, p))
    expect(finished[0]).toBe('    ╭─ ▾ ◇ btw · where is the parser?')
    // A breathing row keeps the answer off the frame's top border.
    expect(finished[1]).toBe('    │')
    expect(finished.join('\n')).toContain('It lives in src/parser.ts.')
    expect(finished.join('\n')).not.toContain('success: true')
    expect(finished.at(-1)).toBe('    ╰─ ✓ done · 3.2s')
  })

  it('prints the body in normal color behind a pipe gutter', () => {
    const long = `success: true\nSummary: ${'the parser lives in src/parser.ts and reads the token stream, '.repeat(4)}end.`
    const done = stateWith([btw({ status: 'done', output: long })])
    const rows = buildLogLines(done, 80, false, p)
    const text = textOf(rows)
    // Everything between the breathing row and the closing footer is the answer body.
    const body = rows.slice(2, -1)
    expect(body.length).toBeGreaterThan(1)
    // Every body row (wrapped continuations included) carries the card's pipe gutter.
    for (const line of textOf(body)) expect(line.startsWith('    │  ')).toBe(true)
    // The answer prints in the normal color: nothing in the body is dim.
    expect(spansOf(body).some(span => span.dim === true)).toBe(false)
    expect(text.join('\n')).toContain('the parser lives in src/parser.ts')

    // The live steps read the same way: pipe gutter, normal color, a running footer.
    const running = stateWith([btw({ status: 'running', steps: ['read src/parser.ts:1-40'] })])
    const liveRows = buildLogLines(running, 80, false, p)
    const liveBody = liveRows.slice(1, -1)
    for (const line of textOf(liveBody)) expect(line.startsWith('    │  ')).toBe(true)
    expect(spansOf(liveBody).some(span => span.dim === true)).toBe(false)
    expect(textOf(liveBody).join('\n')).toContain('↳ read src/parser.ts:1-40')
    expect(textOf(liveRows).at(-1)).toBe('    ╰─ running · esc to cancel')
  })

  it('marks a cancelled side question without a failure summary', () => {
    const cancelled = stateWith([btw({ status: 'cancelled', durationMs: 1200 })])
    const lines = textOf(buildLogLines(cancelled, 100, false, p))
    expect(lines[0]).toContain('◇ btw')
    expect(lines.at(-1)).toBe('    ╰─ cancelled · 1.2s')
    expect(lines.join('\n')).not.toContain('failed')
    // No answer body, so the card is just its frame.
    expect(lines).toHaveLength(2)
  })

  it('keeps a cancelling side question live until the bridge acknowledges', () => {
    const cancelling = stateWith([btw({ status: 'cancelling', steps: ['read src/parser.ts:1-40'] })])
    const lines = textOf(buildLogLines(cancelling, 100, false, p))
    expect(lines.at(-1)).toBe('    ╰─ cancelling')
    expect(lines.at(-1)).not.toContain('cancelled')
    // The worker is still running: its steps keep streaming on the card.
    expect(lines.slice(1).join('\n')).toContain('↳ read src/parser.ts:1-40')
    expect(lines.join('\n')).not.toContain('failed')
  })

  it('folds /btw pins by default behind a click target and expands on click or ctrl+o', () => {
    const state = stateWith([btw({ output: pinnedOutput, durationMs: 3200 })])
    const folded = buildLogLines(state, 100, false, p)
    const foldedText = textOf(folded)
    expect(foldedText[0]).toBe('    ╭─ ▾ ◇ btw · where is the parser?')
    const summary = folded.find(line => textOf([line])[0]?.includes('pins') === true)
    const summaryText = summary === undefined ? '' : textOf([summary])[0] ?? ''
    expect(summaryText).toContain('▸ 2 pins')
    expect(summaryText).toContain('src/profiles/resolve.ts:24-42, src/ui/lines.ts:1-22')
    expect(summaryText).toContain('(click to expand)')
    expect(summary?.click).toEqual({ kind: 'tool', key: 'btw-1', expanded: false })
    // The verbatim snippets stay folded away, so the answer keeps the screen.
    expect(foldedText.join('\n')).not.toContain('L24:')
    expect(foldedText.at(-1)).toBe('    ╰─ ✓ done · 3.2s')

    const clicked = buildLogLines(state, 100, false, p, { tools: new Map([['btw-1', true]]) })
    const clickedText = textOf(clicked)
    const open = clicked.find(line => textOf([line])[0]?.includes('▾ 2 pins') === true)
    expect(open?.click).toEqual({ kind: 'tool', key: 'btw-1', expanded: true })
    expect(clickedText.some(line => line.includes('--- src/profiles/resolve.ts:24-42 (entry) ---'))).toBe(true)
    // A multi-line pin snippet is one rendered row per source line, never one row with `\n`.
    const pinRows = clicked.filter(line => textOf([line])[0]?.includes('L24:') === true || textOf([line])[0]?.includes('L25:') === true)
    expect(pinRows).toHaveLength(2)
    expect(textOf(pinRows).every(line => !line.includes('\n'))).toBe(true)
    // Expanded pins are supporting evidence: dimmed, so the answer above stays the card's voice.
    expect(spansOf(pinRows).some(span => span.text.startsWith('L24:') && span.dim === true)).toBe(true)
    const answerRows = clicked.filter(line => textOf([line])[0]?.includes('reads the token stream') === true)
    expect(answerRows.length).toBeGreaterThan(0)
    expect(spansOf(answerRows).some(span => span.dim === true)).toBe(false)
    expect(clickedText.at(-1)).toBe('    ╰─ ✓ done · 3.2s')

    // ctrl+o (the global expanded flag) opens the pins the same way.
    const expandedText = textOf(buildLogLines(state, 100, true, p))
    expect(expandedText.some(line => line.includes('▾ 2 pins'))).toBe(true)
    expect(expandedText.some(line => line.includes('L24:'))).toBe(true)
  })

  it('keeps every /btw row on a single screen row at any width', () => {
    const question = 'where does the parser live and how does it handle nested expressions across every module in the tree?'
    const output = [
      'success: true',
      `Summary: ${'The parser lives in **src/parser.ts** and reads the token stream from `src/lexer.ts`. '.repeat(3)}`,
      '',
      'Pins (verbatim from disk):',
      '',
      '--- src/profiles/very-long-resolve-module-name.ts:24-42 (entry pinned verbatim from disk) ---',
      `L24: const ${'veryLongIdentifier'.repeat(5)} = resolveProfile({ profile: state.profile })`,
      `L25: return ${'profile ?? DST_PROFILE'.repeat(3)}`,
      '',
      '--- src/ui/lines.ts:1-22 ---',
      "L1: import { describe, expect, it } from 'vitest'",
      '',
      '[image 1] /tmp/very/long/path/to/a/screenshot-of-the-broken-layout.png (image/png, 1960x1200, 240.0 KiB)',
      '',
      '[dropped 2 invalid/out-of-repo pin reference(s)]',
      '',
      `Changed files (6, +12 -6): ${['src/a.ts', 'src/b.ts', 'src/c.ts', 'src/d.ts', 'src/e.ts', 'src/f.ts'].map(name => `${name} (+2 -1)`).join(', ')}`,
      '',
      "Conflicts (1) — this worker's change was merged with sibling modify workers and did not apply cleanly:",
      '- src/profiles/resolve.ts — binary conflict — kept ours in place, no markers written; candidates: src/profiles/resolve.ts.base, src/profiles/resolve.ts.theirs',
    ].join('\n')
    const items = [
      btw({
        question,
        output,
        durationMs: 3200,
      }),
    ]
    const done = stateWith(items)
    const running = stateWith([
      btw({
        question,
        status: 'running',
        steps: ['round 2', `read ${'src/very/long/directory/'.repeat(4)}file.ts:1-40`, 'shell rg parser src'],
        shellOutput: [`${'rg --hidden --glob "**/*.ts" '.repeat(4)}parser src`],
      }),
    ])
    for (const width of [50, 63, 100]) {
      for (const folds of [{}, { tools: new Map([['btw-1', true]]) }]) {
        for (const expanded of [false, true]) {
          for (const line of btwLines(items[0] as BtwItem, width, folds, expanded)) {
            const text = textOf([line])[0] ?? ''
            expect(text).not.toContain('\n')
            expect(cellWidth(text)).toBeLessThanOrEqual(width)
          }
        }
      }
      for (const state of [done, running]) {
        for (const expanded of [false, true]) {
          for (const line of buildLogLines(state, width, expanded, p)) {
            const text = textOf([line])[0] ?? ''
            expect(text).not.toContain('\n')
            expect(cellWidth(text)).toBeLessThanOrEqual(width)
          }
        }
      }
    }
  })

  it('keeps every flareResultLines row on a single screen row at any width', () => {
    const raw = [
      'success: false',
      'Summary: Renamed the helper across **every** module in the pipeline.',
      '',
      'Pins (verbatim from disk):',
      '',
      '--- src/profiles/very-long-resolve-module-name.ts:24-42 (entry pinned verbatim from disk) ---',
      `L24: const ${'veryLongIdentifier'.repeat(5)} = resolveProfile({ profile: state.profile })`,
      `L25: return ${'profile ?? DST_PROFILE'.repeat(3)}`,
      '',
      '--- src/ui/lines.ts:1-22 ---',
      "L1: import { describe, expect, it } from 'vitest'",
      '',
      '[dropped 2 invalid/out-of-repo pin reference(s)]',
      '',
      'Image pins (attached visually in order from disk):',
      '[image 1] /tmp/very/long/path/to/a/screenshot-of-the-broken-layout.png (image/png, 1960x1200, 240.0 KiB)',
      '',
      `Changed files (6, +12 -6): ${['src/a.ts', 'src/b.ts', 'src/c.ts', 'src/d.ts', 'src/e.ts', 'src/f.ts'].map(name => `${name} (+2 -1)`).join(', ')}`,
      '',
      "Conflicts (2) — this worker's change was merged with sibling modify workers and did not apply cleanly:",
      '- src/profiles/resolve.ts — binary conflict — kept ours in place, no markers written; candidates: src/profiles/resolve.ts.base, src/profiles/resolve.ts.theirs',
      '- src/b.ts — 3 merge conflict(s) — conflict markers written; candidates: src/b.ts.base, src/b.ts.theirs',
      '',
      "Sibling conflicts (1) — other modify workers in this batch did not merge cleanly (this worker's own change applied):",
      '- lines.txt — 1 merge conflict(s) — conflict markers written (owner: modify(First edit))',
    ].join('\n')
    const flare = flareWorkerResult('modify', raw)
    expect(flare).toBeDefined()
    if (flare === undefined) return
    const target = { kind: 'tool', key: 'btw-1', expanded: false } as const
    const styles = [
      {},
      { dim: false },
      { pinsFold: { open: false, target } },
      { dim: false, pinsFold: { open: false, target } },
      { pinsFold: { open: true, target: { kind: 'tool', key: 'btw-1', expanded: true } } },
      { dim: false, pinsFold: { open: true, target: { kind: 'tool', key: 'btw-1', expanded: true } } },
    ]
    for (const width of [50, 63, 100]) {
      for (const style of styles) {
        for (const failed of [false, true]) {
          for (const line of flareResultLines(flare, width, failed, undefined, style)) {
            const text = textOf([line])[0] ?? ''
            expect(text).not.toContain('\n')
            expect(cellWidth(text)).toBeLessThanOrEqual(width)
          }
        }
      }
    }
  })
})

describe('viewport slicing', () => {
  const lines: RenderedLine[] = Array.from({ length: 20 }, (_, i) => ({ spans: [{ text: `line ${i}` }] }))
  it('follows the tail when anchor is null', () => {
    const slice = sliceViewport(lines, 5, null)
    expect(textOf(slice.lines)).toEqual(['line 15', 'line 16', 'line 17', 'line 18', 'line 19'])
    expect(slice).toMatchObject({ above: 15, below: 0, maxTop: 15 })
  })
  it('anchors when scrolled and reports lines above and below', () => {
    const slice = sliceViewport(lines, 5, 3)
    expect(textOf(slice.lines)).toEqual(['line 3', 'line 4', 'line 5', 'line 6', 'line 7'])
    expect(slice).toMatchObject({ above: 3, below: 12 })
  })
})

describe('plainTranscript', () => {
  it('joins the rendered log for the scrollback dump', () => {
    const text = plainTranscript(stateWith([
      { id: 1, kind: 'user', text: 'hi' },
      { id: 2, kind: 'assistant', text: '**hello**' },
    ]), 60, p)
    expect(text).toBe(' › hi\n │\n ├─ hello')
  })
  it('keeps a still-streaming answer in the exit dump', () => {
    const text = plainTranscript(stateWith(
      [{ id: 1, kind: 'user', text: 'hi' }],
      { status: 'running', inFlight: true, live: { reasoning: '', text: 'still writing', tools: {} } },
    ), 60, p)
    expect(text).toContain(' › hi')
    expect(text).toContain('still writing')
  })
})

describe('row decoration (mouse selection skips the gutter)', () => {
  it('marks the gutters of transcript rows', () => {
    const items: Item[] = [
      { id: 1, kind: 'user', text: 'hello there' },
      { id: 2, kind: 'assistant', text: 'done' },
      { id: 3, kind: 'tool-call', callId: 'b1', name: 'bash', args: '{"command":"ls"}', startedAt: 0 },
      { id: 4, kind: 'tool-result', callId: 'b1', name: 'bash', status: 'ok', output: 'a.txt' },
      { id: 5, kind: 'turn-end', outcome: 'completed', durationMs: 1000 },
    ]
    const lines = buildLogLines(stateWith(items), 80, true, p)
    const pick = (needle: string): RenderedLine | undefined => lines.find(line => textOf([line])[0]?.includes(needle))
    expect(pick('hello there')?.decor).toBe(3)
    expect(pick('Worked for')?.decor).toBe(cellWidth(' ╰─ '))
    expect(pick('├─ $ ls')?.decor).toBe(cellWidth(' ├─ '))
    expect(pick('a.txt')?.decor).toBe(cellWidth(' │    '))
  })

  it('marks info, reasoning and streaming rows', () => {
    const info = buildLogLines(stateWith([{ id: 1, kind: 'info', lines: [[{ text: 'Name  value' }]] }]), 80, false, p)
    expect(info[0]?.decor).toBe(cellWidth('  '))
    const reasoning = buildLogLines(
      stateWith([{ id: 1, kind: 'reasoning', title: 'T', body: 'b', text: 'thinking hard' }], { thinking: 'full' }),
      80, false, p,
    )
    expect(reasoning.find(line => textOf([line])[0]?.includes('Thought ('))?.decor).toBe(cellWidth(' ├─ '))
    expect(reasoning.find(line => textOf([line])[0]?.includes('thinking hard'))?.decor).toBe(cellWidth(' │    '))
    const streaming = streamingLines(stateWith([], { live: { reasoning: '', text: 'streaming text', tools: {} } }), 80)
    expect(streaming[0]?.decor).toBe(cellWidth(' ├─ '))
  })

  it('marks Flare worker lane gutters', () => {
    const items: Item[] = [{ id: 1, kind: 'tool-call', callId: 'w1', name: 'scout', args: '{"question":"q"}', startedAt: 0 }]
    const state = stateWith(items, {
      workerProgress: {
        w1: {
          kind: 'scout', phase: 'tool', round: 2, steps: [],
          roll: [{ kind: 'step', text: 'read src/a.ts', tool: 'read', args: 'src/a.ts' }],
        },
      },
    })
    const lines = buildLogLines(state, 100, false, p)
    // The header opens with the turn's branch connector (` ├─ `), which is decoration a copy
    // skips — the glyph, role and mission after it are the row's text.
    expect(lines[0]?.decor).toBe(cellWidth(' ├─ '))
    // Every row beneath it hangs off the same spine (` │    `), which copy skips too.
    expect(lines[1]?.decor).toBe(cellWidth(' │    '))
    expect(lines[2]?.decor).toBe(cellWidth(' │    '))
  })
})

describe('opt-in per-turn timestamps (Piece #8)', () => {
  const stamp = new Date(2025, 0, 2, 9, 5, 0).getTime()
  const fixed = (): string => '09:05'

  it('formats local HH:MM deterministically and rejects invalid timestamps', () => {
    expect(formatTurnTimestamp(Date.UTC(2025, 0, 2, 9, 5), 'UTC')).toBe('09:05')
    expect(formatTurnTimestamp(Date.UTC(2025, 11, 31, 23, 59), 'UTC')).toBe('23:59')
    expect(formatTurnTimestamp(new Date(2025, 0, 2, 14, 7).getTime())).toBe('14:07')
    for (const bad of [NaN, Infinity, -Infinity, 8.64e15 + 1, '1700000000000', null, undefined, {}]) {
      expect(formatTurnTimestamp(bad), String(bad)).toBeUndefined()
    }
    expect(formatTurnTimestamp(stamp, 'Not/AZone')).toBeUndefined()
  })

  it('renders a compact dim right-aligned HH:MM on the first user band row only when enabled', () => {
    const item: Item = { id: 1, kind: 'user', text: 'hello', startedAt: stamp }
    const off = buildLogLines(stateWith([item]), 60, false, p)
    const offExplicit = buildLogLines(
      stateWith([item]), 60, false, p, {}, undefined, undefined, undefined, { timestamps: false },
    )
    expect(textOf(offExplicit)).toEqual(textOf(off))
    expect(textOf(off)[0]).not.toContain('09:05')

    const on = buildLogLines(
      stateWith([item]), 60, false, p, {}, undefined, undefined, undefined,
      { timestamps: true, formatTimestamp: fixed },
    )
    expect(on).toHaveLength(off.length)
    expect(textOf(on)[0]).toContain(' › hello')
    expect(textOf(on)[0]?.trimEnd().endsWith('09:05')).toBe(true)
    expect(cellWidth(textOf(on)[0] ?? '')).toBe(60)
    expect(on[0]?.spans.find(span => span.text === '09:05')).toMatchObject({
      text: '09:05', dim: true, bg: 'band',
    })
    // The label rides the existing clickable band row and adds no transcript row.
    expect(on[0]?.click).toEqual(off[0]?.click)
    expect(on[0]?.click).toMatchObject({ kind: 'turn', id: 1 })

    // `createdAt` is accepted as a fallback timestamp field; multiline prompts keep the
    // label on the first band row only.
    const createdAt = buildLogLines(
      stateWith([{ id: 2, kind: 'user', text: 'line one\nline two', createdAt: stamp }]),
      60, false, p, {}, undefined, undefined, undefined, { timestamps: true, formatTimestamp: fixed },
    )
    expect(createdAt).toHaveLength(2)
    expect(textOf(createdAt)[0]).toContain('09:05')
    expect(textOf(createdAt)[1]).not.toContain('09:05')

    // Invalid or missing timestamps draw no label even when the preference is on.
    for (const bad of [undefined, NaN, Infinity, '1700000000000'] as const) {
      const state = stateWith([{
        id: 3, kind: 'user', text: 'no stamp',
        ...(bad === undefined ? {} : { startedAt: bad as unknown as number }),
      }])
      const rows = buildLogLines(
        state, 60, false, p, {}, undefined, undefined, undefined,
        { timestamps: true, formatTimestamp: fixed },
      )
      expect(textOf(rows)[0]).not.toContain('09:05')
    }
  })

  it('sanitizes injected label text and invalidates the render cache when toggled', () => {
    const item: Item = { id: 1, kind: 'user', text: 'cache', startedAt: stamp }
    const state = stateWith([item])
    const cache = createLogRenderCache()
    const before = buildLogLinesSplit(
      state, 60, false, p, {}, cache, undefined, undefined, { timestamps: false },
    ).lines
    expect(textOf(before)[0]).not.toContain('09:05')
    const after = buildLogLinesSplit(
      state, 60, false, p, {}, cache, undefined, undefined, { timestamps: true, formatTimestamp: fixed },
    ).lines
    expect(textOf(after)[0]).toContain('09:05')

    const dirty = buildLogLines(
      state, 60, false, p, {}, undefined, undefined, undefined,
      { timestamps: true, formatTimestamp: () => '09\x1b[31m:05' },
    )
    const text = textOf(dirty)[0] ?? ''
    expect(text).toContain('09:05')
    expect(text).not.toContain('\x1b')
  })
})

describe('soft wraps survive the transcript render (Wave 1)', () => {
  it('flags wrapped rows of a prompt, a reply, info and a notice, and copies them back as one line', () => {
    const prompt = 'please explain why the retry helper never fires when the stream ends silently in production'
    const promptLines = buildLogLines(stateWith([{ id: 1, kind: 'user', text: prompt }]), 40, false, p)
    expect(promptLines.length).toBeGreaterThan(1)
    expect(promptLines[0]?.softWrap).toBeUndefined()
    for (const line of promptLines.slice(1)) expect(line.softWrap).toBe(true)
    // dragging over the whole band gives the prompt back with no inserted newlines
    const width = cellWidth(textOf(promptLines).at(-1) ?? '')
    const sel = { start: { row: 0, col: 0 }, end: { row: promptLines.length - 1, col: width - 1 }, endBoundary: false }
    expect(selectionText(promptLines, sel)).toBe(prompt)

    // a streamed reply wraps inside its branch gutter, an info row and a notice inside theirs
    const streaming = streamingLines(stateWith([], { live: { reasoning: '', text: prompt, tools: {} } }), 40)
    expect(streaming[0]?.softWrap).toBeUndefined()
    expect(streaming.slice(1).every(line => line.softWrap === true)).toBe(true)

    const info = buildLogLines(stateWith([{ id: 1, kind: 'info', lines: [[{ text: prompt }]] }]), 40, false, p)
    expect(info.length).toBeGreaterThan(1)
    expect(info.slice(1).every(line => line.softWrap === true)).toBe(true)

    const notice = buildLogLines(stateWith([{ id: 1, kind: 'notice', text: prompt, style: 'warn' }]), 40, false, p)
    expect(notice.length).toBeGreaterThan(1)
    expect(notice.slice(1).every(line => line.softWrap === true)).toBe(true)

    // markdown (a reply) keeps its own soft wraps, and a hard paragraph break keeps a newline
    const reply = buildLogLines(stateWith([{ id: 1, kind: 'assistant', text: `${prompt}\n\nsecond paragraph` }]), 40, false, p)
    const wrapped = reply.filter(line => line.softWrap === true)
    expect(wrapped.length).toBeGreaterThan(0)
    const replyWidth = cellWidth(textOf(reply).at(-1) ?? '')
    const replySel = {
      start: { row: 0, col: 0 },
      end: { row: reply.length - 1, col: Math.max(0, replyWidth - 1) },
      endBoundary: false,
    }
    expect(selectionText(reply, replySel)).toBe(`${prompt}\n\nsecond paragraph`)
  })
})

describe('turn offsets for the timeline rail (Wave 2)', () => {
  const turns = (): Item[] => [
    { id: 1, kind: 'user', text: 'first prompt' },
    { id: 2, kind: 'assistant', text: 'answer one' },
    { id: 3, kind: 'turn-end', outcome: 'completed', durationMs: 1000 },
    { id: 4, kind: 'user', text: 'second prompt\nwith a second line' },
    { id: 5, kind: 'assistant', text: 'answer two' },
    { id: 6, kind: 'turn-end', outcome: 'completed', durationMs: 1000 },
  ]

  it('records where every user turn starts, in transcript order', () => {
    const split = buildLogLinesSplit(stateWith(turns()), 80, false, p)
    expect(split.turnOffsets.map(turn => turn.id)).toEqual([1, 4])
    expect(split.turnOffsets.map(turn => turn.preview)).toEqual(['first prompt', 'second prompt'])
    for (const [index, turn] of split.turnOffsets.entries()) {
      const row = textOf([split.lines[turn.line] ?? { spans: [] }])[0] ?? ''
      expect(row).toContain(index === 0 ? 'first prompt' : 'second prompt')
    }
    // The second turn starts after the first receipt, never inside it.
    expect(split.turnOffsets[1]!.line).toBeGreaterThan(split.turnOffsets[0]!.line)
  })

  it('keeps the offsets across the cached fast path and a reused prefix', () => {
    const cache = createLogRenderCache()
    const first = buildLogLinesSplit(stateWith(turns()), 80, false, p, {}, cache)
    // Same items: the cache answers with the very same rows and offsets.
    const again = buildLogLinesSplit(stateWith(turns()), 80, false, p, {}, cache)
    expect(again.turnOffsets).toEqual(first.turnOffsets)

    // A third turn arrives: the finalized prefix (both earlier turns) is reused, and the
    // offsets still describe the full transcript exactly like an uncached render.
    const extended: Item[] = [
      ...turns(),
      { id: 7, kind: 'user', text: 'third prompt' },
      { id: 8, kind: 'assistant', text: 'answer three' },
      { id: 9, kind: 'turn-end', outcome: 'completed', durationMs: 1000 },
    ]
    const cached = buildLogLinesSplit(stateWith(extended), 80, false, p, {}, cache)
    const fresh = buildLogLinesSplit(stateWith(extended), 80, false, p)
    expect(cached.turnOffsets).toEqual(fresh.turnOffsets)
    expect(cached.turnOffsets.map(turn => turn.id)).toEqual([1, 4, 7])
    for (const turn of cached.turnOffsets) {
      expect(textOf([cached.lines[turn.line] ?? { spans: [] }])[0]).toContain(turn.preview)
    }
  })

  it('collapses a multi-line prompt preview to its first line', () => {
    const split = buildLogLinesSplit(stateWith([{ id: 1, kind: 'user', text: '  first   line  \nsecond' }]), 80, false, p)
    expect(split.turnOffsets[0]?.preview).toBe('first line')
  })
})

describe('terminal sanitization and cell width (Wave B1)', () => {
  it('strips ANSI CSI, OSC, DCS and stray escapes, expands tabs and drops C0/C1 controls', () => {
    // SGR colour and a cursor move: neither may reach the terminal.
    expect(sanitizeTerminalText('\x1b[31mred\x1b[0m\x1b[2J!')).toBe('red!')
    // OSC 8 hyperlink (BEL-terminated and ST-terminated) is removed whole, label kept.
    expect(sanitizeTerminalText('\x1b]8;;https://evil.example\x07click\x1b]8;;\x07')).toBe('click')
    expect(sanitizeTerminalText('\x1b]8;;https://evil.example\x1b\\click\x1b]8;;\x1b\\')).toBe('click')
    // DCS / APC / PM / SOS payloads vanish.
    expect(sanitizeTerminalText('a\x1bPq#0;2;0;0;0\x1b\\b')).toBe('ab')
    expect(sanitizeTerminalText('a\x1b_private\x1b\\b')).toBe('ab')
    // A stray two-byte escape and a lone ESC are removed; tabs become two spaces.
    expect(sanitizeTerminalText('\x1bMtab\there\x1b')).toBe('tab  here')
    // C0/C1 controls go, and a carriage return is a line break (a lone `\r` becomes `\n`
    // instead of gluing two words together); `\n` itself is the wrapping layer's business.
    expect(sanitizeTerminalText('a\rb\x07c\x9bd\ne')).toBe('a\nbcd\ne')
  })

  it('sanitizeRow keeps one terminal-safe row within the width and preserves styling', () => {
    const row: RenderedLine = {
      spans: [
        { text: '\x1b[1mhello\x1b[0m', color: 'accent', bold: true },
        { text: ' line\nbreak\t', dim: true },
      ],
      decor: 2,
      softWrap: true,
      click: { kind: 'tail' },
    }
    const safe = sanitizeRow(row, 80)
    const text = textOf([safe])[0] ?? ''
    expect(text).toBe('hello line break  ')
    expect(text.includes('\n')).toBe(false)
    expect(text.includes('\x1b')).toBe(false)
    expect(text.includes('\t')).toBe(false)
    const spans = spansOf([safe])
    expect(spans[0]).toMatchObject({ text: 'hello', color: 'accent', bold: true })
    expect(safe.decor).toBe(2)
    expect(safe.softWrap).toBe(true)
    expect(safe.click).toEqual({ kind: 'tail' })

    // Clamping keeps span styling and shrinks decor to what survived.
    const wide = sanitizeRow({
      spans: [{ text: 'ab', color: 'accent' }, { text: 'cdefgh', color: 'ok' }],
      decor: 5,
    }, 4)
    expect(textOf([wide])[0] ?? '').toBe('abcd')
    expect(cellWidth(textOf([wide])[0] ?? '')).toBeLessThanOrEqual(4)
    expect(spansOf([wide])[0]).toMatchObject({ text: 'ab', color: 'accent' })
    expect(spansOf([wide])[1]).toMatchObject({ text: 'cd', color: 'ok' })
    expect(wide.decor).toBe(4)

    // Wide glyphs are never cut in half: a double-width char that does not fit is dropped.
    const emoji = sanitizeRow({ spans: [{ text: 'a✅b' }] }, 2)
    expect(textOf([emoji])[0] ?? '').toBe('a')
    expect(emoji.spans).toHaveLength(1)
  })

  it('measures combining marks as zero-width and wide emoji as two cells', () => {
    // `e` + combining acute is one cell, not two.
    expect(cellWidth('e\u0301')).toBe(1)
    expect(cellWidth('cafe\u0301')).toBe(4)
    // Zero-width joiners/spaces and variation selectors take no cell.
    expect(cellWidth('a\u200bb\u2060c\ufeff')).toBe(3)
    expect(cellWidth('\ufe0f')).toBe(0)
    // Emoji a terminal draws double-width.
    expect(cellWidth('✅')).toBe(2)
    expect(cellWidth('❌')).toBe(2)
    expect(cellWidth('⚡')).toBe(2)
    // CJK is still wide; plain ASCII is still one cell each.
    expect(cellWidth('日本')).toBe(4)
    expect(cellWidth('plain')).toBe(5)
  })

  it('never detaches a combining mark onto the next row when wrapping', () => {
    // Five cells exactly: the accent rides the last base character.
    const exact = wrapSpans([{ text: 'abcde\u0301' }], 5)
    expect(textOf(exact)).toEqual(['abcde\u0301'])
    // The mark belongs to `d`, so the wrap happens after it, not before.
    const wrapped = wrapSpans([{ text: 'abcd\u0301ef' }], 4)
    expect(textOf(wrapped)).toEqual(['abcd\u0301', 'ef'])
    expect(wrapped[0]?.softWrap).toBeUndefined()
    expect(wrapped[1]?.softWrap).toBe(true)
    // fitText keeps the mark with its base too, and never emits a row wider than asked.
    expect(fitText('abc\u0301def', 5)).toBe('abc\u0301d…')
    for (const line of wrapSpans([{ text: '日本語e\u0301abc✅' }], 6)) {
      expect(cellWidth(textOf([line])[0] ?? '')).toBeLessThanOrEqual(6)
    }
  })
})

/** One screen row per row: no newline, no escape, never wider than the terminal. */
function expectCleanRows(rows: RenderedLine[], width: number): void {
  expectRowsFit(rows, width)
  for (const row of rows) expect(textOf([row])[0] ?? '').not.toContain('\x1b')
}

describe('one-row invariant at the root (Wave B1 part 2)', () => {
  it('wraps tool output behind its gutter without widening the row', () => {
    const items: Item[] = [
      { id: 1, kind: 'tool-call', callId: 'c1', name: 'read', args: '{"path":"src/a.ts"}', startedAt: 0 },
      { id: 2, kind: 'tool-result', callId: 'c1', name: 'read', status: 'ok', output: `first ${'x'.repeat(160)}\nsecond ${'y'.repeat(120)}`, durationMs: 10 },
    ]
    for (const width of [40, 30]) {
      const lines = buildLogLines(stateWith(items), width, true, p)
      expectCleanRows(lines, width)
      // The long output really did wrap into continuation rows behind the same gutter: one
      // gutter row per source line, the rest indented under the gutter at full row width.
      const rows = textOf(lines)
      expect(rows.filter(row => row.startsWith(' │    ')).length).toBe(2)
      expect(rows.filter(row => row.startsWith('      ')).length).toBeGreaterThan(1)
      // No row carries the gutter twice.
      for (const row of rows) expect(row.startsWith(' │     │')).toBe(false)
    }
  })

  it('wraps a running progress step behind its gutter', () => {
    const items: Item[] = [{ id: 1, kind: 'tool-call', callId: 'p1', name: 'read', args: '{"path":"src/a.ts"}', startedAt: 0 }]
    const progress = {
      p1: { kind: 'scout' as const, phase: 'tool' as const, round: 1, steps: [`Searching ${'z'.repeat(120)}`], roll: [] },
    }
    const lines = buildLogLines(stateWith(items, { workerProgress: progress }), 40, true, p)
    expectRowsFit(lines, 40)
    expect(textOf(lines).some(row => row.includes('↳ Searching'))).toBe(true)
  })

  it('clamps long diff lines and paths to the width', () => {
    const files = [{
      path: `src/${'deep/'.repeat(30)}file.ts`,
      oldText: `old ${'a'.repeat(140)}`,
      newText: `new ${'b'.repeat(180)}`,
    }]
    for (const width of [60, 32]) {
      const lines = diffViewLines(files, width, false)
      expectCleanRows(lines, width)
      // The added line is a change line, so there is at least one add row behind the gutter.
      expect(textOf(lines).some(row => row.includes('+'))).toBe(true)
    }
  })

  it('memoises a file diff per FileDiff object across renders (v0.5.6 Phase 2)', () => {
    // A collapsed edit group shows only `+N −M`, but it used to re-run the LCS diff for every
    // file of every entry on every rebuild. The FileDiff object rides the tool-result item, so
    // its diff and counts are cached by identity: mutating the text in place after the first
    // render does not change the answer, while a fresh object computes its own.
    const file = { path: 'src/a.ts', oldText: 'old\nkeep', newText: 'new\nkeep' }
    const items: Item[] = [
      { id: 1, kind: 'tool-call', callId: 'e', name: 'edit', args: '{"file_path":"src/a.ts"}', startedAt: 0 },
      { id: 2, kind: 'tool-result', callId: 'e', name: 'edit', status: 'ok', output: 'Updated file', diffs: [file] },
    ]
    const state = stateWith(items)
    expect(textOf(buildLogLines(state, 80, false, p))).toEqual([' ├─ Edited 1 file +1 −1'])
    // Same object, new text: the memoised count is reused (a fresh diff would say +4 −2).
    file.newText = 'a\nb\nc\nd'
    expect(textOf(buildLogLines(state, 80, false, p))).toEqual([' ├─ Edited 1 file +1 −1'])
    // Expanded rows come from the same memoised diff: the original old → new edit.
    const expanded = textOf(buildLogLines(state, 80, true, p))
    expect(expanded.filter(row => row.includes('+ new'))).toHaveLength(1)
    expect(expanded.filter(row => row.includes('- old'))).toHaveLength(1)
    expect(expanded.some(row => row.includes('+ a'))).toBe(false)
    // diffViewLines over the same object reuses the cached diff as well.
    const view = textOf(diffViewLines([file], 60, false))
    expect(view[0]).toContain('+1')
    expect(view[0]).toContain('−1')
    // A fresh FileDiff carrying the mutated text gets its own diff and counts.
    const fresh = { path: 'src/a.ts', oldText: 'old\nkeep', newText: 'a\nb\nc\nd' }
    const freshItems: Item[] = [
      { id: 1, kind: 'tool-call', callId: 'e', name: 'edit', args: '{"file_path":"src/a.ts"}', startedAt: 0 },
      { id: 2, kind: 'tool-result', callId: 'e', name: 'edit', status: 'ok', output: 'Updated file', diffs: [fresh] },
    ]
    expect(textOf(buildLogLines(stateWith(freshItems), 80, false, p))).toEqual([' ├─ Edited 1 file +4 −2'])
  })

  it('keeps a folded failed-tool header inside the width', () => {
    const items: Item[] = [
      { id: 1, kind: 'tool-call', callId: 'f1', name: 'edit', args: `{"path":"${'deep/'.repeat(30)}file.ts"}`, startedAt: 0 },
      { id: 2, kind: 'tool-result', callId: 'f1', name: 'edit', status: 'error', output: 'failed to apply the edit. '.repeat(20), errorText: 'failed' },
    ]
    for (const width of [60, 40]) {
      const lines = buildLogLines(stateWith(items), width, false, p)
      expectCleanRows(lines, width)
      expect(textOf(lines).some(row => row.includes('│'))).toBe(true)
    }
  })

  it('clamps every banner row to the width', () => {
    const banner: Item = {
      id: 1, kind: 'banner', profile: 'flare', dshProfile: 'flare', model: `a-very-long-model-name-${'m'.repeat(40)}`,
      effort: 'high', provider: 'flare', cwd: `/${'deep/'.repeat(30)}project`, version: '0.2.0',
    }
    for (const width of [100, 60, 40]) {
      const lines = buildLogLines(stateWith([banner]), width, false, p)
      expectCleanRows(lines, width)
    }
  })

  it('flattens and wraps a multi-line turn-end failure reason', () => {
    const items: Item[] = [
      { id: 1, kind: 'turn-end', outcome: 'failed', reason: `first line\nsecond ${'q'.repeat(140)}\nthird`, durationMs: 100 },
    ]
    for (const width of [80, 40]) {
      const lines = buildLogLines(stateWith(items), width, false, p)
      expectCleanRows(lines, width)
      const rows = textOf(lines).filter(row => row.includes('failed'))
      expect(rows.length).toBeGreaterThan(0)
      expect(rows[0]).toContain('first line second')
    }
  })

  it('collapses a multi-line reasoning title onto one line', () => {
    const extracted = reasoningTitle('**Planning the\nfix**\n\nBody text')
    expect(extracted.title).toBe('Planning the fix')
    expect(extracted.title).not.toContain('\n')
    expect(extracted.body).toBe('Body text')
    // The activity line built from it is one row.
    const items: Item[] = [{ id: 1, kind: 'reasoning', text: '**Planning the\nfix**' }]
    const lines = buildLogLines(stateWith(items), 60, false, p)
    expectCleanRows(lines, 60)
  })
})

describe('local shell cards !<command> (Wave 2A)', () => {
  const shellItem = (patch: Partial<Omit<ShellItem, 'id' | 'kind'>> = {}): Item => ({
    id: 1, kind: 'shell', command: 'echo hi', cwd: '/repo', status: 'done', output: 'hi\n', exitCode: 0,
    durationMs: 200, startedAt: 0, ...patch,
  })

  /** Numbered output lines, each ending with a newline the way a shell writes them. */
  const manyLines = (count: number): string =>
    Array.from({ length: count }, (_, index) => `line ${index + 1}`).join('\n') + '\n'

  /** Strip the lead and body gutter so a row yields the command or output text alone. */
  const bodyText = (rows: string[]): string[] => rows.map(row => row.replace(/^[\s│]+/, ''))

  const render = (items: Item[], width = 80, expanded = false, folds?: Parameters<typeof buildLogLines>[4]): RenderedLine[] =>
    buildLogLines(stateWith(items), width, expanded, p, folds)

  it('paints a running card with its command, a running status and its last live lines', () => {
    const lines = render([shellItem({ status: 'running', output: manyLines(10), durationMs: undefined })])
    const rows = textOf(lines)
    expect(rows[0]).toContain('! echo hi')
    expect(rows[0]).toContain('running')
    expect(lines[0]?.spans.find(span => span.text === 'running')?.color).toBe('accent')
    // A running card is open, and its body is the tail of what has streamed so far.
    expect(lines[0]?.click).toEqual({ kind: 'tool', key: 'shell-1', expanded: true })
    expect(bodyText(rows.slice(1))).toEqual(['line 5', 'line 6', 'line 7', 'line 8', 'line 9', 'line 10'])
    expect(rows.slice(1).every(row => row.startsWith('  │  '))).toBe(true)
  })

  it('summarizes a settled command with its exit status, elapsed time and output', () => {
    const ok = render([shellItem()])
    const okRows = textOf(ok)
    expect(okRows[0]).toContain('! echo hi')
    expect(okRows[0]).toContain('exit 0')
    expect(okRows[0]).toContain('0.2s')
    expect(ok[0]?.spans.find(span => span.text === 'exit 0')?.color).toBe('ok')
    expect(ok[0]?.spans.find(span => span.text === ' · 0.2s')?.dim).toBe(true)
    expect(okRows[1]).toBe('  │  hi')

    const failed = render([shellItem({ status: 'error', exitCode: 2, output: 'boom\n', durationMs: 400 })])
    const failedHeader = textOf(failed)[0] ?? ''
    expect(failedHeader).toContain('exit 2')
    expect(failedHeader).toContain('0.4s')
    expect(failed[0]?.spans.find(span => span.text === 'exit 2')?.color).toBe('err')
    expect(textOf(failed)[1]).toBe('  │  boom')

    const cancelled = render([shellItem({ status: 'cancelled', exitCode: null, signal: 'SIGTERM', output: '', durationMs: 500 })])
    const cancelledHeader = textOf(cancelled)[0] ?? ''
    expect(cancelledHeader).toContain('! echo hi')
    expect(cancelledHeader).toContain('cancelled')
    expect(cancelledHeader).toContain('0.5s')
    expect(cancelledHeader).not.toContain('exit')
    expect(cancelled[0]?.spans.find(span => span.text === 'cancelled · 0.5s')?.dim).toBe(true)

    const silent = render([shellItem({ output: '' })])
    expect(textOf(silent)).toEqual([expect.stringContaining('! echo hi'), '  │  (no output)'])
  })

  it('folds a long settled output behind a peek and an expand hint until opened', () => {
    const long = shellItem({ output: manyLines(12) })
    const folded = render([long])
    const foldedRows = textOf(folded)
    expect(folded[0]?.click).toEqual({ kind: 'tool', key: 'shell-1', expanded: false })
    // The last eight lines peek out; the rest is behind the click/ctrl+o hint.
    expect(bodyText(foldedRows.slice(1, -1))).toEqual([
      'line 5', 'line 6', 'line 7', 'line 8', 'line 9', 'line 10', 'line 11', 'line 12',
    ])
    expect(bodyText(foldedRows)[foldedRows.length - 1]).toBe('… +4 more lines (click or ctrl+o to expand)')
    expect(foldedRows.some(row => bodyText([row])[0] === 'line 4')).toBe(false)

    const opened = render([long], 80, true)
    expect(opened[0]?.click).toEqual({ kind: 'tool', key: 'shell-1', expanded: true })
    expect(textOf(opened).filter(row => row.startsWith('  │  line '))).toHaveLength(12)
    // An explicit click on the header opens it too, over the global default.
    const clicked = render([long], 80, false, { tools: new Map([['shell-1', true]]) })
    expect(textOf(clicked).filter(row => row.startsWith('  │  line '))).toHaveLength(12)

    // A short output the user folded on purpose shows its header alone.
    const short = render([shellItem({ output: manyLines(3) })], 80, false, { tools: new Map([['shell-1', false]]) })
    expect(textOf(short)).toHaveLength(1)
    expect(textOf(short)[0]).toContain('! echo hi')
  })

  it('caps an opened card at the tail limit and notes truncated output', () => {
    const total = LOCAL_SHELL_TAIL_LINES + 50
    const lines = render([shellItem({ output: manyLines(total), truncated: true })], 100, true)
    const rows = textOf(lines)
    expect(rows.some(row => row.includes('… +50 earlier lines'))).toBe(true)
    expect(rows.filter(row => row.startsWith('  │  line '))).toHaveLength(LOCAL_SHELL_TAIL_LINES)
    const trimmed = rows.find(row => row.includes('[output truncated at')) ?? ''
    expect(bodyText([trimmed])[0]).toBe(`[output truncated at ${Math.round(LOCAL_SHELL_MAX_BYTES / 1024)} KiB]`)
    // The kept tail is the newest part of the output, in order.
    const kept = rows.filter(row => row.startsWith('  │  line ')).map(row => bodyText([row])[0])
    expect(kept[0]).toBe('line 51')
    expect(kept.at(-1)).toBe(`line ${total}`)
  })

  it('wraps its output behind a clean gutter inside a narrow terminal and copies it clean', () => {
    const command = `echo ${'a'.repeat(80)}`
    const output = `first ${'x'.repeat(160)}\nsecond line\n`
    for (const width of [80, 40, 30]) {
      const lines = render([shellItem({ command, output })], width)
      expectCleanRows(lines, width)
      // One header row plus wrapped output rows, each no wider than the terminal.
      expect(textOf(lines).length).toBeGreaterThan(2)
    }

    // A command and output that carry their own escapes are scrubbed before painting.
    const dirty = render([shellItem({
      command: 'echo \x1b[31mred\x1b[0m',
      output: '\x1b]8;;https://evil.example\x07click\x1b]8;;\x07\n',
    })], 60)
    expectCleanRows(dirty, 60)
    expect(textOf(dirty)[0]).toContain('red')
    expect(textOf(dirty).join('')).not.toContain('evil.example')

    // Drag-select copies the command's output alone: the lead and the pipe are decoration.
    const rows = render([shellItem({ output })], 60)
    const rowsText = textOf(rows)
    expect(rows[1]?.decor).toBe(5)
    const copied = selectionText(rows, {
      start: { row: 1, col: 0 },
      end: { row: rows.length - 1, col: cellWidth(rowsText.at(-1) ?? '') - 1 },
      endBoundary: false,
    }) ?? ''
    expect(copied).toContain('first')
    expect(copied).toContain('second line')
    expect(copied).not.toContain('│')
    expect(copied).not.toContain('!')
  })

  it('nests inside an open turn and keeps a running card live for inline mode', () => {
    const running = shellItem({ id: 2, status: 'running', output: 'working\n' })
    const inTurn = render([{ id: 1, kind: 'user', text: 'q' }, running])
    const header = textOf(inTurn).find(row => row.includes('! echo hi'))
    expect(header?.startsWith(' │  ')).toBe(true)
    expect(textOf(inTurn).some(row => row.startsWith(' │  │  working'))).toBe(true)
    // Inside a turn the body gutter is the branch plus the pipe: both are decoration.
    const bodyRow = inTurn.find(row => textOf([row])[0]?.includes('working') === true)
    expect(bodyRow?.decor).toBe(7)

    // A running card keeps changing rows, so inline mode holds it out of `<Static>`;
    // a settled card is final and may be committed.
    expect(mutableTailStart(stateWith([running]))).toBe(0)
    expect(mutableTailStart(stateWith([shellItem()]))).toBe(1)
  })
})

describe('tool groups share the live-tail classification (v0.5.3 S10)', () => {
  // The DST profile marks `subagent` as a lane tool: a lane call beside ordinary tool calls
  // is the mixed group the review rendered as `user`, `read` call, `subagent` call, `read`
  // result.
  const mixed: Item[] = [
    { id: 1, kind: 'user', text: 'look at the repo' },
    { id: 2, kind: 'tool-call', callId: 'c1', name: 'read', args: '{"file_path":"/a"}', startedAt: 0 },
    { id: 3, kind: 'tool-call', callId: 's1', name: 'subagent', args: '{"agent":"explore","mission":"find it"}', startedAt: 0 },
    { id: 4, kind: 'tool-result', callId: 'c1', name: 'read', status: 'ok', output: 'a' },
  ]
  const rowsOf = (lines: RenderedLine[], width = 100): string[] =>
    lines.map(row => textOf([sanitizeRow(row, width)])[0] ?? '')

  it('keeps a live subagent lane out of the committed prefix when ordinary calls sit beside it', () => {
    const state = stateWith(mixed)
    expect(mutableTailStart(state, dstProfile)).toBe(2)
    const split = buildLogLinesSplit(state, 100, false, p, {}, undefined, dstProfile)
    const rows = rowsOf(split.lines)
    const committed = rows.slice(0, split.liveStart)
    const live = rows.slice(split.liveStart)
    // The read call keeps its own completed group in the committed prefix, so its summary is
    // final rather than a folded group holding a lane's running state.
    expect(committed).toContain(' ├─ Read 1 file')
    expect(committed.some(row => row.includes('subagent'))).toBe(false)
    // The running subagent lane — header and its reserved rows — lives entirely in the live
    // tail, which is what inline mode repaints instead of committing to `<Static>`.
    expect(live.some(row => row.startsWith(' ├─ ⠋ Explore') && row.includes('running'))).toBe(true)
    expect(rows.filter(row => row.startsWith(' ├─ ⠋ Explore')).length).toBe(1, 'the lane is drawn once')
  })

  it('keeps a finished lane its own group instead of folding it into a stale summary', () => {
    const settled: Item[] = [
      ...mixed,
      { id: 5, kind: 'tool-result', callId: 's1', name: 'subagent', status: 'ok', output: 'found it' },
    ]
    const state = stateWith(settled)
    const split = buildLogLinesSplit(state, 100, false, p, {}, undefined, dstProfile)
    const rows = rowsOf(split.lines)
    // The lane is never swallowed by the surrounding read group: no mixed summary, one read
    // row, one lane row.
    expect(rows.some(row => row.includes('Read 1 file, called 1 tool'))).toBe(false)
    expect(rows.filter(row => row.includes(' ├─ Read 1 file')).length).toBe(1)
    expect(rows.filter(row => row.startsWith(' ├─ ✓ Explore')).length).toBe(1)
    // Its rows stay in the live tail while the group is the last thing in the transcript,
    // matching the index `mutableTailStart` names for the trailing group.
    expect(split.liveStart).toBe(3)
    expect(rows.slice(split.liveStart).some(row => row.startsWith(' ├─ ✓ Explore'))).toBe(true)
  })

  it('commits only the prompt while the lane comes first and the read call is still running', () => {
    // Reversed calls: the lane is unanswered at index 1, so the tail starts at the lane and
    // nothing of either group is committed.
    const reversed: Item[] = [
      mixed[0]!,
      mixed[2]!,
      mixed[1]!,
      mixed[3]!,
    ]
    const state = stateWith(reversed)
    expect(mutableTailStart(state, dstProfile)).toBe(1)
    const split = buildLogLinesSplit(state, 100, false, p, {}, undefined, dstProfile)
    const rows = rowsOf(split.lines)
    const committed = rows.slice(0, split.liveStart)
    expect(committed.some(row => row.includes(' ├─'))).toBe(false)
    expect(committed.some(row => row.includes(' › look at the repo'))).toBe(true)
    expect(rows.slice(split.liveStart).some(row => row.startsWith(' ├─ ⠋ Explore'))).toBe(true)
  })
})

describe('narrow terminal wrapping (v0.5.3 S12)', () => {
  const answer = '0123456789ABCDEFGHIJklmnopqrst'
  /** Join a row's body: the 4-cell lead gutter is decoration, a soft wrap is not a newline. */
  const bodyText = (row: RenderedLine): string => (textOf([row])[0] ?? '').replace(/^[ ├│─]{4}/, '')

  it('preserves every character of an answer wrapped into 20 columns', () => {
    const rows = buildLogLines(stateWith([{ id: 1, kind: 'assistant', text: answer }]), 20, false, p)
      .map(row => sanitizeRow(row, 20))
    expect(rows.length).toBeGreaterThan(1)
    for (const row of rows) expect(cellWidth(textOf([row])[0] ?? '')).toBeLessThanOrEqual(20)
    // Every row after the first is a soft wrap of the same reply: joining the bodies back
    // yields the whole answer — the 24-cell floor used to wrap wider than the terminal and
    // let the paint gate drop `GHIJ` between the two rows.
    expect(rows.slice(1).every(row => row.softWrap === true)).toBe(true)
    expect(rows.map(bodyText).join('')).toBe(answer)
  })

  it('wraps the provisional streaming tail to the same cells', () => {
    const lines = streamingLines(stateWith({ live: { reasoning: '', text: answer, tools: {} } }), 20)
    const rows = lines.map(row => sanitizeRow(row, 20))
    expect(rows.length).toBeGreaterThan(1)
    for (const row of rows) expect(cellWidth(textOf([row])[0] ?? '')).toBeLessThanOrEqual(20)
    expect(rows.map(bodyText).join('')).toBe(answer)
  })
})

describe('pending prompt echoes stay in the live tail (Round-4 T17)', () => {
  it('holds an echo waiting on the capture out of the static prefix, and releases it at dispatch', () => {
    const notice: Item = { id: 1, kind: 'notice', text: 'PRIORITEM', style: 'dim' }
    const echo: Item = { id: 2, kind: 'user', text: 'CANCELED' }
    // Printed transcript is `notice`, then the echo: while the prompt still waits on the
    // predecessor turn's capture its id is published as pending, so inline mode may commit
    // the notice but must keep the echo in the mutable tail — a cancel removes that item
    // again, and an appended-only `<Static>` could not take its row back.
    const waiting = stateWith([notice, echo], { pendingEchoIds: [2] })
    expect(mutableTailStart(waiting)).toBe(1)
    // Once the prompt is dispatched its id leaves the pending set and the item is final.
    const dispatched = stateWith([notice, echo], { pendingEchoIds: [] })
    expect(mutableTailStart(dispatched)).toBe(2)
    // A pending id that names no item of the transcript changes nothing.
    expect(mutableTailStart(stateWith([notice], { pendingEchoIds: [2] }))).toBe(1)
  })
})

describe('unified transcript blocks and composer (blueprint §3)', () => {
  it('spaces a finished Flare worker, streaming thinking and streaming reply the same way before and after they settle', () => {
    const worker: Item[] = [
      { id: 1, kind: 'user', text: 'go' },
      { id: 2, kind: 'tool-call', callId: 's1', name: 'scout', args: '{"question":"Find two files"}', startedAt: 0 },
      { id: 3, kind: 'tool-result', callId: 's1', name: 'scout', status: 'ok', output: 'success: true\nSummary: Two files matched.' },
    ]
    const streaming = stateWith(worker, {
      status: 'running', inFlight: true, live: { reasoning: 'pondering', text: 'partial answer', tools: {} },
    })
    const live = textOf(buildLogLinesSplit(streaming, 100, false, p, {}, undefined, undefined, 0, { includeStreaming: true }).lines)
    // The finished lane is followed by the block separator — the same spacer the settled
    // transcript gets, so nothing pops in when assistant/message lands.
    const laneRow = live.findIndex(row => row.includes('✓ Scout'))
    expect(laneRow).toBeGreaterThanOrEqual(0)
    expect(live[laneRow + 1]).toBe(' │')
    expect(live[laneRow + 2]).toBe(' ├─ ⠋ Thinking…')
    expect(live[laneRow + 3]).toBe(' │    pondering')
    // …and a spacer separates the streaming thinking block from the streaming reply.
    expect(live[laneRow + 4]).toBe(' │')
    expect(live[laneRow + 5]).toBe(' ├─ partial answer')
    // Prompt → lane → thinking → reply: one separator between each pair of blocks.
    expect(live.filter(row => row === ' │')).toHaveLength(3)

    const settled = stateWith([
      ...worker,
      { id: 4, kind: 'reasoning', title: '', body: '', text: 'pondering' },
      { id: 5, kind: 'assistant', text: 'partial answer' },
    ])
    const after = textOf(buildLogLinesSplit(settled, 100, false, p).lines)
    const settledLane = after.findIndex(row => row.includes('✓ Scout'))
    expect(after[settledLane + 1]).toBe(' │')
    expect(after[settledLane + 2]).toBe(' ├─ ▸ Thought (1 line) · Ctrl-T to expand')
    expect(after[settledLane + 3]).toBe(' │')
    expect(after[settledLane + 4]).toBe(' ├─ partial answer')
    // The same three separators sit in the same block positions before and after settling.
    expect(after.filter(row => row === ' │')).toHaveLength(3)
  })

  it('emits one spacer between the prompt and the reply when hidden reasoning sits between them', () => {
    const items: Item[] = [
      { id: 1, kind: 'user', text: 'hello' },
      { id: 2, kind: 'reasoning', title: '', body: '', text: 'hidden thought' },
      { id: 3, kind: 'assistant', text: 'hi' },
    ]
    // `/thinking off` hides the reasoning block completely: no orphan ` │` spacer and no
    // duplicated separator — exactly one row between the prompt and the reply.
    const trim = (lines: RenderedLine[]): string[] => textOf(lines).map(row => row.trimEnd())
    expect(trim(buildLogLines(stateWith(items, { thinking: 'off' }), 60, false, p)))
      .toEqual([' › hello', ' │', ' ├─ hi'])
    // Folded (`titles`), the header takes its own spacer and the reply keeps its own.
    expect(trim(buildLogLines(stateWith(items, { thinking: 'titles' }), 60, false, p)))
      .toEqual([' › hello', ' │', ' ├─ ▸ Thought (1 line) · Ctrl-T to expand', ' │', ' ├─ hi'])
    // Blank reasoning behaves like hidden reasoning.
    const blank: Item[] = [
      { id: 1, kind: 'user', text: 'hello' },
      { id: 2, kind: 'reasoning', title: '', body: '', text: '   \n\n' },
      { id: 3, kind: 'assistant', text: 'hi' },
    ]
    expect(trim(buildLogLines(stateWith(blank, { thinking: 'full' }), 60, false, p)))
      .toEqual([' › hello', ' │', ' ├─ hi'])
  })

  it('opens a streaming continuation on the bar gutter and keeps thought indentation identical on settle', () => {
    const items: Item[] = [
      { id: 1, kind: 'user', text: 'go' },
      { id: 2, kind: 'assistant', text: 'first paragraph' },
    ]
    const streaming = stateWith(items, { status: 'running', inFlight: true, live: { reasoning: '', text: 'second paragraph', tools: {} } })
    const live = textOf(buildLogLinesSplit(streaming, 80, false, p, {}, undefined, undefined, 0, { includeStreaming: true }).lines)
    // A continuation never flashes ` ├─ `: the streaming reply opens on ` │  ` exactly like
    // the settled second paragraph does.
    expect(live.filter(row => row.startsWith(' ├─ '))).toHaveLength(1)
    const liveCont = live.find(row => row.includes('second paragraph'))!
    expect(liveCont.startsWith(' │  ')).toBe(true)
    const settled = textOf(buildLogLines(stateWith([
      ...items,
      { id: 3, kind: 'assistant', text: 'second paragraph' },
    ]), 80, false, p))
    const settledCont = settled.find(row => row.includes('second paragraph'))!
    expect(settledCont).toBe(liveCont)

    // An indented reasoning line keeps its leading whitespace while streaming AND settled:
    // the shared Thought renderer never trims the line, so nothing jumps on settle.
    const indented = '  nested thought\nplain line'
    const liveThought = textOf(streamingLines(stateWith(items, { status: 'running', inFlight: true, live: { reasoning: indented, text: '', tools: {} } }), 80, {}, 0))
    const settledThought = textOf(buildLogLines(stateWith([
      { id: 1, kind: 'user', text: 'go' },
      { id: 2, kind: 'reasoning', title: '', body: '', text: indented },
    ], { thinking: 'full' }), 80, false, p))
    expect(liveThought).toHaveLength(3)
    // Identical body rows: the streaming and settled Thought renderers wrap the very same
    // lines with the very same indent (no `line.trim()` on settle).
    expect(liveThought.slice(1)).toEqual(settledThought.slice(-2))
    expect(liveThought[1]).toContain('nested thought')
    expect(liveThought[1]).toContain('  nested thought')
  })

  it('does not let a whitespace-only assistant item continue the next reply paragraph (audit L1)', () => {
    const rows = textOf(buildLogLines(stateWith([
      { id: 1, kind: 'user', text: 'q' },
      { id: 2, kind: 'assistant', text: '   ' },
      { id: 3, kind: 'assistant', text: 'real' },
    ]), 80, false, p))
    // The blank assistant draws no row and leaves no reply continuation behind: the real reply
    // opens with the branch arm, exactly as if the blank item were not in the transcript.
    const withoutBlank = textOf(buildLogLines(stateWith([
      { id: 1, kind: 'user', text: 'q' },
      { id: 2, kind: 'assistant', text: 'real' },
    ]), 80, false, p))
    expect(rows).toEqual(withoutBlank)
    expect(rows.some(row => row.startsWith(' ├─ real'))).toBe(true)
    expect(rows.some(row => row.startsWith(' │  real'))).toBe(false)
  })

  it('renders a whole turn with SPINELESS_RAIL and zero spine glyphs at every width', () => {
    const items: Item[] = [
      { id: 1, kind: 'user', text: 'explain the retry helper' },
      { id: 2, kind: 'reasoning', title: '', body: '', text: 'weighing the retry path' },
      { id: 3, kind: 'tool-call', callId: 'b1', name: 'bash', args: '{"command":"grep -n retry src/a.ts"}', startedAt: 0 },
      { id: 4, kind: 'tool-result', callId: 'b1', name: 'bash', status: 'ok', output: 'src/a.ts:12: retry()' },
      { id: 5, kind: 'tool-call', callId: 's1', name: 'scout', args: '{"question":"Where is it?"}', startedAt: 0 },
      { id: 6, kind: 'tool-result', callId: 's1', name: 'scout', status: 'ok', output: 'success: true\nSummary: In a.ts', durationMs: 1200 },
      { id: 7, kind: 'assistant', text: 'It lives in src/a.ts.' },
      { id: 8, kind: 'turn-end', outcome: 'completed', durationMs: 2000 },
    ]
    const state = stateWith(items, {
      thinking: 'full', status: 'running', inFlight: true, live: { reasoning: 'pondering', text: 'still writing', tools: {} },
    })
    for (let width = 4; width <= 120; width += 1) {
      const rows = buildLogLinesSplit(state, width, false, p, {}, undefined, undefined, 0, { includeStreaming: true, rail: SPINELESS_RAIL }).lines
      expect(rows.length).toBeGreaterThan(0)
      for (const line of rows) {
        const text = textOf([line])[0] ?? ''
        // `gutter` and the prompt band carry their own wrap floors (10 and 4 cells) plus
        // their mark, so below 14 cells a marked row is wider than the terminal (pre-existing);
        // from 14 up every row fits exactly.
        if (width >= 14) expect(cellWidth(text), `w=${width}: ${text}`).toBeLessThanOrEqual(width)
        expect(text, `w=${width}: ${text}`).not.toMatch(/[│├╰]/)
      }
    }
    // Spot check at 100: the same turn on the spineless rail keeps its grammar with no spine.
    const rows = textOf(buildLogLinesSplit(state, 100, false, p, {}, undefined, undefined, 0, { includeStreaming: true, rail: SPINELESS_RAIL }).lines)
    expect(rows[0]?.trimEnd()).toBe(' › explain the retry helper')
    expect(rows.join('\n')).not.toMatch(/[│├╰]/)
    expect(rows.some(row => row.includes('Thought (1 line)'))).toBe(true)
    expect(rows.some(row => row.includes('Scout Where is it?'))).toBe(true)
    expect(rows.some(row => row.includes('still writing'))).toBe(true)

    // A /btw card keeps its own inner frame while its outer margin follows the rail.
    const withBtw = stateWith([
      { id: 1, kind: 'btw', btwId: 'b1', question: 'where?', status: 'done', steps: [], output: 'success: true\nSummary: in a.ts', startedAt: 0 },
    ])
    const card = textOf(buildLogLinesSplit(withBtw, 80, false, p, {}, undefined, undefined, 0, { rail: SPINELESS_RAIL }).lines)
    expect(card[0]?.startsWith('  ╭─ ')).toBe(true)
    expect(card.join('\n')).toContain('│')
  })
})

describe('collapsed Thought blocks skip body wrapping (v0.5.6 Phase 1, deliverable 2)', () => {
  it('renders the header alone without wrapping, yet counts every non-empty line', async () => {
    const textModule = await import('../src/ui/text.js')
    const items: Item[] = [{
      id: 1, kind: 'reasoning', title: 'notes', body: 'notes',
      text: [
        'first thought line that is long enough to wrap at forty columns',
        '   ',
        'second thought',
        'third thought',
      ].join('\n'),
    }]
    const wrap = vi.spyOn(textModule, 'wrapParagraphs')
    try {
      wrap.mockClear()
      const folded = textOf(buildLogLines(stateWith(items, { thinking: 'titles' }), 60, false, p))
      // The blank line does not count; the count is of the non-empty thought lines.
      expect(folded).toEqual([' ├─ ▸ Thought (3 lines) · Ctrl-T to expand'])
      // Collapsed: the body is never wrapped (it would all be discarded).
      expect(wrap).not.toHaveBeenCalled()

      // Expanded: the same block wraps its body under the subrow gutter, wrapped to the width.
      wrap.mockClear()
      const opened = textOf(buildLogLines(stateWith(items, { thinking: 'full' }), 60, false, p))
      expect(wrap).toHaveBeenCalled()
      expect(opened[0]).toBe(' ├─ ▾ Thought (3 lines) · Ctrl-T to collapse')
      // The 62-cell first thought wraps to two rows at 60 columns; the other two ride under it.
      expect(opened.length).toBeGreaterThan(3)
      for (const row of opened) expect(cellWidth(row)).toBeLessThanOrEqual(60)
      expect(opened.slice(1).every(row => row.startsWith(' │    '))).toBe(true)
    } finally {
      wrap.mockRestore()
    }
  })
})

describe('banner styles, density and spineless whitespace (v0.6.3 Pass 2)', () => {
  const banner = (): Item => ({
    id: 1, kind: 'banner', profile: 'flare', dshProfile: 'flare', model: 'local-model', effort: 'high',
    provider: 'flare', cwd: '/home/x/project', version: '0.6.2',
  })

  const turn = (n: number, firstId: number): Item[] => [
    { id: firstId, kind: 'user', text: `Turn ${n}` },
    { id: firstId + 1, kind: 'reasoning', title: 'plan', body: '', text: `planning turn ${n}` },
    { id: firstId + 2, kind: 'tool-call', callId: `c${n}`, name: 'bash', args: JSON.stringify({ command: `ls ${n}` }), startedAt: 0 },
    { id: firstId + 3, kind: 'tool-result', callId: `c${n}`, name: 'bash', status: 'ok', output: `out-${n}-a\nout-${n}-b\n`, durationMs: 10 },
    { id: firstId + 4, kind: 'assistant', text: `Done with turn ${n}.` },
    { id: firstId + 5, kind: 'turn-end', outcome: 'completed', durationMs: 100 },
  ]

  const ansi = BUILTIN_THEMES.find(theme => theme.id === 'ansi')?.palette ?? p

  it('compact banner is one clamped metadata row across widths 4..120', () => {
    const full = buildLogLines(stateWith([banner()]), 100, false, p)
    expect(full.length).toBeGreaterThan(1)
    const compact = buildLogLines(stateWith([banner()]), 100, false, p, {}, undefined, undefined, undefined, { banner: 'compact' })
    expect(compact).toHaveLength(1)
    const row = textOf(compact)[0] ?? ''
    expect(row).toContain('dsh-tui')
    expect(row).toContain('flare')
    expect(row).toContain('project')
    expect(row).not.toContain('local-model')
    for (let width = 4; width <= 120; width += 1) {
      const rows = buildLogLines(stateWith([banner()]), width, false, p, {}, undefined, undefined, undefined, { banner: 'compact' })
      expect(rows).toHaveLength(1)
      expectCleanRows(rows, width)
    }
  })

  it('hidden banner emits no rows and leaves no orphan leading spacer', () => {
    const items: Item[] = [banner(), { id: 2, kind: 'user', text: 'hello' }]
    const hidden = buildLogLines(stateWith(items), 80, false, p, {}, undefined, undefined, undefined, { banner: 'hidden' })
    const withoutBanner = buildLogLines(stateWith(items.slice(1)), 80, false, p)
    expect(textOf(hidden)).toEqual(textOf(withoutBanner))
    // The prompt is the first row: no blank row and no spacer where the banner used to be.
    expect(textOf(hidden)[0]?.startsWith(' › hello')).toBe(true)
    expect(hidden[0]?.spans[0]?.text).toBe(' › ')

    // Banner alone: nothing drawn at all.
    expect(buildLogLines(stateWith([banner()]), 80, false, p, {}, undefined, undefined, undefined, { banner: 'hidden' })).toEqual([])
    // A hidden banner still lets the rest of the transcript keep its normal spacers.
    const two: Item[] = [...items, { id: 3, kind: 'assistant', text: 'hi' }]
    const compactHidden = buildLogLines(stateWith(two), 80, false, p, {}, undefined, undefined, undefined, { banner: 'hidden', density: 'compact' })
    expect((textOf(compactHidden)[0] ?? '').startsWith(' › hello')).toBe(true)
    for (let width = 4; width <= 120; width += 1) {
      const rows = buildLogLines(stateWith([banner(), ...turn(1, 10)]), width, false, p, {}, undefined, undefined, undefined, { banner: 'hidden' })
      for (const line of rows) {
        const rowText = textOf([line])[0] ?? ''
        expect(rowText.includes('\n')).toBe(false)
        expect(rowText.includes('dsh-tui')).toBe(false)
        if (width >= 14) expect(cellWidth(rowText)).toBeLessThanOrEqual(width)
      }
    }
  })

  it('compact density drops intra-turn spacers but keeps one spacer between turns', () => {
    const items: Item[] = [...turn(1, 10), ...turn(2, 20)]
    const render = (options: { density?: 'comfortable' | 'compact'; rail?: typeof FREEHAND_RAIL }): string[] =>
      textOf(buildLogLines(stateWith(items, { thinking: 'full' }), 80, false, p, {}, undefined, undefined, undefined, options))
    const full = render({})
    const compact = render({ density: 'compact' })
    // FreeHand spacer rows inside a turn draw the ` │` spine; the inter-turn separator is a
    // blank row (spacerInTurn is false there), so comfortable density has both.
    const intraTurn = (rows: string[]): number => rows.filter(line => line.trimEnd() === ' │').length
    const blank = (rows: string[]): number => rows.filter(line => line === '').length
    expect(intraTurn(full)).toBeGreaterThan(0)
    expect(intraTurn(compact)).toBe(0)
    expect(compact.length).toBeLessThan(full.length)

    // Exactly one blank row survives: the boundary between the two turns, immediately
    // before the second prompt.
    expect(blank(compact)).toBe(1)
    const secondPrompt = compact.findIndex(line => line.startsWith(' › Turn 2'))
    expect(secondPrompt).toBeGreaterThan(1)
    expect(compact[secondPrompt - 1]).toBe('')
    expect(compact[secondPrompt + 1]).not.toBe('')

    // The first turn runs from its prompt to its receipt with no spacer between blocks:
    // prompt, thought, shell card, reply, receipt.
    const firstPrompt = compact.findIndex(line => line.startsWith(' › Turn 1'))
    const firstTurn = compact.slice(firstPrompt, secondPrompt - 1)
    expect(firstTurn.some(line => line === ' │')).toBe(false)
    expect(firstTurn[0]?.startsWith(' › Turn 1')).toBe(true)
    expect(firstTurn[firstTurn.length - 1]).toContain('Worked for')
    // Every content block of turn 1 is present, in order, with no empty row between them.
    const order = [' › Turn 1', 'planning turn 1', 'Listed 1 directory', 'Done with turn 1.', 'Worked for']
    let cursor = 0
    for (const needle of order) {
      const found = firstTurn.findIndex((line, index) => index >= cursor && line.includes(needle))
      expect({ needle, found: found >= 0 }).toEqual({ needle, found: true })
      cursor = found + 1
    }

    // Comfortable density keeps the same content and adds the intra-turn spacers back.
    for (const needle of [' › Turn 1', 'Done with turn 1.', ' › Turn 2', 'Done with turn 2.']) {
      expect(full.some(line => line.includes(needle))).toBe(true)
    }

    // The spineless rail under compact density draws no spine glyph and keeps the same
    // single blank inter-turn row (its intra-turn spacers are empty rows too, so they vanish).
    const spinelessRows = buildLogLines(stateWith(items, { thinking: 'full' }), 80, false, p, {}, undefined, undefined, undefined, { rail: SPINELESS_RAIL, density: 'compact' })
    const spineless = textOf(spinelessRows)
    expect(blank(spineless)).toBe(1)
    expect(spineless.filter(line => line.trimEnd() === ' │')).toHaveLength(0)
    expect(spineless.findIndex(line => line.startsWith(' › Turn 2')) - 1).toBe(spineless.findIndex(line => line === ''))
    for (const line of spineless) expect(line).not.toMatch(/[│┆├╰]/)
    // Comfortable spineless density draws its intra-turn spacers as blank rows, so it has more.
    const spinelessFull = textOf(buildLogLines(stateWith(items, { thinking: 'full' }), 80, false, p, {}, undefined, undefined, undefined, { rail: SPINELESS_RAIL }))
    expect(blank(spinelessFull)).toBeGreaterThan(blank(spineless))
    for (const line of spinelessFull) expect(line).not.toMatch(/[│┆├╰]/)
  })

  it('omits color rule on space-only indents (diff, Flare result cards, DST todo list)', () => {
    const diff = '--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1,2 +1,2 @@\n-old line\n+new line\n'
    for (const indent of ['    ', '      ', '']) {
      for (const line of renderUnifiedDiff(diff, 80, { indent })) {
        for (const span of line.spans) {
          if (span.text.trim().length > 0) continue
          expect(span.color).not.toBe('rule')
        }
        expect(textOf([line])[0] ?? '').not.toContain('\n')
      }
    }
    // A real spine indent (containing `│`) keeps its rule colour.
    const spine = renderUnifiedDiff(diff, 80, { indent: FREEHAND_RAIL.subrowText })
    expect(spine.some(line => line.spans.some(span => span.color === 'rule' && span.text.includes('│')))).toBe(true)

    const raw = 'success: true\nSummary: Found the parser in src/parser.ts.\n\n- `retry()` lives in src/a.ts:12\n- tests in test/a.test.ts\n'
    const flare = flareWorkerResult('scout', raw)
    expect(flare).toBeDefined()
    if (flare === undefined) return
    const spineless = flareResultLines(flare, 60, false, undefined, { rail: SPINELESS_RAIL })
    expect(spineless.length).toBeGreaterThan(0)
    for (const line of spineless) {
      expect(cellWidth(textOf([line])[0] ?? '')).toBeLessThanOrEqual(60)
      expect(textOf([line])[0] ?? '').not.toMatch(/[│┆├╰]/)
      for (const span of line.spans) {
        if (span.text.trim().length > 0) continue
        expect(span.color).not.toBe('rule')
      }
    }
    const withSpine = flareResultLines(flare, 60, false, undefined, { rail: FREEHAND_RAIL })
    expect(withSpine.some(line => line.spans[0]?.color === 'rule' && (line.spans[0]?.text ?? '').includes('│'))).toBe(true)

    const todos = [{ content: 'first task', status: 'completed' as const }, { content: 'second task', status: 'pending' as const }]
    const todoSpace = todoListLines(todos, 60, '    ')
    for (const line of todoSpace) {
      for (const span of line.spans) {
        if (span.text.trim().length > 0) continue
        expect(span.color).not.toBe('rule')
      }
    }
    const todoSpine = todoListLines(todos, 60, ' │    ')
    expect(todoSpine.some(line => line.spans.some(span => span.color === 'rule' && span.text.includes('│')))).toBe(true)
  })

  it('plainTranscript forwards rail, banner and density', () => {
    const items: Item[] = [banner(), ...turn(1, 10), ...turn(2, 20)]
    const state = stateWith(items, { thinking: 'full' })
    const options = { rail: SPINELESS_RAIL, banner: 'hidden' as const, density: 'compact' as const }
    const text = plainTranscript(state, 80, p, 1000, options)
    const expected = textOf(buildLogLines(state, 80, false, p, {}, undefined, undefined, undefined, { ...options, includeStreaming: true }))
      .map(line => line.trimEnd()).join('\n').trimEnd()
    expect(text).toEqual(expected)
    expect(text).not.toContain('dsh-tui')
    expect(text).not.toMatch(/[│┆├╰]/)
    // Default options keep the banner and the FreeHand spine.
    const plainDefault = plainTranscript(state, 80, p)
    expect(plainDefault).toContain('dsh-tui')
    expect(plainDefault).toContain('│')
  })

  it('keeps the one-row width invariant across every rail/banner/density combination and the ansi palette', () => {
    const state = stateWith([banner(), ...turn(1, 10), ...turn(2, 20)], { thinking: 'full' })
    const failures: string[] = []
    for (const rail of [FREEHAND_RAIL, SPINELESS_RAIL]) {
      for (const bannerStyle of ['full', 'compact', 'hidden'] as const) {
        for (const density of ['comfortable', 'compact'] as const) {
          for (let width = 4; width <= 120; width += 1) {
            const rows = buildLogLines(state, width, false, p, {}, undefined, undefined, undefined, { rail, banner: bannerStyle, density })
            for (const line of rows) {
              const rowText = textOf([line])[0] ?? ''
              if (rowText.includes('\n')) failures.push(`${rail.id}/${bannerStyle}/${density}@${width}: newline`)
              // Below 14 columns a prompt band (9 cells of lead + text) cannot fit on one
              // row; the fullscreen clamp in `sanitizeRow` owns those widths.
              if (width >= 14 && cellWidth(rowText) > width) failures.push(`${rail.id}/${bannerStyle}/${density}@${width}: ${cellWidth(rowText)} > ${width}`)
              if (rail === SPINELESS_RAIL && /[│┆├╰]/.test(rowText)) failures.push(`${rail.id}/${bannerStyle}/${density}@${width}: spine in ${JSON.stringify(rowText)}`)
              for (const span of line.spans) {
                if (span.text.trim().length === 0 && span.color === 'rule') {
                  failures.push(`${rail.id}/${bannerStyle}/${density}@${width}: rule on whitespace`)
                }
              }
            }
          }
        }
      }
    }
    for (const rail of [FREEHAND_RAIL, SPINELESS_RAIL]) {
      for (const bannerStyle of ['full', 'compact', 'hidden'] as const) {
        for (const density of ['comfortable', 'compact'] as const) {
          for (const width of [4, 5, 7, 10, 20, 32, 40, 60, 80, 100, 120]) {
            for (const palette of [p, ansi]) {
              const rows = buildLogLines(state, width, false, palette, {}, undefined, undefined, undefined, { rail, banner: bannerStyle, density })
              for (const line of rows) {
                const rowText = textOf([line])[0] ?? ''
                if (rowText.includes('NaN')) failures.push(`NaN @${width} ${rail.id}/${bannerStyle}/${density}`)
                if (rowText.includes('\n')) failures.push(`ansi newline @${width}`)
                if (width >= 14 && cellWidth(rowText) > width) failures.push(`ansi ${rail.id}/${bannerStyle}/${density}@${width}: ${cellWidth(rowText)} > ${width}`)
              }
            }
          }
        }
      }
    }
    expect(failures).toEqual([])
  }, 60000)
})
