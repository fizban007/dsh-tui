/** Log grammar after Microsoft FreeHand (MIT) (`freehand/ui.py`): thread, banded user turns, cards, diffs, receipts. */
import { formatImageBadge } from '../core/images.js'
import { diffCounts, diffLines, parseArgs, toolArgSummary, type DiffLine, type FileDiff } from '../core/tools.js'
import {
  BRAND_NAME, FREEHAND_RAIL, LOGO_WIDTH, PALETTES, logoRowSpans, logoRows, railOf,
  type BannerStyle, type DensityStyle, type Palette, type TurnRail,
} from './theme.js'
import type { Item, SessionState, ShellItem, WorkerProgress } from '../core/session.js'
import { LOCAL_SHELL_MAX_BYTES, LOCAL_SHELL_TAIL_LINES } from '../core/shell.js'
import type { LogContext, ProfileExtension, ToolEntry } from '../profiles/types.js'
import { markdownLines, streamingMarkdownLines } from './markdown.js'
import { pairDiffBlock, renderDiffTextSpans, renderUnifiedDiff, type DiffSegment } from './diff.js'
import { FOOTER_SPINNER } from './chrome.js'

import {
  cellWidth, clampRow, decorOf, duration, fitText, graphemeSegments, graphemeWidth, gutter, kfmt, mergeSpans, padText,
  pastTense, plain, reasoningTitle, sanitizeRow, sanitizeTerminalText, shortPath, wrapParagraphs, wrapSpans,
} from './text.js'
import type { ClickTarget, FoldOverrides, RenderedLine, Span } from './text.js'

// The row grammar builds on the pure primitives in `./text.js` (the span/row types, cell
// measurement, wrapping and sanitization). Re-exported here so every existing importer of
// this module keeps working untouched.
export {
  cellWidth, clampRow, decorOf, duration, fitText, graphemeSegments, graphemeWidth, gutter, kfmt, mergeSpans, padText,
  pastTense, plain, reasoningTitle, sanitizeRow, sanitizeRowCached, sanitizeTerminalText, shortPath, wrapParagraphs,
  wrapSpans, type ClickTarget, type FoldOverrides, type RenderedLine, type Span,
} from './text.js'
/**
 * A profile's argument-summary hook, as `headerSpans` consumes it: given a tool name
 * and its parsed arguments, the one-line summary the profile wants shown (or
 * `undefined` to keep the core's own formatting).
 */
export type ArgSummaryHook = (name: string, args: Record<string, unknown>) => string | undefined

/**
 * The extension a render falls back to when neither the caller nor the session named
 * one: a profile that contributes nothing (the seam allows every hook to be absent).
 *
 * The core renderers do not look a profile up by name any more: resolving it here meant
 * importing the profile registry, which imports the profiles, which import this module —
 * a cycle. The controller resolves the profile once and hands it down (`state.
 * profileExtension`, or the explicit `profile` argument its callers pass).
 */
const EMPTY_PROFILE: ProfileExtension = { id: 'core' }

/** The profile a render belongs to: the explicit argument, the session's, or the empty one. */
function activeProfileOf(state: SessionState, profile?: ProfileExtension): ProfileExtension {
  // `SessionState` is generic over the profile extension (`src/core/session.ts` types it as
  // `unknown` so the session types stay free of the profile seam): narrow it here once.
  return profile ?? (state.profileExtension as ProfileExtension | undefined) ?? EMPTY_PROFILE
}

// ---- Markdown (CommonMark/GFM, see markdown.ts) ---------------------------------------------------------------- //
//
// The renderer lives in `markdown.ts` so the row grammar (this file) and the markdown
// grammar (marked plus our gutters, code frames and tables) stay separate concerns. These
// re-exports keep every existing importer working.
export { inlineSpans, markdownLines } from './markdown.js'

// ---- bash runs: FreeHand's command kinds and summary line -------------------------------------------------------- //
const KINDS: Record<string, [string, string, string, string]> = {
  search: ['Searching for', 'Searched for', 'pattern', 'patterns'],
  read: ['Reading', 'Read', 'file', 'files'],
  list: ['Listing', 'Listed', 'directory', 'directories'],
  edit: ['Editing', 'Edited', 'file', 'files'],
  write: ['Writing', 'Wrote', 'file', 'files'],
  run: ['Running', 'Ran', 'shell command', 'shell commands'],
  tool: ['Calling', 'Called', 'tool', 'tools'],
}
const SEARCH = new Set(['grep', 'rg', 'ag', 'ack', 'find', 'fd', 'git grep'])
const READ = new Set(['cat', 'head', 'tail', 'less', 'more', 'nl', 'wc', 'bat'])
const LIST = new Set(['ls', 'tree', 'du', 'exa', 'eza'])
const WRITES = /(?<![0-9&])>>?\s*(?!\/dev\/null\b|&)\S|\btee\b|\bsed\s+(?:-\w+\s+)*-i|\s-(?:delete|exec)\b/
export function commandKind(command: string): string {
  if (WRITES.test(command)) return 'run'
  for (const seg of command.trim().split(/\s*(?:&&|\|\||;|\||\n)\s*/)) {
    const words = seg.trim().split(/\s+/).filter(Boolean)
    if (words.length === 0 || ['cd', 'export', 'set', 'source', '.', 'pushd', 'popd'].includes(words[0] ?? '')) continue
    const first = words[0] === 'git' && words[1] === 'grep' ? 'git grep' : words[0] ?? ''
    return SEARCH.has(first) ? 'search' : READ.has(first) ? 'read' : LIST.has(first) ? 'list' : 'run'
  }
  return 'run'
}

function countSpans(kinds: string[], active: boolean): Span[] {
  const counts: Record<string, number> = {}
  for (const kind of kinds) { if (KINDS[kind] !== undefined) counts[kind] = (counts[kind] ?? 0) + 1 }
  const spans: Span[] = []
  let first = true
  for (const kind of Object.keys(KINDS)) {
    const count = counts[kind]
    if (count === undefined) continue
    const [doing, did, one, many] = KINDS[kind] ?? ['', '', '', '']
    const verb = active ? doing : did
    const text = first ? verb : `, ${verb.charAt(0).toLowerCase()}${verb.slice(1)}`
    spans.push({ text: `${text} ` }, { text: String(count), bold: true }, { text: ` ${count === 1 ? one : many}` })
    first = false
  }
  if (active) spans.push({ text: '…' })
  return spans
}

export function summarySpans(commands: string[], active: boolean): Span[] {
  return countSpans(commands.map(commandKind), active)
}

const TOOL_KINDS: Record<string, string> = {
  bash: 'run', pwsh: 'run',
  read: 'read', read_image: 'read',
  grep: 'search', glob: 'search',
  ls: 'list', list: 'list', list_dir: 'list',
  edit: 'edit', apply_patch: 'edit', multi_edit: 'edit',
  write: 'write',
}

/** Classify a non-bash tool call into the same summary vocabulary as shell commands. */
export function toolKind(name: string): string { return TOOL_KINDS[name] ?? 'tool' }

export function toolSummarySpans(names: string[], active: boolean): Span[] {
  return countSpans(names.map(toolKind), active)
}

// ---- log items ---------------------------------------------------------------------------------------------------- //
// The render context is declared by the profile seam (`src/profiles/types.ts`) because a
// profile's renderers take it as their argument; re-exported here for existing importers.
export type { LogContext } from '../profiles/types.js'

/**
 * The startup banner in the requested {@link BannerStyle}.
 *
 * `full` draws the logo wordmark beside the metadata block, `compact` is one clamped
 * metadata row (`dsh-tui` · profile · cwd) for short terminals, and `hidden` emits
 * no rows at all — the composer then leaves no spacer behind for a block that drew nothing.
 */
function bannerLines(
  item: Extract<Item, { kind: 'banner' }>,
  width: number,
  p: Palette,
  banner: BannerStyle = 'full',
): RenderedLine[] {
  if (banner === 'hidden') return []
  if (banner === 'compact') {
    const spans: Span[] = [
      { text: '  ' },
      { text: BRAND_NAME, bold: true },
      { text: ' · ', dim: true },
      { text: item.profile, bold: true, color: 'accent' },
      // An aliased profile that points at another dsh profile names it, as on the full banner.
      ...(item.dshProfile !== undefined && item.dshProfile !== item.profile ? [{ text: ` · dsh profile ${item.dshProfile}`, dim: true }] : []),
      { text: ' · ', dim: true },
      { text: shortPath(item.cwd), dim: true },
    ]
    // One row always: only the first wrapped row of the bar is kept, clamped to the width.
    return [sanitizeRow(wrapSpans(spans, width)[0] ?? { spans: [] }, width)]
  }
  const beside: Span[][] = [
    [],
    [
      { text: BRAND_NAME, bold: true },
      { text: `  v${item.version}`, dim: true },
      ...(item.dshVersion === undefined || item.dshVersion.length === 0
        ? []
        : [{ text: ' · ', dim: true }, { text: `dsh v${item.dshVersion}`, dim: true }]),
    ],
    // Blank row: one line of breathing room between the wordmark block and the profile.
    [],
    [
      { text: 'profile ', dim: true },
      { text: item.profile, bold: true, color: 'accent' },
      // An aliased profile that points at another dsh profile names it as the dsh profile, so
      // the row does not read `profile fast · profile flare`.
      ...(item.dshProfile !== undefined && item.dshProfile !== item.profile ? [{ text: ` · dsh profile ${item.dshProfile}`, dim: true }] : []),
    ],
    [{ text: [item.model, item.effort ?? 'default', item.provider].filter(part => part.length > 0).join(' · '), dim: true }],
    [{ text: shortPath(item.cwd), dim: true }],
  ]
  const drawn = width >= LOGO_WIDTH + 24
  // Every banner row is clamped to the terminal: a long cwd or model name beside the
  // wordmark must not push a row past the right edge (which wraps it in fullscreen).
  if (!drawn) {
    return beside.slice(1).map(spans => sanitizeRow(wrapSpans([{ text: '  ' }, ...spans], width)[0] ?? { spans: [] }, width))
  }
  const logo = logoRows(p)
  const rows = Math.max(logo.length, beside.length)
  const out: RenderedLine[] = []
  for (let i = 0; i < rows; i++) {
    const spans: Span[] = [{ text: '  ' }]
    const row = logo[i]
    // Each logo row is drawn as quantized gradient-stop spans (at most LOGO_GRADIENT_STOPS
    // Ink <Text> nodes per row) instead of one node per character: the printed wordmark,
    // its width and the spectrum sweep stay the same while frame 1 measures ~8 spans per
    // row rather than ~24 single cells (v0.6.2 P6).
    if (row !== undefined) spans.push(...logoRowSpans(row))
    else spans.push({ text: ' '.repeat(LOGO_WIDTH) })
    const text = beside[i]
    if (text !== undefined && text.length > 0) spans.push({ text: '   ' }, ...text)
    out.push(sanitizeRow({ spans: mergeSpans(spans) }, width))
  }
  return out
}

function bashArgs(call: Extract<Item, { kind: 'tool-call' }>): string {
  const args = parseArgs(call.args)
  const command = args?.command
  return typeof command === 'string' ? command : call.args
}

export function statusText(result: Extract<Item, { kind: 'tool-result' }>): string {
  const time = result.durationMs === undefined ? '' : `${(result.durationMs / 1000).toFixed(1)}s`
  if (result.status === 'ok') return time
  const why = result.errorText ?? 'failed'
  return time.length > 0 ? `${why} · ${time}` : why
}

