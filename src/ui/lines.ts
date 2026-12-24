/** Freehand's log grammar, ported from freehand/ui.py: thread, banded user turns, cards, diffs, receipts. */
import { diffCounts, diffLines, flareWorkerResult, parseArgs, toolArgSummary, type FileDiff, type FlareWorkerResult } from '../core/tools.js'
import {
  BRANCH, BRAND_NAME, BRAND_SLOGAN, CLOSE, INDENT, LOGO_WIDTH, PIPE, logoRows, type Palette,
} from './theme.js'
import type { Item, SessionState, WorkerActivity, WorkerProgress } from './controller.js'

export interface Span {
  text: string
  color?: string
  bg?: string
  bold?: boolean
  dim?: boolean
  italic?: boolean
  underline?: boolean
  inverse?: boolean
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
}

export interface FoldOverrides {
  reasoning?: ReadonlyMap<number, boolean>
  tools?: ReadonlyMap<string, boolean>
  /** User prompt id -> whether its agent response is shown (default true). */
  turns?: ReadonlyMap<number, boolean>
}

// ---- text measurement (terminal cells; CJK wide, as freehand's get_cwidth) --------------------------------------- //
function charWidth(ch: string): number {
  const code = ch.codePointAt(0) ?? 0
  if (code >= 0x1100 && (
    code <= 0x115f || code === 0x2329 || code === 0x232a ||
    (code >= 0x2e80 && code <= 0xa4cf) || (code >= 0xac00 && code <= 0xd7a3) ||
    (code >= 0xf900 && code <= 0xfaff) || (code >= 0xfe30 && code <= 0xfe6f) ||
    (code >= 0xff00 && code <= 0xff60) || (code >= 0xffe0 && code <= 0xffe6) ||
    (code >= 0x1f300 && code <= 0x1faff)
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
    if (used + w > width - 1) break
    out += ch
    used += w
  }
  return out + '…'
}

export function padText(text: string, width: number): string {
  return text + ' '.repeat(Math.max(0, width - cellWidth(text)))
}

function sameStyle(a: Span, b: Span): boolean {
  return a.color === b.color && a.bg === b.bg && a.bold === b.bold && a.dim === b.dim && a.italic === b.italic && a.underline === b.underline && a.inverse === b.inverse
}

function mergeSpans(spans: Span[]): Span[] {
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
      if (used + cw > w && used > 0) { lines.push([]); used = 0 }
      lines[lines.length - 1]!.push({ ...span, text: ch })
      used += cw
    }
  }
  return lines.map(line => ({ spans: mergeSpans(line) }))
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

function plain(spans: Span[]): string {
  return spans.map(span => span.text).join('')
}

/** Body beside *mark* on its first line and *rest* on the others (freehand's gutter); body wraps inside. */
export function gutter(mark: Span[], body: Span[], width: number, rest?: Span[]): RenderedLine[] {
  const markText = plain(mark)
  const restSpans = rest ?? [{ text: ' '.repeat(cellWidth(markText)) }]
  const bodyWidth = Math.max(10, width - cellWidth(markText))
  const wrapped = wrapParagraphs(body, bodyWidth)
  return wrapped.map((line, index) => ({ spans: mergeSpans([...(index === 0 ? mark : restSpans).map(s => ({ ...s })), ...line.spans]) }))
}

// ---- Markdown-lite, following freehand's Md styles -------------------------------------------------------------- //
export interface InlineSegment { text: string; bold?: boolean; code?: boolean }

export function inlineSpans(line: string): Span[] {
  const spans: Span[] = []
  const pattern = /(\*\*[^*]+\*\*|`[^`]+`|\[[^\]]+\]\([^)]+\))/
  const push = (span: Span): void => { if (span.text.length > 0) spans.push(span) }
  for (const part of line.split(pattern)) {
    if (part.length === 0) continue
    if (part.startsWith('**') && part.endsWith('**') && part.length > 4) push({ text: part.slice(2, -2), bold: true })
    else if (part.startsWith('`') && part.endsWith('`') && part.length > 2) push({ text: part.slice(1, -1), color: 'code' })
    else if (part.startsWith('[') && part.includes('](')) {
      const match = /^\[([^\]]+)\]\(([^)]+)\)$/.exec(part)
      if (match !== null) {
        push({ text: match[1] ?? '', color: 'accent', underline: true })
        push({ text: ` (${match[2] ?? ''})`, dim: true })
      } else push({ text: part })
    } else push({ text: part })
  }
  return spans
}

type TableAlign = 'left' | 'center' | 'right'

/** Split a Markdown table row on unescaped pipes outside inline code; outer border pipes are dropped. */
function splitTableRow(line: string): string[] {
  const trimmed = line.trim()
  const cells: string[] = []
  let current = ''
  let inCode = false
  for (let index = 0; index < trimmed.length; index++) {
    const ch = trimmed[index] ?? ''
    if (ch === '\\' && trimmed[index + 1] === '|') { current += '|'; index++; continue }
    if (ch === '`') { inCode = !inCode; current += ch; continue }
    if (ch === '|' && !inCode) { cells.push(current.trim()); current = ''; continue }
    current += ch
  }
  cells.push(current.trim())
  if (trimmed.startsWith('|')) cells.shift()
  if (trimmed.endsWith('|') && !trimmed.endsWith('\\|')) cells.pop()
  return cells
}

