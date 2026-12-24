import { describe, expect, it } from 'vitest'
import {
  buildLogLines, cellWidth, commandKind, duration, fitText, inlineSpans, markdownLines, pastTense, plainTranscript,
  reasoningTitle, sliceViewport, summarySpans, wrapSpans, type RenderedLine, type Span,
} from '../src/ui/lines.js'
import { PALETTES } from '../src/ui/theme.js'
import type { Item, SessionState } from '../src/ui/controller.js'

const p = PALETTES.dark

function stateWith(items: Item[], extra: Partial<SessionState> = {}): SessionState {
  return {
    sessionId: 's', target: 'flare', profile: 'flare', cwd: '/tmp', title: '', route: { provider: 'flare', model: 'local-model' },
    status: 'idle', inFlight: false, items, live: { reasoning: '', text: '', tools: {} }, hint: '',
    thinking: 'titles', bridgeMethods: [], streamChars: 0, stopping: false, ...extra,
  }
}

function textOf(lines: RenderedLine[]): string[] {
  return lines.map(line => line.spans.map(span => span.text).join(''))
}

function spansOf(lines: RenderedLine[]): Span[] {
  return lines.flatMap(line => line.spans)
}

describe('text helpers (freehand)', () => {
  it('fits and wraps by terminal cells', () => {
    expect(fitText('abcdef', 4)).toBe('abc…')
    expect(cellWidth('日本')).toBe(4)
    expect(textOf(wrapSpans([{ text: 'abcdef', color: 'cyan' }], 4))).toEqual(['abcd', 'ef'])
  })
  it('past tense follows freehand IRREGULAR rules', () => {
    expect(pastTense('Clarifying the task')).toBe('Clarified the task')
    expect(pastTense('Reading and writing files')).toBe('Read and wrote files')
    expect(pastTense('Something')).toBe('Something')
  })
  it('duration and reasoning titles follow freehand', () => {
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
  it('renders headings, bullets and code fences', () => {
    const lines = textOf(markdownLines('# Title\n- item one\n```\ncode line\n```', 40))
    expect(lines).toEqual(['Title', '- item one', 'code line'])
  })
  it('renders GFM tables with aligned columns, bold headers and right alignment', () => {
    const table = ['| Name | Count |', '| :--- | ---: |', '| alpha | 1 |', '| beta | 22 |'].join('\n')
    const rendered = markdownLines(table, 50)
    const lines = textOf(rendered)
    expect(lines).toHaveLength(4)
    expect(lines[0]).toContain('Name')
    expect(lines[0]).toContain('Count')
    expect(lines[0]).toContain(' │ ')
    const headerSpans = rendered[0]?.spans.filter(span => span.text.includes('Name') || span.text.includes('Count')) ?? []
    expect(headerSpans.length).toBeGreaterThan(0)
    expect(headerSpans.every(span => span.bold === true)).toBe(true)
    expect(lines[1]).toMatch(/^─+┼─+$/)
    expect(lines[2]).toContain('alpha')
    expect(lines[2]?.endsWith('1')).toBe(true)
    expect(lines[3]?.endsWith('22')).toBe(true)
    expect(lines[2]?.length).toBe(lines[3]?.length)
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
  it('hides live streaming text when the active turn is folded', () => {
    const running = stateWith([{ id: 1, kind: 'user', text: 'live question' }], {
      status: 'running', inFlight: true, live: { reasoning: 'hmm', text: 'partial answer', tools: {} }, streamChars: 10,
    })
    const open = textOf(buildLogLines(running, 60, false, p)).join('\n')
    expect(open).toContain('partial answer')
    const folded = textOf(buildLogLines(running, 60, false, p, { turns: new Map([[1, false]]) })).join('\n')
    expect(folded).toContain('live question')
    expect(folded).not.toContain('partial answer')
  })
  it('folds reasoning to pi’s “Thinking...” label and expands to the whole block', () => {
    const items: Item[] = [{ id: 1, kind: 'reasoning', title: 'Checking the logs', body: 'Detailed steps', text: 'Checking the logs\nDetailed steps' }]
    const folded = buildLogLines(stateWith(items, { thinking: 'titles' }), 60, false, p)
    expect(textOf(folded)).toEqual([' ◇ Thinking...'])
    expect(folded[0]?.click).toEqual({ kind: 'reasoning', id: 1, expanded: false })
    expect(folded[0]?.spans.every(span => span.dim === true && span.italic === true)).toBe(true)
    expect(textOf(buildLogLines(stateWith(items, { thinking: 'off' }), 60, false, p))).toEqual([])
    expect(textOf(buildLogLines(stateWith(items, { thinking: 'full' }), 60, false, p))).toEqual([' ◇ Thinking...', ' │ Checking the logs', ' │ Detailed steps'])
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
    expect(textOf(folded)).toEqual([' ◇ Thinking...'])
    expect(folded[0]?.click).toEqual({ kind: 'reasoning', id: 7, expanded: false })
    const opened = buildLogLines(stateWith(reasoning), 60, false, p, { reasoning: new Map([[7, true]]) })
    expect(textOf(opened)).toEqual([' ◇ Thinking...', ' │ Checking logs', ' │ detail here'])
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
    const items: Item[] = [{ id: 1, kind: 'banner', target: 'flare', profile: 'flare', model: 'local-model', effort: 'high', provider: 'flare', cwd: '/home/x/proj', version: '0.0.0' }]
    const text = textOf(buildLogLines(stateWith(items), 90, false, p)).join('\n')
    expect(text).toContain('dsh-tui')
    expect(text).toContain('Give the model a freehand!')
    expect(text).toContain('target flare')
    expect(text).toContain('local-model · high · flare')
    expect(text).toContain('██████╗')
    expect(text).toContain('╚══════╝')
    expect(text).not.toContain('⢰⠋⢳')
    const aliased: Item[] = [{ id: 1, kind: 'banner', target: 'fast', profile: 'flare', model: 'local-model', provider: 'flare', cwd: '/home/x/proj', version: '0.0.0' }]
    expect(textOf(buildLogLines(stateWith(aliased), 90, false, p)).join('\n')).toContain('target fast · profile flare')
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
    expect(foldedText[0]).toContain('├─ scout(Find two files)')
    expect(foldedText[0]).toContain('1.2s')
    expect(foldedText[1]).toContain('├─ modify(Rename the helper)')
    expect(foldedText[1]).toContain('4.2s')
    expect(foldedText[1]).toContain('+1')
    expect(foldedText[1]).toContain('−1')
    expect(folded[0]?.click).toEqual({ kind: 'tool', key: 's1', expanded: false })
    const open = buildLogLines(stateWith(workerItems), 100, false, p, { tools: new Map([['s1', true], ['m1', true]]) })
    const text = textOf(open)
    expect(text[0]).toContain('├─ scout(Find two files)')
    expect(text[0]).toContain('1.2s')
    expect(text.some(line => line.includes('Two files matched.'))).toBe(true)
    expect(text.some(line => line.includes('Pins (1)'))).toBe(true)
    expect(text.some(line => line.includes('--- src/a.ts:1-2 (entry) ---'))).toBe(true)
    expect(text.some(line => line.includes('L1: one'))).toBe(true)
    expect(text.some(line => line.includes('modify(Rename the helper)'))).toBe(true)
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
    // a running lane reserves its window even before the first progress event arrives
    expect(runningLines).toHaveLength(1 + 4 + 3)
    expect(runningLines[0]).toContain('audit(Check invariants)')
    expect(runningLines[0]).toContain('running')
    expect(runningLines.slice(1)).toEqual(Array.from({ length: 7 }, () => ' │'))
    const failedItems: Item[] = [
      { id: 1, kind: 'tool-call', callId: 'm2', name: 'modify', args: '{"task":"Boom task"}', startedAt: 0 },
      {
        id: 2, kind: 'tool-result', callId: 'm2', name: 'modify', status: 'ok',
        output: 'success: false\nSummary: worker error: boom\n\n[worker reported failure; 0 file changes were applied to the repository]',
      },
    ]
    const failed = textOf(buildLogLines(stateWith(failedItems), 90, false, p))
    expect(failed[0]).toContain('modify(Boom task)')
    expect(failed[0]).toContain('worker failed')
    expect(failed.some(line => line.includes('worker error: boom'))).toBe(true)
  })
})

describe('flare worker live progress', () => {
  it('rolls the recent steps on a running lane by default and folds them away on click', () => {
    const items: Item[] = [{ id: 1, kind: 'tool-call', callId: 'w1', name: 'modify', args: '{"task":"Fix it"}', startedAt: 0 }]
    const state = stateWith(items, {
      workerProgress: {
        w1: { kind: 'modify', phase: 'tool', round: 2, tool: 'edit', summary: 'src/a.ts', steps: ['round 2', 'read src/a.ts', 'edit src/a.ts'] },
      },
    })
    const rolling = buildLogLines(state, 100, false, p)
    const rollingText = textOf(rolling)
    expect(rollingText[0]).toContain('modify(Fix it)')
    expect(rollingText[0]).toContain('running · r2 · edit src/a.ts')
    // header + the fixed 4-row activity window + the fixed 3-row preview window
    expect(rollingText).toHaveLength(1 + 4 + 3)
    // round counters are bookkeeping, not activity: the two real steps roll, the rest
    // of the window is reserved so the lane's height does not change as they arrive
    expect(rollingText[1]).toBe(' │')
    expect(rollingText[2]).toBe(' │')
    expect(rollingText[3]).toContain('↳ read src/a.ts')
    expect(rollingText[4]).toContain('↳ edit src/a.ts')
    expect(rollingText.slice(5)).toEqual([' │', ' │', ' │'])
    // the round lives in the header as `r2`, never as a `round 2` activity row
    expect(rollingText.some(line => line.includes('round 2'))).toBe(false)
    expect(rolling.every(line => line.click?.kind === 'tool' && line.click.expanded === true)).toBe(true)

    const collapsed = buildLogLines(state, 100, false, p, { tools: new Map([['w1', false]]) })
    expect(textOf(collapsed)).toHaveLength(1)
    expect(textOf(collapsed)[0]).toContain('running · r2 · edit src/a.ts')
    expect(collapsed[0]?.click).toEqual({ kind: 'tool', key: 'w1', expanded: false })

    // reopening shows the expanded windows: 10 activity rows + 6 preview rows
    const reopened = buildLogLines(state, 100, false, p, { tools: new Map([['w1', true]]) })
    expect(textOf(reopened)).toHaveLength(1 + 10 + 6)
    expect(textOf(reopened)[9]).toContain('↳ read src/a.ts')
    expect(textOf(reopened)[10]).toContain('↳ edit src/a.ts')
    expect(reopened.every(line => line.click?.kind === 'tool' && line.click.expanded === true)).toBe(true)

    // a round that has not called a tool yet shows the round in the header and rolls
    // nothing — but still reserves the full window
    const justStarted = stateWith(items, {
      workerProgress: { w1: { kind: 'modify', phase: 'round', round: 3, steps: ['round 3'], roll: [{ kind: 'step', text: 'round 3' }] } },
    })
    const startedText = textOf(buildLogLines(justStarted, 100, false, p))
    expect(startedText).toHaveLength(1 + 4 + 3)
    expect(startedText[0]).toContain('running · r3')
    expect(startedText[0]).not.toContain('· round 3')
    expect(startedText.slice(1)).toEqual(Array.from({ length: 7 }, () => ' │'))
  })

  it('keeps a running lane the same height as activity and thinking arrive', () => {
    const items: Item[] = [{ id: 1, kind: 'tool-call', callId: 'w1', name: 'scout', args: '{"question":"Where x"}', startedAt: 0 }]
    const idle = stateWith(items)
    const starting = stateWith(items, {
      workerProgress: { w1: { kind: 'scout', phase: 'round', round: 1, steps: ['round 1'], roll: [{ kind: 'step', text: 'round 1' }] } },
    })
    const busy = stateWith(items, {
      workerProgress: {
        w1: {
          kind: 'scout', phase: 'reasoning', round: 7,
          steps: ['round 7', 'shell rg x'], output: ['src/a.ts:1:x'], roll: Array.from({ length: 9 }, (_, i) => ({ kind: 'step' as const, text: `entry ${i}` })),
          preview: { kind: 'reasoning', text: '**Tracing**\nfirst line\nsecond line\nthird line' },
        },
      },
    })
    const heights = [idle, starting, busy].map(state => textOf(buildLogLines(state, 100, false, p)).length)
    expect(heights).toEqual([8, 8, 8])
    expect(new Set(heights).size).toBe(1)
    // the expanded window is fixed too
    expect([idle, starting, busy].map(state => textOf(buildLogLines(state, 100, false, p, { tools: new Map([['w1', true]]) })).length))
      .toEqual([17, 17, 17])
    // a lane the user clicked shut stays header-only until it is reopened
    expect(textOf(buildLogLines(busy, 100, false, p, { tools: new Map([['w1', false]]) }))).toHaveLength(1)

    // reserved rows are gutter-only — the vertical rule continues, nothing else renders
    const busyLines = buildLogLines(starting, 100, false, p)
    for (const line of busyLines.slice(1)) {
      expect(line.spans.map(span => span.text).join('')).toMatch(/^ │$/)
      expect(line.click?.kind).toBe('tool')
    }
  })

  it('interleaves steps and shell output in arrival order and keeps the newest rows', () => {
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
    expect(rolling).toHaveLength(1 + 4 + 3)
    expect(rolling[0]).toContain('scout(Where x)')
    expect(rolling[1]).toContain('↳ shell rg x')
    expect(rolling[2]).toContain('$ src/a.ts:1:x')
    expect(rolling[3]).toContain('$ src/b.ts:2:x')
    expect(rolling[4]).toContain('↳ read src/a.ts')
    // the `round 1` counter never rolls, folded or expanded
    expect(rolling.some(line => line.includes('round 1'))).toBe(false)
    const fullRoll = textOf(buildLogLines(state, 100, false, p, { tools: new Map([['w1', true]]) }))
    expect(fullRoll).toHaveLength(1 + 10 + 6)
    // the expanded window is taller than the content, so the rows sit at its bottom
    expect(fullRoll[7]).toContain('↳ shell rg x')
    expect(fullRoll.some(line => line.includes('round 1'))).toBe(false)
    const longRoll = Array.from({ length: 12 }, (_, i) => ({ kind: (i % 2 === 0 ? 'step' : 'output') as 'step' | 'output', text: `entry ${i}` }))
    const longState = stateWith(items, {
      workerProgress: { w1: { kind: 'scout', phase: 'tool', round: 2, steps: [], roll: longRoll } },
    })
    const windowed = textOf(buildLogLines(longState, 100, false, p))
    expect(windowed).toHaveLength(1 + 4 + 3)
    expect(windowed.some(line => line.includes('entry 7'))).toBe(false)
    expect(windowed[1]).toContain('entry 8')
    expect(windowed[4]).toContain('entry 11')
    const full = textOf(buildLogLines(longState, 100, false, p, { tools: new Map([['w1', true]]) }))
    expect(full).toHaveLength(1 + 10 + 6)
    expect(full[1]).toContain('entry 2')
  })

  it('rolls several lines of the worker thinking preview instead of one label', () => {
    const items: Item[] = [{ id: 1, kind: 'tool-call', callId: 'w1', name: 'scout', args: '{"question":"Where x"}', startedAt: 0 }]
    const reasoningState = stateWith(items, {
      workerProgress: {
        w1: {
          kind: 'scout', phase: 'reasoning', round: 2, steps: ['round 2', 'read src/a.ts'],
          roll: [{ kind: 'step', text: 'round 2' }, { kind: 'step', text: 'read src/a.ts' }],
          preview: { kind: 'reasoning', text: '**Tracing the parser**\nlooking at src/a.ts first\nand then the tests' },
        },
      },
    })
    const rolling = buildLogLines(reasoningState, 100, false, p)
    const rollingText = textOf(rolling)
    // header + a fixed 4-row activity window + a fixed 3-row thinking window
    expect(rollingText).toHaveLength(1 + 4 + 3)
    // one real activity row, bottom-aligned in the reserved window
    expect(rollingText[1]).toBe(' │')
    expect(rollingText[4]).toContain('↳ read src/a.ts')
    expect(rollingText[5]).toContain('~ Tracing the parser')
    expect(rollingText[6]).toContain('~ looking at src/a.ts first')
    expect(rollingText[7]).toContain('~ and then the tests')
    expect(rolling[5]?.spans.some(span => span.italic === true)).toBe(true)
    expect(rolling[7]?.spans.some(span => span.italic === true)).toBe(true)
    expect(rolling.every(line => line.click?.kind === 'tool' && line.click.expanded === true)).toBe(true)

    // clicking the lane shut hides the preview with the rest of the rolling view
    const collapsed = textOf(buildLogLines(reasoningState, 100, false, p, { tools: new Map([['w1', false]]) }))
    expect(collapsed).toHaveLength(1)
    expect(collapsed.some(line => line.includes('Tracing the parser'))).toBe(false)

    // long reasoning keeps only the newest thinking rows, and expanded shows more of them
    const manyLines = Array.from({ length: 9 }, (_, i) => `thinking step ${i}`).join('\n')
    const deepState = stateWith(items, {
      workerProgress: {
        w1: { kind: 'scout', phase: 'reasoning', round: 2, steps: ['round 2'], preview: { kind: 'reasoning', text: manyLines } },
      },
    })
    const deepRows = textOf(buildLogLines(deepState, 100, false, p))
    expect(deepRows).toHaveLength(1 + 4 + 3)
    expect(deepRows[5]).toContain('~ thinking step 6')
    expect(deepRows[7]).toContain('~ thinking step 8')
    const deepExpanded = textOf(buildLogLines(deepState, 100, false, p, { tools: new Map([['w1', true]]) }))
    expect(deepExpanded).toHaveLength(1 + 10 + 6)
    expect(deepExpanded[11]).toContain('~ thinking step 3')
    expect(deepExpanded[16]).toContain('~ thinking step 8')

    // a capped preview keeps rolling on its tail, never on the dropped-middle marker
    const cappedReasoning = stateWith(items, {
      workerProgress: {
        w1: {
          kind: 'scout', phase: 'reasoning', round: 2, steps: ['round 2'],
          preview: { kind: 'reasoning', text: `${'thinking about the parser '.repeat(20)}\n…\nstill on the retry helper` },
        },
      },
    })
    const cappedRows = textOf(buildLogLines(cappedReasoning, 100, false, p))
    expect(cappedRows[cappedRows.length - 1]).toContain('~ still on the retry helper')
    expect(cappedRows.some(line => line.includes('~ …'))).toBe(false)

    // answer text never previews: it narrates shell output and ends in the finish JSON
    const textState = stateWith(items, {
      workerProgress: {
        w1: {
          kind: 'scout', phase: 'text', round: 2, steps: ['round 2'], roll: [{ kind: 'step', text: 'round 2' }],
          preview: { kind: 'text', text: '{"success": true, "summary": "found it"}' },
        },
      },
    })
    const textRows = textOf(buildLogLines(textState, 100, false, p))
    expect(textRows).toHaveLength(1 + 4 + 3)
    expect(textRows[0]).toContain('running · r2')
    expect(textRows.join('\n')).not.toContain('success')
    expect(textRows.some(line => line.includes('»'))).toBe(false)
    // the preview window stays reserved (empty) rather than collapsing the lane
    expect(textRows.slice(5)).toEqual([' │', ' │', ' │'])

    // a long roll never pushes the live preview off screen
    const longRoll = Array.from({ length: 12 }, (_, i) => ({ kind: 'step' as const, text: `entry ${i}` }))
    const longState = stateWith(items, {
      workerProgress: {
        w1: {
          kind: 'scout', phase: 'reasoning', round: 2, steps: [], roll: longRoll,
          preview: { kind: 'reasoning', text: 'still thinking about it' },
        },
      },
    })
    const windowed = textOf(buildLogLines(longState, 100, false, p))
    expect(windowed).toHaveLength(1 + 4 + 3)
    expect(windowed[7]).toContain('~ still thinking about it')
    // the expanded view keeps the same preview row at the bottom
    const expanded = textOf(buildLogLines(longState, 100, false, p, { tools: new Map([['w1', true]]) }))
    expect(expanded).toHaveLength(1 + 10 + 6)
    expect(expanded[16]).toContain('~ still thinking about it')
  })

  it('labels the preview with the worker prose, never the shell output the reasoning quotes', () => {
    const items: Item[] = [{ id: 1, kind: 'tool-call', callId: 'w1', name: 'scout', args: '{"question":"Why x"}', startedAt: 0 }]
    const failure = 'src/a.test.ts:12:1  expected 1 to be 2'
    // The model continues from the appended shell output, so its reasoning quotes it:
    // the label must stay on the prose and skip the fence, the indented stack, and the output-shaped lines.
    const quoted = stateWith(items, {
      workerProgress: {
        w1: {
          kind: 'scout', phase: 'reasoning', round: 3, steps: ['round 3', 'shell pnpm test'],
          roll: [{ kind: 'step', text: 'shell pnpm test' }, { kind: 'output', text: failure }],
          output: [failure],
          preview: {
            kind: 'reasoning',
            text: `Checking the failing test\n\n\`\`\`\n${failure}\n\`\`\`\n      at Object.<anonymous>\n$ pnpm test\n# failing\n| table |\n> quoted`,
          },
        },
      },
    })
    const quotedRows = textOf(buildLogLines(quoted, 110, false, p))
    const quotedLabel = quotedRows[quotedRows.length - 1] ?? ''
    expect(quotedLabel).toContain('~ Checking the failing test')
    expect(quotedLabel).not.toContain('expected 1 to be 2')
    expect(quotedLabel).not.toContain('pnpm test')
    expect(quotedLabel).not.toContain('Object.<anonymous>')

    // reasoning that only repeats the lane's shell output renders no preview row at all
    const echoed = stateWith(items, {
      workerProgress: {
        w1: {
          kind: 'scout', phase: 'reasoning', round: 3, steps: ['round 3'], roll: [{ kind: 'step', text: 'round 3' }],
          output: [failure],
          preview: { kind: 'reasoning', text: `The output shows ${failure}\n  indented tail` },
        },
      },
    })
    const echoedRows = textOf(buildLogLines(echoed, 110, false, p))
    expect(echoedRows).toHaveLength(1 + 4 + 3)
    expect(echoedRows.join('\n')).not.toContain('~')
    expect(echoedRows.join('\n')).not.toContain('expected 1 to be 2')
    // the reserved preview rows stay, so the lane's height is unchanged
    expect(echoedRows.slice(5)).toEqual([' │', ' │', ' │'])

    // an output row in the roll counts as retained output too, not just the current call's ring
    const rollOnly = stateWith(items, {
      workerProgress: {
        w1: {
          kind: 'scout', phase: 'reasoning', round: 3, steps: ['round 3'],
          roll: [{ kind: 'output', text: failure }],
          preview: { kind: 'reasoning', text: `${failure}\nnow reading the test file` },
        },
      },
    })
    expect(textOf(buildLogLines(rollOnly, 110, false, p)).at(-1)).toContain('~ now reading the test file')

    // the model's own title still wins even when everything under it is quoted output
    const titled = stateWith(items, {
      workerProgress: {
        w1: {
          kind: 'scout', phase: 'reasoning', round: 3, steps: ['round 3'], roll: [{ kind: 'step', text: 'round 3' }],
          output: [failure],
          preview: { kind: 'reasoning', text: `**Reading the failure**\n\`\`\`\n${failure}\n\`\`\`\n$ pnpm test` },
        },
      },
    })
    expect(textOf(buildLogLines(titled, 110, false, p)).at(-1)).toContain('~ Reading the failure')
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
    // Both lanes roll their live activity by default (tool steps and shell output, in
    // order) with the round shown once, in the header, instead of as its own row. Each
    // running lane keeps a fixed height: header + 4 activity rows + 3 preview rows.
    const rolling = textOf(buildLogLines(state, 110, false, p))
    expect(rolling).toHaveLength((1 + 4 + 3) * 2)
    expect(rolling[0]).toContain('scout(Locate x)')
    expect(rolling[0]).toContain('running · r3')
    expect(rolling[1]).toBe(' │')
    expect(rolling[2]).toContain('↳ shell rg x')
    expect(rolling[3]).toContain('$ src/a.ts:1:x')
    expect(rolling[4]).toContain('$ src/b.ts:2:x')
    expect(rolling.slice(5, 8)).toEqual([' │', ' │', ' │'])
    expect(rolling[8]).toContain('modify(Fix y)')
    expect(rolling[12]).toContain('↳ edit src/c.ts')
    expect(rolling.some(line => line.includes('round 3') && !line.includes('running'))).toBe(false)
    expect(rolling.some(line => line.includes('round 2') && !line.includes('running'))).toBe(false)
    // Clicking one lane folds just that lane to its header; the other keeps rolling.
    const clicked = textOf(buildLogLines(state, 110, false, p, { tools: new Map([['s1', false]]) }))
    expect(clicked).toHaveLength(1 + (1 + 4 + 3))
    expect(clicked[0]).toContain('scout(Locate x)')
    expect(clicked[1]).toContain('modify(Fix y)')
    expect(clicked[5]).toContain('↳ edit src/c.ts')
    expect(clicked.some(line => line.includes('src/a.ts:1:x'))).toBe(false)
    const open = textOf(buildLogLines(state, 110, false, p, { tools: new Map([['s1', true]]) }))
    expect(open.some(line => line.includes('↳ shell rg x'))).toBe(true)
    expect(open.some(line => line.includes('$ src/a.ts:1:x'))).toBe(true)
    expect(open.some(line => line.includes('$ src/b.ts:2:x'))).toBe(true)
  })
})

describe('btw cards', () => {
  it('renders live side-question steps and the finished summary', () => {
    const running = stateWith([
      { id: 1, kind: 'btw', btwId: 'btw-1', question: 'where is the parser?', status: 'running', steps: ['read src/parser.ts:1-40'], startedAt: 0 },
    ])
    const live = textOf(buildLogLines(running, 100, false, p)).join('\n')
    expect(live).toContain('◇ btw')
    expect(live).toContain('where is the parser?')
    expect(live).toContain('↳ read src/parser.ts:1-40')

    const done = stateWith([
      { id: 1, kind: 'btw', btwId: 'btw-1', question: 'where is the parser?', status: 'done', steps: [], startedAt: 0, output: 'success: true\nSummary: It lives in src/parser.ts.' },
    ])
    const finished = textOf(buildLogLines(done, 100, false, p)).join('\n')
    expect(finished).toContain('It lives in src/parser.ts.')
    expect(finished).not.toContain('success: true')
  })

  it('prints the body in normal color behind a pipe gutter', () => {
    const long = `success: true\nSummary: ${'the parser lives in src/parser.ts and reads the token stream, '.repeat(4)}end.`
    const done = stateWith([
      { id: 1, kind: 'btw', btwId: 'btw-1', question: 'where is the parser?', status: 'done', steps: [], startedAt: 0, output: long },
    ])
    const rows = buildLogLines(done, 80, false, p)
    const text = textOf(rows)
    const body = rows.slice(1)
    expect(body.length).toBeGreaterThan(1)
    // Every body row (wrapped continuations included) carries the card's pipe gutter.
    for (const line of text.slice(1)) expect(line.startsWith(' │ ')).toBe(true)
    // The answer prints in the normal color: nothing in the body is dim.
    expect(spansOf(body).some(span => span.dim === true)).toBe(false)
    expect(text.join('\n')).toContain('the parser lives in src/parser.ts')

    // The live steps read the same way: pipe gutter, normal color.
    const running = stateWith([
      { id: 1, kind: 'btw', btwId: 'btw-1', question: 'where is the parser?', status: 'running', steps: ['read src/parser.ts:1-40'], startedAt: 0 },
    ])
    const liveRows = buildLogLines(running, 80, false, p)
    const liveBody = liveRows.slice(1)
    for (const line of textOf(liveBody)) expect(line.startsWith(' │ ')).toBe(true)
    expect(spansOf(liveBody).some(span => span.dim === true)).toBe(false)
    expect(textOf(liveBody).join('\n')).toContain('↳ read src/parser.ts:1-40')
  })

  it('marks a cancelled side question without a failure summary', () => {
    const cancelled = stateWith([
      { id: 1, kind: 'btw', btwId: 'btw-1', question: 'where is the parser?', status: 'cancelled', steps: [], startedAt: 0, durationMs: 1200 },
    ])
    const lines = textOf(buildLogLines(cancelled, 100, false, p)).join('\n')
    expect(lines).toContain('◇ btw')
    expect(lines).toContain('cancelled')
    expect(lines).not.toContain('failed')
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
})
