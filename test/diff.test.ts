import { describe, expect, it } from 'vitest'
import {
  buildDiffOverlayLines,
  computeWordDiff,
  diffOverlayFooter,
  diffOverlayHeader,
  pairDiffBlock,
  renderDiffTextSpans,
  renderUnifiedDiff,
  tokenizeDiffLine,
  type DiffSegment,
} from '../src/ui/diff.js'
import type { WorkingTreeDiffOk } from '../src/core/gitDiff.js'
import { cellWidth } from '../src/ui/text.js'
import { INDENT, PALETTES, findTheme } from '../src/ui/theme.js'
import type { RenderedLine } from '../src/ui/lines.js'

function textOf(row: RenderedLine): string {
  return row.spans.map(span => span.text).join('')
}

function joined(segments: readonly DiffSegment[]): string {
  return segments.map(segment => segment.text).join('')
}

/** Adjacent segments with the same flag would have been merged by `pushSegment`. */
function expectMerged(segments: readonly DiffSegment[]): void {
  for (let at = 1; at < segments.length; at += 1) {
    expect(segments[at]?.changed).not.toBe(segments[at - 1]?.changed)
  }
}

describe('tokenizeDiffLine', () => {
  it('splits word runs, whitespace runs and single punctuation characters', () => {
    expect(tokenizeDiffLine('foo(bar)')).toEqual(['foo', '(', 'bar', ')'])
    expect(tokenizeDiffLine('  const x = 1;')).toEqual(['  ', 'const', ' ', 'x', ' ', '=', ' ', '1', ';'])
    expect(tokenizeDiffLine('a\tb  c')).toEqual(['a', '\t', 'b', '  ', 'c'])
  })

  it('keeps unicode words and identifiers whole and returns no tokens for the empty line', () => {
    expect(tokenizeDiffLine('café_2 + 日本')).toEqual(['café_2', ' ', '+', ' ', '日本'])
    expect(tokenizeDiffLine('')).toEqual([])
  })
})

describe('computeWordDiff', () => {
  it('emphasises a single changed token and leaves the rest unchanged', () => {
    const diff = computeWordDiff('let x = 1', 'let x = 2')
    expect(diff).toBeDefined()
    expect(diff?.oldSegments).toEqual([
      { text: 'let x = ', changed: false },
      { text: '1', changed: true },
    ])
    expect(diff?.newSegments).toEqual([
      { text: 'let x = ', changed: false },
      { text: '2', changed: true },
    ])
    expectMerged(diff?.oldSegments ?? [])
    expectMerged(diff?.newSegments ?? [])
  })

  it('highlights just the renamed identifier', () => {
    const diff = computeWordDiff('const sum = 1', 'const add = 1')
    expect(diff?.oldSegments).toEqual([
      { text: 'const ', changed: false },
      { text: 'sum', changed: true },
      { text: ' = 1', changed: false },
    ])
    expect(diff?.newSegments).toEqual([
      { text: 'const ', changed: false },
      { text: 'add', changed: true },
      { text: ' = 1', changed: false },
    ])
  })

  it('highlights a changed argument inside punctuation without lighting the call', () => {
    const diff = computeWordDiff('call(foo, bar)', 'call(foo, baz)')
    expect(diff?.oldSegments).toEqual([
      { text: 'call(foo, ', changed: false },
      { text: 'bar', changed: true },
      { text: ')', changed: false },
    ])
    expect(diff?.newSegments).toEqual([
      { text: 'call(foo, ', changed: false },
      { text: 'baz', changed: true },
      { text: ')', changed: false },
    ])
  })

  it('keeps shared leading indentation as an unchanged prefix on both sides', () => {
    const diff = computeWordDiff('  let a = 1', '    let a = 2')
    expect(diff).toBeDefined()
    const old = diff?.oldSegments ?? []
    const next = diff?.newSegments ?? []
    // The shared two-space indent leads both sides unchanged; only the extra indent on the
    // added line and the changed digit are emphasised.
    expect(old[0]).toEqual({ text: '  let a = ', changed: false })
    expect(next[0]).toEqual({ text: '  ', changed: false })
    expect(next[1]).toEqual({ text: '  ', changed: true })
    expect(old.at(-1)).toEqual({ text: '1', changed: true })
    expect(next.at(-1)).toEqual({ text: '2', changed: true })
    expect(joined(old)).toBe('  let a = 1')
    expect(joined(next)).toBe('    let a = 2')
    expectMerged(old)
    expectMerged(next)
  })

  it('returns undefined for an unrelated rewrite, identical lines, and blank sides', () => {
    expect(computeWordDiff('old', 'new')).toBeUndefined()
    expect(computeWordDiff('const completely = 1', 'xyz();')).toBeUndefined()
    expect(computeWordDiff('same line', 'same line')).toBeUndefined()
    expect(computeWordDiff('', 'anything')).toBeUndefined()
    expect(computeWordDiff('anything', '')).toBeUndefined()
    // A whitespace-only edit is still a real change: the added trailing space is emphasised.
    expect(computeWordDiff('let x = 1', 'let x = 1 ')?.newSegments.at(-1)).toEqual({ text: ' ', changed: true })
  })

  it('gives up on a huge minified line but still diffs a moderate one', () => {
    const moderate = computeWordDiff('.'.repeat(60), `${'.'.repeat(59)};`)
    expect(moderate).toBeDefined()
    expect(joined(moderate?.oldSegments ?? [])).toBe('.'.repeat(60))
    expect(joined(moderate?.newSegments ?? [])).toBe(`${'.'.repeat(59)};`)
    // 130 × 130 token pairs is past the 16 000-cell LCS limit: no word diff, whole-line tint.
    const huge = computeWordDiff('.'.repeat(130), `${'.'.repeat(129)};`)
    expect(huge).toBeUndefined()
  })
})

