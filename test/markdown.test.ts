import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { afterAll, describe, expect, it, vi } from 'vitest'
import {
  inlineSpans, markdownLines, resolveFileHref, splitStreamingMarkdown, streamingMarkdownLines,
} from '../src/ui/markdown.js'
import { assistantReplyText } from '../src/core/copy.js'
import {
  cellWidth, inlineSpans as linesInlineSpans, markdownLines as linesMarkdownLines, mergeSpans, plain,
  streamingLines, wrapSpans, type RenderedLine, type Span,
} from '../src/ui/lines.js'
import { BRANCH } from '../src/ui/theme.js'
import { selectionText } from '../src/ui/selection.js'
import type { SessionState } from '../src/ui/controller.js'

function textOf(rows: RenderedLine[]): string[] {
  return rows.map(row => plain(row.spans))
}

function joined(spans: Span[]): string {
  return spans.map(span => span.text).join('')
}

/** The first span whose text contains `needle`, for style assertions. */
function spanWith(spans: Span[], needle: string): Span | undefined {
  return spans.find(span => span.text.includes(needle))
}

/** Every rendered row is one screen row: no embedded newline, never wider than the terminal. */
function expectRowsFit(rows: RenderedLine[], width: number): void {
  for (const row of rows) {
    const text = plain(row.spans)
    expect(text.includes('\n'), `row carries a newline: ${JSON.stringify(text)}`).toBe(false)
    expect(cellWidth(text), `row is wider than ${width}: ${JSON.stringify(text)}`).toBeLessThanOrEqual(width)
    if (row.decor !== undefined) expect(row.decor).toBeLessThanOrEqual(cellWidth(text))
  }
}

/** Select one whole row (as a drag would) and return what lands on the clipboard. */
function copyRow(rows: RenderedLine[], index: number): string | undefined {
  const text = plain(rows[index]?.spans ?? [])
  return selectionText(rows, {
    start: { row: index, col: 0 },
    end: { row: index, col: cellWidth(text) - 1 },
    endBoundary: false,
  })
}

/** Index of a code block's closing `└────` border row, or -1 when the block carries none. */
function rowsIndexOfFooter(rows: RenderedLine[]): number {
  return rows.findIndex(row => plain(row.spans).startsWith('└'))
}

