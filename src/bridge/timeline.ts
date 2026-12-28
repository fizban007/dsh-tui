/**
 * Read-only bridge support for `@deepseek-ai/dsh-timeline`.
 *
 * `dsh-timeline` registers a session projection under the key `timeline` with
 * `wire: { viewSchema, view: state => state.view, summary: false }`. Because
 * `summary: false` keeps it out of `summaryKeys()`, the bridge reads it with the explicit
 * `['timeline']` key through `sessionProjections.getProjections(session, ['timeline'])`.
 *
 * Everything in this module is pure and unit-testable: the weighted progress math is a
 * faithful port of `dsh-timeline/src/tasks.ts` (`measureAll` / `prioritiesOf`), and the
 * formatting helpers mirror `formatProgress`, `savedPeriod` and `formatPeriod`. The wire
 * response strips task history and annotations, caps arrays defensively, and sanitizes
 * display strings before they leave the host.
 */
import { BRIDGE_METHODS } from '../core/bridge-contract.js'
import { boundText, hasFunction, sanitizeErrorText, serviceOf } from './context.js'

export const MAX_TIMELINE_TREES = 30
export const MAX_TIMELINE_TASKS = 500
export const MAX_TIMELINE_REPORTS = 150
export const MAX_TIMELINE_REPORT_CHILDREN = 512
export const MAX_TIMELINE_REPORT_RANGES = 1_000

export const TIMELINE_STATUSES = ['pending', 'active', 'paused', 'blocked', 'done', 'retired'] as const
export type TimelineStatus = (typeof TIMELINE_STATUSES)[number]
export const TIMELINE_PRIORITIES = ['P0', 'P1', 'P2', 'P3'] as const
export type TimelinePriority = (typeof TIMELINE_PRIORITIES)[number]
export const TIMELINE_PRIORITY_VALUES = TIMELINE_PRIORITIES
export const TIMELINE_PROGRESS_STATES = ['done', 'active', 'pending', 'blocked'] as const
export type TimelineProgressState = (typeof TIMELINE_PROGRESS_STATES)[number]

export type TimelineTaskMode = 'serial' | 'parallel'
export type TimelineReportSource = 'model' | 'no-activity'

/** The task fields the progress math and normalized snapshot read. */
export interface TimelineTaskLike {
  id: string
  parent: string | null
  title: string
  status: TimelineStatus
  done: [number, number]
  timeShare: number
  remaining: number | null
  mode: TimelineTaskMode
  priority?: TimelinePriority | null
}

/** One status share of the segmented progress bar (exact `dsh-timeline` shape). */
export interface TimelineProgressPart {
  fraction: number
  leaves: number
  titles: string[]
}

/** Weighted shares and leaf counts by displayed status. */
export type TimelineProgressParts = Record<TimelineProgressState, TimelineProgressPart>

/** Weighted completion and the optional visual breakdown for one task or the tree root. */
export interface TimelineMeasure {
  progress: number
  remaining: number | null
  status: TimelineStatus
  parts?: TimelineProgressParts
}

export interface TimelineTreeSummary {
  id: string
  title: string
  description: string
  createdAt: number
  lastTaskUpdate?: number
  progress: {
    progress: number
    status: TimelineStatus
  }
  parts: {
    done: { fraction: number; leaves: number }
    active: { fraction: number; leaves: number }
    pending: { fraction: number; leaves: number }
    blocked: { fraction: number; leaves: number }
  }
  counts: {
    done: number
    active: number
    pending: number
    blocked: number
    paused: number
    retired: number
    total: number
  }
}

export interface TimelineTaskSnapshot {
  id: string
  parent: string | null
  title: string
  description: string
  status: TimelineStatus
  progress: number
  done: [number, number]
  timeShare: number
  /** Weight alias matching the DSH timeline task shape (`weight` maps to `timeShare`). */
  weight: number
  remaining: number | null
  mode: TimelineTaskMode
  note: string
  details: string
  priority: TimelinePriority | null
  effectivePriority: TimelinePriority | null
  kind: 'group' | 'leaf'
  createdAt: number
  updatedAt: number
}

export interface TimelineTreeSnapshot extends TimelineTreeSummary {
  tasks: TimelineTaskSnapshot[]
}

/** One tree in a `timeline/state` response: summary-only or full with derived tasks. */
export interface TimelineTreeView extends TimelineTreeSummary {
  tasks?: TimelineTaskSnapshot[]
}

export interface TimelineReportSummary {
  progress: string[]
  uncertainties: string[]
  userActions: string[]
}

