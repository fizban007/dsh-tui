import { describe, expect, it } from 'vitest'
import {
  PROGRAM_STATUS_CLEAR, ProgramStatusReporter, deriveProgramStatus, deriveSessionProgramStatus, encodeProgramStatus,
  turnOutcomeFromReason,
} from '../src/core/programStatus.js'

const decode = (seq: string): string => {
  const match = /:msg=([A-Za-z0-9+/=]+)/.exec(seq)
  return match === null ? '' : Buffer.from(match[1] ?? '', 'base64').toString('utf8')
}

describe('OSC 7501 program status', () => {
  it('encodes root reports with app and base64 msg, stripping controls', () => {
    const seq = encodeProgramStatus({ state: 'blocked', kind: 'permission', msg: 'Allow\ncommand?\u0085 x' })
    expect(seq.startsWith('\x1b]7501;state=blocked:app=dsh-tui:kind=permission:msg=')).toBe(true)
    expect(seq.endsWith('\x1b\\')).toBe(true)
    expect(decode(seq)).toBe('Allow command? x')
    expect(encodeProgramStatus({ state: 'working', kind: 'permission' })).toBe('\x1b]7501;state=working:app=dsh-tui\x1b\\')
    expect(decode(encodeProgramStatus({ state: 'error', msg: 'x'.repeat(5000) })).length).toBeLessThanOrEqual(2048)
    expect(PROGRAM_STATUS_CLEAR).toBe('\x1b]7501;state=clear\x1b\\')
  })

  it('derives blocked prompts first, then working, then the last outcome', () => {
    expect(deriveProgramStatus({
      busy: true, approval: { toolName: 'bash', reason: 'permission needed' }, question: 'Which?', outcome: { state: 'done' },
    })).toEqual({ state: 'blocked', kind: 'permission', msg: 'Allow bash? permission needed' })
    expect(deriveProgramStatus({ busy: true, approval: { toolName: 'flare_shell', reason: 'low score' } }).msg).toBe('Allow flare_shell? low score')
    expect(deriveProgramStatus({ busy: true, question: 'Which file?' })).toEqual({ state: 'blocked', kind: 'question', msg: 'Which file?' })
    expect(deriveProgramStatus({ busy: true })).toEqual({ state: 'working' })
    expect(deriveProgramStatus({ busy: false, outcome: { state: 'done' } })).toEqual({ state: 'done' })
    expect(deriveProgramStatus({ busy: false, outcome: { state: 'error', msg: 'boom' } })).toEqual({ state: 'error', msg: 'boom' })
    expect(deriveProgramStatus({ busy: false })).toEqual({ state: 'idle' })
  })

  it('maps session state and dsh turn-end reasons', () => {
    expect(deriveSessionProgramStatus({
      status: 'idle', inFlight: false, pendingQuestion: { questions: [{ question: 'Continue?' }] },
    })).toEqual({ state: 'blocked', kind: 'question', msg: 'Continue?' })
    expect(turnOutcomeFromReason({ kind: 'completed' })).toEqual({ state: 'done' })
    expect(turnOutcomeFromReason({ kind: 'max-tokens' })).toEqual({ state: 'done' })
    expect(turnOutcomeFromReason({ kind: 'aborted' })).toEqual({ state: 'idle' })
    expect(turnOutcomeFromReason({ kind: 'interrupted' })).toEqual({ state: 'idle' })
    expect(turnOutcomeFromReason({ kind: 'forked' })).toEqual({ state: 'idle' })
    expect(turnOutcomeFromReason({ kind: 'blocked' })).toEqual({ state: 'blocked' })
    expect(turnOutcomeFromReason({ kind: 'error', error: { message: 'boom' } })).toEqual({ state: 'error', msg: 'boom' })
    expect(turnOutcomeFromReason({ kind: 'error' })).toEqual({ state: 'error' })
    expect(turnOutcomeFromReason(undefined)).toEqual({ state: 'idle' })
  })

  it('reporter writes only changed states and clears once through the sync writer', () => {
    const out: string[] = []
    const cleared: string[] = []
    const reporter = new ProgramStatusReporter({
      enabled: true,
      write: seq => { out.push(seq) },
      clearWrite: seq => { cleared.push(seq) },
    })
    reporter.sync({ state: 'idle' })
    reporter.sync({ state: 'idle' })
    reporter.sync({ state: 'working' })
    expect(out).toEqual([
      '\x1b]7501;state=idle:app=dsh-tui\x1b\\',
      '\x1b]7501;state=working:app=dsh-tui\x1b\\',
    ])
    reporter.clear()
    reporter.clear()
    expect(cleared).toEqual([PROGRAM_STATUS_CLEAR])
    const disabled = new ProgramStatusReporter({ enabled: false, write: () => { throw new Error('no') }, clearWrite: () => { throw new Error('no') } })
    expect(() => disabled.sync({ state: 'idle' })).not.toThrow()
    expect(() => disabled.clear()).not.toThrow()
  })
})
