/** Freehand's log grammar, ported from freehand/ui.py: thread, banded user turns, cards, diffs, receipts. */
import { diffCounts, diffLines, parseArgs, toolArgSummary, type FileDiff } from '../core/tools.js'
import {
  BRANCH, BRAND_NAME, CLOSE, INDENT, LOGO_WIDTH, PIPE, logoRows, type Palette,
} from './theme.js'
import type { Item, SessionState, WorkerProgress } from './controller.js'
import type { ProfileExtension, ToolEntry } from '../profiles/types.js'
import { resolveProfile } from '../profiles/resolve.js'
import { markdownLines, streamingMarkdownLines } from './markdown.js'

/**
 * A profile's argument-summary hook, as `headerSpans` consumes it: given a tool name
 * and its parsed arguments, the one-line summary the profile wants shown (or
 * `undefined` to keep the core's own formatting).
 */
export type ArgSummaryHook = (name: string, args: Record<string, unknown>) => string | undefined

/**
 * The profile extension a render belongs to: the session's resolved profile when the
 * controller set one, else the fallback resolution from the session's profile name
 * (unit tests and stubs build bare states).
 */
export function profileOf(state: SessionState): ProfileExtension {
  return state.profileExtension ?? resolveProfile({ profile: state.profile })
}

export interface Span {
  text: string
  color?: string
  bg?: string
  bold?: boolean
  dim?: boolean
  italic?: boolean
  underline?: boolean
  inverse?: boolean
  strikethrough?: boolean
}

export type ClickTarget =
  | { kind: 'reasoning'; id: number; expanded: boolean }
  | { kind: 'tool'; key: string; expanded: boolean }
  | { kind: 'turn'; id: number; expanded: boolean }
  | { kind: 'tail' }

export interface RenderedLine {
  spans: Span[]
  /** What a click on this row does (pi-style MouseRegion targets on thinking and tool blocks). */
  click?: ClickTarget
  /** Optional [start, end) cell columns where the click target is active; the whole row when absent. */
  clickCols?: readonly [number, number]
  /**
   * Leading cells of decoration (the ` │    ` / ` ├─ ` gutter, a ` › ` prompt mark): mouse
   * selection and copy skip them, so a drag over an indented block yields its text alone.
   * A row whose whole width is decoration (a bare ` │` spacer) contributes an empty line.
   */
  decor?: number
  /**
   * True when this row is a continuation of the row above: the same logical line, wrapped
   * to the terminal width by `wrapSpans`, not a hard break. Copying across such a pair
   * joins them back into one line instead of inserting a newline mid-sentence.
   */
  softWrap?: boolean
}

export interface FoldOverrides {
  reasoning?: ReadonlyMap<number, boolean>
  tools?: ReadonlyMap<string, boolean>
  /** User prompt id -> whether its agent response is shown (default true). */
  turns?: ReadonlyMap<number, boolean>
}

