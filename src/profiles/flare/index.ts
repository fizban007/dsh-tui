/**
 * The Flare profile: everything the TUI adds for a profile that mounts
 * the Flare plugins (`plugins/flare/`) — `/btw`, Esc-cancelling a side question, worker lanes,
 * `Allow for session` approvals, worker progress and trunk drafts.
 *
 * The core knows none of this: it resolves the active profile through
 * `resolveProfile()` and calls these hooks.
 */
import type { SessionState } from '../../core/session.js'
import { APPROVAL_TRUNCATED_WARNING_TEXT, approvalWarningRow, escapePreviewControls } from '../../ui/chrome.js'
import { duration, type Span } from '../../ui/text.js'
import { btwCardMarkdown, isLiveBtwItem, runningBtw } from '../btw.js'
import type { ApprovalCustomization, ProfileExtension, ToolEntry, ToolResultItem } from '../types.js'
import { runCompactionCommand } from './compaction.js'
import { btwLines, flareResultLines, statusTextFor, workerLaneLines } from './render.js'
import { runServersCommand } from './servers.js'
import {
  applyFlareSessionEvent, applyTrunkProgress, applyWorkerProgress, askBtw, cancelBtw, flareState, flareWorkerRecordFor,
  grantFlareSession, resetFlareState, type FlareWorkerRecord,
} from './state.js'
import { FLARE_WORKER_TOOLS, flareToolArgSummary, flareWorkerResult } from './tools.js'
import { createFlareExecEvents } from './exec-events.js'

function busyState(state: SessionState): boolean {
  return state.inFlight || state.status === 'running'
}

const FLARE_APPROVAL_TITLES: Record<string, string> = {
  flare_shell: 'flare worker shell command',
  flare_file_op: 'flare worker file operation',
}

function flareApprovalTitle(toolName: string): string | undefined {
  return FLARE_APPROVAL_TITLES[toolName]
}

/**
 * Marker line `plugins/flare/src/safety.js` appends to an approval's reason to carry the
 * screened action as JSON. The plugin ships standalone and cannot import from `src/`, so the
 * literal is kept identical by hand in both places.
 */
const FLARE_APPROVAL_ACTION_MARKER = '⚑flare-action:v1 '

/** The screened action as the Flare plugin serialises it. */
interface FlareApprovalAction {
  kind?: 'shell_command' | 'external_file_op'
  /** Shell command text, verbatim (capped by the plugin), `\r`/`\n` intact. */
  command?: string
  /** Working directory the command runs in. */
  cwd?: string
  /** File operation (`read` / `write` / …). */
  fileOp?: string
  /** File target, verbatim (capped by the plugin). */
  path?: string
  /** True when the plugin's display cap cut the payload. */
  truncated?: boolean
}

/** Read the structured action fields out of an untrusted object; undefined when it is not one. */
function sanitizeFlareAction(value: unknown): FlareApprovalAction | undefined {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined
  const record = value as Record<string, unknown>
  const kind = record.kind === 'shell_command' || record.kind === 'external_file_op' ? record.kind : undefined
  if (kind === undefined) return undefined
  const action: FlareApprovalAction = { kind, truncated: record.truncated === true }
  if (typeof record.command === 'string') action.command = record.command
  if (typeof record.cwd === 'string') action.cwd = record.cwd
  if (typeof record.fileOp === 'string') action.fileOp = record.fileOp
  if (typeof record.path === 'string') action.path = record.path
  return action
}

function parseApprovalJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown
  } catch {
    return undefined
  }
}

/**
 * The structured action for an approval, plus the reason without its JSON line.
 *
 * The request's own `action` field wins when the host forwarded it; otherwise the JSON line
 * the producer appended to the reason is parsed. Matching the marker (and `JSON.parse`, never
 * the prose) is what keeps a `cwd` containing ` (cwd /etc) ` or a newline intact, and what
 * makes `truncated` an explicit flag instead of a text a command could imitate. A reason with
 * neither is a legacy payload, whose `command: … (cwd …)` text is parsed below.
 *
 * `malformed` says a marker was present yet no usable action could be read from it (and the
 * host forwarded none): the payload is a structured one that failed to parse, which is not
 * the same thing as a legacy reason and must not be previewed as one.
 */