describe('pairDiffBlock', () => {
  it('pairs equal-length blocks one to one', () => {
    const { delSegments, addSegments } = pairDiffBlock(['alpha = 1', 'gamma'], ['alpha = 2', 'delta'])
    expect([...delSegments.keys()]).toEqual([0])
    expect([...addSegments.keys()]).toEqual([0])
    expect([...addSegments.get(0) ?? []]).toEqual([
      { text: 'alpha = ', changed: false },
      { text: '2', changed: true },
    ])
    // `gamma` → `delta` shares no token, so that pair stays a plain whole-line tint.
    expect(delSegments.has(1)).toBe(false)
    expect(addSegments.has(1)).toBe(false)
  })

  it('pairs around an inserted line instead of shifting every pairing below it', () => {
    const { delSegments, addSegments } = pairDiffBlock(
      ['const a = 1', 'const c = 3'],
      ['const a = 2', 'const b = 99', 'const c = 4'],
    )
    expect([...delSegments.keys()]).toEqual([0, 1])
    expect([...addSegments.keys()]).toEqual([0, 2])
    expect(addSegments.get(0)?.at(-1)).toEqual({ text: '2', changed: true })
    expect(addSegments.get(2)?.at(-1)).toEqual({ text: '4', changed: true })
    // The inserted line is not paired with anything.
    expect(addSegments.has(1)).toBe(false)
  })

  it('returns empty maps for an empty side', () => {
    for (const [deletes, adds] of [[[], ['x = 1']], [['x = 1'], []], [[], []]] as const) {
      const { delSegments, addSegments } = pairDiffBlock(deletes, adds)
      expect(delSegments.size).toBe(0)
      expect(addSegments.size).toBe(0)
    }
  })
})

