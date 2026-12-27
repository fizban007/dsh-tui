/**
 * Intra-line word diffing for the diff renderers: highlight the words that actually
 * changed inside a removed/added line pair instead of tinting the whole line the same.
 *
 * Pure and profile-agnostic: the only import is `./text.js` (span plumbing and width
 * measurement), so this module sits below the renderers and cannot form a cycle.
 */
import {
  cellWidth,
  fitText,
  mergeSpans,
  sanitizeTerminalText,
  type ClickTarget,
  type RenderedLine,
  type Span,
} from './text.js'
import type { WorkingTreeDiffOk } from '../core/gitDiff.js'
import { FREEHAND_RAIL } from './theme.js'

/** One run of a diff line: `changed` marks the words worth emphasising. */
export interface DiffSegment {
  text: string
  changed: boolean
}

/** Word runs (`foo`), whitespace runs and single punctuation characters. */
const TOKEN_PATTERN = /[\p{L}\p{N}_]+|\s+|[^\p{L}\p{N}_\s]/gu

/**
 * Split a line into diff tokens: word runs (`[\p{L}\p{N}_]+`), whitespace runs, and one
 * token per other character, so `foo(bar)` is `['foo', '(', 'bar', ')']` and a changed
 * argument highlights `bar` alone.
 */
export function tokenizeDiffLine(line: string): string[] {
  return line.match(TOKEN_PATTERN) ?? []
}

/** Above this many token pairs a line falls back to a whole-line tint. */
const LCS_CELL_LIMIT = 16_000
/** A pair must share this much of its shorter trimmed line (by character) to be word-diffed. */
const MIN_CHAR_RATIO = 0.3
/** Above this many line pairs a block falls back to positional pairing. */
const PAIR_BLOCK_LIMIT = 400
/** Lines below this token-overlap score are not treated as the same modified line. */
const PAIR_MIN_SCORE = 0.4
/**
 * Default gutter of {@link renderUnifiedDiff}: the FreeHand rail's subrow (` │    `, six
 * cells). Callers that render inside a themed rail pass `rail.subrowText` through
 * `opts.indent`, so the gutter always follows the active turn rail.
 */
const DEFAULT_INDENT = FREEHAND_RAIL.subrowText

function leadingWhitespaceLength(line: string): number {
  let index = 0
  while (index < line.length && /\s/.test(line[index] ?? '')) index += 1
  return index
}

/** The leading whitespace both lines share character for character. */
function sharedLeadingWhitespace(a: string, b: string): string {
  const limit = Math.min(leadingWhitespaceLength(a), leadingWhitespaceLength(b))
  let index = 0
  while (index < limit && a[index] === b[index]) index += 1
  return a.slice(0, index)
}

/** Shared characters over the shorter line (multiset, so repeated characters count once each). */
function characterSimilarity(a: string, b: string): number {
  const short = a.length <= b.length ? a : b
  const long = a.length <= b.length ? b : a
  if (short.length === 0) return 0
  const pool = new Map<string, number>()
  for (const ch of long) pool.set(ch, (pool.get(ch) ?? 0) + 1)
  let shared = 0
  for (const ch of short) {
    const left = pool.get(ch) ?? 0
    if (left > 0) {
      shared += 1
      pool.set(ch, left - 1)
    }
  }
  return shared / short.length
}

function pushSegment(segments: DiffSegment[], text: string, changed: boolean): void {
  if (text.length === 0) return
  const last = segments[segments.length - 1]
  if (last !== undefined && last.changed === changed) last.text += text
  else segments.push({ text, changed })
}

/**
 * Word-level diff of one removed/added line pair, or `undefined` when the two lines are
 * too different to word-diff (the caller then tints the whole line).
 *
 * The longest common subsequence of the two token lists decides which words are unchanged.
 * Shared leading whitespace is lifted out first so a re-indent cannot ruin the token
 * alignment, and a pair must share at least one non-whitespace token plus 30% of its
 * shorter trimmed line's characters — a complete rewrite must not light up stray
 * punctuation. Lines too large to LCS in reasonable time (a huge minified line) return
 * `undefined` rather than stalling the frame.
 */
