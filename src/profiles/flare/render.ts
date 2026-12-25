/**
 * Transcript rendering for the Flare profile: worker lanes (scout/audit/modify),
 * worker result bodies, `/btw` cards and worker status helpers.
 *
 * Moved out of `src/ui/lines.ts`; the shared drawing primitives (spans, wrapping,
 * gutters, headers, diffs) stay in `src/ui/lines.ts` and are composed here.
 */
import { FOOTER_SPINNER } from '../../ui/chrome.js'
import { diffViewLines, headerSpans, statusText, unifiedDiffLines } from '../../ui/lines.js'
import { markdownLines } from '../../ui/markdown.js'
import {
  cellWidth, clampRow, fitText, gutter, mergeSpans, plain, reasoningTitle, sanitizeRow, wrapParagraphs,
  type ClickTarget, type FoldOverrides, type RenderedLine, type Span,
} from '../../ui/text.js'
import { BRANCH, INDENT } from '../../ui/theme.js'
import type { Item, WorkerActivity, WorkerProgress } from '../../core/session.js'
import type { LogContext, ToolEntry, ToolResultItem } from '../types.js'
import { flareWorkerRecordFor, type FlareWorkerRecord, type FlareWorkerStep } from './state.js'
import { flareToolArgSummary, flareWorkerResult, type FlarePin, type FlareWorkerResult } from './tools.js'

interface FlareResultStyle {
  /** Gutter printed on every row (worker lanes indent by a branch, `/btw` cards by a pipe). */
  indent?: string
  /** Dim the body (worker lanes) or print it in the terminal's normal color (`/btw` cards). */
  dim?: boolean
  /**
   * Make the pin block collapsible: the caller passes the fold state and the click
   * target, so `/btw` cards start folded and expand on click or ctrl+o. Omitted,
   * pins always render expanded (worker lanes).
   */
  pinsFold?: { open: boolean; target: ClickTarget }
}

/** Compact `path:a-b, c-d` pin locations for the folded pins summary row. */
function pinLocations(pins: FlarePin[]): string {
  const order: string[] = []
  const ranges = new Map<string, string[]>()
  for (const pin of pins) {
    if (pin.path === undefined) { order.push(pin.header); continue }
    let list = ranges.get(pin.path)
    if (list === undefined) { list = []; ranges.set(pin.path, list); order.push(pin.path) }
    if (pin.start !== undefined && pin.end !== undefined) list.push(`${pin.start}-${pin.end}`)
  }
  return order
    .map(entry => {
      const list = ranges.get(entry)
      return list === undefined || list.length === 0 ? entry : `${entry}:${list.join(', ')}`
    })
    .join(', ')
}

/** The pin block's counts: `2 pins, 1 image, 3 dropped` (parts with no entries are omitted). */
function pinCounts(flare: FlareWorkerResult): string[] {
  const counts: string[] = []
  if (flare.pins.length > 0) counts.push(`${flare.pins.length} ${flare.pins.length === 1 ? 'pin' : 'pins'}`)
  if (flare.imagePins.length > 0) counts.push(`${flare.imagePins.length} ${flare.imagePins.length === 1 ? 'image' : 'images'}`)
  if (flare.droppedPins > 0) counts.push(`${flare.droppedPins} dropped`)
  return counts
}

/**
 * The body of one Flare worker result: summary, pins, image pins, files, conflicts,
 * diff. Every returned row is a single screen row: no row carries a `\n` and no row
 * is wider than `width` cells, because the fullscreen viewport paints one rendered
 * row per screen row and a row that wraps in Ink garbles every row above it.
 */
