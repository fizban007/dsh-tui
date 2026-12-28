/**
 * Transcript rendering for the DST profile: the todo checklist, the plan-mode exit card,
 * subagent lanes, footer badges and the activity line.
 *
 * Every row this module returns obeys the fullscreen invariant: no row carries a `\n`
 * and no row is wider than `width` cells, because the viewport paints one rendered row
 * per screen row. Rows are built from the shared primitives in `src/ui/lines.ts` and
 * clamped as a last resort, so a narrow terminal can never make one row wrap into two.
 */
import { parseArgs } from '../../core/tools.js'
import { FOOTER_SPINNER } from '../../ui/chrome.js'
import { diffViewLines, statusText } from '../../ui/lines.js'
import { markdownLines } from '../../ui/markdown.js'
import {
  cellWidth, clampRow, fitText, mergeSpans, plain, sanitizeRow, sanitizeTerminalText, wrapParagraphs,
  type ClickTarget, type FoldOverrides, type RenderedLine, type Span,
} from '../../ui/text.js'
import { railOf, type TurnRail } from '../../ui/theme.js'
import type { SessionState } from '../../core/session.js'
import type { ActivityStatus, LogContext, ToolCallItem, ToolEntry } from '../types.js'
import {
  dstState, goalIsFinished, normalizeTodos, orderDstSubagents, type DstGoal, type DstState,
  type DstSubagentProgress, type DstSubagentStep, type DstTodo,
} from './state.js'
import { timelineArgSummary } from './timeline-render.js'

export { dstTimelineDockLines, renderTimelineToolResult, timelineArgSummary } from './timeline-render.js'

/**
 * Every row of a subagent lane takes its gutter from the active turn rail (`railOf(ctx)`):
 * the header opens with `rail.branch()` on the turn's own spine and the child rows, elision
 * and result body hang off `rail.subrow()`. Duplicated geometry rules from the Flare lanes
 * so the two profiles never import from each other.
 */
/** Child tool calls a running lane shows by default: the newest five. */
const RUNNING_TAIL_CALLS = 5
/**
 * Cells reserved between a header's mission text and its status notes, so a mission cut
 * with `…` always keeps visible breathing room before `running · r2` / `4.2s`.
 */
const HEADER_METADATA_GAP = 2
/**
 * The spinner's first braille frame: the fallback for a render with no wall clock (`ctx.now`),
 * so a clock-less render stays deterministic and a repaint cannot flicker.
 */
const SPINNER = FOOTER_SPINNER[0] ?? '⠋'
/**
 * The braille spinner frame for a wall-clock reading, at the footer's own 100 ms cadence
 * (v0.5.4). A running subagent lane animates from `ctx.now` on every tick, so a child waiting
 * on a long tool call keeps its spinner turning instead of freezing on the first frame.
 */
function spinnerFrame(now: number | undefined): string {
  if (now === undefined || !Number.isFinite(now)) return SPINNER
  const count = FOOTER_SPINNER.length
  const index = ((Math.floor(now / 100) % count) + count) % count
  return FOOTER_SPINNER[index] ?? SPINNER
}
/**
 * Milliseconds between a run's start and the render clock, or `undefined` when either is
 * unknown. A start of `0` is the "not stamped" placeholder, never a real epoch reading.
 */
function elapsedMillis(now: number | undefined, start: number | undefined): number | undefined {
  if (now === undefined || start === undefined) return undefined
  if (!Number.isFinite(now) || !Number.isFinite(start) || start <= 0) return undefined
  const delta = now - start
  return delta >= 0 ? delta : undefined
}
/** `155ms` under a second, `1.2s` / `22.7s` from there on — the crisp duration format. */
function formatCallDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return ''
  if (ms < 1000) return `${Math.round(ms)}ms`
  return `${(ms / 1000).toFixed(1)}s`
}
/** Compact duration for the one-row dock (`12s`, `1.2s`, `155ms`). */
function formatDockDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return ''
  if (ms < 1000) return `${Math.round(ms)}ms`
  return `${Number((ms / 1000).toFixed(1))}s`
}
/** Per-call status glyphs: a call that finished cleanly, one that failed. */
const CALL_OK = '✓'
const CALL_FAIL = '✗'
/** Tool names rendered as subagent lanes (both DSH delegation tools). */
const SUBAGENT_LANE_TOOLS: ReadonlySet<string> = new Set(['subagent', 'subagent_fork'])
/** Whether a tool call renders as a DST subagent lane (`subagent` or `subagent_fork`). */
export function isDstSubagentTool(name: string): boolean {
  return SUBAGENT_LANE_TOOLS.has(name)
}
/** Narrowest terminal that still renders the running-only subagent dock row. */
export const SUBAGENT_DOCK_MIN_WIDTH = 23
/** Markdown rows a finished lane or a plan card shows before it truncates. */
const BODY_ROW_LIMIT = 200
/** Widths below which the footer drops its optional badges (the identity spans keep the room). */
const GOAL_BADGE_MIN_WIDTH = 90
const TODO_BADGE_MIN_WIDTH = 105
const PERM_BADGE_MIN_WIDTH = 115
/** Rows the todo dock may occupy in the composer chrome, header included. */
export const TODO_DOCK_MAX_ROWS = 6
/** Narrowest terminal that still renders the one-row dock header. */
const TODO_DOCK_MIN_WIDTH = 16
/** Below this width the dock shows only its header, not the item rows. */
const TODO_DOCK_ITEMS_MIN_WIDTH = 24
/** Width at which the dock header has room for its `/todos` toggle hint. */
const TODO_DOCK_HINT_MIN_WIDTH = 56
/** Item rows the expanded dock may paint before the overflow line. */
const TODO_DOCK_ITEM_ROWS = TODO_DOCK_MAX_ROWS - 1

