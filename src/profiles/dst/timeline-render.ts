/**
 * Read-only timeline rendering for the DST profile: the 1-row composer progress strip
 * and concise `timeline_*` transcript cards.
 *
 * Every row obeys the fullscreen 1-row invariant: text is sanitized with
 * `sanitizeTerminalText`, wrapped with `wrapParagraphs`, and clamped to `width` before it
 * reaches Ink. No row carries an embedded newline or exceeds the terminal width.
 */
import { BRIDGE_METHODS } from '../../core/bridge-contract.js'
import type { SessionState } from '../../core/session.js'
import { railOf } from '../../ui/theme.js'
import {
  cellWidth, clampRow, fitText, mergeSpans, plain, sanitizeTerminalText, wrapParagraphs,
  type ClickTarget, type RenderedLine, type Span,
} from '../../ui/text.js'
import type { LogContext, ToolEntry } from '../types.js'
import {
  formatProgress, formatProgressChange, normalizeTimelineReceipt, timelineStatusColor,
  timelineStatusGlyph, timelineStatusLabel, TIMELINE_DOCK_HINT_MIN_WIDTH, TIMELINE_DOCK_MIN_WIDTH,
  type DstTimelineState, type TimelineCounts, type TimelineParts, type TimelineReceipt,
  type TimelineTreeSummary,
} from './timeline.js'

function isRecord(value: unknown): value is Record<string, any> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function cleanLine(value: unknown, max: number): string {
  if (typeof value !== 'string' && typeof value !== 'number') return ''
  const clean = sanitizeTerminalText(String(value)).replace(/\s+/g, ' ').trim()
  return clean.length <= max ? clean : `${clean.slice(0, Math.max(0, max - 1)).trimEnd()}…`
}

function cleanBlock(value: unknown, max: number): string {
  if (typeof value !== 'string') return ''
  const clean = sanitizeTerminalText(value).trim()
  return clean.length <= max ? clean : `${clean.slice(0, Math.max(0, max - 1)).trimEnd()}…`
}

function rowOf(spans: Span[], width: number): Span[] {
  const merged = mergeSpans(spans)
  return cellWidth(plain(merged)) <= width ? merged : clampRow(merged, width)
}

function pushRow(
  out: RenderedLine[],
  spans: Span[],
  decor: number,
  width: number,
  click?: ClickTarget,
  softWrap = false,
): void {
  out.push({
    spans: rowOf(spans, width),
    decor: Math.max(0, Math.min(decor, width)),
    ...(click === undefined ? {} : { click }),
    ...(softWrap ? { softWrap: true } : {}),
  })
}

// ---- timeline dock strip ---------------------------------------------------------------------------------------- //

/** Build one segmented progress bar row of `cells` characters from normalized shares. */
export function renderTimelineProgressBar(parts: TimelineParts, cells: number): Span[] {
  const width = Math.max(0, Math.floor(cells))
  if (width === 0) return []
  const states = ['done', 'active', 'pending', 'blocked'] as const
  const fractions = states.map(state => {
    const value = parts[state].fraction
    return Number.isFinite(value) ? Math.max(0, Math.min(1, value)) : 0
  })
  const sum = fractions.reduce((total, value) => total + value, 0)
  if (sum <= 0) return [{ text: '░'.repeat(width), color: 'dim' }]
  const raw = fractions.map(value => (value / sum) * width)
  const alloc = raw.map(value => Math.floor(value))
  let remaining = width - alloc.reduce((total, value) => total + value, 0)
  const order = states.map((_, index) => index).sort((left, right) => {
    const delta = (raw[right]! - alloc[right]!) - (raw[left]! - alloc[left]!)
    return delta !== 0 ? delta : left - right
  })
  for (const index of order) {
    if (remaining <= 0) break
    alloc[index] = (alloc[index] ?? 0) + 1
    remaining -= 1
  }
  if (remaining > 0) alloc[2] = (alloc[2] ?? 0) + remaining
  const chars: Record<(typeof states)[number], { glyph: string; color: string }> = {
    done: { glyph: '█', color: 'ok' },
    active: { glyph: '▓', color: 'accent' },
    pending: { glyph: '░', color: 'dim' },
    blocked: { glyph: '▒', color: 'err' },
  }
  const spans: Span[] = []
  states.forEach((state, index) => {
    const count = alloc[index] ?? 0
    if (count <= 0) return
    spans.push({ text: chars[state].glyph.repeat(count), color: chars[state].color })
  })
  return spans
}