export interface TimelineReportSnapshot {
  id: string
  level: number
  start: number
  end: number
  createdAt?: number
  policy: string
  children: string[]
  source: TimelineReportSource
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

export interface TimelineStateResponse extends Omit<TimelineSummary, 'trees' | 'annotationCount' | 'error'> {
  available: boolean
  trees: TimelineTreeView[]
  annotationCount?: number
  error?: string | null
  /** Present in `full` detail (and as `[]` for an unknown/empty session). */
  reports?: TimelineReportSnapshot[]
  /** Present in `full` detail only: number of oldest reports omitted by the cap. */
  truncatedReports?: number
}

/** The host surface `readTimelineState` needs; injected by the bridge plugin and tests. */
export interface TimelineHost {
  ctx: any
  /** Resolve the bridge's live session record without creating a new session. */
  sessionFor?: (sessionId: string) => any
  /** Alternate lookup map/callback used by tests and embedders. */
  sessionsMap?: (() => Map<string, any> | ReadonlyMap<string, any> | undefined) | Map<string, any> | ReadonlyMap<string, any>
  sessions?: Map<string, any> | ReadonlyMap<string, any>
}

interface NormalizedTask extends TimelineTaskLike {
  description: string
  note: string
  details: string
  priority: TimelinePriority | null
  createdAt: number
  updatedAt: number
}

interface NormalizedTreeParts {
  summary: TimelineTreeSummary
  tasks: TimelineTaskSnapshot[]
}

interface NormalizedReportResult {
  reports: TimelineReportSnapshot[]
  reportCounts: TimelineReportCount[]
  truncatedReports: number
}

function isRecord(value: unknown): value is Record<string, any> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function nonNegativeInt(value: unknown, fallback = 0): number {
  const n = finiteNumber(value)
  return n === undefined ? fallback : Math.max(0, Math.floor(n))
}

function positiveFinite(value: unknown, fallback = 1): number {
  const n = finiteNumber(value)
  return n === undefined || n <= 0 ? fallback : n
}

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0
  return Math.max(0, Math.min(1, value))
}

const LINE_OSC = /(?:\u001b\]|\u009d)[\s\S]*?(?:\u0007|\u001b\\|\u009c|$)/gu
const LINE_CSI = /(?:\u001b\[|\u009b)[0-?]*[ -/]*[@-~]/gu
const LINE_ESC = /\u001b[@-_]/gu

function boundLine(value: unknown, max: number): string {
  if (value === undefined || value === null) return ''
  const raw = typeof value === 'string' ? value : String(value)
  return boundText(raw.replace(LINE_OSC, ' ').replace(LINE_CSI, ' ').replace(LINE_ESC, ' '), max)
}

function cleanErrorText(value: unknown, max = 500): string {
  const raw = value instanceof Error ? value.message : value === undefined || value === null ? '' : String(value)
  return sanitizeErrorText(raw.replace(LINE_OSC, ' ').replace(LINE_CSI, ' ').replace(LINE_ESC, ' '), max)
}

/** Bound a multiline display string, stripping terminal escapes/control and bidi characters. */
export function boundMultiline(value: unknown, max: number): string {
  if (value === undefined || value === null) return ''
  const raw = typeof value === 'string' ? value : String(value)
  if (raw.length === 0) return ''
  const cleaned = raw
    .replace(/(?:\u001b\]|\u009d)[\s\S]*?(?:\u0007|\u001b\\|\u009c|$)/gu, ' ')
    .replace(/(?:\u001b\[|\u009b)[0-?]*[ -/]*[@-~]/gu, ' ')
    .replace(/\u001b[@-_]/gu, ' ')
    .replace(/\r\n?/gu, '\n')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/gu, '')
    .trim()
  if (cleaned.length === 0) return ''
  const limit = Math.max(0, Math.trunc(max))
  if (limit === 0) return ''
  if (cleaned.length <= limit) return cleaned
  let cut = cleaned.slice(0, Math.max(0, limit - 1))
  const last = cut.charCodeAt(cut.length - 1)
  if (last >= 0xd800 && last <= 0xdbff) cut = cut.slice(0, -1)
  return `${cut.trimEnd()}…`
}

function priorityOf(value: unknown): TimelinePriority | null {
  return typeof value === 'string' && (TIMELINE_PRIORITIES as readonly string[]).includes(value)
    ? value as TimelinePriority
    : null
}

function statusOf(value: unknown): TimelineStatus {
  return typeof value === 'string' && (TIMELINE_STATUSES as readonly string[]).includes(value)
    ? value as TimelineStatus
    : 'pending'
}