export function computeWordDiff(
  oldLine: string,
  newLine: string,
): { oldSegments: DiffSegment[]; newSegments: DiffSegment[] } | undefined {
  if (oldLine === newLine) return undefined
  const lead = sharedLeadingWhitespace(oldLine, newLine)
  const oldRest = oldLine.slice(lead.length)
  const newRest = newLine.slice(lead.length)
  if (oldRest === newRest) return undefined
  const oldTokens = tokenizeDiffLine(oldRest)
  const newTokens = tokenizeDiffLine(newRest)
  // A line with no tokens on either side cannot share a word (and `0 <= limit` holds).
  if (oldTokens.length === 0 || newTokens.length === 0) return undefined
  if (oldTokens.length * newTokens.length > LCS_CELL_LIMIT) return undefined
  const newWords = new Set(newTokens.filter(token => token.trim().length > 0))
  if (!oldTokens.some(token => token.trim().length > 0 && newWords.has(token))) return undefined
  if (characterSimilarity(oldRest.trim(), newRest.trim()) < MIN_CHAR_RATIO) return undefined

  const rows = oldTokens.length
  const cols = newTokens.length
  const stride = cols + 1
  const dp = new Int32Array((rows + 1) * stride)
  for (let i = rows - 1; i >= 0; i -= 1) {
    for (let j = cols - 1; j >= 0; j -= 1) {
      const here = i * stride + j
      dp[here] = oldTokens[i] === newTokens[j]
        ? (dp[(i + 1) * stride + (j + 1)] ?? 0) + 1
        : Math.max(dp[(i + 1) * stride + j] ?? 0, dp[here + 1] ?? 0)
    }
  }
  const keepOld = new Array<boolean>(rows).fill(false)
  const keepNew = new Array<boolean>(cols).fill(false)
  let i = 0
  let j = 0
  while (i < rows && j < cols) {
    if (oldTokens[i] === newTokens[j]) {
      keepOld[i] = true
      keepNew[j] = true
      i += 1
      j += 1
    } else if ((dp[(i + 1) * stride + j] ?? 0) >= (dp[i * stride + (j + 1)] ?? 0)) {
      i += 1
    } else {
      j += 1
    }
  }

  const oldSegments: DiffSegment[] = []
  const newSegments: DiffSegment[] = []
  pushSegment(oldSegments, lead, false)
  pushSegment(newSegments, lead, false)
  for (let at = 0; at < rows; at += 1) pushSegment(oldSegments, oldTokens[at] ?? '', !keepOld[at])
  for (let at = 0; at < cols; at += 1) pushSegment(newSegments, newTokens[at] ?? '', !keepNew[at])
  if (!oldSegments.some(segment => segment.changed) && !newSegments.some(segment => segment.changed)) {
    return undefined
  }
  return { oldSegments, newSegments }
}

/** Case-insensitive, whitespace-free token set of one line, for pairing similar lines. */
function lineTokens(line: string): Set<string> {
  const set = new Set<string>()
  for (const token of tokenizeDiffLine(line)) {
    const word = token.trim().toLowerCase()
    if (word.length > 0) set.add(word)
  }
  return set
}

/** Sørensen–Dice overlap of two token sets: 1 for identical word sets, 0 for disjoint. */
function tokenOverlap(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
  if (a.size === 0 || b.size === 0) return 0
  let shared = 0
  for (const token of a) if (b.has(token)) shared += 1
  if (shared === 0) return 0
  return (2 * shared) / (a.size + b.size)
}

/**
 * Pair a contiguous block of removed lines with the added lines that follow it and word-diff
 * the pairs.
 *
 * Equal-length blocks pair one to one. An unequal block (an inserted or deleted line) uses
 * case-insensitive token overlap in monotonic order so one extra line does not shift every
 * pairing below it; very large blocks and lines too different from each other simply go
 * unpaired and keep the plain whole-line tint.
 */
interface DiffLinePair {
  delIndex?: number
  addIndex?: number
}

interface DiffBlockAlignment {
  delSegments: Map<number, DiffSegment[]>
  addSegments: Map<number, DiffSegment[]>
  /** Monotonic display pairing for side-by-side rows: each line appears in exactly one pair. */
  pairs: DiffLinePair[]
}

function alignDiffBlock(deletes: readonly string[], adds: readonly string[]): DiffBlockAlignment {
  const delSegments = new Map<number, DiffSegment[]>()
  const addSegments = new Map<number, DiffSegment[]>()
  const pairs: DiffLinePair[] = []
  const record = (delIndex: number, addIndex: number): void => {
    const diff = computeWordDiff(deletes[delIndex] ?? '', adds[addIndex] ?? '')
    if (diff === undefined) return
    delSegments.set(delIndex, diff.oldSegments)
    addSegments.set(addIndex, diff.newSegments)
  }
  if (deletes.length === 0 || adds.length === 0) {
    for (let at = 0; at < deletes.length; at += 1) pairs.push({ delIndex: at })
    for (let at = 0; at < adds.length; at += 1) pairs.push({ addIndex: at })
    return { delSegments, addSegments, pairs }
  }
  if (deletes.length === adds.length) {
    for (let at = 0; at < deletes.length; at += 1) {
      record(at, at)
      pairs.push({ delIndex: at, addIndex: at })
    }
    return { delSegments, addSegments, pairs }
  }
  if (deletes.length * adds.length > PAIR_BLOCK_LIMIT) {
    const paired = Math.min(deletes.length, adds.length)
    for (let at = 0; at < paired; at += 1) {
      record(at, at)
      pairs.push({ delIndex: at, addIndex: at })
    }
    for (let at = paired; at < deletes.length; at += 1) pairs.push({ delIndex: at })
    for (let at = paired; at < adds.length; at += 1) pairs.push({ addIndex: at })
    return { delSegments, addSegments, pairs }
  }

  const delSets = deletes.map(lineTokens)
  const addSets = adds.map(lineTokens)
  const rows = deletes.length
  const cols = adds.length
  const stride = cols + 1
  const overlapAt = (i: number, j: number): number => tokenOverlap(
    delSets[i] ?? new Set<string>(),
    addSets[j] ?? new Set<string>(),
  )
  // best[i][j]: the highest total overlap reachable pairing deletes[i..] with adds[j..] in order.
  const best = new Float64Array((rows + 1) * stride)
  for (let i = rows - 1; i >= 0; i -= 1) {
    for (let j = cols - 1; j >= 0; j -= 1) {
      const overlap = overlapAt(i, j)
      let value = Math.max(best[(i + 1) * stride + j] ?? 0, best[i * stride + (j + 1)] ?? 0)
      if (overlap >= PAIR_MIN_SCORE) {
        const paired = overlap + (best[(i + 1) * stride + (j + 1)] ?? 0)
        if (paired > value) value = paired
      }
      best[i * stride + j] = value
    }
  }
  let i = 0
  let j = 0
  while (i < rows && j < cols) {
    const overlap = overlapAt(i, j)
    const paired = overlap + (best[(i + 1) * stride + (j + 1)] ?? 0)
    const here = best[i * stride + j] ?? 0
    if (overlap >= PAIR_MIN_SCORE && here >= paired - 1e-9 && here <= paired + 1e-9) {
      record(i, j)
      pairs.push({ delIndex: i, addIndex: j })
      i += 1
      j += 1
      continue
    }
    if (here <= (best[(i + 1) * stride + j] ?? 0) + 1e-9) {
      pairs.push({ delIndex: i })
      i += 1
    } else {
      pairs.push({ addIndex: j })
      j += 1
    }
  }
  while (i < rows) {
    pairs.push({ delIndex: i })
    i += 1
  }
  while (j < cols) {
    pairs.push({ addIndex: j })
    j += 1
  }
  return { delSegments, addSegments, pairs }
}