function countsSpans(counts: TimelineCounts, full: boolean, compactSep = false): Span[] {
  const entries: Array<{ glyph: string; value: number; label: string; color: string | undefined; dim: boolean }> = [
    { glyph: '✓', value: counts.done, label: 'done', color: 'ok', dim: false },
    { glyph: '◐', value: counts.active, label: 'active', color: 'accent', dim: counts.active === 0 },
    { glyph: '○', value: counts.pending, label: 'pending', color: 'dim', dim: false },
    { glyph: '⊘', value: counts.blocked, label: 'blocked', color: 'err', dim: counts.blocked === 0 },
  ]
  const spans: Span[] = []
  entries.forEach((entry, index) => {
    if (index > 0) spans.push({ text: compactSep ? ' ' : ' · ', dim: true })
    spans.push({ text: `${entry.glyph} `, ...(entry.dim ? { dim: true } : { color: entry.color }) })
    spans.push({ text: String(entry.value), ...(entry.dim ? { dim: true } : { color: entry.color }), bold: !entry.dim })
    if (full) spans.push({ text: ` ${entry.label}`, dim: entry.dim })
  })
  return spans
}

function activeTreeOf(timeline: DstTimelineState): TimelineTreeSummary | undefined {
  if (timeline.available !== true || timeline.activeTreeId === null) return undefined
  return timeline.trees.find(tree => tree.id === timeline.activeTreeId)
}

/**
 * The compact one-row composer strip: weighted segmented bar, `NN.NN%`, non-retired leaf
 * counts and a `/timeline` hint, degrading by width and returning `[]` below 24 columns or
 * whenever no active tree exists.
 */
export function renderTimelineDockLines(timeline: DstTimelineState | undefined, width: number): RenderedLine[] {
  if (!Number.isFinite(width) || width < TIMELINE_DOCK_MIN_WIDTH || timeline === undefined) return []
  const tree = activeTreeOf(timeline)
  if (tree === undefined) return []
  const title = cleanLine(tree.title, 120) || tree.id
  const percent = `${formatProgress(tree.progress, 2)}%`
  const percentColor = tree.status === 'done'
    ? 'ok'
    : tree.status === 'blocked'
      ? 'err'
      : tree.status === 'active'
        ? 'accent'
        : tree.status === 'paused' ? 'warn' : undefined
  const desiredTitleRoom = Math.max(4, Math.min(18, cellWidth(title)))

  interface Layout {
    compactPrefix: boolean
    barCells: number
    counts: 'full' | 'compact' | 'none'
    compactSep?: boolean
    hint: boolean
    minWidth: number
  }
  const layouts: Layout[] = [
    { compactPrefix: false, barCells: 14, counts: 'full', hint: true, minWidth: 110 },
    { compactPrefix: false, barCells: 6, counts: 'full', hint: true, minWidth: 100 },
    { compactPrefix: false, barCells: 10, counts: 'full', hint: false, minWidth: 92 },
    { compactPrefix: false, barCells: 0, counts: 'full', hint: true, minWidth: 78 },
    { compactPrefix: false, barCells: 0, counts: 'full', hint: false, minWidth: 66 },
    { compactPrefix: false, barCells: 8, counts: 'compact', hint: true, minWidth: 76 },
    { compactPrefix: false, barCells: 8, counts: 'compact', hint: false, minWidth: 66 },
    { compactPrefix: false, barCells: 0, counts: 'compact', hint: false, minWidth: 49 },
    { compactPrefix: true, barCells: 0, counts: 'compact', compactSep: true, hint: false, minWidth: 37 },
    { compactPrefix: true, barCells: 0, counts: 'none', hint: false, minWidth: TIMELINE_DOCK_MIN_WIDTH },
  ]
  // First try layouts that keep the active tree title legible (up to 18 cells); if none
  // fits, fall back to the best width-adaptive layout and truncate the title.
  for (const preserveTitle of [true, false]) {
    for (const layout of layouts) {
      if (width < layout.minWidth) continue
      const prefix: Span[] = layout.compactPrefix
        ? [{ text: '  ' }, { text: '▊ ', color: 'accent', bold: true }]
        : [
            { text: '  ' },
            { text: '▊ ', color: 'accent', bold: true },
            { text: 'Timeline', color: 'accent', bold: true },
            { text: ' · ', dim: true },
          ]
      const suffix: Span[] = [{ text: ' · ', dim: true }]
      if (layout.barCells > 0) {
        suffix.push(...renderTimelineProgressBar(tree.parts, layout.barCells), { text: ' ', dim: true })
      }
      suffix.push({ text: percent, ...(percentColor === undefined ? {} : { color: percentColor }), bold: true })
      if (layout.counts !== 'none') {
        suffix.push(
          { text: ' · ', dim: true },
          ...countsSpans(tree.counts, layout.counts === 'full', layout.compactSep === true),
        )
      }
      if (layout.hint && width >= TIMELINE_DOCK_HINT_MIN_WIDTH) {
        suffix.push({ text: ' · ', dim: true }, { text: '/timeline', dim: true })
      }
      const titleRoom = width - cellWidth(plain(prefix)) - cellWidth(plain(suffix))
      if (titleRoom < 4) continue
      if (preserveTitle && titleRoom < desiredTitleRoom) continue
      const spans = [
        ...prefix,
        { text: fitText(title, titleRoom), bold: true },
        ...suffix,
      ]
      const out: RenderedLine[] = []
      pushRow(out, spans, 2, width)
      return out
    }
  }
  return []
}