function readFlareAction(
  reason: string,
  forwarded: unknown,
): { action?: FlareApprovalAction; human: string; malformed: boolean } {
  const marker = `\n${FLARE_APPROVAL_ACTION_MARKER}`
  const at = reason.lastIndexOf(marker)
  const embedded = at < 0 ? undefined : sanitizeFlareAction(parseApprovalJson(reason.slice(at + marker.length)))
  const action = sanitizeFlareAction(forwarded) ?? embedded
  const human = at < 0 ? reason : reason.slice(0, at)
  return {
    ...(action === undefined ? {} : { action }),
    human,
    malformed: at >= 0 && action === undefined,
  }
}

/** The fail-closed row for a structured approval payload that could not be parsed. */
const UNREADABLE_ACTION_NOTICE = '⚠ approval action payload unreadable — the structured action failed to parse; reject if unsure'

/**
 * Preview rows for a structured payload that failed to parse: one explicit warning row, and
 * nothing rebuilt from the prose.
 *
 * Fail closed: the legacy `command: … (cwd …)` preview is clipped to 180 characters, so
 * falling back to it for a corrupt structured payload could hide the tail of the command
 * being approved. The row is payload (not a canonical warning mark) so the modal keeps this
 * wording instead of replacing it with a generic warning.
 */
function unreadableApprovalRows(): Span[][] {
  return [[{ text: UNREADABLE_ACTION_NOTICE, color: 'warn', bold: true }]]
}

/** One `cwd` label as a single preview row: control characters become visible glyphs. */
function escapeCwdLabel(cwd: string): { text: string; hasControl: boolean } {
  let control = false
  // `escapePreviewControls` lets `\r`, `\n` and `\t` through (a command's own line structure),
  // but a directory is one row: turning them into control pictures keeps the label on one
  // line and still raises the control-character warning.
  const singleLine = cwd.replace(/[\r\n\t]/g, (char) => {
    control = true
    return String.fromCodePoint(0x2400 + char.charCodeAt(0))
  })
  const escaped = escapePreviewControls(singleLine)
  return { text: escaped.text, hasControl: control || escaped.hasControl }
}

/** The logical lines of a payload: pure space/tab lines carry nothing and hide the tail. */
function payloadLines(text: string): string[] {
  return text.split('\n').filter(line => !/^[ \t]*$/.test(line))
}

/**
 * Preview rows for a structured action: the `cwd` row first (the modal's row cap keeps the
 * first rows, so a 5,000-line command cannot push the directory out), then one row per
 * payload line, then the producer-marked warning rows the modal hoists.
 */
function structuredApprovalRows(toolName: string, action: FlareApprovalAction): Span[][] | undefined {
  const rows: Span[][] = []
  let hasControl = false
  if (action.kind === 'shell_command') {
    if (toolName !== 'flare_shell') return undefined
    if (action.cwd !== undefined && action.cwd.length > 0) {
      const label = escapeCwdLabel(action.cwd)
      hasControl = label.hasControl
      rows.push([{ text: `cwd ${label.text}`, dim: true }])
    }
    const lines = payloadLines(action.command ?? '')
    if (lines.length === 0) return undefined
    lines.forEach((line, index) => {
      rows.push(
        index === 0
          ? [{ text: '$ ', color: 'shell', bold: true }, { text: line, color: 'code' }]
          : [{ text: '  ', dim: true }, { text: line, color: 'code' }],
      )
    })
  } else {
    if (toolName !== 'flare_file_op') return undefined
    const lines = payloadLines(action.path ?? '')
    if (lines.length === 0) return undefined
    const op = action.fileOp ?? 'access'
    lines.forEach((line, index) => {
      rows.push(
        index === 0
          ? [{ text: `${op}: `, color: 'warn', bold: true }, { text: line, color: 'code' }]
          : [{ text: '  ', dim: true }, { text: line, color: 'code' }],
      )
    })
  }
  // The warning rows are producer-marked (`approvalWarningRow`), so the modal hoists them
  // above the payload by the mark alone: a command line that itself reads
  // `⚠ command truncated …` stays an ordinary row.
  if (action.truncated === true) rows.push(approvalWarningRow('truncated'))
  if (hasControl) rows.push(approvalWarningRow('control'))
  return rows
}