describe('renderDiffTextSpans', () => {
  it('tints unchanged runs with the line background and changed runs with the word background plus bold', () => {
    const segments: DiffSegment[] = [
      { text: 'const ', changed: false },
      { text: 'sum', changed: true },
      { text: ' = 1', changed: false },
    ]
    const added = renderDiffTextSpans('const sum = 1', 'add', segments, 40)
    expect(added.width).toBe(13)
    expect(added.spans).toEqual([
      { text: 'const ', color: 'add', bg: 'add_bg' },
      { text: 'sum', color: 'add', bg: 'add_word_bg', bold: true },
      { text: ' = 1', color: 'add', bg: 'add_bg' },
    ])
    const removed = renderDiffTextSpans('const sum = 1', 'del', segments, 40)
    expect(removed.spans).toEqual([
      { text: 'const ', color: 'del', bg: 'del_bg' },
      { text: 'sum', color: 'del', bg: 'del_word_bg', bold: true },
      { text: ' = 1', color: 'del', bg: 'del_bg' },
    ])
  })

  it('renders whole text as one unchanged run when no segments were computed, merging same-style runs', () => {
    const plain = renderDiffTextSpans('new line', 'add', undefined, 40)
    expect(plain).toEqual({ spans: [{ text: 'new line', color: 'add', bg: 'add_bg' }], width: 8 })
    const merged = renderDiffTextSpans('abcd', 'del', [
      { text: 'ab', changed: false },
      { text: 'cd', changed: false },
    ], 40)
    expect(merged.spans).toEqual([{ text: 'abcd', color: 'del', bg: 'del_bg' }])
  })

  it('clamps strictly to maxWidth, keeping the ellipsis inside the budget', () => {
    const single = renderDiffTextSpans('abcdefghij', 'add', undefined, 6)
    expect(single.spans.map(span => span.text)).toEqual(['abcde…'])
    expect(single.width).toBe(6)
    const split = renderDiffTextSpans('abc', 'add', [
      { text: 'abc', changed: false },
      { text: 'defgh', changed: true },
    ], 5)
    expect(split.spans).toEqual([
      { text: 'abc', color: 'add', bg: 'add_bg' },
      { text: 'd…', color: 'add', bg: 'add_word_bg', bold: true },
    ])
    expect(split.width).toBe(5)
    expect(renderDiffTextSpans('anything', 'add', undefined, 0)).toEqual({ spans: [], width: 0 })
  })

  it('measures wide characters and sanitizes every control sequence out of the text', () => {
    const wide = renderDiffTextSpans('日本語テキスト', 'del', undefined, 6)
    expect(wide.width).toBeLessThanOrEqual(6)
    expect(cellWidth(wide.spans.map(span => span.text).join(''))).toBe(wide.width)
    const dirty = renderDiffTextSpans('red\x1b[31m\x07 text\r\nnext', 'add', undefined, 40)
    const text = dirty.spans.map(span => span.text).join('')
    // The CSI and BEL are stripped, `\r\n` is one line break rendered as one space.
    expect(text).toBe('red text next')
    expect(text).not.toContain('\x1b')
    expect(text).not.toContain('\x07')
    expect(text).not.toContain('\n')
  })
})