/** Merge a row's spans and guarantee it is one screen row no wider than `width`. */
function rowOf(spans: Span[], width: number): Span[] {
  const merged = mergeSpans(spans)
  return cellWidth(plain(merged)) <= width ? merged : clampRow(merged, width)
}

/** Append one rendered row: merged, clamped to `width`, with its decoration count. */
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

/** One sanitized, width-clamped dock row (`decor: 2` for the left gutter). */
function safeDockRow(spans: Span[], width: number): RenderedLine {
  const limit = Math.max(1, Math.floor(width))
  return sanitizeRow({ spans: rowOf(spans, limit), decor: Math.min(2, limit) }, limit)
}

/** A single-line display string safe for the dock row. */
function dockText(value: string, max: number): string {
  const clean = sanitizeTerminalText(value).replace(/\s+/g, ' ').trim()
  if (clean.length <= max) return clean
  return `${clean.slice(0, Math.max(0, max - 1)).trimEnd()}…`
}

/** One line of text: newlines collapsed so a raw tool string can never split a row. */
function oneLine(text: string): string {
  return text.replace(/\s*\n\s*/g, ' ').replace(/\s+/g, ' ').trim()
}

// ---- todo checklist ---------------------------------------------------------------------------------------------- //

/** The glyph and colour for one todo status. */
function todoMark(status: DstTodo['status']): { text: string; color: string } {
  if (status === 'completed') return { text: '✓ ', color: 'ok' }
  if (status === 'in_progress') return { text: '◐ ', color: 'accent' }
  return { text: '○ ', color: 'dim' }
}

/**
 * The session's todo checklist as a card: `✓` done, `◐` in progress, `○` pending.
 * Used both for the `/todos` command's info card (no indent) and for a `todo_write`
 * tool result (behind the tool gutter). The glyph is decoration, so a drag-select over
 * the card copies the item text alone.
 */
export function todoListLines(todos: readonly DstTodo[], width: number, indent = ''): RenderedLine[] {
  const out: RenderedLine[] = []
  const indentWidth = cellWidth(indent)
  const markWidth = 2
  const room = Math.max(4, width - indentWidth - markWidth)
  for (const todo of todos) {
    const mark = todoMark(todo.status)
    const body: Span = { text: todo.content, ...(todo.status === 'completed' ? { dim: true } : {}) }
    wrapParagraphs([body], room).forEach((row, rowIndex) => {
      const spans: Span[] = [
        ...(indent.length === 0 ? [] : [indent.trim().length === 0 ? { text: indent } : { text: indent, color: 'rule' as const }]),
        rowIndex === 0 ? { text: mark.text, color: mark.color } : { text: '  ' },
        ...row.spans,
      ]
      pushRow(out, spans, indentWidth + markWidth, width, undefined, row.softWrap === true)
    })
  }
  return out
}

/** The checklist a `todo_write` call carried in its own arguments (fallback for a result with no event). */
function todosFromCall(argsJson: string): DstTodo[] {
  const args = parseArgs(argsJson)
  return args === undefined ? [] : normalizeTodos(args.todos)
}

/** A `todo_write` result as a checklist (when expanded) or a one-line count. */
export function renderTodoResult(entry: ToolEntry, ctx: LogContext, open: boolean, target: ClickTarget): RenderedLine[] | undefined {
  if (entry.call.name !== 'todo_write') return undefined
  // A failed write changed nothing: the core's own error card says more than a checklist.
  if (entry.result !== undefined && entry.result.status === 'error') return undefined
  const fromCall = todosFromCall(entry.call.args)
  const todos = fromCall.length > 0 ? fromCall : dstState({ profileState: ctx.profileState }).todos
  if (todos.length === 0) return undefined
  const rail = railOf(ctx)
  if (open) {
    return todoListLines(todos, ctx.width, rail.subrowText).map(line => ({ ...line, click: target }))
  }
  const done = todos.filter(todo => todo.status === 'completed').length
  const active = todos.some(todo => todo.status === 'in_progress')
  const out: RenderedLine[] = []
  pushRow(out, [
    ...rail.subrow(),
    { text: `${done}/${todos.length} done`, ...(active ? { color: 'accent' } : { dim: true }) },
  ], rail.subrowWidth, ctx.width, target)
  return out
}

/**
 * The live todo dock pinned above the composer: a compact checklist for the active
 * session, hidden when there are no todos, when the list was cleared by a later
 * `turn/start`, or on a terminal too narrow for a readable header.
 *
 * The header carries the per-status counts (`▾` expanded, `▸` collapsed) and the item
 * rows reuse the transcript checklist's `✓`/`◐`/`○` glyphs in authoritative model
 * order. All-completed lists auto-collapse to one `✓ Todos N/N done` summary row
 * until the next `turn/start` hides them. At most {@link TODO_DOCK_MAX_ROWS} rows are
 * returned: the header, up to five item rows, or four item rows plus a dim
 * `… +N more` overflow row.
 */
