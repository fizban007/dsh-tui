/**
 * Transcript rendering for the Flare profile: worker lanes (scout/audit/modify),
 * worker result bodies, `/btw` cards and worker status helpers.
 *
 * Moved out of `src/ui/lines.ts`; the shared drawing primitives (spans, wrapping,
 * gutters, headers, diffs) stay in `src/ui/lines.ts` and are composed here.
 */
import { FOOTER_SPINNER } from '../../ui/chrome.js'
import { diffViewLines, statusText, unifiedDiffLines } from '../../ui/lines.js'
import { parseArgs } from '../../core/tools.js'
import { markdownLines } from '../../ui/markdown.js'
import {
  cellWidth, clampRow, fitText, gutter, mergeSpans, plain, reasoningTitle, sanitizeRow, wrapParagraphs,
  type ClickTarget, type FoldOverrides, type RenderedLine, type Span,
} from '../../ui/text.js'
import { BRANCH, INDENT } from '../../ui/theme.js'
import type { Item, WorkerActivity, WorkerProgress } from '../../core/session.js'
import { renderBtwCard } from '../btw.js'
import type { LogContext, ToolEntry, ToolResultItem } from '../types.js'
import { flareWorkerRecordFor, type FlareWorkerRecord, type FlareWorkerStep } from './state.js'
import { flareToolArgSummary, flareWorkerResult, type FlarePin, type FlareWorkerResult } from './tools.js'

interface FlareResultStyle {
  /** Gutter printed on every row (worker lanes hang off the worker rail, `/btw` cards by a pipe). */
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

// ---- worker lane grammar (v0.5.4, stock-Flare inspired) ------------------------------------------------------------ //

/** Tool-call rows a running lane shows by default: the newest five calls. */
const RUNNING_TAIL_CALLS = 5
/** Tool-call rows a finished lane shows by default: the newest four calls, still scannable. */
const FINISHED_TAIL_CALLS = 4
/**
 * The turn's own branch connector a worker header opens with: ` ├─ ` (the same `BRANCH`
 * every main-thread tool group uses), so the FreeHand vertical `│` spine at column 1 runs
 * unbroken through the lane — above the header, through it, and below it.
 */
const WORKER_BRANCH = BRANCH
/**
 * The single rail every worker subrow hangs off (v0.5.4): the theme's own body gutter
 * ` │    `, whose `│` sits on the SAME column-1 spine as the header's `├─` and the turn
 * rail — no second, shifted vertical bar anywhere in the lane.
 */
const WORKER_RAIL = INDENT
/**
 * The deeper indent an expanded thinking tail hangs off: the same spine column, two cells
 * further in, so a thought wraps flush under the `Thinking…` header without drawing a
 * second `│` column.
 */
const THINKING_RAIL = `${INDENT}  `
/**
 * Cells reserved between a worker header's mission text and its metadata suffix, so a
 * truncated mission (`…`) always keeps visible breathing room before `(N pins) (overlayfs) r2`.
 */
const HEADER_METADATA_GAP = 2
/**
 * Cells reserved between a tool call's own trailing notes: one space before `(exit N)`, two
 * before the duration (` (exit 0)  155ms` / `  12ms`) so the suffix is scannable.
 */
const CALL_DURATION_GAP = 2
/**
 * The spinner's first braille frame: the fallback for a render with no wall clock (`ctx.now`),
 * so a clock-less render stays deterministic and a repaint cannot flicker.
 */
const WORKER_SPINNER = FOOTER_SPINNER[0] ?? '⠋'
/**
 * The braille spinner frame for a wall-clock reading, at the footer's own 100 ms cadence
 * (v0.5.4).
 *
 * A running lane animates from `ctx.now` on every 50 ms tick: while a worker waits on a
 * long tool call — no progress event arrives for tens of seconds — the header spinner, the
 * pending call's spinner and the thinking preview keep turning instead of freezing on the
 * first frame.
 */
function spinnerFrame(now: number | undefined): string {
  if (now === undefined || !Number.isFinite(now)) return WORKER_SPINNER
  const count = FOOTER_SPINNER.length
  const index = ((Math.floor(now / 100) % count) + count) % count
  return FOOTER_SPINNER[index] ?? WORKER_SPINNER
}
/**
 * Milliseconds between a call's (or the run's) start and the render clock, or `undefined`
 * when either is unknown. A start of `0` is the "not stamped" placeholder, never a real
 * epoch reading that would print a half-century elapsed time.
 */
function elapsedMillis(now: number | undefined, start: number | undefined): number | undefined {
  if (now === undefined || start === undefined) return undefined
  if (!Number.isFinite(now) || !Number.isFinite(start) || start <= 0) return undefined
  const delta = now - start
  return delta >= 0 ? delta : undefined
}
/** Per-call status glyphs: a call that finished cleanly, one that failed, one still running. */
const CALL_OK = '✓'
const CALL_FAIL = '✗'
/** Widest the live shell-output hint may grow on the active Run row, in cells. */
const LIVE_OUTPUT_HINT_MAX = 24
/** Narrowest terminal that still shows the live shell-output hint beside a call's arguments. */
const LIVE_OUTPUT_MIN_WIDTH = 60
/**
 * Reasoning rows an expanded running lane's thinking block always reserves under its
 * `Thinking…` header: the newest wrapped lines of the worker's trailing reasoning window,
 * padded with quiet rails when the worker has not filled them.
 *
 * The count is fixed, not a maximum: a worker alternating between reasoning and tool
 * calls would otherwise change the lane's height every time it pauses to call a tool,
 * shifting every row beneath it.
 */
export const MAX_WORKER_THINKING_TAIL_LINES = 4
/** Rows the expanded thinking block occupies while a lane runs: header + four rails. */
export const WORKER_THINKING_EXPANDED_ROWS = MAX_WORKER_THINKING_TAIL_LINES + 1
/** Round counters are bookkeeping, not activity: the lane header already carries `rN`. */
const ROUND_STEP = /^round \d+$/
/** The flare worker catalog's tool names: a step starting with one is a tool call. */
const WORKER_STEP_TOOLS = new Set(['shell', 'read', 'grep', 'edit', 'write', 'view_image', 'finish'])

/** Title-Case role names for the worker tools a lane is opened for. */
const WORKER_ROLE_TITLES: Record<string, string> = { scout: 'Scout', audit: 'Audit', modify: 'Modify' }

/** Title-Case first letter of a name, for any role or verb the table does not know. */
function titleCase(name: string): string {
  const trimmed = String(name ?? '').trim()
  if (trimmed.length === 0) return ''
  return `${trimmed[0]!.toUpperCase()}${trimmed.slice(1)}`
}

/** `modify` renders as `Modify`, an unknown worker tool is only title-cased. */
function workerRoleTitle(name: string): string {
  const known = WORKER_ROLE_TITLES[name]
  if (known !== undefined) return known
  return titleCase(name) || 'Worker'
}

/**
 * Title-Case verbs for worker tool calls: `✓ Run pnpm test`, `✓ Grep pattern, src`,
 * `✓ Read src/a.ts`, `✓ Edit src/a.ts`, `✓ Write src/a.ts`, `✓ View shot.png`,
 * `✓ Finish`.
 */
const WORKER_TOOL_VERBS: Record<string, string> = {
  shell: 'Run',
  bash: 'Run',
  read: 'Read',
  grep: 'Grep',
  edit: 'Edit',
  write: 'Write',
  view_image: 'View',
  finish: 'Finish',
}

function workerToolVerb(tool: string): string {
  const known = WORKER_TOOL_VERBS[tool]
  return known ?? (titleCase(tool) || 'Call')
}

/** `155ms` under a second, `1.2s` / `22.7s` from there on — crisp per-call durations. */
function formatCallDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return ''
  if (ms < 1000) return `${Math.round(ms)}ms`
  return `${(ms / 1000).toFixed(1)}s`
}