export function pairDiffBlock(
  deletes: readonly string[],
  adds: readonly string[],
): { delSegments: Map<number, DiffSegment[]>; addSegments: Map<number, DiffSegment[]> } {
  const { delSegments, addSegments } = alignDiffBlock(deletes, adds)
  return { delSegments, addSegments }
}

/**
 * Render one removed/added line's text: unchanged runs carry the line tint (`add`/`del`
 * over `add_bg`/`del_bg`), changed runs the richer word background plus bold. `segments`
 * of `undefined` renders the whole text as one unchanged run. Strictly clamped to
 * `maxWidth` terminal cells (grapheme-safe, with a trailing `…` when clipped) and stripped
 * of every control sequence, so a row built from this can never overflow or escape.
 */
export function renderDiffTextSpans(
  text: string,
  kind: 'add' | 'del',
  segments: readonly DiffSegment[] | undefined,
  maxWidth: number,
): { spans: Span[]; width: number } {
  const limit = Number.isFinite(maxWidth) ? Math.max(0, Math.floor(maxWidth)) : 0
  if (limit === 0) return { spans: [], width: 0 }
  const source: readonly DiffSegment[] = segments === undefined ? [{ text, changed: false }] : segments
  const out: Span[] = []
  let used = 0
  for (const segment of source) {
    // One terminal row only: a newline (a `\r` the sanitizer normalized) is a space here.
    const clean = sanitizeTerminalText(segment.text).replace(/\n/g, ' ')
    if (clean.length === 0) continue
    const room = limit - used
    if (room <= 0) break
    const style: Omit<Span, 'text'> = segment.changed
      ? { color: kind, bg: `${kind}_word_bg`, bold: true }
      : { color: kind, bg: `${kind}_bg` }
    const cells = cellWidth(clean)
    if (cells <= room) {
      out.push({ text: clean, ...style })
      used += cells
      continue
    }
    // Clamp strictly to the room left, keeping the `…` inside the budget.
    const clipped = fitText(clean, room)
    out.push({ text: clipped, ...style })
    used += cellWidth(clipped)
    break
  }
  return { spans: mergeSpans(out), width: used }
}

/**
 * Render a unified diff string as terminal rows: `diff`/`index`/`---`/`+++` headers, `@@`
 * hunks, context lines, `-`/`+` bodies and the `... [truncated` marker, with paired
 * intra-line word diffs on every contiguous `-`/`+` block.
 *
 * `opts.indent` replaces the default five-cell gutter (a slim indent serves the `/diff`
 * overlay); `opts.target` makes every row clickable. Every line is sanitized and clamped
 * to `width`, so the renderer keeps the one-row-per-line width invariant on any input.
 */