export function dstTodoDockLines(state: SessionState, width: number): RenderedLine[] {
  const dst = dstState(state)
  const todos = dst.todos
  if (todos.length === 0 || dst.todosStale === true || !Number.isFinite(width) || width < TODO_DOCK_MIN_WIDTH) return []
  const done = todos.filter(todo => todo.status === 'completed').length
  const activeCount = todos.filter(todo => todo.status === 'in_progress').length
  const pendingCount = todos.length - done - activeCount
  const out: RenderedLine[] = []
  if (done === todos.length) {
    pushRow(out, [
      { text: '  ' },
      { text: '✓ ', color: 'ok' },
      { text: `Todos ${done}/${todos.length} done`, dim: true },
    ], 2, width)
    return out
  }
  const collapsed = dst.todosCollapsed === true
  const header: Span[] = [
    { text: '  ' },
    { text: collapsed ? '▸ ' : '▾ ', color: 'accent' },
    { text: 'Todos ', color: 'accent', bold: true },
    { text: `${done}/${todos.length}` },
  ]
  if (activeCount > 0) header.push({ text: ` · ${activeCount} in progress`, color: 'accent' })
  if (pendingCount > 0) header.push({ text: ` · ${pendingCount} pending`, dim: true })
  if (width >= TODO_DOCK_HINT_MIN_WIDTH) header.push({ text: ' · /todos', dim: true })
  pushRow(out, header, 2, width)
  if (collapsed || width < TODO_DOCK_ITEMS_MIN_WIDTH) return out

  // Lay out every item in authoritative order, wrapping long content beneath a
  // 4-cell hanging indent (2-cell margin + 2-cell status mark).
  const itemRows: Array<{ spans: Span[]; softWrap: boolean }> = []
  for (const todo of todos) {
    const mark = todoMark(todo.status)
    const body: Span = { text: todo.content, ...(todo.status === 'completed' ? { dim: true } : {}) }
    wrapParagraphs([body], Math.max(4, width - 4)).forEach((row, index) => {
      itemRows.push({
        spans: index === 0
          ? [{ text: '  ' }, { text: mark.text, color: mark.color }, ...row.spans]
          : [{ text: '    ' }, ...row.spans],
        softWrap: row.softWrap === true,
      })
    })
  }
  if (itemRows.length <= TODO_DOCK_ITEM_ROWS) {
    for (const row of itemRows) pushRow(out, row.spans, 4, width, undefined, row.softWrap)
    return out
  }
  // One row is reserved for the overflow marker, so at most four item rows paint.
  const shown = itemRows.slice(0, TODO_DOCK_ITEM_ROWS - 1)
  for (const row of shown) pushRow(out, row.spans, 4, width, undefined, row.softWrap)
  pushRow(out, [
    { text: '    ' },
    { text: `… +${itemRows.length - shown.length} more`, dim: true },
  ], 4, width)
  return out
}

/**
 * The running-only subagent dock strip: zero rows unless at least one subagent is
 * `running`, and zero rows below {@link SUBAGENT_DOCK_MIN_WIDTH}. One width-adaptive
 * sanitized row: wide (`Subagents N running · #1 role activity (r2, 12s) · /subagents`),
 * medium (`N agents · role activity · /subagents`), or narrow (`N agents · /subagents`).
 */
export function dstSubagentDockLines(state: SessionState, width: number): RenderedLine[] {
  if (!Number.isFinite(width) || width < SUBAGENT_DOCK_MIN_WIDTH) return []
  const dst = dstState(state)
  const running = orderDstSubagents(dst.subagents).filter(row => row.entry.status === 'running')
  if (running.length === 0) return []
  const first = running[0]!
  const entry = first.entry
  const count = running.length
  const role = dockText(entry.path ?? entry.name ?? entry.provider ?? 'subagent', 48) || 'subagent'
  const activityRaw = entry.steps.at(-1)?.text ?? entry.latestText ?? ''
  const activity = dockText(activityRaw, 120)
  const elapsed = entry.elapsedMs !== undefined
    ? Math.max(0, Math.trunc(entry.elapsedMs))
    : entry.startedAt > 1e11 ? Math.max(0, Date.now() - entry.startedAt) : undefined
  const duration = elapsed !== undefined ? formatDockDuration(elapsed) : ''
  const round = entry.round > 0 ? `r${entry.round}` : ''
  const details = [round, duration].filter(part => part.length > 0).join(', ')
  const margin = width >= 25 ? '  ' : ''
  const glyph = '▊ '

  // Wide layout: full title/count/selected child/latest activity/round+duration/hint.
  if (width >= 56) {
    const prefix: Span[] = [
      ...(margin.length === 0 ? [] : [{ text: margin }]),
      { text: glyph, color: 'accent', bold: true },
      { text: 'Subagents ', color: 'accent', bold: true },
      { text: `${count} running`, color: 'accent' },
      { text: ' · ', dim: true },
      { text: `#${first.index} ${role}` },
    ]
    const suffix: Span[] = [
      ...(details.length === 0 ? [] : [{ text: ` (${details})`, dim: true as const }]),
      { text: ' · ', dim: true },
      { text: '/subagents', dim: true },
    ]
    const fixedWidth = cellWidth(plain(mergeSpans([...prefix, ...suffix])))
    if (fixedWidth <= width && (activity.length === 0 || fixedWidth + 7 <= width)) {
      const body: Span[] = [...prefix]
      if (activity.length > 0) {
        const room = Math.max(4, width - fixedWidth - 3)
        body.push({ text: ' · ', dim: true }, { text: fitText(activity, room) })
      }
      return [safeDockRow([...body, ...suffix], width)]
    }
  }

  // Medium layout: count, first running child role + truncated activity, hint.
  {
    const prefix: Span[] = [
      ...(margin.length === 0 ? [] : [{ text: margin }]),
      { text: glyph, color: 'accent', bold: true },
      { text: `${count} agents`, color: 'accent' },
      { text: ' · ', dim: true },
      { text: role },
    ]
    const suffix: Span[] = [{ text: ' · ', dim: true }, { text: '/subagents', dim: true }]
    const baseWidth = cellWidth(plain(mergeSpans([...prefix, ...suffix])))
    if (baseWidth <= width) {
      const body: Span[] = [...prefix]
      const room = width - baseWidth - 3
      if (activity.length > 0 && room >= 4) {
        body.push({ text: ' · ', dim: true }, { text: fitText(activity, room) })
      }
      return [safeDockRow([...body, ...suffix], width)]
    }
  }

  // Narrow layout: count and hint only.
  const narrow: Span[] = [
    ...(margin.length === 0 ? [] : [{ text: margin }]),
    { text: glyph, color: 'accent', bold: true },
    { text: `${count} agents`, color: 'accent' },
    { text: ' · ', dim: true },
    { text: '/subagents', dim: true },
  ]
  if (cellWidth(plain(mergeSpans(narrow))) > width) return []
  return [safeDockRow(narrow, width)]
}