export function headerSpans(name: string, argsJson: string, width: number, meta?: Span[], argSummary?: ArgSummaryHook): Span[] {
  const edge = Math.min(width, 110) - 1
  const metaWidth = meta === undefined ? 0 : cellWidth(plain(meta))
  const room = edge - 4 - (metaWidth > 0 ? metaWidth + 2 : 0)
  let parts: Span[]
  if (name === 'bash') {
    const args = parseArgs(argsJson)
    const command = typeof args?.command === 'string' ? args.command : argsJson
    const lines = command.trim().split('\n')
    const notes: Span[] = []
    if (lines.length > 1) notes.push({ text: ` +${lines.length - 1} line${lines.length > 2 ? 's' : ''}`, dim: true })
    const textRoom = room - 2 - cellWidth(plain(notes))
    parts = [{ text: '$ ', color: 'shell' }, { text: fitText(lines[0] ?? '', Math.max(textRoom, 12)) }, ...notes]
  } else {
    const parsed = parseArgs(argsJson)
    // A profile may know what a tool's arguments mean (a worker's mission, a search
    // query); the core falls back to the raw arguments when it does not.
    const summary = parsed === undefined ? undefined : argSummary?.(name, parsed)
    let argsText: string
    if (summary !== undefined && summary.length > 0) argsText = summary
    else {
      try { argsText = parsed === undefined ? argsJson : JSON.stringify(parsed) } catch { argsText = argsJson }
    }
    parts = [{ text: name, bold: true }, { text: `(${fitText(argsText, Math.max(room - name.length - 2, 12))})` }]
  }
  const used = cellWidth(plain(parts)) + 4
  const spans: Span[] = [...parts]
  if (meta !== undefined) spans.push({ text: ' '.repeat(Math.max(2, edge - used - metaWidth)) }, ...meta)
  return spans
}

/**
 * Per-`FileDiff` memo of its LCS diff and added/removed counts (v0.5.6 Phase 2).
 *
 * A collapsed tool group only wants `+N −M`, yet it ran `diffLines` (an O(n·m) LCS over the two
 * texts) for every file of every entry on every rebuild — the file diffs ride on the tool-result
 * items, so a `WeakMap` keyed by the `FileDiff` object caches that work for as long as the
 * result lives and lets the render reuse the same diff rows when the group is expanded.
 */
const fileDiffCache = new WeakMap<FileDiff, { diff: DiffLine[]; added: number; removed: number }>()

/** The cached diff and counts for one file diff (computed once per `FileDiff` object). */
function fileDiffSummary(file: FileDiff): { diff: DiffLine[]; added: number; removed: number } {
  const hit = fileDiffCache.get(file)
  if (hit !== undefined) return hit
  const diff = diffLines(file.oldText, file.newText)
  const counts = diffCounts(diff)
  const summary = { diff, added: counts.added, removed: counts.removed }
  fileDiffCache.set(file, summary)
  return summary
}

export function diffViewLines(files: FileDiff[], width: number, expanded: boolean, rail: TurnRail = FREEHAND_RAIL): RenderedLine[] {
  const out: RenderedLine[] = []
  for (const file of files) {
    const { diff, added, removed } = fileDiffSummary(file)
    out.push({ spans: [...rail.subrow(), { text: fitText(sanitizeTerminalText(file.path), Math.max(width - 16, 16)), bold: true }, { text: ` +${added}`, color: 'ok' }, { text: ` −${removed}`, color: 'err' }], decor: rail.subrowWidth })
    const cap = expanded ? 400 : 24
    const diffRoom = Math.max(8, width - rail.subrowWidth - 2)
    const rows = diff.slice(0, cap)
    // Intra-line word emphasis: each contiguous run of removed lines followed by added lines
    // is paired, so a rename inside a line lights only the words that changed. Runs that do
    // not pair meaningfully keep the whole-line tint.
    const delSegments = new Map<number, DiffSegment[]>()
    const addSegments = new Map<number, DiffSegment[]>()
    let scan = 0
    while (scan < rows.length) {
      if (rows[scan]?.type !== 'del') {
        scan += 1
        continue
      }
      const delStart = scan
      const deletes: string[] = []
      while (scan < rows.length && rows[scan]?.type === 'del') {
        deletes.push(rows[scan]?.text ?? '')
        scan += 1
      }
      const addStart = scan
      const adds: string[] = []
      while (scan < rows.length && rows[scan]?.type === 'add') {
        adds.push(rows[scan]?.text ?? '')
        scan += 1
      }
      const paired = pairDiffBlock(deletes, adds)
      for (const [at, segments] of paired.delSegments) delSegments.set(delStart + at, segments)
      for (const [at, segments] of paired.addSegments) addSegments.set(addStart + at, segments)
    }
    for (let at = 0; at < rows.length; at += 1) {
      const line = rows[at]
      if (line === undefined) continue
      const sign = line.type === 'add' ? '+' : line.type === 'del' ? '-' : ' '
      const bg = line.type === 'add' ? 'add_bg' : line.type === 'del' ? 'del_bg' : undefined
      const color = line.type === 'add' ? 'add' : line.type === 'del' ? 'del' : undefined
      if (bg !== undefined && color !== undefined) {
        // Added/removed body: the shared word-diff renderer clamps to the room left and
        // neutralizes every control sequence, then the row pads with the plain line tint.
        const kind = line.type === 'add' ? 'add' : 'del'
        const body = renderDiffTextSpans(line.text, kind, kind === 'add' ? addSegments.get(at) : delSegments.get(at), diffRoom)
        const used = rail.subrowWidth + 2 + body.width
        const spans: Span[] = [
          ...rail.subrow({ bg }),
          { text: sign, color, bold: true, bg },
          { text: ' ', bg },
          ...body.spans,
        ]
        if (used < width) spans.push({ text: ' '.repeat(width - used), bg })
        out.push({ spans, decor: rail.subrowWidth })
        continue
      }
      // One long source line would otherwise widen the row past the terminal: clamp it the
      // way `unifiedDiffLines` does, and neutralize any escape it carries.
      const shown = fitText(sanitizeTerminalText(line.text), diffRoom)
      const spans: Span[] = [
        ...rail.subrow(),
        { text: sign, color: 'dim', bold: true },
        { text: ' ' },
        { text: shown, dim: true },
      ]
      out.push({ spans, decor: rail.subrowWidth })
    }
  }
  return out
}

export function unifiedDiffLines(diff: string, width: number, target?: ClickTarget, rail: TurnRail = FREEHAND_RAIL): RenderedLine[] {
  return renderUnifiedDiff(diff, width, {
    indent: rail.subrowText,
    ...(target === undefined ? {} : { target }),
  })
}

function toolGroupLines(entries: ToolEntry[], ctx: LogContext, open: boolean, key: string, shell: boolean): RenderedLine[] {
  const { width, profile } = ctx
  const rail = railOf(ctx)
  const target: ClickTarget = { kind: 'tool', key, expanded: open }
  const running = entries.some(entry => entry.result === undefined)
  const entryFailed = (entry: ToolEntry): boolean => {
    const result = entry.result
    if (result === undefined) return false
    return result.status === 'error' || profile?.tools?.isToolResultFailure?.(entry.call.name, result.output) === true
  }
  /** A finished result's status text: the profile may relabel it (`worker failed`). */
  const statusFor = (result: Extract<Item, { kind: 'tool-result' }>): string =>
    profile?.tools?.statusText?.(result) ?? statusText(result)
  const failed = entries.filter(entryFailed)
  const out: RenderedLine[] = []
  if (open) {
    entries.forEach((entry, index) => {
      if (index > 0) out.push(rail.spacer(true))
      const result = entry.result
      const bad = entryFailed(entry)
      const meta: Span[] = result === undefined
        ? [{ text: 'running', color: 'accent' }]
        : [{ text: statusFor(result), ...(bad ? { color: 'err' } : { dim: true }) }]
      // `headerSpans` sizes itself to the width it is given, while the branch gutter the row
      // prepends is 4 more cells: the room it gets is what the gutter leaves behind.
      const branchRoom = Math.max(8, width - rail.branchWidth)
      out.push({
        spans: clampRow([...rail.branch(), ...headerSpans(shell ? 'bash' : entry.call.name, entry.call.args, branchRoom, meta, profile?.tools?.toolArgSummary)], width),
        decor: rail.branchWidth,
      })
      if (shell) {
        const lines = bashArgs(entry.call).trim().split('\n')
        for (const extra of lines.slice(1)) {
          out.push(...gutter(rail.bar(), [{ text: `  ${extra}` }], width))
        }
      }
      if (result === undefined) {
        if (!shell && entry.progress !== undefined) {
          for (const step of entry.progress.steps.slice(-3)) {
            // `gutter` accounts for the mark on BOTH the first row and its continuations;
            // wrapping the already-marked spans and prepending the mark again overflowed the
            // terminal by the mark's width on every wrapped row.
            out.push(...gutter(rail.subrow(), [{ text: `↳ ${step}`, dim: true }], width))
          }
        }
        return
      }
      if (!shell) {
        // A profile may format a finished result itself (a worker's summary, pins and
        // diff); the core keeps its raw-output card when the hook declines.
        const rendered = profile?.tools?.renderToolResult?.(entry, ctx, open, target)
        if (rendered !== undefined) {
          out.push(...rendered)
          if (result.diffs !== undefined) {
            for (const line of diffViewLines(result.diffs, width, open, rail)) out.push(line)
          }
          return
        }
      }
      const body = result.output.replace(/\n+$/, '')
      const bodyLines = body.length === 0 ? (shell ? ['(no output)'] : []) : body.split('\n')
      const shown = bodyLines.length > 500 ? [...bodyLines.slice(0, 500), `… +${bodyLines.length - 500} lines`] : bodyLines
      const color = result.status === 'error' && !shell ? { color: 'err' } : { dim: true }
      const bodyMark: Span[] = rail.subrow()
      for (const line of shown) {
        out.push(...gutter(bodyMark, [{ text: line, ...color }], width))
      }
      if (!shell && result.diffs !== undefined) {
        for (const line of diffViewLines(result.diffs, width, open, rail)) out.push(line)
        const hiddenDiffs = result.diffs.some(file => fileDiffSummary(file).diff.length > 400)
        if (hiddenDiffs) out.push({ spans: [...rail.subrow(), { text: '… more diff lines', dim: true }], decor: rail.subrowWidth })
      }
    })
    return out.map(line => ({ ...line, click: target }))
  }
  const summary = shell
    ? summarySpans(entries.map(entry => bashArgs(entry.call)), running)
    : toolSummarySpans(entries.map(entry => entry.call.name), running)
  if (failed.length > 0) summary.push({ text: ` · ${failed.length} failed`, color: 'err' })
  if (!shell) {
    const latestProgress = [...entries].reverse().find(entry => entry.result === undefined && entry.progress !== undefined)?.progress
    const lastStep = latestProgress?.steps[latestProgress.steps.length - 1]
    if (lastStep !== undefined) summary.push({ text: ` · ${lastStep}`, dim: true })
    let added = 0
    let removed = 0
    for (const entry of entries) {
      for (const file of entry.result?.diffs ?? []) {
        const counts = fileDiffSummary(file)
        added += counts.added
        removed += counts.removed
      }
      const result = entry.result
      if (result !== undefined) {
        const extra = profile?.tools?.extraDiffCounts?.(entry.call.name, result.output)
        if (extra !== undefined) {
          added += extra.added
          removed += extra.removed
        }
      }
    }
    if (added > 0) summary.push({ text: ` +${added}`, color: 'ok' })
    if (removed > 0) summary.push({ text: ` −${removed}`, color: 'err' })
  }
  out.push(...gutter(rail.branch(), summary, width, rail.bar()))
  const FAILED_SHOWN = 3
  for (const entry of failed.slice(0, FAILED_SHOWN)) {
    const result = entry.result!
    const meta: Span[] = [{ text: statusFor(result), color: 'err' }]
    // The six-cell gutter is part of the row: give `headerSpans` only the room that is left,
    // then clamp as a belt so a long argument summary can never spill past the terminal.
    const failureGutter: Span[] = rail.subrow()
    const failureRoom = Math.max(8, width - rail.subrowWidth)
    out.push({
      spans: clampRow([...failureGutter, ...headerSpans(shell ? 'bash' : entry.call.name, entry.call.args, failureRoom, meta, profile?.tools?.toolArgSummary)], width),
      decor: rail.subrowWidth,
    })
    const tail = result.output.replace(/\n+$/, '').split('\n')
    const shown = tail.length <= 8 ? tail : [`… +${tail.length - 7} earlier lines (ctrl+o for all of it)`, ...tail.slice(-7)]
    const tailMark: Span[] = rail.deepSubrow()
    for (const line of shown) {
      out.push(...gutter(tailMark, [{ text: line, dim: true }], width))
    }
  }
  if (failed.length > FAILED_SHOWN) out.push({ spans: [...rail.subrow(), { text: `… and ${failed.length - FAILED_SHOWN} more failed (click or ctrl+o to expand)`, dim: true }], decor: rail.subrowWidth })
  return out.map(line => ({ ...line, click: target }))
}

