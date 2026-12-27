/**
 * Terminal notifications for turn completion, pending approvals and blocking questions.
 *
 * Pure: terminal detection, protocol selection, payload sanitization and escape formatting
 * are plain functions. The only side effect lives in {@link emitTerminalNotification},
 * which takes injectable `env`, `isTTY` and `write` so tests need no real TTY, and the
 * {@link NotificationTracker} state machine, which turns session snapshots into deduplicated
 * notification drafts with no I/O of its own.
 *
 * Supported protocols:
 * - OSC 777 (`\x1b]777;notify;<title>;<body>\x07`): Ghostty, kitty, VTE terminals and
 *   rxvt-unicode.
 * - OSC 9 (`\x1b]9;<text>\x07`): iTerm2, WezTerm, Windows Terminal and ConEmu.
 * - BEL (`\x07`): the universal fallback, and the safe `auto` choice inside tmux/screen.
 */

export type NotifyProtocol = 'off' | 'bel' | 'osc9' | 'osc777'
export type NotifyMode = 'auto' | NotifyProtocol

/** Every selectable notification mode, in `/config` cycling order (default first). */
export const NOTIFY_MODES: readonly NotifyMode[] = ['auto', 'off', 'bel', 'osc9', 'osc777']
export const DEFAULT_NOTIFY_MODE: NotifyMode = 'auto'

export const MAX_NOTIFY_TITLE_LENGTH = 64
export const MAX_NOTIFY_BODY_LENGTH = 160

export interface TerminalNotification {
  title: string
  body: string
}

export interface NotifyEmitOptions {
  /** Environment used to resolve `auto`; defaults to `process.env`. */
  env?: NodeJS.ProcessEnv
  /** Whether the destination is a TTY; defaults to `process.stdout.isTTY === true`. */
  isTTY?: boolean
  /** Where the formatted sequence goes; defaults to `process.stdout.write`. */
  write?: (sequence: string) => void
}

/** Whether `value` is one of the five supported {@link NotifyMode} strings (strict). */
export function isNotifyMode(value: unknown): value is NotifyMode {
  return typeof value === 'string' && (NOTIFY_MODES as readonly string[]).includes(value)
}

/** Strict parse: a valid mode survives verbatim, anything else falls back to `auto`. */
export function parseNotifyMode(value: unknown): NotifyMode {
  return isNotifyMode(value) ? value : DEFAULT_NOTIFY_MODE
}

function envValue(env: NodeJS.ProcessEnv, key: string): string {
  const value = env[key]
  return typeof value === 'string' ? value : ''
}

function hasEnv(env: NodeJS.ProcessEnv, key: string): boolean {
  return envValue(env, key).trim().length > 0
}

function termText(env: NodeJS.ProcessEnv): string {
  return envValue(env, 'TERM').trim().toLowerCase()
}

function termProgram(env: NodeJS.ProcessEnv): string {
  return envValue(env, 'TERM_PROGRAM').trim().toLowerCase()
}

function inMultiplexer(env: NodeJS.ProcessEnv): boolean {
  if (hasEnv(env, 'TMUX') || hasEnv(env, 'STY')) return true
  const term = termText(env)
  return term.startsWith('screen') || term.startsWith('tmux')
}

/** Terminals whose native notification channel is OSC 777 (`777;notify;title;body`). */
function supportsOsc777(env: NodeJS.ProcessEnv): boolean {
  const program = termProgram(env)
  const term = termText(env)
  if (program === 'ghostty' || hasEnv(env, 'GHOSTTY_RESOURCES_DIR') || term.includes('ghostty')) return true
  if (hasEnv(env, 'KITTY_WINDOW_ID') || term.includes('kitty')) return true
  if (hasEnv(env, 'VTE_VERSION')) return true
  if (hasEnv(env, 'RXVT_UNICODE') || term.includes('rxvt')) return true
  return false
}

/** Terminals whose notification channel is OSC 9 (`9;message`). */
function supportsOsc9(env: NodeJS.ProcessEnv): boolean {
  const program = termProgram(env)
  const term = termText(env)
  if (program === 'iterm.app' || program === 'iterm2') return true
  if (program === 'wezterm' || hasEnv(env, 'WEZTERM_EXECUTABLE') || term.includes('wezterm')) return true
  if (hasEnv(env, 'WT_SESSION')) return true
  if (hasEnv(env, 'ConEmuPID')) return true
  return false
}