/**
 * `dstTimelineDockLines`: capability-gated wrapper used by `dstProfile.chrome.dockLines`.
 * Returns zero rows unless `timeline/state` is advertised, the timeline slice belongs to
 * this session, and an active tree exists.
 */
export function dstTimelineDockLines(state: SessionState, width: number): RenderedLine[] {
  if (!state.bridgeMethods.includes(BRIDGE_METHODS.timelineState)) return []
  const timeline = (state.profileState as { timeline?: DstTimelineState } | undefined)?.timeline
  if (timeline === undefined || timeline.sessionId !== state.sessionId || timeline.available !== true) return []
  return renderTimelineDockLines(timeline, width)
}

// ---- timeline tool argument summaries ---------------------------------------------------------------------------- //

function firstString(args: Record<string, unknown>, ...keys: string[]): string | undefined {
  for (const key of keys) {
    const value = args[key]
    if (typeof value === 'string') {
      const clean = cleanLine(value, 80)
      if (clean.length > 0) return clean
    }
  }
  return undefined
}

function clip(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, Math.max(0, max - 1)).trimEnd()}…`
}

/** Concise one-line summaries for the five `timeline_*` tool calls. */
export function timelineArgSummary(name: string, args: Record<string, unknown>): string | undefined {
  switch (name) {
    case 'timeline_tree': {
      const action = firstString(args, 'action')
      const title = firstString(args, 'title')
      const id = firstString(args, 'id')
      if (action === 'start') return title === undefined ? 'start' : `start · ${clip(title, 60)}`
      if (action === 'select') return id === undefined ? 'select' : `select · ${clip(id, 60)}`
      return firstString(args, 'title', 'id', 'action')
    }
    case 'timeline_tasks': {
      const tasks = Array.isArray(args.tasks) ? args.tasks.filter(isRecord) : []
      if (tasks.length === 0) return undefined
      const changes: string[] = []
      for (const patch of tasks.slice(0, 2)) {
        const label = firstString(patch, 'title', 'id')
        const status = firstString(patch, 'status')
        const note = firstString(patch, 'note')
        if (label !== undefined && status !== undefined) changes.push(`${clip(label, 24)} → ${status}`)
        else if (label !== undefined) changes.push(clip(label, 28))
        else if (status !== undefined) changes.push(`→ ${status}`)
        else if (note !== undefined) changes.push(clip(note, 28))
      }
      if (tasks.length > 2) changes.push(`+${tasks.length - 2} more`)
      const head = `${tasks.length} task${tasks.length === 1 ? '' : 's'}`
      return changes.length === 0 ? head : `${head} · ${changes.join(' · ')}`
    }
    case 'timeline_pull': {
      const tree = firstString(args, 'tree')
      const limit = typeof args.limit === 'number' && Number.isFinite(args.limit) ? Math.trunc(args.limit) : undefined
      if (tree !== undefined) return `tree ${clip(tree, 40)}${limit === undefined ? '' : ` · limit ${limit}`}`
      return limit === undefined ? 'next work' : `next work · limit ${limit}`
    }
    case 'timeline_read': {
      const annotation = firstString(args, 'annotation')
      if (annotation !== undefined) return `annotation ${clip(annotation, 48)}`
      const report = firstString(args, 'report')
      if (report !== undefined) return `report ${clip(report, 48)}`
      const task = firstString(args, 'task')
      if (task !== undefined) return `task ${clip(task, 48)}`
      const status = firstString(args, 'status')
      if (status !== undefined) return `status ${status}`
      const tree = firstString(args, 'tree')
      if (tree !== undefined) return `tree ${clip(tree, 48)}`
      const limit = typeof args.limit === 'number' && Number.isFinite(args.limit) ? Math.trunc(args.limit) : undefined
      return limit === undefined ? 'plan' : `plan · limit ${limit}`
    }
    case 'timeline_reply': {
      const id = firstString(args, 'id')
      const text = firstString(args, 'text')
      if (id !== undefined && text !== undefined) return `reply · ${clip(id, 28)} · ${clip(text, 40)}`
      if (id !== undefined) return `reply · ${clip(id, 48)}`
      if (text !== undefined) return `reply · ${clip(text, 60)}`
      return 'reply'
    }
    default:
      return undefined
  }
}

// ---- timeline transcript cards ------------------------------------------------------------------------------------ //

interface CardWriter {
  out: RenderedLine[]
  row(spans: Span[], indent?: string): void
  wrapped(spans: Span[], indent?: string): void
  width: number
  railWidth: number
}

function cardWriter(ctx: LogContext, target: ClickTarget): CardWriter {
  const rail = railOf(ctx)
  const width = ctx.width
  const out: RenderedLine[] = []
  const indentSpan = (indent: string): Span[] => indent.length === 0 ? [] : [{ text: indent }]
  return {
    out,
    width,
    railWidth: rail.subrowWidth,
    row(spans, indent = '') {
      const prefix = [...rail.subrow(), ...indentSpan(indent)]
      pushRow(out, [...prefix, ...spans], rail.subrowWidth + cellWidth(indent), width, target)
    },
    wrapped(spans, indent = '') {
      const indentWidth = cellWidth(indent)
      const room = Math.max(6, width - rail.subrowWidth - indentWidth)
      const rows = wrapParagraphs(spans, room)
      for (const line of rows) {
        const prefix = [...rail.subrow(), ...indentSpan(indent)]
        pushRow(out, [...prefix, ...line.spans], rail.subrowWidth + indentWidth, width, target, line.softWrap === true)
      }
    },
  }
}

function taskRowSpans(
  task: {
    glyph: string
    color?: string
    title: string
    change?: string
    status?: string
    priority?: string | null
  },
  maxWidth: number,
): Span[] {
  const prefix = `${task.glyph} `
  const priority = typeof task.priority === 'string' && task.priority.length > 0 ? `${task.priority} ` : ''
  const tailParts: string[] = []
  if (task.change !== undefined && task.change.length > 0) tailParts.push(task.change)
  if (task.status !== undefined && task.status.length > 0) tailParts.push(task.status)
  const tail = tailParts.length === 0 ? '' : `  ${tailParts.join(' · ')}`
  const fixed = cellWidth(prefix) + cellWidth(priority) + cellWidth(tail)
  const titleRoom = Math.max(4, maxWidth - fixed)
  const spans: Span[] = [
    { text: prefix, color: task.color ?? 'ok', bold: true },
    ...(priority.length > 0 ? [{ text: priority, color: 'warn' as const }] : []),
    { text: fitText(task.title, titleRoom) },
    ...(tail.length > 0 ? [{ text: tail, dim: true }] : []),
  ]
  return rowOf(spans, maxWidth)
}

function pushTaskNote(writer: CardWriter, note: string, width: number): void {
  if (note.length === 0) return
  writer.wrapped([{ text: cleanBlock(note, 400), dim: true }], '    ')
}

function parseJsonObject(raw: string): Record<string, any> | undefined {
  const trimmed = raw.trim()
  if (!trimmed.startsWith('{')) return undefined
  try {
    const parsed: unknown = JSON.parse(trimmed)
    return isRecord(parsed) ? parsed : undefined
  } catch {
    return undefined
  }
}

function metaReceipt(entry: ToolEntry): TimelineReceipt | undefined {
  const meta = entry.result?.meta
  if (!isRecord(meta)) return undefined
  return normalizeTimelineReceipt(meta.timeline)
}

function renderTaskChangeCard(
  entry: ToolEntry,
  ctx: LogContext,
  target: ClickTarget,
  receipt: TimelineReceipt,
): RenderedLine[] {
  const writer = cardWriter(ctx, target)
  const change = formatProgressChange(receipt.before, receipt.after)
  const changeChanged = formatProgress(receipt.before) !== formatProgress(receipt.after)
  const headerTitle = cleanLine(receipt.title, 120)
  const headerTail = ` · ${changeChanged ? change : `${formatProgress(receipt.after)}%`}`
  const titleRoom = Math.max(6, writer.width - writer.railWidth - 2 - cellWidth(headerTail))
  writer.row([
    { text: '▸ ', color: 'accent', bold: true },
    { text: fitText(headerTitle, titleRoom), bold: true },
    { text: headerTail, color: receipt.after > receipt.before ? 'ok' : 'accent', bold: true },
  ])
  for (const task of receipt.tasks) {
    const status = task.status
    const changeText = formatProgressChange(task.before, task.after)
    const showStatus = status === 'blocked' || status === 'paused' || status === 'retired'
    writer.row(taskRowSpans({
      glyph: timelineStatusGlyph(status),
      color: timelineStatusColor(status),
      title: cleanLine(task.title, 120),
      change: changeText,
      status: showStatus ? timelineStatusLabel(status) : undefined,
    }, Math.max(8, writer.width - writer.railWidth)))
    pushTaskNote(writer, task.note, writer.width)
  }
  if (receipt.total > receipt.tasks.length) {
    writer.row([{ text: `… +${receipt.total - receipt.tasks.length} more task${receipt.total - receipt.tasks.length === 1 ? '' : 's'}`, dim: true }])
  }
  return writer.out
}

function renderTasksFallback(entry: ToolEntry, ctx: LogContext, target: ClickTarget): RenderedLine[] | undefined {
  const output = parseJsonObject(entry.result?.output ?? '')
  if (output === undefined) return undefined
  const writer = cardWriter(ctx, target)
  const tree = cleanLine(output.tree, 80)
  const progress = isRecord(output.progress) ? output.progress : undefined
  const progressValue = progress !== undefined && typeof progress.progress === 'number'
    ? progress.progress
    : undefined
  const status = progress !== undefined && typeof progress.status === 'string'
    ? cleanLine(progress.status, 20)
    : ''
  const head: Span[] = [
    { text: '▸ ', color: 'accent', bold: true },
    { text: tree.length > 0 ? `Tree ${tree}` : 'Timeline tree', bold: true },
  ]
  if (progressValue !== undefined) {
    head.push({ text: `  ${formatProgress(progressValue, 2)}%`, color: status === 'done' ? 'ok' : 'accent', bold: true })
    if (status.length > 0) head.push({ text: ` · ${status}`, dim: true })
  } else {
    head.push({ text: '  no tasks yet', dim: true })
  }
  writer.row(head)
  const priorities = Array.isArray(output.priorities) ? output.priorities.filter(isRecord) : []
  for (const item of priorities.slice(0, 5)) {
    const priority = cleanLine(item.priority, 4)
    const title = cleanLine(item.title ?? item.task, 120)
    const itemStatus = cleanLine(item.status, 20)
    writer.row([
      { text: '  ', dim: true },
      ...(priority.length > 0 ? [{ text: `${priority} `, color: 'warn' as const }] : []),
      { text: title },
      ...(itemStatus.length > 0 ? [{ text: ` · ${itemStatus}`, dim: true }] : []),
    ])
  }
  if (priorities.length > 5) writer.row([{ text: `  … +${priorities.length - 5} more prioritized`, dim: true }])
  return writer.out
}

function renderPullCard(entry: ToolEntry, ctx: LogContext, target: ClickTarget): RenderedLine[] | undefined {
  const output = parseJsonObject(entry.result?.output ?? '')
  if (output === undefined) return undefined
  const writer = cardWriter(ctx, target)
  const tree = isRecord(output.tree) ? output.tree : undefined
  const treeTitle = tree === undefined
    ? 'No active task tree'
    : `Tree ${cleanLine(tree.title, 120) || cleanLine(tree.id, 80) || 'Untitled tree'}`
  const head: Span[] = [{ text: '▸ ', color: 'accent', bold: true }, { text: treeTitle, bold: true }]
  if (tree !== undefined && isRecord(tree.progress)) {
    const progress = typeof tree.progress.progress === 'number' ? tree.progress.progress : undefined
    if (progress !== undefined) {
      head.push({ text: `  ${formatProgress(progress, 2)}%`, color: 'accent', bold: true })
    }
    const status = cleanLine(tree.progress.status, 20)
    if (status.length > 0) head.push({ text: ` · ${status}`, dim: true })
  }
  const next = cleanLine(output.next, 24)
  if (next.length > 0) head.push({ text: ` · next: ${next}`, dim: true })
  writer.row(head)
  const counts = isRecord(output.counts) ? output.counts : undefined
  if (counts !== undefined) {
    const countParts = ['done', 'active', 'pending', 'paused', 'blocked']
      .filter(key => typeof counts[key] === 'number')
      .map(key => `${key} ${Math.trunc(counts[key])}`)
    if (countParts.length > 0) writer.row([{ text: `  ${countParts.join(' · ')}`, dim: true }])
  }
  const tasks = Array.isArray(output.tasks) ? output.tasks.filter(isRecord) : []
  for (const task of tasks.slice(0, 24)) {
    const status = cleanLine(task.status, 20)
    const priority = cleanLine(task.priority, 4)
    writer.row(taskRowSpans({
      glyph: timelineStatusGlyph(status as never),
      color: timelineStatusColor(status as never),
      priority: priority.length > 0 ? priority : null,
      title: cleanLine(task.title ?? task.id, 120),
      status,
    }, Math.max(8, writer.width - writer.railWidth)))
    pushTaskNote(writer, cleanLine(task.note, 400), writer.width)
  }
  if (tasks.length > 24 || output.hasMore === true) {
    const rest = typeof output.total === 'number' ? Math.max(0, Math.trunc(output.total) - tasks.length) : 0
    writer.row([{ text: `  … +${rest > 0 ? rest : 'more'} task${rest === 1 ? '' : 's'}`, dim: true }])
  }
  const error = cleanLine(output.error, 400)
  if (error.length > 0) writer.row([{ text: error, color: 'err' }])
  return writer.out
}

function renderTreeCard(entry: ToolEntry, ctx: LogContext, target: ClickTarget): RenderedLine[] | undefined {
  const output = parseJsonObject(entry.result?.output ?? '')
  if (output === undefined) return undefined
  const writer = cardWriter(ctx, target)
  const active = cleanLine(output.activeTree, 80)
  const trees = Array.isArray(output.trees) ? output.trees.filter(isRecord) : []
  const activeTree = active.length > 0
    ? trees.find(tree => cleanLine(tree.id, 80) === active)
    : undefined
  const activeTitle = activeTree === undefined
    ? (active.length > 0 ? active : 'none')
    : (cleanLine(activeTree.title, 120) || active)
  writer.row([
    { text: '▸ ', color: 'accent', bold: true },
    { text: 'Active tree: ', dim: true },
    { text: activeTitle, bold: true },
    ...(active.length > 0 && activeTree !== undefined ? [{ text: ` (${active})`, dim: true }] : []),
  ])
  for (const tree of trees.slice(0, 12)) {
    const id = cleanLine(tree.id, 80)
    const title = cleanLine(tree.title, 120) || id
    writer.row([
      { text: id === active ? '  ▸ ' : '    ', color: id === active ? 'accent' : undefined, dim: id !== active },
      { text: title, ...(id === active ? { bold: true } : {}) },
      { text: ` (${id})`, dim: true },
    ])
  }
  if (trees.length > 12) writer.row([{ text: `  … +${trees.length - 12} more trees`, dim: true }])
  return writer.out
}

function renderReportRow(writer: CardWriter, report: Record<string, any>, annotationsCount: number): void {
  const id = cleanLine(report.id, 80)
  const level = typeof report.level === 'number' ? Math.trunc(report.level) : 0
  const label = cleanLine(report.periodLabel, 20) || (level >= 0 ? `L${level + 1}` : 'report')
  const start = typeof report.start === 'number' ? new Date(report.start) : undefined
  const end = typeof report.end === 'number' ? new Date(report.end) : undefined
  const time = (date: Date | undefined): string => {
    if (date === undefined || Number.isNaN(date.getTime())) return '?'
    return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`
  }
  const source = report.source === 'no-activity' ? ' · no activity' : ''
  const tools = typeof report.toolCount === 'number' ? ` · ${Math.trunc(report.toolCount)} tools` : ''
  writer.row([
    { text: `[${label}] `, color: 'accent', bold: true },
    { text: `${time(start)}–${time(end)}`, bold: true },
    { text: `${source}${tools}${annotationsCount > 0 ? ` · ${annotationsCount} notes` : ''}${id.length > 0 ? ` · ${id}` : ''}`, dim: true },
  ])
  const summary = isRecord(report.summary) ? report.summary : {}
  const sections: Array<[string, string]> = [
    ['progress', 'progress'],
    ['uncertainties', 'uncertainties'],
    ['userActions', 'user actions'],
  ]
  for (const [key, title] of sections) {
    const items = Array.isArray(summary[key]) ? summary[key] : []
    if (items.length === 0) continue
    writer.row([{ text: `  ${title}:`, bold: true }])
    for (const item of items.slice(0, 8)) {
      const text = cleanBlock(item, 600)
      if (text.length > 0) writer.wrapped([{ text: `• ${text}` }], '    ')
    }
  }
}