/** The run-level duration of a finished worker: `0.8s`, `1.2s`, `22.7s`. */
function formatRunDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return ''
  return `${(ms / 1000).toFixed(1)}s`
}

/**
 * A rolled step as a tool call, so the lane can render it with the worker call grammar.
 * The controller attaches `tool`/`args` to every `phase: 'tool'` step; a step that only
 * carries text (a `steps`-ring fallback or older bridge data) is recognised by its leading
 * tool name. Nudges and anything else stay text steps.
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
 * last. Round counters are bookkeeping, shell output belongs to the `output` ring,
 * and loop-guard nudges are not calls — so only steps the worker made with a catalog
 * tool survive. Falls back to the `steps` ring when the server sent no roll.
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

/**
 * The newest single line of a worker's trailing reasoning window, for the collapsed
 * thinking row: its last non-empty line with its runs of whitespace collapsed, so the
 * preview shows what the worker is on now rather than the opening of the window.
 */
function lastThoughtLine(tail: string | undefined): string {
  const text = typeof tail === 'string' ? tail : ''
  if (text.length === 0) return ''
  const lines = text.split('\n')
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = (lines[index] ?? '').replace(/\s+/g, ' ').trim()
    if (line.length > 0) return line
  }
  return ''
}

/**
 * The newest non-empty line of a running shell call's live output ring, collapsed to one
 * line — what the active `Run` row shows inline while the command executes (v0.5.4). Empty
 * when the ring holds nothing printable.
 */
function lastOutputLine(output: readonly string[] | undefined): string {
  if (!Array.isArray(output)) return ''
  for (let index = output.length - 1; index >= 0; index -= 1) {
    const line = String(output[index] ?? '').replace(/\s+/g, ' ').trim()
    if (line.length > 0) return line
  }
  return ''
}

/**
 * The worker's mission on one line: the profile's own argument summary (the `question`
 * of a scout/audit, the `task` of a modify) when the arguments are JSON, otherwise the
 * raw arguments as given. Clipped to a single row by {@link fitText} at paint time.
 */
function workerTaskText(argsJson: string, name: string): string {
  const parsed = parseArgs(argsJson)
  const summary = parsed === undefined ? undefined : flareToolArgSummary(name, parsed)
  return (summary ?? argsJson).replace(/\s+/g, ' ').trim()
}

/**
 * The one-line argument text of one tool call for its rail row: the profile's summary of
 * parsed JSON arguments (`command` for a shell, `pattern, path` for a grep, `path` for a
 * file tool) or the plain summary text a persisted step carries.
 */
function workerCallArgs(tool: string, raw: string | undefined): string {
  const text = String(raw ?? '')
  if (text.length === 0) return ''
  const parsed = parseArgs(text)
  if (parsed !== undefined) {
    const firstString = (...keys: string[]): string | undefined => {
      for (const key of keys) {
        const value = parsed[key]
        if (typeof value === 'string' && value.trim().length > 0) return value
      }
      return undefined
    }
    const summary = flareToolArgSummary(tool, parsed)
      ?? firstString('command', 'path', 'file_path', 'pattern')
    if (summary !== undefined && summary.length > 0) return summary.replace(/\s+/g, ' ').trim()
  }
  return text.replace(/\s+/g, ' ').trim()
}