/**
 * Resolve the effective notification protocol for a mode and environment.
 *
 * Explicit modes (`off`, `bel`, `osc9`, `osc777`) are returned verbatim. In `auto`:
 * - Inside tmux/screen the answer is `bel`. Neither `programStatus.ts` (OSC 7501) nor the
 *   OSC 52 clipboard helper wraps sequences in a tmux/screen DCS passthrough, and an
 *   unwrapped OSC 9/777 is swallowed by the multiplexer — BEL is forwarded everywhere and
 *   harmless there. Users who configured outer-terminal passthrough can still pin `osc9`
 *   or `osc777` explicitly.
 * - Ghostty, kitty, VTE and rxvt-unicode prefer `osc777`.
 * - iTerm2, WezTerm, Windows Terminal and ConEmu prefer `osc9`.
 * - Anything else (an unknown TTY) falls back to `bel`.
 */
export function resolveNotifyProtocol(mode: NotifyMode, env: NodeJS.ProcessEnv = process.env): NotifyProtocol {
  if (mode === 'off' || mode === 'bel' || mode === 'osc9' || mode === 'osc777') return mode
  // An invalid runtime value behaves like `auto` rather than disabling notifications.
  if (inMultiplexer(env)) return 'bel'
  if (supportsOsc777(env)) return 'osc777'
  if (supportsOsc9(env)) return 'osc9'
  return 'bel'
}

/**
 * Strip escape sequences and control characters that could break out of an OSC payload.
 *
 * Complete OSC / DCS / CSI sequences are removed first (so an injected `ESC ] ... BEL`
 * cannot leak its payload text), then any remaining C0/C1 controls, DEL, ESC, BEL and ST
 * (`ESC \\`) are replaced with spaces. Linear-time regexes only: no nested quantifiers.
 */
function stripEscapes(input: string): string {
  return input
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, ' ')
    .replace(/\x1b[PX^_][^\x1b]*(?:\x1b\\|\x07)/g, ' ')
    .replace(/\x1b\\/g, ' ')
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, ' ')
    .replace(/\x1b[ -/]*[0-~]/g, ' ')
    .replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ')
}

/** Sanitize one notification field: strip escapes/controls, optionally `;`, collapse whitespace. */
function sanitizeField(raw: unknown, stripSemicolons: boolean): string {
  if (typeof raw !== 'string' || raw.length === 0) return ''
  let text = stripEscapes(raw)
  if (stripSemicolons) text = text.replace(/;/g, ' ')
  return text.replace(/\s+/g, ' ').trim()
}

/** Bound text to at most `max` UTF-16 code units without splitting a surrogate pair. */
function boundText(text: string, max: number): string {
  if (text.length <= max) return text
  let cut = text.slice(0, max)
  const last = cut.charCodeAt(cut.length - 1)
  if (last >= 0xd800 && last <= 0xdbff) cut = cut.slice(0, -1)
  return cut.trimEnd()
}

/** The concise notification title: `dsh-tui`, or `dsh-tui (<dir>)` when a directory is known. */
export function notificationTitleForCwd(cwd?: string): string {
  const raw = typeof cwd === 'string' ? cwd : ''
  const trimmed = raw.trim().replace(/[\\/]+$/, '')
  const base = trimmed.length > 0 ? (trimmed.split(/[\\/]/).pop() ?? '') : ''
  const clean = boundText(sanitizeField(base, true), 32)
  return clean.length > 0 ? `dsh-tui (${clean})` : 'dsh-tui'
}

/**
 * Format one sanitized terminal notification escape sequence.
 *
 * Security-critical: every C0/C1 control, ESC, BEL, ST and payload escape sequence is
 * stripped from both fields, semicolons are removed from the OSC 777 title so the field
 * separator cannot be forged, whitespace is normalized to single spaces, and title/body
 * are capped at 64/160 characters. The only control bytes in the result are the protocol
 * prefix ESC/BEL and the terminating BEL.
 */
export function formatTerminalNotification(protocol: NotifyProtocol, payload: TerminalNotification): string {
  if (protocol === 'off') return ''
  if (protocol === 'bel') return '\x07'
  const title = boundText(sanitizeField(payload?.title, protocol === 'osc777'), MAX_NOTIFY_TITLE_LENGTH)
  const body = boundText(sanitizeField(payload?.body, false), MAX_NOTIFY_BODY_LENGTH)
  if (protocol === 'osc9') {
    const text = title.length > 0 && body.length > 0 ? `${title}: ${body}` : body.length > 0 ? body : title
    return `\x1b]9;${text}\x07`
  }
  if (protocol === 'osc777') return `\x1b]777;notify;${title};${body}\x07`
  return ''
}

/**
 * Format and write a terminal notification when `mode` is enabled and the destination is
 * a TTY. Returns `true` when a sequence was written (a closed terminal's write error is
 * swallowed), `false` when the mode/TTY suppressed it.
 */
