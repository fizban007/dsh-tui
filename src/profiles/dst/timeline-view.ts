/**
 * Read-only Tasks / Reports body renderers for the DST `/timeline` overlay viewer.
 *
 * Pure and unit-testable: given a normalized full `TimelineSnapshot` and a terminal width,
 * each tab returns bounded `RenderedLine[]` obeying the fullscreen 1-row invariant (every
 * row sanitized and clamped to `width`, no embedded newlines). No runtime dependency on
 * `@deepseek-ai/dsh-timeline` or zod is imported here.
 */
import {
  cellWidth, clampRow, fitText, mergeSpans, plain, sanitizeRow, sanitizeTerminalText,
  wrapParagraphs, type RenderedLine, type Span,
} from '../../ui/text.js'
import type { ProfileOverlaySpec, ProfileOverlayTab } from '../types.js'
import { renderTimelineProgressBar } from './timeline-render.js'
import {
  formatProgress, formatReportPeriod, savedReportPeriod, timelineStatusColor,
  timelineStatusGlyph, timelineStatusLabel,
  type TimelineCounts, type TimelinePriority, type TimelineReport, type TimelineSnapshot,
  type TimelineTask, type TimelineTreeSnapshot,
} from './timeline.js'

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
const MAX_DETAILS = 1000
const MAX_SUMMARY_ITEM = 600