describe('renderUnifiedDiff', () => {
  const diff = [
    'diff --git a/src/a.ts b/src/a.ts',
    'index 1111111..2222222 100644',
    '--- a/src/a.ts',
    '+++ b/src/a.ts',
    '@@ -1,3 +1,3 @@',
    ' context line',
    '-  const sum = 1',
    '+  const add = 1',
    ' tail',
    '... [truncated 12 more lines]',
  ].join('\n')

  it('renders headers, hunks, context, paired word diffs and the truncation marker', () => {
    const rows = renderUnifiedDiff(diff, 80)
    expect(rows).toHaveLength(10)
    const text = rows.map(textOf)
    expect(text[0]).toBe(`${INDENT}  diff --git a/src/a.ts b/src/a.ts`)
    expect(text[1]).toBe(`${INDENT}  index 1111111..2222222 100644`)
    expect(text[2]).toBe(`${INDENT}  --- a/src/a.ts`)
    expect(text[3]).toBe(`${INDENT}  +++ b/src/a.ts`)
    expect(text[4]).toBe(`${INDENT}  @@ -1,3 +1,3 @@`)
    expect(text[5]).toBe(`${INDENT}   context line`)
    expect(text[6]).toContain(`${INDENT}-   const sum = 1`)
    expect(text[7]).toContain(`${INDENT}+   const add = 1`)
    expect(text[8]).toBe(`${INDENT}   tail`)
    expect(text[9]).toBe(`${INDENT}  ... [truncated 12 more lines]`)

    // Header / hunk / truncation styling is carried on the body span.
    const bodyOf = (row: RenderedLine) => row.spans[row.spans.length - 1]
    expect(bodyOf(rows[0] ?? { spans: [] })).toMatchObject({ dim: true })
    expect(bodyOf(rows[0] ?? { spans: [] }).color).toBeUndefined()
    expect(bodyOf(rows[4] ?? { spans: [] })).toMatchObject({ color: 'accent', dim: true })
    expect(bodyOf(rows[5] ?? { spans: [] })).toMatchObject({ dim: true })
    expect(bodyOf(rows[9] ?? { spans: [] })).toMatchObject({ dim: true, italic: true })

    // The word that actually changed owns the richer background and is bold.
    const delWords = (rows[6]?.spans ?? []).filter(span => span.bg === 'del_word_bg')
    expect(delWords).toEqual([{ text: 'sum', color: 'del', bg: 'del_word_bg', bold: true }])
    const addWords = (rows[7]?.spans ?? []).filter(span => span.bg === 'add_word_bg')
    expect(addWords).toEqual([{ text: 'add', color: 'add', bg: 'add_word_bg', bold: true }])
    // Every other span of those rows keeps the plain line tint, padding included.
    for (const row of [rows[6], rows[7]] as RenderedLine[]) {
      const lineBg = row === rows[6] ? 'del_bg' : 'add_bg'
      for (const span of row.spans) {
        if (span.bg === 'del_word_bg' || span.bg === 'add_word_bg') continue
        expect(span.bg).toBe(lineBg)
      }
      expect(spanOfPadding(row)).toBe(lineBg)
      expect(cellWidth(textOf(row))).toBe(80)
    }
    // Context/header rows carry no background and no padding.
    expect(rows[0]?.spans.every(span => span.bg === undefined)).toBe(true)
    expect(rows[5]?.spans.every(span => span.bg === undefined)).toBe(true)

    for (const row of rows) {
      expect(row.decor).toBe(cellWidth(INDENT))
      expect(row.click).toBeUndefined()
    }
  })

  it('keeps an unrelated pair on the plain whole-line tint and honours the click target', () => {
    const pair = ['--- a/x', '+++ b/x', '@@ -1 +1 @@', '-old', '+new'].join('\n')
    const rows = renderUnifiedDiff(pair, 50, { target: { kind: 'tool', key: 'k', expanded: true } })
    const add = rows[4]
    const del = rows[3]
    expect(del?.spans.every(span => span.bg === 'del_bg')).toBe(true)
    expect(add?.spans.every(span => span.bg === 'add_bg')).toBe(true)
    expect(add?.spans.some(span => span.bg === 'add_word_bg')).toBe(false)
    expect(cellWidth(textOf(del as RenderedLine))).toBe(50)
    for (const row of rows) {
      expect(row.click).toEqual({ kind: 'tool', key: 'k', expanded: true })
    }
  })

  it('accepts a slim custom indent (for an overlay) and sizes the body to match', () => {
    const rows = renderUnifiedDiff(diff, 60, { indent: ' ' })
    expect(rows.every(row => row.decor === 1)).toBe(true)
    expect(textOf(rows[0] as RenderedLine)).toBe('   diff --git a/src/a.ts b/src/a.ts')
    expect(textOf(rows[6] as RenderedLine)).toContain(' -   const sum = 1')
    expect(rows[6]?.spans.some(span => span.bg === 'del_word_bg')).toBe(true)
    expect(cellWidth(textOf(rows[6] as RenderedLine))).toBe(60)
    const empty = renderUnifiedDiff('', 40).map(textOf)
    expect(empty).toEqual([`${INDENT}  `])
  })

  it('sanitizes every line so control sequences never reach the row', () => {
    const dirty = [
      '--- a/file.ts',
      '+++ b/file.ts',
      '@@ -1,2 +1,2 @@',
      '-\told \x1b[31mred\x1b[0m line',
      '+\tnew \x07bell line',
    ].join('\n')
    const rows = renderUnifiedDiff(dirty, 80)
    for (const row of rows) {
      const text = textOf(row)
      expect(text).not.toContain('\x1b')
      expect(text).not.toContain('\x07')
      expect(text).not.toContain('\n')
    }
    expect(textOf(rows[3] as RenderedLine)).toContain('old red line')
    expect(textOf(rows[4] as RenderedLine)).toContain('new bell line')
  })

  it('keeps the one-row width invariant on hard input at every width from 24 to 120', () => {
    const nasty = [
      '--- a/file.ts',
      '+++ b/file.ts',
      '@@ -1,3 +1,3 @@',
      '-\tconst value = "日本語のテキスト" + x',
      '+\tconst value = "日本語のテキスト" + y',
      `-const long = ${'x'.repeat(200)}`,
      `+const long = ${'y'.repeat(200)}`,
      '-old \x1b[31mred\x1b[0m line',
      '+new \x07bell line',
      '... [truncated 99 more lines]',
    ].join('\n')
    for (let width = 24; width <= 120; width += 1) {
      for (const row of renderUnifiedDiff(nasty, width)) {
        const text = textOf(row)
        expect(cellWidth(text), `width ${width}: ${text}`).toBeLessThanOrEqual(width)
        expect(text).not.toContain('\x1b')
        expect(text).not.toContain('\x07')
        expect(text).not.toContain('\n')
        expect(row.decor).toBe(cellWidth(INDENT))
      }
    }
  })
})