export function renderUnifiedDiff(
  diff: string,
  width: number,
  opts: { indent?: string; target?: ClickTarget } = {},
): RenderedLine[] {
  const indent = opts.indent ?? DEFAULT_INDENT
  const indentWidth = cellWidth(indent)
  const max = Math.max(8, Math.floor(Number.isFinite(width) ? width : 8) - indentWidth - 2)
  const rawLines = diff.split('\n')
  const rows: RenderedLine[] = []
  let inHunk = false
  // File headers (`+++`/`---`) only count outside a hunk: inside a hunk a line like
  // `+++count` or `----` is content added/removed by the patch.
  const isAdd = (raw: string): boolean => raw.startsWith('+') && (inHunk || !raw.startsWith('+++'))
  const isDel = (raw: string): boolean => raw.startsWith('-') && (inHunk || !raw.startsWith('---'))

  const pushRow = (raw: string, kind: 'add' | 'del' | 'other', segments?: readonly DiffSegment[]): void => {
    const add = kind === 'add'
    const del = kind === 'del'
    const header = !add && !del
      && (raw.startsWith('+++') || raw.startsWith('---') || raw.startsWith('diff ') || raw.startsWith('index '))
    const hunk = !add && !del && raw.startsWith('@@')
    const truncated = !add && !del && raw.startsWith('... [truncated')
    const sign = add ? '+' : del ? '-' : ' '
    const bg = add ? 'add_bg' : del ? 'del_bg' : undefined
    const color = add ? 'add' : del ? 'del' : hunk ? 'accent' : undefined
    const display = add || del ? raw.slice(1) : raw

    let body: Span[]
    let bodyWidth: number
    if (add || del) {
      if (segments !== undefined) {
        const rendered = renderDiffTextSpans(display, add ? 'add' : 'del', segments, max)
        body = rendered.spans
        bodyWidth = rendered.width
      } else {
        const shown = fitText(sanitizeTerminalText(display).replace(/\n/g, ' '), max)
        body = [{ text: shown, color: add ? 'add' : 'del', bg: add ? 'add_bg' : 'del_bg' }]
        bodyWidth = cellWidth(shown)
      }
    } else {
      const shown = fitText(sanitizeTerminalText(display), max)
      body = [{
        text: shown,
        ...(color === undefined ? { dim: true } : { color }),
        ...(header || hunk || truncated ? { dim: true } : {}),
        ...(truncated ? { italic: true } : {}),
      }]
      bodyWidth = cellWidth(shown)
    }

    const spans: Span[] = [
      // A whitespace-only indent (the spineless rail) stays plain cells: no rule colour.
      { text: indent, ...(indent.trim().length === 0 ? {} : { color: 'rule' as const }), ...(bg === undefined ? {} : { bg }) },
      { text: sign, color: color ?? 'dim', bold: true, ...(bg === undefined ? {} : { bg }) },
      { text: ' ', ...(bg === undefined ? {} : { bg }) },
      ...body,
    ]
    const used = indentWidth + 2 + bodyWidth
    if (bg !== undefined && used < width) spans.push({ text: ' '.repeat(width - used), bg })
    rows.push({
      spans: mergeSpans(spans),
      decor: indentWidth,
      ...(opts.target === undefined ? {} : { click: opts.target }),
    })
  }

  let index = 0
  while (index < rawLines.length) {
    const raw = rawLines[index] ?? ''
    if (raw.startsWith('@@')) inHunk = true
    else if (raw.startsWith('diff --git ') || raw.startsWith('... [truncated')) inHunk = false
    if (isDel(raw)) {
      // A contiguous block of removed lines followed by added lines: pair them for word diffs.
      let endOfDels = index
      const deletes: string[] = []
      while (endOfDels < rawLines.length && isDel(rawLines[endOfDels] ?? '')) {
        deletes.push((rawLines[endOfDels] ?? '').slice(1))
        endOfDels += 1
      }
      let endOfAdds = endOfDels
      const adds: string[] = []
      while (endOfAdds < rawLines.length && isAdd(rawLines[endOfAdds] ?? '')) {
        adds.push((rawLines[endOfAdds] ?? '').slice(1))
        endOfAdds += 1
      }
      const { delSegments, addSegments } = pairDiffBlock(deletes, adds)
      for (let at = 0; at < deletes.length; at += 1) {
        pushRow(rawLines[index + at] ?? '', 'del', delSegments.get(at))
      }
      for (let at = 0; at < adds.length; at += 1) {
        pushRow(rawLines[endOfDels + at] ?? '', 'add', addSegments.get(at))
      }
      index = endOfAdds
      continue
    }
    if (isAdd(raw)) {
      pushRow(raw, 'add', undefined)
      index += 1
      continue
    }
    pushRow(raw, 'other')
    index += 1
  }
  return rows
}

// ---- wide side-by-side diff layout -------------------------------------------------------- //

/** The `/diff` overlay's layout modes: unified (default) or wide side-by-side. */
export type DiffLayout = 'unified' | 'split'

/** Alias for {@link DiffLayout} matching the overlay state's `view` wording. */
export type DiffView = DiffLayout

/** Minimum terminal width for the side-by-side split layout; narrower falls back to unified. */
export const DIFF_SPLIT_MIN_WIDTH = 140

/** Normalize the optional layout argument accepted by the overlay helpers. */
export function normalizeDiffLayout(input: unknown): DiffLayout {
  if (input === 'split') return 'split'
  if (input !== null && typeof input === 'object') {
    const record = input as { layout?: unknown; view?: unknown }
    if (record.layout === 'split' || record.view === 'split') return 'split'
  }
  return 'unified'
}

/** Whether the side-by-side layout is active at this width (split requested AND width >= 140). */
export function splitDiffActive(layout: DiffLayout, width: number): boolean {
  return layout === 'split' && overlayWidth(width) >= DIFF_SPLIT_MIN_WIDTH
}