function isTableRow(line: string): boolean {
  return line.includes('|') && !/^\s*(```|~~~)/.test(line)
}

function tableAlignments(cells: string[]): TableAlign[] | undefined {
  const aligns: TableAlign[] = []
  for (const cell of cells) {
    const value = cell.trim()
    if (!/^:?-+:?$/.test(value)) return undefined
    const left = value.startsWith(':')
    const right = value.endsWith(':')
    aligns.push(left && right ? 'center' : right ? 'right' : 'left')
  }
  return aligns.length > 0 ? aligns : undefined
}

function padTableSpans(spans: Span[], width: number, align: TableAlign): Span[] {
  const pad = Math.max(0, width - cellWidth(plain(spans)))
  if (pad === 0) return spans
  if (align === 'right') return [{ text: ' '.repeat(pad) }, ...spans]
  if (align === 'center') {
    const left = Math.floor(pad / 2)
    const right = pad - left
    return [{ text: ' '.repeat(left) }, ...spans, ...(right > 0 ? [{ text: ' '.repeat(right) }] : [])]
  }
  return [...spans, { text: ' '.repeat(pad) }]
}

function tableColumnWidths(header: string[], aligns: TableAlign[], rows: string[][], width: number): number[] | undefined {
  const columns = header.length
  const gap = 3 // " │ "
  const available = width - (columns - 1) * gap
  if (available < columns * 4) return undefined
  const natural = new Array<number>(columns).fill(4)
  const consider = (cells: string[]): void => {
    for (let column = 0; column < columns; column++) {
      const cell = cells[column] ?? ''
      natural[column] = Math.max(natural[column] ?? 4, cellWidth(plain(inlineSpans(cell))))
    }
  }
  consider(header)
  for (const row of rows) consider(row)
  const totalNatural = natural.reduce((sum, value) => sum + value, 0)
  if (totalNatural <= available) return natural
  // Prefer a readable floor for each column (enough for short words/headers), then share the rest
  // in proportion to natural widths; fall back to a flat proportional floor for very narrow tables.
  const preferred = natural.map(value => Math.min(value, 14))
  const preferredTotal = preferred.reduce((sum, value) => sum + value, 0)
  let widths: number[]
  if (preferredTotal <= available) {
    widths = [...preferred]
    let remaining = available - preferredTotal
    const extra = natural.map((value, column) => Math.max(0, value - (widths[column] ?? 0)))
    const totalExtra = extra.reduce((sum, value) => sum + value, 0)
    if (totalExtra > 0) {
      for (let column = 0; column < columns; column++) {
        const add = Math.floor((extra[column] ?? 0) / totalExtra * remaining)
        widths[column] = (widths[column] ?? 0) + add
        remaining -= add
      }
      while (remaining > 0) {
        let pick = -1
        let best = 0
        for (let column = 0; column < columns; column++) {
          const capacity = (natural[column] ?? 0) - (widths[column] ?? 0)
          if (capacity > best) { best = capacity; pick = column }
        }
        if (pick < 0) break
        widths[pick] = (widths[pick] ?? 0) + 1
        remaining--
      }
    }
  } else {
    widths = natural.map(value => Math.max(4, Math.floor(value / totalNatural * available)))
  }
  let total = widths.reduce((sum, value) => sum + value, 0)
  while (total > available) {
    let widest = -1
    let size = 4
    for (let column = 0; column < columns; column++) {
      if ((widths[column] ?? 0) > size) { size = widths[column] ?? 0; widest = column }
    }
    if (widest < 0) break
    widths[widest] = (widths[widest] ?? 4) - 1
    total--
  }
  return total <= available ? widths : undefined
}

/** Word-aware wrapping for table cells; only over-long single words break by character. */
function wrapTableSpans(spans: Span[], width: number): RenderedLine[] {
  const words: Span[][] = []
  let word: Span[] = []
  for (const span of spans) {
    for (const ch of span.text) {
      if (/\s/.test(ch)) {
        if (word.length > 0) { words.push(mergeSpans(word)); word = [] }
      } else {
        word.push({ ...span, text: ch })
      }
    }
  }
  if (word.length > 0) words.push(mergeSpans(word))
  if (words.length === 0) return [{ spans: [] }]
  const lines: Span[][] = []
  let line: Span[] = []
  let used = 0
  const flush = (): void => { if (used > 0 || line.length > 0) { lines.push(mergeSpans(line)); line = []; used = 0 } }
  for (const current of words) {
    const length = cellWidth(plain(current))
    if (length > width) {
      flush()
      const pieces = wrapSpans(current, width).map(rendered => rendered.spans)
      for (let index = 0; index < pieces.length - 1; index++) lines.push(mergeSpans(pieces[index] ?? []))
      const last = pieces[pieces.length - 1] ?? []
      line = [...last]
      used = cellWidth(plain(last))
    } else if (used === 0) {
      line.push(...current)
      used = length
    } else if (used + 1 + length <= width) {
      line.push({ text: ' ' }, ...current)
      used += 1 + length
    } else {
      flush()
      line.push(...current)
      used = length
    }
  }
  flush()
  return (lines.length === 0 ? [[]] : lines).map(spans => ({ spans }))
}

function markdownTableLines(header: string[], aligns: TableAlign[], bodyRows: string[][], width: number): RenderedLine[] | undefined {
  const columns = header.length
  const rows = bodyRows.map(row => Array.from({ length: columns }, (_, column) => row[column] ?? ''))
  const widths = tableColumnWidths(header, aligns, rows, width)
  if (widths === undefined) return undefined
  const out: RenderedLine[] = []
  const emitRow = (cells: string[], bold: boolean): void => {
    const wrapped = cells.map((cell, column) => {
      const spans = inlineSpans(cell)
      const styled = bold ? spans.map(span => ({ ...span, bold: true })) : spans
      const lines = wrapTableSpans(styled, widths[column] ?? 4)
      return lines.length === 0 ? [{ spans: [] }] : lines
    })
    const height = Math.max(1, ...wrapped.map(lines => lines.length))
    for (let line = 0; line < height; line++) {
      const spans: Span[] = []
      for (let column = 0; column < columns; column++) {
        if (column > 0) spans.push({ text: ' │ ', color: 'rule' })
        const cellLine = wrapped[column]?.[line]
        spans.push(...padTableSpans(cellLine?.spans ?? [], widths[column] ?? 4, aligns[column] ?? 'left'))
      }
      out.push({ spans: mergeSpans(spans) })
    }
  }
  emitRow(header, true)
  const rule: string[] = []
  for (let column = 0; column < columns; column++) {
    if (column > 0) rule.push('─┼─')
    rule.push('─'.repeat(widths[column] ?? 4))
  }
  out.push({ spans: [{ text: rule.join(''), color: 'rule' }] })
  for (const row of rows) emitRow(row, false)
  return out
}

/** Markdown-lite to styled lines: fences, headings, quotes, "- " / "1." lists, tables, inline styles, links. */
export function markdownLines(text: string, width: number): RenderedLine[] {
  const out: RenderedLine[] = []
  const lines = text.split('\n')
  let inFence = false
  let fenceLang = ''
  for (let index = 0; index < lines.length; index++) {
    const raw = lines[index] ?? ''
    if (/^\s*```/.test(raw) || /^\s*~~~/.test(raw)) {
      if (!inFence) fenceLang = raw.replace(/^\s*(```|~~~)/, '').trim()
      inFence = !inFence
      continue
    }
    if (inFence) {
      const plainCode = ['', 'text', 'default', 'plaintext'].includes(fenceLang.toLowerCase())
      out.push(...wrapParagraphs([{ text: raw.length === 0 ? ' ' : raw, ...(plainCode ? { color: 'code' } : {}) }], width))
      continue
    }
    if (isTableRow(raw)) {
      const header = splitTableRow(raw)
      const delimiterRaw = lines[index + 1]
      const delimiter = delimiterRaw !== undefined && isTableRow(delimiterRaw) ? splitTableRow(delimiterRaw) : undefined
      const aligns = delimiter !== undefined && delimiter.length === header.length && header.length > 0 ? tableAlignments(delimiter) : undefined
      if (header.length > 0 && aligns !== undefined) {
        const body: string[][] = []
        let next = index + 2
        while (next < lines.length) {
          const line = lines[next] ?? ''
          if (line.trim().length === 0 || !isTableRow(line)) break
          body.push(splitTableRow(line))
          next++
        }
        const rendered = markdownTableLines(header, aligns, body, width)
        if (rendered !== undefined) {
          out.push(...rendered)
          index = next - 1
          continue
        }
      }
    }
    const heading = /^(#{1,6})\s+(.*)$/.exec(raw)
    if (heading !== null) {
      const level = (heading[1] ?? '#').length
      out.push(...wrapParagraphs([{ text: heading[2] ?? '', bold: true, ...(level === 1 ? { italic: true, underline: true } : {}) }], width))
      continue
    }
    if (/^\s*(-{3,}|\*{3,}|_{3,})\s*$/.test(raw)) {
      out.push({ spans: [{ text: '---', color: 'rule' }] })
      continue
    }
    if (/^\s*>/.test(raw)) {
      out.push(...wrapParagraphs([{ text: raw.replace(/^\s*>\s?/, ''), dim: true, italic: true }], width))
      continue
    }
    const bullet = /^(\s*)[-*+]\s+(.*)$/.exec(raw)
    if (bullet !== null) {
      const prefix = `${bullet[1] ?? ''}- `
      out.push(...gutter([{ text: prefix }], inlineSpans(bullet[2] ?? ''), width, [{ text: ' '.repeat(cellWidth(prefix)) }]))
      continue
    }
    const numbered = /^(\s*)(\d+)[.)]\s+(.*)$/.exec(raw)
    if (numbered !== null) {
      const prefix = `${numbered[1] ?? ''}${numbered[2] ?? '1'}. `
      out.push(...gutter([{ text: prefix }], inlineSpans(numbered[3] ?? ''), width, [{ text: ' '.repeat(cellWidth(prefix)) }]))
      continue
    }
    if (raw.trim().length === 0) { out.push({ spans: [] }); continue }
    out.push(...wrapParagraphs(inlineSpans(raw), width))
  }
  return out
}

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
  if (match !== null) return { title: (match[1] ?? '').trim(), body: text.slice(match[0].length).trim() }
  const trimmed = text.trim()
  if (trimmed.length === 0) return { title: '', body: '' }
  const first = trimmed.split('\n')[0] ?? ''
  const rest = trimmed.slice(first.length).trim()
  // dsh reasoning has no bold title: the first line is the label, the whole text is what expands under it.
  return { title: first.slice(0, 100).trim(), body: rest.length > 0 ? rest : trimmed }
}

// ---- bash runs: freehand's command kinds and summary line -------------------------------------------------------- //
const KINDS: Record<string, [string, string, string, string]> = {
  search: ['Searching for', 'Searched for', 'pattern', 'patterns'],
  read: ['Reading', 'Read', 'file', 'files'],
  list: ['Listing', 'Listed', 'directory', 'directories'],
  edit: ['Editing', 'Edited', 'file', 'files'],
  write: ['Writing', 'Wrote', 'file', 'files'],
  run: ['Running', 'Ran', 'shell command', 'shell commands'],
  scout: ['Scouting', 'Scouted', 'question', 'questions'],
  audit: ['Auditing', 'Audited', 'question', 'questions'],
  modify: ['Modifying', 'Modified', 'task', 'tasks'],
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
  scout: 'scout', audit: 'audit', modify: 'modify',
}
const FLARE_WORKER_TOOLS = new Set(['scout', 'audit', 'modify'])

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
}

function bannerLines(item: Extract<Item, { kind: 'banner' }>, width: number, p: Palette): RenderedLine[] {
  const beside: Span[][] = [
    [],
    [{ text: BRAND_NAME, bold: true }, { text: `  v${item.version}`, dim: true }],
    [{ text: BRAND_SLOGAN, dim: true, italic: true }],
    [],
    [
      { text: 'target ', dim: true },
      { text: item.target, bold: true, color: 'accent' },
      ...(item.profile !== undefined && item.profile !== item.target ? [{ text: ` · profile ${item.profile}`, dim: true }] : []),
    ],
    [{ text: [item.model, item.effort ?? 'default', item.provider].filter(part => part.length > 0).join(' · '), dim: true }],
    [{ text: shortPath(item.cwd), dim: true }],
  ]
  const drawn = width >= LOGO_WIDTH + 24
  if (!drawn) return beside.slice(1).map(spans => wrapSpans([{ text: '  ' }, ...spans], width)[0] ?? { spans: [] })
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
    out.push({ spans: mergeSpans(spans) })
  }
  return out
}

function bashArgs(call: Extract<Item, { kind: 'tool-call' }>): string {
  const args = parseArgs(call.args)
  const command = args?.command
  return typeof command === 'string' ? command : call.args
}

function statusText(result: Extract<Item, { kind: 'tool-result' }>): string {
  const time = result.durationMs === undefined ? '' : `${(result.durationMs / 1000).toFixed(1)}s`
  if (result.status === 'ok') return time
  const why = result.errorText ?? 'failed'
  return time.length > 0 ? `${why} · ${time}` : why
}

function headerSpans(name: string, argsJson: string, width: number, meta?: Span[]): Span[] {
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
    let argsText: string
    if (FLARE_WORKER_TOOLS.has(name)) {
      const mission = toolArgSummary(name, argsJson, 400)
      argsText = mission.length > 0 ? mission : argsJson
    } else {
      const parsed = parseArgs(argsJson)
      try { argsText = parsed === undefined ? argsJson : JSON.stringify(parsed) } catch { argsText = argsJson }
    }
    parts = [{ text: name, bold: true }, { text: `(${fitText(argsText, Math.max(room - name.length - 2, 12))})` }]
  }
  const used = cellWidth(plain(parts)) + 4
  const spans: Span[] = [...parts]
  if (meta !== undefined) spans.push({ text: ' '.repeat(Math.max(2, edge - used - metaWidth)) }, ...meta)
  return spans
}

function diffViewLines(files: FileDiff[], width: number, expanded: boolean): RenderedLine[] {
  const out: RenderedLine[] = []
  for (const file of files) {
    const diff = diffLines(file.oldText, file.newText)
    const counts = diffCounts(diff)
    out.push({ spans: [{ text: INDENT, color: 'rule' }, { text: fitText(file.path, Math.max(width - 16, 16)), bold: true }, { text: ` +${counts.added}`, color: 'ok' }, { text: ` −${counts.removed}`, color: 'err' }] })
    const cap = expanded ? 400 : 24
    for (const line of diff.slice(0, cap)) {
      const sign = line.type === 'add' ? '+' : line.type === 'del' ? '-' : ' '
      const bg = line.type === 'add' ? 'add_bg' : line.type === 'del' ? 'del_bg' : undefined
      const color = line.type === 'add' ? 'add' : line.type === 'del' ? 'del' : undefined
      const text = `${sign} ${line.text}`
      const used = cellWidth(INDENT) + cellWidth(text)
      const spans: Span[] = [
        { text: INDENT, color: 'rule', ...(bg === undefined ? {} : { bg }) },
        { text: sign, color: color ?? 'dim', bold: true, ...(bg === undefined ? {} : { bg }) },
        { text: ' ', ...(bg === undefined ? {} : { bg }) },
        { text: line.text, ...(color === undefined ? { dim: true } : { color }), ...(bg === undefined ? {} : { bg }) },
      ]
      if (bg !== undefined && used < width) spans.push({ text: ' '.repeat(width - used), bg })
      out.push({ spans })
    }
  }
  return out
}

function unifiedDiffLines(diff: string, width: number, target?: ClickTarget): RenderedLine[] {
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
    out.push({ spans, ...(target === undefined ? {} : { click: target }) })
  }
  return out
}

interface FlareResultStyle {
  /** Gutter printed on every row (worker lanes indent by a branch, `/btw` cards by a pipe). */
  indent?: string
  /** Dim the body (worker lanes) or print it in the terminal's normal color (`/btw` cards). */
  dim?: boolean
}

function flareResultLines(flare: FlareWorkerResult, width: number, failed: boolean, target?: ClickTarget, style: FlareResultStyle = {}): RenderedLine[] {
  const indent = style.indent ?? INDENT
  const dim = style.dim ?? true
  const quiet: { dim?: boolean } = dim ? { dim: true } : {}
  const out: RenderedLine[] = []
  const push = (spans: Span[]): void => { out.push({ spans: mergeSpans(spans), ...(target === undefined ? {} : { click: target }) }) }
  const bodyWidth = Math.max(10, width - cellWidth(indent))
  for (const line of markdownLines(flare.summary, bodyWidth)) {
    const styled = line.spans.map(span => failed ? { ...span, color: 'err' } : { ...span, ...quiet })
    push([{ text: indent, color: 'rule' }, ...styled])
  }
  if (flare.pins.length > 0 || flare.droppedPins > 0) {
    const dropped = flare.droppedPins > 0 ? `, ${flare.droppedPins} dropped` : ''
    push([{ text: indent, color: 'rule' }, { text: `Pins (${flare.pins.length}${dropped})`, bold: true, ...quiet }])
    for (const pin of flare.pins) {
      push([{ text: indent, color: 'rule' }, { text: '  ' }, { text: pin.header, color: 'accent', ...quiet }])
      for (const row of wrapSpans([{ text: pin.snippet, ...quiet }], Math.max(8, bodyWidth - 2))) {
        push([{ text: indent, color: 'rule' }, { text: '  ' }, ...row.spans])
      }
    }
  }
  if (flare.imagePins.length > 0) {
    push([{ text: indent, color: 'rule' }, { text: `Image pins (${flare.imagePins.length})`, bold: true, ...quiet }])
    for (const image of flare.imagePins) {
      for (const row of wrapSpans([{ text: image, ...quiet }], Math.max(8, bodyWidth - 2))) {
        push([{ text: indent, color: 'rule' }, { text: '  ' }, ...row.spans])
      }
    }
  }
  if (flare.files.length > 0) {
    const names = flare.files.map(file => file.path).join(', ')
    push([{ text: indent, color: 'rule' }, { text: `Changed files (${flare.files.length}, +${flare.added} −${flare.removed}): ${names}`, bold: true, ...quiet }])
  }
  if (flare.conflicts.length > 0) {
    const names = flare.conflicts.map(conflict => conflict.path).join(', ')
    push([{ text: indent, color: 'rule' }, { text: `Conflicts (${flare.conflicts.length}): ${names}`, bold: true, color: 'err' }])
    for (const conflict of flare.conflicts) {
      push([{ text: indent, color: 'rule' }, { text: '  ' }, { text: `${conflict.path} — ${conflict.reason}`, color: 'err' }])
      if (conflict.candidates.length > 0) {
        push([{ text: indent, color: 'rule' }, { text: '  ' }, { text: `candidates: ${conflict.candidates.join(', ')}`, ...quiet }])
      }
    }
  }
  // Conflicts owned by another modify worker in the batch: this worker's own change
  // applied, so the lane is not failed — but the conflicted file and its owner are
  // named here (the batch notice carries the same attribution in the transcript).
  if (flare.siblingConflicts.length > 0) {
    const names = flare.siblingConflicts.map(conflict => conflict.path).join(', ')
    push([{ text: indent, color: 'rule' }, { text: `Sibling conflicts (${flare.siblingConflicts.length}): ${names}`, bold: true, color: 'warn' }])
    for (const conflict of flare.siblingConflicts) {
      const owner = conflict.owner === undefined ? '' : ` (owner: ${conflict.owner})`
      push([{ text: indent, color: 'rule' }, { text: '  ' }, { text: `${conflict.path} — ${conflict.reason}${owner}`, color: 'warn' }])
      if (conflict.candidates.length > 0) {
        push([{ text: indent, color: 'rule' }, { text: '  ' }, { text: `candidates: ${conflict.candidates.join(', ')}`, ...quiet }])
      }
    }
  }
  if (flare.diff !== undefined) {
    out.push(...unifiedDiffLines(flare.diff, width, target))
  } else if (flare.noChanges) {
    push([{ text: indent, color: 'rule' }, { text: 'No repository changes', ...quiet }])
  }
  return out
}

function statusTextFor(result: Extract<Item, { kind: 'tool-result' }>, flare: FlareWorkerResult | undefined): string {
  if (result.status === 'ok' && flare?.success === false) {
    return flare.conflicts.length > 0 ? 'merge conflicts' : 'worker failed'
  }
  return statusText(result)
}

type ToolEntry = { call: Extract<Item, { kind: 'tool-call' }>; result?: Extract<Item, { kind: 'tool-result' }>; progress?: WorkerProgress }

function toolGroupLines(entries: ToolEntry[], ctx: LogContext, open: boolean, key: string, shell: boolean): RenderedLine[] {
  const { width } = ctx
  const target: ClickTarget = { kind: 'tool', key, expanded: open }
  const running = entries.some(entry => entry.result === undefined)
  const flareResults = new Map<ToolEntry, FlareWorkerResult | undefined>()
  for (const entry of entries) {
    if (entry.result !== undefined) flareResults.set(entry, flareWorkerResult(entry.call.name, entry.result.output))
  }
  const entryFailed = (entry: ToolEntry): boolean => {
    const result = entry.result
    if (result === undefined) return false
    return result.status === 'error' || flareResults.get(entry)?.success === false
  }
  const failed = entries.filter(entryFailed)
  const out: RenderedLine[] = []
  if (open) {
    entries.forEach((entry, index) => {
      if (index > 0) out.push({ spans: [{ text: PIPE, color: 'rule' }] })
      const result = entry.result
      const flare = flareResults.get(entry)
      const bad = entryFailed(entry)
      const meta: Span[] = result === undefined
        ? [{ text: 'running', color: 'accent' }]
        : [{ text: statusTextFor(result, flare), ...(bad ? { color: 'err' } : { dim: true }) }]
      out.push({ spans: [{ text: BRANCH, color: 'rule' }, ...headerSpans(shell ? 'bash' : entry.call.name, entry.call.args, width, meta)] })
      if (shell) {
        const lines = bashArgs(entry.call).trim().split('\n')
        for (const extra of lines.slice(1)) {
          out.push(...gutter([{ text: ' │  ', color: 'rule' }], [{ text: `  ${extra}` }], width))
        }
      }
      if (result === undefined) {
        if (!shell && entry.progress !== undefined) {
          for (const step of entry.progress.steps.slice(-3)) {
            const rendered = wrapSpans([{ text: ' │    ', color: 'rule' }, { text: `↳ ${step}`, dim: true }], width)
            rendered.forEach((row, i) => out.push(i === 0 ? row : { spans: [{ text: ' │    ', color: 'rule' }, ...row.spans] }))
          }
        }
        return
      }
      if (!shell && flare !== undefined) {
        out.push(...flareResultLines(flare, width, bad, target))
        if (result.diffs !== undefined) {
          for (const line of diffViewLines(result.diffs, width, open)) out.push(line)
        }
        return
      }
      const body = result.output.replace(/\n+$/, '')
      const bodyLines = body.length === 0 ? (shell ? ['(no output)'] : []) : body.split('\n')
      const shown = bodyLines.length > 500 ? [...bodyLines.slice(0, 500), `… +${bodyLines.length - 500} lines`] : bodyLines
      const color = result.status === 'error' && !shell ? { color: 'err' } : { dim: true }
      for (const line of shown) {
        const rendered = wrapSpans([{ text: ' │    ', color: 'rule' }, { text: line, ...color }], width)
        rendered.forEach((row, i) => out.push(i === 0 ? row : { spans: [{ text: ' │    ', color: 'rule' }, ...row.spans] }))
      }
      if (!shell && result.diffs !== undefined) {
        for (const line of diffViewLines(result.diffs, width, open)) out.push(line)
        const hiddenDiffs = result.diffs.some(file => diffLines(file.oldText, file.newText).length > 400)
        if (hiddenDiffs) out.push({ spans: [{ text: INDENT, color: 'rule' }, { text: '… more diff lines', dim: true }] })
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
      const flare = flareResults.get(entry)
      if (flare !== undefined) {
        added += flare.added
        removed += flare.removed
      }
    }
    if (added > 0) summary.push({ text: ` +${added}`, color: 'ok' })
    if (removed > 0) summary.push({ text: ` −${removed}`, color: 'err' })
  }
  out.push(...gutter([{ text: BRANCH, color: 'rule' }], summary, width, [{ text: ' │  ', color: 'rule' }]))
  const FAILED_SHOWN = 3
  for (const entry of failed.slice(0, FAILED_SHOWN)) {
    const result = entry.result!
    const meta: Span[] = [{ text: statusTextFor(result, flareResults.get(entry)), color: 'err' }]
    out.push({ spans: [{ text: ' │    ', color: 'rule' }, ...headerSpans(shell ? 'bash' : entry.call.name, entry.call.args, width, meta)] })
    const tail = result.output.replace(/\n+$/, '').split('\n')
    const shown = tail.length <= 8 ? tail : [`… +${tail.length - 7} earlier lines (ctrl+o for all of it)`, ...tail.slice(-7)]
    for (const line of shown) {
      const rendered = wrapSpans([{ text: ' │      ', color: 'rule' }, { text: line, dim: true }], width)
      rendered.forEach((row, i) => out.push(i === 0 ? row : { spans: [{ text: ' │      ', color: 'rule' }, ...row.spans] }))
    }
  }
  if (failed.length > FAILED_SHOWN) out.push({ spans: [{ text: ' │    ', color: 'rule' }, { text: `… and ${failed.length - FAILED_SHOWN} more failed (click or ctrl+o to expand)`, dim: true }] })
  return out.map(line => ({ ...line, click: target }))
}

/** Tool-call rows shown on a running lane by default — one line per call the worker made. */
const LANE_ROLL_ROWS = 3
/** Tool-call rows shown when the lane is expanded (click it or ctrl+o). */
const LANE_ROLL_ROWS_EXPANDED = 10
/** Round counters are bookkeeping, not activity: the lane header already carries `rN`. */
const ROUND_STEP = /^round \d+$/
/** The flare worker catalog's tool names: a step starting with one is a tool call. */
const WORKER_STEP_TOOLS = new Set(['shell', 'read', 'edit', 'write', 'view_image', 'finish'])

/**
 * A rolled step as a tool call, so the lane can render it with the main-thread
 * tool-call format. The controller attaches `tool`/`args` to every `phase: 'tool'`
 * step; a step that only carries text (a `steps`-ring fallback or older bridge data)
 * is recognised by its leading tool name. Nudges and anything else stay text steps.
 */
function workerStepRow(row: WorkerActivity): WorkerActivity {
  if (row.kind !== 'step' || row.tool !== undefined) return row
  const match = /^([A-Za-z_]+)(?:\s+([\s\S]*))?$/.exec(row.text)
  const tool = match?.[1] ?? ''
  if (!WORKER_STEP_TOOLS.has(tool)) return row
  const args = match?.[2]
  return { ...row, tool, ...(args === undefined || args.length === 0 ? {} : { args }) }
}

/**
 * The running worker's live tool calls in arrival order: one row per call, newest
 * last. Round counters are bookkeeping (the lane header carries `rN`), shell output
 * belongs to the `output` ring, and loop-guard nudges are not calls — so only
 * steps the worker made with a catalog tool survive. Falls back to the `steps` ring
 * when the server sent no roll.
 */
export function workerActivityRows(progress: WorkerProgress | undefined): WorkerActivity[] {
  if (progress === undefined) return []
  const rows: WorkerActivity[] = progress.roll !== undefined && progress.roll.length > 0
    ? progress.roll
    : progress.steps.map((text): WorkerActivity => ({ kind: 'step', text }))
  return rows
    .filter(row => row.kind === 'step' && !ROUND_STEP.test(row.text))
    .map(workerStepRow)
    .filter(row => row.tool !== undefined)
}

/**
 * The one-line label for a running worker's live reasoning, used by the activity
 * line: the model's own `**Title**` when it wrote one, otherwise the first line of
 * its thinking. Empty when the worker has reported no reasoning yet.
 */
export function workerThinkingTitle(reasoning: string | undefined): string {
  if (reasoning === undefined) return ''
  const title = reasoningTitle(reasoning).title
  return title.replace(/\s+/g, ' ').trim()
}

/** Main-thread display name for a worker tool: the shell tool renders as bash (`$ command`). */
function workerToolDisplayName(tool: string): string {
  return tool === 'shell' ? 'bash' : toolDisplayName(tool)
}

/** Fit a rendered row to the terminal width, so a lane row can never wrap into a second line. */
function clampRow(spans: Span[], width: number): Span[] {
  const text = plain(spans)
  if (cellWidth(text) <= width) return spans
  return [{ text: fitText(text, Math.max(4, width)) }]
}

/**
 * One rolled tool call as a single line in the main-thread tool-call format: the
 * lane's indent plus the branch arm, then the bold tool name with its fitted
 * argument summary (or the coloured `$ ` prefix the main thread gives bash). The
 * row is clamped to the terminal width, so it is one line at every width.
 */
function workerActivitySpans(entry: WorkerActivity, width: number): Span[] {
  const gutter = cellWidth(INDENT) + cellWidth(BRANCH)
  const room = Math.max(8, width - gutter)
  if (entry.tool !== undefined) {
    return clampRow([
      { text: INDENT, color: 'rule' },
      { text: BRANCH, color: 'rule' },
      ...headerSpans(workerToolDisplayName(entry.tool), entry.args ?? '', room),
    ], width)
  }
  return clampRow([{ text: INDENT, color: 'rule' }, { text: `↳ ${fitText(entry.text, room)}`, dim: true }], width)
}

/** The lane's gutter for a reserved (empty) row: keeps the vertical rule continuous. */
const LANE_GUTTER = ' │'

function workerLaneLines(entry: ToolEntry, ctx: LogContext, folds: FoldOverrides): RenderedLine[] {
  const { width } = ctx
  const call = entry.call
  const result = entry.result
  const progress = entry.progress
  const running = result === undefined
  const flare = result === undefined ? undefined : flareWorkerResult(call.name, result.output)
  const failed = result !== undefined && (result.status === 'error' || flare?.success === false)
  const key = call.callId.length > 0 ? call.callId : `worker-${call.id}`
  const override = folds.tools?.get(key)
  const open = override ?? ctx.expanded
  // A running lane shows its rolling activity until the user clicks it shut; finished
  // lanes keep the old default (folded, click or ctrl+o to expand).
  const target: ClickTarget = { kind: 'tool', key, expanded: running ? override ?? true : open }
  const out: RenderedLine[] = []
  const push = (spans: Span[]): void => { out.push({ spans: mergeSpans(spans), click: target }) }
  // The header names the round and the newest activity, never a `round N` counter.
  const newestActivity = running ? workerActivityRows(progress).at(-1)?.text : undefined
  const meta: Span[] = running
    ? [{
        text: `running${progress !== undefined && progress.round > 0 ? ` · r${progress.round}` : ''}${newestActivity !== undefined && newestActivity.length > 0 ? ` · ${fitText(newestActivity, 34)}` : ''}`,
        color: 'accent',
      }]
    : [{ text: statusTextFor(result, flare), ...(failed ? { color: 'err' } : { dim: true }) }]
  if (!running && flare !== undefined) {
    if (flare.added > 0) meta.push({ text: ` +${flare.added}`, color: 'ok' })
    if (flare.removed > 0) meta.push({ text: ` −${flare.removed}`, color: 'err' })
  }
  push(clampRow([{ text: BRANCH, color: 'rule' }, ...headerSpans(call.name, call.args, width, meta)], width))
  if (running) {
    // Clicking a running lane folds the rolling view away entirely (override === false);
    // otherwise it rolls by default and shows more rows once expanded.
    if (override === false) return out
    // Fixed-height window of one row per tool call: the window always occupies its full
    // row count, padded with empty gutter rows, so a running lane keeps the same height
    // as calls arrive (the viewport never jumps).
    const rollCount = open ? LANE_ROLL_ROWS_EXPANDED : LANE_ROLL_ROWS
    const shown = workerActivityRows(progress).slice(-rollCount)
    for (let i = shown.length; i < rollCount; i += 1) push([{ text: LANE_GUTTER, color: 'rule' }])
    for (const row of shown) push(workerActivitySpans(row, width))
    return out
  }
  if (open) {
    if (flare !== undefined) {
      out.push(...flareResultLines(flare, width, failed, target))
      if (result.diffs !== undefined) {
        for (const line of diffViewLines(result.diffs, width, open)) out.push({ ...line, click: target })
      }
    } else {
      const body = result.output.replace(/\n+$/, '')
      const bodyLines = body.length === 0 ? [] : body.split('\n')
      const shown = bodyLines.length > 500 ? [...bodyLines.slice(0, 500), `… +${bodyLines.length - 500} lines`] : bodyLines
      for (const line of shown) {
        push([{ text: ' │    ', color: 'rule' }, { text: line, ...(failed ? { color: 'err' } : { dim: true }) }])
      }
    }
  } else if (failed) {
    if (flare !== undefined) {
      for (const line of markdownLines(flare.summary, Math.max(10, width - 8)).slice(0, 2)) {
        push([{ text: ' │    ', color: 'rule' }, ...line.spans.map(span => ({ ...span, color: 'err' }))])
      }
    } else {
      const tail = result.output.replace(/\n+$/, '').split('\n').filter(line => line.trim().length > 0).slice(-2)
      for (const line of tail) {
        push([{ text: ' │    ', color: 'rule' }, { text: fitText(line, Math.max(12, width - 8)), color: 'err', dim: true }])
      }
    }
  }
  return out
}

/** The `/btw` card's body gutter: a pipe on every row, so the indented block reads as one column. */
const BTW_GUTTER = ' │ '

function btwLines(item: Extract<Item, { kind: 'btw' }>, width: number): RenderedLine[] {
  const out: RenderedLine[] = []
  const failed = item.status === 'error'
  const meta = item.status === 'running'
    ? 'running'
    : item.status === 'cancelling'
      ? 'cancelling'
      : item.status === 'cancelled' ? 'cancelled' : failed ? 'failed' : 'done'
  out.push(...gutter([{ text: ' ◇ ', color: 'accent', bold: true }], [
    { text: 'btw · ', color: 'accent', bold: true },
    { text: item.question, bold: true },
    { text: `  ${meta}`, ...(failed ? { color: 'err' as const } : { dim: true }) },
  ], width, [{ text: '   ' }]))
  // The body is the answer the user asked for, so it prints in the normal color —
  // dim is what made the whole card read like a thinking trace.
  const bodyMark: Span[] = [{ text: BTW_GUTTER, color: 'rule' }]
  // Still ours while the cancel is in flight: keep the live steps and shell output.
  if (item.status === 'running' || item.status === 'cancelling') {
    for (const step of item.steps.slice(-3)) {
      out.push(...gutter(bodyMark, [{ text: `↳ ${step}` }], width, bodyMark))
    }
    for (const line of (item.shellOutput ?? []).slice(-3)) {
      out.push(...gutter(bodyMark, [{ text: `$ ${line}`, color: 'code' }], width, bodyMark))
    }
    return out
  }
  if (item.output !== undefined && item.output.length > 0) {
    const flare = flareWorkerResult('scout', item.output)
    if (flare !== undefined) {
      out.push(...flareResultLines(flare, width, failed || flare.success === false, undefined, { indent: BTW_GUTTER, dim: false }))
    } else {
      for (const line of wrapParagraphs([{ text: item.output, ...(failed ? { color: 'err' } : {}) }], Math.max(8, width - cellWidth(BTW_GUTTER)))) {
        out.push({ spans: mergeSpans([{ text: BTW_GUTTER, color: 'rule' }, ...line.spans]) })
      }
    }
  }
  return out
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
  palette: Palette | undefined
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
    palette: undefined,
    reasoning: undefined,
    tools: undefined,
    turns: undefined,
    items: undefined,
    lines: undefined,
    liveLine: undefined,
    liveItem: undefined,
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
): boolean {
  return cache.width === width
    && cache.expanded === expanded
    && cache.thinking === state.thinking
    && cache.palette === palette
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

/** The tool-group class an item belongs to, or undefined when it is not a tool item at all. */
function toolGroupClass(item: Item | undefined): string | undefined {
  if (item === undefined) return undefined
  if (item.kind !== 'tool-call' && item.kind !== 'tool-result') return undefined
  if (FLARE_WORKER_TOOLS.has(item.name)) return 'worker'
  return item.name === 'bash' ? 'bash' : 'tool'
}

/** The first item of the contiguous run of `index`'s tool-group class. */
function toolGroupStart(items: Item[], index: number): number {
  const cls = toolGroupClass(items[index])
  let start = index
  while (start > 0 && toolGroupClass(items[start - 1]) === cls) start -= 1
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
 * - a `/btw` card that is still `running` (or `cancelling`): its steps, shell output
 *   and meta keep changing until it settles.
 */
export function mutableTailStart(state: SessionState): number {
  const items = state.items
  const answered = new Set<string>()
  for (const item of items) if (item.kind === 'tool-result') answered.add(item.callId)
  let live = items.length
  for (let index = 0; index < items.length; index += 1) {
    const item = items[index]
    if (item === undefined) continue
    if (item.kind === 'btw' && (item.status === 'running' || item.status === 'cancelling')) {
      live = Math.min(live, index)
      break
    }
    if (item.kind === 'tool-call' && !answered.has(item.callId)) {
      live = Math.min(live, toolGroupStart(items, index))
      break
    }
  }
  // A group that reaches the end of the transcript has not been closed off yet: a later
  // call of the same class would join it, changing the group's combined rows.
  const last = items.length - 1
  if (last >= 0 && toolGroupClass(items[last]) !== undefined) {
    live = Math.min(live, toolGroupStart(items, last))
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
    if (st.printed) out.push(st.inTurn ? { spans: [{ text: PIPE, color: 'rule' }] } : { spans: [] })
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
        const open = turns?.get(item.id) ?? true
        const target: ClickTarget = { kind: 'turn', id: item.id, expanded: open }
        const wrapped = wrapParagraphs([{ text: item.text, bold: true }], w - 3)
        wrapped.forEach((line, index) => {
          const mark: Span[] = index === 0 ? [{ text: ' › ', color: 'accent', bold: true }] : [{ text: '   ' }]
          const spans: Span[] = [...mark.map(span => ({ ...span, bg: 'band' })), ...line.spans.map(span => ({ ...span, bg: 'band' }))]
          const used = cellWidth(plain(spans))
          if (used < w) spans.push({ text: ' '.repeat(w - used), bg: 'band' })
          const rendered: RenderedLine = { spans: mergeSpans(spans) }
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
        const room = Math.max(10, w - cellWidth(plain(mark)))
        for (const line of item.lines) {
          for (const row of wrapSpans(line, room)) {
            out.push({ spans: mergeSpans([...mark.map(span => ({ ...span })), ...row.spans]) })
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
          out.push({ spans: mergeSpans([...(index === 0 ? mark : rest).map(span => ({ ...span })), ...line.spans]) })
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
          out.push({ spans: [{ text: ' ◇ Thinking...', dim: true, italic: true }], click: target })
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
        if (FLARE_WORKER_TOOLS.has(item.name)) {
          const entries: ToolEntry[] = []
          let j = i
          while (j < items.length) {
            const next = items[j]
            if (next?.kind === 'tool-call' && FLARE_WORKER_TOOLS.has(next.name)) {
              const result = results.get(next.callId)
              if (result !== undefined) consumed.add(result.id)
              const progress = result === undefined ? state.workerProgress?.[next.callId] : undefined
              entries.push({ call: next, ...(result === undefined ? {} : { result }), ...(progress === undefined ? {} : { progress }) })
              j++
              continue
            }
            if (next?.kind === 'tool-result' && FLARE_WORKER_TOOLS.has(next.name)) {
              consumed.add(next.id)
              j++
              continue
            }
            break
          }
          gap('tool')
          for (const entry of entries) out.push(...workerLaneLines(entry, ctx, folds))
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
          receipt = [{ text: `${item.outcome}${item.reason === undefined ? '' : `: ${item.reason}`}`, color: 'err' }]
        }
        out.push({ spans: [{ text: CLOSE, color: 'rule' }, ...receipt] })
        st.inTurn = false
        st.inReply = false
        break
      }
      case 'btw': {
        gap('btw')
        out.push(...btwLines(item, w))
        break
      }
      case 'notice': {
        gap('notice')
        const color = item.style === 'warn' ? 'warn' : item.style === 'err' ? 'err' : undefined
        const text: Span = { text: item.text, ...(color === undefined ? { dim: true } : { color }) }
        out.push(...gutter(lead(), [text], w, lead()))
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
): LogRender {
  const w = Math.max(24, width)
  const ctx: LogContext = { width: w, thinking: state.thinking, expanded, palette }
  const items = state.items
  const liveItem = mutableTailStart(state)
  const keyHit = cache !== undefined && renderKeyMatches(cache, w, expanded, state, palette, folds)
  // Live worker progress is compared apart from the structural key: it only ever changes
  // a running lane, which lives in the open turn.
  const progressSame = cache !== undefined && cache.workerProgress === state.workerProgress
  // Nothing about the transcript or its presentation changed — only the clock moved
  // (the 50 ms activity tick). Hand back the same array so the frame costs nothing.
  if (keyHit && progressSame && cache.items === items && cache.lines !== undefined) {
    return { lines: cache.lines, liveStart: cache.liveLine ?? cache.lines.length }
  }

  const results = new Map<string, Extract<Item, { kind: 'tool-result' }>>()
  for (const item of items) if (item.kind === 'tool-result') results.set(item.callId, item)

  const out: RenderedLine[] = []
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
  const candidate = keyHit && cache.prefix !== undefined && prefixStillValid(cache.prefix, results, progressSame)
    ? cache.prefix
    : undefined
  if (candidate !== undefined && candidate.items.length > 0 && candidate.items.length <= items.length) {
    let reusable = true
    for (let index = 0; index < candidate.items.length; index += 1) {
      if (candidate.items[index] !== items[index]) { reusable = false; break }
    }
    if (reusable) {
      for (const line of candidate.lines) out.push(line)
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
  renderLogItems(items, results, state, ctx, folds, out, st, consumed, start, boundary, track)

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
    cache.palette = palette
    cache.reasoning = folds.reasoning
    cache.tools = folds.tools
    cache.turns = folds.turns
    cache.items = items
    cache.lines = out
    cache.liveLine = liveStart
    cache.liveItem = liveItem
    if (boundary !== undefined && boundary.lineCount !== undefined) {
      cache.prefix = {
        items: items.slice(0, cut + 1),
        lines: out.slice(0, boundary.lineCount),
        consumed: boundary.consumed,
        printed: boundary.printed,
        itemLines: (itemLines ?? []).slice(0, cut + 1),
        openCalls: items.slice(0, cut + 1)
          .filter((item): item is Extract<Item, { kind: 'tool-call' }> => item.kind === 'tool-call' && !results.has(item.callId))
          .map(item => item.callId),
      }
    } else if (cut < 0) {
      cache.prefix = undefined
    }
  }
  return { lines: out, liveStart }
}

/** The rendered transcript (see {@link buildLogLinesSplit}). */
export function buildLogLines(
  state: SessionState,
  width: number,
  expanded: boolean,
  palette: Palette,
  folds: FoldOverrides = {},
  cache?: LogRenderCache,
): RenderedLine[] {
  return buildLogLinesSplit(state, width, expanded, palette, folds, cache).lines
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
  wrapParagraphs([{ text: liveText }], w - 4).forEach((line, index) => {
    out.push({ spans: mergeSpans([...(index === 0 ? mark : rest), ...line.spans]) })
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
