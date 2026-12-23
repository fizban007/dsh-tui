/** OSC 7501 Program Status Protocol (https://www.superlogical.com/rex/docs/build/program-status). */

export type ProgramState = 'blocked' | 'done' | 'error' | 'idle' | 'working'
export type BlockedKind = 'auth' | 'permission' | 'question'

export interface ProgramStatus {
  state: ProgramState
  kind?: BlockedKind
  msg?: string
}

/** How a finished turn should be reported once the TUI is idle again. */
export type ProgramTurnOutcome = { state: 'blocked' | 'done' | 'error' | 'idle'; kind?: BlockedKind; msg?: string }

export const PROGRAM_STATUS_APP = 'dsh-tui'
/** Removes every root and child record this program left on the terminal. */
export const PROGRAM_STATUS_CLEAR = '\x1b]7501;state=clear\x1b\\'
const MAX_MESSAGE_BYTES = 2048
// The spec discards a whole report whose decoded msg carries C0, DEL or C1 controls.
const CONTROLS = /[\u0000-\u001f\u007f-\u009f]+/g

export interface ProgramStatusSession {
  status: 'idle' | 'running'
  inFlight: boolean
  pendingApproval?: { toolName: string; reason?: string }
  pendingQuestion?: { questions: Array<{ question: string }> }
  programOutcome?: ProgramTurnOutcome | null
}

function cleanMessage(msg: string): string {
  const line = msg.replace(CONTROLS, ' ').split(/\s+/).filter(Boolean).join(' ')
  if (line.length === 0) return ''
  const bytes = Buffer.from(line, 'utf8')
  if (bytes.length <= MAX_MESSAGE_BYTES) return line
  // Drop a code point the byte cap cut in half.
  return new TextDecoder('utf-8', { fatal: false }).decode(bytes.subarray(0, MAX_MESSAGE_BYTES)).replace(/\uFFFD$/, '')
}

/** Encode one root-record report. Text values are base64 UTF-8 with controls replaced by spaces. */
export function encodeProgramStatus(status: ProgramStatus, app: string = PROGRAM_STATUS_APP): string {
  const pairs = [`state=${status.state}`, `app=${app}`]
  if (status.state === 'blocked' && status.kind !== undefined) pairs.push(`kind=${status.kind}`)
  const msg = cleanMessage(status.msg ?? '')
  if (msg.length > 0) pairs.push(`msg=${Buffer.from(msg, 'utf8').toString('base64')}`)
  return `\x1b]7501;${pairs.join(':')}\x1b\\`
}

function approvalMessage(approval: { toolName: string; reason?: string }): string {
  const name = approval.toolName.replace(/\s+/g, ' ').trim() || 'tool'
  const reason = (approval.reason ?? '').replace(/\s+/g, ' ').trim()
  if (reason.length === 0) return `Allow ${name}?`
  if (reason.toLowerCase().includes(name.toLowerCase())) return reason
  return `Allow ${name}? ${reason}`
}

export function deriveProgramStatus(input: {
  busy: boolean
  approval?: { toolName: string; reason?: string }
  question?: string
  outcome?: ProgramTurnOutcome | null
}): ProgramStatus {
  if (input.approval !== undefined) {
    return { state: 'blocked', kind: 'permission', msg: approvalMessage(input.approval) }
  }
  if (input.question !== undefined && input.question.length > 0) {
    return { state: 'blocked', kind: 'question', msg: input.question }
  }
  if (input.busy) return { state: 'working' }
  const outcome = input.outcome
  if (outcome !== undefined && outcome !== null) {
    return {
      state: outcome.state,
      ...(outcome.kind === undefined ? {} : { kind: outcome.kind }),
      ...(outcome.msg === undefined ? {} : { msg: outcome.msg }),
    }
  }
  return { state: 'idle' }
}

export function deriveSessionProgramStatus(state: ProgramStatusSession): ProgramStatus {
  const question = state.pendingQuestion?.questions[0]?.question
  return deriveProgramStatus({
    busy: state.inFlight || state.status === 'running',
    ...(state.pendingApproval === undefined ? {} : { approval: state.pendingApproval }),
    ...(question === undefined ? {} : { question }),
    ...(state.programOutcome === undefined ? {} : { outcome: state.programOutcome }),
  })
}

/** Map a dsh turn/end reason onto the status left behind while idle. */
export function turnOutcomeFromReason(rawReason: unknown): ProgramTurnOutcome {
  const reason = rawReason !== null && typeof rawReason === 'object' ? rawReason as Record<string, any> : undefined
  const kind = typeof rawReason === 'string' ? rawReason : String(reason?.kind ?? 'ended')
  switch (kind) {
    case 'completed':
    case 'max-tokens':
      return { state: 'done' }
    case 'aborted':
    case 'interrupted':
    case 'forked':
      return { state: 'idle' }
    case 'blocked':
      return { state: 'blocked' }
    case 'error': {
      const failure = reason?.error
      const raw = failure?.message ?? reason?.reason ?? reason?.message
      const msg = typeof raw === 'string' ? raw : raw === undefined ? undefined : JSON.stringify(raw)
      return { state: 'error', ...(msg === undefined || msg.length === 0 ? {} : { msg }) }
    }
    default:
      return { state: 'idle' }
  }
}

export interface ProgramStatusReporterOptions {
  enabled: boolean
  write: (sequence: string) => void
  clearWrite: (sequence: string) => void
}

/** Writes only changed status reports; clear() is idempotent and synchronous for exit handlers. */
export class ProgramStatusReporter {
  private last = ''
  private reported = false

  constructor(private readonly options: ProgramStatusReporterOptions) {}

  sync(status: ProgramStatus): void {
    if (!this.options.enabled) return
    const seq = encodeProgramStatus(status)
    if (seq === this.last) return
    this.last = seq
    try {
      this.options.write(seq)
      this.reported = true
    } catch {
      /* terminal closed */
    }
  }

  clear(): void {
    if (!this.options.enabled || !this.reported) return
    this.reported = false
    this.last = ''
    try {
      this.options.clearWrite(PROGRAM_STATUS_CLEAR)
    } catch {
      /* terminal closed */
    }
  }
}