/** One resolved tool call: what it was, what it ran on, and how it ended. */
interface WorkerCallFact {
  tool: string
  args: string
  durationMs?: number
  exitCode?: number
  isError?: boolean
  /** No completion fact has been reported: the call is still running. */
  pending: boolean
  /** Wall-clock start of a call still in flight, so its row can count elapsed time. */
  startedAt?: number
}

function workerCallFactsFromActivity(row: WorkerActivity, fallbackStart?: number): WorkerCallFact {
  const tool = row.tool ?? ''
  const pending = row.durationMs === undefined && row.exitCode === undefined && row.isError === undefined
  const startedAt = row.startedAt ?? fallbackStart
  return {
    tool,
    args: workerCallArgs(tool, row.args ?? ''),
    ...(row.durationMs === undefined ? {} : { durationMs: row.durationMs }),
    ...(row.exitCode === undefined ? {} : { exitCode: row.exitCode }),
    ...(row.isError === true ? { isError: true } : {}),
    ...(pending && startedAt !== undefined ? { startedAt } : {}),
    pending,
  }
}

function workerCallFactsFromStep(step: Extract<FlareWorkerStep, { kind: 'tool' }>): WorkerCallFact {
  return {
    tool: step.tool,
    args: workerCallArgs(step.tool, step.summary ?? ''),
    ...(step.durationMs === undefined ? {} : { durationMs: step.durationMs }),
    ...(step.exitCode === undefined ? {} : { exitCode: step.exitCode }),
    ...(step.isError === true ? { isError: true } : {}),
    pending: false,
  }
}

/** Whether a tool call failed: an explicit error flag or a non-zero shell exit status. */
function workerCallFailed(call: WorkerCallFact): boolean {
  return call.isError === true || (call.exitCode !== undefined && call.exitCode !== 0)
}

/**
 * The compact tail of a lane's tool calls, with failed calls pinned (v0.5.4, from stock
 * `flare-code`): the newest `tailCount` calls plus every older call that failed, kept in
 * their original order, so a failure never vanishes behind the elision row once enough
 * successful calls arrive after it. `elided` counts only the calls actually hidden — a
 * kept failed row is not counted as elided.
 */
function pinnedCallTail<T>(items: readonly T[], tailCount: number, isFailed: (item: T) => boolean): { shown: T[]; elided: number } {
  if (items.length <= tailCount) return { shown: [...items], elided: 0 }
  const tailStart = items.length - tailCount
  const shown: T[] = []
  for (let index = 0; index < items.length; index += 1) {
    const item = items[index]!
    if (index >= tailStart || isFailed(item)) shown.push(item)
  }
  return { shown, elided: items.length - shown.length }
}

/**
 * Whether a tool call is a `finish` that succeeded — and so adds nothing to the rail: the
 * green `✓` on the lane's own header already says the worker finished cleanly, so the row
 * is omitted (and not counted by the elision row) while a FAILED `finish` still shows
 * (v0.5.4 polish).
 */
function isRedundantFinish(call: WorkerCallFact): boolean {
  if (call.tool !== 'finish' || call.pending) return false
  if (call.isError === true) return false
  return call.exitCode === undefined || call.exitCode === 0
}

/** What a call row needs beyond its own facts to animate a call still in flight. */
interface WorkerCallRowOptions {
  /** The braille spinner frame for a pending call (the first frame when no clock is given). */
  frame?: string
  /** The render clock (`ctx.now`), for a pending call's live elapsed counter. */
  now?: number
  /** Newest non-empty line of the running shell call's live output, shown inline. */
  hint?: string
}

/**
 * One tool-call row inside the worker rail:
 * ` │    ✓ Run pnpm test (exit 0)  155ms` — bold status glyph, bold Title-Case verb,
 * accent argument text, a muted `(exit N)` for a Run, and the muted duration. The trailing notes
 * are reserved before the arguments are truncated, so a long Run command is shortened with
 * `…` while its exit status and duration always survive. Clamped to the terminal width, so
 * it is always one screen row.
 *
 * A call still in flight (v0.5.4) takes the animated spinner frame from `ctx.now` and shows
 * a live elapsed counter where its duration will land; the active `Run` row can also carry
 * the newest live shell output line inline (`· 3 tests failed`) — always on the same row, so
 * the lane's height never changes while output streams.
 */