// ---- plan mode --------------------------------------------------------------------------------------------------- //

/** The plan markdown an `exit_plan_mode` call submitted (its argument, else its result). */
export function planMarkdown(entry: ToolEntry): string | undefined {
  const args = parseArgs(entry.call.args)
  const fromArgs = typeof args?.plan === 'string' ? args.plan : undefined
  if (fromArgs !== undefined && fromArgs.trim().length > 0) return fromArgs
  const output = (entry.result?.output ?? '').replace(/\n+$/, '')
  if (output.trim().length === 0) return undefined
  try {
    const parsed: unknown = JSON.parse(output)
    if (parsed !== null && typeof parsed === 'object' && typeof (parsed as { plan?: unknown }).plan === 'string') {
      return (parsed as { plan: string }).plan
    }
  } catch { /* not JSON: the output is the plan itself */ }
  return output
}

/**
 * An `exit_plan_mode` result rendered as the plan it submitted — markdown behind the
 * tool gutter instead of a raw JSON blob. Collapsed it shows the plan's first lines.
 */
export function renderPlanExitResult(entry: ToolEntry, ctx: LogContext, open: boolean, target: ClickTarget): RenderedLine[] | undefined {
  if (entry.call.name !== 'exit_plan_mode') return undefined
  const plan = planMarkdown(entry)
  if (plan === undefined) return undefined
  const failed = entry.result?.status === 'error'
  const rail = railOf(ctx)
  const lines = markdownLines(plan, Math.max(10, ctx.width - rail.subrowWidth))
  const limit = open ? BODY_ROW_LIMIT : 4
  const shown: RenderedLine[] = lines.length > limit
    ? [...lines.slice(0, limit), { spans: [{ text: `… +${lines.length - limit} lines`, dim: true }] }]
    : lines
  const out: RenderedLine[] = []
  for (const line of shown) {
    const body = failed ? line.spans.map(span => ({ ...span, color: 'err' })) : line.spans
    pushRow(out, [...rail.subrow(), ...body], rail.subrowWidth, ctx.width, target, line.softWrap === true)
  }
  return out
}

// ---- subagent lanes ---------------------------------------------------------------------------------------------- //

function asRecord(value: unknown): Record<string, any> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, any>
    : undefined
}

/**
 * The child activation name a finished `subagent`/`subagent_fork` tool result carries:
 * the canonical `{ kind: 'activation', name }` presentation meta, or the rendered
 * `started subagent <name>` output as a fallback.
 */
function activationNameFromResult(entry: ToolEntry): string | undefined {
  const meta = asRecord(entry.result?.meta)
  if (meta?.kind === 'activation' && typeof meta.name === 'string' && meta.name.trim().length > 0) {
    return meta.name.trim()
  }
  const output = entry.result?.output
  if (typeof output === 'string') {
    const match = /^\s*started subagent\s+(\S+)/i.exec(output)
    if (match?.[1] !== undefined && match[1].length > 0) return match[1]
  }
  return undefined
}

function childMatchesToken(entry: DstSubagentProgress, token: string): boolean {
  const wanted = token.trim().toLowerCase()
  if (wanted.length === 0) return false
  return [entry.path, entry.name, entry.label, entry.childId, entry.targetSessionId]
    .some(value => typeof value === 'string' && value.length > 0 && value.toLowerCase() === wanted)
    || (typeof entry.provider === 'string' && entry.provider.length > 0 && entry.provider.toLowerCase() === wanted)
}

function findChildByToken(
  children: readonly DstSubagentProgress[],
  token: string,
): DstSubagentProgress | undefined {
  const wanted = token.trim().toLowerCase()
  if (wanted.length === 0) return undefined
  const exactName = children.find(entry => childMatchesToken(entry, token))
  if (exactName !== undefined) return exactName
  return children.find(entry => typeof entry.provider === 'string' && entry.provider.toLowerCase() === wanted)
}

function childIsLive(entry: DstSubagentProgress): boolean {
  return entry.status === 'running' || entry.status === 'idle'
}

/**
 * The child a lane belongs to, in strict priority order:
 * 1. the `activation` name from the tool result (`meta` first, output fallback), matched
 *    by child path/name/label (ids and legacy provider names also match);
 * 2. call arguments `name`/`agent`, matched the same way;
 * 3. only while the tool call is still open (no result), the newest running child as a
 *    legacy fallback (older DSH/tool compositions and old synthetic tests).
 */
