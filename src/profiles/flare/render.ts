/**
 * Transcript rendering for the Flare profile: worker lanes (scout/audit/modify),
 * worker result bodies, `/btw` cards and worker status helpers.
 *
 * Moved out of `src/ui/lines.ts`; the shared drawing primitives (spans, wrapping,
 * gutters, headers, diffs) stay in `src/ui/lines.ts` and are composed here.
 */
import {
  cellWidth, clampRow, diffViewLines, fitText, gutter, headerSpans, markdownLines, mergeSpans, reasoningTitle,
  statusText, toolDisplayName, unifiedDiffLines, wrapParagraphs, wrapSpans,
  type ClickTarget, type FoldOverrides, type LogContext, type RenderedLine, type Span,
} from '../../ui/lines.js'
import { BRANCH, INDENT } from '../../ui/theme.js'
import type { Item, WorkerActivity, WorkerProgress } from '../../ui/controller.js'
import type { ToolEntry, ToolResultItem } from '../types.js'
import { flareToolArgSummary, flareWorkerResult, type FlareWorkerResult } from './tools.js'

interface FlareResultStyle {
  /** Gutter printed on every row (worker lanes indent by a branch, `/btw` cards by a pipe). */
  indent?: string
  /** Dim the body (worker lanes) or print it in the terminal's normal color (`/btw` cards). */
  dim?: boolean
}

/** The body of one Flare worker result: summary, pins, image pins, files, conflicts, diff. */
export function flareResultLines(flare: FlareWorkerResult, width: number, failed: boolean, target?: ClickTarget, style: FlareResultStyle = {}): RenderedLine[] {
  const indent = style.indent ?? INDENT
  const dim = style.dim ?? true
  const quiet: { dim?: boolean } = dim ? { dim: true } : {}
  const out: RenderedLine[] = []
  const indentWidth = cellWidth(indent)
  const push = (spans: Span[]): void => {
    out.push({ spans: mergeSpans(spans), decor: indentWidth, ...(target === undefined ? {} : { click: target }) })
  }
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

/** Status text for a worker tool result: merge-conflict / worker-failed instead of a bare duration. */
export function statusTextFor(result: ToolResultItem, flare: FlareWorkerResult | undefined): string {
  if (result.status === 'ok' && flare?.success === false) {
    return flare.conflicts.length > 0 ? 'merge conflicts' : 'worker failed'
  }
  return statusText(result)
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

/**
 * One rolled tool call as a single line in the main-thread tool-call format: the
 * lane's indent plus the branch arm, then the bold tool name with its fitted
 * argument summary (or the coloured `$ ` prefix the main thread gives bash). The
 * row is clamped to the terminal width, so it is one line at every width.
 */
function workerActivitySpans(entry: WorkerActivity, width: number): Span[] {
  const gutterWidth = cellWidth(INDENT) + cellWidth(BRANCH)
  const room = Math.max(8, width - gutterWidth)
  if (entry.tool !== undefined) {
    return clampRow([
      { text: INDENT, color: 'rule' },
      { text: BRANCH, color: 'rule' },
      ...headerSpans(workerToolDisplayName(entry.tool), entry.args ?? '', room, undefined, flareToolArgSummary),
    ], width)
  }
  return clampRow([{ text: INDENT, color: 'rule' }, { text: `↳ ${fitText(entry.text, room)}`, dim: true }], width)
}

/** The lane's gutter for a reserved (empty) row: keeps the vertical rule continuous. */
const LANE_GUTTER = ' │'

/** One Flare worker lane: header (round + newest activity), rolling tool rows, and the result body. */
export function workerLaneLines(entry: ToolEntry, ctx: LogContext, folds: FoldOverrides): RenderedLine[] {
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
  const push = (spans: Span[], decor = 0): void => {
    out.push({ spans: mergeSpans(spans), click: target, ...(decor > 0 ? { decor } : {}) })
  }
  /** The lane's body gutter (` │    `): decoration, not text. */
  const BODY_GUTTER = ' │    '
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
  push(clampRow([{ text: BRANCH, color: 'rule' }, ...headerSpans(call.name, call.args, width, meta, flareToolArgSummary)], width), cellWidth(BRANCH))
  if (running) {
    // Clicking a running lane folds the rolling view away entirely (override === false);
    // otherwise it rolls by default and shows more rows once expanded.
    if (override === false) return out
    // Fixed-height window of one row per tool call: the window always occupies its full
    // row count, padded with empty gutter rows, so a running lane keeps the same height
    // as calls arrive (the viewport never jumps).
    const rollCount = open ? LANE_ROLL_ROWS_EXPANDED : LANE_ROLL_ROWS
    const shown = workerActivityRows(progress).slice(-rollCount)
    for (let i = shown.length; i < rollCount; i += 1) push([{ text: LANE_GUTTER, color: 'rule' }], cellWidth(LANE_GUTTER))
    for (const row of shown) {
      // The lane row is a gutter plus a tool call: the gutter is decoration, the call is text.
      const decor = cellWidth(INDENT) + (row.tool !== undefined ? cellWidth(BRANCH) : 2)
      push(workerActivitySpans(row, width), decor)
    }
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
        push([{ text: BODY_GUTTER, color: 'rule' }, { text: line, ...(failed ? { color: 'err' } : { dim: true }) }], cellWidth(BODY_GUTTER))
      }
    }
  } else if (failed) {
    if (flare !== undefined) {
      for (const line of markdownLines(flare.summary, Math.max(10, width - 8)).slice(0, 2)) {
        push([{ text: BODY_GUTTER, color: 'rule' }, ...line.spans.map(span => ({ ...span, color: 'err' }))], cellWidth(BODY_GUTTER))
      }
    } else {
      const tail = result.output.replace(/\n+$/, '').split('\n').filter(line => line.trim().length > 0).slice(-2)
      for (const line of tail) {
        push([{ text: BODY_GUTTER, color: 'rule' }, { text: fitText(line, Math.max(12, width - 8)), color: 'err', dim: true }], cellWidth(BODY_GUTTER))
      }
    }
  }
  return out
}

/** The `/btw` card's body gutter: a pipe on every row, so the indented block reads as one column. */
const BTW_GUTTER = ' │ '

/** One `/btw` card: header (question + status), live steps/shell output, or the answer body. */
export function btwLines(item: Extract<Item, { kind: 'btw' }>, width: number): RenderedLine[] {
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
        out.push({ spans: mergeSpans([{ text: BTW_GUTTER, color: 'rule' }, ...line.spans]), decor: cellWidth(BTW_GUTTER) })
      }
    }
  }
  return out
}