export function emitTerminalNotification(
  mode: NotifyMode,
  payload: TerminalNotification,
  options: NotifyEmitOptions = {},
): boolean {
  const env = options.env ?? process.env
  const isTTY = options.isTTY ?? process.stdout.isTTY === true
  if (!isTTY || mode === 'off') return false
  const protocol = resolveNotifyProtocol(mode, env)
  if (protocol === 'off') return false
  const sequence = formatTerminalNotification(protocol, payload)
  if (sequence.length === 0) return false
  const write = options.write ?? ((chunk: string): void => { process.stdout.write(chunk) })
  try {
    write(sequence)
    return true
  } catch {
    return false
  }
}

/** One sanitized notification a snapshot transition asked for. */
export interface NotificationDraft extends TerminalNotification {
  kind: 'turn-complete' | 'turn-failed' | 'approval' | 'question'
}

/** The state fields the tracker reads (structurally satisfied by `SessionState`). */
export interface NotificationSnapshot {
  sessionId?: string
  cwd?: string
  status?: string
  inFlight?: boolean
  switching?: boolean
  connecting?: boolean
  stopping?: boolean
  programOutcome?: { state?: string } | null
  items?: ReadonlyArray<{ kind?: string; outcome?: string }>
  pendingApproval?: { id?: string; toolName?: string } | undefined
  pendingQuestion?: {
    id?: string
    requestId?: string
    questions?: ReadonlyArray<{ question?: string }>
  } | undefined
}

function outcomeState(outcome: { state?: string } | null | undefined): string | null {
  if (outcome === undefined || outcome === null) return null
  return typeof outcome.state === 'string' && outcome.state.length > 0 ? outcome.state : null
}

/** Approval labels never carry `reason`/`action`: a tool name is short and command-free. */
function approvalLabel(toolName: unknown): string {
  const clean = boundText(sanitizeField(toolName, true), 48)
  return clean.length > 0 ? clean : 'tool'
}

/**
 * Turn session snapshots into notification drafts, with all suppression and deduplication
 * rules in one pure state machine:
 *
 * - **Turn completion**: only a live busy -> idle transition with a real outcome
 *   (`completed`/`done`/`max-tokens` -> "Turn complete"; `error` -> "Turn failed") fires.
 *   Aborted/interrupted/cancelled endings, `stopping` cancels and `cancelTurn()` stay silent.
 * - **Approval / question**: fire once per stable id (approval `id`, question `id`/`requestId`,
 *   falling back to object identity), so re-renders never double-fire.
 * - **Suppression**: initial snapshots (initial connect/mount), `switching`/`connecting`
 *   (resume, `/sessions`, `/new`, fork, `/rewind` and history replay) and session changes
 *   never fire; pending requests observed during them are recorded as already seen.
 */
export class NotificationTracker {
  private initialized = false
  private sessionId: string | undefined
  private wasBusy = false
  private turnLive = false
  private turnCancelled = false
  private turnBaselineTurnEnds = 0
  private turnBaselineOutcome: string | null = null
  private readonly seenApprovals = new Set<string>()
  private readonly seenQuestions = new Set<string>()
  private readonly objectIds = new WeakMap<object, number>()
  private nextObjectId = 0

  /** The user aborted the active turn (`Esc` / `Ctrl+C`): its idle transition is silent. */
  cancelTurn(): void {
    this.turnCancelled = true
  }

  /** Feed one snapshot (every controller state update, in order) and collect its drafts. */
  observe(snapshot: NotificationSnapshot): NotificationDraft[] {
    const drafts: NotificationDraft[] = []
    const title = notificationTitleForCwd(snapshot.cwd)
    const busy = snapshot.inFlight === true || snapshot.status === 'running'
    const switching = snapshot.switching === true || snapshot.connecting === true
    const sessionId = typeof snapshot.sessionId === 'string' && snapshot.sessionId.length > 0
      ? snapshot.sessionId
      : undefined

    if (!this.initialized) {
      this.initialized = true
      this.sessionId = sessionId
      this.resetTurn(snapshot)
      this.wasBusy = busy && !switching
      if (busy && !switching) this.armTurn(snapshot)
      // Whatever was already on screen at mount (a resumed approval/question) is baseline,
      // never a fresh notification.
      this.markPendingSeen(snapshot)
      return drafts
    }

    if (sessionId !== undefined && this.sessionId !== undefined && sessionId !== this.sessionId) {
      // A session switch (/resume, /sessions, /new, fork, /rewind): the new transcript may
      // be replayed history, and requests already pending belong to the switch.
      this.sessionId = sessionId
      this.resetTurn(snapshot)
      this.wasBusy = busy && !switching
      if (busy && !switching) this.armTurn(snapshot)
      this.markPendingSeen(snapshot)
      return drafts
    }
    if (sessionId !== undefined) this.sessionId = sessionId

    if (switching) {
      // Resume/replay/rewind in flight: never notify and never arm a turn on replayed state.
      this.resetTurn(snapshot)
      this.wasBusy = false
      this.markPendingSeen(snapshot)
      return drafts
    }

    this.observeApproval(snapshot, title, drafts)
    this.observeQuestion(snapshot, title, drafts)

    if (busy) {
      if (!this.wasBusy) this.armTurn(snapshot)
      if (snapshot.stopping === true) this.turnCancelled = true
    } else if (this.wasBusy) {
      if (this.turnLive && !this.turnCancelled && snapshot.stopping !== true) {
        const outcome = this.newTurnOutcome(snapshot)
        if (outcome === 'error') drafts.push({ kind: 'turn-failed', title, body: 'Turn failed' })
        else if (outcome === 'complete') drafts.push({ kind: 'turn-complete', title, body: 'Turn complete' })
      }
      this.resetTurn(snapshot)
    }
    this.wasBusy = busy
    return drafts
  }