/** The right-padding span of a shaded diff row (the last span, all spaces, line width). */
function spanOfPadding(row: RenderedLine): string | undefined {
  const last = row.spans[row.spans.length - 1]
  if (last === undefined || last.text.trim().length > 0) return undefined
  return last.bg
}

describe('diff palette entries', () => {
  it('gives the word backgrounds more contrast than the line backgrounds', () => {
    for (const name of ['dark', 'light'] as const) {
      const palette = PALETTES[name]
      expect(palette.add_word_bg).not.toBe(palette.add_bg)
      expect(palette.del_word_bg).not.toBe(palette.del_bg)
    }
    expect(PALETTES.dark.add_word_bg).toBe('#235C36')
    expect(PALETTES.dark.del_word_bg).toBe('#732A35')
    expect(PALETTES.light.add_word_bg).toBe('#AEE5BA')
    expect(PALETTES.light.del_word_bg).toBe('#F4B8B4')
  })
})

describe('terminal-native ANSI diff colours (H2)', () => {
  /** Resolve a colour token the way the renderer does: empty means terminal default (painted as none). */
  function resolveToken(palette: Record<string, string>, value: string | undefined): string | undefined {
    if (value === undefined) return undefined
    const resolved = palette[value] ?? value
    return resolved === '' ? undefined : resolved
  }

  it('never resolves a changed word to the same foreground and background colour under the ansi palette', () => {
    const ansi = findTheme('ansi')
    expect(ansi).toBeDefined()
    const palette = ansi!.palette as unknown as Record<string, string>
    const diff = ['--- a/src/a.ts', '+++ b/src/a.ts', '@@ -1,1 +1,1 @@', '-  const sum = 1', '+  const add = 1'].join('\n')
    const rows = renderUnifiedDiff(diff, 80)
    let sawAddWord = false
    let sawDelWord = false
    for (const row of rows) {
      for (const span of row.spans) {
        if (span.bg === 'add_word_bg') sawAddWord = true
        if (span.bg === 'del_word_bg') sawDelWord = true
        const fg = resolveToken(palette, span.color)
        const bg = resolveToken(palette, span.bg)
        // The old `blend('', 'green', 0.2)` fallback produced green text on a green band here.
        if (fg !== undefined && bg !== undefined) {
          expect(fg, `span ${JSON.stringify(span.text)} (${span.color} on ${span.bg})`).not.toBe(bg)
        }
      }
    }
    // The paired line really did produce changed-word spans, so the sweep covered them.
    expect(sawAddWord).toBe(true)
    expect(sawDelWord).toBe(true)
    // The word spans keep their bold emphasis; only the background token is empty (terminal default).
    const wordSpan = rows.flatMap(row => row.spans).find(span => span.bg === 'add_word_bg')
    expect(wordSpan).toMatchObject({ color: 'add', bg: 'add_word_bg', bold: true })
    expect(resolveToken(palette, 'add_word_bg')).toBeUndefined()
    expect(resolveToken(palette, 'del_word_bg')).toBeUndefined()
    // Truecolor palettes still keep a distinct, non-empty word background.
    for (const name of ['dark', 'light'] as const) {
      expect(resolveToken(PALETTES[name] as unknown as Record<string, string>, 'add_word_bg')).not.toBeUndefined()
    }
  })
})