/**
 * Render one unified diff string as side-by-side terminal rows when the overlay has room
 * (width >= {@link DIFF_SPLIT_MIN_WIDTH}); narrower widths gracefully fall back to
 * {@link renderUnifiedDiff}. Each hunk keeps its full-width file/hunk headers; change
 * blocks pair old/deletions on the left and new/additions on the right around a `│`
 * divider, with context rows shown on both sides, old/new line-number gutters, and the
 * same intra-line word-diff highlights the unified layout uses. Every row is sanitized,
 * padded to exactly `width` cells and one terminal row tall.
 */
export function renderSplitDiff(
  diff: string,
  width: number,
  opts: { indent?: string; target?: ClickTarget } = {},
): RenderedLine[] {
  const w = overlayWidth(width)
  if (w < DIFF_SPLIT_MIN_WIDTH) return renderUnifiedDiff(diff, width, opts)
  const indent = opts.indent ?? DEFAULT_INDENT
  const indentWidth = cellWidth(indent)
  const divider = ' │ '
  const dividerWidth = cellWidth(divider)
  const totalWidth = w
  const columnsWidth = Math.max(8, totalWidth - indentWidth - dividerWidth)
  const leftWidth = Math.floor(columnsWidth / 2)
  const rightWidth = columnsWidth - leftWidth
  const rawLines = diff.split('\n')
  const hunkPattern = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/
  let maxLine = 1
  for (const raw of rawLines) {
    const match = hunkPattern.exec(raw)
    if (match === null) continue
    const oldCount = match[2] === undefined ? 1 : Math.max(0, Number(match[2]))
    const newCount = match[4] === undefined ? 1 : Math.max(0, Number(match[4]))
    maxLine = Math.max(
      maxLine,
      Number(match[1]) + Math.max(0, oldCount - 1),
      Number(match[3]) + Math.max(0, newCount - 1),
    )
  }
  const lineScale = Math.max(maxLine, rawLines.length)
  const numW = Math.max(3, String(Number.isFinite(lineScale) ? lineScale : 1).length)
  const gutterWidth = numW + 3
  const leftTextWidth = Math.max(1, leftWidth - gutterWidth)
  const rightTextWidth = Math.max(1, rightWidth - gutterWidth)
  const indentSpan: Span = {
    text: indent,
    ...(indent.trim().length === 0 ? {} : { color: 'rule' as const }),
  }

  const plainSpans = (spans: readonly Span[]): string => spans.map(span => span.text).join('')
  // Direct callers can pass an over-wide indent or huge hunk metadata; always clamp to the
  // requested width before padding so no split row can ever exceed the terminal width.
  const padRow = (spans: Span[]): Span[] => {
    const clamped = clampSpans(spans, totalWidth)
    const used = cellWidth(plainSpans(clamped))
    if (used >= totalWidth) return clamped
    return [...clamped, { text: ' '.repeat(totalWidth - used) }]
  }
  const makeRow = (spans: Span[]): RenderedLine => ({
    spans: mergeSpans(padRow(spans)),
    decor: indentWidth,
    ...(opts.target === undefined ? {} : { click: opts.target }),
  })
  const headerRow = (raw: string): RenderedLine => {
    const hunk = raw.startsWith('@@')
    const truncated = raw.startsWith('... [truncated')
    const shown = fitText(
      sanitizeTerminalText(raw).replace(/\n/g, ' '),
      Math.max(0, totalWidth - indentWidth),
    )
    const body: Span[] = [{
      text: shown,
      ...(hunk ? { color: 'accent' as const } : {}),
      ...(hunk || truncated ? { dim: true } : {}),
      ...(truncated ? { italic: true } : {}),
      ...(!hunk && !truncated && !raw.startsWith('+++') && !raw.startsWith('---')
        && !raw.startsWith('diff ') && !raw.startsWith('index ') ? { dim: true } : {}),
    }]
    return makeRow([indentSpan, ...body])
  }
  const blankSide = (sideWidth: number): Span[] => [{ text: ' '.repeat(sideWidth) }]
  const fitSide = (spans: Span[], sideWidth: number, fillBg?: Span['bg']): Span[] => {
    const clamped = clampSpans(spans, sideWidth)
    const used = cellWidth(plainSpans(clamped))
    if (used >= sideWidth) return clamped
    return [...clamped, { text: ' '.repeat(sideWidth - used), ...(fillBg === undefined ? {} : { bg: fillBg }) }]
  }
  const sideSpans = (
    sideWidth: number,
    textWidth: number,
    kind: 'add' | 'del' | 'context' | 'blank',
    lineNumber: number | undefined,
    text: string,
    segments: readonly DiffSegment[] | undefined,
  ): Span[] => {
    if (kind === 'blank' || lineNumber === undefined) return blankSide(sideWidth)
    const sign = kind === 'add' ? '+' : kind === 'del' ? '-' : ' '
    const numText = String(Math.max(0, Math.trunc(lineNumber))).padStart(numW, ' ')
    if (kind === 'context') {
      const shown = fitText(sanitizeTerminalText(text).replace(/\n/g, ' '), textWidth)
      const spans: Span[] = [
        { text: numText, dim: true },
        { text: ` ${sign} `, dim: true },
        { text: shown, dim: true },
      ]
      const used = cellWidth(shown)
      if (used < textWidth) spans.push({ text: ' '.repeat(textWidth - used) })
      return fitSide(spans, sideWidth)
    }
    const bg = kind === 'add' ? 'add_bg' : 'del_bg'
    let bodySpans: Span[]
    let bodyWidth: number
    if (segments !== undefined) {
      const rendered = renderDiffTextSpans(text, kind, segments, textWidth)
      bodySpans = rendered.spans
      bodyWidth = rendered.width
    } else {
      const shown = fitText(sanitizeTerminalText(text).replace(/\n/g, ' '), textWidth)
      bodySpans = shown.length === 0 ? [] : [{ text: shown, color: kind, bg }]
      bodyWidth = cellWidth(shown)
    }
    const spans: Span[] = [
      { text: numText, color: kind, bg },
      { text: ` ${sign} `, color: kind, bg },
      ...bodySpans,
    ]
    if (bodyWidth < textWidth) spans.push({ text: ' '.repeat(textWidth - bodyWidth), bg })
    return fitSide(spans, sideWidth, bg)
  }
  const splitRow = (
    left: { kind: 'add' | 'del' | 'context' | 'blank'; lineNumber?: number; text?: string; segments?: readonly DiffSegment[] },
    right: { kind: 'add' | 'del' | 'context' | 'blank'; lineNumber?: number; text?: string; segments?: readonly DiffSegment[] },
  ): RenderedLine => makeRow([
    indentSpan,
    ...sideSpans(leftWidth, leftTextWidth, left.kind, left.lineNumber, left.text ?? '', left.segments),
    { text: divider, color: 'rule' },
    ...sideSpans(rightWidth, rightTextWidth, right.kind, right.lineNumber, right.text ?? '', right.segments),
  ])

  const rows: RenderedLine[] = []
  let oldLine = 1
  let newLine = 1
  let inHunk = false
  const isAdd = (raw: string): boolean => raw.startsWith('+') && (inHunk || !raw.startsWith('+++'))
  const isDel = (raw: string): boolean => raw.startsWith('-') && (inHunk || !raw.startsWith('---'))
  let index = 0
  while (index < rawLines.length) {
    const raw = rawLines[index] ?? ''
    const hunk = hunkPattern.exec(raw)
    if (hunk !== null) {
      oldLine = Number(hunk[1])
      newLine = Number(hunk[3])
      inHunk = true
      rows.push(headerRow(raw))
      index += 1
      continue
    }
    if (isDel(raw) || isAdd(raw)) {
      const oldStart = oldLine
      const newStart = newLine
      const deletes: string[] = []
      const adds: string[] = []
      let end = index
      while (end < rawLines.length && (isDel(rawLines[end] ?? '') || isAdd(rawLines[end] ?? ''))) {
        const nextRaw = rawLines[end] ?? ''
        if (isDel(nextRaw)) deletes.push(nextRaw.slice(1))
        else adds.push(nextRaw.slice(1))
        end += 1
      }
      const { delSegments, addSegments, pairs } = alignDiffBlock(deletes, adds)
      for (const pair of pairs) {
        const left = pair.delIndex === undefined
          ? { kind: 'blank' as const }
          : {
              kind: 'del' as const,
              lineNumber: oldStart + pair.delIndex,
              text: deletes[pair.delIndex] ?? '',
              segments: delSegments.get(pair.delIndex),
            }
        const right = pair.addIndex === undefined
          ? { kind: 'blank' as const }
          : {
              kind: 'add' as const,
              lineNumber: newStart + pair.addIndex,
              text: adds[pair.addIndex] ?? '',
              segments: addSegments.get(pair.addIndex),
            }
        rows.push(splitRow(left, right))
      }
      oldLine = oldStart + deletes.length
      newLine = newStart + adds.length
      index = end
      continue
    }
    if (inHunk && raw.startsWith(' ')) {
      const text = raw.slice(1)
      rows.push(splitRow(
        { kind: 'context', lineNumber: oldLine, text },
        { kind: 'context', lineNumber: newLine, text },
      ))
      oldLine += 1
      newLine += 1
      index += 1
      continue
    }
    if (raw.startsWith('diff --git ') || raw.startsWith('... [truncated')) inHunk = false
    rows.push(headerRow(raw))
    index += 1
  }
  return rows
}