export function flareResultLines(flare: FlareWorkerResult, width: number, failed: boolean, target?: ClickTarget, style: FlareResultStyle = {}): RenderedLine[] {
  const indent = style.indent ?? INDENT
  const dim = style.dim ?? true
  const quiet: { dim?: boolean } = dim ? { dim: true } : {}
  const out: RenderedLine[] = []
  const indentWidth = cellWidth(indent)
  const push = (spans: Span[], click: ClickTarget | undefined = target, softWrap = false): void => {
    out.push({
      spans: mergeSpans(spans),
      decor: indentWidth,
      ...(click === undefined ? {} : { click }),
      ...(softWrap ? { softWrap: true } : {}),
    })
  }
  const bodyWidth = Math.max(4, width - indentWidth)
  /** Wrap a row to the room left by the gutter and `prefix`, then gutter every wrapped row. */
  const pushWrapped = (body: Span[], prefix = '', click: ClickTarget | undefined = target): void => {
    const prefixWidth = cellWidth(prefix)
    const room = Math.max(4, width - indentWidth - prefixWidth)
    const lead: Span[] = prefix.length === 0 ? [] : [{ text: prefix }]
    for (const row of wrapParagraphs(body, room)) {
      push([{ text: indent, color: 'rule' }, ...lead.map(span => ({ ...span })), ...row.spans], click, row.softWrap === true)
    }
  }
  for (const line of markdownLines(flare.summary, bodyWidth)) {
    const styled = line.spans.map(span => failed ? { ...span, color: 'err' } : { ...span, ...quiet })
    push([{ text: indent, color: 'rule' }, ...styled], target, line.softWrap === true)
  }
  const pinsFold = style.pinsFold
  const hasPinBlock = flare.pins.length > 0 || flare.droppedPins > 0 || flare.imagePins.length > 0
  if (hasPinBlock) {
    // A foldable pin block is one click target: the toggle row and every row it reveals.
    const pinClick = pinsFold === undefined ? target : pinsFold.target
    if (pinsFold !== undefined && !pinsFold.open) {
      // Folded: one compact summary row, so `/btw` keeps the answer on screen and the
      // raw verbatim snippets stay one click (or ctrl+o) away.
      const locations = pinLocations(flare.pins)
      pushWrapped([
        { text: '▸ ', color: 'accent', ...quiet },
        { text: pinCounts(flare).join(', '), ...quiet },
        ...(locations.length === 0 ? [] : [{ text: ` · ${locations}`, ...quiet }]),
        { text: ' (click to expand)', dim: true },
      ], '', pinsFold.target)
    } else {
      if (pinsFold !== undefined) {
        pushWrapped([
          { text: '▾ ', color: 'accent', ...quiet },
          { text: pinCounts(flare).join(', '), bold: true, ...quiet },
          { text: ' (click to fold)', dim: true },
        ], '', pinsFold.target)
      } else if (flare.pins.length > 0 || flare.droppedPins > 0) {
        const dropped = flare.droppedPins > 0 ? `, ${flare.droppedPins} dropped` : ''
        pushWrapped([{ text: `Pins (${flare.pins.length}${dropped})`, bold: true, ...quiet }])
      }
      for (const pin of flare.pins) {
        pushWrapped([{ text: pin.header, color: 'accent', ...quiet }], '  ', pinClick)
        // `wrapParagraphs`, not `wrapSpans`: a pin snippet is multi-line verbatim text,
        // and an embedded `\n` inside one rendered row overflows the viewport. Behind a
        // fold toggle the snippet is dimmed, so the answer above stays the card's voice.
        const snippet: Span = pinsFold === undefined ? { text: pin.snippet, ...quiet } : { text: pin.snippet, dim: true }
        for (const row of wrapParagraphs([snippet], Math.max(4, width - indentWidth - 2))) {
          push([{ text: indent, color: 'rule' }, { text: '  ' }, ...row.spans], pinClick, row.softWrap === true)
        }
      }
      if (flare.imagePins.length > 0) {
        // With a fold toggle the counts row already names the images.
        if (pinsFold === undefined) pushWrapped([{ text: `Image pins (${flare.imagePins.length})`, bold: true, ...quiet }])
        for (const image of flare.imagePins) pushWrapped([{ text: image, ...quiet }], '  ', pinClick)
      }
    }
  }
  if (flare.files.length > 0) {
    const names = flare.files.map(file => file.path).join(', ')
    pushWrapped([{ text: `Changed files (${flare.files.length}, +${flare.added} −${flare.removed}): ${names}`, bold: true, ...quiet }])
  }
  if (flare.conflicts.length > 0) {
    const names = flare.conflicts.map(conflict => conflict.path).join(', ')
    pushWrapped([{ text: `Conflicts (${flare.conflicts.length}): ${names}`, bold: true, color: 'err' }])
    for (const conflict of flare.conflicts) {
      pushWrapped([{ text: `${conflict.path} — ${conflict.reason}`, color: 'err' }], '  ')
      if (conflict.candidates.length > 0) {
        pushWrapped([{ text: `candidates: ${conflict.candidates.join(', ')}`, ...quiet }], '  ')
      }
    }
  }
  // Conflicts owned by another modify worker in the batch: this worker's own change
  // applied, so the lane is not failed — but the conflicted file and its owner are
  // named here (the batch notice carries the same attribution in the transcript).
  if (flare.siblingConflicts.length > 0) {
    const names = flare.siblingConflicts.map(conflict => conflict.path).join(', ')
    pushWrapped([{ text: `Sibling conflicts (${flare.siblingConflicts.length}): ${names}`, bold: true, color: 'warn' }])
    for (const conflict of flare.siblingConflicts) {
      const owner = conflict.owner === undefined ? '' : ` (owner: ${conflict.owner})`
      pushWrapped([{ text: `${conflict.path} — ${conflict.reason}${owner}`, color: 'warn' }], '  ')
      if (conflict.candidates.length > 0) {
        pushWrapped([{ text: `candidates: ${conflict.candidates.join(', ')}`, ...quiet }], '  ')
      }
    }
  }
  if (flare.diff !== undefined) {
    out.push(...unifiedDiffLines(flare.diff, width, target))
  } else if (flare.noChanges) {
    pushWrapped([{ text: 'No repository changes', ...quiet }])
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
/**
 * Reasoning rows shown under an expanded running lane's `Thinking…` header: the newest
 * wrapped lines of the worker's trailing reasoning window, so the preview stays a short
 * tail instead of pushing the transcript around as the model thinks.
 */
export const MAX_WORKER_THINKING_TAIL_LINES = 3
/** Round counters are bookkeeping, not activity: the lane header already carries `rN`. */
const ROUND_STEP = /^round \d+$/
/** The flare worker catalog's tool names: a step starting with one is a tool call. */
const WORKER_STEP_TOOLS = new Set(['shell', 'read', 'grep', 'edit', 'write', 'view_image', 'finish'])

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
  return tool === 'shell' ? 'bash' : tool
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
/** The lane's body gutter (` │    `): decoration, not text. */
const BODY_GUTTER = ' │    '
/**
 * The lane's Thinking row: a fixed spinner frame (the lane renderer has no clock, and a
 * deterministic frame keeps a repaint from flickering) and the rail a wrapped reasoning
 * line hangs behind — indented to where a tool call's text starts.
 */
const THINKING_SPINNER = FOOTER_SPINNER[0] ?? '⠋'
const THINKING_RAIL = '  │ '

/**
 * The status label of a finished lane. A persisted record knows how the run really
 * ended — a capped worker that still applied its edits, a loop-guard stop, a cancel —
 * where a bare tool result only carries a duration or `worker failed`.
 */
function laneStatusSpans(
  result: ToolResultItem,
  flare: FlareWorkerResult | undefined,
  record: FlareWorkerRecord | undefined,
  failed: boolean,
): Span[] {
  if (record !== undefined) {
    if ((flare?.conflicts.length ?? 0) > 0 || (record.conflicts?.length ?? 0) > 0) {
      return [{ text: 'merge conflicts', color: 'err' }]
    }
    if (record.outcome === 'round-limit') {
      // Partial edits that reached the repository are worth a warning; a cap that got
      // nothing out is an error.
      const applied = (flare?.files.length ?? 0) > 0 || record.filesChanged !== undefined
      return [{ text: 'round limit', ...(applied ? { color: 'warn' } : { color: 'err' }) }]
    }
    if (record.outcome === 'loop-detected') return [{ text: 'loop detected', color: 'err' }]
    if (record.outcome === 'cancelled') return [{ text: 'cancelled', dim: true }]
  }
  const label = statusTextFor(result, flare)
  if (label.length === 0) return []
  return [{ text: label, ...(failed ? { color: 'err' } : { dim: true }) }]
}

/** The record's round counter: `r5`, or `r128/128` when the run was capped. */
function laneRoundLabel(record: FlareWorkerRecord): string | undefined {
  if (record.rounds <= 0) return undefined
  if (record.outcome === 'round-limit' && record.maxRounds !== undefined) return `r${record.rounds}/${record.maxRounds}`
  return `r${record.rounds}`
}

/**
 * The header segments a finished lane takes from its record: the round count, plus the
 * duration when the transcript has none (a resumed session replays the tool result
 * without the timing it originally carried).
 */
function laneMetaSpans(
  result: ToolResultItem,
  flare: FlareWorkerResult | undefined,
  record: FlareWorkerRecord,
  failed: boolean,
): Span[] {
  const segments: Span[][] = []
  const status = laneStatusSpans(result, flare, record, failed)
  if (status.length > 0) segments.push(status)
  const rounds = laneRoundLabel(record)
  if (rounds !== undefined) segments.push([{ text: rounds, dim: true }])
  if (result.durationMs === undefined && record.durationMs > 0) {
    segments.push([{ text: `${(record.durationMs / 1000).toFixed(1)}s`, dim: true }])
  }
  const out: Span[] = []
  for (const [index, segment] of segments.entries()) {
    if (index > 0) out.push({ text: ' · ', dim: true })
    out.push(...segment)
  }
  return out
}

/** One recorded worker step in the main-thread tool-call format the live lane uses. */
function traceStepSpans(step: FlareWorkerStep, room: number): Span[] {
  const round: Span = { text: `r${step.round} `, dim: true }
  if (step.kind === 'tool') {
    return [
      round,
      ...headerSpans(
        workerToolDisplayName(step.tool),
        step.summary ?? '',
        Math.max(8, room - cellWidth(round.text)),
        undefined,
        flareToolArgSummary,
      ),
    ]
  }
  return [round, { text: `nudge: ${step.message}`, color: 'warn' }]
}

/**
 * The trace a finished worker left in the session log: its recorded steps, and — when
 * the result body does not already say it — why it stopped. Every row is one screen
 * row (gutter is decoration, text is clamped to the terminal width, nothing carries a
 * newline), so the fullscreen viewport never overflows.
 */
function pushWorkerTrace(
  record: FlareWorkerRecord,
  flare: FlareWorkerResult | undefined,
  width: number,
  push: (spans: Span[], decor?: number) => void,
): void {
  if (record.steps.length === 0 && record.stepsDropped === undefined && record.reason === undefined) return
  const gutter = BODY_GUTTER
  const gutterWidth = cellWidth(gutter)
  const room = Math.max(8, width - gutterWidth)
  const row = (spans: Span[]): void => {
    push(clampRow([{ text: gutter, color: 'rule' }, ...spans], width), gutterWidth)
  }
  const details: string[] = []
  if (record.steps.length > 0) details.push(`${record.steps.length} ${record.steps.length === 1 ? 'step' : 'steps'}`)
  if (record.stepsDropped !== undefined && record.stepsDropped > 0) details.push(`+${record.stepsDropped} earlier dropped`)
  const rounds = laneRoundLabel(record)
  if (rounds !== undefined) details.push(rounds)
  row([
    { text: 'Trace', bold: true },
    ...(details.length === 0 ? [] : [{ text: ` (${details.join(' · ')})`, dim: true }]),
  ])
  if (record.outcome !== 'succeeded' && record.reason !== undefined && record.reason.length > 0) {
    // The summary above already names the failure for most outcomes; only a reason it
    // does not carry (a loop-guard detection, a cancel, a cap) is worth its own row.
    if (!(flare?.summary ?? '').includes(record.reason)) {
      const color = record.outcome === 'cancelled' ? undefined : record.outcome === 'round-limit' ? 'warn' : 'err'
      const reasonSpan: Span = {
        text: `reason: ${record.reason}`,
        ...(color === undefined ? { dim: true } : { color }),
      }
      for (const line of wrapParagraphs([reasonSpan], room)) row(line.spans)
    }
  }
  for (const step of record.steps) row(traceStepSpans(step, room))
}

/** One Flare worker lane: header (round + newest activity), rolling tool rows, and the result body. */
export function workerLaneLines(entry: ToolEntry, ctx: LogContext, folds: FoldOverrides): RenderedLine[] {
  const { width } = ctx
  const call = entry.call
  const result = entry.result
  const progress = entry.progress
  const running = result === undefined
  const flare = result === undefined ? undefined : flareWorkerResult(call.name, result.output)
  const failed = result !== undefined && (result.status === 'error' || flare?.success === false)
  // The record this run left in the session log (a finished lane only): it carries the
  // outcome, the round count and the trace that a bare tool result never had.
  const record = call.callId.length > 0 ? flareWorkerRecordFor(ctx.profileState, call.callId) : undefined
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
  /**
   * A row that already went through `sanitizeRow` (the paint gate): the model's own
   * reasoning text can carry control sequences or a cluster too wide for the row, and a
   * row that skipped the gate could paint across two screen rows.
   */
  const pushSafe = (spans: Span[], decor = 0): void => {
    const line: RenderedLine = { spans: mergeSpans(spans), click: target, ...(decor > 0 ? { decor } : {}) }
    out.push(sanitizeRow(line, width))
  }
  /**
   * The live thinking preview of a running worker, emitted after the rolling tool-row
   * window so the window's clamp can never elide it. Collapsed thinking is one muted
   * spinner row inside the lane gutter; expanded thinking (ctrl+o or `/thinking full`)
   * adds the newest wrapped lines of the worker's trailing 512-code-point reasoning tail
   * behind a dim rail. A worker that is not thinking right now — the phase ends on a tool
   * call, a tool result, a finish or a cancel — contributes no rows at all.
   */
  const pushThinking = (): void => {
    if (ctx.thinking === 'off') return
    if (progress === undefined || progress.thinking !== true) return
    pushSafe(clampRow([
      { text: BODY_GUTTER, color: 'rule' },
      { text: `${THINKING_SPINNER} Thinking…`, color: 'accent', italic: true },
    ], width), cellWidth(BODY_GUTTER))
    if (ctx.thinking !== 'full') return
    const tail = (progress.reasoningTail ?? '').trim()
    if (tail.length === 0) return
    const railWidth = cellWidth(BODY_GUTTER) + cellWidth(THINKING_RAIL)
    // Wrap inside the rail with four cells of slack, then clamp: at a very narrow width
    // the wrap minimum (`12`) can exceed the room left, and the clamp is what keeps the
    // row one screen row wide.
    const wrapped = wrapParagraphs([{ text: tail }], Math.max(12, Math.max(0, width - railWidth) - 4))
    for (const line of wrapped.slice(-MAX_WORKER_THINKING_TAIL_LINES)) {
      pushSafe(clampRow([
        { text: BODY_GUTTER, color: 'rule' },
        { text: THINKING_RAIL, color: 'rule', dim: true },
        ...line.spans.map(span => ({ ...span, dim: true, italic: true })),
      ], width), railWidth)
    }
  }
  // The header names the round and the newest activity, never a `round N` counter.
  const newestActivity = running ? workerActivityRows(progress).at(-1)?.text : undefined
  const meta: Span[] = running
    ? [{
        text: `running${progress !== undefined && progress.round > 0 ? ` · r${progress.round}` : ''}${newestActivity !== undefined && newestActivity.length > 0 ? ` · ${fitText(newestActivity, 34)}` : ''}`,
        color: 'accent',
      }]
    : record === undefined
      ? [{ text: statusTextFor(result, flare), ...(failed ? { color: 'err' } : { dim: true }) }]
      : laneMetaSpans(result, flare, record, failed)
  if (!running && flare !== undefined) {
    if (flare.added > 0) meta.push({ text: ` +${flare.added}`, color: 'ok' })
    if (flare.removed > 0) meta.push({ text: ` −${flare.removed}`, color: 'err' })
  }
  push(clampRow([{ text: BRANCH, color: 'rule' }, ...headerSpans(call.name, call.args, width, meta, flareToolArgSummary)], width), cellWidth(BRANCH))
  if (running) {
    // Clicking a running lane folds the rolling view away entirely (override === false);
    // otherwise it rolls by default and shows more rows once expanded.
    if (override === false) {
      // Folding the roll window away never hides live thinking: it is not a tool row.
      pushThinking()
      return out
    }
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
    // The live thinking preview follows the roll window, outside its row clamp.
    pushThinking()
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
        // A raw (non-envelope) worker failure can be any line length: wrap it behind the
        // body gutter instead of emitting a row wider than the terminal.
        for (const row of gutter(
          [{ text: BODY_GUTTER, color: 'rule' }],
          [{ text: line, ...(failed ? { color: 'err' } : { dim: true }) }],
          width,
        )) {
          push(row.spans, row.decor ?? cellWidth(BODY_GUTTER))
        }
      }
    }
    // The trace the run left in the session log follows the result body.
    if (record !== undefined) pushWorkerTrace(record, flare, width, push)
  } else if (failed) {
    if (flare !== undefined) {
      for (const line of markdownLines(flare.summary, Math.max(10, width - 8)).slice(0, 2)) {
        push(clampRow([{ text: BODY_GUTTER, color: 'rule' }, ...line.spans.map(span => ({ ...span, color: 'err' }))], width), cellWidth(BODY_GUTTER))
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

/**
 * The `/btw` card's frame: indented to column 4 so a side answer reads apart from
 * the main transcript. Inside an agent turn the leading four columns carry the
 * main thread's ` │  ` rail so the turn's vertical flow stays unbroken; when idle
 * they are four plain spaces (`    `). Either way every frame glyph and leading
 * column is decoration (`decor`), so drag-select copies the card's text alone.
 */
const BTW_LEAD_IDLE = '    '
const BTW_LEAD_TURN = ' │  '
const BTW_TAG = '▾ ◇ btw · '
const BTW_TAG_BARE = '▾ ◇ btw'

/** How many live steps / shell lines a running `/btw` card shows. */
const BTW_ROLL_ROWS = 3

/** One `/btw` card: framed question header, live steps or answer body, and a status footer. */
export function btwLines(
  item: Extract<Item, { kind: 'btw' }>,
  width: number,
  folds?: FoldOverrides,
  expanded = false,
  inTurn = false,
): RenderedLine[] {
  const lead = inTurn ? BTW_LEAD_TURN : BTW_LEAD_IDLE
  const btwGutter = `${lead}│  `
  const btwTop = `${lead}╭─ `
  const btwCont = `${lead}│    `
  const btwClose = `${lead}╰─ `
  const btwSpacer = `${lead}│`
  const btwFold = `${lead}─ `
  const out: RenderedLine[] = []
  const gutterWidth = cellWidth(btwGutter)
  const failed = item.status === 'error'
  // The whole card folds behind its own click target, keyed apart from the pins toggle
  // (`item.btwId`) so folding the card and folding its pins stay independent.
  const cardKey = `btw-card:${item.btwId}`
  const cardOpen = folds?.tools?.get(cardKey) ?? true
  const cardTarget: ClickTarget = { kind: 'tool', key: cardKey, expanded: cardOpen }
  const question = item.question.trim()
  const elapsed = item.durationMs === undefined ? '' : ` · ${(item.durationMs / 1000).toFixed(1)}s`
  /** The card's status phrase: `✓ done · 3.2s`, `running`, `cancelling`, `cancelled · 1.2s`, `failed · 1.2s`. */
  const statusSpans = (): Span[] => {
    if (item.status === 'running') return [{ text: 'running', color: 'accent' }]
    if (item.status === 'cancelling') return [{ text: 'cancelling', dim: true }]
    if (item.status === 'cancelled') return [{ text: `cancelled${elapsed}`, dim: true }]
    if (failed) return [{ text: `failed${elapsed}`, color: 'err' }]
    return [
      { text: '✓ ', color: 'ok' },
      { text: 'done', color: 'ok' },
      ...(elapsed.length === 0 ? [] : [{ text: elapsed, dim: true }]),
    ]
  }
  /** Clip to the terminal width while keeping every span's styling. */
  const clipSpans = (spans: Span[], limit: number): Span[] => {
    const clipped: Span[] = []
    let used = 0
    for (const span of spans) {
      let text = ''
      for (const ch of span.text) {
        const cells = cellWidth(ch)
        if (used + cells > limit) break
        text += ch
        used += cells
      }
      if (text.length > 0) clipped.push({ ...span, text })
    }
    return clipped
  }

  // ---- folded: one compact clickable row, so a folded card still names its question ---- //
  if (!cardOpen) {
    const tagSpans: Span[] = [{ text: btwFold, color: 'rule' }, { text: '▸ ', color: 'accent' }, { text: '◇ btw', color: 'accent', bold: true }]
    const status = statusSpans()
    // The status outranks the question: a long question shortens to `…` instead of pushing it off.
    const frameWidth = cellWidth(plain(tagSpans)) + 3 + cellWidth(plain(status))
    const questionRoom = width - frameWidth - 3
    const spans: Span[] = [...tagSpans]
    if (question.length > 0 && questionRoom > 1) {
      spans.push({ text: ' · ', color: 'rule' }, { text: fitText(question, questionRoom), bold: true })
    }
    spans.push({ text: ' · ', color: 'rule' }, ...status)
    return [{
      spans: clipSpans(mergeSpans(spans), width),
      decor: Math.min(cellWidth(btwFold), width),
      click: cardTarget,
    }]
  }

  /** One body row behind the card's pipe gutter, wrapped to the terminal width. */
  const pushBody = (body: Span[]): void => {
    for (const row of wrapParagraphs(body, Math.max(4, width - gutterWidth))) {
      out.push({
        spans: mergeSpans([{ text: btwGutter, color: 'rule' }, ...row.spans]),
        decor: gutterWidth,
        ...(row.softWrap === true ? { softWrap: true } : {}),
      })
    }
  }
  /** A frame row: never wider than the terminal, its leading glyph/pipe column decoration. */
  const pushFrame = (spans: Span[], decor: number, opts: { click?: ClickTarget; softWrap?: boolean } = {}): void => {
    const merged = mergeSpans(spans)
    out.push({
      spans: cellWidth(plain(merged)) <= width ? merged : [{ text: fitText(plain(merged), Math.max(4, width)) }],
      decor: Math.min(decor, width),
      ...(opts.click === undefined ? {} : { click: opts.click }),
      ...(opts.softWrap === true ? { softWrap: true } : {}),
    })
  }
  // ---- header: `    ╭─ ▾ ◇ btw · <question>` (or ` │  ╭─ ...` inside a turn) ---- //
  const hasQuestion = question.length > 0
  const tag = hasQuestion ? BTW_TAG : BTW_TAG_BARE
  const headRoom = Math.max(4, width - cellWidth(btwTop) - cellWidth(tag))
  wrapParagraphs([{ text: item.question, bold: true }], headRoom).forEach((row, index) => {
    if (index === 0) {
      pushFrame([{ text: btwTop, color: 'rule' }, { text: tag, color: 'accent', bold: true }, ...row.spans], cellWidth(btwTop), { click: cardTarget })
    } else {
      pushFrame([{ text: btwCont, color: 'rule' }, ...row.spans], cellWidth(btwCont), { click: cardTarget, softWrap: row.softWrap === true })
    }
  })

  // ---- footer: the card's status, with the elapsed time once the card settled ---- //
  const emitFooter = (): void => {
    if (item.status === 'running') {
      pushFrame([{ text: btwClose, color: 'rule' }, ...statusSpans(), { text: ' · esc to cancel', dim: true }], cellWidth(btwClose), { click: cardTarget })
    } else {
      pushFrame([{ text: btwClose, color: 'rule' }, ...statusSpans()], cellWidth(btwClose), { click: cardTarget })
    }
  }

  // Still ours while the cancel is in flight: keep the live steps and shell output,
  // without the `round N` bookkeeping — the activity line already carries the round.
  if (item.status === 'running' || item.status === 'cancelling') {
    const steps = item.steps.filter(step => !ROUND_STEP.test(step)).slice(-BTW_ROLL_ROWS)
    for (const step of steps) pushBody([{ text: `↳ ${step}` }])
    for (const line of (item.shellOutput ?? []).slice(-BTW_ROLL_ROWS)) pushBody([{ text: `$ ${line}`, color: 'code' }])
    emitFooter()
    return out
  }

  // ---- settled: the answer in the normal color, with the pins folded by default ---- //
  const output = (item.output ?? '').replace(/\n+$/, '')
  const flare = output.length > 0 ? flareWorkerResult('scout', output) : undefined
  if (flare !== undefined || output.length > 0) {
    // A breathing row between the header and the body: the answer is the card's content.
    out.push({ spans: [{ text: btwSpacer, color: 'rule' }], decor: cellWidth(btwSpacer) })
  }
  if (flare !== undefined) {
    const pinsOpen = folds?.tools?.get(item.btwId) ?? expanded
    const pinsTarget: ClickTarget = { kind: 'tool', key: item.btwId, expanded: pinsOpen }
    out.push(...flareResultLines(flare, width, failed || flare.success === false, undefined, {
      indent: btwGutter,
      dim: false,
      pinsFold: { open: pinsOpen, target: pinsTarget },
    }))
  } else if (output.length > 0) {
    pushBody([{ text: output, ...(failed ? { color: 'err' } : {}) }])
  }
  emitFooter()
  return out
}