function renderReadCard(entry: ToolEntry, ctx: LogContext, target: ClickTarget): RenderedLine[] | undefined {
  const output = parseJsonObject(entry.result?.output ?? '')
  if (output === undefined) return undefined
  const writer = cardWriter(ctx, target)
  if (isRecord(output.annotation) && output.report === undefined && output.tree === undefined) {
    const annotation = output.annotation
    const id = cleanLine(annotation.id, 80)
    writer.row([{ text: '▸ ', color: 'accent', bold: true }, { text: `Annotation ${id}`, bold: true }])
    const text = cleanBlock(annotation.text, 4000)
    if (text.length > 0) writer.wrapped([{ text }], '  ')
    if (isRecord(annotation.reply)) {
      const reply = cleanBlock(annotation.reply.text, 4000)
      if (reply.length > 0) writer.wrapped([{ text: `reply: ${reply}`, dim: true }], '  ')
    }
    if (isRecord(annotation.control)) {
      const control = annotation.control
      const action = cleanLine(control.action, 20)
      const delivery = cleanLine(control.delivery, 20)
      const outcome = isRecord(control.outcome) ? cleanLine(control.outcome.status, 20) : 'pending'
      writer.row([{ text: `  control: ${action} · ${delivery}${outcome.length > 0 ? ` · ${outcome}` : ''}`, dim: true }])
    }
    if (isRecord(output.context)) {
      const context = output.context
      const title = cleanLine(context.title ?? context.id, 120)
      if (title.length > 0) writer.row([{ text: `  context: ${title}`, dim: true }])
    }
    return writer.out
  }
  if (isRecord(output.report) && output.tree === undefined) {
    const annotationsCount = Array.isArray(output.annotations) ? output.annotations.length : 0
    renderReportRow(writer, output.report, annotationsCount)
    return writer.out
  }
  if (Array.isArray(output.tasks) && isRecord(output.tree) && output.trees === undefined) {
    const tree = output.tree
    const title = cleanLine(tree.title, 120) || cleanLine(tree.id, 80) || 'Timeline tree'
    const head: Span[] = [{ text: '▸ ', color: 'accent', bold: true }, { text: title, bold: true }]
    if (isRecord(tree.progress) && typeof tree.progress.progress === 'number') {
      head.push({ text: `  ${formatProgress(tree.progress.progress, 2)}%`, color: 'accent', bold: true })
    }
    writer.row(head)
    const tasks = output.tasks.filter(isRecord)
    for (const task of tasks.slice(0, 40)) {
      const status = cleanLine(task.status, 20)
      writer.row(taskRowSpans({
        glyph: timelineStatusGlyph(status as never),
        color: timelineStatusColor(status as never),
        priority: cleanLine(task.effectivePriority ?? task.priority, 4) || null,
        title: cleanLine(task.title ?? task.id, 120),
        status,
      }, Math.max(8, writer.width - writer.railWidth)))
      pushTaskNote(writer, cleanLine(task.note, 400), writer.width)
    }
    const total = typeof output.total === 'number' ? Math.trunc(output.total) : tasks.length
    if (output.hasMore === true || total > tasks.length) {
      writer.row([{ text: `  … +${Math.max(0, total - Math.min(40, tasks.length))} more`, dim: true }])
    }
    return writer.out
  }
  if (isRecord(output.tree)) {
    const tree = output.tree
    const title = cleanLine(tree.title, 120) || cleanLine(tree.id, 80) || 'Timeline tree'
    const head: Span[] = [{ text: '▸ ', color: 'accent', bold: true }, { text: title, bold: true }]
    if (isRecord(tree.progress) && typeof tree.progress.progress === 'number') {
      head.push({ text: `  ${formatProgress(tree.progress.progress, 2)}%`, color: 'accent', bold: true })
      const status = cleanLine(tree.progress.status, 20)
      if (status.length > 0) head.push({ text: ` · ${status}`, dim: true })
    }
    writer.row(head)
    const description = cleanBlock(tree.description, 320)
    if (description.length > 0) writer.wrapped([{ text: description, dim: true }], '  ')
    if (isRecord(output.task)) {
      const task = output.task
      const id = cleanLine(task.id, 80)
      const taskTitle = cleanLine(task.title, 120) || id
      const status = cleanLine(task.status, 20) || 'pending'
      writer.row([
        { text: `${timelineStatusGlyph(status as never)} `, color: timelineStatusColor(status as never), bold: true },
        { text: taskTitle, bold: true },
        ...(typeof task.progress === 'number' ? [{ text: `  ${formatProgress(task.progress, 2)}%`, color: 'accent', bold: true }] : []),
        { text: ` · ${status}`, dim: true },
        ...(cleanLine(task.effectivePriority ?? task.priority, 4) ? [{ text: ` · ${cleanLine(task.effectivePriority ?? task.priority, 4)}`, color: 'warn' as const }] : []),
      ])
      const note = cleanTaskBlock(task.note, 400)
      if (note.length > 0) writer.wrapped([{ text: note, dim: true }], '  ')
      const details = cleanBlock(task.details, 4000)
      if (details.length > 0) writer.wrapped([{ text: details }], '  ')
    } else if (Array.isArray(tree.tasks)) {
      const tasks = tree.tasks.filter(isRecord)
      const byId = new Map<string, Record<string, any>>()
      for (const task of tasks) {
        const id = cleanLine(task.id, 80)
        if (id.length > 0) byId.set(id, task)
      }
      const depthOf = (task: Record<string, any>): number => {
        let depth = 0
        let parent = typeof task.parent === 'string' ? task.parent : null
        const seen = new Set<string>()
        while (parent !== null && depth < 4 && !seen.has(parent)) {
          seen.add(parent)
          const next = byId.get(parent)
          if (next === undefined) break
          depth += 1
          parent = typeof next.parent === 'string' ? next.parent : null
        }
        return depth
      }
      let shown = 0
      for (const task of tasks) {
        if (shown >= 60) break
        const status = cleanLine(task.status, 20) || 'pending'
        if (status === 'retired') continue
        const depth = depthOf(task)
        const indent = '  '.repeat(depth + 1)
        const progress = typeof task.progress === 'number' ? `  ${formatProgress(task.progress, 2)}%` : ''
        const priority = cleanLine(task.effectivePriority ?? task.priority, 4)
        writer.row([
          { text: `${timelineStatusGlyph(status as never)} `, color: timelineStatusColor(status as never), bold: true },
          ...(priority.length > 0 ? [{ text: `${priority} `, color: 'warn' as const }] : []),
          { text: fitText(cleanLine(task.title ?? task.id, 120), Math.max(8, writer.width - writer.railWidth - cellWidth(indent) - 12 - progress.length)) },
          ...(progress.length > 0 ? [{ text: progress, dim: true }] : []),
          { text: ` · ${status}`, dim: true },
        ], indent)
        if (typeof task.note === 'string' && task.note.length > 0) pushTaskNote(writer, cleanLine(task.note, 400), writer.width)
        shown += 1
      }
      if (shown < tasks.filter(task => cleanLine(task.status, 20) !== 'retired').length) {
        writer.row([{ text: `  … +${tasks.length - shown} more`, dim: true }])
      }
    }
    if (Array.isArray(output.trees) && output.trees.length > 1) {
      writer.row([{ text: `  Trees: ${output.trees.length}`, dim: true }])
    }
    if (isRecord(output.reports) && typeof output.reports.total === 'number') {
      writer.row([{ text: `  Reports: ${Math.trunc(output.reports.total)}`, dim: true }])
    }
    if (Array.isArray(output.annotations) && output.annotations.length > 0) {
      writer.row([{ text: `  Annotations: ${output.annotations.length}`, dim: true }])
    }
    const error = cleanLine(output.error, 400)
    if (error.length > 0) writer.row([{ text: error, color: 'err' }])
    return writer.out
  }
  if (Array.isArray(output.trees)) {
    for (const tree of output.trees.slice(0, 12)) {
      writer.row([
        { text: '  • ', dim: true },
        { text: cleanLine(tree.title ?? tree.id, 120) },
        { text: ` (${cleanLine(tree.id, 80)})`, dim: true },
      ])
    }
    if (isRecord(output.reports) && typeof output.reports.total === 'number') {
      writer.row([{ text: `  Reports: ${Math.trunc(output.reports.total)}`, dim: true }])
    }
    const error = cleanLine(output.error, 400)
    if (error.length > 0) writer.row([{ text: error, color: 'err' }])
    return writer.out
  }
  const error = cleanLine(output.error, 400)
  if (error.length > 0) writer.row([{ text: error, color: 'err' }])
  return writer.out.length > 0 ? writer.out : undefined
}