function normalizeDone(raw: unknown, status: TimelineStatus): [number, number] {
  if (Array.isArray(raw)) {
    const rawDone = finiteNumber(raw[0])
    const rawTotal = finiteNumber(raw[1])
    if (rawDone !== undefined && rawTotal !== undefined && rawTotal > 0) {
      const total = rawTotal
      const done = Math.max(0, Math.min(total, rawDone))
      return [done, total]
    }
  }
  return status === 'done' ? [1, 1] : [0, 1]
}

/**
 * Exact port of `dsh-timeline/src/tasks.ts` `formatProgress`: clamp to 0..1, cap incomplete
 * work below 100 at the chosen precision (99.99 at the default 2 decimals), and format.
 */
export function formatProgress(value: number, decimals = 2): string {
  const precision = Number.isFinite(decimals) ? Math.max(0, Math.min(100, Math.trunc(decimals))) : 2
  const clamped = clamp01(value)
  const percent = clamped * 100
  return Math.min(percent, clamped < 1 ? 100 - 10 ** -precision : 100).toFixed(precision)
}

/** Format one stored sibling weight without trailing zeros (web `formatWeight`). */
export function formatWeight(weight: number): string {
  const n = finiteNumber(weight)
  return String(Number((n ?? 1).toFixed(2)))
}

/** Exact port of `dsh-timeline/src/tasks.ts` `prioritiesOf`: child priority overrides parent. */
export function prioritiesOf(tasks: readonly TimelineTaskLike[]): ReadonlyMap<string, TimelinePriority | null> {
  const byId = new Map(tasks.map(task => [task.id, task]))
  const result = new Map<string, TimelinePriority | null>()
  const visiting = new Set<string>()
  const visit = (task: TimelineTaskLike): TimelinePriority | null => {
    if (result.has(task.id)) return result.get(task.id) ?? null
    if (visiting.has(task.id)) return null
    visiting.add(task.id)
    const parent = task.parent === null ? undefined : byId.get(task.parent)
    const priority = task.priority ?? (parent === undefined ? null : visit(parent))
    visiting.delete(task.id)
    result.set(task.id, priority)
    return priority
  }
  for (const task of tasks) visit(task)
  return result
}

function emptyParts(): TimelineProgressParts {
  return {
    done: { fraction: 0, leaves: 0, titles: [] },
    active: { fraction: 0, leaves: 0, titles: [] },
    pending: { fraction: 0, leaves: 0, titles: [] },
    blocked: { fraction: 0, leaves: 0, titles: [] },
  }
}

function remainderState(status: TimelineStatus): 'active' | 'pending' | 'blocked' {
  return status === 'active' || status === 'blocked' ? status : 'pending'
}

/**
 * Exact port of `dsh-timeline/src/tasks.ts` `measureAll`: weighted progress and derived
 * status per non-retired task plus the virtual root (`null`). Retired tasks and their
 * subtrees are excluded. With `withParts`, the segmented shares are normalized exactly as
 * the web progress bar does it (paused folds into pending).
 */
export function measureAll(
  tasks: readonly TimelineTaskLike[],
  withParts = false,
): ReadonlyMap<string | null, TimelineMeasure> {
  const children = new Map<string | null, TimelineTaskLike[]>()
  for (const task of tasks) {
    if (task.status === 'retired') continue
    const siblings = children.get(task.parent)
    if (siblings === undefined) children.set(task.parent, [task])
    else siblings.push(task)
  }
  const result = new Map<string | null, TimelineMeasure>()
  const visit = (id: string | null, mode: TimelineTaskMode): TimelineMeasure | undefined => {
    const rows = children.get(id)
    if (rows === undefined) return undefined
    const values = rows.map((task) => {
      const value = visit(task.id, task.mode) ?? {
        progress: task.status === 'done' ? 1 : task.done[0] / task.done[1],
        remaining: task.status === 'done' ? 0 : task.remaining,
        status: task.status,
      }
      if (withParts && value.parts === undefined) {
        value.parts = emptyParts()
        value.parts.done.fraction = value.progress
        value.parts[remainderState(value.status)].fraction = 1 - value.progress
        const part = value.parts[value.status === 'done' ? 'done' : remainderState(value.status)]
        part.leaves = 1
        part.titles = [task.title]
      }
      result.set(task.id, value)
      return { task, value }
    })
    const largest = Math.max(...rows.map(task => task.timeShare))
    const total = values.reduce((sum, { task }) => sum + task.timeShare / largest, 0)
    const states = values.map(({ value }) => value.status)
    const status: TimelineStatus = states.every(state => state === 'done')
      ? 'done'
      : states.includes('active')
        ? 'active'
        : states.includes('blocked')
          ? 'blocked'
          : states.includes('paused')
            ? 'paused'
            : 'pending'
    const durations = values.map(({ value }) => value.remaining ?? 0)
    const value: TimelineMeasure = {
      progress:
        status === 'done'
          ? 1
          : Math.min(
            0.9999,
            values.reduce(
              (sum, { task, value: item }) => sum + (task.timeShare / largest) * item.progress,
              0,
            ) / total,
          ),
      remaining: values.some(({ value: item }) => item.remaining === null)
        ? null
        : mode === 'parallel'
          ? Math.max(...durations)
          : durations.reduce((sum, duration) => sum + duration, 0),
      status,
    }
    if (withParts) {
      const parts = emptyParts()
      for (const { task, value: item } of values) {
        const childParts = item.parts ?? emptyParts()
        for (const state of TIMELINE_PROGRESS_STATES) {
          const part = childParts[state]
          parts[state].fraction += (task.timeShare / largest / total) * part.fraction
          parts[state].leaves += part.leaves
          parts[state].titles.push(...part.titles.slice(0, 6 - parts[state].titles.length))
        }
      }
      parts.done.fraction = value.progress
      const rest = parts.active.fraction + parts.pending.fraction + parts.blocked.fraction
      for (const state of ['active', 'pending', 'blocked'] as const) {
        parts[state].fraction = rest === 0 ? 0 : (parts[state].fraction / rest) * (1 - value.progress)
      }
      if (rest === 0) parts[remainderState(status)].fraction = 1 - value.progress
      value.parts = parts
    }
    result.set(id, value)
    return value
  }
  visit(null, 'serial')
  return result
}