// ---- terminal sanitization -------------------------------------------------------------------------------------- //
//
// Everything a row prints came from somewhere else: a model's answer, a tool's output, a
// file's bytes, a session log. Any of those can carry terminal control sequences, so a row
// is filtered before Ink ever sees it — otherwise a tool result could move the cursor,
// recolour the screen, or (with OSC 8) draw a hyperlink that is not there.
const ANSI_OSC = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g
const ANSI_STRING = /\x1b[PX^_][\s\S]*?(?:\x1b\\|\x07)/g
const ANSI_CSI = /\x1b\[[0-9;?]*[ -/]*[@-~]/g
const ANSI_TWO_BYTE = /\x1b[@-Z\\-_]/g
/** C0/C1 controls that survive the sequence strips: everything except `\n` (line structure). */
const CONTROL_CHARS = /[\x00-\x08\x0b-\x1f\x7f-\x9f]/g

/**
 * Plain terminal-safe text: CSI, OSC, DCS/APC/PM/SOS and stray two-byte escapes are removed,
 * tabs expand to two spaces (a tab would jump to the next 8-cell stop and overflow a row),
 * and the remaining C0/C1 controls are dropped. `\n` is kept — line structure belongs to the
 * wrapping layer, which splits on it.
 */
export function sanitizeTerminalText(text: string): string {
  if (text.length === 0) return text
  return text
    .replace(ANSI_OSC, '')
    .replace(ANSI_STRING, '')
    .replace(ANSI_CSI, '')
    .replace(ANSI_TWO_BYTE, '')
    .replace(/\t/g, '  ')
    .replace(CONTROL_CHARS, '')
}

// ---- text measurement (terminal cells; CJK wide, as freehand's get_cwidth) --------------------------------------- //
const COMBINING_MARK = /\p{Mark}/u
/** Code points a terminal draws as an emoji glyph (✅ ❌ ⚡ ⭐ …), two cells wide. */
const EMOJI_PRESENTATION = /\p{Emoji_Presentation}/u

/**
 * Terminal cells one code point occupies: 0 for combining marks, zero-width joiners/spaces,
 * variation selectors and controls (they attach to the glyph before them instead of taking
 * a cell of their own); 2 for CJK/fullwidth and the emoji a terminal draws double-width
 * (✅ ❌ ⚡ ⭐ …, plus ⚠ which is text-default but rendered wide); 1 otherwise.
 *
 * `\p{Emoji_Presentation}` is the exact set of code points that are emoji by default, so
 * box drawing, arrows and the checklist glyphs (`☐ ☑ ✓`) stay one cell — only the symbols a
 * terminal actually widens are counted as two.
 */
function charWidth(ch: string): number {
  const code = ch.codePointAt(0) ?? 0
  if (code < 0x20 || (code >= 0x7f && code <= 0x9f)) return 0
  if (code === 0x200b || (code >= 0x200c && code <= 0x200f) || code === 0x2060 || code === 0xfeff) return 0
  if ((code >= 0xfe00 && code <= 0xfe0f) || (code >= 0xe0100 && code <= 0xe01ef)) return 0
  if (code >= 0x300 && COMBINING_MARK.test(ch)) return 0
  if (code >= 0x231a && EMOJI_PRESENTATION.test(ch)) return 2
  if (code === 0x26a0) return 2
  if (code >= 0x1100 && (
    code <= 0x115f || code === 0x2329 || code === 0x232a ||
    (code >= 0x2e80 && code <= 0xa4cf) || (code >= 0xac00 && code <= 0xd7a3) ||
    (code >= 0xf900 && code <= 0xfaff) || (code >= 0xfe30 && code <= 0xfe6f) ||
    (code >= 0xff00 && code <= 0xff60) || (code >= 0xffe0 && code <= 0xffe6) ||
    (code >= 0x1f000 && code <= 0x1faff) || (code >= 0x20000 && code <= 0x3fffd)
  )) return 2
  return 1
}

export function cellWidth(text: string): number {
  let width = 0
  for (const ch of text) width += charWidth(ch)
  return width
}

export function fitText(text: string, width: number): string {
  if (cellWidth(text) <= width) return text
  let out = ''
  let used = 0
  for (const ch of text) {
    const w = charWidth(ch)
    // Zero-width code points ride along with their base glyph: a combining mark or a
    // variation selector must not be dropped because the base filled the last cell.
    if (w > 0 && used + w > width - 1) break
    out += ch
    used += w
  }
  return out + '…'
}

export function padText(text: string, width: number): string {
  return text + ' '.repeat(Math.max(0, width - cellWidth(text)))
}

function sameStyle(a: Span, b: Span): boolean {
  return a.color === b.color && a.bg === b.bg && a.bold === b.bold && a.dim === b.dim && a.italic === b.italic
    && a.underline === b.underline && a.inverse === b.inverse && a.strikethrough === b.strikethrough
}

export function mergeSpans(spans: Span[]): Span[] {
  const out: Span[] = []
  for (const span of spans) {
    if (span.text.length === 0) continue
    const last = out[out.length - 1]
    if (last !== undefined && sameStyle(last, span)) last.text += span.text
    else out.push({ ...span })
  }
  return out
}

/** Wrap styled spans to at most `width` cells. */
export function wrapSpans(spans: Span[], width: number): RenderedLine[] {
  const w = Math.max(4, width)
  const lines: Span[][] = [[]]
  let used = 0
  for (const span of spans) {
    for (const ch of span.text) {
      const cw = charWidth(ch)
      // A zero-width code point (combining mark, variation selector, ZWJ) belongs to the
      // glyph before it: wrapping there would put the accent on the next row by itself.
      if (cw > 0 && used + cw > w && used > 0) { lines.push([]); used = 0 }
      lines[lines.length - 1]!.push({ ...span, text: ch })
      used += cw
    }
  }
  // Every row after the first is a soft wrap of the same logical line: a copy that spans
  // the break must join it back rather than turn the width into a newline.
  return lines.map((line, index) => ({ spans: mergeSpans(line), ...(index > 0 ? { softWrap: true } : {}) }))
}

export function wrapParagraphs(spans: Span[], width: number): RenderedLine[] {
  const out: RenderedLine[] = []
  let current: Span[] = []
  const flush = (): void => { out.push(...wrapSpans(current, width)); current = [] }
  for (const span of spans) {
    const parts = span.text.split('\n')
    parts.forEach((part, index) => {
      if (index > 0) flush()
      if (part.length > 0) current.push({ ...span, text: part })
    })
  }
  flush()
  return out
}

export function plain(spans: Span[]): string {
  return spans.map(span => span.text).join('')
}

/** Cells of a decoration prefix (a gutter mark or prompt gutter), for `RenderedLine.decor`. */
function decorOf(spans: readonly Span[]): number {
  return cellWidth(spans.map(span => span.text).join(''))
}

/** Fit a rendered row to the terminal width, so it can never wrap into a second line. */
export function clampRow(spans: Span[], width: number): Span[] {
  const text = plain(spans)
  if (cellWidth(text) <= width) return spans
  return [{ text: fitText(text, Math.max(4, width)) }]
}

/**
 * The last gate before Ink: one row, terminal-safe, and never wider than the terminal.
 *
 * Fullscreen mode paints exactly `viewportHeight` rows, so a single row carrying a newline
 * (or a control sequence that moves the cursor) corrupts every row above it. This sanitizes
 * each span's text (`sanitizeTerminalText`, then any surviving `\r`/`\n` becomes a space) and
 * clamps the total cell width to `width`, keeping span styling intact and shrinking `decor`
 * to what actually survived.
 */
export function sanitizeRow(row: RenderedLine, width: number): RenderedLine {
  const limit = Math.max(1, Math.floor(width))
  const spans: Span[] = []
  let used = 0
  let truncated = false
  for (const span of row.spans) {
    const text = sanitizeTerminalText(span.text).replace(/[\r\n]/g, ' ')
    if (text.length === 0) continue
    let kept = ''
    for (const ch of text) {
      const cw = charWidth(ch)
      if (cw > 0 && used + cw > limit) { truncated = true; break }
      kept += ch
      used += cw
    }
    if (kept.length > 0) spans.push({ ...span, text: kept })
    if (truncated) break
  }
  const merged = mergeSpans(spans)
  const decor = row.decor === undefined ? undefined : Math.min(row.decor, cellWidth(plain(merged)))
  return {
    ...row,
    spans: merged,
    ...(decor === undefined ? {} : { decor }),
  }
}


/** Body beside *mark* on its first line and *rest* on the others (freehand's gutter); body wraps inside. */
export function gutter(mark: Span[], body: Span[], width: number, rest?: Span[]): RenderedLine[] {
  const markText = plain(mark)
  const restSpans = rest ?? [{ text: ' '.repeat(cellWidth(markText)) }]
  const bodyWidth = Math.max(10, width - cellWidth(markText))
  const wrapped = wrapParagraphs(body, bodyWidth)
  const markWidth = cellWidth(markText)
  const restWidth = cellWidth(plain(restSpans))
  return wrapped.map((line, index) => ({
    spans: mergeSpans([...(index === 0 ? mark : restSpans).map(s => ({ ...s })), ...line.spans]),
    decor: index === 0 ? markWidth : restWidth,
    // The gutter only changes the mark; a wrapped row is still the same logical line.
    ...(line.softWrap === true ? { softWrap: true } : {}),
  }))
}

// ---- Markdown (CommonMark/GFM, see markdown.ts) ---------------------------------------------------------------- //
//
// The renderer lives in `markdown.ts` so the row grammar (this file) and the markdown
// grammar (marked plus our gutters, code frames and tables) stay separate concerns. These
// re-exports keep every existing importer working.
export { inlineSpans, markdownLines } from './markdown.js'

// ---- freehand's text helpers ------------------------------------------------------------------------------------ //
const IRREGULAR: Record<string, string> = {
  being: 'was', beginning: 'began', breaking: 'broke', bringing: 'brought', building: 'built',
  buying: 'bought', catching: 'caught', choosing: 'chose', coming: 'came', cutting: 'cut',
  dealing: 'dealt', digging: 'dug', doing: 'did', drawing: 'drew', feeling: 'felt', finding: 'found',
  getting: 'got', giving: 'gave', going: 'went', having: 'had', hitting: 'hit', holding: 'held',
  keeping: 'kept', knowing: 'knew', laying: 'laid', leading: 'led', leaving: 'left', letting: 'let',
  losing: 'lost', making: 'made', meaning: 'meant', meeting: 'met', paying: 'paid', putting: 'put',
  reading: 'read', running: 'ran', saying: 'said', seeing: 'saw', seeking: 'sought', selling: 'sold',
  sending: 'sent', setting: 'set', shooting: 'shot', showing: 'showed', sitting: 'sat',
  speaking: 'spoke', spending: 'spent', splitting: 'split', standing: 'stood', sticking: 'stuck',
  taking: 'took', teaching: 'taught', telling: 'told', thinking: 'thought', understanding: 'understood',
  winning: 'won', writing: 'wrote',
}
const NOT_VERBS = new Set(['anything', 'billing', 'ceiling', 'evening', 'everything', 'morning', 'nothing', 'pricing', 'something', 'spring', 'string', 'thing', 'things'])

/** "Clarifying the task" -> "Clarified the task" (freehand's past_tense). */
export function pastTense(title: string): string {
  const words = title.split(' ')
  const past = (word: string): string | undefined => {
    const low = word.toLowerCase()
    if (!low.endsWith('ing') || low.length < 5 || !/^[a-z]+$/.test(low) || NOT_VERBS.has(low)) return undefined
    let done: string | undefined
    for (const prefix of ['', 're', 'un', 'over', 'out', 'mis', 'under']) {
      if (low.startsWith(prefix)) {
        const stem = low.slice(prefix.length)
        if (IRREGULAR[stem] !== undefined) { done = prefix + IRREGULAR[stem]; break }
      }
    }
    if (done === undefined) {
      const stem = low.slice(0, -3)
      done = stem.endsWith('y') && !'aeiou'.includes(stem.at(-2) ?? '') ? `${stem.slice(0, -1)}ied` : stem.endsWith('e') ? `${stem}d` : `${stem}ed`
    }
    return word[0] === word[0]?.toUpperCase() ? done.charAt(0).toUpperCase() + done.slice(1) : done
  }
  const first = words.length > 0 ? past(words[0] ?? '') : undefined
  if (first === undefined) return title
  words[0] = first
  for (let i = 1; i < words.length - 1; i++) {
    if ((words[i] === 'and' || words[i] === 'or') && past(words[i + 1] ?? '') !== undefined) words[i + 1] = past(words[i + 1] ?? '') ?? words[i + 1] ?? ''
  }
  return words.join(' ')
}

export function kfmt(n: number): string {
  return n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${(n / 1e3).toFixed(1)}K` : String(Math.trunc(n))
}

export function duration(seconds: number): string {
  const s = Math.trunc(seconds)
  return s < 60 ? `${s}s` : s < 3600 ? `${Math.trunc(s / 60)}m ${String(s % 60).padStart(2, '0')}s` : `${Math.trunc(s / 3600)}h ${String(Math.trunc(s % 3600 / 60)).padStart(2, '0')}m`
}

export function shortPath(path: string, home: string = process.env.HOME ?? ''): string {
  if (home.length > 0 && (path === home || path.startsWith(`${home}/`))) return `~${path.slice(home.length)}`
  return path
}

/** Extract the reasoning step's title the way freehand does: "**Title**" or the first line. */
export function reasoningTitle(text: string): { title: string; body: string } {
  const match = /^\s*\*\*(.+?)\*\*\s*/s.exec(text)
  // The label lands on the one-line activity row, so every whitespace run (a multi-line
  // `**…\n…**` heading included) collapses to a single space.
  if (match !== null) return { title: (match[1] ?? '').replace(/\s+/g, ' ').trim(), body: text.slice(match[0].length).trim() }
  const trimmed = text.trim()
  if (trimmed.length === 0) return { title: '', body: '' }
  const first = trimmed.split('\n')[0] ?? ''
  const rest = trimmed.slice(first.length).trim()
  // dsh reasoning has no bold title: the first line is the label, the whole text is what expands under it.
  return { title: first.slice(0, 100).replace(/\s+/g, ' ').trim(), body: rest.length > 0 ? rest : trimmed }
}

// ---- bash runs: freehand's command kinds and summary line -------------------------------------------------------- //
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

export function toolDisplayName(name: string): string { return name }

// ---- log items ---------------------------------------------------------------------------------------------------- //
export interface LogContext {
  width: number
  thinking: 'titles' | 'full' | 'off'
  expanded: boolean
  palette: Palette
  /** The active profile extension: owns lanes, custom items and tool summaries. */
  profile?: ProfileExtension
  /**
   * The active profile's own per-session state (DST's plan mode, goal, todos and live
   * subagent lanes). Passed through untouched: the core has no idea what is in it.
   */
  profileState?: unknown
}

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
    for (const line of diff.slice(0, cap)) {
      const sign = line.type === 'add' ? '+' : line.type === 'del' ? '-' : ' '
      const bg = line.type === 'add' ? 'add_bg' : line.type === 'del' ? 'del_bg' : undefined
      const color = line.type === 'add' ? 'add' : line.type === 'del' ? 'del' : undefined
      // One long source line would otherwise widen the row past the terminal: clamp it the
      // way `unifiedDiffLines` does, and neutralize any escape it carries.
      const shown = fitText(sanitizeTerminalText(line.text), diffRoom)
      const text = `${sign} ${shown}`
      const used = cellWidth(INDENT) + cellWidth(text)
      const spans: Span[] = [
        { text: INDENT, color: 'rule', ...(bg === undefined ? {} : { bg }) },
        { text: sign, color: color ?? 'dim', bold: true, ...(bg === undefined ? {} : { bg }) },
        { text: ' ', ...(bg === undefined ? {} : { bg }) },
        { text: shown, ...(color === undefined ? { dim: true } : { color }), ...(bg === undefined ? {} : { bg }) },
      ]
      if (bg !== undefined && used < width) spans.push({ text: ' '.repeat(width - used), bg })
      out.push({ spans, decor: cellWidth(INDENT) })
    }
  }
  return out
}

export function unifiedDiffLines(diff: string, width: number, target?: ClickTarget): RenderedLine[] {
  const out: RenderedLine[] = []
  for (const raw of diff.split('\n')) {
    const add = raw.startsWith('+') && !raw.startsWith('+++')
    const del = raw.startsWith('-') && !raw.startsWith('---')
    const header = raw.startsWith('+++') || raw.startsWith('---') || raw.startsWith('diff ') || raw.startsWith('index ')
    const hunk = raw.startsWith('@@')
    const truncated = raw.startsWith('... [truncated')
    const sign = add ? '+' : del ? '-' : ' '
    const bg = add ? 'add_bg' : del ? 'del_bg' : undefined
    const color = add ? 'add' : del ? 'del' : hunk ? 'accent' : undefined
    const display = add || del ? raw.slice(1) : raw
    const max = Math.max(8, width - cellWidth(INDENT) - 2)
    const shown = fitText(display, max)
    const spans: Span[] = [
      { text: INDENT, color: 'rule', ...(bg === undefined ? {} : { bg }) },
      { text: sign, color: color ?? 'dim', bold: true, ...(bg === undefined ? {} : { bg }) },
      { text: ' ', ...(bg === undefined ? {} : { bg }) },
      {
        text: shown,
        ...(color === undefined ? { dim: true } : { color }),
        ...(header || hunk || truncated ? { dim: true } : {}),
        ...(truncated ? { italic: true } : {}),
        ...(bg === undefined ? {} : { bg }),
      },
    ]
    const used = cellWidth(INDENT) + 2 + cellWidth(shown)
    if (bg !== undefined && used < width) spans.push({ text: ' '.repeat(width - used), bg })
    out.push({ spans, decor: cellWidth(INDENT), ...(target === undefined ? {} : { click: target }) })
  }
  return out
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
    items: undefined,
    lines: undefined,
    liveLine: undefined,
    liveItem: undefined,
    turnOffsets: undefined,
    prefix: undefined,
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

/**
 * The item index where the part of the transcript that can still change begins
 * (`items.length` when every item is final).
 *
 * Inline mode feeds `<Static>`, which prints each row once and never takes it back, so
 * only rows that cannot change may reach it. Three things are still live:
 *
 * - a `tool-call` with no `tool-result` yet (its group renders `running`), plus the
 *   rest of its group — the surrounding calls and results share one rendered group, so
 *   a group is only final once its own rows stop depending on the transcript;
 * - a trailing tool group that is not closed by a following item: another call of the
 *   same class could still join it and change the group's summary;
 * - a profile-owned item that reports itself live (`profile.items.isLiveItem`): its
 *   steps, output and meta keep changing until it settles.
 */
export function mutableTailStart(state: SessionState, profile?: ProfileExtension): number {
  const activeProfile = profile ?? profileOf(state)
  const items = state.items
  const answered = new Set<string>()
  for (const item of items) if (item.kind === 'tool-result') answered.add(item.callId)
  let live = items.length
  for (let index = 0; index < items.length; index += 1) {
    const item = items[index]
    if (item === undefined) continue
    if (activeProfile.items?.isLiveItem?.(item) === true) {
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
    if (item === undefined || consumed.has(item.id)) continue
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
        markdownLines(item.text, w - 4).forEach((line, index) => {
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
          // pi's hidden thinking label: the block folds to one muted label and expands to the whole text.
          out.push({ spans: [{ text: ' ◇ Thinking...', dim: true, italic: true }], click: target, decor: 3 })
          if (open) {
            for (const line of item.text.split('\n')) {
              if (line.trim().length === 0) continue
              out.push(...gutter([{ text: ' │ ', color: 'rule' }], [{ text: line, dim: true, italic: true }], w).map(rendered => ({ ...rendered, click: target })))
            }
          }
        }
        break
      }
      case 'tool-call': {
        if (ctx.profile?.tools?.isLaneTool?.(item.name) === true) {
          // Profile lane tools (a provider's worker calls): consecutive calls of the
          // same kind render as their own lanes, one per call.
          const isLane = (name: string): boolean => ctx.profile?.tools?.isLaneTool?.(name) === true
          const entries: ToolEntry[] = []
          let j = i
          while (j < items.length) {
            const next = items[j]
            if (next?.kind === 'tool-call' && isLane(next.name)) {
              const result = results.get(next.callId)
              if (result !== undefined) consumed.add(result.id)
              const progress = result === undefined ? state.workerProgress?.[next.callId] : undefined
              entries.push({ call: next, ...(result === undefined ? {} : { result }), ...(progress === undefined ? {} : { progress }) })
              j++
              continue
            }
            if (next?.kind === 'tool-result' && isLane(next.name)) {
              consumed.add(next.id)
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
        const shell = item.name === 'bash'
        const entries: ToolEntry[] = []
        let j = i
        while (j < items.length) {
          const next = items[j]
          if (next === undefined) break
          if (next.kind === 'tool-call' && (next.name === 'bash') === shell) {
            const result = results.get(next.callId)
            const progress = result === undefined ? state.workerProgress?.[next.callId] : undefined
            entries.push({ call: next, ...(result === undefined ? {} : { result }), ...(progress === undefined ? {} : { progress }) })
            if (result !== undefined) consumed.add(result.id)
            j++
            continue
          }
          if (next.kind === 'tool-result' && (next.name === 'bash') === shell) { consumed.add(next.id); j++; continue }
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
      default: {
        // Any other item kind is profile-owned: only the active profile knows how to
        // draw it, and the core never names the kind itself.
        const custom = ctx.profile?.items?.renderCustomItem?.(item, ctx, folds)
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
): LogRender {
  const activeProfile = profile ?? profileOf(state)
  const w = Math.max(24, width)
  const ctx: LogContext = {
    width: w, thinking: state.thinking, expanded, palette, profile: activeProfile,
    ...(state.profileState === undefined ? {} : { profileState: state.profileState }),
  }
  const items = state.items
  const liveItem = mutableTailStart(state, activeProfile)
  const keyHit = cache !== undefined && renderKeyMatches(cache, w, expanded, state, palette, folds, activeProfile)
  // Live worker progress is compared apart from the structural key: it only ever changes
  // a running lane, which lives in the open turn. The profile's own per-session state
  // (a live subagent lane's steps) rides with it for the same reason.
  const progressSame = cache !== undefined && cache.workerProgress === state.workerProgress
  const profileStateSame = cache !== undefined && cache.profileState === state.profileState
  // Nothing about the transcript or its presentation changed — only the clock moved
  // (the 50 ms activity tick). Hand back the same array so the frame costs nothing.
  if (keyHit && progressSame && profileStateSame && cache.items === items && cache.lines !== undefined) {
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
  const candidate = keyHit && cache.prefix !== undefined && prefixStillValid(cache.prefix, results, progressSame && profileStateSame)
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
    cache.items = items
    cache.lines = out
    cache.liveLine = liveStart
    cache.liveItem = liveItem
    cache.turnOffsets = turnOffsets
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
): RenderedLine[] {
  return buildLogLinesSplit(state, width, expanded, palette, folds, cache, profile).lines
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

/**
 * The provisional tail: the reply text streamed so far (`live.text`, or the trunk draft
 * before the official chunks arrive) as ` ├─ ` / ` │  ` rows. It is NOT part of the
 * committed transcript — `buildLogLines` never includes it — because inline mode feeds
 * `<Static>`, which prints an item once and never takes it back. Provisional rows have
 * to stay in the live region so they can grow, be replaced by retries, or vanish when
 * the real assistant message lands. Hidden while the active turn is folded.
 */
export function streamingLines(state: SessionState, width: number, folds: FoldOverrides = {}): RenderedLine[] {
  const w = Math.max(24, width)
  const liveText = state.live.text.length > 0 ? state.live.text : (state.draft?.text ?? '')
  if (liveText.length === 0 || activeTurnCollapsed(state, folds)) return []
  const mark = [{ text: BRANCH, color: 'rule' }]
  const rest = [{ text: ' │  ', color: 'rule' }]
  const out: RenderedLine[] = []
  // The provisional tail is markdown, like the reply it will become — so a heading, bold run
  // or unclosed code fence already looks the way it will when it commits. `streamingMarkdownLines`
  // renders the settled prefix from the lexer cache and only re-parses the growing tail.
  streamingMarkdownLines(liveText, w - 4).forEach((line, index) => {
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