/** The cursor state a render threads from one item to the next. */
interface RenderState {
  printed: boolean
  inTurn: boolean
  inReply: boolean
  silentTurn: boolean
}

/**
 * One fold-map read a cached turn's render performed, with the value it saw.
 *
 * Fold state is per turn: toggling one reasoning/tool/worker/turn fold re-renders only the
 * turn whose recorded reads changed, so every other settled turn's rows stay reusable by
 * identity (v0.5.6 Phase 1). Recording the exact lookups (through the wrapper
 * {@link recordingFolds}) means no per-turn fold-key bookkeeping has to duplicate the
 * renderers' own key conventions.
 */
interface FoldRead {
  map: 'reasoning' | 'tools' | 'turns'
  key: number | string
  value: boolean | undefined
}

/**
 * The render cursor a cached turn depends on entering it: whether any block was emitted
 * before it (the composer's leading-spacer rule), whether a turn was open and whether the
 * last emitted block was an assistant reply (continuation tracking).
 */
interface UnitCursor {
  hasPrev: boolean
  inTurn: boolean
  inReply: boolean
}

/**
 * One finalized turn (the items up to and including one `turn-end`) and the rows it drew.
 *
 * A turn's rows depend only on its own item slice, its own fold reads, its entering cursor,
 * whether it read profile state, its open tool calls and the structural render inputs (which
 * invalidate the whole unit list when they change). Everything about the transcript *before*
 * or *after* the turn is a line offset the composer adds, which is what lets a fold toggle
 * re-render one turn while every untouched turn keeps its very `RenderedLine` objects.
 */
interface CachedUnit {
  /** The turn's items, by identity (compared element-wise on reuse). */
  items: Item[]
  /** Rows the turn contributed, including its own leading spacer when one was emitted. */
  lines: RenderedLine[]
  /** Item offset within the turn → line offset relative to the turn's first row. */
  itemLines: number[]
  /**
   * Consumed tool-result item id → line offset relative to the turn's first row. A group
   * draws its results out of transcript order, so a result after the turn closed was
   * consumed by rows this unit already holds (audit M1); reuse shifts these by the unit's
   * own base line.
   */
  consumedLines: Map<number, number>
  /** Tool results outside the turn slice that its groups consumed, identity-checked on reuse. */
  consumedItems: Array<{ index: number; item: Item }>
  /** User-turn offsets relative to the turn's first row. */
  turnOffsets: TurnOffset[]
  enter: UnitCursor
  exit: UnitCursor
  /** Tool calls in this turn with no result when it was rendered. */
  openCalls: string[]
  /** The fold-map lookups this turn's render performed and the values it saw. */
  foldReads: FoldRead[]
  /** Whether the render read `ctx.profileState` (its rows then depend on it). */
  usedProfileState: boolean
}

/**
 * Memo for {@link buildLogLines}. `App` keeps one per mount and hands it in on every
 * frame, which is what keeps a long transcript interactive: the 50 ms activity tick
 * changes nothing but the clock, so the whole render is reused on an identity check,
 * and an item that arrives only re-renders from the last completed `turn-end` on.
 * Every entry is invalidated when the width, the folding or the palette changes.
 */
export interface LogRenderCache {
  /** Width the cached lines were wrapped to (NaN before the first render). */
  width: number
  expanded: boolean
  thinking: SessionState['thinking']
  /**
   * Live worker progress feeds the running lanes. Kept beside the structural key rather
   * than inside it: a progress event changes nothing a completed turn rendered, so it
   * only re-renders the open turn instead of the whole transcript.
   */
  workerProgress: SessionState['workerProgress']
  /**
   * The active profile's own per-session state, kept beside `workerProgress` for the
   * same reason: a live subagent step changes only the running lane in the open turn,
   * so the finalized prefix stays reusable.
   */
  profileState: SessionState['profileState']
  palette: Palette | undefined
  /** The profile extension the rows were rendered for (identity check: lanes and item kinds). */
  profile: ProfileExtension | undefined
  reasoning: ReadonlyMap<number, boolean> | undefined
  tools: ReadonlyMap<string, boolean> | undefined
  turns: ReadonlyMap<number, boolean> | undefined
  /** The working directory the cached rows' file hyperlinks were resolved against. */
  cwd: string | undefined
  /** The transcript the cached lines were rendered from (identity check). */
  items: Item[] | undefined
  lines: RenderedLine[] | undefined
  /** Line offset where the still-mutable tail of the last render began. */
  liveLine: number | undefined
  /** The item index that tail began at (identity check for the cached offset). */
  liveItem: number | undefined
  /** Where each user turn starts in `lines` (the timeline rail's ticks). */
  turnOffsets: TurnOffset[] | undefined
  /**
   * The per-turn cache: one entry per turn of the transcript (items up to and including a
   * `turn-end`) and the rows it produced, so a fold toggle re-renders only the turn(s) it
   * touched and every untouched turn keeps its `RenderedLine` objects (v0.5.6 Phase 1).
   *
   * Indexed by turn ordinal, with `undefined` for a turn that could not be cached on the
   * previous render (it held streaming reasoning/assistant rows inside the live tail). The
   * placeholder keeps every later turn aligned with its own `prevUnits[unitIndex]` entry,
   * so one uncached turn no longer costs the cache for every turn after it (audit LOW #2).
   */
  units: Array<CachedUnit | undefined> | undefined
  /**
   * The clock (`LogContext.now`) the cached rows were rendered with.
   *
   * A running worker or subagent lane animates from the clock while it waits on a tool
   * call, so a clock-only tick must re-render that lane even when nothing else changed —
   * but only when a lane is actually animating: with no live lane the identity fast path
   * still answers on a clock tick, and with one the settled prefix stays reusable.
   */
  now: number | undefined
  /** The turn rail the cached rows were rendered with (a theme swap re-renders). */
  rail: TurnRail | undefined
  /** The startup banner style the cached rows were rendered with. */
  banner: BannerStyle | undefined
  /** The transcript density the cached rows were rendered with. */
  density: DensityStyle | undefined
  /** Whether per-turn timestamp labels were rendered. */
  timestamps: boolean
  /** The timestamp formatter the cached rows were rendered with (test seam identity). */
  formatTimestamp: ((epochMs: number) => string | undefined) | undefined
  /** Whether the cached rows included the transient streaming tail. */
  includeStreaming: boolean
  /**
   * The resolved live reasoning text of the last render (a string, never the `state.live`
   * object: the 50 ms tick hands a fresh object with identical content, and a reference
   * check would defeat the identity fast path).
   */
  liveReasoning: string
  /** The resolved streaming reply/draft text of the last render (string, same reason). */
  liveText: string
}

/** A fresh, cold cache for {@link buildLogLines}. */
export function createLogRenderCache(): LogRenderCache {
  return {
    width: Number.NaN,
    expanded: false,
    thinking: 'titles',
    workerProgress: undefined,
    profileState: undefined,
    palette: undefined,
    profile: undefined,
    reasoning: undefined,
    tools: undefined,
    turns: undefined,
    cwd: undefined,
    items: undefined,
    lines: undefined,
    liveLine: undefined,
    liveItem: undefined,
    turnOffsets: undefined,
    units: undefined,
    now: undefined,
    rail: undefined,
    banner: undefined,
    density: undefined,
    timestamps: false,
    formatTimestamp: undefined,
    includeStreaming: false,
    liveReasoning: '',
    liveText: '',
  }
}

/**
 * Whether the cache was built for this width, thinking mode, palette, profile, rail and
 * streaming mode — the structural inputs every rendered row depends on (fold maps are NOT
 * part of it: each cached turn validates the fold reads it actually made).
 * `workerProgress` and `profileState` are checked on their own (see
 * {@link buildLogLinesSplit}).
 */
function renderKeyMatches(
  cache: LogRenderCache,
  width: number,
  expanded: boolean,
  state: SessionState,
  palette: Palette,
  profile: ProfileExtension,
  rail: TurnRail,
  banner: BannerStyle,
  density: DensityStyle,
  timestamps: boolean,
  formatTimestamp: ((epochMs: number) => string | undefined) | undefined,
  includeStreaming: boolean,
): boolean {
  return cache.width === width
    && cache.expanded === expanded
    && cache.thinking === state.thinking
    && cache.palette === palette
    && cache.profile === profile
    && cache.rail === rail
    && cache.banner === banner
    && cache.density === density
    && cache.timestamps === timestamps
    && cache.formatTimestamp === formatTimestamp
    && cache.includeStreaming === includeStreaming
    // File hyperlinks resolve against the session's cwd: a `/cwd` change re-renders them.
    && cache.cwd === state.cwd
}

/** The fold value a recorded read resolves to in `folds` right now. */
function foldValue(folds: FoldOverrides, read: FoldRead): boolean | undefined {
  if (read.map === 'reasoning') return folds.reasoning?.get(read.key as number)
  if (read.map === 'tools') return folds.tools?.get(read.key as string)
  return folds.turns?.get(read.key as number)
}

/**
 * Fold overrides whose maps record every lookup made through them.
 *
 * A cached turn stores the reads its render performed (see {@link CachedUnit.foldReads});
 * reuse compares each recorded read's value against the current fold maps. Renderers only
 * ever call `.get` on these maps, so the wrapper is a drop-in `ReadonlyMap`.
 */
function recordingFolds(folds: FoldOverrides, reads: FoldRead[]): FoldOverrides {
  const wrap = <K extends number | string>(map: ReadonlyMap<K, boolean> | undefined, name: FoldRead['map']): ReadonlyMap<K, boolean> => ({
    get: (key: K): boolean | undefined => {
      const value = map?.get(key)
      reads.push({ map: name, key, value })
      return value
    },
  } as unknown as ReadonlyMap<K, boolean>)
  return {
    reasoning: wrap<number>(folds.reasoning, 'reasoning'),
    tools: wrap<string>(folds.tools, 'tools'),
    turns: wrap<number>(folds.turns, 'turns'),
  }
}

/**
 * Whether one cached turn still renders exactly as it did.
 *
 * The turn's item slice must be the same objects, its entering cursor (leading spacer,
 * open turn, continuation) the same, every fold read it made must resolve to the value it
 * saw, the profile state it read (if any) must be unchanged, and no tool call that was open
 * when it rendered may have a result now (a result landing changes the group's rows; an
 * open call that is still open depends on `workerProgress`).
 */
function unitReusable(
  unit: CachedUnit,
  start: number,
  items: Item[],
  results: Map<string, Extract<Item, { kind: 'tool-result' }>>,
  folds: FoldOverrides,
  enter: UnitCursor,
  progressSame: boolean,
  profileStateSame: boolean,
  animatingClock: boolean,
): boolean {
  if (unit.items.length === 0 || start + unit.items.length > items.length) return false
  for (let index = 0; index < unit.items.length; index += 1) {
    if (unit.items[index] !== items[start + index]) return false
  }
  if (unit.enter.hasPrev !== enter.hasPrev || unit.enter.inTurn !== enter.inTurn || unit.enter.inReply !== enter.inReply) {
    return false
  }
  for (const read of unit.foldReads) {
    if (!Object.is(foldValue(folds, read), read.value)) return false
  }
  if (unit.openCalls.some(callId => results.has(callId))) return false
  // A still-open call reads live progress — and an animating lane reads the clock — so a
  // turn holding one is only reusable while neither moved.
  if (unit.openCalls.length > 0 && (!progressSame || animatingClock)) return false
  if (unit.usedProfileState && !profileStateSame) return false
  for (const consumed of unit.consumedItems) {
    if (items[consumed.index] !== consumed.item) return false
  }
  return true
}