/** Exact port of `dsh-timeline/src/periods.ts` `savedPeriod`. */
export function savedPeriod(report: { level?: unknown; policy?: unknown }): number | undefined {
  const level = finiteNumber(report?.level)
  if (level === undefined || !Number.isInteger(level) || level < 0 || typeof report.policy !== 'string') return undefined
  let parsed: unknown
  try { parsed = JSON.parse(report.policy) } catch { return undefined }
  if (!Array.isArray(parsed) || parsed.length < 1 || parsed.length > 5) return undefined
  const values: number[] = []
  for (const entry of parsed) {
    if (typeof entry !== 'number' || !Number.isFinite(entry) || entry <= 0 || entry > 86400000) return undefined
    values.push(entry)
  }
  if (level >= values.length) return undefined
  let period = values[0] ?? 0
  for (let index = 1; index <= level; index += 1) period = Math.round(period * (values[index] ?? 1))
  return period
}

/** Exact port of `dsh-timeline/src/periods.ts` `reportPeriods`. */
export function reportPeriods(policy: { intervalMs: number; rollupFactors: readonly number[] }): number[] {
  const periods = [policy.intervalMs]
  let period = policy.intervalMs
  for (const factor of policy.rollupFactors) {
    period = Math.round(period * factor)
    periods.push(period)
  }
  return periods
}

/** Exact port of `dsh-timeline/src/periods.ts` `formatPeriod`. */
export function formatPeriod(ms: number): string {
  const [unit, size]: [string, number] = ms >= 86400000
    ? ['d', 86400000]
    : ms >= 3600000
      ? ['h', 3600000]
      : ms >= 60000
        ? ['m', 60000]
        : ['s', 1000]
  return `${Number((ms / size).toFixed(2))}${unit}`
}

function normalizeTasks(rawTasks: unknown): NormalizedTask[] {
  if (!Array.isArray(rawTasks)) return []
  const tasks: NormalizedTask[] = []
  const seen = new Set<string>()
  for (const raw of rawTasks) {
    if (tasks.length >= MAX_TIMELINE_TASKS) break
    if (!isRecord(raw)) continue
    const id = boundLine(raw.id, 80)
    if (id.length === 0 || seen.has(id)) continue
    seen.add(id)
    const status = statusOf(raw.status)
    const parentRaw = typeof raw.parent === 'string' ? boundLine(raw.parent, 80) : ''
    const title = boundLine(raw.title, 120) || id
    const createdAt = finiteNumber(raw.createdAt)
    const updatedAt = finiteNumber(raw.updatedAt)
    const remainingRaw = finiteNumber(raw.remaining)
    tasks.push({
      id,
      parent: parentRaw.length > 0 ? parentRaw : null,
      title,
      description: boundLine(raw.description, 320),
      status,
      done: normalizeDone(raw.done, status),
      timeShare: positiveFinite(raw.timeShare ?? raw.weight, 1),
      remaining: remainingRaw === undefined ? null : Math.max(0, remainingRaw),
      mode: raw.mode === 'parallel' ? 'parallel' : 'serial',
      note: boundLine(raw.note, 400),
      details: boundMultiline(raw.details, 4000),
      priority: priorityOf(raw.priority),
      createdAt: createdAt === undefined ? 0 : Math.max(0, createdAt),
      updatedAt: updatedAt === undefined ? 0 : Math.max(0, updatedAt),
    })
  }
  return tasks
}