function workerCallRowSpans(call: WorkerCallFact, width: number, options: WorkerCallRowOptions = {}): Span[] {
  const railWidth = cellWidth(WORKER_RAIL)
  const failed = workerCallFailed(call)
  const pending = call.pending && !failed
  const glyph = pending ? (options.frame ?? WORKER_SPINNER) : failed ? CALL_FAIL : CALL_OK
  const glyphColor = pending ? 'accent' : failed ? 'err' : 'ok'
  const verb = workerToolVerb(call.tool)
  const notes: Span[] = []
  if (call.exitCode !== undefined) {
    notes.push({ text: ` (exit ${call.exitCode})`, dim: true, ...(call.exitCode !== 0 ? { color: 'err' } : {}) })
  }
  if (call.durationMs !== undefined) {
    const duration = formatCallDuration(call.durationMs)
    if (duration.length > 0) notes.push({ text: `${' '.repeat(CALL_DURATION_GAP)}${duration}`, dim: true })
  } else if (pending) {
    // A call with no completion fact yet counts up from its own start on every tick: the
    // elapsed time takes the place the final duration will occupy.
    const elapsed = elapsedMillis(options.now, call.startedAt)
    if (elapsed !== undefined) {
      notes.push({ text: `${' '.repeat(CALL_DURATION_GAP)}${formatCallDuration(elapsed)}`, dim: true })
    }
  }
  // The newest live shell output line, inline on the active row only: reserved with the
  // notes so the arguments give way first, and shown only where the terminal still has
  // room for the verb and some arguments beside it.
  const hintText = pending && width >= LIVE_OUTPUT_MIN_WIDTH && typeof options.hint === 'string' && options.hint.length > 0
    ? fitText(options.hint, LIVE_OUTPUT_HINT_MAX)
    : ''
  const hint: Span[] = hintText.length === 0 ? [] : [{ text: ` · ${hintText}`, dim: true }]
  // The whole trailing suffix — `(exit N)`, the duration (or live elapsed) and the output
  // hint — is reserved before the arguments are truncated: a long `Run` command is shortened
  // with `…` and the outcome facts always survive at the right edge (v0.5.4 polish).
  const noteWidth = cellWidth(plain(notes)) + cellWidth(plain(hint))
  const glyphWidth = cellWidth(`${glyph} `)
  const argsRoom = width - railWidth - glyphWidth - cellWidth(verb) - noteWidth - (hint.length > 0 ? 1 : 0) - 1
  const args = call.args.length === 0 || argsRoom < 2 ? '' : fitText(call.args, argsRoom)
  return clampRow([
    { text: WORKER_RAIL, color: 'rule' },
    { text: `${glyph} `, color: glyphColor, bold: true },
    { text: verb, bold: true },
    // A space always separates the (possibly `…`-truncated) argument from the trailing
    // `(exit N)` note, so a shortened command never reads `…(exit 0)`.
    ...(args.length === 0 ? [] : [{ text: ` ${args}`, color: 'accent' }]),
    ...notes,
    ...hint,
  ], width)
}

/** A loop-guard nudge from the worker's recorded steps, inside the rail. */
function workerNudgeRowSpans(message: string, width: number): Span[] {
  const room = Math.max(1, width - cellWidth(WORKER_RAIL) - 7)
  return clampRow([
    { text: WORKER_RAIL, color: 'rule' },
    { text: 'nudge: ', color: 'warn' },
    { text: fitText(message, room), color: 'warn' },
  ], width)
}

/** `… 3 earlier row(s)` / `… 3 earlier tool call(s)` — the elided rows above the tail. */
function workerElisionSpans(label: string, width: number): Span[] {
  return clampRow([
    { text: WORKER_RAIL, color: 'rule' },
    { text: `… ${label}`, dim: true },
  ], width)
}

function earlierRowsLabel(count: number): string {
  return `${count} earlier row${count === 1 ? '' : 's'}`
}

function earlierCallsLabel(count: number): string {
  return `${count} earlier tool call${count === 1 ? '' : 's'}`
}

/**
 * The metadata suffix of a finished worker's header: each note preceded by one space, the
 * run's duration — when there is one — preceded by {@link HEADER_METADATA_GAP} spaces so
 * the timing reads apart from the status notes (`r5  1.2s`), span-preserving.
 */
function headerSuffix(parts: readonly Span[], duration: Span | undefined): Span[] {
  const out: Span[] = []
  for (const part of parts) {
    if (part.text.length === 0) continue
    if (out.length > 0) out.push({ text: ' ' })
    out.push(part)
  }
  if (duration !== undefined && duration.text.length > 0) {
    if (out.length > 0) out.push({ text: ' '.repeat(HEADER_METADATA_GAP) })
    out.push(duration)
  }
  return out
}

/**
 * The worker header row — the turn's branch connector, bold status glyph, bold Title-Case
 * role, the accent mission text, then any muted notes (status, pins, overlayfs, rounds,
 * diff counts, duration).
 *
 * It opens with the FreeHand ` ├─ ` branch and the bold status glyph beside it, so the
 * turn's `│` spine at column 1 runs unbroken through the lane (` ├─ ✓ Scout …`) exactly
 * like a main-thread tool group. The metadata suffix and the {@link HEADER_METADATA_GAP}-
 * cell gap before it are reserved BEFORE the mission is truncated, so a shortened mission
 * (`…`) always keeps visible breathing room before `(N pins) (overlayfs) r2  1.3s` and the
 * notes never run off the right edge.
 */
function workerHeaderSpans(
  glyph: string,
  glyphColor: string,
  role: string,
  snippet: string,
  suffix: Span[],
  snippetColor: string | undefined,
  width: number,
): Span[] {
  // ` ├─ ` puts the branch arm on the turn spine (and already ends in a space), then the
  // bold glyph and the role.
  const glyphText = `${glyph} `
  const prefixWidth = cellWidth(WORKER_BRANCH) + cellWidth(glyphText) + cellWidth(role)
  // A mission is always separated from the suffix by the full gap; a header with no mission
  // needs only one cell before its notes.
  const gap = suffix.length === 0 ? 0 : snippet.length === 0 ? 1 : HEADER_METADATA_GAP
  const suffixWidth = suffix.length === 0 ? 0 : cellWidth(plain(suffix)) + gap
  const snippetLead = snippet.length === 0 ? 0 : 1
  const room = width - prefixWidth - suffixWidth - snippetLead
  const shown = snippet.length === 0 || room < 2 ? '' : fitText(snippet, room)
  return clampRow([
    { text: WORKER_BRANCH, color: 'rule' },
    { text: glyphText, color: glyphColor, bold: true },
    { text: role, bold: true },
    ...(shown.length === 0 ? [] : [{ text: ` ${shown}`, ...(snippetColor === undefined ? {} : { color: snippetColor }) }]),
    ...(suffix.length === 0 ? [] : [{ text: ' '.repeat(gap) }, ...suffix]),
  ], width)
}