/**
 * Preview rows for a legacy payload — a reason written before the structured fields existed,
 * whose action reads `command: <raw cmd> (cwd <dir>)` or `<op>: <raw path>`, with
 * `\n⚠ command truncated …` appended once the plugin's cap cut it.
 */
function legacyApprovalRows(toolName: string, detail: string): Span[][] | undefined {
  const notice = APPROVAL_TRUNCATED_WARNING_TEXT
  if (toolName === 'flare_shell') {
    const shell = /^command: ?([\s\S]*)$/.exec(detail)
    if (shell === null) return undefined
    let body = shell[1] ?? ''
    let truncated = false
    if (body.endsWith(`\n${notice}`)) {
      truncated = true
      body = body.slice(0, body.length - notice.length - 1)
    }
    let cwd: string | undefined
    // A literal space separates the command from `(cwd <dir>)`: matching `\s+` would eat a
    // trailing `\r`/`\n` of the command itself. The value is greedy so a directory carrying
    // `(` or `)` (`a(b)`, `x)`) round-trips; a directory that itself reads ` (cwd …) ` is
    // exactly what the structured fields exist for.
    const withCwd = /^(.*) +\(cwd[ \t]+(.+)\)$/s.exec(body)
    if (withCwd !== null) {
      body = withCwd[1] ?? ''
      cwd = withCwd[2]?.trim()
    }
    const lines = payloadLines(body)
    if (lines.length === 0) return undefined
    const rows: Span[][] = []
    let hasControl = false
    if (cwd !== undefined && cwd.length > 0) {
      const label = escapeCwdLabel(cwd)
      hasControl = label.hasControl
      rows.push([{ text: `cwd ${label.text}`, dim: true }])
    }
    lines.forEach((line, index) => {
      rows.push(
        index === 0
          ? [{ text: '$ ', color: 'shell', bold: true }, { text: line, color: 'code' }]
          : [{ text: '  ', dim: true }, { text: line, color: 'code' }],
      )
    })
    if (truncated) rows.push(approvalWarningRow('truncated'))
    if (hasControl) rows.push(approvalWarningRow('control'))
    return rows
  }
  const file = /^([A-Za-z][\w-]*):[ \t]*([\s\S]*)$/.exec(detail)
  if (file === null) return undefined
  const op = file[1] ?? 'access'
  let path = file[2] ?? ''
  if (path.trim().length === 0) return undefined
  let truncated = false
  if (path.endsWith(`\n${notice}`)) {
    truncated = true
    path = path.slice(0, path.length - notice.length - 1)
  }
  const lines = payloadLines(path)
  if (lines.length === 0) return undefined
  const rows: Span[][] = lines.map((line, index) => (
    index === 0
      ? [{ text: `${op}: `, color: 'warn', bold: true }, { text: line, color: 'code' }]
      : [{ text: '  ', dim: true }, { text: line, color: 'code' }]
  ))
  if (truncated) rows.push(approvalWarningRow('truncated'))
  return rows
}