/**
 * Where one user turn starts in the rendered transcript: the timeline rail draws a tick
 * per entry, `Alt+↑/↓` jumps the viewport between them, and the rewind/search UI can
 * name the prompt. Recorded as the prompt's rows are laid out.
 */
export interface TurnOffset {
  /** The `user` item's id. */
  id: number
  /** Line index of the turn's first prompt row in the rendered transcript. */
  line: number
  /** The prompt's first line, whitespace collapsed (a label, never rendered as a row). */
  preview: string
}

/** A turn's one-line label for the rail and pickers. */
function turnPreview(text: string): string {
  const first = (text.split('\n')[0] ?? '').replace(/\s+/g, ' ').trim()
  return first.length <= 80 ? first : `${first.slice(0, 79)}…`
}

/** The tool-group class an item belongs to, or undefined when it is not a tool item at all. */
function toolGroupClass(item: Item | undefined, profile?: ProfileExtension): string | undefined {
  if (item === undefined) return undefined
  if (item.kind !== 'tool-call' && item.kind !== 'tool-result') return undefined
  if (profile?.tools?.isLaneTool?.(item.name) === true) return 'lane'
  return item.name === 'bash' ? 'bash' : 'tool'
}

/** The first item of the contiguous run of `index`'s tool-group class. */
function toolGroupStart(items: Item[], index: number, profile?: ProfileExtension): number {
  const cls = toolGroupClass(items[index], profile)
  let start = index
  while (start > 0 && toolGroupClass(items[start - 1], profile) === cls) start -= 1
  return start
}

/** Live output lines a running local `!` shell card shows. */
const SHELL_LIVE_ROWS = 6
/** Output lines a settled card keeps before folding behind an expand hint. */
const SHELL_FOLD_ROWS = 8

/** The command's captured output as lines, without the trailing newline the shell adds. */
function shellOutputLines(output: string): string[] {
  const text = output.replace(/\n+$/, '')
  return text.length === 0 ? [] : text.split('\n')
}

/** Whether a local shell card is open: an explicit toggle, then running, ctrl+o, then length. */
function shellCardOpen(item: ShellItem, folds: FoldOverrides, expanded: boolean): boolean {
  const explicit = folds.tools?.get(`shell-${item.id}`)
  if (explicit !== undefined) return explicit
  if (item.status === 'running' || expanded) return true
  return shellOutputLines(item.output).length <= SHELL_FOLD_ROWS
}

/**
 * One local `!<command>` card: a clickable header with the command and its status, and
 * the command's own output behind a clean gutter.
 *
 * A running command shows its last few live lines; a settled one opens fully when short,
 * folds its long tail behind an expand hint when long, and when opened (click or ctrl+o)
 * keeps up to `LOCAL_SHELL_TAIL_LINES` lines. Every body row goes through `gutter`, so
 * `decor` covers the lead and the pipe: a drag copies the command's output alone, and no
 * row can exceed the terminal width.
 */
function shellLines(item: ShellItem, width: number, open: boolean, inTurn: boolean, rail: TurnRail = FREEHAND_RAIL): RenderedLine[] {
  const out: RenderedLine[] = []
  const lead: Span[] = rail.lead(inTurn)
  const leadWidth = decorOf(lead)
  const target: ClickTarget = { kind: 'tool', key: `shell-${item.id}`, expanded: open }
  const elapsed = item.durationMs === undefined ? '' : ` · ${(item.durationMs / 1000).toFixed(1)}s`
  let status: Span[]
  if (item.status === 'running') {
    status = [{ text: 'running', color: 'accent' }]
  } else if (item.status === 'cancelled') {
    status = [{ text: `cancelled${elapsed}`, dim: true }]
  } else if (item.status === 'error') {
    const exit = typeof item.exitCode === 'number' ? `exit ${item.exitCode}` : undefined
    const why = exit ?? item.error ?? (typeof item.signal === 'string' && item.signal.length > 0 ? `signal ${item.signal}` : 'failed')
    status = [
      { text: fitText(sanitizeTerminalText(why), Math.max(8, width - leadWidth - 6)), color: 'err' },
      ...(elapsed.length === 0 ? [] : [{ text: elapsed, dim: true }]),
    ]
  } else {
    status = [
      { text: `exit ${item.exitCode ?? 0}`, color: 'ok' },
      ...(elapsed.length === 0 ? [] : [{ text: elapsed, dim: true }]),
    ]
  }
  const command = sanitizeTerminalText(item.command).replace(/\s+/g, ' ').trim()
  const statusWidth = cellWidth(plain(status))
  const room = Math.max(8, width - leadWidth - 2 - statusWidth - 2)
  const shown = fitText(command, room)
  const used = leadWidth + 2 + cellWidth(shown)
  const pad = Math.max(2, width - used - statusWidth)
  out.push({
    spans: clampRow([
      ...lead.map(span => ({ ...span })),
      { text: '! ', color: 'shell', bold: true },
      { text: shown },
      { text: ' '.repeat(pad) },
      ...status,
    ], width),
    decor: Math.min(leadWidth, width),
    click: target,
  })

  // ---- body: the command's own output behind a rule-coloured pipe gutter ---- //
  // The outer lead is the turn rail's; the inner `│  ` is the shell card's own chrome, not
  // the turn spine, so it stays in every theme.
  const bodyMark: Span[] = [...rail.lead(inTurn), { text: '│  ', color: 'rule' }]
  const bodyPad: Span[] = [{ text: ' '.repeat(decorOf(bodyMark)) }]
  const pushBody = (body: Span[]): void => {
    out.push(...gutter(bodyMark, body, width, bodyPad))
  }
  const note = (text: string): void => { pushBody([{ text, dim: true }]) }
  const lines = shellOutputLines(item.output)
  if (item.status === 'running') {
    if (open) {
      for (const line of lines.slice(-SHELL_LIVE_ROWS)) pushBody([{ text: line, dim: true }])
    }
  } else if (lines.length === 0) {
    if (open) note('(no output)')
  } else if (!open) {
    // Folded: a long output still shows its tail as a peek behind the expand hint; a
    // short one the user folded on purpose shows nothing but its header.
    const hidden = lines.length - SHELL_FOLD_ROWS
    if (hidden > 0) {
      for (const line of lines.slice(-SHELL_FOLD_ROWS)) pushBody([{ text: line, dim: true }])
      note(`… +${hidden} more line${hidden === 1 ? '' : 's'} (click or ctrl+o to expand)`)
    }
  } else {
    const shownLines = lines.length > LOCAL_SHELL_TAIL_LINES ? lines.slice(-LOCAL_SHELL_TAIL_LINES) : lines
    const earlier = lines.length - shownLines.length
    if (earlier > 0) note(`… +${earlier} earlier line${earlier === 1 ? '' : 's'}`)
    for (const line of shownLines) pushBody([{ text: line, dim: true }])
  }
  if (item.truncated === true) {
    note(`[output truncated at ${Math.round(LOCAL_SHELL_MAX_BYTES / 1024)} KiB]`)
  }
  return out
}

/**
 * The item index where the part of the transcript that can still change begins
 * (`items.length` when every item is final).
 *
 * Inline mode feeds `<Static>`, which prints each row once and never takes it back, so
 * only rows that cannot change may reach it. Four things are still live:
 *
 * - a `tool-call` with no `tool-result` yet (its group renders `running`), plus the
 *   rest of its group — the surrounding calls and results share one rendered group, so
 *   a group is only final once its own rows stop depending on the transcript;
 * - a trailing tool group that is not closed by a following item: another call of the
 *   same class could still join it and change the group's summary;
 * - a profile-owned item that reports itself live (`profile.items.isLiveItem`): its
 *   steps, output and meta keep changing until it settles;
 * - a local `!` shell card that is still running: its output grows until it exits;
 * - the optimistic `user` echo of a prompt (or steer) still waiting on the predecessor
 *   turn's checkpoint capture (`state.pendingEchoIds`, Round-4 T17): its admission can be
 *   invalidated by a cancel, a switch or a `/rewind`, which removes the item again — a row
 *   printed to `<Static>` in the meantime would stay in the permanent transcript as if the
 *   prompt had been sent.
 */
export function mutableTailStart(state: SessionState, profile?: ProfileExtension): number {
  const activeProfile = activeProfileOf(state, profile)
  const items = state.items
  const answered = new Set<string>()
  for (const item of items) if (item.kind === 'tool-result') answered.add(item.callId)
  const pendingEchoes = state.pendingEchoIds === undefined ? undefined : new Set(state.pendingEchoIds)
  let live = items.length
  for (let index = 0; index < items.length; index += 1) {
    const item = items[index]
    if (item === undefined) continue
    if (pendingEchoes !== undefined && pendingEchoes.has(item.id)) {
      live = Math.min(live, index)
      break
    }
    if (activeProfile.items?.isLiveItem?.(item) === true) {
      live = Math.min(live, index)
      break
    }
    // A local `!` shell card still streaming its output keeps changing rows, so inline
    // mode must leave it in the live tail until it settles (like a running `/btw` card).
    if (item.kind === 'shell' && item.status === 'running') {
      live = Math.min(live, index)
      break
    }
    if (item.kind === 'tool-call' && !answered.has(item.callId)) {
      live = Math.min(live, toolGroupStart(items, index, activeProfile))
      break
    }
  }
  // A group that reaches the end of the transcript has not been closed off yet: a later
  // call of the same class would join it, changing the group's combined rows.
  const last = items.length - 1
  if (last >= 0 && toolGroupClass(items[last], activeProfile) !== undefined) {
    live = Math.min(live, toolGroupStart(items, last, activeProfile))
  }
  return live
}

/** The kind of one unified transcript block — the unit the composer spaces and offsets. */
export type TurnBlockKind =
  | 'banner' | 'user' | 'command' | 'info' | 'reasoning' | 'assistant'
  | 'tool-group' | 'lane-group' | 'shell' | 'notice' | 'turn-end' | 'custom'

/**
 * One block of the unified transcript projection: a settled item (or a contiguous group of
 * tool items), or a transient live block projected from `state.live` / `state.draft`.
 *
 * Both paths go through the same renderer and the same inter-block spacing composer, so
 * nothing moves when a streaming block settles into its item (the missing spacer after a
 * finished worker lane is exactly the drift this removes).
 */
export type TurnBlock =
  | { kind: 'banner'; item: Extract<Item, { kind: 'banner' }>; sourceIndex: number; live: false }
  | { kind: 'user'; item: Extract<Item, { kind: 'user' }>; sourceIndex: number; live: boolean; open: boolean }
  | { kind: 'command'; item: Extract<Item, { kind: 'command' }>; sourceIndex: number; live: false }
  | { kind: 'info'; item: Extract<Item, { kind: 'info' }>; sourceIndex: number; live: false; inTurn: boolean }
  | { kind: 'reasoning'; text: string; id?: number; sourceIndex: number; live: boolean; inTurn: boolean }
  | { kind: 'assistant'; text: string; sourceIndex: number; live: boolean; inTurn: boolean; continuation: boolean }
  | { kind: 'tool-group'; entries: ToolEntry[]; shell: boolean; key: string; sourceIndex: number; consumedIndices: number[]; live: boolean; inTurn: boolean }
  | { kind: 'lane-group'; entries: ToolEntry[]; sourceIndex: number; consumedIndices: number[]; live: boolean; inTurn: boolean }
  | { kind: 'shell'; item: ShellItem; sourceIndex: number; live: boolean; inTurn: boolean }
  | { kind: 'notice'; item: Extract<Item, { kind: 'notice' }>; sourceIndex: number; live: false; inTurn: boolean }
  | { kind: 'turn-end'; item: Extract<Item, { kind: 'turn-end' }>; sourceIndex: number; live: false }
  | { kind: 'custom'; item: Item; sourceIndex: number; live: boolean; inTurn: boolean }