function findSubagentChild(entry: ToolEntry, dst: DstState): DstSubagentProgress | undefined {
  const children = Object.values(dst.subagents ?? {})
  if (children.length === 0) return undefined
  const activation = activationNameFromResult(entry)
  if (activation !== undefined) {
    const match = findChildByToken(children, activation)
    if (match !== undefined) return match
  }
  const args = parseArgs(entry.call.args)
  const tokens: string[] = []
  if (typeof args?.name === 'string' && args.name.trim().length > 0) tokens.push(args.name)
  if (typeof args?.agent === 'string' && args.agent.trim().length > 0) tokens.push(args.agent)
  for (const token of tokens) {
    const match = findChildByToken(children, token)
    if (match !== undefined) return match
  }
  if (entry.result === undefined) {
    const running = children
      .filter(child => child.status === 'running')
      .sort((left, right) => left.startedAt - right.startedAt)
    return running[running.length - 1]
  }
  return undefined
}

// ---- subagent lane grammar (v0.5.4) -------------------------------------------------------------------------------- //

/** Title-Case a word: `explorer` → `Explorer`. */
function titleCaseWord(word: string): string {
  const trimmed = String(word ?? '').trim()
  if (trimmed.length === 0) return ''
  return `${trimmed[0]!.toUpperCase()}${trimmed.slice(1)}`
}

/** The mission fields a `subagent` call carries, as the summary hook reads them. */
function subagentArgs(call: ToolCallItem): { agent: string; mission: string } {
  const args = parseArgs(call.args)
  const pick = (...keys: string[]): string => {
    if (args === undefined) return ''
    for (const key of keys) {
      const value = args[key]
      if (typeof value === 'string' && value.trim().length > 0) return value.replace(/\s+/g, ' ').trim()
    }
    return ''
  }
  return {
    agent: pick('agent', 'name', 'type'),
    mission: pick('description', 'task', 'prompt', 'mission'),
  }
}

/** The lane's role: the agent's name in Title Case, or `Subagent` when the call named none. */
function dstRoleTitle(agent: string): string {
  if (agent.length === 0) return 'Subagent'
  const first = agent.split(/[\s_-]+/).filter(part => part.length > 0).map(titleCaseWord).join(' ')
  return first.length > 0 ? first : 'Subagent'
}

/** Title-Case tool verbs: `Run grep -n retry src`, `Read src/a.ts`, `Grep pattern`. */
const DST_TOOL_VERBS: Record<string, string> = {
  bash: 'Run',
  shell: 'Run',
  command: 'Run',
  read: 'Read',
  read_file: 'Read',
  grep: 'Grep',
  glob: 'Glob',
  list: 'List',
  ls: 'List',
  edit: 'Edit',
  edit_file: 'Edit',
  write: 'Write',
  write_file: 'Write',
  view_image: 'View',
  view: 'View',
  apply_patch: 'Patch',
}

function dstToolVerb(tool: string): string {
  const known = DST_TOOL_VERBS[tool]
  if (known !== undefined) return known
  const words = tool.split(/[\s_-]+/).filter(part => part.length > 0).map(titleCaseWord).join(' ')
  return words.length > 0 ? words : 'Call'
}

/** Whether a child tool call reported a failure (`tool-end` relayed it as failed). */
function dstStepFailed(step: DstSubagentStep): boolean {
  return step.failed === true
}

/**
 * The compact tail of a running child's tool calls, with failed calls pinned (v0.5.4,
 * from stock `flare-code`): the newest `tailCount` calls plus every older call that
 * failed, kept in their original order, so a failure never vanishes behind the elision
 * row once enough successful calls arrive after it. `elided` counts only the calls truly
 * hidden — a kept failed row is not counted as elided.
 */
function pinnedStepTail(steps: readonly DstSubagentStep[], tailCount: number): { shown: DstSubagentStep[]; elided: number } {
  if (steps.length <= tailCount) return { shown: [...steps], elided: 0 }
  const tailStart = steps.length - tailCount
  const shown: DstSubagentStep[] = []
  for (let index = 0; index < steps.length; index += 1) {
    const step = steps[index]!
    if (index >= tailStart || dstStepFailed(step)) shown.push(step)
  }
  return { shown, elided: steps.length - shown.length }
}

/**
 * The subagent header row — the turn's branch connector, bold status glyph, bold Title-Case
 * role, the mission text, then the lane's own status notes (running round/activity, or the
 * finished status and duration).
 *
 * It opens with the FreeHand ` ├─ ` branch and the bold status glyph beside it, so the
 * turn's `│` spine at column 1 runs unbroken through the lane (` ├─ ⠋ Explorer …`) exactly
 * like a main-thread tool group and the Flare worker lanes. The notes and the
 * {@link HEADER_METADATA_GAP}-cell gap before them are reserved BEFORE the mission is cut
 * with `…`, so a shortened mission keeps visible breathing room before its notes and the
 * notes survive a narrow terminal — the row never exceeds `width`.
 */
function dstHeaderSpans(
  glyph: string,
  glyphColor: string,
  role: string,
  mission: string,
  notes: Span[],
  missionColor: string | undefined,
  width: number,
  rail: TurnRail,
): Span[] {
  // The rail's branch arm opens the header on the turn spine, then the bold glyph and role.
  const glyphText = `${glyph} `
  const prefixWidth = rail.branchWidth + cellWidth(glyphText) + cellWidth(role)
  // A mission is always separated from the notes by the full gap; a header with no mission
  // needs only one cell before its notes.
  const gap = notes.length === 0 ? 0 : mission.length === 0 ? 1 : HEADER_METADATA_GAP
  const notesWidth = notes.length === 0 ? 0 : cellWidth(plain(notes)) + gap
  const missionLead = mission.length === 0 ? 0 : 1
  const room = width - prefixWidth - notesWidth - missionLead
  const shown = mission.length === 0 || room < 2 ? '' : fitText(mission, room)
  return clampRow([
    ...rail.branch(),
    { text: glyphText, color: glyphColor, bold: true },
    { text: role, bold: true },
    ...(shown.length === 0 ? [] : [{ text: ` ${shown}`, ...(missionColor === undefined ? {} : { color: missionColor }) }]),
    ...(notes.length === 0 ? [] : [{ text: ' '.repeat(gap) }, ...notes]),
  ], width)
}