  private resetTurn(snapshot: NotificationSnapshot): void {
    this.turnLive = false
    this.turnCancelled = false
    this.turnBaselineTurnEnds = this.countTurnEnds(snapshot)
    this.turnBaselineOutcome = outcomeState(snapshot.programOutcome)
  }

  private armTurn(snapshot: NotificationSnapshot): void {
    this.turnLive = true
    this.turnCancelled = false
    this.turnBaselineTurnEnds = this.countTurnEnds(snapshot)
    this.turnBaselineOutcome = outcomeState(snapshot.programOutcome)
  }

  private countTurnEnds(snapshot: NotificationSnapshot): number {
    let count = 0
    for (const item of snapshot.items ?? []) if (item.kind === 'turn-end') count += 1
    return count
  }

  private newTurnOutcome(snapshot: NotificationSnapshot): 'complete' | 'error' | 'aborted' | undefined {
    const items = snapshot.items ?? []
    const turnEnds = items.filter(item => item.kind === 'turn-end')
    const end = turnEnds.length > this.turnBaselineTurnEnds ? turnEnds[turnEnds.length - 1] : undefined
    if (end !== undefined) {
      const outcome = typeof end.outcome === 'string' ? end.outcome : ''
      if (outcome === 'error') return 'error'
      if (outcome === 'aborted' || outcome === 'interrupted' || outcome === 'cancelled' || outcome === 'forked') return 'aborted'
      if (outcome === 'completed' || outcome === 'max-tokens') return 'complete'
      if (outcome.length > 0) return 'complete'
    }
    const state = outcomeState(snapshot.programOutcome)
    if (state !== null && state !== this.turnBaselineOutcome) {
      if (state === 'error') return 'error'
      if (state === 'idle') return 'aborted'
      if (state === 'done' || state === 'blocked') return 'complete'
    }
    return undefined
  }

  private observeApproval(snapshot: NotificationSnapshot, title: string, drafts: NotificationDraft[]): void {
    const approval = snapshot.pendingApproval
    if (approval === undefined) return
    const key = this.approvalKey(approval)
    if (!this.remember(this.seenApprovals, key)) return
    drafts.push({ kind: 'approval', title, body: `Approval needed: ${approvalLabel(approval.toolName)}` })
  }

  private observeQuestion(snapshot: NotificationSnapshot, title: string, drafts: NotificationDraft[]): void {
    const question = snapshot.pendingQuestion
    if (question === undefined) return
    const key = this.questionKey(question)
    if (!this.remember(this.seenQuestions, key)) return
    drafts.push({ kind: 'question', title, body: 'Input needed' })
  }

  private markPendingSeen(snapshot: NotificationSnapshot): void {
    const approval = snapshot.pendingApproval
    if (approval !== undefined) this.remember(this.seenApprovals, this.approvalKey(approval))
    const question = snapshot.pendingQuestion
    if (question !== undefined) this.remember(this.seenQuestions, this.questionKey(question))
  }

  private approvalKey(approval: { id?: string }): string {
    if (typeof approval.id === 'string' && approval.id.length > 0) return approval.id
    return this.objectKey(approval)
  }

  private questionKey(question: { id?: string; requestId?: string }): string {
    if (typeof question.id === 'string' && question.id.length > 0) return question.id
    if (typeof question.requestId === 'string' && question.requestId.length > 0) return `request:${question.requestId}`
    return this.objectKey(question)
  }

  private objectKey(value: object): string {
    let id = this.objectIds.get(value)
    if (id === undefined) {
      this.nextObjectId += 1
      id = this.nextObjectId
      this.objectIds.set(value, id)
    }
    return `object:${id}`
  }

  /** Add `key` to a dedupe set while keeping it bounded for long sessions. */
  private remember(set: Set<string>, key: string): boolean {
    if (set.has(key)) return false
    set.add(key)
    if (set.size > 512) {
      const oldest = set.values().next().value
      if (typeof oldest === 'string') set.delete(oldest)
    }
    return true
  }
}