/**
 * Split a Flare approval into the safety verdict (the modal's subtitle) and a prominent
 * preview of the action itself.
 *
 * `plugins/flare/src/safety.js` sends `${verdict} · ${describeAction(action)}` followed by a
 * JSON line behind {@link FLARE_APPROVAL_ACTION_MARKER} carrying the structured action
 * (`command`/`cwd` or `fileOp`/`path`, plus `truncated`), and also attaches the same object as
 * the request's `action` field. The preview is built from those fields — never by parsing a
 * `(cwd …)` suffix out of the prose — with the legacy text form as the fallback for a reason
 * written before they existed. A reason that carries the marker but whose structured payload
 * cannot be read fails closed: one explicit `payload unreadable` warning row, never the
 * clipped legacy preview. The ` · ` separator is searched for at a point where what
 * follows looks like an action, so a ` · ` inside the verdict never splits in the wrong place;
 * anything that does not match leaves the reason as the subtitle alone.
 *
 * The payload is passed through byte for byte: no clipping (a 200-character command still
 * shows its `… | sh` tail in the `v` inspect view), no whitespace collapsing and no newline
 * folding. Only the *rows* are structured — a multi-line command becomes one preview row per
 * line, so a `#` comment on line 1 can never make line 2 look commented out, and the modal's
 * row cap (with its `…` truncation marker) plus `v` handle long commands. Control characters
 * are escaped centrally in `chrome.ts`'s `normalizeApprovalPreview`; the `cwd` label is
 * escaped here because it is a single row of its own.
 */
function flareApprovalPreview(
  toolName: string,
  reason: string | undefined,
  forwardedAction?: unknown,
): { subtitle?: string; preview?: Span[][] } {
  if (typeof reason !== 'string' || reason.length === 0) return {}
  const { action, human, malformed } = readFlareAction(reason, forwardedAction)
  const separator = ' · '
  let at = -1
  for (let index = human.indexOf(separator); index >= 0; index = human.indexOf(separator, index + 1)) {
    const following = human.slice(index + separator.length).replace(/^[ \t]+/, '')
    if (/^command:/.test(following) || /^[A-Za-z][\w-]*:\s/.test(following)) { at = index; break }
  }
  if (at <= 0) return {}
  // The verdict is a one-line subtitle: newlines and blank runs collapse to single spaces.
  const verdict = human.slice(0, at).trim().replace(/\s+/g, ' ')
  // Strip the separator's own padding only: the action payload keeps every byte after it.
  const detail = human.slice(at + separator.length).replace(/^[ \t]+/, '')
  if (verdict.length === 0 || detail.length === 0) return {}
  // A structured payload that failed to parse fails closed; only a reason with no marker at
  // all takes the legacy text path.
  const preview = action !== undefined
    ? structuredApprovalRows(toolName, action)
    : malformed ? unreadableApprovalRows() : legacyApprovalRows(toolName, detail)
  return preview === undefined ? {} : { subtitle: verdict, preview }
}