describe('diff overlay (Wave 3C)', () => {
  const stagedDiff = [
    'diff --git a/src/a.ts b/src/a.ts',
    'index 1111111..2222222 100644',
    '--- a/src/a.ts',
    '+++ b/src/a.ts',
    '@@ -1,2 +1,2 @@',
    '-const sum = 1',
    '+const add = 1',
    '',
  ].join('\n')
  const unstagedDiff = [
    'diff --git a/src/a.ts b/src/a.ts',
    '--- a/src/a.ts',
    '+++ b/src/a.ts',
    '@@ -5,1 +5,1 @@',
    '-return 0',
    '+return 1',
    '',
  ].join('\n')

  function sample(over: Partial<WorkingTreeDiffOk> = {}): WorkingTreeDiffOk {
    return {
      ok: true,
      repoRoot: '/repo',
      branch: 'main',
      files: [
        { path: 'src/a.ts', added: 2, removed: 2, staged: true, unstaged: true },
        { path: 'notes.txt', added: 0, removed: 0, staged: false, unstaged: false, untracked: true },
      ],
      stagedDiff,
      unstagedDiff,
      untrackedFiles: ['notes.txt'],
      truncated: false,
      ...over,
    }
  }

  function allText(rows: readonly RenderedLine[]): string {
    return rows.map(textOf).join('\n')
  }

  it('shows the summary block, every section and word highlights on the all tab', () => {
    const rows = buildDiffOverlayLines(sample(), 'all', 80)
    const body = allText(rows)
    // Changed-files summary: path, counts and status tags.
    expect(body).toContain('Changed files')
    expect(body).toContain('src/a.ts +2 −2  staged · unstaged')
    expect(body).toContain('notes.txt  untracked')
    // Sections in order, with the untracked list last.
    const stagedAt = body.indexOf('Staged changes')
    const unstagedAt = body.indexOf('Unstaged changes')
    const untrackedAt = body.indexOf('Untracked files')
    expect(stagedAt).toBeGreaterThanOrEqual(0)
    expect(unstagedAt).toBeGreaterThan(stagedAt)
    expect(untrackedAt).toBeGreaterThan(unstagedAt)
    // Both diffs render with intra-line word highlights and the slim overlay indent.
    expect(rows.some(row => row.spans.some(span => span.bg === 'del_word_bg' && span.text === 'sum'))).toBe(true)
    expect(rows.some(row => row.spans.some(span => span.bg === 'add_word_bg' && span.text === 'add'))).toBe(true)
    expect(body).toContain(' + const add = 1')
    expect(body).toContain(' - return 0')
    // No blank spacer is left behind at the end.
    expect(rows.at(-1)?.spans.length).toBeGreaterThan(0)
  })

  it('filters each tab to its own sections and files', () => {
    const staged = buildDiffOverlayLines(sample(), 'staged', 80)
    const stagedText = allText(staged)
    expect(stagedText).toContain('Staged changes')
    expect(stagedText).not.toContain('Unstaged changes')
    expect(stagedText).not.toContain('Untracked files')
    expect(stagedText).toContain('src/a.ts +2 −2')
    expect(stagedText).not.toContain('notes.txt')
    expect(stagedText).toContain('const add = 1')
    expect(stagedText).not.toContain('return 1')

    const unstaged = buildDiffOverlayLines(sample(), 'unstaged', 80)
    const unstagedText = allText(unstaged)
    expect(unstagedText).not.toContain('Staged changes')
    expect(unstagedText).toContain('Unstaged changes')
    expect(unstagedText).toContain('Untracked files')
    expect(unstagedText).toContain('notes.txt')
    expect(unstagedText).toContain('return 1')
    expect(unstagedText).not.toContain('const add = 1')
    // No word highlight leaks over from the staged section.
    expect(unstaged.some(row => row.spans.some(span => span.bg === 'del_word_bg' && span.text === 'sum'))).toBe(false)
  })

  it('renders an empty-state row when a tab has nothing to show', () => {
    const clean: WorkingTreeDiffOk = {
      ok: true, repoRoot: '/repo', branch: 'main', files: [], stagedDiff: '', unstagedDiff: '', untrackedFiles: [], truncated: false,
    }
    expect(buildDiffOverlayLines(clean, 'all', 60).map(textOf)).toEqual(['  Working tree clean'])
    expect(buildDiffOverlayLines(clean, 'staged', 60).map(textOf)).toEqual(['  No staged changes'])
    expect(buildDiffOverlayLines(clean, 'unstaged', 60).map(textOf)).toEqual(['  No unstaged changes'])

    // Only unstaged work: the staged tab is empty while the unstaged one has content.
    const dirty = sample({ stagedDiff: '', files: [{ path: 'src/a.ts', added: 1, removed: 1, staged: false, unstaged: true }] })
    expect(allText(buildDiffOverlayLines(dirty, 'staged', 60))).toContain('No staged changes')
    const unstagedText = allText(buildDiffOverlayLines(dirty, 'unstaged', 60))
    expect(unstagedText).not.toContain('No unstaged changes')
    expect(unstagedText).toContain('Unstaged changes')
  })

  it('adds the truncation notice only when a rendered diff was cut at the byte cap', () => {
    const truncated = buildDiffOverlayLines(sample({ truncated: true }), 'all', 80)
    const notice = truncated.at(-1)
    expect(notice).toBeDefined()
    expect(textOf(notice as RenderedLine)).toBe('  [diff truncated at 512 KiB]')
    expect(notice?.spans.every(span => span.dim === true && span.italic === true)).toBe(true)
    expect(allText(buildDiffOverlayLines(sample(), 'all', 80))).not.toContain('[diff truncated')

    // A tab that renders no diff section does not claim the diff was truncated.
    const stagedEmpty = sample({ truncated: true, stagedDiff: '', files: [] })
    expect(allText(buildDiffOverlayLines(stagedEmpty, 'staged', 80))).not.toContain('[diff truncated')
  })

  it('draws the header with branch, file totals and the active tab indicator', () => {
    const all = diffOverlayHeader(sample(), 'all', 100)
    expect(textOf(all)).toContain(' Diff · main · 2 files +2 −2')
    expect(textOf(all)).toContain('[All] Unstaged Staged')
    expect(cellWidth(textOf(all))).toBe(100)
    expect(all.spans.find(span => span.text === '[All]')).toMatchObject({ color: 'accent', bold: true })

    const staged = diffOverlayHeader(sample(), 'staged', 100)
    expect(textOf(staged)).toContain('All Unstaged [Staged]')
    expect(textOf(staged)).not.toContain('[All]')
    const unstaged = diffOverlayHeader(sample(), 'unstaged', 100)
    expect(textOf(unstaged)).toContain('All [Unstaged] Staged')

    // One file reads singular.
    const one = diffOverlayHeader(sample({ files: [{ path: 'a.ts', added: 1, removed: 0, staged: false, unstaged: true }] }), 'all', 100)
    expect(textOf(one)).toContain('1 file ')
  })

  it('draws the footer with the key hints and the visible line range', () => {
    const top = diffOverlayFooter(0, 120, 30, 100)
    expect(textOf(top)).toContain('↑↓/jk scroll')
    expect(textOf(top)).toContain('PgUp/PgDn page')
    expect(textOf(top)).toContain('Tab switch')
    expect(textOf(top)).toContain('r refresh')
    expect(textOf(top)).toContain('Esc/q close')
    expect(textOf(top)).toContain('L1-30/120')
    expect(cellWidth(textOf(top))).toBe(100)

    expect(textOf(diffOverlayFooter(60, 120, 30, 100))).toContain('L61-90/120')
    // A scroll position past the end is clamped to the last page's start.
    expect(textOf(diffOverlayFooter(500, 120, 30, 100))).toContain('L120-120/120')
    // A short document clamps the end to its own length, and an empty one reports nothing.
    expect(textOf(diffOverlayFooter(0, 5, 30, 100))).toContain('L1-5/5')
    expect(textOf(diffOverlayFooter(0, 0, 30, 100))).toContain('L0-0/0')
  })

  it('keeps the header and footer to one row inside the width at every size from 24 to 120', () => {
    const diff = sample({ branch: 'feature/a-very-long-branch-name-that-never-fits' })
    for (let width = 24; width <= 120; width += 1) {
      for (const tab of ['all', 'unstaged', 'staged'] as const) {
        const header = textOf(diffOverlayHeader(diff, tab, width))
        expect(cellWidth(header), `header ${width}: ${header}`).toBeLessThanOrEqual(width)
        expect(header).not.toContain('\n')
      }
      for (const [scrollTop, total, viewport] of [[0, 120, 30], [90, 120, 30], [0, 0, 30], [3, 4, 30]] as const) {
        const footer = textOf(diffOverlayFooter(scrollTop, total, viewport, width))
        expect(cellWidth(footer), `footer ${width}: ${footer}`).toBeLessThanOrEqual(width)
        expect(footer).not.toContain('\n')
      }
    }
  })

  it('keeps every overlay row inside the width and free of escapes at widths 24 to 120', () => {
    const nasty: WorkingTreeDiffOk = {
      ok: true, repoRoot: '/repo', branch: 'main', truncated: true,
      files: [
        { path: `src/${'deep/'.repeat(20)}file.ts`, added: 3, removed: 3, staged: true, unstaged: true },
        { path: 'notes \x1b[31mred\x1b[0m.txt', added: 0, removed: 0, staged: false, unstaged: false, untracked: true },
      ],
      stagedDiff: [
        'diff --git a/file.ts b/file.ts',
        '--- a/file.ts',
        '+++ b/file.ts',
        '@@ -1,3 +1,3 @@',
        '-\tconst value = "日本語のテキスト" + x',
        '+\tconst value = "日本語のテキスト" + y',
        `-const long = ${'x'.repeat(200)}`,
        `+const long = ${'y'.repeat(200)}`,
        '-old \x1b[31mred\x1b[0m line',
        '+new \x07bell line',
        '... [truncated 99 more lines]',
      ].join('\n'),
      unstagedDiff: [
        '--- a/file.ts',
        '+++ b/file.ts',
        '@@ -1 +1 @@',
        '-a',
        '+b',
      ].join('\n'),
      untrackedFiles: [`notes/${'deep/'.repeat(30)}new file.txt`],
    }
    for (let width = 24; width <= 120; width += 1) {
      for (const tab of ['all', 'unstaged', 'staged'] as const) {
        const rows = buildDiffOverlayLines(nasty, tab, width)
        expect(rows.length).toBeGreaterThan(0)
        for (const row of rows) {
          const text = textOf(row)
          expect(cellWidth(text), `width ${width}: ${text}`).toBeLessThanOrEqual(width)
          expect(text).not.toContain('\x1b')
          expect(text).not.toContain('\x07')
          expect(text).not.toContain('\n')
        }
      }
    }
  })
})