// ---- the `/diff` overlay ------------------------------------------------------------------ //

/** The `/diff` overlay's tabs: everything changed, the working tree, or the index. */
export type DiffTab = 'all' | 'unstaged' | 'staged'

/** Tab order: the `Tab` cycle and the header indicator walk this list. */
export const DIFF_TABS: readonly DiffTab[] = ['all', 'unstaged', 'staged']

/** Short labels of {@link DIFF_TABS}, as the header shows them. */
const DIFF_TAB_LABELS: Record<DiffTab, string> = { all: 'All', unstaged: 'Unstaged', staged: 'Staged' }

/** Slim gutter of the overlay's diff rows: the diff is the content, the chrome is two rows. */
const OVERLAY_INDENT = ' '

/** Notice shown when a diff stream hit the reader's byte cap. */
const OVERLAY_TRUNCATED_NOTE = '[diff truncated at 512 KiB]'

/** The keys the overlay's footer advertises. */
const OVERLAY_FOOTER_HINT = '↑↓/jk scroll · PgUp/PgDn page · Tab switch · r refresh · Esc/q close'

/** Normalize a width to whole cells (a non-finite width falls back to a safe narrow value). */
function overlayWidth(width: number): number {
  const cells = Number.isFinite(width) ? Math.floor(width) : 8
  return Math.max(0, cells)
}

