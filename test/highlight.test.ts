import { describe, expect, it } from 'vitest'
import { highlightCodeBlock } from '../src/ui/highlight.js'
import { markdownLines } from '../src/ui/markdown.js'
import { cellWidth, plain, type Span } from '../src/ui/lines.js'

const colorOf = (spans: Span[], needle: string): string | undefined =>
  spans.find(span => span.text.includes(needle))?.color

const styled = (spans: Span[], needle: string): Span | undefined =>
  spans.find(span => span.text.includes(needle))

const dimmed = (spans: Span[], needle: string): boolean =>
  spans.some(span => span.text.includes(needle) && span.dim === true)

describe('highlightCodeBlock: JavaScript and TypeScript', () => {
  it('colours keywords, strings, numbers and comments by palette role', () => {
    const lines = highlightCodeBlock([
      'const answer = 42 // the answer',
      'let name = "ada" + `hi ${name}`',
      '/* a block',
      '   comment */ return 0xff',
    ].join('\n'), 'ts')
    expect(lines).toHaveLength(4)
    expect(styled(lines[0] ?? [], 'const')).toEqual({ text: 'const', color: 'accent' })
    expect(styled(lines[0] ?? [], '42')).toEqual({ text: '42', color: 'num' })
    expect(styled(lines[0] ?? [], '// the answer')).toEqual({ text: '// the answer', dim: true })
    expect(colorOf(lines[1] ?? [], '"ada"')).toBe('str')
    expect(colorOf(lines[1] ?? [], '`hi ${name}`')).toBe('str')
    expect(styled(lines[2] ?? [], '/* a block')).toEqual({ text: '/* a block', dim: true })
    expect(styled(lines[3] ?? [], '   comment */')).toEqual({ text: '   comment */', dim: true })
    expect(colorOf(lines[3] ?? [], 'return')).toBe('accent')
    expect(colorOf(lines[3] ?? [], '0xff')).toBe('num')
    // identifiers, operators and punctuation keep the terminal's default colour
    expect(styled(lines[0] ?? [], 'answer')).toEqual({ text: ' answer = ' })
  })

  it('carries template literals and block comments across lines', () => {
    const lines = highlightCodeBlock([
      'const t = `line one',
      'line two ${x}',
      'end`',
      'const y = 1',
    ].join('\n'), 'js')
    expect(colorOf(lines[1] ?? [], 'line two')).toBe('str')
    expect(colorOf(lines[2] ?? [], 'end`')).toBe('str')
    expect(colorOf(lines[3] ?? [], 'const')).toBe('accent')
    expect(colorOf(lines[3] ?? [], '1')).toBe('num')
  })

  it('treats only a real one-char literal as a char literal (Rust lifetimes stay plain)', () => {
    const rust = highlightCodeBlock("fn f<'a>(x: &'a str) -> char { 'x' }", 'rust')
    expect(colorOf(rust[0] ?? [], "'x'")).toBe('str')
    // the lifetime is not a string: the code after it still highlights
    expect(colorOf(rust[0] ?? [], 'fn')).toBe('accent')
    expect(colorOf(rust[0] ?? [], '->')).toBeUndefined()
  })

  it('normalises the language tag to its first token, lowercased', () => {
    const lines = highlightCodeBlock('const x = 1', 'TS title="demo"')
    expect(colorOf(lines[0] ?? [], 'const')).toBe('accent')
    expect(colorOf(lines[0] ?? [], '1')).toBe('num')
  })
})

describe('highlightCodeBlock: Python, Rust, Go and shell', () => {
  it('highlights Python keywords, # comments, triple-quoted strings and literals', () => {
    const lines = highlightCodeBlock([
      'def run(x):',
      '    # note',
      '    text = """multi',
      '    line"""',
      '    return True if x is None else False',
    ].join('\n'), 'py')
    expect(colorOf(lines[0] ?? [], 'def')).toBe('accent')
    expect(styled(lines[1] ?? [], '# note')).toEqual({ text: '# note', dim: true })
    expect(colorOf(lines[2] ?? [], '"""multi')).toBe('str')
    expect(colorOf(lines[3] ?? [], 'line"""')).toBe('str')
    expect(colorOf(lines[4] ?? [], 'return')).toBe('accent')
    expect(colorOf(lines[4] ?? [], 'True')).toBe('num')
    expect(colorOf(lines[4] ?? [], 'None')).toBe('num')
    expect(colorOf(lines[4] ?? [], 'False')).toBe('num')
  })

  it('highlights Rust, Go and shell', () => {
    const rust = highlightCodeBlock([
      'fn main() {',
      '    let s = "hi"; // greet',
      '    println!("{}", 1_000_u32);',
      '}',
    ].join('\n'), 'rust')
    expect(colorOf(rust[0] ?? [], 'fn')).toBe('accent')
    expect(colorOf(rust[1] ?? [], '"hi"')).toBe('str')
    expect(dimmed(rust[1] ?? [], '// greet')).toBe(true)
    expect(colorOf(rust[2] ?? [], '1_000_u32')).toBe('num')

    const go = highlightCodeBlock([
      'package main',
      '',
      'func main() {',
      '\tx := 0b1010',
      '}',
    ].join('\n'), 'golang')
    expect(colorOf(go[0] ?? [], 'package')).toBe('accent')
    expect(colorOf(go[2] ?? [], 'func')).toBe('accent')
    expect(colorOf(go[3] ?? [], '0b1010')).toBe('num')

    const sh = highlightCodeBlock([
      '#!/bin/sh',
      'if [ -f "$HOME/x" ]; then',
      "  echo 'ok' # done",
      'fi',
    ].join('\n'), 'bash')
    expect(styled(sh[0] ?? [], '#!/bin/sh')).toEqual({ text: '#!/bin/sh', dim: true })
    expect(colorOf(sh[1] ?? [], 'if')).toBe('accent')
    expect(colorOf(sh[1] ?? [], '"$HOME/x"')).toBe('str')
    expect(colorOf(sh[2] ?? [], "'ok'")).toBe('str')
    expect(dimmed(sh[2] ?? [], '# done')).toBe(true)
    expect(colorOf(sh[3] ?? [], 'fi')).toBe('accent')
  })
})