/**
 * The notable status label of a finished lane, or `undefined` when it plainly succeeded
 * (the header's green `✓` already says so). Merge conflicts stay the headline whatever
 * the record's outcome says.
 */
function laneStatusLabel(
  result: ToolResultItem,
  flare: FlareWorkerResult | undefined,
  record: FlareWorkerRecord | undefined,
  failed: boolean,
): Span | undefined {
  if (record !== undefined) {
    if ((flare?.conflicts.length ?? 0) > 0 || (record.conflicts?.length ?? 0) > 0) {
      return { text: 'merge conflicts', color: 'err' }
    }
    if (record.outcome === 'round-limit') {
      // Partial edits that reached the repository are worth a warning; a cap that got
      // nothing out is an error.
      const applied = (flare?.files.length ?? 0) > 0 || record.filesChanged !== undefined
      return { text: 'round limit', ...(applied ? { color: 'warn' } : { color: 'err' }) }
    }
    if (record.outcome === 'loop-detected') return { text: 'loop detected', color: 'err' }
    if (record.outcome === 'cancelled') return { text: 'cancelled', dim: true }
    if (record.outcome === 'failed') return { text: 'worker failed', color: 'err' }
    return undefined
  }
  if ((flare?.conflicts.length ?? 0) > 0 && flare?.success === false) return { text: 'merge conflicts', color: 'err' }
  if (result.status === 'ok' && flare?.success === false) return { text: 'worker failed', color: 'err' }
  if (result.status === 'error' || failed) {
    const why = (result.errorText ?? (flare?.success === false ? 'worker failed' : 'failed')).replace(/\s+/g, ' ').trim()
    return { text: why.length > 0 ? why : 'failed', color: 'err' }
  }
  return undefined
}

/**
 * Whether a finished lane's status glyph is the red `✗`: the result failed, or the persisted
 * record says the run did not plainly succeed (merge conflicts, a cap, a loop stop, a cancel).
 */
function laneFailedForGlyph(failed: boolean, record: FlareWorkerRecord | undefined): boolean {
  if (failed) return true
  if (record === undefined) return false
  return record.outcome !== 'succeeded'
}

/** The record's round counter: `r5`, or `r128/128` when the run was capped. */
function laneRoundLabel(record: FlareWorkerRecord): string | undefined {
  if (record.rounds <= 0) return undefined
  if (record.outcome === 'round-limit' && record.maxRounds !== undefined) return `r${record.rounds}/${record.maxRounds}`
  return `r${record.rounds}`
}

/**
 * Recorded steps inside the rail: the `… N earlier tool call(s)` elision for steps the
 * 64-step record tail dropped, then one row per recorded step (a call row per tool call,
 * a warn `nudge:` row per loop-guard nudge).
 */
function pushWorkerSteps(
  record: FlareWorkerRecord,
  width: number,
  push: (spans: Span[], decor?: number) => void,
  railWidth: number,
): void {
  const dropped = record.stepsDropped ?? 0
  if (dropped > 0) push(workerElisionSpans(earlierCallsLabel(dropped), width), railWidth)
  for (const step of record.steps) {
    if (step.kind === 'nudge') {
      push(workerNudgeRowSpans(step.message, width), railWidth)
      continue
    }
    const facts = workerCallFactsFromStep(step)
    // A `finish` that succeeded is already said by the header's green `✓` — only a failed
    // one earns a rail row (v0.5.4 polish).
    if (isRedundantFinish(facts)) continue
    push(workerCallRowSpans(facts, width), railWidth)
  }
}

/**
 * The reason a non-succeeded run stopped, when the result summary does not already carry
 * it (a loop-guard detection, a cancel, a cap).
 */
function pushWorkerReason(
  record: FlareWorkerRecord,
  flare: FlareWorkerResult | undefined,
  width: number,
  emit: (line: RenderedLine) => void,
  target: ClickTarget,
  railWidth: number,
): void {
  if (record.outcome === 'succeeded' || record.reason === undefined || record.reason.length === 0) return
  if ((flare?.summary ?? '').includes(record.reason)) return
  const color = record.outcome === 'cancelled' ? undefined : record.outcome === 'round-limit' ? 'warn' : 'err'
  const reasonSpan: Span = {
    text: `reason: ${record.reason}`,
    ...(color === undefined ? { dim: true } : { color }),
  }
  for (const row of gutter([{ text: WORKER_RAIL, color: 'rule' }], [reasonSpan], width)) {
    // `gutter` wraps to a minimum body width: the paint gate clamps the row at a very
    // narrow terminal so it never paints across two screen rows.
    emit(sanitizeRow({ spans: mergeSpans(row.spans), click: target, decor: row.decor ?? railWidth }, width))
  }
}