/**
 * One child tool call inside the subagent rail:
 * ` │    ✓ Read src/a.ts` / ` │    ⠋ Run grep -n retry src` — bold status glyph, bold
 * Title-Case verb and the accent argument summary. The rail's `│` sits on the turn's own
 * column-1 spine, so the lane never draws a second, shifted bar. A narration step (no tool)
 * stays a quiet `↳ text` row on the same rail. Clamped to the terminal width, so it is
 * always one screen row.
 */
function childStepSpans(step: DstSubagentStep, glyph: string, glyphColor: string, width: number, rail: TurnRail): Span[] {
  const railWidth = rail.subrowWidth
  if (step.tool === undefined) {
    return clampRow([
      ...rail.subrow(),
      { text: `↳ ${fitText(step.text, Math.max(1, width - railWidth - 2))}`, dim: true },
    ], width)
  }
  const verb = dstToolVerb(step.tool)
  const glyphText = `${glyph} `
  const args = step.args ?? ''
  const argsRoom = width - railWidth - cellWidth(glyphText) - cellWidth(verb) - 1
  const shown = args.length === 0 || argsRoom < 2 ? '' : fitText(args, argsRoom)
  return clampRow([
    ...rail.subrow(),
    { text: glyphText, color: glyphColor, bold: true },
    { text: verb, bold: true },
    ...(shown.length === 0 ? [] : [{ text: ` ${shown}`, color: 'accent' }]),
  ], width)
}

/** ` │    … N earlier tool call(s)` — the child calls the compact tail leaves out. */
function laneElisionSpans(count: number, width: number, rail: TurnRail): Span[] {
  return clampRow([
    ...rail.subrow(),
    { text: `… ${count} earlier tool call${count === 1 ? '' : 's'}`, dim: true },
  ], width)
}

/**
 * One `subagent` lane: the turn's branch connector, a bold status glyph, the bold
 * Title-Case agent role and its mission with the lane's own status meta (round and newest
 * activity while running, the status and duration once finished), then the child's tool
 * calls on one thin rail on the turn spine — the newest five by default with a
 * `… N earlier tool call(s)` elision (older failed calls stay pinned), every call once
 * expanded — and the markdown-rendered result when expanded (or a two-line error preview
 * when a folded lane failed).
 */