describe('inline markdown (marked-powered)', () => {
  it('styles strong, emphasis, strikethrough and code in both delimiter forms', () => {
    expect(inlineSpans('**bold**')).toEqual([{ text: 'bold', bold: true }])
    expect(inlineSpans('__bold__')).toEqual([{ text: 'bold', bold: true }])
    expect(inlineSpans('*italic*')).toEqual([{ text: 'italic', italic: true }])
    expect(inlineSpans('_italic_')).toEqual([{ text: 'italic', italic: true }])
    expect(inlineSpans('***both***')).toEqual([{ text: 'both', bold: true, italic: true }])
    expect(inlineSpans('`code`')).toEqual([{ text: 'code', color: 'code' }])
    expect(inlineSpans('``code with ` backtick``')).toEqual([{ text: 'code with ` backtick', color: 'code' }])
    expect(inlineSpans('~~gone~~')).toEqual([{ text: 'gone', strikethrough: true }])
  })

  it('leaves single tildes, escaped delimiters and flanking rules literal', () => {
    // marked's `del` pairs only double tildes: `~100` is approximate, not struck through.
    expect(inlineSpans('~100 and ~200')).toEqual([{ text: '~100 and ~200' }])
    const escaped = inlineSpans('\\*not italic\\*')
    expect(joined(escaped)).toBe('*not italic*')
    expect(escaped.some(span => span.italic === true)).toBe(false)
    // CommonMark flanking rules: intraword underscores and spaced asterisks are text.
    for (const source of ['foo_bar_baz', '2 * 3 * 4']) {
      const spans = inlineSpans(source)
      expect(joined(spans)).toBe(source)
      expect(spans.some(span => span.italic === true || span.bold === true)).toBe(false)
    }
  })

  it('composes nested inline styles and link labels', () => {
    const boldCode = inlineSpans('**`bold code`**')
    expect(boldCode).toEqual([{ text: 'bold code', bold: true, color: 'code' }])

    const nested = inlineSpans('**bold *and italic***')
    expect(spanWith(nested, 'bold ')).toMatchObject({ bold: true })
    expect(spanWith(nested, 'and italic')).toMatchObject({ bold: true, italic: true })

    const codeLink = inlineSpans('[`code link`](https://example.com)')
    expect(codeLink[0]).toMatchObject({ text: 'code link', color: 'code', underline: true })
    expect(codeLink[codeLink.length - 1]).toEqual({ text: ' (https://example.com)', dim: true })
  })

  it('renders links with a dim target suffix unless the label already is the target', () => {
    const named = inlineSpans('[docs](https://x)')
    // The label carries the target structurally (Wave 1C); the suffix stays plain dim text.
    // `safeHref` canonicalizes through `URL`, so a bare origin gains its root slash.
    expect(named[0]).toEqual({ text: 'docs', color: 'accent', underline: true, href: 'https://x/' })
    expect(named[1]).toEqual({ text: ' (https://x)', dim: true })

    // A bare URL and an angle-bracket autolink both already are their own target: no suffix.
    for (const source of ['https://example.com/path', '<https://example.com>']) {
      const autolink = inlineSpans(source)
      expect(joined(autolink)).toBe(source.replace(/^<|>$/g, ''))
      expect(joined(autolink)).not.toMatch(/\(https?:/)
      expect(autolink[0]).toMatchObject({ color: 'accent', underline: true })
    }
  })

  it('renders images as a dim placeholder', () => {
    expect(inlineSpans('![alt](img.png)')).toEqual([{ text: '[image: alt]', dim: true }])
  })

  it('closes CJK-adjacent strong emphasis but keeps ASCII unspaced labels literal', () => {
    const cjk = inlineSpans('**标签：**中文')
    expect(cjk[0]).toEqual({ text: '标签：', bold: true })
    expect(joined(cjk)).toBe('标签：中文')
    // GitHub leaves `**note:**see` literal (no space after the punctuation): so do we.
    const ascii = inlineSpans('**note:**see')
    expect(joined(ascii)).toBe('**note:**see')
    expect(ascii.some(span => span.bold === true)).toBe(false)
  })

  it('keeps raw inline HTML visible instead of dropping it', () => {
    expect(joined(inlineSpans('use <T> generic'))).toBe('use <T> generic')
  })

  it('keeps strikethrough separate from its neighbours when merged', () => {
    const merged = mergeSpans([{ text: 'a', strikethrough: true }, { text: 'b', strikethrough: true }, { text: 'c' }])
    expect(merged).toEqual([{ text: 'ab', strikethrough: true }, { text: 'c' }])
    expect(mergeSpans([{ text: 'a', strikethrough: true }, { text: 'b' }])).toHaveLength(2)
  })
})

describe('HTML entities', () => {
  it('never leaks marked-escaped entities into terminal text', () => {
    expect(joined(inlineSpans('a < b && c > d'))).toBe('a < b && c > d')
    const rows = markdownLines('"quoted" & `x < y && z > 0`', 60)
    const text = textOf(rows).join('\n')
    expect(text).toContain('"quoted" &')
    expect(text).toContain('x < y && z > 0')
    expect(text).not.toContain('&lt;')
    expect(text).not.toContain('&gt;')
    expect(text).not.toContain('&amp;')
    expect(text).not.toContain('&quot;')
    // The code span keeps its styling after decoding.
    expect(spanWith(rows.flatMap(row => row.spans), 'x < y && z > 0')).toMatchObject({ color: 'code' })
  })

  it('decodes character references the model wrote literally, named and numeric', () => {
    expect(joined(inlineSpans('a &lt; b &amp;&amp; c &gt; d &quot;q&quot; &apos;s&apos;'))).toBe('a < b && c > d "q" \'s\'')
    expect(joined(inlineSpans('&#65;&#x42;&#67;'))).toBe('ABC')
    // An unknown name is left alone rather than mangled.
    expect(joined(inlineSpans('&notanentity;'))).toBe('&notanentity;')
  })
})

describe('headings', () => {
  it('renders heading text with its inline styles, level one in bold italic underline', () => {
    const rows = markdownLines('# Heading `code` *it*', 40)
    expect(textOf(rows)).toEqual(['Heading code it'])
    const spans = rows[0]?.spans ?? []
    expect(spans.every(span => span.bold === true)).toBe(true)
    expect(spans.every(span => span.italic === true && span.underline === true)).toBe(true)
    expect(spanWith(spans, 'code')).toMatchObject({ color: 'code' })
    expect(spanWith(spans, 'it')?.italic).toBe(true)
  })

  it('keeps deeper headings bold only and wraps long ones', () => {
    const rows = markdownLines('### Sub `x`', 40)
    expect(textOf(rows)).toEqual(['Sub x'])
    expect(rows[0]?.spans.every(span => span.bold === true)).toBe(true)
    expect(rows[0]?.spans.some(span => span.italic === true || span.underline === true)).toBe(false)
    const long = markdownLines(`# ${'word '.repeat(12).trim()}`, 20)
    expect(long.length).toBeGreaterThan(1)
    expectRowsFit(long, 20)
  })
})

describe('blockquotes', () => {
  it('rails quoted prose with a ▎ bar, italic text and inline styles kept', () => {
    const rows = markdownLines('> quoted **bold** and `code`', 60)
    expect(textOf(rows)).toEqual(['▎ quoted bold and code'])
    expect(rows[0]?.decor).toBe(2)
    expect(rows[0]?.spans[0]).toEqual({ text: '▎ ', color: 'rule' })
    const spans = rows[0]?.spans ?? []
    expect(spanWith(spans, 'quoted')).toMatchObject({ italic: true })
    expect(spanWith(spans, 'bold')).toMatchObject({ bold: true, italic: true })
    expect(spanWith(spans, 'code')).toMatchObject({ color: 'code' })
    expect(spanWith(spans, 'code')?.italic).toBe(true)
  })

  it('nests quote bars and dims the deeper level', () => {
    const rows = markdownLines('> outer\n>> inner', 60)
    expect(textOf(rows)).toEqual(['▎ outer', '▎ ▎ inner'])
    expect(rows[0]?.decor).toBe(2)
    expect(rows[1]?.decor).toBe(4)
    expect(rows[1]?.spans[0]).toEqual({ text: '▎ ', color: 'rule' })
    expect(rows[1]?.spans[1]).toMatchObject({ text: '▎ ', color: 'rule', dim: true })
  })

  it('keeps the quote bar out of a drag-copy', () => {
    const rows = markdownLines('> quoted **bold** and `code`', 60)
    expect(copyRow(rows, 0)).toBe('quoted bold and code')
  })
})

describe('lists', () => {
  it('bullets nested unordered lists with a hanging indent that stays decoration', () => {
    const rows = markdownLines('- one\n- two\n  - nested\n    - deeper', 40)
    expect(textOf(rows)).toEqual(['- one', '- two', '  - nested', '    - deeper'])
    expect(rows.map(row => row.decor)).toEqual([2, 2, 4, 6])
    expect(copyRow(rows, 0)).toBe('one')
    expectRowsFit(rows, 40)
  })

  it('numbers ordered lists from the list start', () => {
    expect(textOf(markdownLines('3. three\n4. four', 40))).toEqual(['3. three', '4. four'])
    expect(textOf(markdownLines('1. one\n2. two', 40))).toEqual(['1. one', '2. two'])
  })

  it('renders GFM task lists with ☐ / ☑ and colours the checked mark', () => {
    const rows = markdownLines('- [ ] todo\n- [x] done', 40)
    expect(textOf(rows)).toEqual(['☐ todo', '☑ done'])
    const todo = rows[0]?.spans ?? []
    const done = rows[1]?.spans ?? []
    expect(todo.some(span => span.color === 'ok')).toBe(false)
    expect(done.find(span => span.text.includes('☑'))?.color).toBe('ok')
    expect(rows.map(row => row.decor)).toEqual([2, 2])
  })

  it('hangs wrapped item text off the marker with softWrap on the continuations', () => {
    const rows = markdownLines(`- ${'supercalifragilistic '.repeat(3).trim()}`, 20)
    expect(rows.length).toBeGreaterThan(1)
    expect(textOf(rows)[0]?.startsWith('- ')).toBe(true)
    for (const row of rows.slice(1)) {
      expect(plain(row.spans).startsWith('  ')).toBe(true)
      expect(row.decor).toBe(2)
      expect(row.softWrap).toBe(true)
    }
    expectRowsFit(rows, 20)
  })

  it('keeps inline styles inside a list item and marks the bullet decoration', () => {
    const rows = markdownLines('- a **bold** `code`', 40)
    expect(textOf(rows)).toEqual(['- a bold code'])
    expect(rows[0]?.decor).toBe(2)
    expect(spanWith(rows[0]?.spans ?? [], 'bold')).toMatchObject({ bold: true })
    expect(spanWith(rows[0]?.spans ?? [], 'code')).toMatchObject({ color: 'code' })
  })
})

describe('tables', () => {
  it('keeps the aligned column layout and renders inline styles inside cells', () => {
    const table = [
      '| Name | Count | Note |',
      '| :--- | ---: | --- |',
      '| `x | y` | **1** | *one* |',
    ].join('\n')
    const rows = markdownLines(table, 60)
    expectRowsFit(rows, 60)
    const lines = textOf(rows)
    expect(lines[0]).toContain(' │ ')
    expect(spanWith(rows[0]?.spans ?? [], 'Name')?.bold).toBe(true)
    expect(lines[1]).toMatch(/^─+┼─+┼─+$/)
    // A pipe inside inline code stays in its cell (GFM's tokenizer would split it there).
    expect(spanWith(rows[2]?.spans ?? [], 'x')).toMatchObject({ color: 'code' })
    expect(lines[2]).toContain('x | y')
    expect(spanWith(rows[2]?.spans ?? [], '1')).toMatchObject({ bold: true })
    expect(spanWith(rows[2]?.spans ?? [], 'one')).toMatchObject({ italic: true })
    expect((lines[2]?.match(/│/g) ?? []).length).toBe(2)
  })

  it('separates consecutive body rows with a rule aligned to the columns (v0.5.4)', () => {
    const table = [
      '| Name | Notes |',
      '| --- | --- |',
      '| alpha | first body row with a note long enough to wrap |',
      '| beta | second row |',
      '| gamma | third row |',
    ].join('\n')
    const rows = markdownLines(table, 40)
    expectRowsFit(rows, 40)
    const lines = textOf(rows)
    const isRule = (line: string | undefined): boolean => /^─+┼─+$/.test(line ?? '')
    // The header rule and one rule between each pair of consecutive body rows, but none
    // after the final row (the table has no bottom frame).
    const ruleRows = rows.filter(row => isRule(plain(row.spans)))
    expect(ruleRows).toHaveLength(3)
    expect(isRule(lines[1])).toBe(true)
    expect(isRule(lines.at(-1))).toBe(false)
    for (const rule of ruleRows) {
      const text = plain(rule.spans)
      // Same glyphs and width as the header divider; the whole row is decoration.
      expect(text).toBe(plain(rows[1]!.spans))
      expect(cellWidth(text)).toBe(cellWidth(plain(rows[0]!.spans)))
      expect(rule.spans).toEqual([{ text, color: 'rule' }])
      expect(rule.decor).toBe(cellWidth(text))
      // A copy over the rule yields nothing: every cell of the row is decoration.
      const index = rows.indexOf(rule)
      expect(copyRow(rows, index)).toBeUndefined()
    }
    // The rules partition the body into one contiguous block per logical row: the wrapped
    // first row keeps every one of its physical rows together, with no rule inside it.
    const ruleIndexes = rows.map((row, index) => (isRule(plain(row.spans)) ? index : -1)).filter(index => index >= 0)
    const blockBetween = (from: number, to: number | undefined): string[] =>
      rows.slice(from, to).map(row => plain(row.spans))
    const alpha = blockBetween(ruleIndexes[0]! + 1, ruleIndexes[1])
    const beta = blockBetween(ruleIndexes[1]! + 1, ruleIndexes[2])
    const gamma = blockBetween(ruleIndexes[2]! + 1, undefined)
    expect(alpha.length).toBeGreaterThan(1)
    expect(alpha.some(line => line.includes('alpha'))).toBe(true)
    expect(beta).toHaveLength(1)
    expect(beta[0]).toContain('beta')
    expect(gamma).toHaveLength(1)
    expect(gamma[0]).toContain('gamma')
  })

  it('keeps the table rules and the 1-row invariant across narrow and wide terminals (v0.5.4)', () => {
    const table = [
      '| Name | Notes |',
      '| --- | --- |',
      '| alpha | a fairly long note that wraps |',
      '| beta | short |',
    ].join('\n')
    for (const width of [4, 8, 12, 20, 30, 60, 120]) {
      const rows = markdownLines(table, width)
      expectRowsFit(rows, width)
      for (const row of rows) {
        const text = plain(row.spans)
        // Every separator (table rule or vertical-fallback rule) is full-row decoration.
        if (/^[─┼]+$/.test(text)) expect(row.decor).toBe(cellWidth(text))
      }
    }
  })

  it('falls back to a vertical Header: value list when the columns do not fit', () => {
    const table = [
      '| Name | Count | Note | Owner |',
      '| --- | --- | --- | --- |',
      '| alpha | 1 | first note | ada |',
      '| beta | 22 | a fairly long note that has to wrap cleanly | bob |',
    ].join('\n')
    const rows = markdownLines(table, 22)
    const lines = textOf(rows)
    expectRowsFit(rows, 22)
    expect(lines.some(line => line.includes('|'))).toBe(false)
    expect(lines.some(line => line.startsWith('Name: '))).toBe(true)
    const label = rows.find(row => plain(row.spans).startsWith('Note: '))
    expect(label?.spans[0]).toMatchObject({ text: 'Note: ', bold: true })
    const rule = rows.find(row => plain(row.spans).startsWith('─'))
    expect(rule?.spans.every(span => span.color === 'rule' && span.dim === true)).toBe(true)
  })
})

describe('code blocks, rules, raw HTML and spacing', () => {
  it('keeps the open-right code frame, the │ rail and the plaintext colour', () => {
    const typed = markdownLines('```ts\nlet a = 1\n\nlet b = 2\n```', 40)
    expect(textOf(typed)[0]?.startsWith('┌─ ts ')).toBe(true)
    expect(typed[0]?.decor).toBe(40)
    // The code rows sit between the header and the closing border.
    expect(textOf(typed).slice(1, -1)).toEqual(['│ let a = 1', '│ ', '│ let b = 2'])
    expect(typed.slice(1, -1).every(row => row.decor === 2)).toBe(true)
    expect(typed.slice(1, -1).some(span => (span.spans ?? []).some(part => part.color === 'code'))).toBe(false)
    // The closing border matches the header: `└` plus the rule across the same span.
    expect(textOf(typed).at(-1)).toBe(`└${'─'.repeat(39)}`)
    expect(typed.at(-1)?.decor).toBe(40)
    expect(typed.at(-1)?.spans).toEqual([{ text: `└${'─'.repeat(39)}`, color: 'rule', dim: true }])
    expectRowsFit(typed, 40)

    const plainFence = markdownLines('```\nplain text\n```', 30)
    expect(textOf(plainFence)[0]?.startsWith('┌─ code ')).toBe(true)
    expect(spanWith(plainFence[1]?.spans ?? [], 'plain')).toMatchObject({ color: 'code' })

    const narrow = markdownLines('```ts\nconst x = 1\n```', 12)
    expect(textOf(narrow).some(line => line.includes('┌─') || line.startsWith('│ ') || line.startsWith('└'))).toBe(false)
    expect(textOf(narrow).join(' ')).toContain('const')
    expectRowsFit(narrow, 12)
  })

  it('keeps the code rail out of a drag-copy', () => {
    const rows = markdownLines('```ts\nconst x = 1\n```', 60)
    expect(copyRow(rows, 1)).toBe('const x = 1')
    // The closing border is full-row decoration too, so a copy over it yields nothing.
    expect(copyRow(rows, rows.length - 1)).toBeUndefined()
  })

  it('closes a framed code block with a bottom border matching the header (v0.5.4)', () => {
    const rows = markdownLines('```ts\nconst x = 1\n```', 60)
    const lines = textOf(rows)
    expect(lines[0]?.startsWith('┌─ ts ')).toBe(true)
    expect(lines.at(-1)).toBe(`└${'─'.repeat(59)}`)
    // Both borders span the same width and carry the same dim rule style as decoration.
    expect(cellWidth(lines.at(-1) ?? '')).toBe(cellWidth(lines[0] ?? ''))
    expect(rows.at(-1)?.spans).toEqual([{ text: `└${'─'.repeat(59)}`, color: 'rule', dim: true }])
    expect(rows.at(-1)?.decor).toBe(60)
    expectRowsFit(rows, 60)

    // A wide terminal stops both borders at the frame's 64-cell cap, still matching.
    const wide = textOf(markdownLines('```ts\nconst x = 1\n```', 120))
    expect(cellWidth(wide[0] ?? '')).toBe(64)
    expect(cellWidth(wide.at(-1) ?? '')).toBe(64)
    expect(wide.at(-1)?.startsWith('└')).toBe(true)

    // An indented code block is framed the same way and closes the same way.
    const indented = textOf(markdownLines('    let indented = 1', 40))
    expect(indented[0]?.startsWith('┌─ code ')).toBe(true)
    expect(indented.at(-1)).toBe(`└${'─'.repeat(39)}`)

    // Narrow terminals open no frame, so none closes; the 1-row invariant holds at every
    // width from 4 to 120, and a framed block's border is always its last row.
    for (let width = 4; width <= 120; width += 1) {
      const swept = markdownLines('```ts\nconst value = someFunction(alpha, beta, gamma, delta)\n```', width)
      expectRowsFit(swept, width)
      const footer = rowsIndexOfFooter(swept)
      if (width >= 16) {
        expect(footer).toBe(swept.length - 1)
        expect(cellWidth(textOf(swept)[footer] ?? '')).toBe(Math.min(width, 64))
      } else {
        expect(footer).toBe(-1)
      }
    }
  })

  it('waits for the closing fence before drawing the bottom border while streaming (v0.5.4)', () => {
    const open = textOf(streamingMarkdownLines('```ts\nconst x = 1', 60))
    expect(open.some(line => line.includes('┌─ ts'))).toBe(true)
    expect(open.some(line => line.includes('└'))).toBe(false)
    // The fence closes: the border appears under the code, still after its last row.
    const closed = textOf(streamingMarkdownLines('```ts\nconst x = 1\n```', 60))
    expect(closed.at(-1)).toBe(`└${'─'.repeat(59)}`)
    // A closed fence followed by prose keeps its border; the prose renders untouched.
    const mixed = textOf(streamingMarkdownLines('```ts\nconst x = 1\n```\n\n**after**', 60))
    expect(mixed.some(line => line === `└${'─'.repeat(59)}`)).toBe(true)
    expect(mixed.some(line => line.includes('after'))).toBe(true)
  })

  it('leaves /copy code raw extraction untouched by the closing border (v0.5.4)', () => {
    const reply = 'Intro\n\n```ts\nconst x = 1\nlet y = 2\n```'
    const rows = textOf(markdownLines(reply, 60))
    expect(rows.some(line => line.startsWith('┌─ ts '))).toBe(true)
    expect(rows.at(-1)).toBe(`└${'─'.repeat(59)}`)
    // `/copy code` reads the reply text itself, so the border glyphs never reach it.
    const resolved = assistantReplyText([{ kind: 'assistant', text: reply }], 'code')
    expect(resolved).toMatchObject({ ok: true, text: 'const x = 1\nlet y = 2' })
  })

  it('draws a horizontal rule in the rule colour, capped at 24 cells', () => {
    const rows = markdownLines('before\n\n---\n\nafter', 60)
    expect(textOf(rows)).toEqual(['before', '', '─'.repeat(24), '', 'after'])
    const rule = rows[2]
    expect(rule?.spans).toEqual([{ text: '─'.repeat(24), color: 'rule' }])
    expect(rule?.decor).toBe(24)
    const narrow = markdownLines('---', 8)
    expect(textOf(narrow)).toEqual(['────────'])
    expectRowsFit(narrow, 8)
  })

  it('shows raw HTML blocks as text and drops link reference definitions', () => {
    const html = markdownLines('<div class="x">\nhello\n</div>', 40)
    expect(textOf(html)).toEqual(['<div class="x">', 'hello', '</div>'])
    const defs = markdownLines('[ref]: https://example.com\n\nsee [ref]', 60)
    expect(textOf(defs).some(line => line.includes('[ref]:'))).toBe(false)
    expect(textOf(defs).join(' ')).toContain('see ref')
  })

  it('honours hard breaks, trims edge blank rows and returns [] for empty text', () => {
    expect(textOf(markdownLines('line one  \nline two', 40))).toEqual(['line one', 'line two'])
    expect(textOf(markdownLines('\n\nfoo\n\n', 40))).toEqual(['foo'])
    expect(markdownLines('', 40)).toEqual([])
    expect(markdownLines('   \n  ', 40)).toEqual([])
  })
})

describe('plain fast path and the bounded lexer cache', () => {
  it('renders plain prose without touching the parser and wraps it the same way', () => {
    const rows = markdownLines('just a plain sentence', 40)
    expect(textOf(rows)).toEqual(['just a plain sentence'])
    expect(rows[0]?.softWrap).toBeUndefined()
    // The same call twice is stable (second one is a cache hit or the fast path again).
    expect(markdownLines('just a plain sentence', 40)).toEqual(rows)
  })

  it('sends + bullets, bare autolinks and === setext headings to the parser', () => {
    // `+` opens a bullet list: the fast path used to leave it literal.
    expect(textOf(markdownLines('+ item', 40))).toEqual(['- item'])
    // `:` turns a bare URL into an autolink, without repeating the target as a suffix.
    const link = markdownLines('see https://example.com now', 60)
    const linkSpans = link.flatMap(row => row.spans)
    expect(linkSpans.some(span => span.color === 'accent' && span.text.includes('https://example.com'))).toBe(true)
    expect(linkSpans.some(span => span.text.includes('(https://example.com)'))).toBe(false)
    // `=` underlines a setext heading, so the line above it is styled as one.
    const setext = markdownLines('Title\n===', 40)
    expect(textOf(setext)).toEqual(['Title'])
    expect(setext[0]?.spans.every(span => span.bold === true)).toBe(true)
  })

  it('still renders a source larger than the cache ceiling', () => {
    const big = 'x'.repeat(21_000)
    const rows = markdownLines(big, 40)
    expect(rows.length).toBeGreaterThan(1)
    expectRowsFit(rows, 40)
    expect(joined(rows.flatMap(row => row.spans))).toBe(big)
  })
})

describe('row invariants on complex markdown', () => {
  const document = [
    '# Heading `code` *italic* **bold** ~~strike~~ 标签：**粗体：**中文',
    '',
    'A paragraph with a [link](https://example.com), an autolink https://auto.example.com/path,',
    'a hard break  ',
    'and an entity: a < b && c > d &amp; "quoted".',
    '',
    '> quoted **bold** with `code`',
    '> second quoted line',
    '>> nested quote',
    '',
    '- first item with a rather long sentence that must wrap across several rows cleanly',
    '  - nested item',
    '    - deeper `code` item',
    '  - a second nested item that is also long enough to wrap at narrow widths',
    '- [ ] open task',
    '- [x] done task',
    '',
    '7. seven',
    '8. eight',
    '',
    '```ts',
    'const value = someFunction(alpha, beta, gamma, delta, epsilon, zeta)',
    '',
    'let tail = 1',
    '```',
    '',
    '| Name | Count | Note | Owner |',
    '| :--- | ---: | --- | --- |',
    '| `x | y` | 1 | a fairly long note that has to wrap cleanly | ada |',
    '| beta | 22 | *italic* **bold** | bob |',
    '',
    '---',
    '',
    '<div class="x">',
    'raw html block',
    '</div>',
    '',
    '![alt](img.png) and ``code with ` tick`` and ~~struck~~ text.',
  ].join('\n')

  for (const width of [20, 40, 80]) {
    it(`keeps every row one screen row at width ${width}`, () => {
      const rows = markdownLines(document, width)
      expect(rows.length).toBeGreaterThan(10)
      expectRowsFit(rows, width)
      // No span anywhere carries an embedded newline (the fullscreen invariant).
      for (const row of rows) {
        for (const span of row.spans) expect(span.text.includes('\n')).toBe(false)
      }
    })
  }

  it('survives pathological nesting without overflowing the viewport', () => {
    const deep = `${'>'.repeat(30)} deep quote text`
    const rows = markdownLines(deep, 20)
    expectRowsFit(rows, 20)
    const long = markdownLines('```ts\n' + 'x'.repeat(200) + '\n```', 24)
    expectRowsFit(long, 24)
  })
})

describe('streaming markdown (Part 1 B)', () => {
  function streamState(text: string): SessionState {
    return {
      sessionId: 's', profile: 'flare', dshProfile: 'flare', cwd: '/tmp', title: '',
      route: { provider: 'flare', model: 'local-model' }, status: 'running', inFlight: true, switching: false, items: [],
      live: { reasoning: '', text, tools: {} }, hint: '', thinking: 'titles', bridgeMethods: [],
      streamChars: 0, stopping: false,
    }
  }

  it('renders inline styles while the answer is still streaming', () => {
    const rows = streamingLines(streamState('**bold** and *italic* and `code`'), 60)
    const text = plain(rows[0]?.spans ?? [])
    expect(text).toContain('bold and italic and code')
    expect(text).not.toContain('*')
    expect(text).not.toContain('`')
    const spans = rows[0]?.spans ?? []
    expect(spanWith(spans, 'bold')).toMatchObject({ bold: true })
    expect(spanWith(spans, 'italic')).toMatchObject({ italic: true })
    expect(spanWith(spans, 'code')).toMatchObject({ color: 'code' })
    // The branch gutter is our own lead, not part of the markdown.
    expect(rows[0]?.decor).toBe(cellWidth(BRANCH))
  })

  it('renders a heading with its styles while streaming', () => {
    const rows = streamingLines(streamState('# Streaming title'), 60)
    expect(plain(rows[0]?.spans ?? '')).toContain('Streaming title')
    expect(plain(rows[0]?.spans ?? '')).not.toContain('#')
    expect(spanWith(rows[0]?.spans ?? [], 'Streaming title')).toMatchObject({ bold: true, italic: true, underline: true })
  })

  it('frames an unclosed code fence while streaming and keeps the rail out of a copy', () => {
    const rows = streamingLines(streamState('```ts\nconst x = 1'), 60)
    const texts = textOf(rows)
    expect(texts.some(line => line.includes('┌─ ts'))).toBe(true)
    const codeRow = rows.find(row => plain(row.spans).includes('const x = 1'))
    expect(codeRow).toBeDefined()
    expect(plain(codeRow?.spans ?? '')).toContain('│ const x = 1')
    // Gutter + `│ ` rail are decoration: a drag over the row copies the code alone.
    expect(codeRow?.decor).toBe(cellWidth(BRANCH) + 2)
    const index = rows.indexOf(codeRow as RenderedLine)
    expect(copyRow(rows, index)).toBe('const x = 1')
  })

  it('does not split a fence at an internal blank line', () => {
    const source = '```\nline one\n\nline two'
    expect(splitStreamingMarkdown(source)).toEqual({ prefix: '', tail: source })
    const texts = textOf(streamingLines(streamState(source), 60))
    // Every body row still carries the rail — the blank line inside the fence is code, not a split.
    expect(texts.some(line => line.includes('│ line one'))).toBe(true)
    expect(texts.some(line => line.includes('│ line two'))).toBe(true)
    expect(texts.some(line => /^ ├─ *$/.test(line) || /^ │  *$/.test(line))).toBe(false)
  })

  it('splits a settled prefix from the growing tail at a blank line outside a fence', () => {
    expect(splitStreamingMarkdown('first paragraph\n\nsecond paragraph')).toEqual({
      prefix: 'first paragraph',
      tail: 'second paragraph',
    })
    // Indented continuations and quote chains stay whole.
    expect(splitStreamingMarkdown('- item\n\n  continued')).toEqual({ prefix: '', tail: '- item\n\n  continued' })
    expect(splitStreamingMarkdown('> one\n\n> two')).toEqual({ prefix: '', tail: '> one\n\n> two' })
    // A closed fence ends the block: the next blank line is a safe boundary again.
    expect(splitStreamingMarkdown('```\ncode\n```\n\n**after**')).toEqual({
      prefix: '```\ncode\n```',
      tail: '**after**',
    })
  })

  it('keeps the blank row a one-shot render would have between the prefix and the tail', () => {
    const rows = streamingLines(streamState('**first** paragraph\n\n*second* paragraph'), 60)
    expect(rows.length).toBe(3)
    expect(plain(rows[1]?.spans ?? '').trim()).toBe('│')
    expect(spanWith(rows[0]?.spans ?? [], 'first')).toMatchObject({ bold: true })
    expect(spanWith(rows[2]?.spans ?? [], 'second')).toMatchObject({ italic: true })
    expect(rows[2]?.decor).toBe(cellWidth(' │  '))
  })

  it('matches the committed render of the completed part of an answer', () => {
    const document = [
      '# Heading',
      '',
      'A **bold** paragraph with `code`.',
      '',
      '- item a',
      '- item b ',
      '',
      'trailing paragraph being written',
    ].join('\n')
    // What the transcript will show once this text commits.
    const committed = textOf(markdownLines(document, 60))
    const streamed = textOf(streamingMarkdownLines(document, 60))
    expect(streamed).toEqual(committed)
  })

  it('keeps the fullscreen row invariant while streaming at every width', () => {
    const partial = [
      '# Title with `code` and *emphasis* in it',
      '',
      'A paragraph with a [link](https://example.com/very/long/target) that wraps hard.',
      '',
      '> quoted **bold** text',
      '',
      '| Name | Value |',
      '| --- | --- |',
      '| `a | b` | 1 |',
      '',
      '```ts',
      'const value = someFunction(alpha, beta, gamma, delta, epsilon, zeta)',
    ].join('\n')
    for (const width of [20, 40, 80]) {
      // `streamingLines` widens anything under 24 columns, so check the body renderer directly
      // at the narrow size and the wired-up gutter rows at the column counts the terminal gives.
      expectRowsFit(streamingMarkdownLines(partial, width), width)
      const rows = streamingLines(streamState(partial), Math.max(24, width))
      expectRowsFit(rows, Math.max(24, width))
      for (const row of rows) for (const span of row.spans) expect(span.text.includes('\n')).toBe(false)
      // Still a growing tail: nothing was dropped by the split (the code line wraps to `width`).
      expect(textOf(rows).join('\n')).toContain('const value = some')
    }
  })
})

describe('entities and code spans (Wave B1)', () => {
  it('never decodes a control-character reference into a live escape', () => {
    const evil = '&#x1b;]8;;https://evil.example\x07click&#x1b;]8;;\x07'
    for (const width of [40, 100]) {
      const rows = markdownLines(evil, width)
      expect(textOf(rows).join('')).not.toContain('\x1b')
      expectRowsFit(rows, width)
    }
    // The reference stays literal text rather than turning into an ESC byte.
    expect(joined(inlineSpans('&#x1b;]8;;x'))).toContain('&#x1b;')
    expect(joined(inlineSpans('&#27;'))).toBe('&#27;')
    expect(joined(inlineSpans('&#x9b;'))).toBe('&#x9b;')
    expect(joined(inlineSpans('&#0;'))).toBe('&#0;')
  })

  it('keeps a code span verbatim instead of entity-decoding it', () => {
    expect(joined(inlineSpans('`&lt;div&gt;`'))).toBe('&lt;div&gt;')
    expect(joined(inlineSpans('`a < b & c`'))).toBe('a < b & c')
    // Outside a code span the same references still decode.
    expect(joined(inlineSpans('&lt;div&gt;'))).toBe('<div>')
  })

  it('keeps character references inside fenced code and inline code verbatim', () => {
    // Entity shielding is no longer applied to the raw source before lexing, so a fence's
    // content reaches the renderer exactly as the model wrote it.
    const fenced = markdownLines('```\n<p>a&#10;b</p>\n```', 60)
    const fencedText = textOf(fenced).join('\n')
    expect(fencedText).toContain('<p>a&#10;b</p>')
    expect(fencedText).not.toContain('&amp;#10;')
    expectRowsFit(fenced, 60)

    // The same inside a code span, inline and inside a paragraph.
    expect(joined(inlineSpans('`&#9;`'))).toBe('&#9;')
    expect(joined(inlineSpans('`<p>a&#10;b</p>`'))).toBe('<p>a&#10;b</p>')
    const prose = textOf(markdownLines('see `<p>a&#10;b</p>` here', 60)).join('\n')
    expect(prose).toContain('<p>a&#10;b</p>')
    expect(prose).not.toContain('&amp;#10;')

    // A plain (non-control) reference in prose still decodes.
    expect(joined(inlineSpans('a &#x2014; b'))).toBe('a — b')
  })

  it('keeps control-character references literal in every inline and block context', () => {
    // `decodeEntities` now runs over a text token's raw source, so marked never turns the
    // reference into a live control byte first.
    const cases: Array<[string, string]> = [
      ['a&#x1b;b', '&#x1b;'],
      ['# a&#x1b;b', '&#x1b;'],
      ['- a&#x9b;b', '&#x9b;'],
      ['> a&#27;b', '&#27;'],
      ['**a&#x1b;b**', '&#x1b;'],
      ['a&#0;b', '&#0;'],
    ]
    for (const [source, literal] of cases) {
      for (const width of [24, 80]) {
        const rows = markdownLines(source, width)
        const text = textOf(rows).join('\n')
        expect(text, `${source} keeps ${literal} literal`).toContain(literal)
        expect(text.includes('\x1b') || text.includes('\x9b'), `${source} emits no control byte`).toBe(false)
        expectRowsFit(rows, width)
      }
    }
    // A link label is a text token too: the reference stays literal there as well.
    expect(joined(inlineSpans('[a&#x1b;b](https://example.test)'))).toContain('a&#x1b;b')
  })

  it('parses tab-indented code blocks and nested lists like their space-indented forms', () => {
    // Tabs are kept for the lexer (CommonMark reads a leading tab as a four-column indent);
    // expanding them before lexing would turn these into ordinary paragraphs.
    const tabbedCode = markdownLines('\tconst x = 1', 60)
    const spacedCode = markdownLines('    const x = 1', 60)
    expect(textOf(tabbedCode)).toEqual(textOf(spacedCode))
    expect(textOf(tabbedCode).join('\n')).toContain('const x = 1')
    expectRowsFit(tabbedCode, 60)

    const tabbedList = markdownLines('1. a\n\t- nested', 60)
    const spacedList = markdownLines('1. a\n   - nested', 60)
    expect(textOf(tabbedList)).toEqual(textOf(spacedList))
    expect(textOf(tabbedList).join('\n')).toContain('- nested')
    expectRowsFit(tabbedList, 60)
  })
})

describe('clickable links (Wave 1C)', () => {
  // A real workspace on disk: `resolveFileHref` only links a file that exists, so the tests
  // need a file to point at (and a cwd to resolve a relative path against).
  const workspace = mkdtempSync(join(tmpdir(), 'dsh-tui-md-links-'))
  const appFile = join(workspace, 'src', 'ui', 'App.tsx')
  mkdirSync(join(workspace, 'src', 'ui'), { recursive: true })
  writeFileSync(appFile, 'export {}\n', 'utf8')
  // A directory that looks like a file (`bundle.d`): never a document link.
  mkdirSync(join(workspace, 'src', 'ui', 'bundle.d'), { recursive: true })
  // Something outside the workspace, reachable only through a symlink from inside it.
  const outside = mkdtempSync(join(tmpdir(), 'dsh-tui-md-outside-'))
  const outsideFile = join(outside, 'secret.ts')
  writeFileSync(outsideFile, 'export const secret = 1\n', 'utf8')
  symlinkSync(outsideFile, join(workspace, 'src', 'ui', 'escape.ts'))
  // A symlink inside the workspace pointing at another workspace file is fine.
  symlinkSync(appFile, join(workspace, 'src', 'ui', 'alias.ts'))
  afterAll(() => {
    rmSync(workspace, { recursive: true, force: true })
    rmSync(outside, { recursive: true, force: true })
  })
  const appHref = pathToFileURL(appFile).href

  it('resolves a workspace file reference and drops the editor position', () => {
    expect(resolveFileHref('src/ui/App.tsx', workspace)).toBe(appHref)
    expect(resolveFileHref('src/ui/App.tsx:42', workspace)).toBe(appHref)
    expect(resolveFileHref('src/ui/App.tsx:42:10', workspace)).toBe(appHref)
    // An absolute reference resolves only when it names a file inside the workspace.
    expect(resolveFileHref(` ${appFile}:7 `, workspace)).toBe(appHref)
    expect(resolveFileHref(` ${appFile}:7 `, undefined)).toBeUndefined()
    // A symlink that stays inside the workspace resolves to its real target.
    expect(resolveFileHref('src/ui/alias.ts', workspace)).toBe(appHref)
    // No `#L` fragment: every terminal opener handles the bare `file://` URL.
    expect(resolveFileHref('src/ui/App.tsx:42', workspace)).not.toContain('#')
  })

  it('refuses prose words, URLs, directories, missing files and anything unsafe', () => {
    expect(resolveFileHref('App.tsx', workspace)).toBeUndefined()
    expect(resolveFileHref('Array.map', workspace)).toBeUndefined()
    expect(resolveFileHref('node:fs', workspace)).toBeUndefined()
    expect(resolveFileHref('https://example.test/a.ts', workspace)).toBeUndefined()
    expect(resolveFileHref('file:///tmp/a.ts', workspace)).toBeUndefined()
    expect(resolveFileHref('src/ui', workspace)).toBeUndefined()
    expect(resolveFileHref('src/ui/', workspace)).toBeUndefined()
    expect(resolveFileHref('src/ui/missing.ts', workspace)).toBeUndefined()
    expect(resolveFileHref('src/ui/App.tsx\tevil', workspace)).toBeUndefined()
    expect(resolveFileHref('src/ui/App.tsx\x1b]8;;x', workspace)).toBeUndefined()
    // A relative reference with no working directory to resolve against stays plain.
    expect(resolveFileHref('src/ui/App.tsx', undefined)).toBeUndefined()
    expect(resolveFileHref('', workspace)).toBeUndefined()
  })

  it('confines file links strictly inside the workspace', () => {
    // Lexically outside the workspace: refused before the filesystem is ever touched.
    expect(resolveFileHref('/etc/passwd', workspace)).toBeUndefined()
    expect(resolveFileHref('/etc/passwd', undefined)).toBeUndefined()
    expect(resolveFileHref('../outside/secret.ts', workspace)).toBeUndefined()
    expect(resolveFileHref('src/ui/../../outside/secret.ts', workspace)).toBeUndefined()
    // An existing file outside the workspace, named by absolute path, is outside too.
    expect(resolveFileHref(outsideFile, workspace)).toBeUndefined()
    expect(resolveFileHref(join(workspace, '..', 'outside', 'secret.ts'), workspace)).toBeUndefined()
    // A directory whose name ends in an extension (a `.app`-style bundle) is not a file.
    expect(resolveFileHref('src/ui/bundle.d', workspace)).toBeUndefined()
    // A symlink inside the workspace that points out of it is refused as well: the real
    // target escapes the real workspace.
    expect(resolveFileHref('src/ui/escape.ts', workspace)).toBeUndefined()
    expect(resolveFileHref(outsideFile, workspace)).toBeUndefined()
  })

  it('skips filesystem link probing on uncached streaming frames', () => {
    const settled = markdownLines('See `src/ui/App.tsx:42`.', 80, { cwd: workspace })
    expect(settled.flatMap(row => row.spans).some(span => span.href === appHref)).toBe(true)
    // `cache: false` is the growing streaming tail: no stat/realpath per code span.
    const uncached = markdownLines('See `src/ui/App.tsx:42`.', 80, { cwd: workspace, cache: false })
    expect(uncached.flatMap(row => row.spans).every(span => span.href === undefined)).toBe(true)
    // A streaming render still linkifies its settled prefix, but not the tail.
    const streaming = streamingMarkdownLines('Done `src/ui/App.tsx`.\n\nNow `src/ui/App.tsx`.', 80, { cwd: workspace })
    const linked = streaming.flatMap(row => row.spans).filter(span => span.href !== undefined)
    expect(linked.map(span => plain([span]))).toEqual(['src/ui/App.tsx'])
    expect(streaming.map(row => plain(row.spans)).join('\n')).toContain('Now src/ui/App.tsx.')
  })

  it('attaches a markdown link target to the label as a structural href', () => {
    const spans = inlineSpans('[the docs](https://example.test/guide)')
    const label = spanWith(spans, 'the docs')
    expect(label?.href).toBe('https://example.test/guide')
    expect(label?.color).toBe('accent')
    expect(joined(spans)).toBe('the docs (https://example.test/guide)')
    // No escape bytes in the text: the paint layer emits the OSC 8 pair.
    for (const span of spans) expect(span.text.includes('\x1b')).toBe(false)
  })

  it('drops a link target the terminal must never open', () => {
    const script = inlineSpans('[click](javascript:alert(1))')
    for (const span of script) expect(span.href).toBeUndefined()
    expect(joined(script)).toContain('click')
    const data = inlineSpans('[img](data:text/html;base64,PHNjcmlwdD4=)')
    for (const span of data) expect(span.href).toBeUndefined()
  })

  it('linkifies an inline code span naming an existing workspace file', () => {
    const spans = inlineSpans('`src/ui/App.tsx:42`', workspace)
    const code = spanWith(spans, 'src/ui/App.tsx')
    expect(code?.color).toBe('code')
    expect(code?.href).toBe(appHref)
    // The visible text keeps the line number; only the target drops it.
    expect(code?.text).toBe('src/ui/App.tsx:42')

    const rows = markdownLines('See `src/ui/App.tsx:42` and `Array.map`.', 80, { cwd: workspace })
    const linked = rows.flatMap(row => row.spans).filter(span => span.href !== undefined)
    expect(linked.map(span => span.text)).toEqual(['src/ui/App.tsx:42'])
    expect(linked[0]?.href).toBe(appHref)
    expectRowsFit(rows, 80)
  })

  it('leaves code spans plain without a cwd and links table cells with one', () => {
    expect(inlineSpans('`src/ui/App.tsx`')[0]?.href).toBeUndefined()
    const rows = markdownLines('| file | note |\n| --- | --- |\n| `src/ui/App.tsx` | main |', 80, { cwd: workspace })
    const linked = rows.flatMap(row => row.spans).find(span => span.href !== undefined)
    expect(linked?.href).toBe(appHref)
    // Too narrow for columns: the vertical fallback keeps the link too.
    const vertical = markdownLines(
      '| file | note |\n| --- | --- |\n| `src/ui/App.tsx` | a long note that forces the vertical fallback |',
      10,
      { cwd: workspace },
    )
    expect(vertical.flatMap(row => row.spans).some(span => span.href === appHref)).toBe(true)
    expectRowsFit(vertical, 10)
  })

  it('carries cwd through the streaming renderer and keeps copy text OSC-free', () => {
    const rows = streamingMarkdownLines('Working on `src/ui/App.tsx:3`.\n\nDone.', 80, { cwd: workspace })
    const linked = rows.flatMap(row => row.spans).find(span => span.href !== undefined)
    expect(linked?.href).toBe(appHref)
    // `plain` and a drag-copy read the text alone: no OSC bytes, no target in the text.
    rows.forEach((row, index) => {
      expect(plain(row.spans)).not.toContain('\x1b')
      expect(copyRow(rows, index) ?? '').not.toContain('\x1b]8;;')
    })
  })
})

describe('resolveFileHref caching (v0.5.6 Phase 2)', () => {
  it('memoises answers per (cwd, token) and keeps distinct workspaces apart', () => {
    const workspace = mkdtempSync(join(tmpdir(), 'dsh-tui-md-href-cache-'))
    const other = mkdtempSync(join(tmpdir(), 'dsh-tui-md-href-other-'))
    try {
      mkdirSync(join(workspace, 'src'), { recursive: true })
      mkdirSync(join(other, 'src'), { recursive: true })
      // A negative answer is cached: resolving a path that does not exist yet, creating the
      // file afterwards, and asking again still returns the cached `undefined` (no re-stat).
      expect(resolveFileHref('src/later.ts', workspace)).toBeUndefined()
      writeFileSync(join(workspace, 'src', 'later.ts'), 'export {}\n', 'utf8')
      expect(resolveFileHref('src/later.ts', workspace)).toBeUndefined()

      // A positive answer is cached too: the href survives the file being removed.
      const file = join(workspace, 'src', 'a.ts')
      writeFileSync(file, 'export {}\n', 'utf8')
      const href = resolveFileHref('src/a.ts', workspace)
      expect(href).toBe(pathToFileURL(file).href)
      expect(resolveFileHref('src/a.ts', workspace)).toBe(href)
      // The editor-position form is a separate cache key, answered while the file exists.
      expect(resolveFileHref('src/a.ts:42', workspace)).toBe(href)
      // Surrounding whitespace trims to the same key as the plain token.
      expect(resolveFileHref('  src/a.ts  ', workspace)).toBe(href)
      rmSync(file)
      expect(resolveFileHref('src/a.ts', workspace)).toBe(href)
      // A token whose cache entry was never populated sees the removal.
      expect(resolveFileHref('src/a.ts:7', workspace)).toBeUndefined()

      // Another workspace is a distinct entry: the same relative token resolves against its
      // own root, and its `realpathSync(cwd)` is cached separately.
      const otherFile = join(other, 'src', 'a.ts')
      writeFileSync(otherFile, 'export {}\n', 'utf8')
      const otherHref = resolveFileHref('src/a.ts', other)
      expect(otherHref).toBe(pathToFileURL(otherFile).href)
      expect(otherHref).not.toBe(href)
      expect(resolveFileHref('src/a.ts', other)).toBe(otherHref)
    } finally {
      rmSync(workspace, { recursive: true, force: true })
      rmSync(other, { recursive: true, force: true })
    }
  })

  it('expires a cached negative answer after its short TTL so a newly created file links, while a positive answer stands (audit LOW #3)', () => {
    const workspace = mkdtempSync(join(tmpdir(), 'dsh-tui-md-href-ttl-'))
    const now = vi.spyOn(Date, 'now')
    try {
      mkdirSync(join(workspace, 'src'), { recursive: true })
      let clock = 1_000_000
      now.mockImplementation(() => clock)

      // A miss is cached for the TTL: a burst of renders within it does not re-stat.
      expect(resolveFileHref('src/created-later.ts', workspace)).toBeUndefined()
      const file = join(workspace, 'src', 'created-later.ts')
      writeFileSync(file, 'export {}\n', 'utf8')
      clock += 4_000
      expect(resolveFileHref('src/created-later.ts', workspace)).toBeUndefined()
      // Past the TTL the next ask re-resolves and finds the file, and the positive hit sticks.
      clock += 2_000
      const href = resolveFileHref('src/created-later.ts', workspace)
      expect(href).toBe(pathToFileURL(file).href)

      // A positive answer has no TTL: removing the file does not unlink a settled span.
      rmSync(file)
      clock += 60_000
      expect(resolveFileHref('src/created-later.ts', workspace)).toBe(href)
      // A miss resolved after the removal is cached only for its own TTL.
      expect(resolveFileHref('src/created-later.ts:9', workspace)).toBeUndefined()
      writeFileSync(file, 'export {}\n', 'utf8')
      clock += 4_000
      expect(resolveFileHref('src/created-later.ts:9', workspace)).toBeUndefined()
      clock += 2_000
      expect(resolveFileHref('src/created-later.ts:9', workspace)).toBe(href)
    } finally {
      now.mockRestore()
      rmSync(workspace, { recursive: true, force: true })
    }
  })
})

describe('module wiring', () => {
  it('re-exports the renderer from lines.ts so existing importers are unchanged', () => {
    expect(linesMarkdownLines).toBe(markdownLines)
    expect(linesInlineSpans).toBe(inlineSpans)
  })

  it('carries strikethrough through the span helpers and into SpanLine', () => {
    const wrapped = wrapSpans([{ text: 'ab', strikethrough: true }], 4)
    expect(wrapped[0]?.spans[0]).toMatchObject({ strikethrough: true })
    const app = readFileSync(fileURLToPath(new URL('../src/ui/App.tsx', import.meta.url)), 'utf8')
    expect(app).toContain('strikethrough={span.strikethrough === true}')
  })
})
