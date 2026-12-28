/**
 * Manual, dependency-free normalizers and formatting helpers for the DST profile's
 * read-only `dsh-timeline` integration.
 *
 * The TUI never imports `@deepseek-ai/dsh-timeline` (or zod) at runtime: the bridge sends
 * plain JSON summaries/snapshots and receipts, and these bounded normalizers defend the
 * renderer against malformed or oversized payloads. Progress formatting mirrors the web
 * Timeline bar (`formatProgress` caps incomplete work below 100 at the chosen precision).
 */
import { sanitizeTerminalText } from '../../ui/text.js'

export const TIMELINE_STATUSES = ['pending', 'active', 'paused', 'blocked', 'done', 'retired'] as const
export type TimelineStatus = (typeof TIMELINE_STATUSES)[number]
export const TIMELINE_PRIORITIES = ['P0', 'P1', 'P2', 'P3'] as const
export type TimelinePriority = (typeof TIMELINE_PRIORITIES)[number]

export const MAX_TIMELINE_TREES = 30
export const MAX_TIMELINE_TASKS = 500
export const MAX_TIMELINE_REPORTS = 150
export const MAX_TIMELINE_RECEIPT_TASKS = 6
export const TIMELINE_DOCK_MIN_WIDTH = 24
export const TIMELINE_DOCK_HINT_MIN_WIDTH = 56
/** Default report cadence (15m / 1h / 4h) used when a saved report carries no policy. */
export const DEFAULT_TIMELINE_REPORT_PERIODS = [900_000, 3_600_000, 14_400_000] as const

export interface TimelinePart {
  fraction: number
  leaves: number
}

export interface TimelineParts {
  done: TimelinePart
  active: TimelinePart
  pending: TimelinePart
  blocked: TimelinePart
}

export interface TimelineCounts {
  done: number
  active: number
  pending: number
  blocked: number
  paused: number
  retired: number
  total: number
}

export interface TimelineTreeSummary {
  id: string
  title: string
  description: string
  createdAt: number
  lastTaskUpdate?: number
  progress: number
  status: TimelineStatus
  parts: TimelineParts
  counts: TimelineCounts
}

export interface TimelineTask {
  id: string
  parent: string | null
  title: string
  description: string
  status: TimelineStatus
  progress: number
  done: [number, number]
  timeShare: number
  remaining: number | null
  mode: 'serial' | 'parallel'
  note: string
  details: string
  priority: TimelinePriority | null
  effectivePriority: TimelinePriority | null
  kind: 'group' | 'leaf'
  createdAt: number
  updatedAt: number
}

export interface TimelineTreeSnapshot extends TimelineTreeSummary {
  tasks: TimelineTask[]
}

export interface TimelineReportSummary {
  progress: string[]
  uncertainties: string[]
  userActions: string[]
}

export interface TimelineReport {
  id: string
  level: number
  start: number
  end: number
  createdAt?: number
  policy: string
  children: string[]
  source: 'model' | 'no-activity'
  toolCount: number
  covered: number
  contextSeq: number
  workMs?: number
  ranges?: Array<[number, number]>
  summary: TimelineReportSummary
  periodMs?: number
  periodLabel?: string
}

export interface TimelineReportCount {
  level: number
  periodMs: number | null
  periodLabel: string | null
  count: number
}

export interface TimelineSummary {
  seq: number
  activeTreeId: string | null
  trees: TimelineTreeSummary[]
  reportCounts: TimelineReportCount[]
  annotationCount: number
  error: string | null
}

export interface TimelineSnapshot extends Omit<TimelineSummary, 'trees'> {
  available: boolean
  trees: TimelineTreeSnapshot[]
  reports: TimelineReport[]
  truncatedReports: number
}

/** The timeline slice stored on `DstState` for the current session. */
export interface DstTimelineState extends TimelineSummary {
  sessionId: string
  available: boolean
}