function partsSnapshot(parts: TimelineProgressParts | undefined): TimelineTreeSummary['parts'] {
  const source = parts ?? emptyParts()
  const slice = (part: TimelineProgressPart): { fraction: number; leaves: number } => ({
    fraction: clamp01(part.fraction),
    leaves: Math.max(0, Math.trunc(part.leaves)),
  })
  return {
    done: slice(source.done),
    active: slice(source.active),
    pending: slice(source.pending),
    blocked: slice(source.blocked),
  }
}

function normalizeTree(rawTree: unknown, includeTasks: boolean): NormalizedTreeParts | undefined {
  if (!isRecord(rawTree)) return undefined
  const id = boundLine(rawTree.id, 80)
  if (id.length === 0) return undefined
  const title = boundLine(rawTree.title, 120) || id
  const tasks = normalizeTasks(rawTree.tasks)
  const measures = measureAll(tasks, true)
  const overall = measures.get(null)
  const parts = partsSnapshot(overall?.parts)
  const nonRetired = tasks.filter(task => task.status !== 'retired')
  const parentsOfNonRetired = new Set(
    nonRetired.map(task => task.parent).filter((parent): parent is string => parent !== null),
  )
  const pausedLeaves = nonRetired.filter(task => !parentsOfNonRetired.has(task.id) && task.status === 'paused').length
  const retiredLeaves = tasks.filter((task) => {
    if (task.status !== 'retired') return false
    return !tasks.some(child => child.parent === task.id && child.status !== 'retired')
  }).length
  const totalLeaves = parts.done.leaves + parts.active.leaves + parts.pending.leaves + parts.blocked.leaves
  const createdAt = finiteNumber(rawTree.createdAt)
  const lastTaskUpdate = finiteNumber(rawTree.lastTaskUpdate)
  const summary: TimelineTreeSummary = {
    id,
    title,
    description: boundLine(rawTree.description, 320),
    createdAt: createdAt === undefined ? 0 : Math.max(0, createdAt),
    ...(lastTaskUpdate === undefined ? {} : { lastTaskUpdate: Math.max(0, lastTaskUpdate) }),
    progress: {
      progress: clamp01(overall?.progress ?? 0),
      status: overall?.status ?? 'pending',
    },
    parts,
    counts: {
      done: parts.done.leaves,
      active: parts.active.leaves,
      pending: parts.pending.leaves,
      blocked: parts.blocked.leaves,
      paused: pausedLeaves,
      retired: retiredLeaves,
      total: totalLeaves,
    },
  }
  if (!includeTasks) return { summary, tasks: [] }
  const priorities = prioritiesOf(tasks)
  const derivedTasks: TimelineTaskSnapshot[] = tasks.map((task) => {
    const measure = measures.get(task.id)
    const hasNonRetiredChild = tasks.some(child => child.parent === task.id && child.status !== 'retired')
    const status = task.status === 'retired' ? 'retired' : (measure?.status ?? task.status)
    const progress = task.status === 'retired'
      ? clamp01(task.done[0] / task.done[1])
      : clamp01(measure?.progress ?? (task.status === 'done' ? 1 : task.done[0] / task.done[1]))
    const remaining = task.status === 'retired'
      ? task.remaining
      : (measure?.remaining ?? task.remaining)
    return {
      id: task.id,
      parent: task.parent,
      title: task.title,
      description: task.description,
      status,
      progress,
      done: [task.done[0], task.done[1]],
      timeShare: task.timeShare,
      weight: task.timeShare,
      remaining,
      mode: task.mode,
      note: task.note,
      details: task.details,
      priority: task.priority,
      effectivePriority: priorities.get(task.id) ?? null,
      kind: hasNonRetiredChild ? 'group' : 'leaf',
      createdAt: task.createdAt,
      updatedAt: task.updatedAt,
    }
  })
  return { summary, tasks: derivedTasks }
}

function summaryTrees(rawTrees: unknown, includeTasks: boolean): {
  trees: TimelineTreeSummary[]
  fullTrees: TimelineTreeSnapshot[]
} {
  if (!Array.isArray(rawTrees)) return { trees: [], fullTrees: [] }
  const trees: TimelineTreeSummary[] = []
  const fullTrees: TimelineTreeSnapshot[] = []
  for (const raw of rawTrees) {
    if (trees.length >= MAX_TIMELINE_TREES) break
    const normalized = normalizeTree(raw, includeTasks)
    if (normalized === undefined) continue
    trees.push(normalized.summary)
    fullTrees.push({ ...normalized.summary, tasks: normalized.tasks })
  }
  return { trees, fullTrees }
}