describe('highlightCodeBlock: JSON, YAML, TOML and SQL', () => {
  it('colours JSON keys accent and values by role', () => {
    const lines = highlightCodeBlock([
      '{',
      '  "name": "dsh",',
      '  "count": 3,',
      '  "ok": true,',
      '  "none": null',
      '}',
    ].join('\n'), 'json')
    expect(styled(lines[1] ?? [], '"name"')).toEqual({ text: '"name"', color: 'accent' })
    expect(colorOf(lines[1] ?? [], '"dsh"')).toBe('str')
    expect(colorOf(lines[2] ?? [], '3')).toBe('num')
    expect(colorOf(lines[3] ?? [], 'true')).toBe('num')
    expect(colorOf(lines[4] ?? [], 'null')).toBe('num')
  })

  it('colours YAML and TOML keys, values, sections and comments', () => {
    const yaml = highlightCodeBlock([
      '# config',
      'name: dsh-tui',
      'count: 2',
      'enabled: true',
    ].join('\n'), 'yml')
    expect(styled(yaml[0] ?? [], '# config')).toEqual({ text: '# config', dim: true })
    expect(styled(yaml[1] ?? [], 'name')).toEqual({ text: 'name', color: 'accent' })
    expect(colorOf(yaml[1] ?? [], 'dsh-tui')).toBeUndefined()
    expect(colorOf(yaml[2] ?? [], '2')).toBe('num')
    expect(colorOf(yaml[3] ?? [], 'true')).toBe('num')

    const toml = highlightCodeBlock([
      '[deps]',
      'marked = "18.4.4"',
      'port = 8080 # dev',
    ].join('\n'), 'toml')
    expect(styled(toml[0] ?? [], '[deps]')).toEqual({ text: '[deps]', color: 'accent' })
    expect(colorOf(toml[1] ?? [], 'marked')).toBe('accent')
    expect(colorOf(toml[1] ?? [], '"18.4.4"')).toBe('str')
    expect(colorOf(toml[2] ?? [], 'port')).toBe('accent')
    expect(colorOf(toml[2] ?? [], '8080')).toBe('num')
    expect(dimmed(toml[2] ?? [], '# dev')).toBe(true)
  })

  it('highlights SQL case-insensitively with -- comments', () => {
    const lines = highlightCodeBlock([
      'SELECT id FROM users -- all',
      "WHERE name = 'ada' OR id = 2",
    ].join('\n'), 'sql')
    expect(colorOf(lines[0] ?? [], 'SELECT')).toBe('accent')
    expect(colorOf(lines[0] ?? [], 'FROM')).toBe('accent')
    expect(dimmed(lines[0] ?? [], '-- all')).toBe(true)
    expect(colorOf(lines[1] ?? [], 'WHERE')).toBe('accent')
    expect(colorOf(lines[1] ?? [], "'ada'")).toBe('str')
    expect(colorOf(lines[1] ?? [], '2')).toBe('num')
  })
})