/** One inline Markdown code span, safe against backticks inside the value. */
function inlineCodeSpan(text: string): string {
  const value = String(text ?? '').replace(/\s+/g, ' ').trim()
  let longest = 0
  for (const match of value.matchAll(/`+/g)) longest = Math.max(longest, match[0].length)
  const fence = '`'.repeat(longest + 1)
  const pad = value.length === 0 || value.startsWith('`') || value.endsWith('`') ? ' ' : ''
  return `${fence}${pad}${value}${pad}${fence}`
}

/** Sub-second-friendly duration for exported Markdown (`240ms`, `4.2s`, `2m 05s`). */
function exportDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return '0s'
  if (ms < 1000) return `${Math.round(ms)}ms`
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`
  return duration(ms / 1000)
}

/**
 * One worker's durable record as a Markdown trace block for `/export`: outcome, rounds,
 * duration, changed files, conflicts and the recorded steps.
 */
function workerTraceMarkdown(record: FlareWorkerRecord): string {
  const parts: string[] = [`**Worker trace** (${record.kind.length > 0 ? record.kind : 'worker'} · ${record.outcome})`]
  const meta: string[] = [
    `- Outcome: ${record.outcome}`,
    `- Rounds: ${record.maxRounds === undefined ? String(record.rounds) : `${record.rounds} / ${record.maxRounds}`}`,
    `- Duration: ${exportDuration(record.durationMs)}`,
  ]
  if (record.reason !== undefined && record.reason.length > 0) meta.push(`- Reason: ${record.reason}`)
  const files = record.filesChanged
  if (files !== undefined) {
    const dropped = record.filesDropped !== undefined && record.filesDropped > 0 ? ` (+${record.filesDropped} not recorded)` : ''
    meta.push(`- Changed files: ${files.created.length} created · ${files.modified.length} modified · ${files.deleted.length} deleted${dropped}`)
    for (const path of files.created) meta.push(`  - created: ${inlineCodeSpan(path)}`)
    for (const path of files.modified) meta.push(`  - modified: ${inlineCodeSpan(path)}`)
    for (const path of files.deleted) meta.push(`  - deleted: ${inlineCodeSpan(path)}`)
  }
  if (record.conflicts !== undefined && record.conflicts.length > 0) {
    meta.push(`- Conflicts: ${record.conflicts.map(conflict => inlineCodeSpan(conflict)).join(', ')}`)
  }
  parts.push(meta.join('\n'))
  if (record.steps.length > 0) {
    const lines = record.steps.map((step, index) => {
      const lead = `${index + 1}. (round ${step.round}) `
      if (step.kind === 'nudge') return `${lead}${step.message}`
      const summary = step.summary !== undefined && step.summary.length > 0 ? ` — ${step.summary}` : ''
      return `${lead}${inlineCodeSpan(step.tool)}${summary}`
    })
    parts.push(`**Steps:**\n\n${lines.join('\n')}`)
    if (record.stepsDropped !== undefined && record.stepsDropped > 0) {
      parts.push(`_${record.stepsDropped} more step${record.stepsDropped === 1 ? '' : 's'} not recorded._`)
    }
  }
  return parts.join('\n\n')
}

/**
 * Whether SystemOne screening is bypassed for this Flare session: the configured
 * `flare-agent.allowUnsafe` (`--allow-unsafe`, advertised by the bridge as
 * `bridgeProfile.allowUnsafe`) or an `Allow for session` grant recorded in the session's
 * Flare state.
 */
function flareUnsafeActive(state: SessionState): boolean {
  if (state.bridgeProfile?.allowUnsafe === true) return true
  return flareState(state).sessionUnsafeGrant === true
}

/**
 * The Flare footer's permission badge (` · perm <preset>`), shown at width ≥ 115.
 *
 * The preset and the SystemOne bypass are two axes, so the badge never hides the second: with
 * `--allow-unsafe` or an `Allow for session` grant active the badge is always `warn` and reads
 * `<preset>+unsafe` (or `unsafe` when no preset is set), so `perm workspace-write` is never
 * shown as if its flagged actions were still being screened.
 */
function flareFooterBadges(state: SessionState, width: number): Span[] {
  if (width < 115) return []
  const preset = state.permissionPreset
  const unsafe = flareUnsafeActive(state)
  if (preset === undefined || preset.length === 0 || preset === 'default') {
    return unsafe ? [{ text: ' · perm unsafe', color: 'warn' }] : []
  }
  if (!unsafe) {
    const color = /(default|read|plan|safe|restrict|manual|ask|none)/i.test(preset) ? 'dim' : 'warn'
    return [{ text: ` · perm ${preset}`, color }]
  }
  return [{ text: ` · perm ${preset}+unsafe`, color: 'warn' }]
}

/**
 * Whether any Flare worker lane of this session is still running: a `scout`/`audit`/
 * `modify` tool call with no matching `tool-result` yet.
 *
 * A running lane animates its spinner and elapsed time from the wall clock, so the TUI
 * keeps its 50 ms tick alive while one is in flight — a worker waiting on a long tool
 * call with no progress events arriving still moves on screen (v0.5.4).
 */
function hasRunningWorkerLane(state: SessionState): boolean {
  const answered = new Set<string>()
  for (const item of state.items) if (item.kind === 'tool-result') answered.add(item.callId)
  return state.items.some(item =>
    item.kind === 'tool-call' && FLARE_WORKER_TOOLS.has(item.name) && !answered.has(item.callId))
}

export const flareProfile: ProfileExtension = {
  id: 'flare',
  commands: [
    { name: '/btw', about: 'ask a read-only side question off the current turn (works while busy)', group: 'Conversation', kind: 'local' },
    { name: '/servers', about: 'browse discovered and saved Flare servers and switch live (/servers [<url>|rm <url>])', group: 'Setup', kind: 'local' },
    {
      name: '/compaction',
      about: 'show or set the Flare compaction threshold (/compaction [0.50-0.95 | 50%-95%])',
      group: 'Model',
      kind: 'local',
      requires: 'flare/set-compaction-threshold',
    },
  ],
  shortcutOverrides: {
    esc: 'stop the model or /btw',
  },
  chrome: {
    // Enter steers the running turn, Tab queues a follow-up for the next one, `/btw` asks a
    // read-only side question — the three things a busy composer can do.
    busyPlaceholder: state => (busyState(state) ? 'Steer (Enter) · queue next (Tab) · /btw' : undefined),
    footerBadges: (state, width) => flareFooterBadges(state, width),
    // The Flare transcript already carries the live activity itself — worker lanes animate
    // their own spinner, elapsed time, tool tail and thinking preview — so the redundant
    // ` ● …` activity row above the composer is omitted and the row goes back to the
    // transcript. The footer's `Working… Ns · Esc abort` status still reports the turn, and
    // `isActivityAnimating` still keeps the tick alive for the animated lanes.
    hideActivityLine: true,
  },
  approval: {
    customizeApproval(approval, state): ApprovalCustomization | undefined {
      const title = flareApprovalTitle(approval.toolName)
      if (title === undefined) return undefined
      const split = flareApprovalPreview(approval.toolName, approval.reason, approval.action)
      return {
        title,
        ...(split.subtitle === undefined ? {} : { subtitle: split.subtitle }),
        ...(split.preview === undefined ? {} : { preview: split.preview }),
        ...(state.bridgeMethods.includes('flare/allow-session')
          ? { extraChoices: [{ label: 'Allow for session', value: 'allowed-session' }] }
          : {}),
      }
    },
    async handleApprovalChoice(value, controller, approvalId = undefined): Promise<boolean> {
      if (value !== 'allowed-session') return false
      const pending = controller.getSnapshot().pendingApproval
      if (pending === undefined) return true
      // The token the choice belongs to: the request the modal painted, named by the
      // controller's opaque id — never the provider's `callId`, which a later request may
      // reuse (Round-5 U03). A request that has since been replaced is not the one to grant
      // for (Round-4 T01).
      const requestId = approvalId ?? pending.id
      if (pending.id !== requestId) return true
      if (!controller.getSnapshot().bridgeMethods.includes('flare/allow-session')) {
        controller.answerApproval('allowed-once', requestId)
        return true
      }
      // Grant first, then revalidate that EXACT token before answering: while the grant was
      // in flight the request may have been answered, cancelled, or replaced — and a later
      // request reusing the same provider `callId` carries a new token, so this grant for the
      // old one can never settle it (Round-5 U03).
      await grantFlareSession(controller.profileHost)
      const live = controller.getSnapshot().pendingApproval
      if (live === undefined || live.id !== requestId) return true
      controller.answerApproval('allowed-once', requestId)
      return true
    },
  },
  tools: {
    isLaneTool: name => FLARE_WORKER_TOOLS.has(name),
    toolArgSummary: (name, args) => flareToolArgSummary(name, args),
    isToolResultFailure: (name, output) => flareWorkerResult(name, output)?.success === false,
    extraDiffCounts(name, output) {
      const flare = flareWorkerResult(name, output)
      return flare === undefined ? undefined : { added: flare.added, removed: flare.removed }
    },
    statusText(result: ToolResultItem): string | undefined {
      const flare = flareWorkerResult(result.name, result.output)
      return flare === undefined ? undefined : statusTextFor(result, flare)
    },
    renderToolLane: (entry: ToolEntry, ctx, folds) => workerLaneLines(entry, ctx, folds),
    renderToolResult(entry, ctx, _open, target) {
      const result = entry.result
      if (result === undefined) return undefined
      const flare = flareWorkerResult(entry.call.name, result.output)
      if (flare === undefined) return undefined
      const failed = result.status === 'error' || flare.success === false
      return flareResultLines(flare, ctx.width, failed, target, ctx.rail === undefined ? undefined : { rail: ctx.rail })
    },
  },
  items: {
    isLiveItem: item => isLiveBtwItem(item),
    renderCustomItem(item, ctx, folds) {
      if (item.kind !== 'btw') return undefined
      return btwLines(item, ctx.width, folds, ctx.expanded, ctx.inTurn === true, ctx.rail)
    },
  },
  exportToolDetails(call, _result, state): string | undefined {
    const record = flareWorkerRecordFor(state.profileState, call.callId)
    return record === undefined ? undefined : workerTraceMarkdown(record)
  },
  exportCustomItem(item, _state): string | undefined {
    if (item.kind !== 'btw') return undefined
    return btwCardMarkdown(item)
  },
  handleCommand(name, _raw, args, controller) {
    if (name === '/btw') {
      void askBtw(controller.profileHost, args)
      return true
    }
    if (name === '/servers') {
      void runServersCommand(controller, args)
      return true
    }
    if (name === '/compaction') {
      void runCompactionCommand(controller, args)
      return true
    }
    return false
  },
  async onEscape(state, controller) {
    // Only a `/btw` card of ours (running or already cancelling) takes the key: with
    // none, Esc belongs to the core (stop the turn, clear the input).
    if (runningBtw(state) === undefined) return undefined
    // Ours either way: a second Esc while the cancel is in flight, or a cancel that
    // fails or loses the race (`cancelled: 0`), must not fall through to aborting the
    // main turn — the card is still ours.
    const cancelled = await cancelBtw(controller.profileHost)
    return cancelled ? { flash: 'btw cancelled' } : {}
  },
  async interruptActiveTool(state, controller) {
    const snapshot = typeof controller.getSnapshot === 'function' ? controller.getSnapshot() : state
    if (!(snapshot.inFlight || snapshot.status === 'running')) return undefined
    if (!Array.isArray(snapshot.bridgeMethods) || !snapshot.bridgeMethods.includes('flare/interrupt-tool')) return undefined
    const host = controller.profileHost
    if (host === undefined || typeof host.request !== 'function') return undefined
    try {
      const result = await host.request('flare/interrupt-tool', { sessionId: snapshot.sessionId }) as { interrupted?: unknown } | undefined
      if (result?.interrupted !== true) return undefined
      return { flash: 'Interrupted active tool (workspace preserved — press Esc again to stop turn)' }
    } catch {
      // A failed stage-one interrupt falls through to the core's full turn cancel.
      return undefined
    }
  },
  isActivityAnimating: state => runningBtw(state) !== undefined || hasRunningWorkerLane(state),
  onNotification(method, params, host) {
    if (method === 'dsh-tui/worker-progress') {
      applyWorkerProgress(host, params)
      return true
    }
    if (method === 'dsh-tui/trunk-progress') {
      applyTrunkProgress(host, params)
      return true
    }
    return false
  },
  // The durable `plugin:flare/worker` records ride in the session log: folding them here
  // is what lets a resumed, forked or rewound session still show what its workers did.
  onSessionEvent(event, host) {
    applyFlareSessionEvent(event, host)
  },
  createExecEvents: () => createFlareExecEvents(),
  onSessionReset(host) {
    resetFlareState(host)
  },
}