function summaryStrings(value: unknown, maxItems: number): string[] {
  if (!Array.isArray(value)) return []
  const out: string[] = []
  for (const item of value) {
    if (out.length >= maxItems) break
    if (typeof item !== 'string') continue
    const clean = boundMultiline(item, 600)
    if (clean.length > 0) out.push(clean)
  }
  return out
}

function normalizeReport(raw: unknown): TimelineReportSnapshot | undefined {
  if (!isRecord(raw)) return undefined
  const id = boundLine(raw.id, 80)
  if (id.length === 0) return undefined
  const level = finiteNumber(raw.level)
  if (level === undefined || !Number.isInteger(level) || level < 0 || level > 4) return undefined
  const start = finiteNumber(raw.start)
  const end = finiteNumber(raw.end)
  if (start === undefined || end === undefined || start < 0 || end < start) return undefined
  const createdAt = finiteNumber(raw.createdAt)
  const policy = typeof raw.policy === 'string' ? boundLine(raw.policy, 512) : ''
  const children: string[] = []
  if (Array.isArray(raw.children)) {
    for (const child of raw.children) {
      if (children.length >= MAX_TIMELINE_REPORT_CHILDREN) break
      const clean = boundLine(child, 80)
      if (clean.length > 0) children.push(clean)
    }
  }
  const source: TimelineReportSource = raw.source === 'no-activity' ? 'no-activity' : 'model'
  const workMs = finiteNumber(raw.workMs)
  let ranges: Array<[number, number]> | undefined
  if (Array.isArray(raw.ranges)) {
    const kept: Array<[number, number]> = []
    for (const entry of raw.ranges) {
      if (kept.length >= MAX_TIMELINE_REPORT_RANGES) break
      if (!Array.isArray(entry)) continue
      const from = finiteNumber(entry[0])
      const to = finiteNumber(entry[1])
      if (from === undefined || to === undefined || to <= from) continue
      kept.push([from, to])
    }
    if (kept.length > 0) ranges = kept
  }
  const summaryRaw = isRecord(raw.summary) ? raw.summary : {}
  const summary: TimelineReportSummary = {
    progress: summaryStrings(summaryRaw.progress, 4),
    uncertainties: summaryStrings(summaryRaw.uncertainties, 5),
    userActions: summaryStrings(summaryRaw.userActions, 5),
  }
  const report: TimelineReportSnapshot = {
    id,
    level,
    start: Math.max(0, start),
    end: Math.max(0, end),
    ...(createdAt === undefined ? {} : { createdAt: Math.max(0, createdAt) }),
    policy,
    children,
    source,
    toolCount: nonNegativeInt(raw.toolCount),
    covered: nonNegativeInt(raw.covered),
    contextSeq: nonNegativeInt(raw.contextSeq),
    ...(workMs === undefined ? {} : { workMs: Math.max(0, workMs) }),
    ...(ranges === undefined ? {} : { ranges }),
    summary,
  }
  const periodMs = savedPeriod({ level, policy })
  if (periodMs !== undefined) {
    report.periodMs = periodMs
    report.periodLabel = formatPeriod(periodMs)
  }
  return report
}

function normalizeReports(rawReports: unknown): NormalizedReportResult {
  const reports: TimelineReportSnapshot[] = []
  if (Array.isArray(rawReports)) {
    for (const raw of rawReports) {
      const report = normalizeReport(raw)
      if (report !== undefined) reports.push(report)
    }
  }
  const byId = new Map<string, TimelineReportSnapshot>()
  for (const report of reports) byId.set(report.id, report)
  const unique = [...byId.values()]
  unique.sort((left, right) =>
    right.end - left.end
    || (right.createdAt ?? right.end) - (left.createdAt ?? left.end)
    || left.id.localeCompare(right.id))
  const reportCounts = summarizeReportCounts(unique)
  const truncatedReports = Math.max(0, unique.length - MAX_TIMELINE_REPORTS)
  return {
    reports: truncatedReports > 0 ? unique.slice(0, MAX_TIMELINE_REPORTS) : unique,
    reportCounts,
    truncatedReports,
  }
}