/**
 * Clamp styled spans to strictly `width` terminal cells on one row: every span is
 * sanitized (a newline becomes a space), a clipped tail carries a `…` inside the budget,
 * and nothing past the edge is emitted. The header, footer and summary rows all go
 * through this, so the one-row-per-line width invariant holds at any terminal size.
 */
function clampSpans(spans: readonly Span[], width: number): Span[] {
  const limit = overlayWidth(width)
  if (limit <= 0) return []
  const out: Span[] = []
  let used = 0
  for (const span of spans) {
    const clean = sanitizeTerminalText(span.text).replace(/\n/g, ' ')
    if (clean.length === 0) continue
    const room = limit - used
    if (room <= 0) break
    const cells = cellWidth(clean)
    if (cells <= room) {
      out.push({ ...span, text: clean })
      used += cells
      continue
    }
    out.push({ ...span, text: fitText(clean, room) })
    break
  }
  return mergeSpans(out)
}

/**
 * The rows of the `/diff` overlay for one tab: a compact changed-files summary (path,
 * `+A −R`, `staged`/`unstaged`/`untracked` tags), then the staged, unstaged and untracked
 * sections as unified diffs rendered with intra-line word highlights (`renderUnifiedDiff`
 * behind the slim one-cell indent).
 *
 * `all` covers staged + unstaged + untracked, `unstaged` the working tree plus untracked
 * files, `staged` the index alone. A tab with nothing to show gets its empty-state row
 * (`No staged changes` / `No unstaged changes` / `Working tree clean`) instead of a blank
 * screen, and a byte-capped read carries a dim `[diff truncated at 512 KiB]` notice.
 */
export function buildDiffOverlayLines(
  diff: WorkingTreeDiffOk,
  tab: DiffTab,
  width: number,
  layoutInput: DiffLayout | { layout?: DiffLayout; view?: DiffLayout } = 'unified',
): RenderedLine[] {
  const w = overlayWidth(width)
  const layout = normalizeDiffLayout(layoutInput)
  const rows: RenderedLine[] = []
  const showStaged = tab === 'all' || tab === 'staged'
  const showUnstaged = tab === 'all' || tab === 'unstaged'
  // A diff stream ends in a newline; dropping it keeps `renderUnifiedDiff` from emitting a
  // blank row for the trailing newline.
  const stagedDiff = showStaged ? diff.stagedDiff.replace(/\n+$/, '') : ''
  const unstagedDiff = showUnstaged ? diff.unstagedDiff.replace(/\n+$/, '') : ''
  const untrackedFiles = showUnstaged ? diff.untrackedFiles : []
  const hasStaged = stagedDiff.trim().length > 0
  const hasUnstaged = unstagedDiff.trim().length > 0
  const hasUntracked = untrackedFiles.length > 0
  const files = diff.files.filter(file => (tab === 'all'
    ? true
    : tab === 'staged' ? file.staged : file.unstaged || file.untracked === true))

  if (files.length > 0) {
    rows.push({ spans: clampSpans([{ text: '  Changed files', color: 'accent', bold: true }], w), decor: 2 })
    for (const file of files) {
      const spans: Span[] = [{ text: `  ${sanitizeTerminalText(file.path)}` }]
      if (file.added > 0 || file.removed > 0) {
        spans.push({ text: ` +${file.added}`, color: 'ok' }, { text: ` −${file.removed}`, color: 'err' })
      }
      const tags: string[] = []
      if (file.staged) tags.push('staged')
      if (file.unstaged) tags.push('unstaged')
      if (file.untracked === true) tags.push('untracked')
      if (tags.length > 0) spans.push({ text: `  ${tags.join(' · ')}`, dim: true })
      rows.push({ spans: clampSpans(spans, w), decor: 2 })
    }
    rows.push({ spans: [] })
  }

  const pushSection = (title: string, body: string): void => {
    rows.push({ spans: clampSpans([{ text: `  ${title}`, color: 'accent', bold: true }], w), decor: 2 })
    rows.push(...(layout === 'split'
      ? renderSplitDiff(body, w, { indent: OVERLAY_INDENT })
      : renderUnifiedDiff(body, w, { indent: OVERLAY_INDENT })))
    rows.push({ spans: [] })
  }

  if (hasStaged) pushSection('Staged changes', stagedDiff)
  if (hasUnstaged) pushSection('Unstaged changes', unstagedDiff)
  if (hasUntracked) {
    rows.push({ spans: clampSpans([{ text: '  Untracked files', color: 'accent', bold: true }], w), decor: 2 })
    for (const path of untrackedFiles) {
      rows.push({ spans: clampSpans([{ text: `  ${sanitizeTerminalText(path)}` }], w), decor: 2 })
    }
    rows.push({ spans: [] })
  }

  if (!hasStaged && !hasUnstaged && !hasUntracked) {
    const message = tab === 'staged'
      ? 'No staged changes'
      : tab === 'unstaged' ? 'No unstaged changes' : 'Working tree clean'
    rows.push({ spans: clampSpans([{ text: `  ${message}`, dim: true }], w), decor: 2 })
  }
  if (diff.truncated && (hasStaged || hasUnstaged)) {
    rows.push({ spans: clampSpans([{ text: `  ${OVERLAY_TRUNCATED_NOTE}`, dim: true, italic: true }], w), decor: 2 })
  }
  // No spacer after the last section: the footer follows the content directly.
  while (rows.length > 0 && (rows[rows.length - 1]?.spans.length ?? 0) === 0) rows.pop()
  return rows
}