export function renderSubagentLane(entry: ToolEntry, ctx: LogContext, folds: FoldOverrides): RenderedLine[] | undefined {
  const call = entry.call
  if (!SUBAGENT_LANE_TOOLS.has(call.name)) return undefined
  const { width } = ctx
  const result = entry.result
  const key = call.callId.length > 0 ? call.callId : `subagent-${call.id}`
  const override = folds.tools?.get(key)
  const open = override ?? ctx.expanded
  const out: RenderedLine[] = []
  const rail = railOf(ctx)
  const railWidth = rail.subrowWidth
  const branchWidth = rail.branchWidth
  const dst = dstState({ profileState: ctx.profileState })
  const matched = findSubagentChild(entry, dst)
  const active = matched !== undefined && childIsLive(matched) ? matched : undefined
  const terminal = active === undefined && matched !== undefined && result !== undefined ? matched : undefined
  const running = active !== undefined || result === undefined
  const target: ClickTarget = { kind: 'tool', key, expanded: running ? override ?? true : open }
  const push = (spans: Span[], decor = 0): void => { pushRow(out, spans, decor, width, target) }
  const activeIndex = active === undefined
    ? undefined
    : orderDstSubagents(dst.subagents).find(row => (
      row.entry === active
      || (row.childId === active.childId && row.entry.runId === active.runId)
    ))?.index
  const newestStep = active?.steps[active.steps.length - 1]
  const newest = newestStep ?? (active?.latestText === undefined ? undefined : { text: active.latestText })
  const { agent, mission } = subagentArgs(call)
  const roleSource = agent
    || active?.path || active?.name || active?.label
    || terminal?.path || terminal?.name || terminal?.label
    || ''
  const role = dstRoleTitle(roleSource)
  // The braille frame for this render's clock reading: the header spinner and the in-flight
  // child call's spinner turn together on the tick while a child waits on a tool call
  // (v0.5.4), instead of freezing on the first frame.
  const frame = spinnerFrame(ctx.now)
  if (running) {
    const idle = active?.status === 'idle'
    const statusWord = idle ? 'idle' : 'running'
    const meta: Span[] = [{
      text: `${statusWord}${active === undefined || active.round === 0 ? '' : ` · r${active.round}`}${newest === undefined ? '' : ` · ${fitText(newest.text, 34)}`}`,
      color: idle ? 'dim' : 'accent',
    }]
    // A subtle stable identifier tying a running lane to its `/subagents` row (the same
    // `#n` shown by `/subagents` and accepted by `/subagents cancel #n`). Only present
    // once a live child is matched, so a lane waiting for progress stays uncluttered.
    if (activeIndex !== undefined) meta.push({ text: ` · #${activeIndex}`, dim: true })
    // Live elapsed time since the child started (its own `startedAt`, falling back to when
    // the lane was dispatched), counting up on every tick while the call is in flight.
    const runStart = active !== undefined && active.startedAt > 0
      ? active.startedAt
      : call.startedAt > 0 ? call.startedAt : undefined
    const elapsed = elapsedMillis(ctx.now, runStart) ?? active?.elapsedMs
    if (elapsed !== undefined) meta.push({ text: `  ${formatCallDuration(elapsed)}`, dim: true })
    push(dstHeaderSpans(frame, 'accent', role, mission, meta, 'accent', width, rail), branchWidth)
    // Clicking a running lane folds the child rows away entirely (override === false);
    // otherwise the newest five calls roll by default and ctrl+o or a click shows them all.
    if (override === false) return out
    const steps = active?.steps ?? []
    // Older failed calls stay pinned in the compact tail (v0.5.4); only the calls actually
    // hidden are counted as elided.
    const windowed = open
      ? { shown: steps, elided: 0 }
      : pinnedStepTail(steps, RUNNING_TAIL_CALLS)
    if (windowed.elided > 0) push(laneElisionSpans(windowed.elided, width, rail), railWidth)
    for (let index = 0; index < windowed.shown.length; index += 1) {
      const step = windowed.shown[index]!
      // The child's newest step is the one it is on now (spinner); every earlier one has
      // already been left behind (green tick, or red cross when it reported a failure). A
      // narration step has no tool glyph at all.
      const inFlight = index === windowed.shown.length - 1
        && steps[steps.length - 1] === step
      const stepFailed = dstStepFailed(step)
      const glyph = stepFailed ? CALL_FAIL : inFlight ? frame : CALL_OK
      const glyphColor = stepFailed ? 'err' : inFlight ? 'accent' : 'ok'
      push(childStepSpans(step, glyph, glyphColor, width, rail), railWidth)
    }
    return out
  }
  if (terminal !== undefined) {
    const failed = terminal.status === 'error' || result?.status === 'error'
    const duration = terminal.durationMs ?? terminal.elapsedMs ?? result?.durationMs
    const statusLabel = failed ? 'error' : terminal.status === 'done' ? 'done' : terminal.status
    const meta: Span[] = [{ text: statusLabel, ...(failed ? { color: 'err' } : { dim: true }) }]
    if (duration !== undefined && Number.isFinite(duration) && duration >= 0) {
      meta.push({ text: ` · ${formatCallDuration(duration)}`, dim: true })
    }
    push(dstHeaderSpans(failed ? CALL_FAIL : CALL_OK, failed ? 'err' : 'ok', role, mission, meta, undefined, width, rail), branchWidth)
    const bodyText = terminal.latestText ?? result?.output ?? ''
    if (open) {
      const body = bodyText.replace(/\n+$/, '')
      if (body.trim().length > 0) {
        const lines = markdownLines(body, Math.max(10, width - railWidth))
        const shown: RenderedLine[] = lines.length > BODY_ROW_LIMIT
          ? [...lines.slice(0, BODY_ROW_LIMIT), { spans: [{ text: `… +${lines.length - BODY_ROW_LIMIT} lines`, dim: true }] }]
          : lines
        for (const line of shown) {
          const spans = failed ? line.spans.map(span => ({ ...span, color: 'err' })) : line.spans
          pushRow(out, [...rail.subrow(), ...spans], railWidth, width, target, line.softWrap === true)
        }
      }
      if (result?.diffs !== undefined) {
        for (const line of diffViewLines(result.diffs, width, open, rail)) {
          push(line.spans, line.decor ?? 0)
        }
      }
    } else if (failed) {
      const tail = bodyText.replace(/\n+$/, '').split('\n').map(oneLine).filter(line => line.length > 0).slice(-2)
      for (const line of tail) {
        push(clampRow([...rail.subrow(), { text: fitText(line, Math.max(12, width - railWidth)), color: 'err', dim: true }], width), railWidth)
      }
    }
    return out
  }
  // Legacy fallback: a result with no matching child state (older bridges or synthetic
  // fixtures), rendered exactly from the tool result.
  if (result === undefined) return out
  const failed = result.status === 'error'
  const meta: Span[] = [{ text: statusText(result), ...(failed ? { color: 'err' } : { dim: true }) }]
  push(dstHeaderSpans(failed ? CALL_FAIL : CALL_OK, failed ? 'err' : 'ok', role, mission, meta, undefined, width, rail), branchWidth)
  if (open) {
    const body = result.output.replace(/\n+$/, '')
    if (body.trim().length > 0) {
      const lines = markdownLines(body, Math.max(10, width - railWidth))
      const shown: RenderedLine[] = lines.length > BODY_ROW_LIMIT
        ? [...lines.slice(0, BODY_ROW_LIMIT), { spans: [{ text: `… +${lines.length - BODY_ROW_LIMIT} lines`, dim: true }] }]
        : lines
      for (const line of shown) {
        const spans = failed ? line.spans.map(span => ({ ...span, color: 'err' })) : line.spans
        pushRow(out, [...rail.subrow(), ...spans], railWidth, width, target, line.softWrap === true)
      }
    }
    if (result.diffs !== undefined) {
      for (const line of diffViewLines(result.diffs, width, open, rail)) {
        push(line.spans, line.decor ?? 0)
      }
    }
  } else if (failed) {
    // A folded failure still says why, in two lines, rather than only in the header.
    const tail = result.output.replace(/\n+$/, '').split('\n').map(oneLine).filter(line => line.length > 0).slice(-2)
    for (const line of tail) {
      push(clampRow([...rail.subrow(), { text: fitText(line, Math.max(12, width - railWidth)), color: 'err', dim: true }], width), railWidth)
    }
  }
  return out
}

// ---- footer badges and activity line ------------------------------------------------------------------------------ //