function summarizeReportCounts(reports: readonly TimelineReportSnapshot[]): TimelineReportCount[] {
  const byLevel = new Map<number, TimelineReportCount>()
  for (const report of reports) {
    const existing = byLevel.get(report.level)
    if (existing === undefined) {
      byLevel.set(report.level, {
        level: report.level,
        periodMs: report.periodMs ?? null,
        periodLabel: report.periodLabel ?? null,
        count: 1,
      })
    } else {
      existing.count += 1
    }
  }
  return [...byLevel.values()].sort((left, right) => left.level - right.level)
}

function rawReportCounts(rawReports: unknown): TimelineReportCount[] {
  if (!Array.isArray(rawReports)) return []
  const byLevel = new Map<number, TimelineReportCount>()
  const seen = new Set<string>()
  for (const raw of rawReports) {
    if (!isRecord(raw)) continue
    const id = boundLine(raw.id, 80)
    const level = finiteNumber(raw.level)
    const start = finiteNumber(raw.start)
    const end = finiteNumber(raw.end)
    if (id.length === 0 || seen.has(id) || level === undefined || !Number.isInteger(level)
      || level < 0 || level > 4 || start === undefined || end === undefined || end < start) continue
    seen.add(id)
    const existing = byLevel.get(level)
    if (existing === undefined) {
      const policy = typeof raw.policy === 'string' ? raw.policy : ''
      const periodMs = savedPeriod({ level, policy })
      byLevel.set(level, {
        level,
        periodMs: periodMs ?? null,
        periodLabel: periodMs === undefined ? null : formatPeriod(periodMs),
        count: 1,
      })
    } else {
      existing.count += 1
    }
  }
  return [...byLevel.values()].sort((left, right) => left.level - right.level)
}

function sanitizedViewError(view: Record<string, any>): string | null {
  if (typeof view.error !== 'string' || view.error.trim().length === 0) return null
  return cleanErrorText(view.error, 500) || null
}

function safeSeq(value: unknown, fallback = -1): number {
  const n = finiteNumber(value)
  return n === undefined ? fallback : Math.floor(n)
}

function projectionSeq(snapshot: any): number {
  const metaSeq = snapshot?.meta?.timeline?.seq
  return safeSeq(metaSeq, safeSeq(snapshot?.asOfSeq, -1))
}

function snapshotError(snapshot: any): string | null {
  if (snapshot?.error === undefined || snapshot?.error === null) return null
  return cleanErrorText(snapshot.error, 500) || null
}

/**
 * Compact summary shared by `timeline/state` and the live `dsh-tui/timeline` notification.
 * Strips task history/annotations, computes weighted progress and caps trees/tasks.
 */
export function summarizeTimelineView(view: unknown, seq: number): TimelineSummary {
  const record = isRecord(view) ? view : {}
  const { trees } = summaryTrees(record.trees, false)
  const activeTreeIdRaw = typeof record.activeTreeId === 'string' ? boundLine(record.activeTreeId, 80) : ''
  const annotations = Array.isArray(record.annotations) ? record.annotations.length : 0
  return {
    seq: safeSeq(seq, -1),
    activeTreeId: activeTreeIdRaw.length > 0 ? activeTreeIdRaw : null,
    trees,
    reportCounts: rawReportCounts(record.reports),
    annotationCount: annotations,
    error: sanitizedViewError(record),
  }
}

function fullTimelineView(view: Record<string, any>): {
  fullTrees: TimelineTreeSnapshot[]
  reports: TimelineReportSnapshot[]
  reportCounts: TimelineReportCount[]
  truncatedReports: number
} {
  const { fullTrees } = summaryTrees(view.trees, true)
  const normalizedReports = normalizeReports(view.reports)
  return {
    fullTrees,
    reports: normalizedReports.reports,
    reportCounts: normalizedReports.reportCounts,
    truncatedReports: normalizedReports.truncatedReports,
  }
}

function sessionOfRecord(record: any): any {
  if (record === null || typeof record !== 'object') return undefined
  const nested = record?.handle?.agent?.session ?? record?.agent?.session ?? record?.session
  if (nested !== undefined && nested !== null && typeof nested === 'object') return nested
  if (typeof record?.readonlyView === 'function' || typeof record?.readEvents === 'function') return record
  return undefined
}

function lookupSessionRecord(host: TimelineHost, sessionId: string): any {
  try {
    if (typeof host.sessionFor === 'function') {
      const found = host.sessionFor(sessionId)
      if (found !== undefined) return found
    }
  } catch { /* fall through to the map lookup */ }
  const map = typeof host.sessionsMap === 'function' ? host.sessionsMap() : host.sessionsMap
  try {
    if (map !== undefined && typeof (map as ReadonlyMap<string, any>).get === 'function') {
      return (map as ReadonlyMap<string, any>).get(sessionId)
    }
  } catch { /* fall through */ }
  try {
    const sessions = host.sessions ?? host.ctx?.sessions
    if (sessions !== undefined && typeof sessions.get === 'function') return sessions.get(sessionId)
  } catch { /* no live session lookup */ }
  return undefined
}