describe('highlightCodeBlock: diff, plaintext and unknown languages', () => {
  it('colours diff and patch lines by their prefix', () => {
    const lines = highlightCodeBlock([
      '--- a/file.ts',
      '+++ b/file.ts',
      '@@ -1,2 +1,3 @@',
      ' context',
      '-removed',
      '+added',
    ].join('\n'), 'diff')
    expect(lines[0]).toEqual([{ text: '--- a/file.ts', dim: true }])
    expect(lines[1]).toEqual([{ text: '+++ b/file.ts', dim: true }])
    expect(lines[2]).toEqual([{ text: '@@ -1,2 +1,3 @@', color: 'accent' }])
    expect(lines[3]).toEqual([{ text: ' context' }])
    expect(lines[4]).toEqual([{ text: '-removed', color: 'del' }])
    expect(lines[5]).toEqual([{ text: '+added', color: 'add' }])
    expect(highlightCodeBlock('-x', 'patch')[0]).toEqual([{ text: '-x', color: 'del' }])
  })

  it('paints plaintext fences `code` and leaves unknown languages in the default colour', () => {
    expect(highlightCodeBlock('plain text', '')).toEqual([[{ text: 'plain text', color: 'code' }]])
    expect(highlightCodeBlock('plain text', 'text')).toEqual([[{ text: 'plain text', color: 'code' }]])
    expect(highlightCodeBlock('let x = 1', 'unknownlang')).toEqual([[{ text: 'let x = 1' }]])
    // An empty source line has no spans: the code frame still draws its rail for it.
    expect(highlightCodeBlock('a\n\nb', 'text')[1]).toEqual([])
  })

  it('never throws and skips input that is too large to be worth scanning', () => {
    const long = `const x = "${'a'.repeat(5000)}"`
    expect(highlightCodeBlock(long, 'ts')).toEqual([[{ text: long }]])
    const huge = Array.from({ length: 2001 }, () => 'const x = 1').join('\n')
    const lines = highlightCodeBlock(huge, 'ts')
    expect(lines).toHaveLength(2001)
    expect(colorOf(lines[0] ?? [], 'const')).toBeUndefined()
    // malformed source (an unclosed quote) degrades to a string span instead of throwing
    expect(() => highlightCodeBlock('const s = "unterminated', 'ts')).not.toThrow()
    expect(() => highlightCodeBlock('/* open', 'c')).not.toThrow()
  })
})

describe('highlighted code blocks inside markdown', () => {
  const body = [
    'const answer = 42 // the answer',
    'let name = "ada"',
    'return answer',
  ].join('\n')
  const fence = (lang: string, text: string): string => `\`\`\`${lang}\n${text}\n\`\`\``

  it('keeps the frame, the rail and the 1-row invariant at 12, 40 and 80 columns', () => {
    for (const width of [12, 40, 80]) {
      const rows = markdownLines(fence('ts', body), width)
      expect(rows.length).toBeGreaterThan(0)
      for (const row of rows) {
        for (const span of row.spans) expect(span.text).not.toContain('\n')
        expect(cellWidth(plain(row.spans))).toBeLessThanOrEqual(width)
      }
      const text = rows.map(row => plain(row.spans)).join('\n')
      expect(text).toContain('answer')
      if (width >= 16) {
        expect(plain(rows[0]?.spans ?? []).startsWith('┌─ ts ')).toBe(true)
        // The closing border sits under the code rows and matches the header's span.
        const footer = rows[rows.length - 1]!
        expect(plain(footer.spans).startsWith('└')).toBe(true)
        expect(cellWidth(plain(footer.spans))).toBe(cellWidth(plain(rows[0]!.spans)))
        expect(footer.decor).toBe(cellWidth(plain(footer.spans)))
        const codeRows = rows.slice(1, -1)
        expect(codeRows.length).toBeGreaterThan(0)
        expect(codeRows.every(row => row.decor === 2)).toBe(true)
        expect(codeRows.every(row => plain(row.spans).startsWith('│ '))).toBe(true)
        // the highlighting survives the rail prepend
        expect(codeRows[0]?.spans.some(span => span.color === 'accent' && span.text === 'const')).toBe(true)
        expect(codeRows[0]?.spans.some(span => span.color === 'num' && span.text === '42')).toBe(true)
      } else {
        expect(rows.some(row => plain(row.spans).startsWith('┌─'))).toBe(false)
        expect(rows.some(row => plain(row.spans).startsWith('└'))).toBe(false)
      }
    }
  })

  it('keeps softWrap on the continuation rows of a wrapped highlighted line', () => {
    const long = 'const value = someFunction(alpha, beta, gamma, delta, epsilon, zeta, eta, theta)'
    const all = markdownLines(fence('ts', long), 40)
    // Body rows sit between the header and the closing border.
    expect(plain(all[all.length - 1]!.spans).startsWith('└')).toBe(true)
    const rows = all.slice(1, -1)
    expect(rows.length).toBeGreaterThan(1)
    expect(rows.every(row => row.decor === 2)).toBe(true)
    expect(rows[0]?.softWrap).toBeUndefined()
    expect(rows.slice(1).every(row => row.softWrap === true)).toBe(true)
    expect(rows[0]?.spans.some(span => span.color === 'accent' && span.text === 'const')).toBe(true)
    for (const row of all) expect(cellWidth(plain(row.spans))).toBeLessThanOrEqual(40)
  })

  it('leaves an unknown fence uncoloured behind the rail', () => {
    const rows = markdownLines(fence('unknownlang', 'let a = 1'), 40)
    expect(plain(rows[0]?.spans ?? []).startsWith('┌─ unknownlang ')).toBe(true)
    const codeRow = rows[1]
    expect(codeRow?.spans.slice(1).every(span => span.color === undefined)).toBe(true)
    expect(plain(codeRow?.spans ?? [])).toBe('│ let a = 1')
  })
})