/**
 * Whether a permission preset only narrows what the agent may do (`dim`) or widens it
 * (`warn`): a read-only or plan-ish preset is information, anything else is worth a
 * flag in the footer.
 */
function permissionTone(preset: string): 'warn' | 'dim' {
  return /(default|read|plan|safe|restrict|manual|ask|none)/i.test(preset) ? 'dim' : 'warn'
}

/**
 * The goal part of the footer: round counter while active, the state when paused/blocked.
 * A finished goal (`complete` from the current runner, `completed` or `cleared` from an
 * older log) drops the badge entirely — there is nothing left to watch.
 */
function goalBadge(goal: DstGoal): Span | undefined {
  if (goalIsFinished(goal.status)) return undefined
  if (goal.status === 'paused' || goal.status === 'blocked') {
    return { text: ` · goal (${goal.status})`, color: 'warn' }
  }
  return { text: ` · goal r${goal.roundsStarted}`, color: 'code' }
}

/**
 * The DST badges appended after the footer's core identity spans: plan mode, the active
 * goal, todo progress and a non-default permission preset. Each optional badge has its
 * own width floor, so a narrow terminal degrades to the identity spans alone rather than
 * pushing the footer off the screen.
 */
export function dstFooterBadges(state: SessionState, width: number): Span[] {
  const dst = dstState(state)
  const badges: Span[] = []
  if (dst.planActive) badges.push({ text: ' · PLAN', color: 'accent', bold: true })
  if (dst.goal !== undefined && width >= GOAL_BADGE_MIN_WIDTH) {
    const badge = goalBadge(dst.goal)
    if (badge !== undefined) badges.push(badge)
  }
  if (dst.todos.length > 0 && dst.todosStale !== true && width >= TODO_BADGE_MIN_WIDTH) {
    const done = dst.todos.filter(todo => todo.status === 'completed').length
    const active = dst.todos.some(todo => todo.status === 'in_progress')
    if (done < dst.todos.length || active) {
      badges.push({ text: ` · todos ${done}/${dst.todos.length}`, ...(active ? { color: 'accent' } : { dim: true }) })
    }
  }
  const preset = state.permissionPreset
  if (preset !== undefined && preset.length > 0 && preset !== 'default' && width >= PERM_BADGE_MIN_WIDTH) {
    badges.push({ text: ` · perm ${preset}`, color: permissionTone(preset) })
  }
  return badges
}

/**
 * What the activity line should say while a `subagent` call is the running tool: the
 * newest child tool step when the subagent stream has reported one, else the plain
 * `Running subagent`. Anything else (no live progress, another tool, plan mode while
 * the model writes) answers `undefined`, so the core keeps its own phrase.
 */
export function dstActivityStatus(
  state: SessionState,
  runningTool: ToolCallItem | undefined,
  _nowMs: number,
): ActivityStatus | undefined {
  if (runningTool === undefined || !SUBAGENT_LANE_TOOLS.has(runningTool.name)) return undefined
  const active = findSubagentChild({ call: runningTool }, dstState(state))
  if (active === undefined || active.status !== 'running') return undefined
  const newest = active.steps[active.steps.length - 1]?.text ?? active.latestText
  if (newest === undefined) return { doing: 'Running subagent' }
  const summary = oneLine(newest)
  return { doing: summary.length === 0 ? 'Running subagent' : `Subagent · ${summary}` }
}

// ---- tool argument summaries ------------------------------------------------------------------------------------- //

function firstString(args: Record<string, unknown>, ...keys: string[]): string | undefined {
  for (const key of keys) {
    const value = args[key]
    if (typeof value === 'string') {
      const one = value.replace(/\s+/g, ' ').trim()
      if (one.length > 0) return one
    }
  }
  return undefined
}

/** The DSH-base and web tools whose arguments deserve a short summary. */
export function dstArgSummary(name: string, args: Record<string, unknown>): string | undefined {
  switch (name) {
    case 'web_search':
    case 'firecrawl_search':
      return firstString(args, 'query', 'q')
    case 'web_fetch':
    case 'firecrawl_scrape':
      return firstString(args, 'url', 'uri')
    case 'subagent':
    case 'subagent_fork': {
      const who = firstString(args, 'agent', 'name', 'type')
      const what = firstString(args, 'description', 'task', 'prompt')
      return [who, what].filter((part): part is string => part !== undefined).join(' · ') || undefined
    }
    case 'list_agents':
    case 'list_subagent_models':
      return firstString(args, 'query', 'filter') ?? 'available'
    case 'wait_agent':
    case 'interrupt_agent':
    case 'send_message':
      return firstString(args, 'agent', 'target', 'runId', 'id')
    case 'todo_write': {
      const todos = args.todos
      if (Array.isArray(todos)) return `${todos.length} item${todos.length === 1 ? '' : 's'}`
      return firstString(args, 'todos', 'content')
    }
    case 'exit_plan_mode': {
      const plan = typeof args.plan === 'string' ? args.plan.replace(/\s+/g, ' ').trim() : ''
      if (plan.length === 0) return undefined
      return plan.length > 60 ? `${plan.slice(0, 59)}…` : plan
    }
    case 'create_goal':
    case 'update_goal':
      return firstString(args, 'objective', 'goal', 'operation', 'action', 'status')
    case 'get_goal':
      return undefined
    case 'job_output':
    case 'job_kill':
      return firstString(args, 'jobId', 'job_id', 'id', 'signal')
    case 'job_list':
      return firstString(args, 'status', 'filter') ?? 'jobs'
    case 'skill':
      return firstString(args, 'skill', 'name')
    default:
      return timelineArgSummary(name, args)
  }
}
