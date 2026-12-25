/** Log grammar after Microsoft FreeHand (MIT) (`freehand/ui.py`): thread, banded user turns, cards, diffs, receipts. */
import { diffCounts, diffLines, parseArgs, toolArgSummary, type FileDiff } from '../core/tools.js'
import {
  BRANCH, BRAND_NAME, CLOSE, INDENT, LOGO_WIDTH, PIPE, logoRows, type Palette,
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
/**
 * The column Thinking content hangs under: the cells the Thought header's ` ├─ ` branch and
 * its `▸ `/`▾ ` triangle occupy, so a thought line starts directly under `Thought`.
 *
 * Plain spaces, no leading `│`: a wrapped thought used to start each of its lines with a
 * rail glyph while its terminal-side continuations did not, which read as broken lines. The
 * indent is decoration, so a copy over the block yields the thought text alone.
 */
const THOUGHT_INDENT = '      '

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

function bannerLines(item: Extract<Item, { kind: 'banner' }>, width: number, p: Palette): RenderedLine[] {
  const beside: Span[][] = [
    [],
    [{ text: BRAND_NAME, bold: true }, { text: `  v${item.version}`, dim: true }],
    // Blank row: one line of breathing room between the wordmark block and the profile.
    [],
    [
      { text: 'profile ', dim: true },
      { text: item.target, bold: true, color: 'accent' },
      // An alias target that points at another dsh profile names it as the dsh profile, so
      // the row does not read `profile fast · profile flare`.
      ...(item.profile !== undefined && item.profile !== item.target ? [{ text: ` · dsh profile ${item.profile}`, dim: true }] : []),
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
    if (row !== undefined) for (const cell of row) spans.push({ text: cell.ch, ...(cell.color === undefined ? {} : { color: cell.color }) })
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

export function diffViewLines(files: FileDiff[], width: number, expanded: boolean): RenderedLine[] {
  const out: RenderedLine[] = []
  for (const file of files) {
    const diff = diffLines(file.oldText, file.newText)
    const counts = diffCounts(diff)
    out.push({ spans: [{ text: INDENT, color: 'rule' }, { text: fitText(sanitizeTerminalText(file.path), Math.max(width - 16, 16)), bold: true }, { text: ` +${counts.added}`, color: 'ok' }, { text: ` −${counts.removed}`, color: 'err' }], decor: cellWidth(INDENT) })
    const cap = expanded ? 400 : 24
    const diffRoom = Math.max(8, width - cellWidth(INDENT) - 2)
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
        const used = cellWidth(INDENT) + 2 + body.width
        const spans: Span[] = [
          { text: INDENT, color: 'rule', bg },
          { text: sign, color, bold: true, bg },
          { text: ' ', bg },
          ...body.spans,
        ]
        if (used < width) spans.push({ text: ' '.repeat(width - used), bg })
        out.push({ spans, decor: cellWidth(INDENT) })
        continue
      }
      // One long source line would otherwise widen the row past the terminal: clamp it the
      // way `unifiedDiffLines` does, and neutralize any escape it carries.
      const shown = fitText(sanitizeTerminalText(line.text), diffRoom)
      const spans: Span[] = [
        { text: INDENT, color: 'rule' },
        { text: sign, color: 'dim', bold: true },
        { text: ' ' },
        { text: shown, dim: true },
      ]
      out.push({ spans, decor: cellWidth(INDENT) })
    }
  }
  return out
}

export function unifiedDiffLines(diff: string, width: number, target?: ClickTarget): RenderedLine[] {
  return renderUnifiedDiff(diff, width, {
    indent: INDENT,
    ...(target === undefined ? {} : { target }),
  })
}

function toolGroupLines(entries: ToolEntry[], ctx: LogContext, open: boolean, key: string, shell: boolean): RenderedLine[] {
  const { width, profile } = ctx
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
      if (index > 0) out.push({ spans: [{ text: PIPE, color: 'rule' }], decor: cellWidth(PIPE) })
      const result = entry.result
      const bad = entryFailed(entry)
      const meta: Span[] = result === undefined
        ? [{ text: 'running', color: 'accent' }]
        : [{ text: statusFor(result), ...(bad ? { color: 'err' } : { dim: true }) }]
      // `headerSpans` sizes itself to the width it is given, while the branch gutter the row
      // prepends is 4 more cells: the room it gets is what the gutter leaves behind.
      const branchRoom = Math.max(8, width - cellWidth(BRANCH))
      out.push({
        spans: clampRow([{ text: BRANCH, color: 'rule' }, ...headerSpans(shell ? 'bash' : entry.call.name, entry.call.args, branchRoom, meta, profile?.tools?.toolArgSummary)], width),
        decor: cellWidth(BRANCH),
      })
      if (shell) {
        const lines = bashArgs(entry.call).trim().split('\n')
        for (const extra of lines.slice(1)) {
          out.push(...gutter([{ text: ' │  ', color: 'rule' }], [{ text: `  ${extra}` }], width))
        }
      }
      if (result === undefined) {
        if (!shell && entry.progress !== undefined) {
          for (const step of entry.progress.steps.slice(-3)) {
            // `gutter` accounts for the mark on BOTH the first row and its continuations;
            // wrapping the already-marked spans and prepending the mark again overflowed the
            // terminal by the mark's width on every wrapped row.
            const stepMark: Span[] = [{ text: ' │    ', color: 'rule' }]
            out.push(...gutter(stepMark, [{ text: `↳ ${step}`, dim: true }], width))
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
            for (const line of diffViewLines(result.diffs, width, open)) out.push(line)
          }
          return
        }
      }
      const body = result.output.replace(/\n+$/, '')
      const bodyLines = body.length === 0 ? (shell ? ['(no output)'] : []) : body.split('\n')
      const shown = bodyLines.length > 500 ? [...bodyLines.slice(0, 500), `… +${bodyLines.length - 500} lines`] : bodyLines
      const color = result.status === 'error' && !shell ? { color: 'err' } : { dim: true }
      const bodyMark: Span[] = [{ text: ' │    ', color: 'rule' }]
      for (const line of shown) {
        out.push(...gutter(bodyMark, [{ text: line, ...color }], width))
      }
      if (!shell && result.diffs !== undefined) {
        for (const line of diffViewLines(result.diffs, width, open)) out.push(line)
        const hiddenDiffs = result.diffs.some(file => diffLines(file.oldText, file.newText).length > 400)
        if (hiddenDiffs) out.push({ spans: [{ text: INDENT, color: 'rule' }, { text: '… more diff lines', dim: true }], decor: cellWidth(INDENT) })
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
        const counts = diffCounts(diffLines(file.oldText, file.newText))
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
  out.push(...gutter([{ text: BRANCH, color: 'rule' }], summary, width, [{ text: ' │  ', color: 'rule' }]))
  const FAILED_SHOWN = 3
  for (const entry of failed.slice(0, FAILED_SHOWN)) {
    const result = entry.result!
    const meta: Span[] = [{ text: statusFor(result), color: 'err' }]
    // The six-cell gutter is part of the row: give `headerSpans` only the room that is left,
    // then clamp as a belt so a long argument summary can never spill past the terminal.
    const failureGutter: Span[] = [{ text: ' │    ', color: 'rule' }]
    const failureRoom = Math.max(8, width - cellWidth(' │    '))
    out.push({
      spans: clampRow([...failureGutter, ...headerSpans(shell ? 'bash' : entry.call.name, entry.call.args, failureRoom, meta, profile?.tools?.toolArgSummary)], width),
      decor: cellWidth(' │    '),
    })
    const tail = result.output.replace(/\n+$/, '').split('\n')
    const shown = tail.length <= 8 ? tail : [`… +${tail.length - 7} earlier lines (ctrl+o for all of it)`, ...tail.slice(-7)]
    const tailMark: Span[] = [{ text: ' │      ', color: 'rule' }]
    for (const line of shown) {
      out.push(...gutter(tailMark, [{ text: line, dim: true }], width))
    }
  }
  if (failed.length > FAILED_SHOWN) out.push({ spans: [{ text: ' │    ', color: 'rule' }, { text: `… and ${failed.length - FAILED_SHOWN} more failed (click or ctrl+o to expand)`, dim: true }], decor: cellWidth(' │    ') })
  return out.map(line => ({ ...line, click: target }))
}

/** The cursor state a render threads from one item to the next. */
interface RenderState {
  printed: boolean
  inTurn: boolean
  inReply: boolean
  silentTurn: boolean
}

/** Where a rendered `turn-end` falls in the output, so the prefix it closes can be cached. */
interface RenderBoundary {
  index: number
  /** Line count at the boundary; filled in when the render reaches that item. */
  lineCount: number | undefined
  printed: boolean
  consumed: Set<number>
}

/** Line-offset bookkeeping for one render: where each item starts and where the live tail does. */
interface RenderTrack {
  /** Item index whose first row marks the still-mutable tail. */
  splitItem: number
  /** Filled in with the line offset where `splitItem` begins (its leading gap included). */
  splitLine: number | undefined
  /** Line offset per item index (only filled for the items this render walked). */
  itemLines?: number[]
  /**
   * Line offset of the tool group that consumed each tool result, keyed by the result's
   * item id. A group draws its results out of transcript order (every result of a step
   * arrives after all its calls), so a result's own rows start where its group does: a
   * live-tail split naming a consumed result has to point at the group's first row, not
   * past the rows already emitted for it.
   */
  consumedLines?: Map<number, number>
}

/** One finalized run of transcript items: everything up to and including a `turn-end`. */
interface LogPrefixBlock {
  items: Item[]
  lines: RenderedLine[]
  consumed: Set<number>
  printed: boolean
  /** Line offset of each prefix item, so a live-tail split inside the prefix is answerable. */
  itemLines: number[]
  /**
   * Tool calls in the prefix that had no result when it was rendered. Their rows show
   * the call running; once any of them gets a result (a result can land after its
   * turn closed, e.g. when a cancelled turn's tools settle late) the prefix is stale.
   */
  openCalls: string[]
  /** Where the prefix's user turns start, so a reused prefix still answers `turnOffsets`. */
  turnOffsets: TurnOffset[]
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
  /** The finalized prefix: items up to the last `turn-end` and the rows they produced. */
  prefix: LogPrefixBlock | undefined
  /**
   * The clock (`LogContext.now`) the cached rows were rendered with.
   *
   * A running worker or subagent lane animates from the clock while it waits on a tool
   * call, so a clock-only tick must re-render that lane even when nothing else changed —
   * but only when a lane is actually animating: with no live lane the identity fast path
   * still answers on a clock tick, and with one the settled prefix stays reusable.
   */
  now: number | undefined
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
    prefix: undefined,
    now: undefined,
  }
}

/**
 * Whether the cache was built for this width, folding, thinking mode and palette — the
 * structural key every rendered row depends on. `workerProgress` is checked on its own
 * (see {@link buildLogLinesSplit}): a progress event only affects a running lane, which
 * lives in the open turn, so the finalized prefix stays reusable.
 */
function renderKeyMatches(
  cache: LogRenderCache,
  width: number,
  expanded: boolean,
  state: SessionState,
  palette: Palette,
  folds: FoldOverrides,
  profile: ProfileExtension,
): boolean {
  return cache.width === width
    && cache.expanded === expanded
    && cache.thinking === state.thinking
    && cache.palette === palette
    && cache.profile === profile
    && cache.reasoning === folds.reasoning
    && cache.tools === folds.tools
    && cache.turns === folds.turns
    // File hyperlinks resolve against the session's cwd: a `/cwd` change re-renders them.
    && cache.cwd === state.cwd
}

/** Index of the last completed turn, or -1 when the transcript has no receipt yet. */
function lastTurnEndIndex(items: Item[]): number {
  for (let index = items.length - 1; index >= 0; index -= 1) {
    if (items[index]?.kind === 'turn-end') return index
  }
  return -1
}

/**
 * Whether a cached finalized prefix still renders exactly as it did.
 *
 * A tool call's rows depend on its result and, while it has none, on live
 * `workerProgress`. So the prefix is reusable when none of the calls that were open
 * when it was rendered has a result now, and — if any is still open — when the
 * progress object is the same one it was rendered with. A prefix whose calls were
 * all answered is independent of progress, so a progress event re-renders only the
 * open turn.
 */
function prefixStillValid(
  prefix: LogPrefixBlock,
  results: Map<string, Extract<Item, { kind: 'tool-result' }>>,
  progressSame: boolean,
): boolean {
  if (prefix.openCalls.some(callId => results.has(callId))) return false
  return prefix.openCalls.length === 0 || progressSame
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
function shellLines(item: ShellItem, width: number, open: boolean, inTurn: boolean): RenderedLine[] {
  const out: RenderedLine[] = []
  const lead: Span[] = inTurn ? [{ text: ' │  ', color: 'rule' }] : [{ text: '  ' }]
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
  const bodyMark: Span[] = inTurn
    ? [{ text: ' │  ', color: 'rule' }, { text: '│  ', color: 'rule' }]
    : [{ text: '  ' }, { text: '│  ', color: 'rule' }]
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

/**
 * Render `items[start..]` into `out`, continuing the cursor `st` and the consumed-id
 * set — the same grammar as before, split out so a cached prefix can stop and the
 * render resume at the next item.
 */
function renderLogItems(
  items: Item[],
  results: Map<string, Extract<Item, { kind: 'tool-result' }>>,
  state: SessionState,
  ctx: LogContext,
  folds: FoldOverrides,
  out: RenderedLine[],
  turnOffsets: TurnOffset[],
  st: RenderState,
  consumed: Set<number>,
  start: number,
  boundary: RenderBoundary | undefined,
  track?: RenderTrack,
): void {
  const w = ctx.width
  const palette = ctx.palette
  const turns = folds.turns
  const markBoundary = (index: number): void => {
    if (boundary === undefined || index !== boundary.index) return
    boundary.lineCount = out.length
    boundary.printed = st.printed
    boundary.consumed = new Set(consumed)
  }
  const gap = (kind: string): void => {
    if (st.printed) {
      out.push(st.inTurn ? { spans: [{ text: PIPE, color: 'rule' }], decor: cellWidth(PIPE) } : { spans: [] })
    }
    st.printed = true
    if (kind !== 'reply') st.inReply = false
  }
  const lead = (): Span[] => st.inTurn ? [{ text: ' │  ', color: 'rule' }] : [{ text: '  ' }]
  for (let i = start; i < items.length; i++) {
    const item = items[i]
    if (item === undefined) continue
    if (consumed.has(item.id)) {
      // A result its call's group already drew: its rows began where that group did, so a
      // live-tail split naming this item points at the group's first row. Recording it
      // keeps the tail honest when the split lands on an out-of-order result (interleaved
      // parallel calls, where the results come after every call of the step).
      const groupLine = track?.consumedLines?.get(item.id)
      if (track !== undefined && groupLine !== undefined) {
        if (track.itemLines !== undefined) track.itemLines[i] = groupLine
        if (track.splitLine === undefined && i === track.splitItem) track.splitLine = groupLine
      }
      continue
    }
    // Recorded before anything is emitted for this item, so the gap row leading into the
    // live tail belongs to the live tail too (it is what `<Static>` must not print yet).
    if (track !== undefined) {
      if (track.itemLines !== undefined) track.itemLines[i] = out.length
      if (track.splitLine === undefined && i === track.splitItem) track.splitLine = out.length
    }
    if (st.silentTurn) {
      if (item.kind === 'turn-end') {
        st.silentTurn = false
        st.inTurn = false
        st.inReply = false
        markBoundary(i)
        continue
      }
      if (item.kind !== 'user') continue
      st.silentTurn = false
    }
    switch (item.kind) {
      case 'banner':
        out.push(...bannerLines(item, w, palette))
        st.printed = true
        break
      case 'user': {
        gap('user')
        // Recorded before the prompt's own rows, so the offset is the row the rail tick
        // and an `Alt+↑/↓` jump land on.
        turnOffsets.push({ id: item.id, line: out.length, preview: turnPreview(item.text) })
        const open = turns?.get(item.id) ?? true
        const target: ClickTarget = { kind: 'turn', id: item.id, expanded: open }
        const wrapped = wrapParagraphs([{ text: item.text, bold: true }], w - 3)
        wrapped.forEach((line, index) => {
          const mark: Span[] = index === 0 ? [{ text: ' › ', color: 'accent', bold: true }] : [{ text: '   ' }]
          const spans: Span[] = [...mark.map(span => ({ ...span, bg: 'band' })), ...line.spans.map(span => ({ ...span, bg: 'band' }))]
          const used = cellWidth(plain(spans))
          if (used < w) spans.push({ text: ' '.repeat(w - used), bg: 'band' })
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
        st.inTurn = true
        st.inReply = false
        if (!open) st.silentTurn = true
        break
      }
      case 'command':
        gap('command')
        out.push(...gutter([{ text: ' › ', color: 'accent', bold: true }], [{ text: item.text }], w))
        break
      case 'info': {
        const mark = lead()
        const markW = decorOf(mark)
        const room = Math.max(10, w - markW)
        for (const line of item.lines) {
          for (const row of wrapSpans(line, room)) {
            out.push({
              spans: mergeSpans([...mark.map(span => ({ ...span })), ...row.spans]),
              decor: markW,
              ...(row.softWrap === true ? { softWrap: true } : {}),
            })
          }
        }
        st.printed = true
        break
      }
      case 'assistant': {
        gap('reply')
        const mark = st.inReply ? [{ text: ' │  ', color: 'rule' }] : [{ text: BRANCH, color: 'rule' }]
        const rest = [{ text: ' │  ', color: 'rule' }]
        markdownLines(item.text, w - 4, { ...(ctx.cwd === undefined ? {} : { cwd: ctx.cwd }) }).forEach((line, index) => {
          const markSpans = index === 0 ? mark : rest
          out.push({
            spans: mergeSpans([...markSpans.map(span => ({ ...span })), ...line.spans]),
            // Markdown rows carry their own decoration (a code block's `│ ` rail, a frame
            // header); it adds to the branch gutter so a copy skips both.
            decor: decorOf(markSpans) + (line.decor ?? 0),
            ...(line.softWrap === true ? { softWrap: true } : {}),
          })
        })
        st.inReply = true
        break
      }
      case 'reasoning': {
        gap('reasoning')
        if (ctx.thinking !== 'off' && item.text.trim().length > 0) {
          const open = folds.reasoning?.get(item.id) ?? ctx.thinking === 'full'
          const target: ClickTarget = { kind: 'reasoning', id: item.id, expanded: open }
          // The header hangs off the turn's own spine so the `│` at column 1 never breaks; the
          // expanded thought lines below it are plain indented text under the `Thought` label
          // (no leading `│` on the content rows, which used to make a wrapped thought read as
          // broken lines). The triangle is upright (never italic) and the same width folded or
          // open, so the header's decoration is fixed.
          const lines = item.text.split('\n').filter(line => line.trim().length > 0)
          const count = lines.length
          const body: Span[] = [
            { text: open ? '▾ ' : '▸ ', dim: true },
            { text: `Thought (${count} ${count === 1 ? 'line' : 'lines'})`, dim: true },
            { text: open ? ' · Ctrl-T to collapse' : ' · Ctrl-T to expand', dim: true },
          ]
          // Clamped like every other row: at a narrow width the header would otherwise run
          // past the viewport. `clampRow` collapses the row to one plain span when it has to
          // shorten, so the muted style is re-applied to whatever span comes back.
          const headerSpans = clampRow([{ text: BRANCH, color: 'rule', dim: true }, ...body], w)
            .map(span => ({ ...span, dim: true }))
          out.push({
            spans: headerSpans,
            click: target,
            decor: Math.min(cellWidth(BRANCH), w),
          })
          if (open) {
            // Wrapped here, not left to the terminal: a long thought line breaks inside the
            // viewport with the same plain indent on every row, so the fullscreen one-row
            // invariant holds and no continuation hangs off a rail glyph.
            const indentWidth = cellWidth(THOUGHT_INDENT)
            const bodyWidth = Math.max(4, w - indentWidth)
            for (const line of lines) {
              for (const row of wrapParagraphs([{ text: line, dim: true, italic: true }], bodyWidth)) {
                out.push({
                  spans: clampRow(mergeSpans([{ text: THOUGHT_INDENT, color: 'rule' }, ...row.spans]), w),
                  decor: Math.min(indentWidth, w),
                  click: target,
                  ...(row.softWrap === true ? { softWrap: true } : {}),
                })
              }
            }
          }
        }
        break
      }
      case 'tool-call': {
        // Group by the class the live-tail split measures (`toolGroupClass`), so a rendered
        // group is exactly the item run `mutableTailStart` sees. A lane call sitting among
        // ordinary calls — `read`, `subagent`, then the `read` result — starts its own
        // group instead of being swallowed into theirs, so its live rows are never
        // committed early and a folded group can never hold a lane's running summary.
        const cls = toolGroupClass(item, ctx.profile)
        // The line a consumed result's group starts on (the row's own item offset, gap
        // included), recorded so a live-tail split naming an out-of-order result lands on
        // the group's first row.
        const groupLine = out.length
        if (cls === 'lane') {
          // Profile lane tools (a provider's worker calls): consecutive calls of the
          // same class render as their own lanes, one per call.
          const entries: ToolEntry[] = []
          let j = i
          while (j < items.length) {
            const next = items[j]
            if (next?.kind === 'tool-call' && toolGroupClass(next, ctx.profile) === 'lane') {
              const result = results.get(next.callId)
              if (result !== undefined) {
                consumed.add(result.id)
                track?.consumedLines?.set(result.id, groupLine)
              }
              const progress = result === undefined ? state.workerProgress?.[next.callId] : undefined
              entries.push({ call: next, ...(result === undefined ? {} : { result }), ...(progress === undefined ? {} : { progress }) })
              j++
              continue
            }
            if (next?.kind === 'tool-result' && toolGroupClass(next, ctx.profile) === 'lane') {
              consumed.add(next.id)
              track?.consumedLines?.set(next.id, groupLine)
              j++
              continue
            }
            break
          }
          gap('tool')
          for (const entry of entries) {
            const rendered = ctx.profile?.tools?.renderToolLane?.(entry, ctx, folds)
            if (rendered !== undefined) {
              out.push(...rendered)
              continue
            }
            // A profile that marks a tool as a lane but renders no lane of its own still
            // gets its card: fall back to an ordinary tool block.
            const key = entry.call.callId.length > 0 ? entry.call.callId : `lane-${entry.call.id}`
            out.push(...toolGroupLines([entry], ctx, folds.tools?.get(key) ?? ctx.expanded, key, false))
          }
          i = j - 1
          break
        }
        const shell = cls === 'bash'
        const entries: ToolEntry[] = []
        let j = i
        while (j < items.length) {
          const next = items[j]
          if (next === undefined) break
          // Same class run only: a lane call inside an ordinary run ends this group, so the
          // lane keeps its own rows (and its own liveness) instead of being summarized into
          // a folded group whose summary can then go stale.
          if (toolGroupClass(next, ctx.profile) !== cls) break
          if (next.kind === 'tool-call') {
            const result = results.get(next.callId)
            const progress = result === undefined ? state.workerProgress?.[next.callId] : undefined
            entries.push({ call: next, ...(result === undefined ? {} : { result }), ...(progress === undefined ? {} : { progress }) })
            if (result !== undefined) {
              consumed.add(result.id)
              track?.consumedLines?.set(result.id, groupLine)
            }
            j++
            continue
          }
          if (next.kind === 'tool-result') {
            consumed.add(next.id)
            track?.consumedLines?.set(next.id, groupLine)
            j++
            continue
          }
          break
        }
        gap('tool')
        const first = entries[0]?.call
        const key = first?.callId !== undefined && first.callId.length > 0 ? first.callId : `${shell ? 'bash' : 'tool'}-${first?.id ?? 0}`
        const open = folds.tools?.get(key) ?? ctx.expanded
        out.push(...toolGroupLines(entries, ctx, open, key, shell))
        i = j - 1
        break
      }
      case 'tool-result':
        // orphaned results (no call found) are not drawn
        break
      case 'turn-end': {
        gap('done')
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
        out.push(...gutter(
          [{ text: CLOSE, color: 'rule' }],
          receipt,
          w,
          [{ text: ' '.repeat(cellWidth(CLOSE)) }],
        ))
        st.inTurn = false
        st.inReply = false
        break
      }
      case 'notice': {
        gap('notice')
        const color = item.style === 'warn' ? 'warn' : item.style === 'err' ? 'err' : undefined
        const text: Span = { text: item.text, ...(color === undefined ? { dim: true } : { color }) }
        out.push(...gutter(lead(), [text], w, lead()))
        break
      }
      case 'shell': {
        gap('shell')
        out.push(...shellLines(item, w, shellCardOpen(item, folds, ctx.expanded), st.inTurn))
        break
      }
      default: {
        // Any other item kind is profile-owned: only the active profile knows how to
        // draw it, and the core never names the kind itself.
        const itemCtx = st.inTurn ? { ...ctx, inTurn: true } : ctx
        const custom = ctx.profile?.items?.renderCustomItem?.(item, itemCtx, folds)
        if (custom !== undefined) {
          gap(item.kind)
          out.push(...custom)
        }
        break
      }
    }
    markBoundary(i)
  }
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

/**
 * Render the transcript and report the split between final rows and the live tail.
 * Everything before `liveStart` cannot change any more, so it is safe to hand to a
 * once-only writer like Ink's `<Static>`.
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
): LogRender {
  const activeProfile = activeProfileOf(state, profile)
  // The real terminal width decides the wrap: a 24-cell floor wrapped rows wider than a
  // narrow terminal, and the paint gate (clamp/sanitize) then silently dropped the tail of
  // every row (review S12). `wrapSpans`/`markdownLines` clamp to 4 cells themselves, so a
  // tiny width still renders one grapheme per row instead of losing text.
  const w = Math.max(4, Math.floor(Number.isFinite(width) ? width : 4))
  const ctx: LogContext = {
    width: w, thinking: state.thinking, expanded, palette, profile: activeProfile,
    ...(state.profileState === undefined ? {} : { profileState: state.profileState }),
    ...(typeof state.cwd === 'string' && state.cwd.length > 0 ? { cwd: state.cwd } : {}),
    ...(now === undefined ? {} : { now }),
  }
  const items = state.items
  const liveItem = mutableTailStart(state, activeProfile)
  const keyHit = cache !== undefined && renderKeyMatches(cache, w, expanded, state, palette, folds, activeProfile)
  // Live worker progress is compared apart from the structural key: it only ever changes
  // a running lane, which lives in the open turn. The profile's own per-session state
  // (a live subagent lane's steps) rides with it for the same reason.
  const progressSame = cache !== undefined && cache.workerProgress === state.workerProgress
  const profileStateSame = cache !== undefined && cache.profileState === state.profileState
  // A running worker or subagent lane animates its spinner and elapsed time from
  // `ctx.now`, so a clock-only tick has to re-render that lane even though nothing else
  // changed — a running tool call with no new progress events used to sit frozen on its
  // first frame. Only a live, animating lane (its rows are in the mutable tail) counts:
  // with no such lane the clock tick still answers on the identity fast path, and the
  // settled prefix before the lane is never re-rendered either way.
  const clockMoved = cache !== undefined && cache.now !== now
  const animatingClock = clockMoved && liveItem < items.length && activeProfile.isActivityAnimating?.(state) === true
  // Nothing about the transcript or its presentation changed — only the clock moved
  // (the 50 ms activity tick). Hand back the same array so the frame costs nothing.
  // `liveItem` is part of the check because it can move without the item array changing: a
  // pending `user` echo leaves the live tail the moment its prompt is dispatched (the item
  // stays, only `pendingEchoIds` shrinks — Round-4 T17), and a cached render would keep it
  // in the tail, painting the sent prompt twice.
  if (keyHit && progressSame && profileStateSame && !animatingClock && cache.items === items && cache.liveItem === liveItem && cache.lines !== undefined) {
    return {
      lines: cache.lines,
      liveStart: cache.liveLine ?? cache.lines.length,
      turnOffsets: cache.turnOffsets ?? [],
    }
  }

  const results = new Map<string, Extract<Item, { kind: 'tool-result' }>>()
  for (const item of items) if (item.kind === 'tool-result') results.set(item.callId, item)

  const out: RenderedLine[] = []
  const turnOffsets: TurnOffset[] = []
  const consumed = new Set<number>()
  const st: RenderState = { printed: false, inTurn: false, inReply: false, silentTurn: false }

  // Everything up to the last completed turn is final, so a render that already did
  // that work can start from there instead of re-wrapping the whole transcript.
  let start = 0
  let prefix: LogPrefixBlock | undefined
  const itemLines: number[] | undefined = cache === undefined ? undefined : []
  // A worker progress event leaves a finalized prefix untouched (every call in it has
  // its result, and only a result-less call reads progress), so the open turn is the
  // only thing re-rendered. A prefix holding a still-running call re-renders whole, as
  // does one where such a call has since been answered.
  // On an animating clock tick a prefix that holds a still-running lane (an open call
  // closed off by a turn receipt) rendered its rows at the previous clock reading, so it
  // re-renders with the tail. A prefix with no open call is unaffected by the clock and
  // stays reusable, which keeps every settled turn before the active lane O(1).
  const prefixProgressSame = progressSame && profileStateSame && !(animatingClock && (cache.prefix?.openCalls.length ?? 0) > 0)
  const candidate = keyHit && cache.prefix !== undefined && prefixStillValid(cache.prefix, results, prefixProgressSame)
    ? cache.prefix
    : undefined
  if (candidate !== undefined && candidate.items.length > 0 && candidate.items.length <= items.length) {
    let reusable = true
    for (let index = 0; index < candidate.items.length; index += 1) {
      if (candidate.items[index] !== items[index]) { reusable = false; break }
    }
    if (reusable) {
      for (const line of candidate.lines) out.push(line)
      // The prefix rows are copied verbatim, so its turns keep the offsets they had.
      for (const turn of candidate.turnOffsets) turnOffsets.push(turn)
      st.printed = candidate.printed
      for (const id of candidate.consumed) consumed.add(id)
      start = candidate.items.length
      prefix = candidate
      for (let index = 0; index < candidate.itemLines.length; index += 1) {
        itemLines![index] = candidate.itemLines[index]!
      }
    }
  }

  const cut = lastTurnEndIndex(items)
  const boundary: RenderBoundary | undefined = cache !== undefined && cut >= 0
    ? { index: cut, lineCount: undefined, printed: false, consumed: new Set<number>() }
    : undefined
  const track: RenderTrack = {
    splitItem: liveItem,
    splitLine: undefined,
    consumedLines: new Map<number, number>(),
    ...(itemLines === undefined ? {} : { itemLines }),
  }
  renderLogItems(items, results, state, ctx, folds, out, turnOffsets, st, consumed, start, boundary, track)

  // Where the live tail starts: the offset recorded for the live item in this render, or
  // one cached inside the reused prefix, else the end of the transcript (all final).
  const liveStart = track.splitLine
    ?? (prefix !== undefined && liveItem < start ? prefix.itemLines[liveItem] : undefined)
    ?? out.length

  if (cache !== undefined) {
    cache.width = w
    cache.expanded = expanded
    cache.thinking = state.thinking
    cache.workerProgress = state.workerProgress
    cache.profileState = state.profileState
    cache.palette = palette
    cache.profile = activeProfile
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
    if (boundary !== undefined && boundary.lineCount !== undefined) {
      const prefixLines = boundary.lineCount
      cache.prefix = {
        items: items.slice(0, cut + 1),
        lines: out.slice(0, prefixLines),
        consumed: boundary.consumed,
        printed: boundary.printed,
        itemLines: (itemLines ?? []).slice(0, cut + 1),
        turnOffsets: turnOffsets.filter(turn => turn.line < prefixLines),
        openCalls: items.slice(0, cut + 1)
          .filter((item): item is Extract<Item, { kind: 'tool-call' }> => item.kind === 'tool-call' && !results.has(item.callId))
          .map(item => item.callId),
      }
    } else if (cut < 0) {
      cache.prefix = undefined
    }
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
): RenderedLine[] {
  return buildLogLinesSplit(state, width, expanded, palette, folds, cache, profile, now).lines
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
 * before the official chunks arrive) as ` ├─ ` / ` │  ` rows. It is NOT part of the
 * committed transcript — `buildLogLines` never includes it — because inline mode feeds
 * `<Static>`, which prints an item once and never takes it back. Provisional rows have
 * to stay in the live region so they can grow, be replaced by retries, or vanish when
 * the real assistant message lands. Hidden while the active turn is folded.
 */
export function streamingLines(state: SessionState, width: number, folds: FoldOverrides = {}, now?: number): RenderedLine[] {
  // Same rule as the committed transcript (review S12): wrap to the cells the terminal has.
  const w = Math.max(4, Math.floor(Number.isFinite(width) ? width : 4))
  if (activeTurnCollapsed(state, folds)) return []
  const out: RenderedLine[] = []
  // Streaming main-thread thinking: while the model reasons before writing, the live tail
  // shows `⠋ Thinking…` on the turn's branch and the newest thought lines indented under the
  // label (plain spaces, no leading `│`), so the wait is visible before any reply text
  // arrives. Collapsed (`titles`, the default) previews the newest four wrapped lines;
  // `full` shows every line; `off` hides the block. The spinner frame turns with the
  // caller's clock (`now`), the same 100 ms cadence the footer uses.
  const reasoning = state.live.reasoning.length > 0 ? state.live.reasoning : (state.draft?.reasoning ?? '')
  if (state.thinking !== 'off' && reasoning.trim().length > 0) {
    out.push({
      spans: clampRow([
        { text: BRANCH, color: 'rule' },
        { text: `${spinnerFrameFor(now)} Thinking…`, color: 'accent', italic: true },
      ], w),
      decor: Math.min(cellWidth(BRANCH), w),
    })
    const indentWidth = cellWidth(THOUGHT_INDENT)
    const wrapped: RenderedLine[] = []
    for (const line of reasoning.split('\n')) {
      const trimmed = line.trim()
      if (trimmed.length === 0) continue
      for (const row of wrapParagraphs([{ text: trimmed, dim: true, italic: true }], Math.max(4, w - indentWidth))) {
        wrapped.push(row)
      }
    }
    const shown = state.thinking === 'full' ? wrapped : wrapped.slice(-STREAMING_THINKING_LINES)
    for (const row of shown) {
      out.push({
        spans: clampRow(mergeSpans([{ text: THOUGHT_INDENT, color: 'rule' }, ...row.spans]), w),
        decor: Math.min(indentWidth, w),
        ...(row.softWrap === true ? { softWrap: true } : {}),
      })
    }
  }
  const liveText = state.live.text.length > 0 ? state.live.text : (state.draft?.text ?? '')
  if (liveText.length === 0) return out
  const mark = [{ text: BRANCH, color: 'rule' }]
  const rest = [{ text: ' │  ', color: 'rule' }]
  // The provisional tail is markdown, like the reply it will become — so a heading, bold run
  // or unclosed code fence already looks the way it will when it commits. `streamingMarkdownLines`
  // renders the settled prefix from the lexer cache and only re-parses the growing tail.
  streamingMarkdownLines(liveText, w - 4, { ...(typeof state.cwd === 'string' && state.cwd.length > 0 ? { cwd: state.cwd } : {}) }).forEach((line, index) => {
    const lead = index === 0 ? mark : rest
    out.push({
      spans: mergeSpans([...lead, ...line.spans]),
      // Markdown rows carry their own decoration too (a code block's `│ ` rail, a frame
      // header); it adds to the branch gutter so a copy skips both.
      decor: decorOf(lead) + (line.decor ?? 0),
      ...(line.softWrap === true ? { softWrap: true } : {}),
    })
  })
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

export function plainTranscript(state: SessionState, width: number, palette: Palette, limit = 1000): string {
  // The scrollback dump is a snapshot, not a feed, so it carries the provisional tail too:
  // a still-streaming answer should not vanish from the transcript when the TUI exits.
  const lines = [...buildLogLines(state, width, false, palette), ...streamingLines(state, width)]
  return lines.slice(-limit).map(line => plain(line.spans).trimEnd()).join('\n').trimEnd()
}

export { toolArgSummary }