/**
 * One Flare worker lane (v0.5.4 stock-Flare grammar):
 *
 * - a header row — ` ├─ ⠋ Scout find the parsers` while running, ` ├─ ✓ Scout find the
 *   parsers  (1 pin) r5  1.2s` when finished — opening with the turn's own FreeHand branch
 *   connector (` ├─ `) so the `│` spine at column 1 never breaks, then the bold status
 *   glyph, the bold Title-Case role (no parentheses around the mission), the accent
 *   mission and the metadata suffix reserved behind a two-cell gap before the mission is
 *   truncated;
 * - a single rail underneath it on the SAME spine (` │    `, the theme's body gutter — no
 *   second, shifted vertical bar), carrying the newest tool calls: the last five while
 *   running, the last four once finished, each with a bold status glyph (`✓` / `✗` /
 *   `⠋`), a bold Title-Case verb, the accent argument text, then the reserved trailing
 *   `(exit N)` for a Run and the muted duration (` (exit 0)  155ms` / `  2.3s`), preceded
 *   by an elision row (`… N earlier row(s)` / `… N earlier tool call(s)`) when calls were
 *   cut. Older FAILED calls stay pinned in the tail and are not counted as elided. A
 *   `finish` that succeeded takes no rail row (or elision slot): the header's green `✓`
 *   says it;
 * - the fixed-height running thinking preview inside the rail (one row collapsed, five
 *   rows under `/thinking full`, none when finished or off);
 * - click the header (or `Ctrl+O`) to expand: a running lane shows every recorded call,
 *   a finished one every recorded call plus the full result body (pins, files,
 *   conflicts, diff).
 */