function isRecord(value: unknown): value is Record<string, any> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function finite(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function nonNegativeInt(value: unknown, fallback = 0): number {
  const n = finite(value)
  return n === undefined ? fallback : Math.max(0, Math.trunc(n))
}

function boundText(text: string, max: number): string {
  if (text.length <= max) return text
  let cut = text.slice(0, Math.max(0, max - 1))
  const last = cut.charCodeAt(cut.length - 1)
  if (last >= 0xd800 && last <= 0xdbff) cut = cut.slice(0, -1)
  return `${cut.trimEnd()}…`
}

function cleanLine(value: unknown, max: number): string {
  if (typeof value !== 'string' && typeof value !== 'number') return ''
  return boundText(sanitizeTerminalText(String(value)).replace(/\s+/g, ' ').trim(), max)
}

function cleanBlock(value: unknown, max: number): string {
  if (typeof value !== 'string') return ''
  return boundText(sanitizeTerminalText(value).trim(), max)
}

function viewWidth(width: number): number {
  const n = Number.isFinite(width) ? Math.floor(width) : 80
  return Math.max(0, n)
}

function makeRow(spans: Span[], width: number, decor = 0): RenderedLine {
  const limit = Math.max(1, width)
  const cleaned = mergeSpans(spans.map(span => ({
    ...span,
    text: sanitizeTerminalText(span.text).replace(/[\r\n]/g, ' '),
  })))
  const bounded = cellWidth(plain(cleaned)) > limit ? clampRow(cleaned, limit) : cleaned
  return sanitizeRow({ spans: bounded, decor: Math.max(0, Math.min(decor, limit)) }, limit)
}

function pushWrapped(rows: RenderedLine[], spans: Span[], indent: string, width: number): void {
  const indentWidth = cellWidth(indent)
  const room = Math.max(4, width - indentWidth)
  for (const line of wrapParagraphs(spans, room)) {
    rows.push(makeRow(indent.length > 0 ? [{ text: indent }, ...line.spans] : line.spans, width, indentWidth))
  }
}

function trimTrailingBlanks(rows: RenderedLine[]): RenderedLine[] {
  while (rows.length > 0 && (rows[rows.length - 1]?.spans.length ?? 0) === 0) rows.pop()
  return rows
}

function formatCount(value: unknown): string {
  const n = finite(value)
  if (n === undefined) return '0'
  return Number.isInteger(n) ? String(n) : String(Number(n.toFixed(2)))
}

function formatDuration(ms: number): string {
  const value = Math.max(0, Number.isFinite(ms) ? ms : 0)
  if (value >= 3_600_000) return `${Number((value / 3_600_000).toFixed(2))}h`
  if (value >= 60_000) return `${Number((value / 60_000).toFixed(2))}m`
  if (value >= 1000) return `${Number((value / 1000).toFixed(2))}s`
  return `${Math.round(value)}ms`
}

function clock(date: Date): string {
  return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`
}

function dateLabel(date: Date): string {
  return `${MONTHS[date.getMonth()] ?? '?'} ${date.getDate()}`
}

function formatWindow(start: number, end: number): string {
  const from = new Date(start)
  const to = new Date(end)
  if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime())) return '?'
  const sameDay = from.getFullYear() === to.getFullYear()
    && from.getMonth() === to.getMonth()
    && from.getDate() === to.getDate()
  if (sameDay) return `${dateLabel(from)}, ${clock(from)}–${clock(to)}`
  return `${dateLabel(from)}, ${clock(from)}–${dateLabel(to)}, ${clock(to)}`
}

function reportWorkMs(report: TimelineReport): number {
  const workMs = finite((report as { workMs?: unknown }).workMs)
  if (workMs !== undefined) return Math.max(0, workMs)
  const ranges = Array.isArray((report as { ranges?: unknown }).ranges)
    ? (report as { ranges?: Array<[number, number]> }).ranges ?? []
    : []
  let total = 0
  for (const range of ranges) {
    if (!Array.isArray(range)) continue
    const from = finite(range[0])
    const to = finite(range[1])
    if (from !== undefined && to !== undefined && to > from) total += to - from
  }
  return total
}

function progressColor(status: string): string | undefined {
  if (status === 'done') return 'ok'
  if (status === 'blocked') return 'err'
  if (status === 'active') return 'accent'
  if (status === 'paused') return 'warn'
  return undefined
}

function countsLine(tree: TimelineTreeSnapshot, width: number): RenderedLine {
  const counts: TimelineCounts = tree.counts ?? {
    done: 0, active: 0, pending: 0, blocked: 0, paused: 0, retired: 0, total: 0,
  }
  const spans: Span[] = [
    { text: '    ' },
    { text: '✓ ', color: 'ok' }, { text: `${counts.done} done`, color: 'ok' },
    { text: ' · ', dim: true },
    { text: '◐ ', color: 'accent' }, { text: `${counts.active} active`, color: 'accent' },
    { text: ' · ', dim: true },
    { text: '○ ', dim: true }, { text: `${counts.pending} pending`, dim: true },
    { text: ' · ', dim: true },
    { text: '⊘ ', color: 'err' }, { text: `${counts.blocked} blocked`, color: 'err' },
  ]
  if (counts.paused > 0) {
    spans.push({ text: ' · ', dim: true }, { text: `⏸ ${counts.paused} paused`, color: 'warn' })
  }
  spans.push({ text: ' · ', dim: true }, { text: `${counts.total} total`, dim: true })
  return makeRow(spans, width, 4)
}

function renderTreeTasks(rows: RenderedLine[], tree: TimelineTreeSnapshot, active: boolean, width: number): void {
  const title = cleanLine(tree.title, 120) || cleanLine(tree.id, 80) || 'Untitled tree'
  const header: Span[] = [
    { text: active ? '  ▸ ' : '  • ', color: active ? 'accent' : undefined, dim: !active, bold: active },
    { text: title, bold: true, ...(active ? { color: 'accent' } : {}) },
    ...(active ? [{ text: '  [active]', color: 'accent' as const, bold: true }] : []),
  ]
  rows.push(makeRow(header, width, 2))

  const description = cleanBlock(tree.description, 320)
  if (description.length > 0) pushWrapped(rows, [{ text: description, dim: true }], '    ', width)

  const barCells = width >= 60 ? 12 : width >= 36 ? 8 : width >= 24 ? 4 : 0
  const emptyPart = { fraction: 0, leaves: 0 }
  const parts = tree.parts ?? {
    done: emptyPart, active: emptyPart, pending: emptyPart, blocked: emptyPart,
  }
  const progressSpans: Span[] = [{ text: '    ' }]
  if (barCells > 0) {
    progressSpans.push(...renderTimelineProgressBar(parts, barCells), { text: ' ' })
  }
  progressSpans.push(
    { text: `${formatProgress(tree.progress, 2)}%`, bold: true, ...(progressColor(tree.status) === undefined ? {} : { color: progressColor(tree.status) }) },
    { text: ` · ${timelineStatusLabel(tree.status)}`, color: timelineStatusColor(tree.status), dim: timelineStatusColor(tree.status) === undefined },
  )
  rows.push(makeRow(progressSpans, width, 4))
  rows.push(countsLine(tree, width))

  const tasks = Array.isArray(tree.tasks) ? tree.tasks.filter(isRecord) as TimelineTask[] : []
  const visible = tasks.filter((task) => {
    const id = cleanLine(task.id, 80)
    return id.length > 0 && task.status !== 'retired'
  })
  if (visible.length === 0) {
    rows.push(makeRow([{ text: '    No tasks in this tree yet', dim: true }], width, 4))
    return
  }
  const byId = new Map<string, TimelineTask>()
  for (const task of visible) {
    const id = cleanLine(task.id, 80)
    if (!byId.has(id)) byId.set(id, task)
  }
  const children = new Map<string, TimelineTask[]>()
  const roots: TimelineTask[] = []
  for (const task of visible) {
    const id = cleanLine(task.id, 80)
    const parent = typeof task.parent === 'string' ? cleanLine(task.parent, 80) : ''
    if (parent.length > 0 && parent !== id && byId.has(parent)) {
      const list = children.get(parent) ?? []
      list.push(task)
      children.set(parent, list)
    } else {
      roots.push(task)
    }
  }
  const visited = new Set<string>()
  const emitTask = (task: TimelineTask, depth: number): void => {
    const id = cleanLine(task.id, 80)
    if (id.length === 0 || visited.has(id)) return
    visited.add(id)
    const taskTitle = cleanLine(task.title, 120) || id
    const status = task.status
    const priorityRaw = task.effectivePriority ?? task.priority
    const priority: TimelinePriority | null =
      typeof priorityRaw === 'string' && /^P[0-3]$/.test(priorityRaw)
        ? priorityRaw as TimelinePriority
        : null
    const childList = children.get(id) ?? []
    const isGroup = task.kind === 'group' || childList.length > 0
    const tail = isGroup
      ? `${formatProgress(finite(task.progress) ?? 0, 2)}%`
      : `${formatCount(task.done?.[0])}/${formatCount(task.done?.[1])}`
    const statusLabel = timelineStatusLabel(status)
    const indent = `    ${'  '.repeat(Math.min(depth, 8))}`
    const prefix: Span[] = [
      { text: indent },
      { text: `${timelineStatusGlyph(status)} `, color: timelineStatusColor(status), bold: true },
      ...(priority === null ? [] : [{ text: `${priority} `, color: 'warn' as const, bold: true }]),
    ]
    const tailText = `  ${tail} · ${statusLabel}`
    const titleRoom = Math.max(4, width - cellWidth(indent) - 2 - (priority === null ? 0 : 3) - cellWidth(tailText))
    rows.push(makeRow([
      ...prefix,
      { text: fitText(taskTitle, titleRoom), bold: false },
      { text: `  ${tail}`, dim: true },
      { text: ` · ${statusLabel}`, dim: true },
    ], width, cellWidth(indent)))
    const note = cleanBlock(task.note, 400)
    if (note.length > 0) pushWrapped(rows, [{ text: note, dim: true }], `${indent}  `, width)
    const details = cleanBlock(task.details, MAX_DETAILS)
    if (details.length > 0) pushWrapped(rows, [{ text: details }], `${indent}  `, width)
    for (const child of childList) emitTask(child, depth + 1)
  }
  for (const root of roots) emitTask(root, 0)
  // A malformed parent cycle leaves tasks unreached by the root walk: show them as roots
  // rather than dropping them.
  for (const task of visible) emitTask(task, 0)
}

/** Render the Tasks tab body for a full timeline snapshot. */
export function renderTimelineTasksTab(snapshot: TimelineSnapshot, width: number): RenderedLine[] {
  const w = viewWidth(width)
  if (w <= 0) return []
  const rows: RenderedLine[] = []
  const trees = Array.isArray(snapshot?.trees) ? snapshot.trees.filter(isRecord) as TimelineTreeSnapshot[] : []
  if (trees.length === 0) {
    rows.push(makeRow([{ text: 'No task tree in this session yet', dim: true }], w))
    rows.push(makeRow([{ text: '/timeline @plan.timeline.json', color: 'accent', dim: true }], w))
    return rows
  }
  const activeId = typeof snapshot.activeTreeId === 'string' ? snapshot.activeTreeId : null
  const ordered = [...trees]
  const activeIndex = activeId === null ? -1 : ordered.findIndex(tree => tree.id === activeId)
  if (activeIndex > 0) {
    const [activeTree] = ordered.splice(activeIndex, 1)
    if (activeTree !== undefined) ordered.unshift(activeTree)
  }
  ordered.forEach((tree, index) => {
    if (index > 0) rows.push({ spans: [] })
    renderTreeTasks(rows, tree, activeId !== null && tree.id === activeId, w)
  })
  return trimTrailingBlanks(rows)
}

function reportLabel(report: TimelineReport, level: number): string {
  const explicit = cleanLine((report as { periodLabel?: unknown }).periodLabel, 40)
  if (explicit.length > 0) return explicit
  const periodMs = finite((report as { periodMs?: unknown }).periodMs)
    ?? savedReportPeriod({ level, policy: (report as { policy?: unknown }).policy })
  return periodMs === undefined ? `L${level + 1}` : formatReportPeriod(periodMs)
}

function renderReport(rows: RenderedLine[], report: TimelineReport, label: string, level: number, width: number): void {
  const start = finite((report as { start?: unknown }).start) ?? 0
  const end = finite((report as { end?: unknown }).end) ?? start
  const toolCount = nonNegativeInt((report as { toolCount?: unknown }).toolCount)
  const childrenCount = Array.isArray((report as { children?: unknown }).children)
    ? ((report as { children?: unknown[] }).children ?? []).length
    : 0
  const workMs = reportWorkMs(report)
  const noActivity = (report as { source?: unknown }).source === 'no-activity'
  const header: Span[] = [
    { text: `[${cleanLine(label, 40) || `L${level + 1}`}]`, color: 'accent', bold: true },
    { text: ` ${formatWindow(start, end)}`, bold: true },
    { text: ` · ${toolCount} tool${toolCount === 1 ? '' : 's'}`, dim: true },
    { text: ` · work ${formatDuration(workMs)}`, dim: true },
    { text: ` · children ${childrenCount}`, dim: true },
    ...(noActivity ? [{ text: ' · no-activity', color: 'warn' as const, bold: true }] : []),
  ]
  pushWrapped(rows, header, '    ', width)
  const summaryRaw = (report as { summary?: unknown }).summary
  const summary: Record<string, unknown> = isRecord(summaryRaw) ? summaryRaw : {}
  const sections: Array<[string, string]> = [
    ['progress', 'progress'],
    ['uncertainties', 'uncertainties'],
    ['userActions', 'userActions'],
  ]
  for (const [key, heading] of sections) {
    const items = Array.isArray(summary[key]) ? summary[key] as unknown[] : []
    const cleaned: string[] = []
    for (const item of items.slice(0, 8)) {
      const text = cleanBlock(item, MAX_SUMMARY_ITEM)
      if (text.length > 0) cleaned.push(text)
    }
    if (cleaned.length === 0) continue
    rows.push(makeRow([{ text: `      ${heading}:`, color: 'accent', bold: true }], width, 6))
    for (const text of cleaned) pushWrapped(rows, [{ text: `• ${text}` }], '        ', width)
  }
}

/** Render the Reports tab body for a full timeline snapshot. */
export function renderTimelineReportsTab(snapshot: TimelineSnapshot, width: number): RenderedLine[] {
  const w = viewWidth(width)
  if (w <= 0) return []
  const rows: RenderedLine[] = []
  const error = cleanBlock((snapshot as { error?: unknown })?.error, 500)
  if (error.length > 0) pushWrapped(rows, [{ text: `⚠ ${error}`, color: 'err', bold: true }], '  ', w)

  const reports = Array.isArray(snapshot?.reports) ? snapshot.reports.filter(isRecord) as TimelineReport[] : []
  if (reports.length === 0) {
    rows.push(makeRow([{ text: 'No timed reports yet (default 15m / 1h / 4h)', dim: true }], w))
    const truncated = nonNegativeInt((snapshot as { truncatedReports?: unknown })?.truncatedReports)
    if (truncated > 0) {
      rows.push(makeRow([
        { text: `[${truncated} older report${truncated === 1 ? '' : 's'} truncated]`, dim: true, italic: true },
      ], w))
    }
    return rows
  }

  interface ReportGroup { level: number; label: string; reports: TimelineReport[] }
  const groups = new Map<string, ReportGroup>()
  for (const report of reports) {
    const level = Number.isInteger(report.level) && report.level >= 0 ? report.level : 0
    const label = reportLabel(report, level)
    const key = `${level}\u0000${label}`
    const existing = groups.get(key)
    if (existing === undefined) groups.set(key, { level, label, reports: [report] })
    else existing.reports.push(report)
  }
  const ordered = [...groups.values()].sort((left, right) =>
    left.level - right.level || left.label.localeCompare(right.label))
  let rendered = 0
  const totalReports = reports.length
  for (const group of ordered) {
    group.reports.sort((left, right) =>
      (finite(right.end) ?? 0) - (finite(left.end) ?? 0)
      || (finite(right.createdAt) ?? finite(right.end) ?? 0) - (finite(left.createdAt) ?? finite(left.end) ?? 0)
      || cleanLine(left.id, 80).localeCompare(cleanLine(right.id, 80)))
    for (const report of group.reports) {
      renderReport(rows, report, group.label, group.level, w)
      rendered += 1
      if (rendered < totalReports) rows.push({ spans: [] })
    }
  }
  const truncated = nonNegativeInt((snapshot as { truncatedReports?: unknown }).truncatedReports)
  if (truncated > 0) {
    rows.push(makeRow([
      { text: `[${truncated} older report${truncated === 1 ? '' : 's'} truncated]`, dim: true, italic: true },
    ], w))
  }
  return trimTrailingBlanks(rows)
}

/** The profile-owned overlay spec (title + read-only Tasks/Reports tabs). */
export function timelineOverlaySpec(
  snapshot: TimelineSnapshot,
  reload?: ProfileOverlaySpec['reload'],
): ProfileOverlaySpec {
  const tabs: readonly ProfileOverlayTab[] = [
    { id: 'tasks', label: 'Tasks', render: width => renderTimelineTasksTab(snapshot, width) },
    { id: 'reports', label: 'Reports', render: width => renderTimelineReportsTab(snapshot, width) },
  ]
  return {
    title: 'Timeline',
    tabs,
    ...(reload === undefined ? {} : { reload }),
  }
}

export const timelineOverlayTabs = (snapshot: TimelineSnapshot): readonly ProfileOverlayTab[] =>
  timelineOverlaySpec(snapshot).tabs

export const timelineTasksLines = renderTimelineTasksTab
export const timelineReportsLines = renderTimelineReportsTab
export const buildTimelineOverlaySpec = timelineOverlaySpec