/** A projected block plus the item indices skipped just before it (a folded turn's body). */
interface BlockPlacement {
  block: TurnBlock
  /** Item indices carrying no rows of their own (folded turn body, hidden reasoning, orphans). */
  skipped: number[]
  /**
   * Whether the turn was open before this block: the spacer that separates it from the
   * previous block belongs to THIS block, so it is drawn with this block's turn state.
   */
  spacerInTurn: boolean
}

/** The projection of one render: blocks in order plus the skipped tail. */
interface BlockProjection {
  placements: BlockPlacement[]
  /** Items after the last projected block that carry no rows (a trailing folded turn). */
  trailingSkipped: number[]
}

/** The resolved live reasoning text (`state.live`, else the trunk draft). */
function resolveLiveReasoning(state: SessionState): string {
  return state.live.reasoning.length > 0 ? state.live.reasoning : (state.draft?.reasoning ?? '')
}

/** The resolved streaming reply text (`state.live`, else the trunk draft). */
function resolveLiveText(state: SessionState): string {
  return state.live.text.length > 0 ? state.live.text : (state.draft?.text ?? '')
}

/**
 * Project `items[start..]` — plus the transient streaming tail when `includeStreaming` —
 * into one ordered block sequence.
 *
 * The settled and transient paths share every rule: a folded turn hides its body until
 * `turn-end` or the next `user`; hidden reasoning (thinking off or blank) projects nothing
 * at all (no orphan spacer, no `inReply` reset); contiguous tool items group by the class
 * `mutableTailStart` measures, so a group is exactly the item run the live-tail split sees.
 */
function projectBlocks(
  items: Item[],
  start: number,
  results: Map<string, Extract<Item, { kind: 'tool-result' }>>,
  resultIndexById: Map<number, number>,
  state: SessionState,
  ctx: LogContext,
  folds: FoldOverrides,
  liveItem: number,
  includeStreaming: boolean,
  initial: RenderState,
  end: number = items.length,
): BlockProjection {
  const st: RenderState = { ...initial }
  const profile = ctx.profile
  const placements: BlockPlacement[] = []
  let skipped: number[] = []
  const consumedIndices = new Set<number>()
  let spacerInTurn = st.inTurn
  const pushBlock = (block: TurnBlock): void => {
    placements.push({ block, skipped, spacerInTurn })
    skipped = []
  }
  let i = start
  while (i < end) {
    const item = items[i]
    if (item === undefined) { i += 1; continue }
    if (consumedIndices.has(i)) { i += 1; continue }
    if (st.silentTurn) {
      if (item.kind === 'turn-end') {
        st.silentTurn = false
        st.inTurn = false
        st.inReply = false
        spacerInTurn = false
        skipped.push(i)
        i += 1
        continue
      }
      if (item.kind !== 'user') { skipped.push(i); i += 1; continue }
      st.silentTurn = false
    }
    switch (item.kind) {
      case 'banner':
        pushBlock({ kind: 'banner', item, sourceIndex: i, live: false })
        st.printed = true
        break
      case 'user': {
        const open = folds.turns?.get(item.id) ?? true
        pushBlock({ kind: 'user', item, sourceIndex: i, live: i >= liveItem, open })
        st.inTurn = true
        st.inReply = false
        st.printed = true
        spacerInTurn = true
        if (!open) st.silentTurn = true
        break
      }
      case 'command':
        pushBlock({ kind: 'command', item, sourceIndex: i, live: false })
        st.inReply = false
        st.printed = true
        break
      case 'info':
        pushBlock({ kind: 'info', item, sourceIndex: i, live: false, inTurn: st.inTurn })
        st.printed = true
        break
      case 'assistant':
        // A whitespace-only assistant item draws no rows (`markdownLines` returns none), so it
        // must not leave the turn "in reply": the next real assistant paragraph would open
        // with the continuation bar (` │  `) instead of the branch arm (` ├─ `), the same way
        // hidden reasoning leaves the state alone (audit L1).
        if (item.text.trim().length > 0) {
          pushBlock({ kind: 'assistant', text: item.text, sourceIndex: i, live: false, inTurn: st.inTurn, continuation: st.inReply })
          st.inReply = true
          st.printed = true
        } else {
          skipped.push(i)
        }
        break
      case 'reasoning':
        if (ctx.thinking !== 'off' && item.text.trim().length > 0) {
          pushBlock({ kind: 'reasoning', text: item.text, id: item.id, sourceIndex: i, live: false, inTurn: st.inTurn })
          st.inReply = false
          st.printed = true
        } else {
          // Hidden reasoning emits nothing: no spacer, no `inReply` reset — and its index
          // still counts as an offset point so a live-tail split naming it stays honest.
          skipped.push(i)
        }
        break
      case 'tool-call': {
        const cls = toolGroupClass(item, profile)
        const entries: ToolEntry[] = []
        const consumed: number[] = []
        const markConsumed = (resultId: number): void => {
          const index = resultIndexById.get(resultId)
          if (index === undefined || consumedIndices.has(index)) return
          consumedIndices.add(index)
          consumed.push(index)
        }
        let j = i
        while (j < end) {
          const next = items[j]
          if (next === undefined) break
          if (toolGroupClass(next, profile) !== cls) break
          if (next.kind === 'tool-call') {
            const result = results.get(next.callId)
            const progress = result === undefined ? state.workerProgress?.[next.callId] : undefined
            entries.push({ call: next, ...(result === undefined ? {} : { result }), ...(progress === undefined ? {} : { progress }) })
            if (result !== undefined) markConsumed(result.id)
            j += 1
            continue
          }
          if (next.kind === 'tool-result') {
            if (!consumedIndices.has(j)) {
              consumedIndices.add(j)
              consumed.push(j)
            }
            j += 1
            continue
          }
          break
        }
        const live = i >= liveItem || entries.some(entry => entry.result === undefined)
        if (cls === 'lane') {
          pushBlock({ kind: 'lane-group', entries, sourceIndex: i, consumedIndices: consumed, live, inTurn: st.inTurn })
        } else {
          const shell = cls === 'bash'
          const first = entries[0]?.call
          const key = first?.callId !== undefined && first.callId.length > 0 ? first.callId : `${shell ? 'bash' : 'tool'}-${first?.id ?? 0}`
          pushBlock({ kind: 'tool-group', entries, shell, key, sourceIndex: i, consumedIndices: consumed, live, inTurn: st.inTurn })
        }
        st.inReply = false
        st.printed = true
        i = j - 1
        break
      }
      case 'tool-result':
        // Orphaned results (no call found) draw nothing, but keep their offset point.
        skipped.push(i)
        break
      case 'turn-end':
        pushBlock({ kind: 'turn-end', item, sourceIndex: i, live: false })
        st.inTurn = false
        st.inReply = false
        spacerInTurn = false
        st.printed = true
        break
      case 'notice':
        pushBlock({ kind: 'notice', item, sourceIndex: i, live: false, inTurn: st.inTurn })
        st.inReply = false
        st.printed = true
        break
      case 'shell':
        pushBlock({ kind: 'shell', item, sourceIndex: i, live: item.status === 'running', inTurn: st.inTurn })
        st.inReply = false
        st.printed = true
        break
      default: {
        // Any other item kind is profile-owned: only the active profile knows how to draw it.
        if (typeof profile?.items?.renderCustomItem === 'function') {
          pushBlock({ kind: 'custom', item, sourceIndex: i, live: profile.items.isLiveItem?.(item) === true, inTurn: st.inTurn })
          st.inReply = false
          st.printed = true
        } else {
          skipped.push(i)
        }
        break
      }
    }
    i += 1
  }
  if (includeStreaming && !st.silentTurn) {
    const liveReasoning = resolveLiveReasoning(state)
    const liveText = resolveLiveText(state)
    if (ctx.thinking !== 'off' && liveReasoning.trim().length > 0) {
      pushBlock({ kind: 'reasoning', text: liveReasoning, sourceIndex: items.length, live: true, inTurn: st.inTurn })
      st.inReply = false
      st.printed = true
    }
    if (liveText.length > 0) {
      pushBlock({ kind: 'assistant', text: liveText, sourceIndex: items.length, live: true, inTurn: st.inTurn, continuation: st.inReply })
      st.inReply = true
      st.printed = true
    }
  }
  return { placements, trailingSkipped: skipped }
}

/**
 * One settled or live Thought block: the single renderer for both.
 *
 * The header opens on the turn rail's branch (`rail.branch()`, dim for a settled block) and
 * the body lines wrap under the rail's subrow gutter (`rail.subrow()`), so an expanded or
 * streaming thought hangs off the same vertical spine as every other turn subrow — the
 * ` │    ` column on the FreeHand rail, plain spaces on the spineless one — and a thought
 * line keeps its shape while streaming and after it settles.
 */
function renderThoughtBlock(block: Extract<TurnBlock, { kind: 'reasoning' }>, ctx: LogContext, folds: FoldOverrides): RenderedLine[] {
  const w = ctx.width
  const rail = railOf(ctx)
  const rawLines = block.text.split('\n').filter(line => line.trim().length > 0)
  if (rawLines.length === 0) return []
  // Whether the settled block is open is known BEFORE any body wrapping: a collapsed block
  // renders its header alone, so wrapping the body only to discard it (which the collapsed
  // path used to do on every rebuild) is pure wasted work (v0.5.6 Phase 1, deliverable 2).
  // The live streaming block still wraps because its preview tail is drawn from the rows.
  const id = block.id ?? -1
  const open = folds.reasoning?.get(id) ?? ctx.thinking === 'full'
  const wrapBody = block.live || open
  const bodyWidth = Math.max(4, w - rail.subrowWidth)
  const wrapped: RenderedLine[] = []
  if (wrapBody) {
    for (const line of rawLines) {
      for (const row of wrapParagraphs([{ text: line, dim: true, italic: true }], bodyWidth)) {
        wrapped.push({
          spans: clampRow(mergeSpans([...rail.subrow({ dim: true }), ...row.spans]), w),
          decor: Math.min(rail.subrowWidth, w),
          ...(row.softWrap === true ? { softWrap: true } : {}),
        })
      }
    }
  }
  if (block.live) {
    const header: RenderedLine = {
      spans: clampRow([...rail.branch(), { text: `${spinnerFrameFor(ctx.now)} Thinking…`, color: 'accent', italic: true }], w),
      decor: Math.min(rail.branchWidth, w),
    }
    const shown = ctx.thinking === 'full' ? wrapped : wrapped.slice(-STREAMING_THINKING_LINES)
    return [header, ...shown]
  }
  const target: ClickTarget = { kind: 'reasoning', id, expanded: open }
  const count = rawLines.length
  const body: Span[] = [
    { text: open ? '▾ ' : '▸ ', dim: true },
    { text: `Thought (${count} ${count === 1 ? 'line' : 'lines'})`, dim: true },
    { text: open ? ' · Ctrl-T to collapse' : ' · Ctrl-T to expand', dim: true },
  ]
  // Clamped like every other row: at a narrow width the header would otherwise run past the
  // viewport. `clampRow` keeps each span's style, and the muted style is re-applied anyway.
  const headerSpans = clampRow([...rail.branch({ dim: true }), ...body], w).map(span => ({ ...span, dim: true }))
  const header: RenderedLine = {
    spans: headerSpans,
    click: target,
    decor: Math.min(rail.branchWidth, w),
  }
  return open ? [header, ...wrapped.map(row => ({ ...row, click: target }))] : [header]
}

/**
 * One settled or live assistant block: the single renderer for both.
 *
 * The first row opens with the rail's branch (or its continuation bar when this is a second
 * consecutive reply — `block.continuation`, which the settled path used to honour and the
 * streaming path ignored), and every wrapped row continues on `rail.bar()`.
 */
