/**
 * The Flare profile: everything the TUI adds for a profile that mounts
 * the Flare plugins (`plugins/flare/`) — `/btw`, Esc-cancelling a side question, worker lanes,
 * `Allow for session` approvals, worker progress and trunk drafts.
 *
 * The core knows none of this: it resolves the active profile through
 * `resolveProfile()` and calls these hooks.
 */
import { markdownFence } from '../../core/export.js'
import type { Item, SessionState } from '../../core/session.js'
import { APPROVAL_TRUNCATED_WARNING_TEXT } from '../../ui/chrome.js'
import { duration, type Span } from '../../ui/text.js'
import type { ActivityStatus, ApprovalCustomization, ProfileExtension, ToolEntry, ToolResultItem } from '../types.js'
import { btwLines, flareResultLines, statusTextFor, workerActivityRows, workerLaneLines, workerThinkingTitle } from './render.js'
import { runServersCommand } from './servers.js'
import {
  applyFlareSessionEvent, applyTrunkProgress, applyWorkerProgress, askBtw, cancelBtw, flareWorkerRecordFor,
  grantFlareSession, resetFlareState, type FlareWorkerRecord,
} from './state.js'
import { FLARE_WORKER_TOOLS, flareToolArgSummary, flareWorkerResult } from './tools.js'

function busyState(state: SessionState): boolean {
  return state.inFlight || state.status === 'running'
}

function runningBtw(state: SessionState): Extract<SessionState['items'][number], { kind: 'btw' }> | undefined {
  return [...state.items].reverse().find(
    (item): item is Extract<SessionState['items'][number], { kind: 'btw' }> =>
      item.kind === 'btw' && (item.status === 'running' || item.status === 'cancelling'),
  )
}

const FLARE_APPROVAL_TITLES: Record<string, string> = {
  flare_shell: 'flare worker shell command',
  flare_file_op: 'flare worker file operation',
}

function flareApprovalTitle(toolName: string): string | undefined {
  return FLARE_APPROVAL_TITLES[toolName]
}

/**
 * Split a Flare approval's reason into the safety verdict (the modal's subtitle) and a
 * prominent preview of the action itself.
 *
 * `plugins/flare/src/safety.js` sends `${verdict} · ${describeActionDetail(action)}`, where
 * the action reads `command: <raw cmd> (cwd <dir>)` for a shell command or `<op>: <raw path>`
 * for a file operation, with `\n⚠ command truncated …` appended after the `(cwd …)` suffix
 * once the payload hit its cap. The separator is searched for at a point where what follows looks
 * like one of those, so a ` · ` inside the command itself never splits in the wrong place.
 * Anything that does not match leaves the reason as the subtitle alone.
 *
 * The action payload is passed through byte for byte: no clipping (a 200-character command
 * still shows its `… | sh` tail in the `v` inspect view), no whitespace collapsing and no
 * newline folding. Only the *rows* are structured — a multi-line command becomes one preview
 * row per line, so a `#` comment on line 1 can never make line 2 look commented out, and the
 * modal's row cap (with its `…` truncation marker) plus `v` are what handle long commands.
 * Control characters are escaped centrally in `chrome.ts`'s `normalizeApprovalPreview`, so a
 * raw `\r` here renders as `␍` and raises the warning row.
 */