export interface TimelineReceiptTask {
  id: string
  title: string
  note: string
  status: TimelineStatus
  before: number
  after: number
}

export interface TimelineReceipt {
  version: 1
  tree: string
  title: string
  branch: string | null
  at: number
  previousAt: number | null
  before: number
  after: number
  total: number
  tasks: TimelineReceiptTask[]
}

function isRecord(value: unknown): value is Record<string, any> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function finite(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function clamp01(value: unknown): number {
  const n = finite(value)
  return n === undefined ? 0 : Math.max(0, Math.min(1, n))
}

function int(value: unknown, fallback = 0, min = 0, max = Number.MAX_SAFE_INTEGER): number {
  const n = finite(value)
  if (n === undefined) return fallback
  return Math.max(min, Math.min(max, Math.trunc(n)))
}

function cleanLine(value: unknown, max: number): string {
  if (typeof value !== 'string' && typeof value !== 'number') return ''
  const clean = sanitizeTerminalText(String(value)).replace(/\s+/g, ' ').trim()
  return bound(clean, max)
}

function cleanBlock(value: unknown, max: number): string {
  if (typeof value !== 'string') return ''
  const clean = sanitizeTerminalText(value).trim()
  return bound(clean, max)
}

function bound(text: string, max: number): string {
  if (text.length <= max) return text
  let cut = text.slice(0, Math.max(0, max - 1))
  const last = cut.charCodeAt(cut.length - 1)
  if (last >= 0xd800 && last <= 0xdbff) cut = cut.slice(0, -1)
  return `${cut.trimEnd()}…`
}

function statusOf(value: unknown): TimelineStatus {
  return typeof value === 'string' && (TIMELINE_STATUSES as readonly string[]).includes(value)
    ? value as TimelineStatus
    : 'pending'
}

function priorityOf(value: unknown): TimelinePriority | null {
  return typeof value === 'string' && (TIMELINE_PRIORITIES as readonly string[]).includes(value)
    ? value as TimelinePriority
    : null
}

/**
 * Exact display formatting from the web progress bar (`dsh-timeline/src/client/Progress.tsx`):
 * clamp to 0..1 and cap incomplete work below 100 at the configured precision (99.99 at 2).
 */
export function formatProgress(value: number, decimals = 2): string {
  const precision = Number.isFinite(decimals) ? Math.max(0, Math.min(100, Math.trunc(decimals))) : 2
  const clamped = clamp01(value)
  const percent = clamped * 100
  return Math.min(percent, clamped < 1 ? 100 - 10 ** -precision : 100).toFixed(precision)
}

/** Format one progress change (`before → after`, or one percent when rounding matches). */
export function formatProgressChange(before: number, after: number, decimals = 2): string {
  const start = formatProgress(before, decimals)
  const end = formatProgress(after, decimals)
  return start === end ? `${end}%` : `${start}% → ${end}%`
}

export function timelineStatusGlyph(status: TimelineStatus): string {
  switch (status) {
    case 'done': return '✓'
    case 'active': return '◐'
    case 'blocked': return '⊘'
    case 'paused': return '⏸'
    case 'retired': return '·'
    default: return '○'
  }
}

export function timelineStatusColor(status: TimelineStatus): string | undefined {
  switch (status) {
    case 'done': return 'ok'
    case 'active': return 'accent'
    case 'blocked': return 'err'
    case 'paused': return 'warn'
    default: return undefined
  }
}

export function timelineStatusLabel(status: TimelineStatus): string {
  return status
}

/** Parse a saved report's policy JSON into its level's period, falling back to the default cadence. */
export function savedReportPeriod(report: { level?: unknown; policy?: unknown }): number | undefined {
  const level = finite(report?.level)
  if (level === undefined || !Number.isInteger(level) || level < 0) return undefined
  if (typeof report.policy === 'string') {
    try {
      const parsed: unknown = JSON.parse(report.policy)
      if (Array.isArray(parsed) && parsed.length >= 1 && parsed.length <= 5) {
        const values: number[] = []
        let valid = true
        for (const entry of parsed) {
          if (typeof entry !== 'number' || !Number.isFinite(entry) || entry <= 0 || entry > 86400000) {
            valid = false
            break
          }
          values.push(entry)
        }
        if (valid && level < values.length) {
          let period = values[0] ?? 0
          for (let index = 1; index <= level; index += 1) {
            period = Math.round(period * (values[index] ?? 1))
          }
          return period
        }
      }
    } catch { /* fall through to the default cadence */ }
  }
  return DEFAULT_TIMELINE_REPORT_PERIODS[level]
}

/** Format a report period in milliseconds the way the timeline viewer labels groups (`15m`, `1h`). */
export function formatReportPeriod(ms: number): string {
  const value = finite(ms)
  if (value === undefined || value <= 0) return '0s'
  const [unit, size]: [string, number] = value >= 86400000
    ? ['d', 86400000]
    : value >= 3600000
      ? ['h', 3600000]
      : value >= 60000
        ? ['m', 60000]
        : ['s', 1000]
  return `${Number((value / size).toFixed(2))}${unit}`
}

function defaultParts(): TimelineParts {
  const empty = (): TimelinePart => ({ fraction: 0, leaves: 0 })
  return { done: empty(), active: empty(), pending: empty(), blocked: empty() }
}

function normalizePart(raw: unknown): TimelinePart {
  if (!isRecord(raw)) return { fraction: 0, leaves: 0 }
  return {
    fraction: clamp01(raw.fraction),
    leaves: int(raw.leaves, 0, 0, MAX_TIMELINE_TASKS),
  }
}

function normalizeParts(raw: unknown): TimelineParts {
  if (!isRecord(raw)) return defaultParts()
  return {
    done: normalizePart(raw.done),
    active: normalizePart(raw.active),
    pending: normalizePart(raw.pending),
    blocked: normalizePart(raw.blocked),
  }
}

function normalizeCounts(raw: unknown, parts: TimelineParts): TimelineCounts {
  const record = isRecord(raw) ? raw : {}
  const done = int(record.done, parts.done.leaves, 0, MAX_TIMELINE_TASKS)
  const active = int(record.active, parts.active.leaves, 0, MAX_TIMELINE_TASKS)
  const pending = int(record.pending, parts.pending.leaves, 0, MAX_TIMELINE_TASKS)
  const blocked = int(record.blocked, parts.blocked.leaves, 0, MAX_TIMELINE_TASKS)
  const total = int(record.total, done + active + pending + blocked, 0, MAX_TIMELINE_TASKS)
  return {
    done,
    active,
    pending,
    blocked,
    paused: int(record.paused, 0, 0, MAX_TIMELINE_TASKS),
    retired: int(record.retired, 0, 0, MAX_TIMELINE_TASKS),
    total,
  }
}

function normalizeTreeSummary(raw: unknown): TimelineTreeSummary | undefined {
  if (!isRecord(raw)) return undefined
  const id = cleanLine(raw.id, 80)
  if (id.length === 0) return undefined
  const parts = normalizeParts(raw.parts)
  const createdAt = finite(raw.createdAt)
  const lastTaskUpdate = finite(raw.lastTaskUpdate)
  const progressRecord = isRecord(raw.progress) ? raw.progress : undefined
  const progressValue = finite(progressRecord?.progress ?? raw.progress)
  const statusRaw = raw.status ?? progressRecord?.status
  return {
    id,
    title: cleanLine(raw.title, 120) || id,
    description: cleanLine(raw.description, 320),
    createdAt: createdAt === undefined ? 0 : Math.max(0, createdAt),
    ...(lastTaskUpdate === undefined ? {} : { lastTaskUpdate: Math.max(0, lastTaskUpdate) }),
    progress: clamp01(progressValue),
    status: statusOf(statusRaw),
    parts,
    counts: normalizeCounts(raw.counts, parts),
  }
}

function normalizeReportCounts(raw: unknown): TimelineReportCount[] {
  if (!Array.isArray(raw)) return []
  const out: TimelineReportCount[] = []
  for (const entry of raw) {
    if (out.length >= 8) break
    if (!isRecord(entry)) continue
    const level = finite(entry.level)
    if (level === undefined || !Number.isInteger(level) || level < 0 || level > 4) continue
    const periodMs = finite(entry.periodMs)
    out.push({
      level,
      periodMs: periodMs === undefined ? null : Math.max(0, periodMs),
      periodLabel: typeof entry.periodLabel === 'string' && entry.periodLabel.length > 0
        ? cleanLine(entry.periodLabel, 40)
        : null,
      count: int(entry.count, 0, 0, 100_000),
    })
  }
  return out.sort((left, right) => left.level - right.level)
}

/** Normalize the compact `timeline/state` summary or `dsh-tui/timeline` payload. */
export function normalizeTimelineSummary(raw: unknown): TimelineSummary | undefined {
  if (!isRecord(raw)) return undefined
  const trees: TimelineTreeSummary[] = []
  if (Array.isArray(raw.trees)) {
    for (const tree of raw.trees) {
      if (trees.length >= MAX_TIMELINE_TREES) break
      const normalized = normalizeTreeSummary(tree)
      if (normalized !== undefined) trees.push(normalized)
    }
  }
  const activeTreeId = typeof raw.activeTreeId === 'string' && raw.activeTreeId.trim().length > 0
    ? cleanLine(raw.activeTreeId, 80)
    : null
  return {
    seq: int(raw.seq, -1, -1),
    activeTreeId: activeTreeId !== null && activeTreeId.length > 0 ? activeTreeId : null,
    trees,
    reportCounts: normalizeReportCounts(raw.reportCounts),
    annotationCount: int(raw.annotationCount, 0, 0, 100_000),
    error: typeof raw.error === 'string' && raw.error.trim().length > 0
      ? cleanLine(raw.error, 500)
      : null,
  }
}

function normalizeTask(raw: unknown): TimelineTask | undefined {
  if (!isRecord(raw)) return undefined
  const id = cleanLine(raw.id, 80)
  if (id.length === 0) return undefined
  const status = statusOf(raw.status)
  const parent = typeof raw.parent === 'string' && raw.parent.trim().length > 0
    ? cleanLine(raw.parent, 80)
    : null
  const doneRaw = Array.isArray(raw.done) ? raw.done : []
  const total = finite(doneRaw[1]) ?? 1
  const safeTotal = total > 0 ? total : 1
  const completed = Math.max(0, Math.min(safeTotal, finite(doneRaw[0]) ?? 0))
  const createdAt = finite(raw.createdAt)
  const updatedAt = finite(raw.updatedAt)
  const remaining = finite(raw.remaining)
  return {
    id,
    parent,
    title: cleanLine(raw.title, 120) || id,
    description: cleanLine(raw.description, 320),
    status,
    progress: clamp01(raw.progress),
    done: [completed, safeTotal],
    timeShare: (() => {
      const value = finite(raw.timeShare ?? raw.weight)
      return value !== undefined && value > 0 ? value : 1
    })(),
    remaining: remaining === undefined ? null : Math.max(0, remaining),
    mode: raw.mode === 'parallel' ? 'parallel' : 'serial',
    note: cleanLine(raw.note, 400),
    details: cleanBlock(raw.details, 4000),
    priority: priorityOf(raw.priority),
    effectivePriority: priorityOf(raw.effectivePriority),
    kind: raw.kind === 'group' ? 'group' : 'leaf',
    createdAt: createdAt === undefined ? 0 : Math.max(0, createdAt),
    updatedAt: updatedAt === undefined ? 0 : Math.max(0, updatedAt),
  }
}

function normalizeSummaryStrings(raw: unknown, maxItems: number): string[] {
  if (!Array.isArray(raw)) return []
  const out: string[] = []
  for (const item of raw) {
    if (out.length >= maxItems) break
    if (typeof item !== 'string') continue
    const clean = cleanBlock(item, 600)
    if (clean.length > 0) out.push(clean)
  }
  return out
}

function normalizeReport(raw: unknown): TimelineReport | undefined {
  if (!isRecord(raw)) return undefined
  const id = cleanLine(raw.id, 80)
  const level = finite(raw.level)
  const start = finite(raw.start)
  const end = finite(raw.end)
  if (id.length === 0 || level === undefined || !Number.isInteger(level) || level < 0 || level > 4
    || start === undefined || end === undefined || start < 0 || end < start) return undefined
  const createdAt = finite(raw.createdAt)
  const children: string[] = []
  if (Array.isArray(raw.children)) {
    for (const child of raw.children) {
      if (children.length >= 512) break
      const clean = cleanLine(child, 80)
      if (clean.length > 0) children.push(clean)
    }
  }
  const workMs = finite(raw.workMs)
  let ranges: Array<[number, number]> | undefined
  if (Array.isArray(raw.ranges)) {
    const kept: Array<[number, number]> = []
    for (const entry of raw.ranges) {
      if (kept.length >= 1_000) break
      if (!Array.isArray(entry)) continue
      const from = finite(entry[0])
      const to = finite(entry[1])
      if (from === undefined || to === undefined || to <= from) continue
      kept.push([from, to])
    }
    if (kept.length > 0) ranges = kept
  }
  const summaryRaw = isRecord(raw.summary) ? raw.summary : {}
  const periodMs = finite(raw.periodMs) ?? savedReportPeriod({ level, policy: raw.policy })
  const periodLabel = typeof raw.periodLabel === 'string' && raw.periodLabel.length > 0
    ? cleanLine(raw.periodLabel, 40)
    : periodMs === undefined ? undefined : formatReportPeriod(periodMs)
  return {
    id,
    level,
    start: Math.max(0, start),
    end: Math.max(0, end),
    ...(createdAt === undefined ? {} : { createdAt: Math.max(0, createdAt) }),
    policy: typeof raw.policy === 'string' ? cleanLine(raw.policy, 512) : '',
    children,
    source: raw.source === 'no-activity' ? 'no-activity' : 'model',
    toolCount: int(raw.toolCount, 0, 0),
    covered: int(raw.covered, 0, 0),
    contextSeq: int(raw.contextSeq, 0, 0),
    ...(workMs === undefined ? {} : { workMs: Math.max(0, workMs) }),
    ...(ranges === undefined ? {} : { ranges }),
    summary: {
      progress: normalizeSummaryStrings(summaryRaw.progress, 4),
      uncertainties: normalizeSummaryStrings(summaryRaw.uncertainties, 5),
      userActions: normalizeSummaryStrings(summaryRaw.userActions, 5),
    },
    ...(periodMs === undefined ? {} : { periodMs: Math.max(0, periodMs) }),
    ...(periodLabel === undefined ? {} : { periodLabel }),
  }
}

/** Normalize the full `timeline/state` `detail: 'full'` snapshot. */
export function normalizeTimelineSnapshot(raw: unknown): TimelineSnapshot | undefined {
  if (!isRecord(raw)) return undefined
  const summary = normalizeTimelineSummary(raw)
  if (summary === undefined) return undefined
  const trees: TimelineTreeSnapshot[] = []
  if (Array.isArray(raw.trees)) {
    for (const rawTree of raw.trees) {
      if (trees.length >= MAX_TIMELINE_TREES) break
      const base = normalizeTreeSummary(rawTree)
      if (base === undefined) continue
      const tasks: TimelineTask[] = []
      if (isRecord(rawTree) && Array.isArray(rawTree.tasks)) {
        for (const rawTask of rawTree.tasks) {
          if (tasks.length >= MAX_TIMELINE_TASKS) break
          const task = normalizeTask(rawTask)
          if (task !== undefined) tasks.push(task)
        }
      }
      trees.push({ ...base, tasks })
    }
  }
  const reports: TimelineReport[] = []
  if (Array.isArray(raw.reports)) {
    for (const rawReport of raw.reports) {
      if (reports.length >= MAX_TIMELINE_REPORTS) break
      const report = normalizeReport(rawReport)
      if (report !== undefined) reports.push(report)
    }
  }
  return {
    available: raw.available !== false,
    seq: summary.seq,
    activeTreeId: summary.activeTreeId,
    trees,
    reportCounts: summary.reportCounts,
    annotationCount: summary.annotationCount,
    error: summary.error,
    reports,
    truncatedReports: int(raw.truncatedReports, 0, 0),
  }
}

/** Normalize the `tool/result` `meta.timeline` receipt emitted by `timeline_tasks`. */
export function normalizeTimelineReceipt(raw: unknown): TimelineReceipt | undefined {
  if (!isRecord(raw)) return undefined
  if (raw.version !== 1) return undefined
  const tree = cleanLine(raw.tree, 80)
  const title = cleanLine(raw.title, 120)
  const at = finite(raw.at)
  if (tree.length === 0 || title.length === 0 || at === undefined) return undefined
  let previousAt: number | null
  if (raw.previousAt === null) previousAt = null
  else {
    const parsed = finite(raw.previousAt)
    if (parsed === undefined) return undefined
    previousAt = Math.max(0, parsed)
  }
  if (!Array.isArray(raw.tasks) || raw.tasks.length === 0) return undefined
  const tasks: TimelineReceiptTask[] = []
  for (const entry of raw.tasks.slice(0, MAX_TIMELINE_RECEIPT_TASKS)) {
    if (!isRecord(entry)) return undefined
    const id = cleanLine(entry.id, 80)
    const taskTitle = cleanLine(entry.title, 120)
    if (id.length === 0 || taskTitle.length === 0) return undefined
    if (!(TIMELINE_STATUSES as readonly string[]).includes(entry.status as string)) return undefined
    const before = finite(entry.before)
    const after = finite(entry.after)
    if (before === undefined || after === undefined) return undefined
    tasks.push({
      id,
      title: taskTitle,
      note: cleanLine(entry.note, 400),
      status: statusOf(entry.status),
      before: clamp01(before),
      after: clamp01(after),
    })
  }
  const total = finite(raw.total)
  if (total === undefined || !Number.isInteger(total) || total < tasks.length || total > 1000) return undefined
  const before = finite(raw.before)
  const after = finite(raw.after)
  if (before === undefined || after === undefined) return undefined
  return {
    version: 1,
    tree,
    title,
    branch: typeof raw.branch === 'string' && raw.branch.trim().length > 0
      ? cleanLine(raw.branch, 120)
      : null,
    at: Math.max(0, at),
    previousAt,
    before: clamp01(before),
    after: clamp01(after),
    total,
    tasks,
  }
}

/** Normalize one stored timeline slice when reading `DstState.profileState`. */
export function normalizeDstTimelineState(raw: unknown): DstTimelineState | undefined {
  if (!isRecord(raw)) return undefined
  const sessionId = typeof raw.sessionId === 'string' ? cleanLine(raw.sessionId, 512) : ''
  if (sessionId.length === 0) return undefined
  const summary = normalizeTimelineSummary(raw)
  if (summary === undefined) return undefined
  return {
    ...summary,
    sessionId,
    available: raw.available !== false,
  }
}

/** Structural equality for a timeline slice, to skip redundant state notifications. */
export function sameTimelineState(
  left: DstTimelineState | undefined,
  right: DstTimelineState | undefined,
): boolean {
  if (left === right) return true
  if (left === undefined || right === undefined) return false
  return JSON.stringify(left) === JSON.stringify(right)
}