function renderAssistantBlock(block: Extract<TurnBlock, { kind: 'assistant' }>, ctx: LogContext): RenderedLine[] {
  const w = ctx.width
  const rail = railOf(ctx)
  const first = block.continuation ? rail.bar() : rail.branch()
  const rest = rail.bar()
  const bodyW = Math.max(4, w - rail.barWidth)
  const md = { ...(ctx.cwd === undefined ? {} : { cwd: ctx.cwd }) }
  // The provisional tail is markdown, like the reply it will become — so a heading, bold run
  // or unclosed code fence already looks the way it will when it commits.
  const lines = block.live ? streamingMarkdownLines(block.text, bodyW, md) : markdownLines(block.text, bodyW, md)
  return lines.map((line, index) => {
    const lead = index === 0 ? first : rest
    return {
      spans: mergeSpans([...lead, ...line.spans]),
      // Markdown rows carry their own decoration (a code block's `│ ` rail, a frame header);
      // it adds to the branch gutter so a copy skips both.
      decor: decorOf(lead) + (line.decor ?? 0),
      ...(line.softWrap === true ? { softWrap: true } : {}),
    }
  })
}

/**
 * Format one finite epoch timestamp as a compact local `HH:MM` label. Pure and injectable:
 * pass an IANA `timeZone` (e.g. `'UTC'`) to make tests independent of the host timezone;
 * absent it reads the local clock like the TUI does. Invalid values return `undefined`.
 */