function cleanTaskBlock(value: unknown, max: number): string {
  return typeof value === 'string' ? cleanBlock(value, max).replace(/\s*\n\s*/g, ' ') : ''
}

function renderReplyCard(entry: ToolEntry, ctx: LogContext, target: ClickTarget): RenderedLine[] | undefined {
  const output = parseJsonObject(entry.result?.output ?? '')
  if (output === undefined) return undefined
  const writer = cardWriter(ctx, target)
  const id = cleanLine(output.annotation, 80)
  const state = output.replied === true ? 'replied' : output.resolved === true ? 'resolved' : 'saved'
  const planState = cleanLine(output.planState, 24)
  writer.row([
    { text: '▸ ', color: 'accent', bold: true },
    { text: 'Annotation ', dim: true },
    { text: id, bold: true },
    { text: `  ${state}${planState.length > 0 ? ` · plan ${planState}` : ''}`, color: 'ok', dim: state === 'saved' },
  ])
  return writer.out
}

function compactTimelineRow(entry: ToolEntry, ctx: LogContext, target: ClickTarget): RenderedLine[] | undefined {
  const name = entry.call.name
  const receipt = name === 'timeline_tasks' ? metaReceipt(entry) : undefined
  if (receipt !== undefined) {
    const writer = cardWriter(ctx, target)
    writer.row([
      { text: '▸ ', color: 'accent', bold: true },
      { text: cleanLine(receipt.title, 120), bold: true },
      { text: ` · ${formatProgressChange(receipt.before, receipt.after)}`, color: 'accent', bold: true },
    ])
    return writer.out
  }
  const parsed = parseJsonObject(entry.result?.output ?? '')
  if (parsed === undefined) return undefined
  const writer = cardWriter(ctx, target)
  const line = name === 'timeline_tree'
    ? `Active tree: ${cleanLine(parsed.activeTree, 80) || 'none'}`
    : name === 'timeline_pull'
      ? (isRecord(parsed.tree) ? `${cleanLine(parsed.tree.title ?? parsed.tree.id, 120)} · next: ${cleanLine(parsed.next, 24)}` : 'No active task tree')
      : name === 'timeline_reply'
        ? `Annotation ${cleanLine(parsed.annotation, 80)} · ${parsed.replied === true ? 'replied' : parsed.resolved === true ? 'resolved' : 'saved'}`
        : name === 'timeline_read' && isRecord(parsed.report)
          ? `Report ${cleanLine(parsed.report.id, 80)}`
          : name === 'timeline_read' && isRecord(parsed.annotation)
            ? `Annotation ${cleanLine(parsed.annotation.id, 80)}`
            : name === 'timeline_tasks' && isRecord(parsed.progress) && typeof parsed.progress.progress === 'number'
              ? `Tree ${cleanLine(parsed.tree, 80)} · ${formatProgress(parsed.progress.progress, 2)}%`
              : `Timeline ${name.replace(/^timeline_/u, '')}`
  writer.row([{ text: '▸ ', color: 'accent', bold: true }, { text: fitText(line, Math.max(8, writer.width - writer.railWidth - 4)), bold: true }])
  return writer.out
}

/** Render one finished `timeline_*` tool result card, or `undefined` to let core render raw text. */
export function renderTimelineToolResult(
  entry: ToolEntry,
  ctx: LogContext,
  open: boolean,
  target: ClickTarget,
): RenderedLine[] | undefined {
  const name = entry.call.name
  if (!name.startsWith('timeline_') || entry.result === undefined || entry.result.status === 'error') return undefined
  if (!open) return compactTimelineRow(entry, ctx, target)
  if (name === 'timeline_tasks') {
    const receipt = metaReceipt(entry)
    return receipt !== undefined
      ? renderTaskChangeCard(entry, ctx, target, receipt)
      : renderTasksFallback(entry, ctx, target)
  }
  if (name === 'timeline_pull') return renderPullCard(entry, ctx, target)
  if (name === 'timeline_tree') return renderTreeCard(entry, ctx, target)
  if (name === 'timeline_read') return renderReadCard(entry, ctx, target)
  if (name === 'timeline_reply') return renderReplyCard(entry, ctx, target)
  return undefined
}