function flareApprovalPreview(
  toolName: string,
  reason: string | undefined,
): { subtitle?: string; preview?: Span[][] } {
  if (typeof reason !== 'string' || reason.length === 0) return {}
  const separator = ' · '
  let at = -1
  for (let index = reason.indexOf(separator); index >= 0; index = reason.indexOf(separator, index + 1)) {
    const following = reason.slice(index + separator.length).replace(/^[ \t]+/, '')
    if (/^command:/.test(following) || /^[A-Za-z][\w-]*:\s/.test(following)) { at = index; break }
  }
  if (at <= 0) return {}
  // The verdict is a one-line subtitle: newlines and blank runs collapse to single spaces.
  const verdict = reason.slice(0, at).trim().replace(/\s+/g, ' ')
  // Strip the separator's own padding only: the action payload keeps every byte after it.
  const action = reason.slice(at + separator.length).replace(/^[ \t]+/, '')
  if (verdict.length === 0 || action.length === 0) return {}
  if (toolName === 'flare_shell') {
    const shell = /^command: ?([\s\S]*)$/.exec(action)
    if (shell === null) return {}
    let body = shell[1] ?? ''
    // `safety.js` stamps a capped payload with its truncation notice on its own line AFTER
    // the `(cwd …)` suffix. Peel that line off first so the suffix stays last and the notice
    // becomes a row the modal recognises and hoists to the top as the truncation warning.
    let truncated = false
    if (body.endsWith(`\n${APPROVAL_TRUNCATED_WARNING_TEXT}`)) {
      truncated = true
      body = body.slice(0, body.length - APPROVAL_TRUNCATED_WARNING_TEXT.length - 1)
    }
    let cwd: string | undefined
    // A literal space separates the command from `(cwd <dir>)`: matching `\s+` would eat a
    // trailing `\r`/`\n` of the command itself, which is exactly what must stay visible.
    // The prefix is greedy so the LAST ` (cwd ` splits (the suffix `safety.js` appends, not a
    // `(cwd …)` inside the command), and the value is greedy so a directory carrying `(` or
    // `)` (`a(b)`, `x)`) round-trips instead of failing the parse and leaking the suffix into
    // the command rows.
    const withCwd = /^(.*) +\(cwd[ \t]+(.+)\)$/s.exec(body)
    if (withCwd !== null) {
      body = withCwd[1] ?? ''
      cwd = withCwd[2]?.trim()
    }
    // One row per line. Pure space/tab lines are dropped (the renderer would drop them and
    // they hide the tail); a line carrying a control character is kept even if "blank".
    const lines = body.split('\n').filter(line => !/^[ \t]*$/.test(line))
    if (lines.length === 0) return {}
    const preview: Span[][] = []
    // The `cwd` row leads the payload: the modal's row cap keeps the FIRST rows, so a
    // 5,000-line command would otherwise push the directory out of the preview entirely
    // (safety.js appends it after the command, so it is the first row to be dropped).
    if (cwd !== undefined && cwd.length > 0) preview.push([{ text: `cwd ${cwd}`, dim: true }])
    lines.forEach((line, index) => {
      preview.push(
        index === 0
          ? [{ text: '$ ', color: 'shell', bold: true }, { text: line, color: 'code' }]
          : [{ text: '  ', dim: true }, { text: line, color: 'code' }],
      )
    })
    // The notice is a row of its own so `chrome.ts` hoists it to a top-level warning row
    // instead of letting it read as one more line of the command.
    if (truncated) {
      preview.push([{ text: '  ', dim: true }, { text: APPROVAL_TRUNCATED_WARNING_TEXT, color: 'code' }])
    }
    return { subtitle: verdict, preview }
  }
  const file = /^([A-Za-z][\w-]*):[ \t]*([\s\S]*)$/.exec(action)
  if (file === null) return {}
  const op = file[1] ?? 'access'
  const path = file[2] ?? ''
  if (path.trim().length === 0) return {}
  // One row per line, exactly like a shell command: a capped payload carries the
  // `⚠ command truncated …` notice on its own line, and a dedicated row is what lets the
  // modal hoist it to the top as the truncation warning instead of burying it in the path.
  const pathLines = path.split('\n').filter(line => !/^[ \t]*$/.test(line))
  if (pathLines.length === 0) return {}
  return {
    subtitle: verdict,
    preview: pathLines.map((line, index) => (
      index === 0
        ? [{ text: `${op}: `, color: 'warn', bold: true }, { text: line, color: 'code' }]
        : [{ text: '  ', dim: true }, { text: line, color: 'code' }]
    )),
  }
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

/** A fenced Markdown block around `text`, with a fence longer than anything inside it. */
function fencedMarkdown(text: string, language = 'text'): string {
  const body = text.endsWith('\n') ? text.slice(0, -1) : text
  const fence = markdownFence(body)
  return `${fence}${language}\n${body}\n${fence}`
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

/** A `/btw` side-question card as a Markdown section for `/export`. */
function btwCardMarkdown(item: Extract<Item, { kind: 'btw' }>): string {
  const parts: string[] = ['### Side question (`/btw`)']
  parts.push(`**Question:** ${item.question}`)
  const statusBits: string[] = [item.status]
  if (item.durationMs !== undefined) statusBits.push(exportDuration(item.durationMs))
  parts.push(`**Status:** ${statusBits.join(' · ')}`)
  const output = item.output ?? ''
  if (output.trim().length > 0) parts.push(fencedMarkdown(output))
  return parts.join('\n\n')
}

export const flareProfile: ProfileExtension = {
  id: 'flare',
  commands: [
    { name: '/btw', about: 'ask a read-only side question off the current turn (works while busy)', group: 'Conversation', kind: 'local' },
    { name: '/servers', about: 'browse discovered and saved Flare servers and switch live (/servers [<url>|rm <url>])', group: 'Setup', kind: 'local' },
  ],
  shortcutOverrides: {
    esc: 'stop the model or /btw',
  },
  chrome: {
    // Enter steers the running turn, Tab queues a follow-up for the next one, `/btw` asks a
    // read-only side question — the three things a busy composer can do.
    busyPlaceholder: state => (busyState(state) ? 'Steer (Enter) · queue next (Tab) · /btw' : undefined),
    activityStatus(state, runningTool, nowMs): ActivityStatus | undefined {
      const mainBusy = busyState(state)
      const worker = runningTool === undefined ? undefined : state.workerProgress?.[runningTool.callId]
      if (mainBusy && worker !== undefined) {
        const verb = worker.kind === 'scout'
          ? 'Scouting'
          : worker.kind === 'audit'
            ? 'Auditing'
            : worker.kind === 'modify' ? 'Modifying' : 'Working'
        // The lane already lists the worker's tool calls, so the activity line shows
        // what the worker is thinking instead: its `**Title**` line or the first line
        // of its live reasoning, falling back to the newest rolled tool call.
        const thinking = workerThinkingTitle(worker.reasoning)
        const rows = workerActivityRows(worker)
        const label = thinking.length > 0 ? thinking : rows[rows.length - 1]?.text
        return { doing: label === undefined || label.length === 0 ? verb : `${verb} · ${label}` }
      }
      const btw = runningBtw(state)
      if (!mainBusy && btw !== undefined) {
        const last = btw.steps[btw.steps.length - 1]
        return {
          doing: last === undefined ? 'btw' : `btw · ${last}`,
          parts: [
            duration(Math.max(0, (nowMs - btw.startedAt) / 1000)),
            btw.status === 'cancelling' ? 'cancelling' : 'esc to cancel',
          ],
        }
      }
      return undefined
    },
  },
  approval: {
    customizeApproval(approval, state): ApprovalCustomization | undefined {
      const title = flareApprovalTitle(approval.toolName)
      if (title === undefined) return undefined
      const split = flareApprovalPreview(approval.toolName, approval.reason)
      return {
        title,
        ...(split.subtitle === undefined ? {} : { subtitle: split.subtitle }),
        ...(split.preview === undefined ? {} : { preview: split.preview }),
        ...(state.bridgeMethods.includes('flare/allow-session')
          ? { extraChoices: [{ label: 'Allow for session', value: 'allowed-session' }] }
          : {}),
      }
    },
    async handleApprovalChoice(value, controller): Promise<boolean> {
      if (value !== 'allowed-session') return false
      const pending = controller.getSnapshot().pendingApproval
      if (pending === undefined) return true
      if (!controller.getSnapshot().bridgeMethods.includes('flare/allow-session')) {
        controller.answerApproval('allowed-once', pending.id)
        return true
      }
      // Grant first, then answer exactly the request the modal was showing: another
      // request may have arrived, or this one may have been answered, while the grant
      // was in flight.
      await grantFlareSession(controller.profileHost)
      controller.answerApproval('allowed-once', pending.id)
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
      return flareResultLines(flare, ctx.width, failed, target)
    },
  },
  items: {
    isLiveItem: item => item.kind === 'btw' && (item.status === 'running' || item.status === 'cancelling'),
    renderCustomItem(item, ctx, folds) {
      if (item.kind !== 'btw') return undefined
      return btwLines(item, ctx.width, folds, ctx.expanded, ctx.inTurn === true)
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
  isActivityAnimating: state => runningBtw(state) !== undefined,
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
  onSessionReset(host) {
    resetFlareState(host)
  },
}
