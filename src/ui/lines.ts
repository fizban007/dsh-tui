import { diffCounts, diffLines, toolArgSummary } from '../core/tools.js'
import type { Item, LiveState, SessionState } from './controller.js'

export interface Span {
  text: string
  color?: string
  dim?: boolean
  bold?: boolean
}

export interface RenderedLine {
  spans: Span[]
}

export interface InlineSegment {
  text: string
  bold?: boolean
  code?: boolean
}

/** Split a line into **bold** and `code` spans (deliberately small). */
export function parseInline(line: string): InlineSegment[] {
  const segments: InlineSegment[] = []
  const pattern = /(\*\*[^*]+\*\*|`[^`]+`)/g
  let last = 0
  for (const match of line.matchAll(pattern)) {
    const index = match.index ?? 0
    if (index > last) segments.push({ text: line.slice(last, index) })
    const token = match[0]
    if (token.startsWith('**')) segments.push({ text: token.slice(2, -2), bold: true })
    else segments.push({ text: token.slice(1, -1), code: true })
    last = index + token.length
  }
  if (last < line.length) segments.push({ text: line.slice(last) })
  return segments.length === 0 ? [{ text: line }] : segments
}

function preview(text: string, limit: number): string {
  const flat = text.replace(/\s+/g, ' ').trim()
  return flat.length > limit ? `${flat.slice(0, Math.max(1, limit - 1))}…` : flat
}

/** Wrap styled spans into lines of at most `width` visible columns. */
export function wrapSpans(spans: Span[], width: number): RenderedLine[] {
  const w = Math.max(4, width)
  const lines: Span[][] = [[]]
  let used = 0
  for (const span of spans) {
    let rest = span.text
    while (rest.length > 0) {
      const room = w - used
      if (room <= 0) { lines.push([]); used = 0; continue }
      const piece = rest.slice(0, room)
      rest = rest.slice(room)
      lines[lines.length - 1]!.push({ ...span, text: piece })
      used += piece.length
    }
  }
  return lines.map(lineSpans => ({ spans: lineSpans }))
}

/** Split spans on embedded newlines, then wrap each paragraph. */
export function wrapParagraphs(spans: Span[], width: number): RenderedLine[] {
  const out: RenderedLine[] = []
  let current: Span[] = []
  const flush = (): void => {
    out.push(...wrapSpans(current, width))
    current = []
  }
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

/** Markdown-lite to styled lines: fences, headings, quotes, lists, bold, inline code. */
export function markdownToLines(text: string, width: number): RenderedLine[] {
  const w = Math.max(20, width)
  const out: RenderedLine[] = []
  let inFence = false
  for (const line of text.split('\n')) {
    if (/^\s*```/.test(line)) {
      inFence = !inFence
      const language = line.replace(/^\s*```/, '').trim()
      if (inFence && language.length > 0) out.push({ spans: [{ text: language, dim: true }] })
      continue
    }
    if (inFence) {
      out.push(...wrapParagraphs([{ text: line.length === 0 ? ' ' : line, color: 'cyan' }], w))
      continue
    }
    if (/^#{1,6}\s+/.test(line)) {
      out.push(...wrapParagraphs([{ text: line.replace(/^#{1,6}\s+/, ''), bold: true }], w))
      continue
    }
    if (/^\s*>/.test(line)) {
      out.push(...wrapParagraphs([{ text: line.replace(/^\s*>\s?/, ''), dim: true }], w))
      continue
    }
    if (/^\s*[-*+]\s+/.test(line) || /^\s*\d+[.)]\s+/.test(line)) {
      out.push(...wrapParagraphs([{ text: `  ${line.trim()}` }], w))
      continue
    }
    if (line.trim().length === 0) {
      out.push({ spans: [] })
      continue
    }
    const spans: Span[] = parseInline(line).map(segment => ({
      text: segment.code === true ? ` ${segment.text} ` : segment.text,
      ...(segment.bold === true ? { bold: true } : {}),
      ...(segment.code === true ? { color: 'cyan' } : {}),
    }))
    out.push(...wrapParagraphs(spans, w))
  }
  return out
}

function tailLines(text: string, max: number): { lines: string[]; hidden: number } {
  const lines = text.replace(/\s+$/, '').split('\n')
  if (lines.length <= max) return { lines, hidden: 0 }
  return { lines: lines.slice(-max), hidden: lines.length - max }
}

export function itemToLines(item: Item, width: number, showThinking: boolean): RenderedLine[] {
  const w = Math.max(20, width)
  switch (item.kind) {
    case 'user':
      return wrapParagraphs([{ text: `› ${item.text}`, color: 'cyan' }], w)
    case 'reasoning':
      return showThinking ? wrapParagraphs([{ text: `│ · ${item.text}`, dim: true }], w) : []
    case 'assistant':
      return markdownToLines(item.text, w)
    case 'tool-call':
      return wrapParagraphs([{ text: `├─ ● ${item.name} ${toolArgSummary(item.name, item.args, Math.max(24, w - 24))}`, color: 'yellow' }], w)
    case 'tool-result': {
      const out: RenderedLine[] = []
      const mark = item.status === 'ok' ? '✓' : '✗'
      const color = item.status === 'ok' ? 'gray' : 'red'
      const tail = tailLines(item.output, item.status === 'ok' ? 4 : 6)
      const empty = tail.lines.length === 0 && (item.diffs === undefined || item.diffs.length === 0)
      out.push({ spans: [{ text: `│  ${mark} ${item.name}${empty ? ' — no output' : ''}`, color }] })
      if (tail.hidden > 0) out.push({ spans: [{ text: `│    … ${tail.hidden} earlier lines (Ctrl+O for all)`, dim: true }] })
      for (const text of tail.lines) out.push(...wrapParagraphs([{ text: `│    ${text}`, dim: true }], w))
      for (const file of item.diffs ?? []) {
        const diff = diffLines(file.oldText, file.newText)
        const counts = diffCounts(diff)
        out.push({ spans: [
          { text: '│    ', dim: true },
          { text: preview(file.path, Math.max(12, w - 24)), color: 'gray' },
          { text: ` +${counts.added}`, color: 'green' },
          { text: ` −${counts.removed}`, color: 'red' },
        ] })
        for (const line of diff.slice(0, 24)) {
          const sign = line.type === 'add' ? '+' : line.type === 'del' ? '-' : ' '
          const span: Span = { text: `│    ${sign} ${preview(line.text, w - 10)}` }
          if (line.type === 'add') span.color = 'green'
          else if (line.type === 'del') span.color = 'red'
          else span.dim = true
          out.push({ spans: [span] })
        }
        if (diff.length > 24) out.push({ spans: [{ text: `│    … ${diff.length - 24} more diff lines`, dim: true }] })
      }
      return out
    }
    case 'turn-end': {
      const suffix = item.reason === 'completed' ? 'done' : item.reason
      return [{ spans: [{ text: `╰─ ${suffix}${item.durationMs === undefined ? '' : ` · ${(item.durationMs / 1000).toFixed(1)}s`}`, color: item.reason === 'completed' ? 'green' : 'yellow', dim: true }] }]
    }
    case 'notice': {
      const out: RenderedLine[] = []
      for (const line of item.text.split('\n')) {
        out.push(...wrapParagraphs([{ text: `▸ ${line}`, color: item.level === 'error' ? 'red' : 'yellow' }], w))
      }
      return out
    }
  }
}

export function buildTranscript(state: SessionState, width: number): RenderedLine[] {
  return state.items.flatMap(item => itemToLines(item, width, state.showThinking))
}

export function liveLines(live: LiveState, width: number, showThinking: boolean): RenderedLine[] {
  const w = Math.max(20, width)
  const out: RenderedLine[] = []
  if (showThinking && live.reasoning.length > 0) out.push(...wrapParagraphs([{ text: `│ · ${live.reasoning}`, dim: true }], w))
  const tools = Object.entries(live.tools).sort(([left], [right]) => Number(left) - Number(right))
  for (const [, tool] of tools) {
    out.push(...wrapParagraphs([{ text: `├─ ● ${tool.name || 'tool'} ${toolArgSummary(tool.name, tool.args, Math.max(24, w - 24))}`, color: 'yellow' }], w))
  }
  if (live.text.length > 0) out.push(...wrapParagraphs([{ text: live.text }], w))
  return out
}

export interface ViewportSlice {
  lines: RenderedLine[]
  /** Lines hidden above the viewport. */
  above: number
  /** Lines hidden below the viewport. */
  below: number
  /** Largest valid scroll anchor (top line index of the last page). */
  maxTop: number
}

/** Slice a viewport; `anchor === null` follows the tail. */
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

/** Plain text for the scrollback dump written when a fullscreen session exits. */
export function plainTranscript(state: SessionState, width: number, limit = 1000): string {
  const lines = [...buildTranscript(state, width), ...liveLines(state.live, width, state.showThinking)]
  return lines
    .slice(-limit)
    .map(line => line.spans.map(span => span.text).join('').trimEnd())
    .join('\n')
    .trimEnd()
}