export function formatTurnTimestamp(epochMs: unknown, timeZone?: string): string | undefined {
  if (typeof epochMs !== 'number' || !Number.isFinite(epochMs)) return undefined
  const date = new Date(epochMs)
  if (Number.isNaN(date.getTime())) return undefined
  if (timeZone === undefined) {
    return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`
  }
  try {
    const parts = new Intl.DateTimeFormat('en-GB', {
      timeZone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
    }).formatToParts(date)
    const hour = parts.find(part => part.type === 'hour')?.value
    const minute = parts.find(part => part.type === 'minute')?.value
    if (hour === undefined || minute === undefined) return undefined
    return `${hour.padStart(2, '0')}:${minute.padStart(2, '0')}`
  } catch {
    return undefined
  }
}

/** Split one wrapped row's spans at a cell budget, preserving each span's style. */
function splitSpansAtWidth(spans: readonly Span[], maxWidth: number): { head: Span[]; tail: Span[] } {
  const head: Span[] = []
  const tail: Span[] = []
  let used = 0
  for (const span of spans) {
    if (span.text.length === 0) continue
    if (used >= maxWidth) {
      tail.push({ ...span })
      continue
    }
    let headText = ''
    let tailText = ''
    let overflowed = false
    for (const segment of graphemeSegments(span.text)) {
      const cells = graphemeWidth(segment)
      if (!overflowed && cells > 0 && used + cells > maxWidth) overflowed = true
      if (overflowed) tailText += segment
      else {
        headText += segment
        used += cells
      }
    }
    if (headText.length > 0) head.push({ ...span, text: headText })
    if (tailText.length > 0) tail.push({ ...span, text: tailText })
  }
  return { head: mergeSpans(head), tail: mergeSpans(tail) }
}

/**
 * Wrap one user prompt's spans while reserving `firstWidth` cells on the first visual row
 * (leaving room for a right-aligned timestamp label). Later rows wrap at the full `width`.
 * Without a reserved first width this is exactly `wrapParagraphs(content, width)`.
 */
function wrapUserContent(content: Span[], width: number, firstWidth?: number): RenderedLine[] {
  if (firstWidth === undefined || firstWidth >= width) return wrapParagraphs(content, width)
  const wrapped = wrapParagraphs(content, width)
  const first = wrapped[0]
  if (first === undefined || cellWidth(plain(first.spans)) <= firstWidth) return wrapped
  const split = splitSpansAtWidth(first.spans, firstWidth)
  // The remaining text of this paragraph continues in the immediately following soft-wrapped
  // rows (if any); keep its rows marked `softWrap` so copying joins them back.
  const continuation: Span[] = [...split.tail]
  let next = 1
  while (next < wrapped.length && wrapped[next]?.softWrap === true) {
    continuation.push(...(wrapped[next]?.spans ?? []))
    next += 1
  }
  const reflowed = continuation.length > 0
    ? wrapSpans(continuation, width).map(line => ({ spans: line.spans, softWrap: true as const }))
    : []
  return [
    { spans: split.head, ...(first.softWrap === true ? { softWrap: true as const } : {}) },
    ...reflowed,
    ...wrapped.slice(next),
  ]
}

/** One user prompt band: the ` › ` lead and the full-width banded rows. */
function renderUserBlock(block: Extract<TurnBlock, { kind: 'user' }>, ctx: LogContext): RenderedLine[] {
  const w = ctx.width
  const item = block.item
  const target: ClickTarget = { kind: 'turn', id: item.id, expanded: block.open }
  const out: RenderedLine[] = []
  const content: Span[] = []
  if (item.text.length > 0) content.push({ text: item.text, bold: true })
  const images = item.images ?? []
  if (images.length > 0) {
    if (content.length > 0) content.push({ text: ' ' })
    content.push({
      text: images.map(image => formatImageBadge(image.id, image)).join(' '),
      color: 'accent',
    })
  }
  // Opt-in per-turn timestamp: a compact dim local HH:MM right-aligned on the first band
  // row. Invalid/missing timestamps draw nothing, and timestamps=false keeps the exact
  // pre-existing rows (no reserved width, no label).
  let stamp: string | undefined
  if (ctx.timestamps === true) {
    const epoch = typeof item.startedAt === 'number' && Number.isFinite(item.startedAt)
      ? item.startedAt
      : item.createdAt
    if (typeof epoch === 'number' && Number.isFinite(epoch)) {
      const formatted = ctx.formatTimestamp !== undefined
        ? ctx.formatTimestamp(epoch)
        : formatTurnTimestamp(epoch)
      if (typeof formatted === 'string') {
        const clean = fitText(sanitizeTerminalText(formatted).replace(/\s+/g, ' ').trim(), 12)
        const stampWidth = cellWidth(clean)
        if (stampWidth > 0 && w - 3 - stampWidth - 1 >= 4) stamp = clean
      }
    }
  }
  const fullWidth = w - 3
  const wrapped = stamp === undefined
    ? wrapParagraphs(content.length > 0 ? content : [{ text: '', bold: true }], fullWidth)
    : wrapUserContent(
        content.length > 0 ? content : [{ text: '', bold: true }],
        fullWidth,
        fullWidth - cellWidth(stamp) - 1,
      )
  wrapped.forEach((line, index) => {
    const mark: Span[] = index === 0 ? [{ text: ' › ', color: 'accent', bold: true }] : [{ text: '   ' }]
    const spans: Span[] = [...mark.map(span => ({ ...span, bg: 'band' })), ...line.spans.map(span => ({ ...span, bg: 'band' }))]
    const used = cellWidth(plain(spans))
    if (index === 0 && stamp !== undefined) {
      const labelWidth = cellWidth(stamp)
      const gap = Math.max(0, w - used - labelWidth)
      if (gap > 0) spans.push({ text: ' '.repeat(gap), bg: 'band' })
      spans.push({ text: stamp, dim: true, bg: 'band' })
    } else if (used < w) {
      spans.push({ text: ' '.repeat(w - used), bg: 'band' })
    }
    const rendered: RenderedLine = {
      spans: mergeSpans(spans),
      decor: decorOf(mark),
      ...(line.softWrap === true ? { softWrap: true } : {}),
    }
    if (index === 0) {
      rendered.click = target
      rendered.clickCols = [0, 3]
    }
    out.push(rendered)
  })
  return out
}

/** One block's content rows — strictly its own rows, never a leading or trailing spacer. */
function renderTurnBlock(
  block: TurnBlock,
  ctx: LogContext,
  folds: FoldOverrides,
  banner: BannerStyle = 'full',
): RenderedLine[] {
  const w = ctx.width
  const palette = ctx.palette
  const rail = railOf(ctx)
  switch (block.kind) {
    case 'banner':
      return bannerLines(block.item, w, palette, banner)
    case 'user':
      return renderUserBlock(block, ctx)
    case 'command':
      return gutter([{ text: ' › ', color: 'accent', bold: true }], [{ text: block.item.text }], w)
    case 'info': {
      const mark = rail.lead(block.inTurn)
      const markW = decorOf(mark)
      const room = Math.max(10, w - markW)
      const rows: RenderedLine[] = []
      for (const line of block.item.lines) {
        for (const row of wrapSpans(line, room)) {
          rows.push({
            spans: mergeSpans([...mark.map(span => ({ ...span })), ...row.spans]),
            decor: markW,
            ...(row.softWrap === true ? { softWrap: true } : {}),
          })
        }
      }
      return rows
    }
    case 'reasoning':
      return renderThoughtBlock(block, ctx, folds)
    case 'assistant':
      return renderAssistantBlock(block, ctx)
    case 'tool-group': {
      const open = folds.tools?.get(block.key) ?? ctx.expanded
      return toolGroupLines(block.entries, ctx, open, block.key, block.shell)
    }
    case 'lane-group': {
      // Profile lane tools (a provider's worker calls): each call of the run renders as its
      // own lane, flush against its siblings (no spacer between consecutive lanes).
      const rows: RenderedLine[] = []
      for (const entry of block.entries) {
        const rendered = ctx.profile?.tools?.renderToolLane?.(entry, ctx, folds)
        if (rendered !== undefined) {
          rows.push(...rendered)
          continue
        }
        // A profile that marks a tool as a lane but renders no lane of its own still gets
        // its card: fall back to an ordinary tool block.
        const key = entry.call.callId.length > 0 ? entry.call.callId : `lane-${entry.call.id}`
        rows.push(...toolGroupLines([entry], ctx, folds.tools?.get(key) ?? ctx.expanded, key, false))
      }
      return rows
    }
    case 'shell':
      return shellLines(block.item, w, shellCardOpen(block.item, folds, ctx.expanded), block.inTurn, rail)
    case 'notice': {
      const color = block.item.style === 'warn' ? 'warn' : block.item.style === 'err' ? 'err' : undefined
      const text: Span = { text: block.item.text, ...(color === undefined ? { dim: true } : { color }) }
      return gutter(rail.lead(block.inTurn), [text], w, rail.lead(block.inTurn))
    }
    case 'turn-end': {
      const item = block.item
      let receipt: Span[]
      if (item.outcome === 'completed') {
        receipt = [{ text: '✓ ', color: 'ok' }, { text: `Worked for ${duration((item.durationMs ?? 0) / 1000)}`, dim: true }]
      } else if (item.outcome === 'interrupted') {
        receipt = [{ text: 'Interrupted', color: 'err' }, { text: ' · tell the model what to do instead', dim: true }]
      } else {
        // A failure reason can be a whole multi-line error: flatten it onto one line and
        // sanitize it, then let `gutter` wrap it under the closing mark instead of letting
        // a raw newline or an over-long line overflow the receipt row.
        const detail = item.reason === undefined
          ? ''
          : sanitizeTerminalText(item.reason).replace(/\s+/g, ' ').trim()
        receipt = [{ text: `${item.outcome}${detail.length === 0 ? '' : `: ${detail}`}`, color: 'err' }]
      }
      return gutter(rail.footer(), receipt, w, rail.footerRest())
    }
    case 'custom': {
      // Any other item kind is profile-owned: only the active profile knows how to draw it.
      const itemCtx = block.inTurn ? { ...ctx, inTurn: true } : ctx
      return ctx.profile?.items?.renderCustomItem?.(block.item, itemCtx, folds) ?? []
    }
  }
}

/**
 * Whether the inter-block spacer row is emitted between `prevKind` and `next`.
 *
 * Command output (`info`) attaches directly beneath its command echo (` › /status` →
 * `  Model x`); every other block pair is separated by one spacer row owned by the block
 * that follows it.
 *
 * Under `compact` density the spacer is dropped between blocks of one open turn
 * (`spacerInTurn`): the rail already separates them. A turn boundary keeps its single
 * spacer — a prompt always opens on its own row, and the block after a `turn-end`
 * (or anything outside a turn) is one row clear of the previous turn.
 */
function needsSpacerBefore(next: TurnBlock, spacerInTurn: boolean, density: DensityStyle): boolean {
  if (next.kind === 'info') return false
  if (density === 'compact' && spacerInTurn && next.kind !== 'user') return false
  return true
}

/** The rendered transcript plus where its still-mutable tail begins. */
export interface LogRender {
  lines: RenderedLine[]
  /**
   * Line index where rows that can still change begin — `lines.length` when every row is
   * final. Inline mode feeds `<Static>` `lines.slice(0, liveStart)` and paints the rest
   * (plus the provisional streaming rows) in the live region.
   */
  liveStart: number
  /** Where each user turn starts in `lines`, in transcript order. */
  turnOffsets: TurnOffset[]
}

/** Options for {@link buildLogLinesSplit} / {@link buildLogLines}. */
export interface LogRenderOptions {
  /**
   * Fold the transient streaming tail (`state.live` / `state.draft`) into the same block
   * projection and spacing composer as the settled items. Default `false`: the committed
   * transcript alone, as inline `<Static>` and every existing caller expect.
   */
  includeStreaming?: boolean
  /** The turn rail every row's spine is drawn through (defaults to the FreeHand rail). */
  rail?: TurnRail
  /** Startup banner style: the full wordmark, one `compact` metadata row, or `hidden`. */
  banner?: BannerStyle
  /** Transcript density: `comfortable` keeps inter-block spacers, `compact` drops intra-turn ones. */
  density?: DensityStyle
  /** Render a compact local `HH:MM` label on each user turn's first band row (default off). */
  timestamps?: boolean
  /** Test seam replacing the default local timestamp formatter. */
  formatTimestamp?: (epochMs: number) => string | undefined
}

/**
 * Render the transcript and report the split between final rows and the live tail.
 * Everything before `liveStart` cannot change any more, so it is safe to hand to a
 * once-only writer like Ink's `<Static>`.
 *
 * With `options.includeStreaming`, the streaming tail is rendered through the same
 * `TurnBlock` projectors, the same block renderers and the same inter-block spacer composer
 * as the settled transcript, so a live block and its settled counterpart occupy the very
 * same rows (no spacer pops in on settle, and no ` ├─ ` flashes to ` │  `).
 */
export function buildLogLinesSplit(
  state: SessionState,
  width: number,
  expanded: boolean,
  palette: Palette,
  folds: FoldOverrides = {},
  cache?: LogRenderCache,
  profile?: ProfileExtension,
  now?: number,
  options: LogRenderOptions = {},
): LogRender {
  const activeProfile = activeProfileOf(state, profile)
  const rail = options.rail ?? FREEHAND_RAIL
  const banner = options.banner ?? 'full'
  const density = options.density ?? 'comfortable'
  const timestamps = options.timestamps === true
  const formatTimestamp = options.formatTimestamp
  const includeStreaming = options.includeStreaming === true
  // The real terminal width decides the wrap: a 24-cell floor wrapped rows wider than a
  // narrow terminal, and the paint gate (clamp/sanitize) then silently dropped the tail of
  // every row (review S12). `wrapSpans`/`markdownLines` clamp to 4 cells themselves, so a
  // tiny width still renders one grapheme per row instead of losing text.
  const w = Math.max(4, Math.floor(Number.isFinite(width) ? width : 4))
  const ctx: LogContext = {
    width: w, thinking: state.thinking, expanded, palette, profile: activeProfile, rail,
    ...(timestamps ? { timestamps: true } : {}),
    ...(formatTimestamp === undefined ? {} : { formatTimestamp }),
    ...(state.profileState === undefined ? {} : { profileState: state.profileState }),
    ...(typeof state.cwd === 'string' && state.cwd.length > 0 ? { cwd: state.cwd } : {}),
    ...(now === undefined ? {} : { now }),
  }
  const items = state.items
  const liveItem = mutableTailStart(state, activeProfile)
  const liveReasoning = resolveLiveReasoning(state)
  const liveText = resolveLiveText(state)
  const keyHit = cache !== undefined && renderKeyMatches(
    cache, w, expanded, state, palette, activeProfile, rail, banner, density, timestamps, formatTimestamp, includeStreaming,
  )
  // Fold maps are validated per turn (each cached turn compares the fold reads it made), so
  // they are not part of the structural key. The whole-render identity fast path still asks
  // for the very same maps, so a tick with nothing changed costs one check.
  const foldsSame = cache !== undefined
    && cache.reasoning === folds.reasoning
    && cache.tools === folds.tools
    && cache.turns === folds.turns
  // Live worker progress is compared apart from the structural key: it only ever changes
  // a running lane, which lives in the open turn. The profile's own per-session state
  // (a live subagent lane's steps) rides with it for the same reason.
  const progressSame = cache !== undefined && cache.workerProgress === state.workerProgress
  const profileStateSame = cache !== undefined && cache.profileState === state.profileState
  // The streaming text is compared by VALUE: the 50 ms tick hands a fresh `state.live`
  // object with identical content, and a reference check would defeat the identity fast path.
  const streamingSame = cache !== undefined && cache.liveReasoning === liveReasoning && cache.liveText === liveText
  // A running worker or subagent lane animates its spinner and elapsed time from `ctx.now`,
  // and live streaming reasoning animates its own spinner — a clock-only tick has to
  // re-render those rows even though nothing else changed. Only an actually animating lane
  // or a visible streaming thinking block counts: with neither, the clock tick still
  // answers on the identity fast path, and the settled prefix is never re-rendered either way.
  const clockMoved = cache !== undefined && cache.now !== now
  const animatingClock = clockMoved && (
    (liveItem < items.length && activeProfile.isActivityAnimating?.(state) === true)
    || (includeStreaming && liveReasoning.trim().length > 0 && state.thinking !== 'off' && !activeTurnCollapsed(state, folds))
  )
  // Nothing about the transcript or its presentation changed — only the clock moved
  // (the 50 ms activity tick). Hand back the same array so the frame costs nothing.
  // `liveItem` is part of the check because it can move without the item array changing: a
  // pending `user` echo leaves the live tail the moment its prompt is dispatched (the item
  // stays, only `pendingEchoIds` shrinks — Round-4 T17), and a cached render would keep it
  // in the tail, painting the sent prompt twice.
  if (keyHit && foldsSame && progressSame && profileStateSame && streamingSame && !animatingClock && cache.items === items && cache.liveItem === liveItem && cache.lines !== undefined) {
    return {
      lines: cache.lines,
      liveStart: cache.liveLine ?? cache.lines.length,
      turnOffsets: cache.turnOffsets ?? [],
    }
  }

  const results = new Map<string, Extract<Item, { kind: 'tool-result' }>>()
  const resultIndexById = new Map<number, number>()
  items.forEach((item, index) => {
    if (item.kind === 'tool-result') {
      results.set(item.callId, item)
      resultIndexById.set(item.id, index)
    }
  })

  const out: RenderedLine[] = []
  const turnOffsets: TurnOffset[] = []
  const itemLines: number[] | undefined = cache === undefined ? undefined : []
  /**
   * Item id → absolute line offset of the tool group that consumed it. A turn reused from
   * the cache restores its own consumed results here, so an item drawn out of transcript
   * order (a `tool-result` that landed after its turn closed, audit M1) still resolves to
   * the group's first row.
   */
  const consumedLines = new Map<number, number>()
  /** Where the still-mutable tail begins, once the walk records the `liveItem` index. */
  let splitLine: number | undefined
  /** Whether any block has been emitted yet — the composer's leading-spacer rule. */
  let hasPrev = false
  /** Cursor state a following cached turn is validated against. */
  let cursorInTurn = false
  let cursorInReply = false

  /**
   * Render one contiguous item range (`[rangeStart, rangeEnd)`) through the shared projector
   * and composer. A finalized range (`finalUnit`: one full turn ending at a `turn-end`) is
   * returned as a {@link CachedUnit} whose offsets are relative to its own first row; a
   * transient one (the open tail) only appends rows and returns `undefined`.
   *
   * The composer state (`hasPrev`, the open-turn and reply cursors) threads through the
   * outer scope, so the ranges compose exactly as one whole-transcript pass would: the
   * leading spacer of a block is owned by the block itself (recorded before it is pushed),
   * and a turn receipt always leaves the cursor closed.
   */
  const composeRange = (rangeStart: number, rangeEnd: number, streaming: boolean, finalUnit: boolean): CachedUnit | undefined => {
    const base = out.length
    const localItemLines: number[] = []
    const localConsumed = new Map<number, number>()
    const consumedItems: Array<{ index: number; item: Item }> = []
    const localTurns: TurnOffset[] = []
    const foldReads: FoldRead[] = []
    let usedProfileState = false
    // Probe `ctx.profileState` reads: a turn whose render consulted profile state (a worker
    // record, a profile-owned card) is only reusable while that state is untouched.
    const probeCtx: LogContext = {
      ...ctx,
      get profileState() {
        usedProfileState = true
        return ctx.profileState
      },
    }
    const rangeFolds = finalUnit ? recordingFolds(folds, foldReads) : folds
    const enter: UnitCursor = { hasPrev, inTurn: cursorInTurn, inReply: cursorInReply }
    const openCalls: string[] = []
    if (finalUnit) {
      for (let index = rangeStart; index < rangeEnd; index += 1) {
        const item = items[index]
        if (item?.kind === 'tool-call' && !results.has(item.callId)) openCalls.push(item.callId)
      }
    }
    const projection = projectBlocks(
      items, rangeStart, results, resultIndexById, state, probeCtx, rangeFolds, liveItem, streaming,
      { printed: hasPrev, inTurn: cursorInTurn, inReply: cursorInReply, silentTurn: false },
      rangeEnd,
    )
    /** Record an item's offset: a consumed result keeps its group's line (audit M1). */
    const record = (index: number, rel: number): void => {
      const item = items[index]
      const consumed = item === undefined ? undefined : consumedLines.get(item.id)
      const resolved = consumed === undefined ? rel : consumed - base
      if (itemLines !== undefined) itemLines[index] = base + resolved
      if (splitLine === undefined && index === liveItem) splitLine = base + resolved
      if (!finalUnit) return
      if (index >= rangeStart && index < rangeEnd) localItemLines[index - rangeStart] = resolved
      else if (item !== undefined) consumedItems.push({ index, item })
    }
    for (const placement of projection.placements) {
      const { block } = placement
      for (const index of placement.skipped) record(index, out.length - base)
      const rows = renderTurnBlock(block, probeCtx, rangeFolds, banner)
      if (rows.length === 0) {
        // A block that draws nothing emits no spacer and does not advance the composer: a
        // profiled custom item that declines its item must not leave a blank row behind.
        record(block.sourceIndex, out.length - base)
        if (block.kind === 'tool-group' || block.kind === 'lane-group') {
          for (const index of block.consumedIndices) {
            const item = items[index]
            if (item !== undefined && !consumedLines.has(item.id)) consumedLines.set(item.id, out.length)
            record(index, out.length - base)
            if (finalUnit && item !== undefined) localConsumed.set(item.id, out.length - base)
          }
        }
        continue
      }
      const blockStartRel = out.length - base
      record(block.sourceIndex, blockStartRel)
      if (block.kind === 'tool-group' || block.kind === 'lane-group') {
        for (const index of block.consumedIndices) {
          const item = items[index]
          if (item !== undefined && !consumedLines.has(item.id)) consumedLines.set(item.id, out.length)
          record(index, blockStartRel)
          if (finalUnit && item !== undefined) localConsumed.set(item.id, blockStartRel)
        }
      }
      if (hasPrev && needsSpacerBefore(block, placement.spacerInTurn, density)) {
        out.push(rail.spacer(placement.spacerInTurn))
      }
      if (block.kind === 'user') {
        // Recorded after the spacer, so the offset is the row the rail tick and an
        // `Alt+↑/↓` jump land on (` › ` prompt row).
        const preview = turnPreview(block.item.text)
        const line = out.length
        turnOffsets.push({ id: block.item.id, line, preview })
        if (finalUnit) localTurns.push({ id: block.item.id, line: line - base, preview })
      }
      out.push(...rows)
      hasPrev = true
    }
    for (const index of projection.trailingSkipped) record(index, out.length - base)
    // A finalized range ends at a `turn-end`, which closes the turn and clears any pending
    // reply: the next range enters with both cursors closed.
    cursorInTurn = false
    cursorInReply = false
    if (!finalUnit) return undefined
    return {
      items: items.slice(rangeStart, rangeEnd),
      lines: out.slice(base),
      itemLines: localItemLines,
      consumedLines: localConsumed,
      consumedItems,
      turnOffsets: localTurns,
      enter,
      exit: { hasPrev, inTurn: false, inReply: false },
      openCalls,
      foldReads,
      usedProfileState,
    }
  }

  // One cache unit per finalized turn: every item up to and including a `turn-end`.
  const turnEnds: number[] = []
  for (let index = 0; index < items.length; index += 1) {
    if (items[index]?.kind === 'turn-end') turnEnds.push(index)
  }
  // A structural change (width, palette, profile, rail, streaming mode, cwd, thinking,
  // expanded) invalidates every cached turn; a fold change only invalidates the turns whose
  // recorded fold reads changed.
  const prevUnits: Array<CachedUnit | undefined> = cache !== undefined && keyHit ? (cache.units ?? []) : []
  // One slot per turn, `undefined` for a turn that could not be cached this render, so the
  // next render's `prevUnits[unitIndex]` still names the same turn (audit LOW #2).
  const nextUnits: Array<CachedUnit | undefined> = []
  let cursor = 0
  for (let unitIndex = 0; unitIndex < turnEnds.length; unitIndex += 1) {
    const rangeStart = unitIndex === 0 ? 0 : (turnEnds[unitIndex - 1] ?? -1) + 1
    const rangeEnd = (turnEnds[unitIndex] ?? -1) + 1
    // A turn is cacheable unless it holds reasoning/assistant rows inside the mutable tail
    // (`liveItem`): those render differently while live (streaming header / markdown). A turn
    // whose only live part is an unresolved tool call is cached and validated by `openCalls`.
    // Only the turn that itself contains `liveItem` can hold streaming rows; a turn *after*
    // it is closed by its own receipt and caches normally, so turns after a live turn keep
    // hitting the cache (goblin audit LOW #2).
    let finalUnit = true
    if (liveItem >= rangeStart && liveItem < rangeEnd) {
      for (let index = liveItem; index < rangeEnd; index += 1) {
        const kind = items[index]?.kind
        if (kind === 'reasoning' || kind === 'assistant') { finalUnit = false; break }
      }
    }
    const enter: UnitCursor = { hasPrev, inTurn: cursorInTurn, inReply: cursorInReply }
    const cached = prevUnits[unitIndex]
    if (finalUnit && cached !== undefined && unitReusable(cached, rangeStart, items, results, folds, enter, progressSame, profileStateSame, animatingClock)) {
      const base = out.length
      for (const line of cached.lines) out.push(line)
      for (let index = 0; index < cached.items.length; index += 1) {
        if (itemLines !== undefined) itemLines[rangeStart + index] = base + (cached.itemLines[index] ?? 0)
      }
      for (const [id, rel] of cached.consumedLines) consumedLines.set(id, base + rel)
      for (const turn of cached.turnOffsets) {
        turnOffsets.push({ id: turn.id, line: base + turn.line, preview: turn.preview })
      }
      // `liveItem` can sit inside a finished turn — a running `/btw` card, a running `!`
      // shell, an unresolved tool call, a pending prompt echo — and that turn is still
      // cacheable (`finalUnit` only rejects streaming reasoning/assistant rows). Restoring
      // its rows without restoring the live-tail split left `splitLine` as `out.length`, so
      // `liveStart` pointed past the still-live rows and inline `<Static>` printed them as
      // committed (audit HIGH #1). The split lands exactly where this render's own walk
      // would have put it: a consumed item keeps its group's first row (audit M1), anything
      // else its recorded item line.
      if (splitLine === undefined && liveItem >= rangeStart && liveItem < rangeEnd) {
        const liveObj = items[liveItem]
        const consumed = liveObj === undefined ? undefined : consumedLines.get(liveObj.id)
        splitLine = consumed ?? (base + (cached.itemLines[liveItem - rangeStart] ?? 0))
      }
      hasPrev = cached.exit.hasPrev
      cursorInTurn = cached.exit.inTurn
      cursorInReply = cached.exit.inReply
      nextUnits.push(cached)
      cursor = rangeEnd
      continue
    }
    // Always occupies a slot: `undefined` for an uncached turn keeps the turn ordinals of
    // every later entry aligned with `prevUnits[unitIndex]` (audit LOW #2).
    nextUnits.push(composeRange(rangeStart, rangeEnd, false, finalUnit))
    cursor = rangeEnd
  }
  // The open tail (an unfinished turn) plus, when streaming is included, the transient
  // live/draft blocks: never cached, composed with the same renderers and spacer rule.
  if (cursor < items.length || includeStreaming) composeRange(cursor, items.length, includeStreaming, false)

  // Where the live tail starts: the offset recorded for `liveItem` during this render, else
  // the end of the transcript (every row is final).
  const liveStart = splitLine ?? out.length

  if (cache !== undefined) {
    cache.width = w
    cache.expanded = expanded
    cache.thinking = state.thinking
    cache.workerProgress = state.workerProgress
    cache.profileState = state.profileState
    cache.palette = palette
    cache.profile = activeProfile
    cache.rail = rail
    cache.banner = banner
    cache.density = density
    cache.timestamps = timestamps
    cache.formatTimestamp = formatTimestamp
    cache.includeStreaming = includeStreaming
    cache.liveReasoning = liveReasoning
    cache.liveText = liveText
    cache.reasoning = folds.reasoning
    cache.tools = folds.tools
    cache.turns = folds.turns
    cache.cwd = state.cwd
    cache.items = items
    cache.lines = out
    cache.liveLine = liveStart
    cache.liveItem = liveItem
    cache.turnOffsets = turnOffsets
    cache.now = now
    cache.units = nextUnits.some(unit => unit !== undefined) ? nextUnits : undefined
  }
  return { lines: out, liveStart, turnOffsets }
}

/** The rendered transcript (see {@link buildLogLinesSplit}). */
export function buildLogLines(
  state: SessionState,
  width: number,
  expanded: boolean,
  palette: Palette,
  folds: FoldOverrides = {},
  cache?: LogRenderCache,
  profile?: ProfileExtension,
  now?: number,
  options: LogRenderOptions = {},
): RenderedLine[] {
  return buildLogLinesSplit(state, width, expanded, palette, folds, cache, profile, now, options).lines
}

/**
 * Whether the active (trailing) turn is folded away: the last item is a user prompt whose
 * turn the user collapsed, and no `turn/end` has closed it yet. Inline mode uses this to
 * decide whether the provisional live text is shown at all.
 */
function activeTurnCollapsed(state: SessionState, folds: FoldOverrides): boolean {
  const items = state.items
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const item = items[index]
    if (item === undefined) continue
    if (item.kind === 'turn-end') return false
    if (item.kind === 'user') return folds.turns?.get(item.id) === false
  }
  return false
}

/** Wrapped thinking lines the collapsed streaming preview keeps (the newest four). */
const STREAMING_THINKING_LINES = 4

/**
 * The braille spinner frame for one wall-clock reading, at the footer's 100 ms cadence.
 * A call with no clock (`now === undefined`) gets the first frame, so clock-less renders
 * stay deterministic.
 */
function spinnerFrameFor(now: number | undefined): string {
  const frames = FOOTER_SPINNER
  if (now === undefined || !Number.isFinite(now) || frames.length === 0) return frames[0] ?? '⠋'
  const index = ((Math.floor(now / 100) % frames.length) + frames.length) % frames.length
  return frames[index] ?? frames[0] ?? '⠋'
}

/**
 * The provisional tail: the reply text streamed so far (`live.text`, or the trunk draft
 * before the official chunks arrive) and live streaming reasoning, rendered through the
 * very same block projectors and spacer composer as the committed transcript. It is NOT
 * part of the committed log (`buildLogLines` never includes it) because inline mode feeds
 * `<Static>`, which prints an item once and never takes it back. Provisional rows have to
 * stay in the live region so they can grow, be replaced by retries, or vanish when the
 * real assistant message lands. Hidden while the active turn is folded.
 */
export function streamingLines(
  state: SessionState,
  width: number,
  folds: FoldOverrides = {},
  now?: number,
  rail: TurnRail = FREEHAND_RAIL,
): RenderedLine[] {
  // Same rule as the committed transcript (review S12): wrap to the cells the terminal has.
  const w = Math.max(4, Math.floor(Number.isFinite(width) ? width : 4))
  const profile = activeProfileOf(state)
  const ctx: LogContext = {
    width: w, thinking: state.thinking, expanded: false, palette: PALETTES.dark, profile, rail,
    ...(typeof state.cwd === 'string' && state.cwd.length > 0 ? { cwd: state.cwd } : {}),
    ...(now === undefined ? {} : { now }),
  }
  const items = state.items
  const results = new Map<string, Extract<Item, { kind: 'tool-result' }>>()
  const resultIndexById = new Map<number, number>()
  items.forEach((item, index) => {
    if (item.kind === 'tool-result') {
      results.set(item.callId, item)
      resultIndexById.set(item.id, index)
    }
  })
  // The same projection the transcript runs: settled items give the cursor (an open turn,
  // a folded turn hiding its tail) and the transient blocks are the ones projected at
  // `sourceIndex === items.length`.
  const projection = projectBlocks(
    items, 0, results, resultIndexById, state, ctx, folds, items.length, true,
    { printed: false, inTurn: false, inReply: false, silentTurn: false },
  )
  const out: RenderedLine[] = []
  let prevKind: TurnBlockKind | undefined
  for (const placement of projection.placements) {
    const { block } = placement
    if (block.sourceIndex !== items.length) continue
    const rows = renderTurnBlock(block, ctx, folds)
    if (rows.length === 0) continue
    // The provisional tail is composed like any transcript tail: no leading spacer before
    // its first block, and the same `rail.spacer` between live thinking and live reply the
    // settled pair will have.
    if (prevKind !== undefined) out.push(rail.spacer(placement.spacerInTurn))
    out.push(...rows)
    prevKind = block.kind
  }
  return out
}

// ---- viewport, dump, helpers ------------------------------------------------------------------------------------ //
export interface ViewportSlice { lines: RenderedLine[]; above: number; below: number; maxTop: number }

export function sliceViewport(lines: RenderedLine[], height: number, anchor: number | null): ViewportSlice {
  const h = Math.max(1, height)
  const maxTop = Math.max(0, lines.length - h)
  if (anchor === null || anchor >= maxTop) {
    const start = maxTop
    return { lines: lines.slice(start, start + h), above: start, below: 0, maxTop }
  }
  const start = Math.max(0, anchor)
  return { lines: lines.slice(start, start + h), above: start, below: Math.max(0, lines.length - (start + h)), maxTop }
}

export function plainTranscript(
  state: SessionState,
  width: number,
  palette: Palette,
  limit = 1000,
  options: Pick<LogRenderOptions, 'rail' | 'banner' | 'density' | 'timestamps' | 'formatTimestamp'> = {},
): string {
  // The scrollback dump is a snapshot, not a feed, so it carries the provisional tail too:
  // a still-streaming answer should not vanish from the transcript when the TUI exits.
  // Composing it through the same projector gives it the same inter-block spacers the
  // settled transcript uses, drawn through the active rail, banner style and density.
  const lines = buildLogLines(state, width, false, palette, {}, undefined, undefined, undefined, { includeStreaming: true, ...options })
  return lines.slice(-limit).map(line => plain(line.spans).trimEnd()).join('\n').trimEnd()
}

export { toolArgSummary }