/**
 * The `/diff` overlay's top row: ` Diff · <branch> · <N> files (+A −R)` and the tab
 * indicator (`[All] Unstaged Staged`), clamped strictly to `width`.
 */
export function diffOverlayHeader(
  diff: WorkingTreeDiffOk,
  tab: DiffTab,
  width: number,
  layoutInput: DiffLayout | { layout?: DiffLayout; view?: DiffLayout } = 'unified',
): RenderedLine {
  const w = overlayWidth(width)
  const layout = normalizeDiffLayout(layoutInput)
  const splitActive = splitDiffActive(layout, w)
  const count = diff.files.length
  const added = diff.files.reduce((sum, file) => sum + file.added, 0)
  const removed = diff.files.reduce((sum, file) => sum + file.removed, 0)
  const branch = sanitizeTerminalText(diff.branch).replace(/\n/g, ' ')
  const left: Span[] = [
    { text: ' Diff', color: 'accent', bold: true },
    { text: ' · ', dim: true },
    { text: branch, bold: true },
    { text: ' · ', dim: true },
    { text: `${count} file${count === 1 ? '' : 's'}`, dim: true },
    { text: ` +${added}`, color: 'ok' },
    { text: ` −${removed}`, color: 'err' },
  ]
  if (layout === 'split') {
    left.push(splitActive
      ? { text: ' · Split', color: 'accent', bold: true }
      : { text: ` · split needs ≥${DIFF_SPLIT_MIN_WIDTH} cols`, dim: true })
  }
  const right: Span[] = []
  DIFF_TABS.forEach((name, index) => {
    if (index > 0) right.push({ text: ' ' })
    const label = DIFF_TAB_LABELS[name]
    right.push(name === tab ? { text: `[${label}]`, color: 'accent', bold: true } : { text: label, dim: true })
  })
  const leftWidth = cellWidth(left.map(span => span.text).join(''))
  const rightWidth = cellWidth(right.map(span => span.text).join(''))
  if (leftWidth + 1 + rightWidth <= w) {
    return {
      spans: mergeSpans([...left, { text: ' '.repeat(w - leftWidth - rightWidth) }, ...right]),
      decor: 1,
    }
  }
  return { spans: clampSpans([...left, { text: ' ' }, ...right], w), decor: 1 }
}

/**
 * The `/diff` overlay's bottom row: the keys that drive it and the visible line range
 * (`L1-30/120`), clamped strictly to `width`.
 */
export function diffOverlayFooter(
  scrollTop: number,
  totalLines: number,
  viewportHeight: number,
  width: number,
  layoutInput: DiffLayout | { layout?: DiffLayout; view?: DiffLayout } = 'unified',
): RenderedLine {
  const w = overlayWidth(width)
  const layout = normalizeDiffLayout(layoutInput)
  const splitActive = splitDiffActive(layout, w)
  const lines = Math.max(0, Math.floor(Number.isFinite(totalLines) ? totalLines : 0))
  const viewport = Math.max(1, Math.floor(Number.isFinite(viewportHeight) ? viewportHeight : 1))
  const top = Math.max(0, Math.min(Math.floor(Number.isFinite(scrollTop) ? scrollTop : 0), Math.max(0, lines - 1)))
  const first = lines === 0 ? 0 : top + 1
  const last = lines === 0 ? 0 : Math.min(lines, top + viewport)
  const position = `L${first}-${last}/${lines}`
  const footerHint = layout === 'split'
    ? splitActive
      ? `${OVERLAY_FOOTER_HINT} · s unified`
      : `split needs ≥${DIFF_SPLIT_MIN_WIDTH} cols · s unified`
    : `${OVERLAY_FOOTER_HINT} · s split`
  const left: Span[] = [{ text: ` ${footerHint}`, dim: true }]
  const right: Span[] = [{ text: position, color: 'accent', bold: true }]
  const leftWidth = cellWidth(footerHint) + 1
  const rightWidth = cellWidth(position)
  if (leftWidth + 1 + rightWidth <= w) {
    return {
      spans: mergeSpans([...left, { text: ' '.repeat(w - leftWidth - rightWidth) }, ...right]),
      decor: 1,
    }
  }
  return { spans: clampSpans([...left, { text: ' ' }, ...right], w), decor: 1 }
}