export function workerLaneLines(entry: ToolEntry, ctx: LogContext, folds: FoldOverrides): RenderedLine[] {
  const { width } = ctx
  const call = entry.call
  const result = entry.result
  const progress = entry.progress
  const running = result === undefined
  const flare = result === undefined ? undefined : flareWorkerResult(call.name, result.output)
  const failed = result !== undefined && (result.status === 'error' || flare?.success === false)
  // The record this run left in the session log (a finished lane only): it carries the
  // outcome, the round count, the per-call facts and the tool-call trace a bare tool
  // result never had.
  const record = call.callId.length > 0 ? flareWorkerRecordFor(ctx.profileState, call.callId) : undefined
  const key = call.callId.length > 0 ? call.callId : `worker-${call.id}`
  const override = folds.tools?.get(key)
  const open = override ?? ctx.expanded
  const target: ClickTarget = { kind: 'tool', key, expanded: open }
  const out: RenderedLine[] = []
  const railWidth = cellWidth(WORKER_RAIL)
  const branchWidth = cellWidth(WORKER_BRANCH)
  // A rail's decoration never exceeds the terminal: below the rail's own width (a 4-cell
  // terminal) the row is clamped to what fits and its `decor` is clamped with it.
  const decorFor = (decor: number): number => Math.max(0, Math.min(decor, width))
  const push = (spans: Span[], decor = 0): void => {
    const clamped = decorFor(decor)
    out.push({ spans: mergeSpans(spans), click: target, ...(clamped > 0 ? { decor: clamped } : {}) })
  }
  /**
   * A row that already went through `sanitizeRow` (the paint gate): the model's own
   * reasoning text can carry control sequences or a cluster too wide for the row, and a
   * row that skipped the gate could paint across two screen rows.
   */
  const pushSafe = (spans: Span[], decor = 0): void => {
    const clamped = decorFor(decor)
    out.push(sanitizeRow({ spans: mergeSpans(spans), click: target, ...(clamped > 0 ? { decor: clamped } : {}) }, width))
  }
  /**
   * The live thinking preview of a running worker — always at a FIXED height inside the
   * rail, so a worker that alternates between reasoning and tool calls never shifts the
   * rows below it:
   *
   * - **collapsed** (`ctx.thinking !== 'full'`): exactly one row — the spinner and
   *   `Thinking…` plus, when the worker has reasoned, the newest single-line thought.
   * - **expanded** (`/thinking full`): exactly {@link WORKER_THINKING_EXPANDED_ROWS} rows
   *   — the bare header plus {@link MAX_WORKER_THINKING_TAIL_LINES} deeper rails carrying
   *   the newest wrapped lines of the trailing reasoning window, with the unused rails
   *   kept as quiet reserved rails.
   *
   * The last thought a worker emitted stays on its progress entry between bursts, so a
   * tool call dims the preview instead of collapsing the lane. A lane with no progress yet
   * still reserves the same rows. `/thinking off` reserves nothing, and a finished lane
   * never reaches this function: its own summary replaces the live lane.
   */
  // The braille frame for this render's clock reading: the header spinner, a pending call's
  // spinner and the thinking preview all turn together on the 50 ms tick while a worker
  // waits on a tool call, instead of freezing on the first frame (v0.5.4).
  const frame = spinnerFrame(ctx.now)
  const pushThinking = (): void => {
    if (ctx.thinking === 'off') return
    const live = progress?.thinking === true
    const tail = (progress?.reasoningTail ?? '').trim()
    const expanded = ctx.thinking === 'full'
    // The `Thinking…` label is purple/accent italic in every phase — brighter while the
    // worker reasons (`live`), dimmed while it sits on a tool call — and the reasoning text
    // behind it is always muted grey italic. Neither ever falls back to plain white.
    const label = `${frame} Thinking…`
    const labelSpan: Span = { text: label, color: 'accent', italic: true, ...(live ? {} : { dim: true }) }
    // Collapsed, the single row carries the newest thought; expanded, the thought moves
    // behind the deeper rails below a bare header. The snippet is clipped to the room the
    // rail and the label leave BEFORE the row is assembled, so the label stays whole and the
    // row never overflows: an unbounded snippet used to trip `clampRow`, which flattened the
    // whole row to one unstyled white span whenever the newest thought line got long.
    const snippetRoom = width - cellWidth(WORKER_RAIL) - cellWidth(label) - 1
    const rawSnippet = expanded ? '' : lastThoughtLine(tail)
    const snippet = rawSnippet.length === 0 || snippetRoom < 1 ? '' : fitText(rawSnippet, snippetRoom)
    pushSafe(clampRow([
      { text: WORKER_RAIL, color: 'rule' },
      labelSpan,
      ...(snippet.length === 0 ? [] : [{ text: ` ${snippet}`, dim: true, italic: true }]),
    ], width), railWidth)
    if (!expanded) return
    const tailWidth = cellWidth(THINKING_RAIL)
    // Wrap inside the rail with four cells of slack; when the terminal is too narrow for
    // that slack (and the old twelve-cell floor) the wrap takes only the room actually left
    // after the rail, so a thought row still fits the viewport inside its muted style.
    const room = Math.max(0, width - tailWidth)
    const wrapWidth = room >= 12 ? Math.max(12, room - 4) : Math.max(1, room)
    const wrapped = tail.length === 0
      ? []
      : wrapParagraphs([{ text: tail }], wrapWidth)
    const shown = wrapped.slice(-MAX_WORKER_THINKING_TAIL_LINES)
    // The newest lines sit at the bottom of the block; the rails above them stay reserved
    // (empty) until the tail fills the window, so the block's height never changes.
    const lead = MAX_WORKER_THINKING_TAIL_LINES - shown.length
    for (let index = 0; index < MAX_WORKER_THINKING_TAIL_LINES; index += 1) {
      const line = index < lead ? undefined : shown[index - lead]
      if (line === undefined) {
        pushSafe(clampRow([{ text: THINKING_RAIL, color: 'rule', dim: true }], width), tailWidth)
        continue
      }
      pushSafe(clampRow([
        { text: THINKING_RAIL, color: 'rule', dim: true },
        ...line.spans.map(span => ({ ...span, dim: true, italic: true })),
      ], width), tailWidth)
    }
  }

  const role = workerRoleTitle(call.name)
  const mission = (record?.task ?? workerTaskText(call.args, call.name)).replace(/\s+/g, ' ').trim()

  if (running) {
    // ` ⠋ Scout find the parsers  12.3s` — the spinner turns and the elapsed counter counts
    // from the clock on every tick while the worker waits, so a long tool call with no
    // progress events arriving still moves on screen (v0.5.4). The run's start is the
    // worker's own `start` stamp, falling back to when the lane was dispatched.
    const runStart = progress?.startedAt ?? (call.startedAt > 0 ? call.startedAt : undefined)
    const runElapsed = elapsedMillis(ctx.now, runStart)
    const runSuffix: Span[] = runElapsed === undefined ? [] : [{ text: formatCallDuration(runElapsed), dim: true }]
    push(workerHeaderSpans(frame, 'accent', role, mission, runSuffix, 'accent', width), branchWidth)
    const recorded = workerActivityRows(progress)
    // A `finish` that succeeded is already said by the header's green `✓`: its row is
    // omitted from the rail and from the elision count (v0.5.4 polish).
    const calls = recorded.filter(row => !isRedundantFinish(workerCallFactsFromActivity(row)))
    const redundant = recorded.length - calls.length
    // How many calls the ring has seen in total: `rollTotal` counts the ones it trimmed, so
    // the elision row names every earlier call, not only those still in the window.
    const total = Math.max(calls.length, (progress?.rollTotal ?? 0) - redundant)
    // Failed calls among the older ones stay pinned in the compact tail (v0.5.4): only the
    // calls actually hidden are counted as elided.
    const windowed = open
      ? { shown: calls, elided: 0 }
      : pinnedCallTail(calls, RUNNING_TAIL_CALLS, row => workerCallFailed(workerCallFactsFromActivity(row)))
    const shown = windowed.shown
    const earlier = Math.max(0, total - calls.length) + windowed.elided
    if (earlier > 0) push(workerElisionSpans(earlierRowsLabel(earlier), width), railWidth)
    // The newest non-empty line of a chatty shell call rides the active `Run` row inline
    // (never a new row, so the lane's height is unchanged while output streams).
    const liveOutput = lastOutputLine(progress?.output)
    for (let index = 0; index < shown.length; index += 1) {
      const row = shown[index]!
      const newest = index === shown.length - 1
      // The current call's start rides the progress entry (`toolStartedAt`) even when the
      // rolled row itself carries no stamp, so its elapsed counter still ticks.
      const facts = workerCallFactsFromActivity(row, newest ? progress?.toolStartedAt : undefined)
      const hint = newest && facts.pending && (row.tool === 'shell' || row.tool === 'bash') ? liveOutput : undefined
      push(workerCallRowSpans(facts, width, { frame, ...(ctx.now === undefined ? {} : { now: ctx.now }), ...(hint === undefined ? {} : { hint }) }), railWidth)
    }
    // The live thinking preview follows the call tail, outside any elision: it is not a call.
    pushThinking()
    return out
  }

  // ---- finished lane ------------------------------------------------------------------------------------------------ //
  const noteParts: Span[] = []
  const status = laneStatusLabel(result, flare, record, failed)
  if (status !== undefined) noteParts.push(status)
  const recordedPins = (record?.pins ?? 0) + (record?.imagePins ?? 0)
  const pins = recordedPins > 0 ? recordedPins : (flare === undefined ? 0 : flare.pins.length + flare.imagePins.length)
  if (pins > 0) noteParts.push({ text: `(${pins} ${pins === 1 ? 'pin' : 'pins'})`, dim: true })
  if (call.name === 'modify' || progress?.overlayfs === true || record?.kind === 'modify') {
    noteParts.push({ text: '(overlayfs)', dim: true })
  }
  if (record !== undefined) {
    const rounds = laneRoundLabel(record)
    if (rounds !== undefined) noteParts.push({ text: rounds, dim: true })
  }
  if (flare !== undefined) {
    if (flare.added > 0) noteParts.push({ text: `+${flare.added}`, color: 'ok' })
    if (flare.removed > 0) noteParts.push({ text: `−${flare.removed}`, color: 'err' })
  }
  const durationMs = result.durationMs ?? (record !== undefined && record.durationMs > 0 ? record.durationMs : undefined)
  const runTime = durationMs === undefined ? '' : formatRunDuration(durationMs)
  const durationSpan: Span | undefined = runTime.length > 0 ? { text: runTime, dim: true } : undefined
  const headerFailed = laneFailedForGlyph(failed, record)
  push(workerHeaderSpans(
    headerFailed ? CALL_FAIL : CALL_OK, headerFailed ? 'err' : 'ok',
    role, mission, headerSuffix(noteParts, durationSpan), undefined, width,
  ), branchWidth)

  // Only the tool calls that earn a rail row: a succeeded `finish` is already said by the
  // header's green `✓`, so it neither occupies a tail slot nor counts in the elision row
  // (v0.5.4 polish). A failed `finish` stays visible.
  const toolSteps = (record?.steps ?? [])
    .filter((step): step is Extract<FlareWorkerStep, { kind: 'tool' }> => step.kind === 'tool')
    .filter(step => !isRedundantFinish(workerCallFactsFromStep(step)))
  if (open) {
    // Expanded: every recorded tool call, then the full result body (or the raw output).
    if (record !== undefined) {
      pushWorkerSteps(record, width, push, railWidth)
      pushWorkerReason(record, flare, width, line => { out.push(line) }, target, railWidth)
    }
    if (flare !== undefined) {
      // The result body hangs off the same single rail; each row goes through the paint
      // gate so a wrapped continuation narrower than its rail still fits the terminal.
      for (const line of flareResultLines(flare, width, failed, target, { indent: WORKER_RAIL })) {
        out.push(sanitizeRow(line, width))
      }
      if (result.diffs !== undefined) {
        for (const line of diffViewLines(result.diffs, width, open)) out.push(sanitizeRow({ ...line, click: target }, width))
      }
    } else {
      const body = result.output.replace(/\n+$/, '')
      const bodyLines = body.length === 0 ? [] : body.split('\n')
      const shown = bodyLines.length > 500 ? [...bodyLines.slice(0, 500), `… +${bodyLines.length - 500} lines`] : bodyLines
      for (const line of shown) {
        // A raw (non-envelope) worker failure can be any line length: wrap it behind the
        // rail instead of emitting a row wider than the terminal.
        for (const row of gutter(
          [{ text: WORKER_RAIL, color: 'rule' }],
          [{ text: line, ...(failed ? { color: 'err' } : { dim: true }) }],
          width,
        )) {
          out.push(sanitizeRow({ spans: mergeSpans(row.spans), click: target, decor: row.decor ?? railWidth }, width))
        }
      }
    }
    return out
  }

  // Compact (the default for a finished lane too): the newest four tool calls stay visible
  // so a finished worker remains scannable — its full body opens on click or ctrl+o. Any
  // older FAILED call stays pinned in the tail (v0.5.4) and is not counted as elided.
  if (toolSteps.length > 0) {
    const windowed = pinnedCallTail(toolSteps, FINISHED_TAIL_CALLS, step => workerCallFailed(workerCallFactsFromStep(step)))
    const earlier = (record?.stepsDropped ?? 0) + windowed.elided
    if (earlier > 0) push(workerElisionSpans(earlierCallsLabel(earlier), width), railWidth)
    for (const step of windowed.shown) push(workerCallRowSpans(workerCallFactsFromStep(step), width), railWidth)
  }
  if (failed) {
    if (flare !== undefined) {
      for (const line of markdownLines(flare.summary, Math.max(10, width - railWidth)).slice(0, 2)) {
        push(clampRow([{ text: WORKER_RAIL, color: 'rule' }, ...line.spans.map(span => ({ ...span, color: 'err' }))], width), railWidth)
      }
    } else {
      const tail = result.output.replace(/\n+$/, '').split('\n').filter(line => line.trim().length > 0).slice(-2)
      for (const line of tail) {
        push(clampRow([{ text: WORKER_RAIL, color: 'rule' }, { text: fitText(line, Math.max(12, width - railWidth)), color: 'err', dim: true }], width), railWidth)
      }
    }
  }
  return out
}

/** One `/btw` card: framed question header, live steps or answer body, and a status footer. */
export function btwLines(
  item: Extract<Item, { kind: 'btw' }>,
  width: number,
  folds?: FoldOverrides,
  expanded = false,
  inTurn = false,
): RenderedLine[] {
  return renderBtwCard(item, width, {
    ...(folds === undefined ? {} : { folds }),
    expanded,
    inTurn,
    markdownBody: false,
    renderSettledBody({ output, width: cardWidth, gutter: btwGutter, failed, folds: cardFolds, expanded: cardExpanded }) {
      const flare = flareWorkerResult('scout', output)
      if (flare === undefined) return undefined
      const pinsOpen = cardFolds?.tools?.get(item.btwId) ?? cardExpanded
      const pinsTarget: ClickTarget = { kind: 'tool', key: item.btwId, expanded: pinsOpen }
      return flareResultLines(flare, cardWidth, failed || flare.success === false, undefined, {
        indent: btwGutter,
        dim: false,
        pinsFold: { open: pinsOpen, target: pinsTarget },
      })
    },
  })
}