function parseTimelineParams(params: unknown): { sessionId: string; detail: 'summary' | 'full' } {
  if (params === null || typeof params !== 'object' || Array.isArray(params)) {
    throw new TypeError('timeline/state requires a params object')
  }
  const record = params as Record<string, unknown>
  for (const key of Object.keys(record)) {
    if (key !== 'sessionId' && key !== 'detail') {
      throw new TypeError(`unknown timeline/state parameter ${JSON.stringify(key)}`)
    }
  }
  const sessionId = record.sessionId
  if (typeof sessionId !== 'string' || sessionId.trim().length === 0 || sessionId.length > 512 || sessionId.includes('\u0000')) {
    throw new TypeError('timeline/state requires a non-empty sessionId string')
  }
  const detail = record.detail
  if (detail !== undefined && detail !== 'summary' && detail !== 'full') {
    throw new TypeError("timeline/state detail must be 'summary' or 'full'")
  }
  return { sessionId, detail: detail ?? 'full' }
}

const EMPTY_UNKNOWN_SESSION = (): TimelineStateResponse => ({
  available: true,
  seq: -1,
  activeTreeId: null,
  trees: [],
  reportCounts: [],
  reports: [],
})

function unavailableTimeline(error: string | null, seq = -1): TimelineStateResponse {
  return {
    available: false,
    seq,
    activeTreeId: null,
    trees: [],
    reportCounts: [],
    annotationCount: 0,
    reports: [],
    error,
  }
}

/** Whether a bridge method belongs to the timeline surface. */
export function isTimelineMethod(method: string): boolean {
  return method === BRIDGE_METHODS.timelineState
}

/**
 * `timeline/state`: read the validated `timeline` projection for one live session.
 *
 * - Strict params validation (`sessionId` non-empty, optional `detail: 'summary' | 'full'`).
 * - Unknown/empty sessions return an empty snapshot without creating a session.
 * - Reads `ctx.sessionProjections.getProjections(session, ['timeline'])` (explicit key;
 *   `summary: false` excludes it from `summaryKeys()`).
 * - `summary` omits the reports array and per-tree tasks; `full` includes derived tasks,
 *   reports newest-first capped at {@link MAX_TIMELINE_REPORTS} and `truncatedReports`.
 */
export function readTimelineState(host: TimelineHost, params: unknown): TimelineStateResponse {
  const { sessionId, detail } = parseTimelineParams(params)
  const record = lookupSessionRecord(host, sessionId)
  if (record === undefined || record === null) return EMPTY_UNKNOWN_SESSION()
  const session = sessionOfRecord(record)
  if (session === undefined) return unavailableTimeline('Timeline session has no readable Session object')
  const projections = serviceOf(host.ctx, 'sessionProjections')
  if (!hasFunction(projections, 'getProjections')) {
    throw new Error('timeline/state needs the sessionProjections service in this profile')
  }
  let snapshot: any
  try {
    snapshot = projections.getProjections(session, ['timeline'])
  } catch (error) {
    return unavailableTimeline(cleanErrorText(error, 500) || 'Timeline projection read failed')
  }
  const seq = projectionSeq(snapshot)
  const view = snapshot !== null && typeof snapshot === 'object'
    && snapshot.values !== null && typeof snapshot.values === 'object'
    ? snapshot.values.timeline
    : undefined
  if (view === undefined || view === null || typeof view !== 'object') {
    return unavailableTimeline(
      snapshotError(snapshot) ?? 'Timeline projection is not registered for this session',
      seq,
    )
  }
  const summary = summarizeTimelineView(view, seq)
  if (summary.error === null) {
    const fallbackError = snapshotError(snapshot)
    if (fallbackError !== null) summary.error = fallbackError
  }
  if (detail === 'summary') {
    return { available: true, ...summary }
  }
  const full = fullTimelineView(view as Record<string, any>)
  return {
    available: true,
    ...summary,
    trees: full.fullTrees,
    reportCounts: full.reportCounts,
    reports: full.reports,
    truncatedReports: full.truncatedReports,
  }
}

/** Dispatch one timeline bridge method (kept separate so plugin.ts stays profile-agnostic). */
export function timelineRequest(host: TimelineHost, method: string, params: unknown): TimelineStateResponse {
  if (method === BRIDGE_METHODS.timelineState) return readTimelineState(host, params)
  throw new Error(`unhandled timeline method ${method}`)
}
