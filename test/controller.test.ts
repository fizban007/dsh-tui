import { describe, expect, it, vi } from 'vitest'
import { execFileSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SessionController } from '../src/ui/controller.js'
import { askBtw, cancelBtw } from '../src/profiles/flare/state.js'
import { flareProfile } from '../src/profiles/flare/index.js'
import { dstProfile } from '../src/profiles/dst/index.js'
import { checkpointMetaPath, checkpointMissReason, checkpointPinRef, checkpointsPath, ensureCheckpointTreeAvailable, gitTreeSnapshot, loadCheckpoints, loadPendingRewind, MAX_CHECKPOINTS_PER_SESSION, recordCaptureFailure, resetCaptureFailures, saveCheckpoint, savePendingRewind, saveRewindState, unpinSessionCheckpointTrees } from '../src/state/checkpoints.js'
import * as checkpointState from '../src/state/checkpoints.js'
import { makeFakeConnection as fakeConnection } from './support/fixtures.js'

describe('SessionController', () => {
  it('turns a prompt and stream deltas into transcript items', async () => {
    const { connection, notify } = fakeConnection()
    const controller = new SessionController(connection)
    const sessionId = controller.getSnapshot().sessionId
    expect(controller.getSnapshot().items[0]).toMatchObject({ kind: 'banner', target: 'flare', profile: 'flare', model: 'local-model', provider: 'flare' })
    expect(controller.getSnapshot().target).toBe('flare')
    await controller.submit('hi')
    expect(controller.getSnapshot().items.find(item => item.kind === 'user')).toMatchObject({ kind: 'user', text: 'hi' })
    notify('session.status', { sessionId, status: 'running' })
    notify('dsh-tui/stream', { sessionId, chunk: { type: 'reasoning-delta', text: 'think' } })
    notify('dsh-tui/stream', { sessionId, chunk: { type: 'text-delta', text: 'hel' } })
    notify('dsh-tui/stream', { sessionId, chunk: { type: 'text-delta', text: 'lo' } })
    expect(controller.getSnapshot().live).toMatchObject({ reasoning: 'think', text: 'hello' })
    notify('session.event', { sessionId, event: { type: 'assistant/message', data: { message: { content: [{ type: 'reasoning', text: 'think' }, { type: 'text', text: 'hello' }] }, usage: { inputTokens: 5, outputTokens: 2 } } } })
    const state = controller.getSnapshot()
    expect(state.live).toEqual({ reasoning: '', text: '', tools: {} })
    expect(state.items.filter(item => item.kind !== 'banner').map(item => item.kind)).toEqual(['user', 'reasoning', 'assistant'])
    expect(state.usage).toEqual({ inputTokens: 5, outputTokens: 2 })
    controller.setThinking('off')
    expect(controller.getSnapshot().thinking).toBe('off')
    notify('session.status', { sessionId, status: 'idle' })
    expect(controller.getSnapshot().status).toBe('idle')
  })

  it('appends tool calls and results with diffs', async () => {
    const { connection, notify } = fakeConnection()
    const controller = new SessionController(connection)
    const sessionId = controller.getSnapshot().sessionId
    notify('session.event', { sessionId, event: { type: 'tool/call', data: { callId: 'c1', name: 'bash', arguments: '{"command":"ls"}' } } })
    notify('session.event', { sessionId, event: { type: 'tool/result', data: { message: { toolCallId: 'c1', content: [{ type: 'text', text: 'file.txt' }] } } } })
    const items = controller.getSnapshot().items.filter(item => item.kind !== 'banner')
    expect(items.map(item => item.kind)).toEqual(['tool-call', 'tool-result'])
    expect(items[1]).toMatchObject({ callId: 'c1', name: 'bash', status: 'ok', output: 'file.txt' })
    notify('session.event', { sessionId, event: { type: 'tool/call', data: { callId: 'c2', name: 'edit', arguments: '{"file_path":"a.txt"}' } } })
    notify('session.event', { sessionId, event: { type: 'tool/result', data: { message: { toolCallId: 'c2', content: [{ type: 'text', text: 'Updated file' }] }, meta: { diffs: [{ path: '/tmp/a.txt', oldText: 'a', newText: 'b' }] } } } })
    const edited = controller.getSnapshot().items.find(item => item.kind === 'tool-result' && item.callId === 'c2')
    expect(edited).toMatchObject({ name: 'edit', status: 'ok', diffs: [{ path: '/tmp/a.txt', oldText: 'a', newText: 'b' }] })
  })

  it('tracks flare worker progress per call and clears it when the result arrives', async () => {
    const { connection, notify } = fakeConnection()
    const controller = new SessionController(connection)
    const sessionId = controller.getSnapshot().sessionId
    notify('session.event', { sessionId, event: { type: 'tool/call', data: { callId: 'w1', name: 'scout', arguments: '{"question":"q"}' } } })
    notify('dsh-tui/worker-progress', { sessionId, callId: 'w1', kind: 'scout', phase: 'start', round: 0 })
    notify('dsh-tui/worker-progress', { sessionId, callId: 'w1', kind: 'scout', phase: 'round', round: 1 })
    notify('dsh-tui/worker-progress', { sessionId, callId: 'w1', kind: 'scout', phase: 'tool', round: 1, tool: 'read', summary: 'a.ts:1-2' })
    notify('dsh-tui/worker-progress', { sessionId, callId: 'w1', kind: 'scout', phase: 'nudge', round: 1, message: 'Redundant read' })
    notify('dsh-tui/worker-progress', { sessionId: 'other', callId: 'w1', kind: 'scout', phase: 'tool', round: 2, tool: 'shell', summary: 'ls' })
    expect(controller.getSnapshot().workerProgress?.['w1']).toMatchObject({
      kind: 'scout', phase: 'nudge', round: 1,
      steps: ['round 1', 'read a.ts:1-2', 'nudge: Redundant read'],
    })
    notify('session.event', { sessionId, event: { type: 'tool/result', data: { message: { toolCallId: 'w1', content: [{ type: 'text', text: 'success: true\nSummary: ok' }] } } } })
    expect(controller.getSnapshot().workerProgress?.['w1']).toBeUndefined()
  })

  it('renders a batch-level notice event as a transcript notice, with no lane', async () => {
    const { connection, notify } = fakeConnection()
    const controller = new SessionController(connection)
    const sessionId = controller.getSnapshot().sessionId
    // A modify batch that settled with no sibling awaiting it reports phase 'notice';
    // no worker lane owns it, so it must land in the transcript instead.
    notify('dsh-tui/worker-progress', {
      sessionId, callId: '', kind: 'modify', phase: 'notice',
      message: 'modify batch failed after 1 sibling(s) never reported: merge conflicted hard', level: 'err',
    })
    notify('dsh-tui/worker-progress', { sessionId, callId: '', kind: 'modify', phase: 'notice', message: '  spaced   out  ' })
    notify('dsh-tui/worker-progress', { sessionId, callId: '', kind: 'modify', phase: 'notice', message: '   ' })
    const notices = controller.getSnapshot().items.filter(
      (item): item is Extract<typeof item, { kind: 'notice' }> => item.kind === 'notice',
    )
    expect(notices.map(item => ({ text: item.text, style: item.style }))).toEqual([
      { text: 'modify batch failed after 1 sibling(s) never reported: merge conflicted hard', style: 'err' },
      { text: 'spaced out', style: 'warn' },
    ])
    expect(controller.getSnapshot().workerProgress).toEqual({})
  })

  it('skips a nudge step whose message is missing or the literal undefined', async () => {
    const { connection, notify } = fakeConnection()
    const controller = new SessionController(connection)
    const sessionId = controller.getSnapshot().sessionId
    notify('session.event', { sessionId, event: { type: 'tool/call', data: { callId: 'w1', name: 'scout', arguments: '{"question":"q"}' } } })
    notify('dsh-tui/worker-progress', { sessionId, callId: 'w1', kind: 'scout', phase: 'round', round: 1 })
    // no message field at all, an interpolated undefined/null from an older bridge, and blanks
    notify('dsh-tui/worker-progress', { sessionId, callId: 'w1', kind: 'scout', phase: 'nudge', round: 1 })
    notify('dsh-tui/worker-progress', { sessionId, callId: 'w1', kind: 'scout', phase: 'nudge', round: 1, message: 'undefined' })
    notify('dsh-tui/worker-progress', { sessionId, callId: 'w1', kind: 'scout', phase: 'nudge', round: 1, message: '  null  ' })
    notify('dsh-tui/worker-progress', { sessionId, callId: 'w1', kind: 'scout', phase: 'nudge', round: 1, message: '   ' })
    const skipped = controller.getSnapshot().workerProgress?.['w1']
    expect(skipped).toMatchObject({ kind: 'scout', phase: 'nudge', round: 1, steps: ['round 1'] })
    expect(skipped?.roll).toEqual([{ kind: 'step', text: 'round 1' }])
    expect(JSON.stringify(skipped)).not.toContain('undefined')
    expect(JSON.stringify(skipped)).not.toContain('nudge:')
    // a real nudge still becomes a step, whitespace-collapsed
    notify('dsh-tui/worker-progress', { sessionId, callId: 'w1', kind: 'scout', phase: 'nudge', round: 1, message: '  Redundant   read ' })
    expect(controller.getSnapshot().workerProgress?.['w1']?.steps).toEqual(['round 1', 'nudge: Redundant read'])
  })

  it('coalesces worker reasoning for the activity line, ignoring answer text', async () => {
    const { connection, notify } = fakeConnection()
    const controller = new SessionController(connection)
    const sessionId = controller.getSnapshot().sessionId
    notify('session.event', { sessionId, event: { type: 'tool/call', data: { callId: 'w1', name: 'scout', arguments: '{"question":"q"}' } } })
    notify('dsh-tui/worker-progress', { sessionId, callId: 'w1', kind: 'scout', phase: 'round', round: 1 })
    notify('dsh-tui/worker-progress', { sessionId, callId: 'w1', kind: 'scout', phase: 'reasoning', round: 1, text: 'Look at the ' })
    notify('dsh-tui/worker-progress', { sessionId, callId: 'w1', kind: 'scout', phase: 'reasoning', round: 1, text: 'parser first.' })
    notify('dsh-tui/worker-progress', { sessionId, callId: 'w1', kind: 'scout', phase: 'text', round: 1, text: '{"success": true}' })
    // Reasoning coalesces in place for the activity line; neither it nor the (relayed
    // or not) answer text enters `steps` or the rolling view.
    expect(controller.getSnapshot().workerProgress?.['w1']).toMatchObject({
      steps: ['round 1'],
      reasoning: 'Look at the parser first.',
    })
    expect(controller.getSnapshot().workerProgress?.['w1']?.roll).toEqual([{ kind: 'step', text: 'round 1' }])
    // a tool call rolls and supersedes the reasoning it decided on
    notify('dsh-tui/worker-progress', { sessionId, callId: 'w1', kind: 'scout', phase: 'tool', round: 1, tool: 'read', summary: 'src/a.ts' })
    expect(controller.getSnapshot().workerProgress?.['w1']).toMatchObject({
      steps: ['round 1', 'read src/a.ts'],
      roll: [
        { kind: 'step', text: 'round 1' },
        { kind: 'step', text: 'read src/a.ts', tool: 'read', args: 'src/a.ts' },
      ],
    })
    expect(controller.getSnapshot().workerProgress?.['w1']?.reasoning).toBeUndefined()
    // the next step's reasoning starts fresh, and a new round clears it again
    notify('dsh-tui/worker-progress', { sessionId, callId: 'w1', kind: 'scout', phase: 'reasoning', round: 1, text: 'reading it' })
    expect(controller.getSnapshot().workerProgress?.['w1']?.reasoning).toBe('reading it')
    notify('dsh-tui/worker-progress', { sessionId, callId: 'w1', kind: 'scout', phase: 'round', round: 2 })
    expect(controller.getSnapshot().workerProgress?.['w1']?.reasoning).toBeUndefined()
  })

  it('traces raw worker-progress notifications only when DSH_TUI_WORKER_TRACE is set', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-tui-worker-trace-'))
    const file = join(dir, 'worker.ndjson')
    const previous = process.env.DSH_TUI_WORKER_TRACE
    const { connection, notify } = fakeConnection()
    const controller = new SessionController(connection)
    const sessionId = controller.getSnapshot().sessionId
    const reasoning = { sessionId, callId: 'w1', kind: 'scout', phase: 'reasoning', round: 2, text: 'src/a.ts:1:x\nFAIL src/a.test.ts' }
    const shellOutput = { sessionId: 'other', callId: 'w2', kind: 'modify', phase: 'output', round: 3, tool: 'shell', text: 'FAIL src/a.test.ts' }
    try {
      delete process.env.DSH_TUI_WORKER_TRACE
      notify('dsh-tui/worker-progress', reasoning)
      expect(existsSync(file)).toBe(false)

      process.env.DSH_TUI_WORKER_TRACE = file
      notify('dsh-tui/worker-progress', reasoning)
      notify('dsh-tui/worker-progress', shellOutput)
      const lines = readFileSync(file, 'utf8').trimEnd().split('\n').map(line => JSON.parse(line))
      // verbatim: every field kept, nothing filtered — other sessions' events included
      expect(lines).toEqual([reasoning, shellOutput])

      // an unwritable path never disturbs the session
      process.env.DSH_TUI_WORKER_TRACE = join(dir, 'missing', 'nested', 'trace.ndjson')
      notify('dsh-tui/worker-progress', { sessionId, callId: 'w1', kind: 'scout', phase: 'reasoning', round: 2, text: 'still parsed' })
      expect(controller.getSnapshot().workerProgress?.['w1']?.reasoning).toContain('still parsed')
    } finally {
      if (previous === undefined) delete process.env.DSH_TUI_WORKER_TRACE
      else process.env.DSH_TUI_WORKER_TRACE = previous
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('maps completed, aborted, blocked and failed turn ends to program status outcomes', async () => {
    const { connection, notify } = fakeConnection()
    const controller = new SessionController(connection)
    const sessionId = controller.getSnapshot().sessionId
    const end = (reason: unknown): void => {
      notify('session.event', { sessionId, event: { type: 'turn/end', data: { turn: 1, reason } } })
    }
    end({ kind: 'completed' })
    expect(controller.getSnapshot().programOutcome).toEqual({ state: 'done' })
    end({ kind: 'aborted', reason: { kind: 'user' } })
    expect(controller.getSnapshot().programOutcome).toEqual({ state: 'idle' })
    end({ kind: 'blocked' })
    expect(controller.getSnapshot().programOutcome).toEqual({ state: 'blocked' })
    end({ kind: 'error', error: { message: 'provider failed' } })
    expect(controller.getSnapshot().programOutcome).toEqual({ state: 'error', msg: 'provider failed' })
    notify('session.status', { sessionId, status: 'running' })
    expect(controller.getSnapshot().programOutcome).toBeUndefined()
  })

  it('shows a dim notice when the harness compacts the context', async () => {
    const { connection, notify } = fakeConnection()
    const controller = new SessionController(connection)
    const sessionId = controller.getSnapshot().sessionId
    notify('session.event', { sessionId, event: { type: 'compaction/end', data: { compactionId: 'c1', turn: 2 } } })
    const notice = controller.getSnapshot().items.find(item => item.kind === 'notice')
    expect(notice).toMatchObject({ kind: 'notice', style: 'dim', text: 'Context compacted · earlier turns summarized for the model' })
  })

  it('announces a compaction only when the attempt really replaced history (L01)', async () => {
    const noticesOf = (controller: SessionController) => controller.getSnapshot().items
      .filter(item => item.kind === 'notice' && item.text === 'Context compacted · earlier turns summarized for the model')
    const { connection, notify } = fakeConnection()
    const controller = new SessionController(connection)
    const sessionId = controller.getSnapshot().sessionId
    const event = (type: string, data: Record<string, unknown>) =>
      notify('session.event', { sessionId, event: { type, data } })

    // A failed attempt (`data.error`) replaced nothing: no notice.
    event('compaction/start', { compactionId: 'c1' })
    event('compaction/end', { compactionId: 'c1', turn: 2, error: 'model timeout' })
    expect(noticesOf(controller)).toHaveLength(0)

    // A standalone (`turn: null`) transaction that wrote no summary is prune-only: no notice.
    event('compaction/start', { compactionId: 'c2' })
    event('compaction/end', { compactionId: 'c2', turn: null })
    expect(noticesOf(controller)).toHaveLength(0)

    // The same standalone end after a completed `compaction/summary` did replace history.
    event('compaction/start', { compactionId: 'c3' })
    event('compaction/summary', { compactionId: 'c3' })
    event('compaction/end', { compactionId: 'c3', turn: null })
    expect(noticesOf(controller)).toHaveLength(1)

    // A summary from the completed attempt does not carry over to the next one.
    event('compaction/start', { compactionId: 'c4' })
    event('compaction/end', { compactionId: 'c4', turn: null })
    expect(noticesOf(controller)).toHaveLength(1)

    // A mid-turn compaction (`turn` set) that did not fail is announced without a summary.
    event('compaction/start', { compactionId: 'c5' })
    event('compaction/end', { compactionId: 'c5', turn: 3 })
    expect(noticesOf(controller)).toHaveLength(2)
  })

  it('marks flare worker results with success:false as failed while keeping their text', async () => {
    const { connection, notify } = fakeConnection()
    const controller = new SessionController(connection)
    const sessionId = controller.getSnapshot().sessionId
    notify('session.event', { sessionId, event: { type: 'tool/call', data: { callId: 'm1', name: 'modify', arguments: '{"task":"Boom"}' } } })
    notify('session.event', { sessionId, event: { type: 'tool/result', data: { message: { toolCallId: 'm1', content: [{ type: 'text', text: 'success: false\nSummary: worker error: boom' }] } } } })
    const result = controller.getSnapshot().items.find(item => item.kind === 'tool-result' && item.callId === 'm1')
    expect(result).toMatchObject({ name: 'modify', status: 'error', output: 'success: false\nSummary: worker error: boom' })
  })

  it('closes a turn with a turn-end item and starts a new session on /new', async () => {
    const { connection, notify } = fakeConnection()
    const controller = new SessionController(connection)
    const sessionId = controller.getSnapshot().sessionId
    notify('session.status', { sessionId, status: 'running' })
    notify('session.event', { sessionId, event: { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } } })
    const end = controller.getSnapshot().items.find(item => item.kind === 'turn-end')
    expect(end).toMatchObject({ kind: 'turn-end', outcome: 'completed' })
    notify('session.status', { sessionId, status: 'idle' })
    await controller.newSession()
    const fresh = controller.getSnapshot()
    expect(fresh.sessionId).not.toBe(sessionId)
    expect(fresh.items.map(item => item.kind)).toEqual(['banner', 'info'])
  })

  it('carries the chosen model and effort into a new session', async () => {
    const tick = (): Promise<void> => new Promise(resolve => { setTimeout(resolve, 0) })
    const { connection, calls } = fakeConnection({
      'session/set-config': (params: any) => ({
        selection: {
          provider: params.provider,
          model: params.model,
          ...(params.reasoningEffort === null || params.reasoningEffort === undefined ? {} : { reasoningEffort: params.reasoningEffort }),
        },
      }),
      'llm/model': (params: any) => ({
        provider: params.provider, id: params.model, name: params.model,
        contextWindow: params.model === 'big' ? 200000 : 100000, reasoningEfforts: [],
      }),
    })
    const controller = new SessionController(connection)
    await tick()
    expect(controller.getSnapshot().contextWindow).toBe(100000)
    await controller.setModel('flare', 'big')
    await controller.setEffort('high')
    await tick()
    expect(controller.getSnapshot()).toMatchObject({
      route: { provider: 'flare', model: 'big', reasoningEffort: 'high' }, contextWindow: 200000,
    })

    await controller.newSession()
    await tick()
    const fresh = controller.getSnapshot()
    // The fresh SDK agent starts from the connection route: the selection is re-applied
    // and read back, so the banner, state and the agent agree.
    expect(fresh.route).toMatchObject({ provider: 'flare', model: 'big', reasoningEffort: 'high' })
    expect(fresh.items.find(item => item.kind === 'banner')).toMatchObject({ model: 'big', effort: 'high' })
    expect(fresh.contextWindow).toBe(200000)
    expect(calls.filter(call => call[0] === 'session/set-config').at(-1))
      .toEqual(['session/set-config', { sessionId: fresh.sessionId, provider: 'flare', model: 'big', reasoningEffort: 'high' }])
  })

  it('shows the connection route when a new session rejects the old selection', async () => {
    const tick = (): Promise<void> => new Promise(resolve => { setTimeout(resolve, 0) })
    let applies = 0
    const { connection } = fakeConnection({
      'session/set-config': (params: any) => {
        applies += 1
        // setModel + setEffort succeed; the fresh session's re-apply is refused.
        if (applies > 2) throw new Error('unknown reasoning effort "high" for flare/big')
        return { selection: { provider: params.provider, model: params.model, ...(params.reasoningEffort === null ? {} : { reasoningEffort: params.reasoningEffort }) } }
      },
      'llm/model': (params: any) => ({ provider: params.provider, id: params.model, name: params.model, contextWindow: params.model === 'big' ? 200000 : 100000, reasoningEfforts: [] }),
    })
    const controller = new SessionController(connection)
    await controller.setModel('flare', 'big')
    await controller.setEffort('high')
    await tick()
    await controller.newSession()
    await tick()
    const fresh = controller.getSnapshot()
    expect(fresh.route).toEqual({ provider: 'flare', model: 'local-model' })
    expect(fresh.items.find(item => item.kind === 'banner')).toMatchObject({ model: 'local-model' })
    expect(fresh.items.find(item => item.kind === 'banner')).not.toHaveProperty('effort')
    // the context window follows the route that is actually in effect
    expect(fresh.contextWindow).toBe(100000)
  })

  it('does not re-apply a selection the user never changed', async () => {
    const { connection, calls } = fakeConnection({
      'session/set-config': (params: any) => ({ selection: { provider: params.provider, model: params.model } }),
    })
    const controller = new SessionController(connection)
    await controller.newSession()
    expect(calls.filter(call => call[0] === 'session/set-config')).toEqual([])
  })

  it('reads the resumed agent route back instead of keeping the previous selection', async () => {
    const events = [
      { type: 'turn/start', time: 1000, data: { turn: 1 } },
      { type: 'user/message', time: 1001, data: { content: [{ type: 'text', text: 'hi' }] } },
      { type: 'turn/end', time: 2000, data: { reason: { kind: 'completed' } } },
    ]
    const { connection, calls } = fakeConnection({
      'session/history': () => ({ sessionId: 'old-session', header: { cwd: '/work' }, total: events.length, events }),
      'session/working-directory/get': () => ({ cwd: '/work' }),
      'session/set-config': (params: any) => {
        // No provider/model: a read-back, answered with the resumed agent's own choice.
        if (params.provider === undefined && params.model === undefined) {
          return { selection: { provider: 'flare', model: 'resumed-model', reasoningEffort: 'low' } }
        }
        return { selection: { provider: params.provider, model: params.model } }
      },
    })
    const controller = new SessionController(connection)
    await controller.setModel('flare', 'big')
    expect(controller.getSnapshot().route).toEqual({ provider: 'flare', model: 'big' })
    await controller.resumeSession('old-session')
    const state = controller.getSnapshot()
    // The previous session's selection does not leak into the resumed one.
    expect(state.route).toEqual({ provider: 'flare', model: 'resumed-model', reasoningEffort: 'low' })
    expect(state.items.find(item => item.kind === 'banner')).toMatchObject({ model: 'resumed-model', effort: 'low' })
    expect(Object.fromEntries(controller.statusRows()).Model).toContain('resumed-model')
    expect(calls.filter(call => call[0] === 'session/set-config').at(-1))
      .toEqual(['session/set-config', { sessionId: 'old-session' }])
  })

  it('falls back to the connection route when the resumed selection cannot be read back', async () => {
    const { connection } = fakeConnection({
      'session/history': () => ({ sessionId: 'old-session', header: {}, total: 0, events: [] }),
      'session/set-config': (params: any) => {
        if (params.provider === undefined && params.model === undefined) throw new Error('this agent has no model selection to read back')
        return { selection: { provider: params.provider, model: params.model } }
      },
    })
    const controller = new SessionController(connection)
    await controller.setModel('flare', 'big')
    await controller.resumeSession('old-session')
    expect(controller.getSnapshot().route).toEqual({ provider: 'flare', model: 'local-model' })
    expect(controller.getSnapshot().items.find(item => item.kind === 'banner')).toMatchObject({ model: 'local-model' })
  })

  it('ignores a context-window answer for a model that was replaced while it was pending', async () => {
    const tick = (): Promise<void> => new Promise(resolve => { setTimeout(resolve, 0) })
    const pending: Array<() => void> = []
    const { connection } = fakeConnection({
      'llm/model': (params: any) => new Promise(resolve => {
        const contextWindow = params.model === 'big' ? 200000 : 100000
        pending.push(() => resolve({ provider: params.provider, id: params.model, name: params.model, contextWindow, reasoningEfforts: [] }))
      }),
      'session/set-config': (params: any) => ({ selection: { provider: params.provider, model: params.model } }),
    })
    const controller = new SessionController(connection)
    // The constructor asked about the connection route.
    expect(pending).toHaveLength(1)
    await controller.setModel('flare', 'big')
    expect(pending).toHaveLength(2)
    // The stale answer (for the replaced model) lands first and is dropped.
    pending[0]?.()
    await tick()
    expect(controller.getSnapshot().contextWindow).toBeUndefined()
    pending[1]?.()
    await tick()
    expect(controller.getSnapshot().contextWindow).toBe(200000)
  })

  it('ignores a context-window answer for a session that was replaced while it was pending', async () => {
    const tick = (): Promise<void> => new Promise(resolve => { setTimeout(resolve, 0) })
    const pending: Array<() => void> = []
    let asked = 0
    const { connection } = fakeConnection({
      'llm/model': (params: any) => {
        const contextWindow = 100000 + (asked++) * 1000
        return new Promise(resolve => {
          pending.push(() => resolve({ provider: params.provider, id: params.model, name: params.model, contextWindow, reasoningEfforts: [] }))
        })
      },
    })
    const controller = new SessionController(connection)
    expect(pending).toHaveLength(1)
    await controller.newSession()
    expect(pending).toHaveLength(2)
    // The answer asked for the previous session is dropped; the new one's is kept.
    pending[0]?.()
    await tick()
    expect(controller.getSnapshot().contextWindow).toBeUndefined()
    pending[1]?.()
    await tick()
    expect(controller.getSnapshot().contextWindow).toBe(101000)
  })

  it('computes tokens per second from a step timing and usage', () => {
    const { connection, notify } = fakeConnection()
    const controller = new SessionController(connection)
    const sessionId = controller.getSnapshot().sessionId
    notify('session.event', { sessionId, event: { type: 'step/start', time: 1000, data: { turn: 1, step: 1 } } })
    notify('session.event', { sessionId, event: { type: 'assistant/message', time: 3000, data: { message: { content: [{ type: 'text', text: 'hi' }] }, usage: { inputTokens: 10, outputTokens: 100 } } } })
    expect(controller.getSnapshot().tokensPerSec).toBeCloseTo(50)
  })

  it('tracks stream time and chars per model step so tool waits do not dilute the rate', () => {
    const { connection, notify } = fakeConnection()
    const controller = new SessionController(connection)
    const sessionId = controller.getSnapshot().sessionId
    notify('session.status', { sessionId, status: 'running' })
    notify('session.event', { sessionId, event: { type: 'step/start', time: 1000, data: { turn: 1, step: 1 } } })
    notify('dsh-tui/stream', { sessionId, chunk: { type: 'text-delta', text: 'a'.repeat(40) } })
    let state = controller.getSnapshot()
    expect(state.streamStartedAt).toEqual(expect.any(Number))
    expect(state.stepChars).toBe(40)
    notify('dsh-tui/stream', { sessionId, chunk: { type: 'finish' } })
    state = controller.getSnapshot()
    expect(state.streamStartedAt).toBeUndefined()
    expect(state.stepChars).toBe(0)
    notify('session.event', { sessionId, event: { type: 'assistant/message', time: 3000, data: { message: { content: [{ type: 'text', text: 'a'.repeat(40) }] }, usage: { inputTokens: 10, outputTokens: 100 } } } })
    notify('session.event', { sessionId, event: { type: 'tool/call', data: { callId: 't1', name: 'bash', arguments: '{"command":"sleep 5"}' } } })
    state = controller.getSnapshot()
    expect(state.tokensPerSec).toBeCloseTo(50)
    expect(state.streamStartedAt).toBeUndefined()
    // the next step counts its own chars, while the turn total keeps accumulating
    notify('dsh-tui/stream', { sessionId, chunk: { type: 'reasoning-delta', text: 'b'.repeat(20) } })
    state = controller.getSnapshot()
    expect(state.stepChars).toBe(20)
    expect(state.streamChars).toBe(60)
  })

  it('counts prompt tokens as input + cached in /status rows', () => {
    const { connection, notify } = fakeConnection()
    const controller = new SessionController(connection)
    const sessionId = controller.getSnapshot().sessionId
    notify('session.event', { sessionId, event: { type: 'assistant/message', time: 2000, data: { message: { content: [{ type: 'text', text: 'hi' }] }, usage: { inputTokens: 2_000, outputTokens: 40, cacheReadTokens: 98_000, totalTokens: 100_040 } } } })
    const rows = Object.fromEntries(controller.statusRows())
    expect(rows.Context).toBe('100,000 tokens')
    expect(rows['KV cache']).toBe('fresh 2,000 · cached 98,000 · hit 98% · session hit 98% across 1 request')
    expect(rows.Tokens).toBe('in 100,000 · out 40 · total in 100,000 (98,000 cached, 2,000 fresh) · out 40')
  })

  it('accumulates session usage once per settled request and ignores the stream usage chunk', () => {
    const { connection, notify } = fakeConnection()
    const controller = new SessionController(connection)
    const sessionId = controller.getSnapshot().sessionId
    expect(controller.getSnapshot().sessionUsage).toBeUndefined()
    expect(Object.fromEntries(controller.statusRows())).toMatchObject({
      Context: 'no request yet',
      'KV cache': 'no cache data yet',
      Tokens: 'no tokens reported yet',
    })
    // The mid-step stream chunk updates the live usage but is never a settled request.
    notify('dsh-tui/stream', { sessionId, chunk: { type: 'usage', usage: { inputTokens: 2_000, cacheReadTokens: 98_000, outputTokens: 40 } } })
    expect(controller.getSnapshot().usage).toEqual({ inputTokens: 2_000, cacheReadTokens: 98_000, outputTokens: 40 })
    expect(controller.getSnapshot().sessionUsage).toBeUndefined()
    notify('session.event', { sessionId, event: { type: 'assistant/message', time: 2000, data: { message: { content: [{ type: 'text', text: 'hi' }] }, usage: { inputTokens: 2_000, cacheReadTokens: 98_000, outputTokens: 40 } } } })
    expect(controller.getSnapshot().sessionUsage).toEqual({ requests: 1, freshInputTokens: 2_000, cacheReadTokens: 98_000, outputTokens: 40 })
    // A second settled step adds to the totals; a step without usage is not counted.
    notify('session.event', { sessionId, event: { type: 'assistant/message', time: 3000, data: { message: { content: [{ type: 'text', text: 'again' }] }, usage: { inputTokens: 6_000, cacheReadTokens: 120_000, outputTokens: 900 } } } })
    notify('session.event', { sessionId, event: { type: 'assistant/message', time: 4000, data: { message: { content: [{ type: 'text', text: 'no usage here' }] } } } })
    expect(controller.getSnapshot().sessionUsage).toEqual({ requests: 2, freshInputTokens: 8_000, cacheReadTokens: 218_000, outputTokens: 940 })
  })

  it('enhances /status with context headroom, KV-cache detail and cumulative totals', async () => {
    const tick = (): Promise<void> => new Promise(resolve => { setTimeout(resolve, 0) })
    const { connection, notify } = fakeConnection({
      'llm/model': (params: any) => ({
        provider: params.provider, id: params.model, name: params.model,
        contextWindow: 1_000_000, reasoningEfforts: [],
      }),
    })
    const controller = new SessionController(connection)
    await tick()
    const sessionId = controller.getSnapshot().sessionId
    notify('session.event', { sessionId, event: { type: 'assistant/message', time: 1000, data: { message: { content: [{ type: 'text', text: 'one' }] }, usage: { inputTokens: 30_000, cacheReadTokens: 90_000, outputTokens: 500 } } } })
    notify('session.event', { sessionId, event: { type: 'assistant/message', time: 2000, data: { message: { content: [{ type: 'text', text: 'two' }] }, usage: { inputTokens: 8_000, cacheReadTokens: 512_000, outputTokens: 700 } } } })
    const rows = Object.fromEntries(controller.statusRows())
    expect(rows.Context).toBe('520,000 / 1,000,000 (52%) · 480,000 remaining')
    expect(rows['KV cache']).toBe('fresh 8,000 · cached 512,000 · hit 98% · session hit 94% across 2 requests')
    expect(rows.Tokens).toBe('in 520,000 · out 700 · total in 640,000 (602,000 cached, 38,000 fresh) · out 1,200')
  })

  it('seeds session usage from a resumed log and keeps adding live requests', async () => {
    const events = [
      { type: 'turn/start', time: 1000, data: { turn: 1 } },
      { type: 'user/message', time: 1001, data: { content: [{ type: 'text', text: 'hello there' }], source: { kind: 'user' } } },
      { type: 'assistant/message', time: 2000, data: { message: { content: [{ type: 'text', text: 'hi back' }] }, usage: { inputTokens: 4_000, cacheReadTokens: 96_000, outputTokens: 300 } } },
      { type: 'assistant/message', time: 2500, data: { message: { content: [{ type: 'text', text: 'more' }] }, usage: { inputTokens: 1_000, cacheReadTokens: 99_000, outputTokens: 200 } } },
      { type: 'turn/end', time: 3000, data: { reason: { kind: 'completed' } } },
    ]
    const { connection, notify } = fakeConnection({
      'session/list': () => ({ sessions: [{ sessionId: 'old-session', cwd: '/work', createdAt: 10, title: 'Earlier work', preview: 'hello there' }], total: 1 }),
      'session/history': () => ({ sessionId: 'old-session', header: { cwd: '/work' }, total: events.length, events }),
      'session/working-directory/get': () => ({ cwd: '/work' }),
      'session/close': () => ({ closed: true }),
    })
    const controller = new SessionController(connection)
    await controller.resumeSession('old-session')
    expect(controller.getSnapshot().sessionUsage).toEqual({
      requests: 2, freshInputTokens: 5_000, cacheReadTokens: 195_000, outputTokens: 500,
    })
    notify('session.event', { sessionId: 'old-session', event: { type: 'assistant/message', time: 4000, data: { message: { content: [{ type: 'text', text: 'live' }] }, usage: { inputTokens: 2_000, cacheReadTokens: 198_000, outputTokens: 100 } } } })
    expect(controller.getSnapshot().sessionUsage).toEqual({
      requests: 3, freshInputTokens: 7_000, cacheReadTokens: 393_000, outputTokens: 600,
    })
  })

  it('resets session usage on /new and when resuming a session without usage', async () => {
    const { connection, notify } = fakeConnection({
      'session/list': () => ({ sessions: [{ sessionId: 'quiet', cwd: '/work', createdAt: 10 }], total: 1 }),
      'session/history': () => ({ sessionId: 'quiet', header: { cwd: '/work' }, total: 0, events: [] }),
      'session/working-directory/get': () => ({ cwd: '/work' }),
      'session/close': () => ({ closed: true }),
    })
    const controller = new SessionController(connection)
    const sessionId = controller.getSnapshot().sessionId
    notify('session.event', { sessionId, event: { type: 'assistant/message', time: 1000, data: { message: { content: [{ type: 'text', text: 'hi' }] }, usage: { inputTokens: 10, cacheReadTokens: 90, outputTokens: 5 } } } })
    expect(controller.getSnapshot().sessionUsage?.requests).toBe(1)
    await controller.newSession()
    expect(controller.getSnapshot().sessionUsage).toBeUndefined()
    expect(Object.fromEntries(controller.statusRows())['KV cache']).toBe('no cache data yet')
    const freshSessionId = controller.getSnapshot().sessionId
    notify('session.event', { sessionId: freshSessionId, event: { type: 'assistant/message', time: 2000, data: { message: { content: [{ type: 'text', text: 'again' }] }, usage: { inputTokens: 10, cacheReadTokens: 90, outputTokens: 5 } } } })
    expect(controller.getSnapshot().sessionUsage?.requests).toBe(1)
    await controller.resumeSession('quiet')
    expect(controller.getSnapshot().sessionUsage).toBeUndefined()
  })

  it('redacts environment secrets from arbitrary text', () => {
    const { connection } = fakeConnection()
    const controller = new SessionController(connection)
    // `API_KEY: 'sk-secret-12345678'` is the fake connection target's env secret.
    const redacted = controller.redactText('token sk-secret-12345678 and Authorization: Bearer abc123')
    expect(redacted).not.toContain('sk-secret-12345678')
    expect(redacted).not.toContain('abc123')
    expect(redacted).toContain('[redacted]')
  })

  it('asks for approval and resolves with the chosen outcome', async () => {
    const { connection, request } = fakeConnection()
    const controller = new SessionController(connection)
    const pending = request('approval/request', { toolName: 'bash', reason: 'run a command' })
    expect(controller.getSnapshot().pendingApproval?.toolName).toBe('bash')
    controller.answerApproval('allowed-once')
    await expect(pending).resolves.toEqual({ outcome: 'allowed-once' })
    expect(controller.getSnapshot().pendingApproval).toBeUndefined()
  })

  it('forwards a request\'s structured action metadata and drops a malformed one (L13)', async () => {
    const { connection, request } = fakeConnection()
    const controller = new SessionController(connection)
    // A producer can attach the screened action as structured fields beside the text reason;
    // the controller hands the object through verbatim so a profile reads fields, not prose.
    const action = { kind: 'shell_command', command: 'make install', cwd: 'a (cwd /etc) b', truncated: false }
    const pending = request('approval/request', { toolName: 'flare_shell', reason: 'low score · command: make install', action })
    expect(controller.getSnapshot().pendingApproval?.action).toEqual(action)
    controller.answerApproval('allowed-once')
    await expect(pending).resolves.toEqual({ outcome: 'allowed-once' })

    // Anything that is not a plain object is ignored rather than passed as an action.
    for (const malformed of ['text', 42, ['a'], null]) {
      const bad = request('approval/request', { toolName: 'flare_shell', reason: 'low score', action: malformed })
      const current = controller.getSnapshot().pendingApproval
      expect(current?.action).toBeUndefined()
      expect(Object.keys(current ?? {})).not.toContain('action')
      controller.answerApproval('rejected')
      await expect(bad).resolves.toEqual({ outcome: 'rejected' })
    }
  })

  it('queues concurrent approval requests and settles each with its own outcome', async () => {
    const { connection, request } = fakeConnection()
    const controller = new SessionController(connection)
    const sessionId = controller.getSnapshot().sessionId
    const first = request('approval/request', { sessionId, callId: 'a', toolName: 'flare_shell', reason: 'run one' })
    const second = request('approval/request', { sessionId, callId: 'b', toolName: 'flare_shell', reason: 'run two' })
    // The modal the user is reading keeps its identity; the second queues behind it. Each
    // request is named by the controller's own opaque token — never the provider callId,
    // which a later request may reuse (Round-5 U03).
    const [firstId, secondId] = controller.pendingApprovals().map(entry => entry.id)
    expect(firstId).toBeDefined()
    expect(secondId).toBeDefined()
    expect(firstId).not.toBe(secondId)
    expect(firstId).not.toBe('a')
    expect(secondId).not.toBe('b')
    expect(controller.getSnapshot().pendingApproval).toMatchObject({ id: firstId, callId: 'a', toolName: 'flare_shell' })

    controller.answerApproval('allowed-once')
    await expect(first).resolves.toEqual({ outcome: 'allowed-once' })
    expect(controller.getSnapshot().pendingApproval).toMatchObject({ id: secondId, callId: 'b' })

    controller.answerApproval('rejected')
    await expect(second).resolves.toEqual({ outcome: 'rejected' })
    expect(controller.getSnapshot().pendingApproval).toBeUndefined()
    expect(controller.pendingApprovals()).toEqual([])

    // A settled request is settled once: answering again does nothing.
    controller.answerApproval('cancelled')
    expect(controller.pendingApprovals()).toEqual([])
  })

  it('answers exactly the request it was opened for, even when another arrives', async () => {
    let releaseGrant: () => void = () => {}
    const grant = new Promise<void>(resolve => { releaseGrant = resolve })
    const { connection, request } = fakeConnection({ 'flare/allow-session': () => grant })
    ;(connection as { capabilities: unknown }).capabilities = { dshTui: { version: 1, methods: ['flare/allow-session'] } }
    const controller = new SessionController(connection)
    const sessionId = controller.getSnapshot().sessionId
    const first = request('approval/request', { sessionId, callId: 'a', toolName: 'flare_shell' })
    const granting = flareProfile.approval?.handleApprovalChoice?.('allowed-session', controller)
    // A different request shows up while the session grant is in flight.
    const second = request('approval/request', { sessionId, callId: 'b', toolName: 'flare_shell' })
    expect(controller.getSnapshot().pendingApproval).toMatchObject({ callId: 'a' })
    releaseGrant()
    await granting
    await expect(first).resolves.toEqual({ outcome: 'allowed-once' })
    // The late request is untouched: it still needs its own answer.
    expect(controller.getSnapshot().pendingApproval).toMatchObject({ callId: 'b' })
    controller.answerApproval('rejected')
    await expect(second).resolves.toEqual({ outcome: 'rejected' })
    expect(controller.getSnapshot().pendingApproval).toBeUndefined()
  })

  it('a profile approval choice for a request that has since been replaced answers nothing (Round-4 T01)', async () => {
    const { connection, request } = fakeConnection()
    const controller = new SessionController(connection)
    const sessionId = controller.getSnapshot().sessionId
    const first = request('approval/request', { sessionId, callId: 'a', toolName: 'flare_shell' })
    const second = request('approval/request', { sessionId, callId: 'b', toolName: 'flare_shell' })
    const [firstId, secondId] = controller.pendingApprovals().map(entry => entry.id)
    // A's row was chosen before A was answered elsewhere: the profile hook is handed A's
    // token and must not grant or answer the request now on screen (B).
    controller.answerApproval('rejected', firstId)
    await expect(first).resolves.toEqual({ outcome: 'rejected' })
    expect(await flareProfile.approval?.handleApprovalChoice?.('allowed-session', controller, firstId)).toBe(true)
    expect(controller.getSnapshot().pendingApproval).toMatchObject({ id: secondId, callId: 'b' })
    // A stale token straight to the controller is a no-op as well: B stays unanswered.
    controller.answerApproval('allowed-once', firstId)
    expect(controller.getSnapshot().pendingApproval).toMatchObject({ id: secondId })
    controller.answerApproval('rejected', secondId)
    await expect(second).resolves.toEqual({ outcome: 'rejected' })
    expect(controller.pendingApprovals()).toEqual([])
  })

  it('a delayed session grant cannot settle a later request that reuses the provider callId (Round-5 U03)', async () => {
    let releaseGrant: () => void = () => {}
    const grant = new Promise<void>(resolve => { releaseGrant = resolve })
    const { connection, request } = fakeConnection({ 'flare/allow-session': () => grant })
    ;(connection as { capabilities: unknown }).capabilities = { dshTui: { version: 1, methods: ['flare/allow-session'] } }
    const controller = new SessionController(connection)
    const firstSession = controller.getSnapshot().sessionId
    const first = request('approval/request', { sessionId: firstSession, callId: 'a', toolName: 'flare_shell' })
    const firstId = controller.getSnapshot().pendingApproval?.id
    expect(firstId).toBeDefined()
    // The user picks "Allow for session" on A: the hook is holding its grant when A is
    // cancelled (the session is replaced), so A settles as cancelled.
    const granting = flareProfile.approval?.handleApprovalChoice?.('allowed-session', controller, firstId)
    await controller.newSession()
    await expect(first).resolves.toEqual({ outcome: 'cancelled' })
    // The new session asks for approval for a call that reuses the SAME provider callId.
    const secondSession = controller.getSnapshot().sessionId
    const second = request('approval/request', { sessionId: secondSession, callId: 'a', toolName: 'flare_shell' })
    const secondId = controller.getSnapshot().pendingApproval?.id
    expect(secondId).toBeDefined()
    expect(secondId).not.toBe(firstId)
    // A's grant finally lands: the opaque token no longer names any queued request, so the
    // late grant answers nothing and B still waits for its own choice.
    releaseGrant()
    await granting
    expect(controller.getSnapshot().pendingApproval).toMatchObject({ id: secondId, callId: 'a' })
    expect(controller.pendingApprovals().map(entry => entry.id)).toEqual([secondId])
    controller.answerApproval('rejected', secondId)
    await expect(second).resolves.toEqual({ outcome: 'rejected' })
    expect(controller.pendingApprovals()).toEqual([])
  })

  it('settles queued approvals as cancelled when the session goes away', async () => {
    const { connection, request } = fakeConnection()
    const controller = new SessionController(connection)
    const sessionId = controller.getSnapshot().sessionId
    const first = request('approval/request', { sessionId, callId: 'a', toolName: 'bash' })
    const second = request('approval/request', { sessionId, callId: 'b', toolName: 'bash' })
    await controller.newSession()
    await expect(first).resolves.toEqual({ outcome: 'cancelled' })
    await expect(second).resolves.toEqual({ outcome: 'cancelled' })
    expect(controller.getSnapshot().pendingApproval).toBeUndefined()
    expect(controller.pendingApprovals()).toEqual([])
  })

  it('answers an approval request for another session at once instead of parking it', async () => {
    const { connection, request } = fakeConnection()
    const controller = new SessionController(connection)
    await expect(request('approval/request', { sessionId: 'someone-else', callId: 'x', toolName: 'bash' }))
      .resolves.toEqual({ outcome: 'cancelled' })
    expect(controller.getSnapshot().pendingApproval).toBeUndefined()
    expect(controller.pendingApprovals()).toEqual([])
  })

  it('steers a running turn through session/steer, or queues through session/query without it', async () => {
    const first = fakeConnection({ 'session/steer': () => ({ steered: true }) })
    ;(first.connection as { capabilities: { dshTui: { methods: string[] } } }).capabilities.dshTui.methods.push('session/steer')
    const controller = new SessionController(first.connection)
    const sessionId = controller.getSnapshot().sessionId
    first.notify('session.status', { sessionId, status: 'running' })
    await controller.steer('focus on the parser tests')
    expect(first.calls).toContainEqual(['session/steer', { sessionId, contentBlocks: [{ type: 'text', text: 'focus on the parser tests' }] }])
    expect(controller.getSnapshot().items.some(item => item.kind === 'user' && item.text === 'focus on the parser tests')).toBe(true)
    expect(controller.getSnapshot().hint).not.toBe('still running')

    const fallback = fakeConnection({ 'session/query': () => ({ kind: 'prompt', messageId: 'm1' }) })
    const queued = new SessionController(fallback.connection)
    const queuedSession = queued.getSnapshot().sessionId
    fallback.notify('session.status', { sessionId: queuedSession, status: 'running' })
    await queued.steer('after this turn')
    expect(fallback.calls).toContainEqual(['session/query', { sessionId: queuedSession, contentBlocks: [{ type: 'text', text: 'after this turn' }] }])
  })

  it('caps the worker activity roll, keeps tool calls and drops shell output', () => {
    const { connection, notify } = fakeConnection()
    const controller = new SessionController(connection)
    const sessionId = controller.getSnapshot().sessionId
    notify('dsh-tui/worker-progress', { sessionId, callId: 'w1', kind: 'scout', phase: 'round', round: 1 })
    notify('dsh-tui/worker-progress', { sessionId, callId: 'w1', kind: 'scout', phase: 'round', round: 1 })
    expect(controller.getSnapshot().workerProgress?.w1?.roll).toEqual([{ kind: 'step', text: 'round 1' }])
    // Shell output lives in the `output` ring only: it never takes a roll entry, so a
    // chatty shell call cannot push the tool calls out of the lane's window.
    notify('dsh-tui/worker-progress', {
      sessionId, callId: 'w1', kind: 'scout', phase: 'output', round: 1, tool: 'shell',
      text: Array.from({ length: 30 }, (_, i) => `line ${i}`).join('\n'),
    })
    expect(controller.getSnapshot().workerProgress?.w1?.roll).toEqual([{ kind: 'step', text: 'round 1' }])
    for (let i = 0; i < 30; i += 1) {
      notify('dsh-tui/worker-progress', { sessionId, callId: 'w1', kind: 'scout', phase: 'tool', round: 1, tool: 'shell', summary: `cmd ${i}` })
    }
    const roll = controller.getSnapshot().workerProgress?.w1?.roll ?? []
    expect(roll).toHaveLength(24)
    expect(roll[0]).toEqual({ kind: 'step', text: 'shell cmd 6', tool: 'shell', args: 'cmd 6' })
    expect(roll[23]).toEqual({ kind: 'step', text: 'shell cmd 29', tool: 'shell', args: 'cmd 29' })
  })

  it('keeps worker shell output and consumes live trunk drafts when official chunks arrive', () => {
    const { connection, notify } = fakeConnection()
    const controller = new SessionController(connection)
    const sessionId = controller.getSnapshot().sessionId
    notify('dsh-tui/worker-progress', { sessionId, callId: 'w1', kind: 'modify', phase: 'tool', round: 2, tool: 'shell', summary: 'npm test' })
    notify('dsh-tui/worker-progress', { sessionId, callId: 'w1', kind: 'modify', phase: 'output', round: 2, tool: 'shell', text: 'PASS a\nPASS b\n' })
    expect(controller.getSnapshot().workerProgress?.w1?.output).toEqual(['PASS a', 'PASS b'])
    notify('dsh-tui/worker-progress', { sessionId, callId: 'w1', kind: 'modify', phase: 'tool', round: 2, tool: 'edit', summary: 'src/a.ts' })
    expect(controller.getSnapshot().workerProgress?.w1?.output).toBeUndefined()
    // The roll keeps the tool steps in arrival order (shell output stays in the
    // `output` ring). A step also carries the call it came from (name + arg summary),
    // so the lane can render it in the main-thread tool-call format.
    expect(controller.getSnapshot().workerProgress?.w1?.roll).toEqual([
      { kind: 'step', text: 'shell npm test', tool: 'shell', args: 'npm test' },
      { kind: 'step', text: 'edit src/a.ts', tool: 'edit', args: 'src/a.ts' },
    ])

    notify('dsh-tui/trunk-progress', { sessionId, attemptId: 't1', type: 'start' })
    notify('dsh-tui/trunk-progress', { sessionId, attemptId: 't1', type: 'reasoning-delta', text: 'thinking' })
    notify('dsh-tui/trunk-progress', { sessionId, attemptId: 't1', type: 'text-delta', text: 'hello' })
    expect(controller.getSnapshot().draft).toMatchObject({ attemptId: 't1', reasoning: 'thinking', text: 'hello' })
    notify('dsh-tui/stream', { sessionId, chunk: { type: 'text-delta', text: 'hello' } })
    expect(controller.getSnapshot().draft).toBeUndefined()
    expect(controller.getSnapshot().live.text).toBe('hello')
  })

  it('runs /btw off-thread with its own card and live steps', async () => {
    let resolveBtw: (value: unknown) => void = () => {}
    const btwResult = new Promise(resolve => { resolveBtw = resolve })
    const { connection, notify, calls } = fakeConnection({ 'flare/btw': () => btwResult })
    ;(connection as { capabilities: { dshTui: { methods: string[] } } }).capabilities.dshTui.methods.push('flare/btw')
    const controller = new SessionController(connection)
    const sessionId = controller.getSnapshot().sessionId
    const pending = askBtw(controller.profileHost, 'where is the parser?')
    const started = controller.getSnapshot().items.find(item => item.kind === 'btw')
    expect(started).toMatchObject({ kind: 'btw', question: 'where is the parser?', status: 'running', steps: [] })
    if (started?.kind !== 'btw') throw new Error('missing btw item')
    notify('dsh-tui/worker-progress', { sessionId, callId: started.btwId, kind: 'btw', phase: 'tool', round: 1, tool: 'read', summary: 'src/parser.ts:1-40' })
    const progressed = controller.getSnapshot().items.find(item => item.kind === 'btw')
    expect(progressed?.kind === 'btw' ? progressed.steps : []).toContain('read src/parser.ts:1-40')
    resolveBtw({ output: 'success: true\nSummary: The parser lives in src/parser.ts.' })
    await pending
    const done = controller.getSnapshot().items.find(item => item.kind === 'btw')
    expect(done).toMatchObject({ kind: 'btw', status: 'done', output: 'success: true\nSummary: The parser lives in src/parser.ts.' })
    expect(calls).toContainEqual(['flare/btw', { sessionId, question: 'where is the parser?', callId: started.btwId }])
  })

  it('cancels a running /btw through the bridge and keeps its card cancelled', async () => {
    let rejectBtw: (error: Error) => void = () => {}
    const btwResult = new Promise((_resolve, reject) => { rejectBtw = reject })
    const { connection, calls } = fakeConnection({
      'flare/btw': () => btwResult,
      'flare/btw-cancel': () => ({ cancelled: 1 }),
    })
    ;(connection as { capabilities: { dshTui: { methods: string[] } } }).capabilities.dshTui.methods.push('flare/btw', 'flare/btw-cancel')
    const controller = new SessionController(connection)
    const sessionId = controller.getSnapshot().sessionId
    expect(await cancelBtw(controller.profileHost)).toBe(false)
    const pending = askBtw(controller.profileHost, 'where is the parser?')
    expect(await cancelBtw(controller.profileHost)).toBe(true)
    expect(calls).toContainEqual(['flare/btw-cancel', { sessionId }])
    const cancelled = controller.getSnapshot().items.find(item => item.kind === 'btw')
    expect(cancelled).toMatchObject({ kind: 'btw', status: 'cancelled' })
    rejectBtw(new Error('btw cancelled'))
    await pending
    const settled = controller.getSnapshot().items.find(item => item.kind === 'btw')
    expect(settled).toMatchObject({ kind: 'btw', status: 'cancelled' })
    expect(settled?.kind === 'btw' ? settled.output : 'x').toBeUndefined()
    expect(calls).not.toContainEqual(['session/cancel', { sessionId }])
  })

  it('notes /btw cancel when the bridge lacks the method', async () => {
    let resolveBtw: (value: unknown) => void = () => {}
    const btwResult = new Promise(resolve => { resolveBtw = resolve })
    const { connection, calls } = fakeConnection({ 'flare/btw': () => btwResult })
    ;(connection as { capabilities: { dshTui: { methods: string[] } } }).capabilities.dshTui.methods.push('flare/btw')
    const controller = new SessionController(connection)
    const pending = askBtw(controller.profileHost, 'where is the parser?')
    expect(await cancelBtw(controller.profileHost)).toBe(false)
    expect(calls.some(([method]) => method === 'flare/btw-cancel')).toBe(false)
    expect(controller.getSnapshot().items.some(item => item.kind === 'notice' && item.text.includes('btw cancel needs'))).toBe(true)
    resolveBtw({ output: 'success: true\nSummary: ok' })
    await pending
  })

  it('leaves a /btw card running when the cancel request fails', async () => {
    let resolveBtw: (value: unknown) => void = () => {}
    const btwResult = new Promise(resolve => { resolveBtw = resolve })
    const { connection } = fakeConnection({
      'flare/btw': () => btwResult,
      'flare/btw-cancel': () => Promise.reject(new Error('bridge down')),
    })
    ;(connection as { capabilities: { dshTui: { methods: string[] } } }).capabilities.dshTui.methods.push('flare/btw', 'flare/btw-cancel')
    const controller = new SessionController(connection)
    const pending = askBtw(controller.profileHost, 'where is the parser?')
    expect(await cancelBtw(controller.profileHost)).toBe(false)
    expect(controller.getSnapshot().items.find(item => item.kind === 'btw')).toMatchObject({ kind: 'btw', status: 'running' })
    expect(controller.getSnapshot().items.some(item => item.kind === 'notice' && item.text.includes('btw cancel failed'))).toBe(true)
    // The worker was never stopped, so its answer still lands on the card.
    resolveBtw({ output: 'success: true\nSummary: The parser lives in src/parser.ts.' })
    await pending
    expect(controller.getSnapshot().items.find(item => item.kind === 'btw')).toMatchObject({ kind: 'btw', status: 'done' })
  })

  it('does not force a card cancelled when the bridge stopped nothing', async () => {
    let resolveBtw: (value: unknown) => void = () => {}
    const btwResult = new Promise(resolve => { resolveBtw = resolve })
    const { connection } = fakeConnection({
      'flare/btw': () => btwResult,
      'flare/btw-cancel': () => ({ cancelled: 0 }),
    })
    ;(connection as { capabilities: { dshTui: { methods: string[] } } }).capabilities.dshTui.methods.push('flare/btw', 'flare/btw-cancel')
    const controller = new SessionController(connection)
    const pending = askBtw(controller.profileHost, 'where is the parser?')
    expect(await cancelBtw(controller.profileHost)).toBe(false)
    expect(controller.getSnapshot().items.find(item => item.kind === 'btw')).toMatchObject({ kind: 'btw', status: 'running' })
    expect(controller.getSnapshot().items.some(item => item.kind === 'notice' && item.text.includes('nothing was running'))).toBe(true)
    resolveBtw({ output: 'success: true\nSummary: finished first' })
    await pending
    expect(controller.getSnapshot().items.find(item => item.kind === 'btw')).toMatchObject({ kind: 'btw', status: 'done' })
  })

  it('lets a /btw answer that arrives during the cancel win the race', async () => {
    let releaseCancel: (value: unknown) => void = () => {}
    const cancelResult = new Promise(resolve => { releaseCancel = resolve })
    let resolveBtw: (value: unknown) => void = () => {}
    const btwResult = new Promise(resolve => { resolveBtw = resolve })
    const { connection } = fakeConnection({
      'flare/btw': () => btwResult,
      'flare/btw-cancel': () => cancelResult,
    })
    ;(connection as { capabilities: { dshTui: { methods: string[] } } }).capabilities.dshTui.methods.push('flare/btw', 'flare/btw-cancel')
    const controller = new SessionController(connection)
    const pending = askBtw(controller.profileHost, 'where is the parser?')
    const cancelling = cancelBtw(controller.profileHost)
    // The card is pending, not cancelled: the worker is still running.
    expect(controller.getSnapshot().items.find(item => item.kind === 'btw')).toMatchObject({ kind: 'btw', status: 'cancelling' })
    resolveBtw({ output: 'success: true\nSummary: answered before the cancel landed' })
    await pending
    expect(controller.getSnapshot().items.find(item => item.kind === 'btw')).toMatchObject({
      kind: 'btw', status: 'done', output: 'success: true\nSummary: answered before the cancel landed',
    })
    releaseCancel({ cancelled: 0 })
    expect(await cancelling).toBe(false)
    expect(controller.getSnapshot().items.find(item => item.kind === 'btw')).toMatchObject({ kind: 'btw', status: 'done' })
  })

  it('grants a flare approval for the session before allowing the current action', async () => {
    const { connection, request, calls } = fakeConnection({ 'flare/allow-session': () => ({}) })
    ;(connection as { capabilities: unknown }).capabilities = { dshTui: { version: 1, methods: ['flare/allow-session'] } }
    const controller = new SessionController(connection)
    const sessionId = controller.getSnapshot().sessionId
    const pending = request('approval/request', { toolName: 'flare_shell', reason: 'low SystemOne score' })
    await flareProfile.approval?.handleApprovalChoice?.('allowed-session', controller)
    await expect(pending).resolves.toEqual({ outcome: 'allowed-once' })
    expect(calls).toContainEqual(['flare/allow-session', { sessionId }])
    expect(controller.getSnapshot().pendingApproval).toBeUndefined()
  })

  it('lists sessions and resumes one with working directory and replayed history', async () => {
    const events = [
      { type: 'session/title', time: 1, data: { title: 'Earlier work' } },
      { type: 'turn/start', time: 1000, data: { turn: 1 } },
      { type: 'user/message', time: 1001, data: { content: [{ type: 'text', text: 'hello there' }] } },
      { type: 'assistant/message', time: 2000, data: { message: { content: [{ type: 'text', text: 'hi back' }] } } },
      { type: 'tool/call', time: 2100, data: { callId: 'c1', name: 'bash', arguments: '{"command":"ls"}' } },
      { type: 'tool/result', time: 2200, data: { message: { toolCallId: 'c1', content: [{ type: 'text', text: 'file.txt' }] } } },
      { type: 'turn/end', time: 2500, data: { reason: { kind: 'completed' } } },
    ]
    const { connection, calls } = fakeConnection({
      'session/list': () => ({ sessions: [{ sessionId: 'old-session', cwd: '/work', createdAt: 10, title: 'Earlier work', preview: 'hello there' }], total: 1 }),
      'session/history': () => ({ sessionId: 'old-session', header: { cwd: '/work' }, total: events.length, events }),
      'session/working-directory/get': () => ({ cwd: '/work' }),
      'session/close': () => ({ closed: true }),
    })
    const controller = new SessionController(connection)
    const sessions = await controller.listSessions({ cwd: '/work', limit: 5 })
    expect(sessions[0]).toMatchObject({ sessionId: 'old-session', title: 'Earlier work' })
    expect(calls.find(call => call[0] === 'session/list')).toEqual(['session/list', { cwd: '/work', limit: 5 }])
    const info = await controller.resumeSession('old-session')
    expect(info).toMatchObject({ sessionId: 'old-session', title: 'Earlier work', turns: 1 })
    const state = controller.getSnapshot()
    expect(state.sessionId).toBe('old-session')
    expect(state.cwd).toBe('/work')
    expect(state.title).toBe('Earlier work')
    expect(state.items.map(item => item.kind)).toEqual(['banner', 'user', 'assistant', 'tool-call', 'tool-result', 'turn-end'])
    expect(state.items.find(item => item.kind === 'banner')).toMatchObject({ cwd: '/work' })
    expect(state.items.find(item => item.kind === 'tool-result')).toMatchObject({ name: 'bash', status: 'ok', output: 'file.txt', durationMs: 100 })
    expect(state.items.find(item => item.kind === 'turn-end')).toMatchObject({ outcome: 'completed', durationMs: 1500 })
    const methods = calls.map(call => call[0])
    expect(methods).toContain('session/resume')
    expect(methods).toContain('session/close')
  })

  it('asks for one page and notes events a non-paging bridge still cut', async () => {
    const events = [
      { type: 'turn/start', time: 1000, data: { turn: 1 } },
      { type: 'user/message', time: 1001, data: { content: [{ type: 'text', text: 'hello there' }], source: { kind: 'user' } } },
      { type: 'turn/end', time: 2000, data: { reason: { kind: 'completed' } } },
    ]
    const { connection, calls } = fakeConnection({
      // No `nextCursor`: an older bridge answers with one slice from the end.
      'session/history': () => ({ sessionId: 'old-session', header: { cwd: '/work' }, total: 5000, events }),
      'session/working-directory/get': () => ({ cwd: '/work' }),
    })
    const controller = new SessionController(connection)
    const info = await controller.resumeSession('old-session')
    expect(info).toMatchObject({ sessionId: 'old-session', turns: 1, hiddenTurns: 0 })
    expect(calls.filter(call => call[0] === 'session/history')).toEqual([['session/history', { sessionId: 'old-session', limit: 5000 }]])
    const notices = controller.getSnapshot().items.filter(item => item.kind === 'notice')
    // The slice leaves the turn count a guess, so the resume baseline is skipped as well —
    // and says why (re-audit H02).
    expect(notices).toMatchObject([
      { text: '… 4997 earlier events not replayed', style: 'dim' },
      {
        text: 'checkpoint baseline for turn 1 not recorded: only 3 of 5000 history events were replayed — no numbered checkpoint is written until the session\'s turns can be numbered',
        style: 'warn',
      },
    ])
  })

  it('walks every history page so a 20 001-event session resumes whole, preset and title included', async () => {
    // One event beyond the old 20 000-event slice, with the only preset selection
    // and the only title at the very head of the log — the part a single slice from
    // the end drops.
    const total = 20_001
    const log: Array<Record<string, unknown>> = [
      { type: 'agent-preset/selected', time: 1, data: { agentPreset: 'flare-preset' } },
      { type: 'permission/preset', time: 2, data: { preset: 'ask' } },
      { type: 'session/title', time: 3, data: { title: 'Long session' } },
    ]
    while (log.length < total) {
      const turn = Math.floor(log.length / 3) + 1
      log.push(
        { type: 'turn/start', time: 1000 + log.length, data: { turn } },
        { type: 'user/message', time: 1001 + log.length, data: { content: [{ type: 'text', text: `prompt ${turn}` }], source: { kind: 'user' } } },
        { type: 'turn/end', time: 1002 + log.length, data: { reason: { kind: 'completed' } } },
      )
    }
    const log_ = log.slice(0, total)
    const { connection, calls } = fakeConnection({
      'session/history': (params: { before?: number; limit?: number }) => {
        const limit = typeof params.limit === 'number' && params.limit > 0 ? params.limit : 500
        const end = typeof params.before === 'number' ? Math.min(params.before, total) : total
        const start = Math.max(0, end - limit)
        return {
          sessionId: 'huge',
          header: { cwd: '/work' },
          total,
          events: log_.slice(start, end),
          nextCursor: start > 0 ? start : null,
        }
      },
      'session/working-directory/get': () => ({ cwd: '/work' }),
    })
    const controller = new SessionController(connection)
    const info = await controller.resumeSession('huge')
    const pages = calls.filter(call => call[0] === 'session/history').map(call => call[1] as { before?: number; limit?: number })
    expect(pages[0]).toEqual({ sessionId: 'huge', limit: 5000 })
    expect(pages.slice(1).every(page => page.limit === 5000 && typeof page.before === 'number')).toBe(true)
    // 5 000-event pages: 20 001 events is five requests (4 full pages + the head).
    expect(pages).toHaveLength(5)
    expect(info).toMatchObject({ sessionId: 'huge', title: 'Long session', hiddenTurns: 0 })
    const state = controller.getSnapshot()
    // Metadata from the head of the log, not from the last page.
    expect(state.preset).toBe('flare-preset')
    expect(state.permissionPreset).toBe('ask')
    expect(state.title).toBe('Long session')
    // Nothing was cut, so no shortfall notice — only the transcript itself.
    expect(state.items.some(item => item.kind === 'notice')).toBe(false)
    // Every turn replayed.
    expect(state.items.filter(item => item.kind === 'user')).toHaveLength(log_.filter(event => event.type === 'user/message').length)
    // Item ids come from one replay pass over the merged log, so they do not depend
    // on where the page boundaries fell: the same log in one piece yields the very
    // same ids.
    const whole = fakeConnection({
      'session/history': () => ({ sessionId: 'huge', header: { cwd: '/work' }, total, events: log_ }),
      'session/working-directory/get': () => ({ cwd: '/work' }),
    })
    const single = new SessionController(whole.connection)
    await single.resumeSession('huge')
    const shape = (items: typeof state.items): Array<[number, string]> => items.map(item => [item.id, item.kind])
    expect(shape(state.items)).toEqual(shape(single.getSnapshot().items))
  })

  it('keeps the pages it loaded when an older history page cannot be fetched', async () => {
    const total = 9000
    const log: Array<Record<string, unknown>> = []
    while (log.length < total) {
      log.push({ type: 'user/message', time: 1000 + log.length, data: { content: [{ type: 'text', text: `prompt ${log.length}` }], source: { kind: 'user' } } })
    }
    const { connection, calls } = fakeConnection({
      'session/history': (params: { before?: number; limit?: number }) => {
        if (typeof params.before === 'number') throw new Error('history page failed')
        return { sessionId: 'partial', header: { cwd: '/work' }, total, events: log.slice(total - 5000), nextCursor: total - 5000 }
      },
      'session/working-directory/get': () => ({ cwd: '/work' }),
    })
    const controller = new SessionController(connection)
    const info = await controller.resumeSession('partial')
    expect(calls.filter(call => call[0] === 'session/history')).toHaveLength(2)
    // The newest page still replays, and the shortfall is noted rather than hidden.
    expect(info).toMatchObject({ sessionId: 'partial', replayed: true })
    expect(controller.getSnapshot().items.filter(item => item.kind === 'user')).toHaveLength(5000)
    const notices = controller.getSnapshot().items.filter(item => item.kind === 'notice').map(item => item.text)
    expect(notices).toContain('… 4000 earlier events not replayed')
    expect(notices.some(text => text.includes('replay unavailable: history page failed'))).toBe(true)
  })

  it('resumes into the live working directory, not the directory the session was created in', async () => {
    const events = [
      { type: 'turn/start', time: 1000, data: { turn: 1 } },
      { type: 'user/message', time: 1001, data: { content: [{ type: 'text', text: 'hi' }] } },
      { type: 'turn/end', time: 2000, data: { reason: { kind: 'completed' } } },
    ]
    const { connection } = fakeConnection({
      // The header still records where the session started; the live answer says it moved.
      'session/history': () => ({ sessionId: 'moved', header: { cwd: '/created-in' }, total: events.length, events }),
      'session/working-directory/get': () => ({ cwd: '/moved-to' }),
    })
    const controller = new SessionController(connection)
    await controller.resumeSession('moved')
    const state = controller.getSnapshot()
    expect(state.cwd).toBe('/moved-to')
    expect(state.items.find(item => item.kind === 'banner')).toMatchObject({ cwd: '/moved-to' })
    // /status and /diag read the same state, so they agree with the banner.
    expect(Object.fromEntries(controller.statusRows()).Cwd).toBe('/moved-to')
    expect(Object.fromEntries(controller.diagnosticsRows()).Cwd).toBe('/moved-to')
  })

  it('falls back to the history header when the live working directory is unavailable', async () => {
    const { connection } = fakeConnection({
      'session/history': () => ({ sessionId: 'quiet', header: { cwd: '/created-in' }, total: 0, events: [] }),
      'session/working-directory/get': () => { throw new Error('working-directory service is absent') },
    })
    const controller = new SessionController(connection)
    await controller.resumeSession('quiet')
    expect(controller.getSnapshot().cwd).toBe('/created-in')
    expect(controller.getSnapshot().items.find(item => item.kind === 'banner')).toMatchObject({ cwd: '/created-in' })
  })

  it('reports the native commands the attached profile can serve', () => {
    const plain = new SessionController(fakeConnection().connection)
    expect(plain.nativeCommandNames()).toBeUndefined()
    const { connection } = fakeConnection()
    ;(connection as unknown as { rows: unknown[] }).rows = [
      { id: 'plan-mode', name: '@deepseek-ai/dsh-plan-mode', disabled: true, config: {} },
      { id: 'command-compact', name: '@deepseek-ai/dsh-command-compact', disabled: false, config: {} },
    ]
    const gated = new SessionController(connection)
    expect([...(gated.nativeCommandNames() ?? [])]).toEqual(['/compact'])
  })

  it('changes the working directory through session/working-directory/set', async () => {
    const { connection, calls } = fakeConnection({ 'session/working-directory/set': () => ({ cwd: '/tmp/next' }) })
    const controller = new SessionController(connection)
    const cwd = await controller.setWorkingDirectory('/tmp/next')
    expect(cwd).toBe('/tmp/next')
    expect(controller.getSnapshot().cwd).toBe('/tmp/next')
    expect(calls.at(-1)).toEqual(['session/working-directory/set', { sessionId: expect.any(String), path: '/tmp/next' }])
  })

  it('renders native command results and tracks permission presets and catalog', async () => {
    const { connection, notify } = fakeConnection({
      'permission/catalog': () => ({
        options: [
          { value: 'workspace-write', name: 'workspace-write', description: 'writes allowed in the workspace' },
          { value: 'read-only', name: 'read-only' },
        ],
        defaultPreset: 'workspace-write',
      }),
    })
    const controller = new SessionController(connection)
    const sessionId = controller.getSnapshot().sessionId
    notify('session.event', { sessionId, event: { type: 'permission/preset', data: { preset: 'read-only' } } })
    expect(controller.getSnapshot().permissionPreset).toBe('read-only')
    expect(Object.fromEntries(controller.statusRows()).Permission).toBe('read-only')
    notify('session.event', { sessionId, event: { type: 'command/done', data: { commandId: 'cmd-1', kind: 'success', text: 'Plan mode on.\nUse /plan off to leave.' } } })
    const info = controller.getSnapshot().items.filter(item => item.kind === 'info')
    const lastInfo = info.at(-1)
    expect(lastInfo?.kind === 'info' ? lastInfo.lines.map(line => line.map(span => span.text).join('')) : []).toEqual(['Plan mode on.', 'Use /plan off to leave.'])
    const catalog = await controller.permissionCatalog()
    expect(catalog.options.map(option => option.value)).toEqual(['workspace-write', 'read-only'])
    expect(catalog.options[0]?.description).toBe('writes allowed in the workspace')
  })

  it('seeds the default permission preset on a fresh session so both profiles show it (v0.5.4)', async () => {
    const catalog = {
      options: [
        { value: 'read-only', name: 'read-only' },
        { value: 'workspace-write', name: 'workspace-write' },
        { value: 'danger-full-access', name: 'danger-full-access' },
      ],
      defaultPreset: 'workspace-write',
    }
    const { connection, notify, calls } = fakeConnection({ 'permission/catalog': () => catalog })
    const controller = new SessionController(connection)
    // A fresh session has no dsh session yet, so no `permission/preset` event has
    // arrived — the controller asks the catalog for dsh's own default instead.
    expect(calls.some(([method]) => method === 'permission/catalog')).toBe(true)
    await vi.waitFor(() => { expect(controller.getSnapshot().permissionPreset).toBe('workspace-write') })
    expect(Object.fromEntries(controller.statusRows()).Permission).toBe('workspace-write')
    // Both profiles now render the same footer badge from the same state.
    const state = controller.getSnapshot()
    expect(flareProfile.chrome?.footerBadges?.(state, 115)).toEqual([{ text: ' · perm workspace-write', color: 'warn' }])
    expect(dstProfile.chrome?.footerBadges?.(state, 115)).toEqual([{ text: ' · perm workspace-write', color: 'warn' }])
    expect(flareProfile.chrome?.footerBadges?.(state, 100)).toEqual([])
    expect(dstProfile.chrome?.footerBadges?.(state, 100)).toEqual([])

    // An explicit `/permission <preset>` event still wins over the seeded default.
    const sessionId = state.sessionId
    notify('session.event', { sessionId, event: { type: 'permission/preset', data: { preset: 'read-only' } } })
    expect(controller.getSnapshot().permissionPreset).toBe('read-only')
    await Promise.resolve()
    expect(controller.getSnapshot().permissionPreset).toBe('read-only')

    // `/new` drops the old session's preset and seeds the default again.
    await controller.newSession()
    expect(controller.getSnapshot().sessionId).not.toBe(sessionId)
    await vi.waitFor(() => { expect(controller.getSnapshot().permissionPreset).toBe('workspace-write') })
  })

  it('keeps the bridge-advertised profile bag on the session state and across /new (v0.6.1)', async () => {
    const { connection } = fakeConnection({}, { methods: ['session/cancel', 'flare/allow-session'] })
    ;(connection as { capabilities: unknown }).capabilities = {
      dshTui: { version: 1, methods: ['session/cancel', 'flare/allow-session'], profile: { allowUnsafe: true } },
    }
    const controller = new SessionController(connection)
    const state = controller.getSnapshot()
    expect(state.bridgeProfile).toEqual({ allowUnsafe: true })
    // The Flare footer reads the bypass from the opaque bag and warns with the preset.
    expect(flareProfile.chrome?.footerBadges?.({ ...state, permissionPreset: 'workspace-write' }, 115))
      .toEqual([{ text: ' · perm workspace-write+unsafe', color: 'warn' }])
    // `/new` replaces the session; the connection's advertised facts stay.
    await controller.newSession()
    expect(controller.getSnapshot().sessionId).not.toBe(state.sessionId)
    expect(controller.getSnapshot().bridgeProfile).toEqual({ allowUnsafe: true })

    // A bridge without the bag leaves it undefined, and a non-object bag is ignored.
    const plain = fakeConnection({}, { methods: ['session/cancel'] })
    expect(new SessionController(plain.connection).getSnapshot().bridgeProfile).toBeUndefined()
    const malformed = fakeConnection({}, { methods: ['session/cancel'] })
    ;(malformed.connection as { capabilities: unknown }).capabilities = {
      dshTui: { version: 1, methods: [], profile: 'nope' },
    }
    expect(new SessionController(malformed.connection).getSnapshot().bridgeProfile).toBeUndefined()
  })

  it('never overwrites a permission preset that arrived before the catalog answered (v0.5.4)', async () => {
    let answer: (value: unknown) => void = () => {}
    const gated = new Promise((resolve) => { answer = resolve })
    const { connection, notify } = fakeConnection({
      'permission/catalog': () => gated.then(() => ({
        options: [{ value: 'workspace-write', name: 'workspace-write' }], defaultPreset: 'workspace-write',
      })),
    })
    const controller = new SessionController(connection)
    const sessionId = controller.getSnapshot().sessionId
    // The explicit event lands first; the slow catalog answer must not clobber it.
    notify('session.event', { sessionId, event: { type: 'permission/preset', data: { preset: 'danger-full-access' } } })
    answer(undefined)
    await gated
    await Promise.resolve()
    await Promise.resolve()
    expect(controller.getSnapshot().permissionPreset).toBe('danger-full-access')

    // A bridge without the catalog verb gets no seed (and no catalog request).
    const bare = fakeConnection({}, { methods: ['session/cancel', 'llm/catalog', 'llm/model'] })
    const unseeded = new SessionController(bare.connection)
    await Promise.resolve()
    expect(unseeded.getSnapshot().permissionPreset).toBeUndefined()
    expect(bare.calls.some(([method]) => method === 'permission/catalog')).toBe(false)
  })

  it('seeds the default permission preset for /fork and /rewind children inside their own switch (audit M2)', async () => {
    const catalog = {
      options: [{ value: 'workspace-write', name: 'workspace-write' }],
      defaultPreset: 'workspace-write',
    }
    const settle = async (): Promise<void> => { await new Promise(resolve => { setTimeout(resolve, 20) }) }
    // `/fork`: the child's replayed log carries no permission/preset event, and the seed is
    // fired from `enterSession` while the fork's own `withSwitch` is still saving the carried
    // checkpoints. `permission/catalog` answers immediately, so the seed used to land while
    // `state.switching` was still true and was dropped, leaving the committed child without
    // dsh's default preset.
    const forked = fakeConnection({
      'permission/catalog': () => catalog,
      'session/fork': () => ({ sessionId: 'child-perm-fork', at: 1 }),
      'session/history': () => ({ sessionId: 'child-perm-fork', header: { cwd: '/work' }, total: 0, events: [], nextCursor: null }),
      'session/working-directory/get': () => ({ cwd: '/work' }),
      'session/close': () => ({ closed: true }),
      'session/set-config': () => ({ selection: { provider: 'flare', model: 'local-model' } }),
    })
    ;(forked.connection as { capabilities: unknown }).capabilities = {
      dshTui: { version: 1, methods: ['session/cancel', 'session/close', 'session/set-config', 'session/history', 'session/fork', 'permission/catalog'] },
    }
    const forkController = new SessionController(forked.connection)
    await vi.waitFor(() => { expect(forkController.getSnapshot().permissionPreset).toBe('workspace-write') })
    const forkedInfo = await forkController.forkSession('perm')
    expect(forkedInfo.sessionId).toBe('child-perm-fork')
    await settle()
    expect(forkController.getSnapshot().switching).toBe(false)
    expect(forkController.getSnapshot().permissionPreset).toBe('workspace-write')

    // A replayed preset in the forked child's own log still wins over the seed.
    const replayed = fakeConnection({
      'permission/catalog': () => catalog,
      'session/fork': () => ({ sessionId: 'child-perm-replay', at: 2 }),
      'session/history': () => ({
        sessionId: 'child-perm-replay',
        header: { cwd: '/work' },
        total: 1,
        events: [{ type: 'permission/preset', time: 1, data: { preset: 'read-only' } }],
        nextCursor: null,
      }),
      'session/working-directory/get': () => ({ cwd: '/work' }),
      'session/close': () => ({ closed: true }),
      'session/set-config': () => ({ selection: { provider: 'flare', model: 'local-model' } }),
    })
    ;(replayed.connection as { capabilities: unknown }).capabilities = {
      dshTui: { version: 1, methods: ['session/cancel', 'session/close', 'session/set-config', 'session/history', 'session/fork', 'permission/catalog'] },
    }
    const replayController = new SessionController(replayed.connection)
    await vi.waitFor(() => { expect(replayController.getSnapshot().permissionPreset).toBe('workspace-write') })
    await replayController.forkSession('replay')
    await settle()
    expect(replayController.getSnapshot().permissionPreset).toBe('read-only')

    // `/rewind`: same shape — the child is entered through `enterSession` inside the rewind's
    // own switch, its log holds no permission/preset event, and the default must be seeded.
    const repo = mkdtempSync(join(tmpdir(), 'dsh-tui-rewind-perm-'))
    const state = mkdtempSync(join(tmpdir(), 'dsh-tui-rewind-perm-state-'))
    const previousState = process.env.XDG_STATE_HOME
    execFileSync('git', ['-C', repo, 'init', '-q'])
    execFileSync('git', ['-C', repo, 'config', 'user.email', 'test@example.invalid'])
    execFileSync('git', ['-C', repo, 'config', 'user.name', 'Test'])
    writeFileSync(join(repo, 'a.txt'), 'one\n', 'utf8')
    execFileSync('git', ['-C', repo, 'add', '-A'])
    execFileSync('git', ['-C', repo, 'commit', '-qm', 'init'])
    process.env.XDG_STATE_HOME = join(state, 'state')
    try {
      const childLog = [
        { type: 'turn/start', time: 1000, data: { turn: 1 } },
        { type: 'user/message', time: 1001, data: { content: [{ type: 'text', text: 'first' }], source: { kind: 'user' } } },
        { type: 'turn/end', seq: 4, time: 1500, data: { reason: { kind: 'completed' } } },
      ]
      const rewinding = fakeConnection({
        'permission/catalog': () => catalog,
        'session/fork': (params: any) => ({ sessionId: 'child-perm-rewind', at: params.at }),
        'session/history': () => ({ sessionId: 'child-perm-rewind', header: { cwd: repo }, total: childLog.length, events: childLog, nextCursor: null }),
        'session/working-directory/get': () => ({ cwd: repo }),
        'session/close': () => ({ closed: true }),
        'session/set-config': () => ({ selection: { provider: 'flare', model: 'local-model' } }),
      })
      ;(rewinding.connection.target as unknown as { cwd: string }).cwd = repo
      ;(rewinding.connection as { capabilities: unknown }).capabilities = {
        dshTui: { version: 1, methods: ['session/cancel', 'session/close', 'session/set-config', 'session/history', 'session/fork', 'permission/catalog'] },
      }
      const rewindController = new SessionController(rewinding.connection)
      const parent = rewindController.getSnapshot().sessionId
      await vi.waitFor(() => { expect(rewindController.getSnapshot().permissionPreset).toBe('workspace-write') })
      // Two completed turns so `/rewind 1` cuts at turn 1 (target === turnCount − n).
      writeFileSync(join(repo, 'a.txt'), 'two\n', 'utf8')
      rewinding.notify('session.event', { sessionId: parent, event: { type: 'turn/end', seq: 4, data: { reason: { kind: 'completed' } } } })
      const waitForCheckpoints = async (count: number): Promise<void> => {
        const deadline = Date.now() + 10_000
        while (Date.now() < deadline && loadCheckpoints(parent).length < count) {
          await new Promise(resolve => { setTimeout(resolve, 25) })
        }
      }
      await waitForCheckpoints(1)
      writeFileSync(join(repo, 'a.txt'), 'three\n', 'utf8')
      rewinding.notify('session.event', { sessionId: parent, event: { type: 'turn/end', seq: 9, data: { reason: { kind: 'completed' } } } })
      await waitForCheckpoints(2)
      expect(loadCheckpoints(parent).length).toBeGreaterThanOrEqual(2)

      const info = await rewindController.rewindSession(1, { restoreTree: false })
      expect(info).toMatchObject({ sessionId: 'child-perm-rewind', turnsBack: 1, conversationOnly: true })
      await settle()
      expect(rewindController.getSnapshot().switching).toBe(false)
      expect(rewindController.getSnapshot().permissionPreset).toBe('workspace-write')
    } finally {
      if (previousState === undefined) delete process.env.XDG_STATE_HOME
      else process.env.XDG_STATE_HOME = previousState
      rmSync(repo, { recursive: true, force: true })
      rmSync(state, { recursive: true, force: true })
    }
  })

  it('drops a catalog answer for a superseded session instead of leaking it onto the next one (audit M2)', async () => {
    let answerFirst: (value: unknown) => void = () => {}
    const first = new Promise((resolve) => { answerFirst = resolve })
    let calls = 0
    const { connection, notify } = fakeConnection({
      'permission/catalog': () => {
        calls += 1
        if (calls === 1) {
          // The constructor's seed for the first session answers late, with a different preset.
          return first.then(() => ({ options: [{ value: 'danger-full-access', name: 'danger-full-access' }], defaultPreset: 'danger-full-access' }))
        }
        return { options: [{ value: 'workspace-write', name: 'workspace-write' }], defaultPreset: 'workspace-write' }
      },
    })
    const controller = new SessionController(connection)
    const before = controller.getSnapshot().sessionId
    // `/new` commits a fresh session while the first session's catalog request is still open.
    await controller.newSession()
    const after = controller.getSnapshot().sessionId
    expect(after).not.toBe(before)
    await vi.waitFor(() => { expect(controller.getSnapshot().permissionPreset).toBe('workspace-write') })
    // The superseded answer resolves now: it names the session that is gone, so it must not
    // overwrite the new session's preset.
    answerFirst(undefined)
    await first
    await new Promise(resolve => { setTimeout(resolve, 20) })
    expect(controller.getSnapshot().permissionPreset).toBe('workspace-write')

    // An explicit switch on the live session still wins over any later seed answer.
    notify('session.event', { sessionId: after, event: { type: 'permission/preset', data: { preset: 'read-only' } } })
    expect(controller.getSnapshot().permissionPreset).toBe('read-only')
    const seed = (controller as unknown as { seedDefaultPermission: (id?: string) => Promise<void> }).seedDefaultPermission.bind(controller)
    await seed(after)
    expect(controller.getSnapshot().permissionPreset).toBe('read-only')
  })

  it('reports version, overlay, and redacted stderr diagnostics', () => {
    const { connection, stderrLines } = fakeConnection()
    const controller = new SessionController(connection)
    stderrLines.push('warning: request failed with sk-secret-12345678')
    const rows = Object.fromEntries(controller.statusRows())
    expect(rows.Version).toBe('deepseek-harness-sdk-runtime 9.9.9')
    expect(rows.Overlay).toContain('1 disabled · 2 inserted')
    expect(rows.Diagnostics).toContain('1 warning')
    const diag = Object.fromEntries(controller.diagnosticsRows())
    expect(diag.Overlay).toContain('headless-runner')
    expect(diag.Bridge).toContain('v1')
    expect(diag.Stderr).toContain('1 line')
    expect(controller.stderrTail(5)).toEqual(['warning: request failed with [redacted]'])
    expect(diag.Overlay).toContain('overridden: none · ignored: none')
    expect(rows.Overlay).not.toContain('overridden')
  })

  it('surfaces overlay config overrides and the ones the profile could not take', () => {
    const { connection } = fakeConnection()
    ;(connection as { overlaySummary: unknown }).overlaySummary = {
      disabled: [],
      inserted: ['sdk-app-startup'],
      overridden: ['flare-agent (allowUnsafe=true)'],
      ignoredOverrides: ['no-such-row'],
    }
    const controller = new SessionController(connection)
    const status = Object.fromEntries(controller.statusRows())
    expect(status.Overlay).toContain('1 overridden · 1 ignored')
    const diag = Object.fromEntries(controller.diagnosticsRows())
    expect(diag.Overlay).toContain('overridden: flare-agent (allowUnsafe=true)')
    expect(diag.Overlay).toContain('ignored: no-such-row')
  })

  it('tolerates an overlay summary that predates the override fields', () => {
    const { connection } = fakeConnection()
    ;(connection as { overlaySummary: unknown }).overlaySummary = { disabled: [], inserted: [] }
    const controller = new SessionController(connection)
    const status = Object.fromEntries(controller.statusRows())
    expect(status.Overlay).toContain('0 disabled · 0 inserted (see /diag)')
    const diag = Object.fromEntries(controller.diagnosticsRows())
    expect(diag.Overlay).toContain('overridden: none · ignored: none')
  })

  it('warns on a bridge protocol mismatch and notices an unexpected child exit', () => {
    const { connection, exit } = fakeConnection()
    ;(connection as { capabilities: unknown }).capabilities = { dshTui: { version: 2, methods: [] } }
    const controller = new SessionController(connection)
    const notices = controller.getSnapshot().items.filter(item => item.kind === 'notice')
    expect(notices[0]).toMatchObject({ style: 'warn' })
    expect(notices[0]?.kind === 'notice' ? notices[0].text : '').toContain('bridge protocol v2')
    exit({ code: 1, signal: null })
    const state = controller.getSnapshot()
    expect(state.status).toBe('idle')
    const last = state.items.at(-1)
    expect(last).toMatchObject({ kind: 'notice', style: 'err' })
    expect(last?.kind === 'notice' ? last.text : '').toContain('dsh child exited unexpectedly (code 1)')
  })

  it('lists and selects agent presets and tracks recorded selections', async () => {
    const { connection, notify } = fakeConnection({
      'preset/list': () => ({
        presets: [
          { id: 'standard', name: 'Standard', isDefault: true, description: 'default' },
          { id: 'plain', isDefault: false },
        ],
        defaultId: 'standard',
        current: 'standard',
      }),
      'preset/select': params => ({ preset: params.preset }),
    })
    ;(connection as { capabilities: unknown }).capabilities = { dshTui: { version: 1, methods: ['preset/list', 'preset/select'] } }
    const controller = new SessionController(connection)
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(controller.getSnapshot().preset).toBe('standard')
    const list = await controller.listPresets()
    expect(list.presets.map(preset => preset.id)).toEqual(['standard', 'plain'])
    expect(list.presets[0]).toMatchObject({ name: 'Standard', isDefault: true })
    expect(await controller.selectPreset('plain')).toBe('plain')
    expect(controller.getSnapshot().preset).toBe('plain')
    expect(Object.fromEntries(controller.statusRows()).Preset).toBe('plain')
    const sessionId = controller.getSnapshot().sessionId
    notify('session.event', { sessionId, event: { type: 'agent-preset/selected', data: { agentPreset: 'other' } } })
    expect(controller.getSnapshot().preset).toBe('other')
  })

  it('collects user-question answers as structured questions and answers', async () => {
    const { connection, request } = fakeConnection()
    const controller = new SessionController(connection)
    const sessionId = controller.getSnapshot().sessionId
    const pending = request('user-question/ask', {
      requestId: 'r1', sessionId,
      questions: [
        { id: 'q1', question: 'Pick one', detail: 'be careful', options: [{ label: 'A', description: 'first' }, { label: 'B' }] },
        { id: 'q2', question: 'Why?', multiSelect: true, options: [{ label: 'x' }, { label: 'y' }] },
      ],
    })
    const shown = controller.getSnapshot().pendingQuestion
    expect(shown?.questions).toHaveLength(2)
    expect(shown?.questions[0]).toEqual({ id: 'q1', question: 'Pick one', detail: 'be careful', options: [{ label: 'A', description: 'first' }, { label: 'B' }] })
    expect(shown?.questions[1]?.multiSelect).toBe(true)
    controller.answerQuestion([{ id: 'q1', selected: ['A'] }, { id: 'q2', selected: ['x', 'y'] }])
    await expect(pending).resolves.toEqual({ answers: [{ id: 'q1', selected: ['A'] }, { id: 'q2', selected: ['x', 'y'] }] })
    expect(controller.getSnapshot().pendingQuestion).toBeUndefined()
    const cancelled = request('user-question/ask', { requestId: 'r2', sessionId, questions: [{ id: 'q', question: '?' }] })
    controller.cancelQuestion()
    await expect(cancelled).resolves.toEqual({ cancelled: true })
    await expect(request('user-question/ask', { sessionId: 'other', questions: [{ id: 'q', question: '?' }] })).resolves.toEqual({ cancelled: true })
    expect(controller.getSnapshot().pendingQuestion).toBeUndefined()
  })

  it('queues parallel user-question requests and asks the second after the first (Wave A2)', async () => {
    const { connection, request } = fakeConnection()
    const controller = new SessionController(connection)
    const sessionId = controller.getSnapshot().sessionId
    const first = request('user-question/ask', {
      requestId: 'r1', sessionId, questions: [{ id: 'q1', question: 'First?' }],
    })
    const second = request('user-question/ask', {
      requestId: 'r2', sessionId, questions: [{ id: 'q2', question: 'Second?' }],
    })
    // The modal the user is reading keeps its identity; the second queues behind it
    // instead of replacing it (which used to leave the first promise hanging forever).
    expect(controller.getSnapshot().pendingQuestion?.requestId).toBe('r1')
    expect(controller.getSnapshot().pendingQuestion?.questions[0]?.question).toBe('First?')

    controller.answerQuestion([{ id: 'q1', selected: ['yes'] }])
    await expect(first).resolves.toEqual({ answers: [{ id: 'q1', selected: ['yes'] }] })
    // Answering the first advances to the queued one, which is still asked.
    expect(controller.getSnapshot().pendingQuestion?.requestId).toBe('r2')
    expect(controller.getSnapshot().pendingQuestion?.questions[0]?.question).toBe('Second?')

    controller.answerQuestion([{ id: 'q2', selected: ['no'] }])
    await expect(second).resolves.toEqual({ answers: [{ id: 'q2', selected: ['no'] }] })
    expect(controller.getSnapshot().pendingQuestion).toBeUndefined()
  })

  it('cancels EVERY queued question when the session goes away (Wave A2)', async () => {
    const { connection, request } = fakeConnection()
    const controller = new SessionController(connection)
    const sessionId = controller.getSnapshot().sessionId
    const first = request('user-question/ask', { requestId: 'r1', sessionId, questions: [{ id: 'q1', question: 'First?' }] })
    const second = request('user-question/ask', { requestId: 'r2', sessionId, questions: [{ id: 'q2', question: 'Second?' }] })
    await controller.newSession()
    // Both parallel callers are released — a queued question must not survive the switch.
    await expect(first).resolves.toEqual({ cancelled: true })
    await expect(second).resolves.toEqual({ cancelled: true })
    expect(controller.getSnapshot().pendingQuestion).toBeUndefined()

    // Closing the controller settles what is queued just the same.
    const other = fakeConnection()
    const closing = new SessionController(other.connection)
    const otherSession = closing.getSnapshot().sessionId
    const a = other.request('user-question/ask', { requestId: 'r3', sessionId: otherSession, questions: [{ id: 'q', question: '?' }] })
    const b = other.request('user-question/ask', { requestId: 'r4', sessionId: otherSession, questions: [{ id: 'q', question: '?' }] })
    await closing.close()
    await expect(a).resolves.toEqual({ cancelled: true })
    await expect(b).resolves.toEqual({ cancelled: true })
    expect(closing.getSnapshot().pendingQuestion).toBeUndefined()
  })

  it('forks the session into a named child and resumes it', async () => {
    const events = [
      { type: 'session/title', time: 1, data: { title: 'branch name' } },
      { type: 'turn/start', time: 1000, data: { turn: 1 } },
      { type: 'user/message', time: 1001, data: { content: [{ type: 'text', text: 'first prompt' }], source: { kind: 'user' } } },
      { type: 'turn/end', time: 2000, data: { reason: { kind: 'completed' } } },
    ]
    const { connection, calls, notify } = fakeConnection({
      'session/fork': () => ({ sessionId: 'child-session', at: 3, title: 'branch name' }),
      'session/history': () => ({ sessionId: 'child-session', header: { cwd: '/work' }, total: events.length, events, nextCursor: null }),
      'session/working-directory/get': () => ({ cwd: '/work' }),
      'session/close': () => ({ closed: true }),
      'session/set-config': () => ({ selection: { provider: 'flare', model: 'local-model' } }),
    })
    ;(connection as { capabilities: unknown }).capabilities = {
      dshTui: { version: 1, methods: ['session/cancel', 'session/close', 'session/set-config', 'session/history', 'session/fork'] },
    }
    const controller = new SessionController(connection)
    const parent = controller.getSnapshot().sessionId
    const info = await controller.forkSession('branch name')
    expect(calls.find(call => call[0] === 'session/fork')).toEqual(['session/fork', { sessionId: parent, name: 'branch name' }])
    // `forkTitle` is the title the fork itself set; `from` names the session left behind.
    expect(info).toMatchObject({ sessionId: 'child-session', title: 'branch name', from: parent, forkTitle: 'branch name', turns: 1, replayed: true })
    // The child goes through the ordinary resume flow: resume the new id, close the parent.
    expect(calls.find(call => call[0] === 'session/resume')).toEqual(['session/resume', { sessionId: 'child-session' }])
    expect(calls.find(call => call[0] === 'session/close')).toEqual(['session/close', { sessionId: parent }])
    const state = controller.getSnapshot()
    expect(state.sessionId).toBe('child-session')
    expect(state.title).toBe('branch name')
    expect(state.cwd).toBe('/work')
    // The replayed log is identical to the parent's, so the fork's only lasting sign is
    // the notice appended after it, naming both short ids (and the title the fork set).
    expect(state.items.map(item => item.kind)).toEqual(['banner', 'user', 'turn-end', 'notice'])
    const notice = state.items[state.items.length - 1]
    expect(notice).toMatchObject({ kind: 'notice', style: 'dim' })
    expect((notice as { text?: string }).text).toBe(`Forked child-se from ${parent.slice(0, 8)} · branch name`)

    // A blank name is not sent at all.
    const bare = fakeConnection({
      'session/fork': () => ({ sessionId: 'child-2', at: 0 }),
      'session/history': () => ({ sessionId: 'child-2', header: { cwd: '/work' }, total: 0, events: [], nextCursor: null }),
      'session/set-config': () => ({ selection: { provider: 'flare', model: 'local-model' } }),
    })
    ;(bare.connection as { capabilities: unknown }).capabilities = { dshTui: { version: 1, methods: ['session/set-config', 'session/history', 'session/fork'] } }
    const second = new SessionController(bare.connection)
    const secondParent = second.getSnapshot().sessionId
    const bareInfo = await second.forkSession('   ')
    const forkCall = bare.calls.find(call => call[0] === 'session/fork')
    expect(forkCall?.[1]).toEqual({ sessionId: secondParent })
    expect((forkCall?.[1] as { name?: string }).name).toBeUndefined()
    // A child forked without a name inherits the parent's title, which is not a fork
    // marker: `forkTitle` stays absent and the notice names the ids only.
    expect(bareInfo.forkTitle).toBeUndefined()
    expect(bareInfo.from).toBe(secondParent)
    const bareItems = second.getSnapshot().items
    expect(bareItems[bareItems.length - 1]).toMatchObject({ kind: 'notice', style: 'dim' })
    expect((bareItems[bareItems.length - 1] as { text?: string }).text).toBe(`Forked child-2 from ${secondParent.slice(0, 8)}`)
    void notify
  })

  it('carries the parent checkpoints into the fork so /rewind works right after one (audit B23)', async () => {
    const repo = mkdtempSync(join(tmpdir(), 'dsh-tui-fork-ckpt-repo-'))
    const state = mkdtempSync(join(tmpdir(), 'dsh-tui-fork-ckpt-state-'))
    const previousState = process.env.XDG_STATE_HOME
    execFileSync('git', ['-C', repo, 'init', '-q'])
    execFileSync('git', ['-C', repo, 'config', 'user.email', 'test@example.invalid'])
    execFileSync('git', ['-C', repo, 'config', 'user.name', 'Test'])
    writeFileSync(join(repo, 'a.txt'), 'one\n', 'utf8')
    execFileSync('git', ['-C', repo, 'add', '-A'])
    execFileSync('git', ['-C', repo, 'commit', '-qm', 'init'])
    process.env.XDG_STATE_HOME = join(state, 'state')
    try {
      // Turn 1 leaves a.txt at 'two'; turn 2 at 'three' and adds c.txt.
      writeFileSync(join(repo, 'a.txt'), 'two\n', 'utf8')
      const tree1 = await gitTreeSnapshot(repo)
      writeFileSync(join(repo, 'a.txt'), 'three\n', 'utf8')
      writeFileSync(join(repo, 'c.txt'), 'made in turn 2\n', 'utf8')
      const tree2 = await gitTreeSnapshot(repo)

      const events = [
        { type: 'turn/start', time: 1000, data: { turn: 1 } },
        { type: 'user/message', time: 1001, data: { content: [{ type: 'text', text: 'first prompt' }], source: { kind: 'user' } } },
        { type: 'turn/end', time: 2000, data: { reason: { kind: 'completed' } } },
        { type: 'turn/start', time: 3000, data: { turn: 2 } },
        { type: 'user/message', time: 3001, data: { content: [{ type: 'text', text: 'second prompt' }], source: { kind: 'user' } } },
        { type: 'turn/end', time: 4000, data: { reason: { kind: 'completed' } } },
      ]
      const { connection, calls } = fakeConnection({
        'session/fork': (params: any) => ({
          sessionId: params.origin === 'rewind' ? 'child-fork-rewound' : 'child-fork',
          at: params.at ?? 5,
        }),
        'session/history': (params: any) => ({ sessionId: params.sessionId, header: { cwd: repo }, total: events.length, events, nextCursor: null }),
        'session/working-directory/get': () => ({ cwd: repo }),
        'session/close': () => ({ closed: true }),
        'session/set-config': () => ({ selection: { provider: 'flare', model: 'local-model' } }),
      })
      ;(connection as { capabilities: unknown }).capabilities = {
        dshTui: { version: 1, methods: ['session/close', 'session/set-config', 'session/history', 'session/fork'] },
      }
      ;(connection.target as unknown as { cwd: string }).cwd = repo
      const controller = new SessionController(connection)
      const parent = controller.getSnapshot().sessionId
      ;(controller as unknown as { turnCount: number }).turnCount = 2
      saveCheckpoint({ sessionId: parent, turn: 1, seq: 2, tree: tree1 ?? '', createdAt: 1, repoRoot: repo })
      saveCheckpoint({ sessionId: parent, turn: 2, seq: 5, tree: tree2 ?? '', createdAt: 2, repoRoot: repo })

      await controller.forkSession('side work')
      // The child's log is the parent's, so its turn numbers name the same boundaries:
      // the parent's trees and fork points come along (the baseline `resumeSession`
      // recorded for the child is replaced by the parent's own turn-2 entry).
      expect(loadCheckpoints('child-fork').map(entry => [entry.turn, entry.tree, entry.seq])).toEqual([
        [1, tree1, 2],
        [2, tree2, 5],
      ])

      // `/rewind 1` right after the fork works instead of refusing with "checkpoints
      // are recorded from when this TUI session opened".
      const rewound = await controller.rewindSession(1)
      expect(rewound).toMatchObject({ turn: 1, turnsBack: 1, treeRestored: true })
      expect(calls.find(call => call[0] === 'session/fork' && (call[1] as { origin?: string }).origin === 'rewind'))
        .toEqual(['session/fork', { sessionId: 'child-fork', at: 2, origin: 'rewind' }])
      expect(readFileSync(join(repo, 'a.txt'), 'utf8')).toBe('two\n')
      expect(existsSync(join(repo, 'c.txt'))).toBe(false)
    } finally {
      if (previousState === undefined) delete process.env.XDG_STATE_HOME
      else process.env.XDG_STATE_HOME = previousState
      rmSync(repo, { recursive: true, force: true })
      rmSync(state, { recursive: true, force: true })
    }
  })

  it('refuses to fork without the bridge capability or while a turn runs', async () => {
    const { connection } = fakeConnection()
    const controller = new SessionController(connection)
    await expect(controller.forkSession('x')).rejects.toThrow('fork needs the sessionData service in this profile')

    const capable = fakeConnection({ 'session/fork': () => ({ sessionId: 'child-3', at: 0 }) })
    ;(capable.connection as { capabilities: unknown }).capabilities = { dshTui: { version: 1, methods: ['session/fork'] } }
    const busy = new SessionController(capable.connection)
    capable.notify('session.status', { sessionId: busy.getSnapshot().sessionId, status: 'running' })
    await expect(busy.forkSession('x')).rejects.toThrow('session is still running')
    expect(busy.getSnapshot().hint).toBe('still running')
    expect(capable.calls.some(call => call[0] === 'session/fork')).toBe(false)
  })

  it('captures a rewind checkpoint when a turn ends, keyed by turn and seq', async () => {
    const repo = mkdtempSync(join(tmpdir(), 'dsh-tui-checkpoint-ctl-'))
    const state = mkdtempSync(join(tmpdir(), 'dsh-tui-checkpoint-state-'))
    const previousState = process.env.XDG_STATE_HOME
    execFileSync('git', ['-C', repo, 'init', '-q'])
    writeFileSync(join(repo, 'note.md'), 'first\n', 'utf8')
    process.env.XDG_STATE_HOME = join(state, 'state')
    try {
      const { connection, notify } = fakeConnection()
      ;(connection.target as { cwd: string }).cwd = repo
      const controller = new SessionController(connection)
      const sessionId = controller.getSnapshot().sessionId
      // The capture runs in the background, so wait for each one before changing the
      // working tree again (otherwise the two trees could race).
      const waitFor = async (count: number): Promise<void> => {
        const deadline = Date.now() + 10_000
        while (Date.now() < deadline && loadCheckpoints(sessionId).length < count) {
          await new Promise(resolve => { setTimeout(resolve, 25) })
        }
      }
      // Two completed turns: the tree each time is what `/rewind` would restore.
      notify('session.event', { sessionId, event: { type: 'turn/end', seq: 4, data: { reason: { kind: 'completed' } } } })
      await waitFor(1)
      writeFileSync(join(repo, 'note.md'), 'second\n', 'utf8')
      notify('session.event', { sessionId, event: { type: 'turn/end', seq: 9, data: { reason: { kind: 'completed' } } } })
      await waitFor(2)
      const stored = loadCheckpoints(sessionId)
      expect(stored).toHaveLength(2)
      expect(stored[0]).toMatchObject({ sessionId, turn: 1, seq: 4 })
      expect(stored[1]).toMatchObject({ sessionId, turn: 2, seq: 9 })
      expect(stored[0]?.tree).toMatch(/^[0-9a-f]{40,64}$/)
      // Turn 2's tree holds the tree as it stood after turn 2, turn 1's the first one.
      expect(execFileSync('git', ['-C', repo, 'show', `${stored[0]?.tree ?? ''}:note.md`], { encoding: 'utf8' }).trim()).toBe('first')
      expect(execFileSync('git', ['-C', repo, 'show', `${stored[1]?.tree ?? ''}:note.md`], { encoding: 'utf8' }).trim()).toBe('second')
    } finally {
      if (previousState === undefined) delete process.env.XDG_STATE_HOME
      else process.env.XDG_STATE_HOME = previousState
      rmSync(repo, { recursive: true, force: true })
      rmSync(state, { recursive: true, force: true })
    }
  })

  it('writes no checkpoint and stays silent when the session directory is not a git work tree', async () => {
    // Not a repository is not a failure: nothing is captured, nothing is recorded, and
    // the transcript carries no warn notice for a turn that could never have a rewind point.
    const state = mkdtempSync(join(tmpdir(), 'dsh-tui-checkpoint-state-'))
    const previousState = process.env.XDG_STATE_HOME
    process.env.XDG_STATE_HOME = join(state, 'state')
    try {
      const { connection, notify } = fakeConnection()
      const controller = new SessionController(connection)
      const sessionId = controller.getSnapshot().sessionId
      notify('session.event', { sessionId, event: { type: 'turn/end', data: { reason: { kind: 'completed' } } } })
      await new Promise(resolve => { setTimeout(resolve, 200) })
      expect(existsSync(checkpointsPath(sessionId))).toBe(false)
      expect(loadCheckpoints(sessionId)).toEqual([])
      const warnings = controller.getSnapshot().items.filter(item => item.kind === 'notice' && item.style === 'warn')
      expect(warnings).toEqual([])
      expect(checkpointMissReason(sessionId, 1)).toEqual({ reason: 'not-recorded' })
    } finally {
      if (previousState === undefined) delete process.env.XDG_STATE_HOME
      else process.env.XDG_STATE_HOME = previousState
      rmSync(state, { recursive: true, force: true })
    }
  })

  it('surfaces a failed checkpoint capture inside a git work tree once as a warn notice (audit S13)', async () => {
    // A real failure inside a repository: the state directory is a file, so the snapshot
    // succeeds but the checkpoint store cannot be written. Every turn fails the same way,
    // and the first one says so in the transcript.
    const repo = mkdtempSync(join(tmpdir(), 'dsh-tui-checkpoint-warn-repo-'))
    const state = mkdtempSync(join(tmpdir(), 'dsh-tui-checkpoint-warn-state-'))
    const previousState = process.env.XDG_STATE_HOME
    execFileSync('git', ['-C', repo, 'init', '-q'])
    execFileSync('git', ['-C', repo, 'config', 'user.email', 'test@example.invalid'])
    execFileSync('git', ['-C', repo, 'config', 'user.name', 'Test'])
    writeFileSync(join(repo, 'a.txt'), 'one\n', 'utf8')
    execFileSync('git', ['-C', repo, 'add', '-A'])
    execFileSync('git', ['-C', repo, 'commit', '-qm', 'init'])
    const notADir = join(state, 'state-is-a-file')
    writeFileSync(notADir, 'not a directory', 'utf8')
    process.env.XDG_STATE_HOME = notADir
    const waitForNotice = async (controller: SessionController): Promise<void> => {
      const deadline = Date.now() + 10_000
      while (Date.now() < deadline && !controller.getSnapshot().items.some(item => item.kind === 'notice')) {
        await new Promise(resolve => { setTimeout(resolve, 25) })
      }
    }
    try {
      const { connection, notify } = fakeConnection()
      ;(connection.target as unknown as { cwd: string }).cwd = repo
      const controller = new SessionController(connection)
      const sessionId = controller.getSnapshot().sessionId
      notify('session.event', { sessionId, event: { type: 'turn/end', seq: 4, data: { reason: { kind: 'completed' } } } })
      await waitForNotice(controller)
      // A second turn with the same failure: the notice is not repeated.
      notify('session.event', { sessionId, event: { type: 'turn/end', seq: 9, data: { reason: { kind: 'completed' } } } })
      await new Promise(resolve => { setTimeout(resolve, 300) })
      const warnings = controller.getSnapshot().items.filter(item => item.kind === 'notice' && item.style === 'warn')
      expect(warnings).toHaveLength(1)
      expect(warnings[0]).toMatchObject({ kind: 'notice', style: 'warn' })
      expect((warnings[0] as { text: string }).text).toMatch(/^checkpoint not recorded for turn 1: /)
      // The reason is recorded too, so `/rewind` names it rather than guessing.
      const miss = checkpointMissReason(sessionId, 1)
      expect(miss.reason).toBe('capture-failed')
      expect((miss as { error?: string }).error ?? '').toContain('ENOTDIR')
    } finally {
      if (previousState === undefined) delete process.env.XDG_STATE_HOME
      else process.env.XDG_STATE_HOME = previousState
      rmSync(repo, { recursive: true, force: true })
      rmSync(state, { recursive: true, force: true })
    }
  })

  it('cancels an in-flight capture when the session is replaced or closed (audit S13)', async () => {
    const repo = mkdtempSync(join(tmpdir(), 'dsh-tui-checkpoint-abort-repo-'))
    const state = mkdtempSync(join(tmpdir(), 'dsh-tui-checkpoint-abort-state-'))
    const previousState = process.env.XDG_STATE_HOME
    execFileSync('git', ['-C', repo, 'init', '-q'])
    execFileSync('git', ['-C', repo, 'config', 'user.email', 'test@example.invalid'])
    execFileSync('git', ['-C', repo, 'config', 'user.name', 'Test'])
    writeFileSync(join(repo, 'a.txt'), 'one\n', 'utf8')
    execFileSync('git', ['-C', repo, 'add', '-A'])
    execFileSync('git', ['-C', repo, 'commit', '-qm', 'init'])
    process.env.XDG_STATE_HOME = join(state, 'state')
    try {
      // `/new` replaces the session: the capture started by the turn it ends is killed
      // instead of snapshotting a tree nobody will rewind to.
      const first = fakeConnection()
      ;(first.connection.target as unknown as { cwd: string }).cwd = repo
      const replaced = new SessionController(first.connection)
      const oldSession = replaced.getSnapshot().sessionId
      first.notify('session.event', { sessionId: oldSession, event: { type: 'turn/end', seq: 4, data: { reason: { kind: 'completed' } } } })
      await replaced.newSession()
      await new Promise(resolve => { setTimeout(resolve, 300) })
      expect(loadCheckpoints(oldSession)).toEqual([])
      expect(checkpointMissReason(oldSession, 1)).toEqual({
        reason: 'capture-failed',
        error: 'the capture was aborted before it finished',
      })
      // Nothing about the old session's capture lands on the session now on screen.
      expect(replaced.getSnapshot().items.filter(item => item.kind === 'notice')).toEqual([])

      // Closing the controller cancels its capture too — and says nothing (it is gone).
      const second = fakeConnection()
      ;(second.connection.target as unknown as { cwd: string }).cwd = repo
      const closing = new SessionController(second.connection)
      const closedSession = closing.getSnapshot().sessionId
      second.notify('session.event', { sessionId: closedSession, event: { type: 'turn/end', seq: 4, data: { reason: { kind: 'completed' } } } })
      await closing.close()
      await new Promise(resolve => { setTimeout(resolve, 300) })
      expect(loadCheckpoints(closedSession)).toEqual([])
      expect(checkpointMissReason(closedSession, 1)).toEqual({
        reason: 'capture-failed',
        error: 'the capture was aborted before it finished',
      })
      expect(closing.getSnapshot().items.filter(item => item.kind === 'notice')).toEqual([])
    } finally {
      if (previousState === undefined) delete process.env.XDG_STATE_HOME
      else process.env.XDG_STATE_HOME = previousState
      rmSync(repo, { recursive: true, force: true })
      rmSync(state, { recursive: true, force: true })
    }
  })

  it('rewinds a turn: forks at its end, restores the tree, resumes the child', async () => {
    const repo = mkdtempSync(join(tmpdir(), 'dsh-tui-rewind-ctl-'))
    const state = mkdtempSync(join(tmpdir(), 'dsh-tui-rewind-state-'))
    const previousState = process.env.XDG_STATE_HOME
    execFileSync('git', ['-C', repo, 'init', '-q'])
    execFileSync('git', ['-C', repo, 'config', 'user.email', 'test@example.invalid'])
    execFileSync('git', ['-C', repo, 'config', 'user.name', 'Test'])
    writeFileSync(join(repo, 'a.txt'), 'one\n', 'utf8')
    execFileSync('git', ['-C', repo, 'add', '-A'])
    execFileSync('git', ['-C', repo, 'commit', '-qm', 'init'])
    process.env.XDG_STATE_HOME = join(state, 'state')
    try {
      // The child's log: the two turns the fork keeps.
      const childLog = [
        { type: 'turn/start', time: 1000, data: { turn: 1 } },
        { type: 'user/message', time: 1001, data: { content: [{ type: 'text', text: 'first' }], source: { kind: 'user' } } },
        { type: 'turn/end', seq: 4, time: 1500, data: { reason: { kind: 'completed' } } },
        { type: 'turn/start', time: 2000, data: { turn: 2 } },
        { type: 'user/message', time: 2001, data: { content: [{ type: 'text', text: 'second' }], source: { kind: 'user' } } },
        { type: 'turn/end', seq: 9, time: 2500, data: { reason: { kind: 'completed' } } },
      ]
      const { connection, notify, calls, request } = fakeConnection({
        'session/fork': (params: any) => ({ sessionId: 'child-rewind', at: params.at }),
        'session/history': () => ({ sessionId: 'child-rewind', header: { cwd: repo }, total: childLog.length, events: childLog, nextCursor: null }),
        'session/working-directory/get': () => ({ cwd: repo }),
        'session/close': () => ({ closed: true }),
        'session/set-config': () => ({ selection: { provider: 'flare', model: 'local-model' } }),
      })
      ;(connection.target as unknown as { cwd: string }).cwd = repo
      ;(connection as { capabilities: unknown }).capabilities = {
        dshTui: { version: 1, methods: ['session/cancel', 'session/close', 'session/set-config', 'session/history', 'session/fork'] },
      }
      const controller = new SessionController(connection)
      const parent = controller.getSnapshot().sessionId
      const waitFor = async (sessionId: string, count: number): Promise<void> => {
        const deadline = Date.now() + 10_000
        while (Date.now() < deadline && loadCheckpoints(sessionId).length < count) {
          await new Promise(resolve => { setTimeout(resolve, 25) })
        }
      }
      // Turn 1 leaves a.txt at 'two', turn 2 at 'three' and adds c.txt.
      writeFileSync(join(repo, 'a.txt'), 'two\n', 'utf8')
      notify('session.event', { sessionId: parent, event: { type: 'turn/end', seq: 4, data: { reason: { kind: 'completed' } } } })
      await waitFor(parent, 1)
      writeFileSync(join(repo, 'a.txt'), 'three\n', 'utf8')
      writeFileSync(join(repo, 'c.txt'), 'made in turn 2\n', 'utf8')
      notify('session.event', { sessionId: parent, event: { type: 'turn/end', seq: 9, data: { reason: { kind: 'completed' } } } })
      await waitFor(parent, 2)

      const info = await controller.rewindSession(1)
      // The fork is cut at the target turn's `turn/end`, with the rewind origin.
      expect(calls.find(call => call[0] === 'session/fork')).toEqual(['session/fork', { sessionId: parent, at: 4, origin: 'rewind' }])
      expect(info).toMatchObject({ sessionId: 'child-rewind', from: parent, turn: 1, turnsBack: 1, at: 4, treeRestored: true })
      // The working tree is back to turn 1: a.txt 'two', c.txt (created later) gone.
      expect(readFileSync(join(repo, 'a.txt'), 'utf8')).toBe('two\n')
      expect(existsSync(join(repo, 'c.txt'))).toBe(false)
      expect(info.removedFiles).toBe(1)
      // The child is active and its log replayed; the parent was closed but stays on disk.
      expect(controller.getSnapshot().sessionId).toBe('child-rewind')
      expect(calls.find(call => call[0] === 'session/resume')).toEqual(['session/resume', { sessionId: 'child-rewind' }])
      expect(calls.find(call => call[0] === 'session/close')).toEqual(['session/close', { sessionId: parent }])
      // The state the rewind left behind was snapshotted first: the parent's turn-2
      // checkpoint now holds the pre-rewind tree (a.txt 'three' + c.txt).
      const parentCheckpoints = loadCheckpoints(parent)
      const preRewind = parentCheckpoints.find(entry => entry.turn === 2)
      expect(preRewind).toBeDefined()
      expect(execFileSync('git', ['-C', repo, 'show', `${preRewind?.tree ?? ''}:a.txt`], { encoding: 'utf8' })).toBe('three\n')
      expect(execFileSync('git', ['-C', repo, 'show', `${preRewind?.tree ?? ''}:c.txt`], { encoding: 'utf8' })).toBe('made in turn 2\n')
      // The child inherits the checkpoints at or before the restored boundary, but not
      // the pre-rewind one, so it can keep rewinding.
      expect(loadCheckpoints('child-rewind').map(entry => entry.turn)).toEqual([1])
      // The replayed log is what was there before, so the rewind's lasting sign is a dim
      // notice naming both short ids and the turn restored.
      const rewindNotices = controller.getSnapshot().items
        .filter((item): item is Extract<typeof item, { kind: 'notice' }> => item.kind === 'notice')
      expect(rewindNotices).toContainEqual({
        id: expect.any(Number),
        kind: 'notice',
        style: 'dim',
        text: `Rewound 1 turn to child-re from ${parent.slice(0, 8)} · turn 1`,
      })
      void request
    } finally {
      if (previousState === undefined) delete process.env.XDG_STATE_HOME
      else process.env.XDG_STATE_HOME = previousState
      rmSync(repo, { recursive: true, force: true })
      rmSync(state, { recursive: true, force: true })
    }
  })

  it('rewinds the conversation alone when restoreTree is false (Wave 2)', async () => {
    const repo = mkdtempSync(join(tmpdir(), 'dsh-tui-rewind-conv-'))
    const state = mkdtempSync(join(tmpdir(), 'dsh-tui-rewind-conv-state-'))
    const previousState = process.env.XDG_STATE_HOME
    execFileSync('git', ['-C', repo, 'init', '-q'])
    execFileSync('git', ['-C', repo, 'config', 'user.email', 'test@example.invalid'])
    execFileSync('git', ['-C', repo, 'config', 'user.name', 'Test'])
    writeFileSync(join(repo, 'a.txt'), 'one\n', 'utf8')
    execFileSync('git', ['-C', repo, 'add', '-A'])
    execFileSync('git', ['-C', repo, 'commit', '-qm', 'init'])
    process.env.XDG_STATE_HOME = join(state, 'state')
    try {
      const childLog = [
        { type: 'turn/start', time: 1000, data: { turn: 1 } },
        { type: 'user/message', time: 1001, data: { content: [{ type: 'text', text: 'first' }], source: { kind: 'user' } } },
        { type: 'turn/end', seq: 4, time: 1500, data: { reason: { kind: 'completed' } } },
      ]
      const { connection, notify, calls } = fakeConnection({
        'session/fork': (params: any) => ({ sessionId: 'child-conv', at: params.at }),
        'session/history': () => ({ sessionId: 'child-conv', header: { cwd: repo }, total: childLog.length, events: childLog, nextCursor: null }),
        'session/working-directory/get': () => ({ cwd: repo }),
        'session/close': () => ({ closed: true }),
        'session/set-config': () => ({ selection: { provider: 'flare', model: 'local-model' } }),
      })
      ;(connection.target as unknown as { cwd: string }).cwd = repo
      ;(connection as { capabilities: unknown }).capabilities = {
        dshTui: { version: 1, methods: ['session/cancel', 'session/close', 'session/set-config', 'session/history', 'session/fork'] },
      }
      const controller = new SessionController(connection)
      const parent = controller.getSnapshot().sessionId
      const waitFor = async (sessionId: string, count: number): Promise<void> => {
        const deadline = Date.now() + 10_000
        while (Date.now() < deadline && loadCheckpoints(sessionId).length < count) {
          await new Promise(resolve => { setTimeout(resolve, 25) })
        }
      }
      // Turn 1 leaves a.txt at 'two'; turn 2 at 'three' and adds c.txt.
      writeFileSync(join(repo, 'a.txt'), 'two\n', 'utf8')
      notify('session.event', { sessionId: parent, event: { type: 'turn/end', seq: 4, data: { reason: { kind: 'completed' } } } })
      await waitFor(parent, 1)
      writeFileSync(join(repo, 'a.txt'), 'three\n', 'utf8')
      writeFileSync(join(repo, 'c.txt'), 'made in turn 2\n', 'utf8')
      notify('session.event', { sessionId: parent, event: { type: 'turn/end', seq: 9, data: { reason: { kind: 'completed' } } } })
      await waitFor(parent, 2)

      const info = await controller.rewindSession(1, { restoreTree: false })
      expect(calls.find(call => call[0] === 'session/fork')).toEqual(['session/fork', { sessionId: parent, at: 4, origin: 'rewind' }])
      expect(info).toMatchObject({ sessionId: 'child-conv', from: parent, turn: 1, turnsBack: 1, at: 4, treeRestored: false, conversationOnly: true })
      expect(info.restoredFiles).toBeUndefined()
      // No snapshot and no checkout: the working tree is exactly as turn 2 left it.
      expect(readFileSync(join(repo, 'a.txt'), 'utf8')).toBe('three\n')
      expect(existsSync(join(repo, 'c.txt'))).toBe(true)
      // No recovery point was recorded beside the current turn's checkpoint either.
      expect(loadCheckpoints(parent).find(entry => entry.turn === 2)?.rewind).toBeUndefined()
      // The child still carries the checkpoints up to the boundary it kept.
      expect(loadCheckpoints('child-conv').map(entry => entry.turn)).toEqual([1])
      // The notice says the tree was left alone, so the move is not mistaken for a restore.
      const notices = controller.getSnapshot().items
        .filter((item): item is Extract<typeof item, { kind: 'notice' }> => item.kind === 'notice')
      expect(notices).toContainEqual({
        id: expect.any(Number),
        kind: 'notice',
        style: 'dim',
        text: `Rewound 1 turn to child-co from ${parent.slice(0, 8)} · turn 1 (conversation only)`,
      })
    } finally {
      if (previousState === undefined) delete process.env.XDG_STATE_HOME
      else process.env.XDG_STATE_HOME = previousState
      rmSync(repo, { recursive: true, force: true })
      rmSync(state, { recursive: true, force: true })
    }
  })

  it('rewinds the conversation alone without a checkpoint or a git work tree (Wave 2, adaptive)', async () => {
    const state = mkdtempSync(join(tmpdir(), 'dsh-tui-rewind-conv-nockpt-'))
    const previousState = process.env.XDG_STATE_HOME
    process.env.XDG_STATE_HOME = join(state, 'state')
    try {
      const log = [
        { type: 'turn/start', time: 1000, data: { turn: 1 } },
        { type: 'user/message', time: 1001, data: { content: [{ type: 'text', text: 'first' }], source: { kind: 'user' } } },
        { type: 'turn/end', time: 1500, data: { reason: { kind: 'completed' } } },
        { type: 'turn/start', time: 2000, data: { turn: 2 } },
        { type: 'user/message', time: 2001, data: { content: [{ type: 'text', text: 'second' }], source: { kind: 'user' } } },
        { type: 'turn/end', time: 2500, data: { reason: { kind: 'completed' } } },
      ]
      const setup = (): { controller: SessionController; parent: string; calls: Array<[string, unknown]> } => {
        const fake = fakeConnection({
          'session/fork': (params: any) => ({ sessionId: 'child-no-tree', at: params.at }),
          'session/history': (params: any) => ({ sessionId: params?.sessionId, header: { cwd: '/tmp' }, total: log.length, events: log, nextCursor: null }),
          'session/working-directory/get': () => ({ cwd: '/tmp' }),
          'session/close': () => ({ closed: true }),
          'session/set-config': () => ({ selection: { provider: 'flare', model: 'local-model' } }),
        })
        ;(fake.connection as { capabilities: unknown }).capabilities = {
          dshTui: { version: 1, methods: ['session/cancel', 'session/close', 'session/set-config', 'session/history', 'session/fork'] },
        }
        ;(fake.connection.target as unknown as { cwd: string }).cwd = '/tmp'
        const controller = new SessionController(fake.connection)
        const parent = controller.getSnapshot().sessionId
        ;(controller as unknown as { turnCount: number }).turnCount = 2
        return { controller, parent, calls: fake.calls }
      }

      // Asking for the tree explicitly still refuses: /tmp is not a git work tree, so no
      // checkpoint for turn 1 can exist.
      const withTree = setup()
      await expect(withTree.controller.rewindSession(1, { restoreTree: true }))
        .rejects.toThrow('rewind needs the working directory to be a git work tree: /tmp is not one')

      // The default adapts to the directory: outside a git work tree no checkpoint can
      // exist, so `/rewind` falls back to the conversation alone instead of refusing.
      const adaptive = setup()
      const adaptiveInfo = await adaptive.controller.rewindSession(1)
      // The fork is cut at turn 1's `turn/end`, whose event index is 2 in the log.
      expect(adaptive.calls.find(call => call[0] === 'session/fork'))
        .toEqual(['session/fork', { sessionId: adaptive.parent, at: 2, origin: 'rewind' }])
      expect(adaptiveInfo).toMatchObject({
        sessionId: 'child-no-tree', from: adaptive.parent, turn: 1, turnsBack: 1, at: 2,
        treeRestored: false, conversationOnly: true,
      })
      expect(adaptiveInfo.restoredFiles).toBeUndefined()
      // The dim notice names it as conversation-only, so the fallback is visible.
      const adaptiveNotices = adaptive.controller.getSnapshot().items
        .filter((item): item is Extract<typeof item, { kind: 'notice' }> => item.kind === 'notice')
      expect(adaptiveNotices).toContainEqual({
        id: expect.any(Number),
        kind: 'notice',
        style: 'dim',
        text: `Rewound 1 turn to child-no from ${adaptive.parent.slice(0, 8)} · turn 1 (conversation only)`,
      })

      const { controller, parent, calls } = setup()
      const info = await controller.rewindSession(1, { restoreTree: false })
      expect(calls.find(call => call[0] === 'session/fork')).toEqual(['session/fork', { sessionId: parent, at: 2, origin: 'rewind' }])
      expect(info).toMatchObject({ sessionId: 'child-no-tree', from: parent, turn: 1, turnsBack: 1, at: 2, treeRestored: false, conversationOnly: true })
    } finally {
      if (previousState === undefined) delete process.env.XDG_STATE_HOME
      else process.env.XDG_STATE_HOME = previousState
      rmSync(state, { recursive: true, force: true })
    }
  })

  it('waits for EVERY in-flight capture before rewinding, not only the newest (Wave A2)', async () => {
    const state = mkdtempSync(join(tmpdir(), 'dsh-tui-rewind-captures-'))
    const previousState = process.env.XDG_STATE_HOME
    process.env.XDG_STATE_HOME = join(state, 'state')
    const deferred = (): { promise: Promise<void>; resolve: () => void } => {
      let resolve: () => void = () => {}
      const promise = new Promise<void>(done => { resolve = done })
      return { promise, resolve }
    }
    try {
      const log = [
        { type: 'turn/start', time: 1000, data: { turn: 1 } },
        { type: 'user/message', time: 1001, data: { content: [{ type: 'text', text: 'first' }], source: { kind: 'user' } } },
        { type: 'turn/end', time: 1500, data: { reason: { kind: 'completed' } } },
        { type: 'turn/start', time: 2000, data: { turn: 2 } },
        { type: 'user/message', time: 2001, data: { content: [{ type: 'text', text: 'second' }], source: { kind: 'user' } } },
        { type: 'turn/end', time: 2500, data: { reason: { kind: 'completed' } } },
      ]
      const fake = fakeConnection({
        'session/fork': (params: any) => ({ sessionId: 'child-captures', at: params.at }),
        'session/history': (params: any) => ({ sessionId: params?.sessionId, header: { cwd: '/tmp' }, total: log.length, events: log, nextCursor: null }),
        'session/working-directory/get': () => ({ cwd: '/tmp' }),
        'session/close': () => ({ closed: true }),
        'session/set-config': () => ({ selection: { provider: 'flare', model: 'local-model' } }),
      })
      ;(fake.connection as { capabilities: unknown }).capabilities = {
        dshTui: { version: 1, methods: ['session/cancel', 'session/close', 'session/set-config', 'session/history', 'session/fork'] },
      }
      ;(fake.connection.target as unknown as { cwd: string }).cwd = '/tmp'
      const controller = new SessionController(fake.connection)
      ;(controller as unknown as { turnCount: number }).turnCount = 2
      // Two overlapping background captures: turn 1's is slow, turn 2's finishes first.
      // Tracking only the newest would let the rewind fork and restore the tree while the
      // older capture was still reading it, corrupting that turn's checkpoint.
      const slow = deferred()
      const fast = deferred()
      const internals = controller as unknown as { trackCapture(capture: Promise<void>): void }
      internals.trackCapture(slow.promise)
      internals.trackCapture(fast.promise)
      const rewinding = controller.rewindSession(1)
      fast.resolve()
      await new Promise(resolve => { setTimeout(resolve, 50) })
      // The newer capture finished, yet the rewind is still waiting on the older one.
      expect(fake.calls.some(call => call[0] === 'session/fork')).toBe(false)
      slow.resolve()
      const info = await rewinding
      expect(info).toMatchObject({ sessionId: 'child-captures', treeRestored: false, conversationOnly: true })
      expect(fake.calls.find(call => call[0] === 'session/fork')?.[1]).toMatchObject({ at: 2, origin: 'rewind' })
    } finally {
      if (previousState === undefined) delete process.env.XDG_STATE_HOME
      else process.env.XDG_STATE_HOME = previousState
      rmSync(state, { recursive: true, force: true })
    }
  })

  it('lists the completed turns as rewind targets newest-first, with their prompts and checkpoints (Wave 2)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-tui-rewind-targets-'))
    const previousState = process.env.XDG_STATE_HOME
    process.env.XDG_STATE_HOME = join(dir, 'state')
    try {
      const { connection, notify } = fakeConnection()
      // A directory that is not a git work tree: the background captures record nothing,
      // so only the checkpoint this test saves by hand exists.
      ;(connection.target as { cwd: string }).cwd = dir
      const controller = new SessionController(connection)
      const sessionId = controller.getSnapshot().sessionId
      expect(controller.rewindTargets()).toEqual([])
      const completeTurn = async (text: string): Promise<void> => {
        await controller.submit(text)
        notify('session.status', { sessionId, status: 'idle' })
        notify('session.event', { sessionId, event: { type: 'turn/end', data: { reason: { kind: 'completed' } } } })
      }
      await completeTurn('first prompt')
      // One completed turn cannot be rewound past (target = 0 is not a valid fork point).
      expect(controller.rewindTargets()).toEqual([])
      await completeTurn('second prompt')
      await completeTurn('third prompt')
      // A prompt with no completed turn behind it is not a rewind destination.
      await controller.submit('still running')
      // Rewinding turn 2 (turnsBack: 2) restores turn 1's checkpoint; rewinding turn 3
      // (turnsBack: 1) restores turn 2's checkpoint (missing here). The checkpoint records
      // its worktree root: a root-less legacy entry can never have its files restored.
      saveCheckpoint({ sessionId, turn: 1, tree: 'a'.repeat(40), createdAt: 1, repoRoot: dir })

      expect(controller.rewindTargets()).toEqual([
        { turnsBack: 1, turn: 3, text: 'third prompt', hasCheckpoint: false },
        { turnsBack: 2, turn: 2, text: 'second prompt', hasCheckpoint: true },
      ])
    } finally {
      if (previousState === undefined) delete process.env.XDG_STATE_HOME
      else process.env.XDG_STATE_HOME = previousState
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('offers a root-less legacy checkpoint as conversation-only in the rewind picker', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-tui-rewind-targets-legacy-'))
    const previousState = process.env.XDG_STATE_HOME
    process.env.XDG_STATE_HOME = join(dir, 'state')
    try {
      const { connection, notify } = fakeConnection()
      ;(connection.target as { cwd: string }).cwd = dir
      const controller = new SessionController(connection)
      const sessionId = controller.getSnapshot().sessionId
      const completeTurn = async (text: string): Promise<void> => {
        await controller.submit(text)
        notify('session.status', { sessionId, status: 'idle' })
        notify('session.event', { sessionId, event: { type: 'turn/end', data: { reason: { kind: 'completed' } } } })
      }
      await completeTurn('first prompt')
      await completeTurn('second prompt')
      await completeTurn('third prompt')
      // A v1 entry: written before `repoRoot` was recorded, so `rewindSession` refuses to
      // restore its files. Offering it as "checkpoint ready" in the picker would lead
      // straight to that refusal; it has to read as conversation-only instead.
      saveCheckpoint({ sessionId, turn: 1, tree: 'a'.repeat(40), createdAt: 1 })
      saveCheckpoint({ sessionId, turn: 2, tree: 'b'.repeat(40), createdAt: 2, repoRoot: dir })

      expect(controller.rewindTargets()).toEqual([
        { turnsBack: 1, turn: 3, text: 'third prompt', hasCheckpoint: true },
        { turnsBack: 2, turn: 2, text: 'second prompt', hasCheckpoint: false },
      ])
    } finally {
      if (previousState === undefined) delete process.env.XDG_STATE_HOME
      else process.env.XDG_STATE_HOME = previousState
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('records a baseline checkpoint when a session is resumed, so the next turn rewinds', async () => {
    const repo = mkdtempSync(join(tmpdir(), 'dsh-tui-rewind-baseline-'))
    const state = mkdtempSync(join(tmpdir(), 'dsh-tui-rewind-baseline-state-'))
    const previousState = process.env.XDG_STATE_HOME
    execFileSync('git', ['-C', repo, 'init', '-q'])
    execFileSync('git', ['-C', repo, 'config', 'user.email', 'test@example.invalid'])
    execFileSync('git', ['-C', repo, 'config', 'user.name', 'Test'])
    writeFileSync(join(repo, 'a.txt'), 'one\n', 'utf8')
    execFileSync('git', ['-C', repo, 'add', '-A'])
    execFileSync('git', ['-C', repo, 'commit', '-qm', 'init'])
    process.env.XDG_STATE_HOME = join(state, 'state')
    try {
      // The resumed session already has two turns, none of whose `turn/end` this TUI
      // ever saw — so it starts with no checkpoints at all.
      const log = [
        { type: 'turn/start', time: 1000, data: { turn: 1 } },
        { type: 'user/message', time: 1001, data: { content: [{ type: 'text', text: 'first' }], source: { kind: 'user' } } },
        { type: 'turn/end', time: 1500, data: { reason: { kind: 'completed' } } },
        { type: 'turn/start', time: 2000, data: { turn: 2 } },
        { type: 'user/message', time: 2001, data: { content: [{ type: 'text', text: 'second' }], source: { kind: 'user' } } },
        { type: 'turn/end', time: 2500, data: { reason: { kind: 'completed' } } },
      ]
      const { connection, notify, calls } = fakeConnection({
        'session/fork': (params: any) => ({ sessionId: 'child-baseline', at: params.at }),
        'session/history': (params: any) => ({
          sessionId: params?.sessionId, header: { cwd: repo }, total: log.length, events: log, nextCursor: null,
        }),
        'session/working-directory/get': () => ({ cwd: repo }),
        'session/close': () => ({ closed: true }),
        'session/set-config': () => ({ selection: { provider: 'flare', model: 'local-model' } }),
      })
      ;(connection as { capabilities: unknown }).capabilities = {
        dshTui: { version: 1, methods: ['session/cancel', 'session/close', 'session/set-config', 'session/history', 'session/fork'] },
      }
      const controller = new SessionController(connection)
      // The working tree as it stands when the session is opened.
      writeFileSync(join(repo, 'a.txt'), 'before turn 3\n', 'utf8')
      await controller.resumeSession('old-session')
      // Opening the session recorded the baseline for the turn count it already had.
      const afterResume = loadCheckpoints('old-session')
      expect(afterResume.map(entry => entry.turn)).toEqual([2])
      expect(afterResume[0]?.seq).toBeUndefined()
      expect(execFileSync('git', ['-C', repo, 'show', `${afterResume[0]?.tree ?? ''}:a.txt`], { encoding: 'utf8' })).toBe('before turn 3\n')

      // Turn 3 runs and ends: its own checkpoint is captured, so there are two.
      writeFileSync(join(repo, 'a.txt'), 'after turn 3\n', 'utf8')
      writeFileSync(join(repo, 'b.txt'), 'made in turn 3\n', 'utf8')
      notify('session.event', { sessionId: 'old-session', event: { type: 'turn/end', seq: 12, data: { reason: { kind: 'completed' } } } })
      const deadline = Date.now() + 10_000
      while (Date.now() < deadline && loadCheckpoints('old-session').length < 2) {
        await new Promise(resolve => { setTimeout(resolve, 25) })
      }
      expect(loadCheckpoints('old-session').map(entry => entry.turn)).toEqual([2, 3])

      // `/rewind 1` goes back to the baseline: the state before turn 3.
      const info = await controller.rewindSession(1)
      // Turn 2's `turn/end` is event index 5 of the log (the baseline carries no seq).
      expect(calls.find(call => call[0] === 'session/fork')).toEqual(['session/fork', { sessionId: 'old-session', at: 5, origin: 'rewind' }])
      expect(info).toMatchObject({ sessionId: 'child-baseline', turn: 2, at: 5, treeRestored: true })
      expect(readFileSync(join(repo, 'a.txt'), 'utf8')).toBe('before turn 3\n')
      expect(existsSync(join(repo, 'b.txt'))).toBe(false)
      // The child carries the checkpoints up to the restored boundary, and nothing past it.
      expect(loadCheckpoints('child-baseline').map(entry => entry.turn)).toEqual([2])
      expect(controller.getSnapshot().sessionId).toBe('child-baseline')
    } finally {
      if (previousState === undefined) delete process.env.XDG_STATE_HOME
      else process.env.XDG_STATE_HOME = previousState
      rmSync(repo, { recursive: true, force: true })
      rmSync(state, { recursive: true, force: true })
    }
  })

  it('counts every turn/end, so an empty aborted turn cannot shift a rewind boundary (audit B13)', async () => {
    const repo = mkdtempSync(join(tmpdir(), 'dsh-tui-rewind-counter-'))
    const state = mkdtempSync(join(tmpdir(), 'dsh-tui-rewind-counter-state-'))
    const previousState = process.env.XDG_STATE_HOME
    execFileSync('git', ['-C', repo, 'init', '-q'])
    execFileSync('git', ['-C', repo, 'config', 'user.email', 'test@example.invalid'])
    execFileSync('git', ['-C', repo, 'config', 'user.name', 'Test'])
    writeFileSync(join(repo, 'a.txt'), 'one\n', 'utf8')
    execFileSync('git', ['-C', repo, 'add', '-A'])
    execFileSync('git', ['-C', repo, 'commit', '-qm', 'init'])
    process.env.XDG_STATE_HOME = join(state, 'state')
    try {
      // Two turns with content plus an empty aborted one: three `turn/end` events,
      // which `replayEvents` reports as two turns (it counts only visible ones).
      const log = [
        { type: 'turn/start', seq: 0, time: 1000, data: { turn: 1 } },
        { type: 'user/message', seq: 1, time: 1001, data: { content: [{ type: 'text', text: 'first' }], source: { kind: 'user' } } },
        { type: 'turn/end', seq: 2, time: 1500, data: { reason: { kind: 'completed' } } },
        { type: 'turn/start', seq: 3, time: 2000, data: { turn: 2 } },
        { type: 'turn/end', seq: 4, time: 2200, data: { reason: { kind: 'aborted' } } },
        { type: 'turn/start', seq: 5, time: 3000, data: { turn: 3 } },
        { type: 'user/message', seq: 6, time: 3001, data: { content: [{ type: 'text', text: 'third' }], source: { kind: 'user' } } },
        { type: 'turn/end', seq: 7, time: 3500, data: { reason: { kind: 'completed' } } },
      ]
      const { connection, notify, calls } = fakeConnection({
        'session/fork': (params: any) => ({ sessionId: 'child-counter', at: params.at }),
        'session/history': (params: any) => ({
          sessionId: params?.sessionId, header: { cwd: repo }, total: log.length, events: log, nextCursor: null,
        }),
        'session/working-directory/get': () => ({ cwd: repo }),
        'session/close': () => ({ closed: true }),
        'session/set-config': () => ({ selection: { provider: 'flare', model: 'local-model' } }),
      })
      ;(connection as { capabilities: unknown }).capabilities = {
        dshTui: { version: 1, methods: ['session/cancel', 'session/close', 'session/set-config', 'session/history', 'session/fork'] },
      }
      const controller = new SessionController(connection)
      const info = await controller.resumeSession('aborted-session')
      // The replay shows two turns with content; the counter has three completed ones.
      expect(info.turns).toBe(2)
      expect(loadCheckpoints('aborted-session').map(entry => entry.turn)).toEqual([3])

      // One more turn runs and ends: turn 4.
      writeFileSync(join(repo, 'a.txt'), 'after turn 4\n', 'utf8')
      writeFileSync(join(repo, 'b.txt'), 'made in turn 4\n', 'utf8')
      notify('session.event', { sessionId: 'aborted-session', event: { type: 'turn/end', seq: 12, data: { reason: { kind: 'completed' } } } })
      const deadline = Date.now() + 10_000
      while (Date.now() < deadline && loadCheckpoints('aborted-session').length < 2) {
        await new Promise(resolve => { setTimeout(resolve, 25) })
      }
      expect(loadCheckpoints('aborted-session').map(entry => entry.turn)).toEqual([3, 4])

      const rewound = await controller.rewindSession(1)
      // Turn 3's `turn/end` is the one at seq 7 (the third `turn/end`). Seeding the
      // count from the replay's two visible turns would have cut at seq 4 instead —
      // dropping the third turn from the conversation while keeping its files.
      expect(calls.find(call => call[0] === 'session/fork')).toEqual(['session/fork', { sessionId: 'aborted-session', at: 7, origin: 'rewind' }])
      expect(rewound).toMatchObject({ sessionId: 'child-counter', turn: 3, at: 7, treeRestored: true })
      expect(readFileSync(join(repo, 'a.txt'), 'utf8')).toBe('one\n')
      expect(existsSync(join(repo, 'b.txt'))).toBe(false)
    } finally {
      if (previousState === undefined) delete process.env.XDG_STATE_HOME
      else process.env.XDG_STATE_HOME = previousState
      rmSync(repo, { recursive: true, force: true })
      rmSync(state, { recursive: true, force: true })
    }
  })

  it('derives the fork point from the session log when the checkpoint has no seq', async () => {
    const repo = mkdtempSync(join(tmpdir(), 'dsh-tui-rewind-seq-'))
    const state = mkdtempSync(join(tmpdir(), 'dsh-tui-rewind-seq-state-'))
    const previousState = process.env.XDG_STATE_HOME
    execFileSync('git', ['-C', repo, 'init', '-q'])
    writeFileSync(join(repo, 'a.txt'), 'one\n', 'utf8')
    process.env.XDG_STATE_HOME = join(state, 'state')
    try {
      // A log whose events carry no `seq`: the index in the log is the fork point.
      const log = [
        { type: 'turn/start', time: 1000, data: { turn: 1 } },
        { type: 'user/message', time: 1001, data: { content: [{ type: 'text', text: 'first' }], source: { kind: 'user' } } },
        { type: 'turn/end', time: 1500, data: { reason: { kind: 'completed' } } },
        { type: 'turn/start', time: 2000, data: { turn: 2 } },
        { type: 'user/message', time: 2001, data: { content: [{ type: 'text', text: 'second' }], source: { kind: 'user' } } },
        { type: 'turn/end', time: 2500, data: { reason: { kind: 'completed' } } },
      ]
      const { connection, calls } = fakeConnection({
        'session/fork': (params: any) => ({ sessionId: 'child-derive', at: params.at }),
        'session/history': (params: any) => (params?.sessionId === 'child-derive'
          ? { sessionId: 'child-derive', header: { cwd: repo }, total: log.length, events: log, nextCursor: null }
          : { sessionId: params?.sessionId, header: { cwd: repo }, total: log.length, events: log, nextCursor: null }),
        'session/working-directory/get': () => ({ cwd: repo }),
        'session/close': () => ({ closed: true }),
        'session/set-config': () => ({ selection: { provider: 'flare', model: 'local-model' } }),
      })
      ;(connection.target as unknown as { cwd: string }).cwd = repo
      ;(connection as { capabilities: unknown }).capabilities = {
        dshTui: { version: 1, methods: ['session/close', 'session/set-config', 'session/history', 'session/fork'] },
      }
      const controller = new SessionController(connection)
      const parent = controller.getSnapshot().sessionId
      // A checkpoint for turn 1 recorded without a `seq` and with the real tree.
      const tree = await gitTreeSnapshot(repo)
      expect(tree).toBeDefined()
      saveCheckpoint({ sessionId: parent, turn: 1, tree: tree as string, createdAt: 1, repoRoot: repo })
      // Two completed turns; the live events carry no seq either.
      const { notify } = fakeConnection()
      void notify
      ;(controller as unknown as { turnCount: number }).turnCount = 2

      const info = await controller.rewindSession(1)
      // Turn 1's `turn/end` is event index 2 of the merged log.
      expect(calls.find(call => call[0] === 'session/fork')).toEqual(['session/fork', { sessionId: parent, at: 2, origin: 'rewind' }])
      expect(info).toMatchObject({ sessionId: 'child-derive', turn: 1, at: 2, treeRestored: true })
    } finally {
      if (previousState === undefined) delete process.env.XDG_STATE_HOME
      else process.env.XDG_STATE_HOME = previousState
      rmSync(repo, { recursive: true, force: true })
      rmSync(state, { recursive: true, force: true })
    }
  })

  it('refuses to rewind when there is nothing to go back to', async () => {
    const state = mkdtempSync(join(tmpdir(), 'dsh-tui-rewind-refuse-state-'))
    const previousState = process.env.XDG_STATE_HOME
    process.env.XDG_STATE_HOME = join(state, 'state')
    try {
      const { connection, calls } = fakeConnection({ 'session/fork': () => ({ sessionId: 'child' }) })
      ;(connection as { capabilities: unknown }).capabilities = { dshTui: { version: 1, methods: ['session/fork'] } }
      const controller = new SessionController(connection)
      // No completed turns yet.
      await expect(controller.rewindSession(1)).rejects.toThrow('nothing to rewind to')
      // A session with turns but no checkpoint: the default cwd (`/tmp`) is not a git
      // work tree at all, so an explicit tree restore is what the refusal names (the
      // adaptive default falls back to conversation-only there instead of refusing).
      ;(controller as unknown as { turnCount: number }).turnCount = 3
      await expect(controller.rewindSession(1, { restoreTree: true }))
        .rejects.toThrow('rewind needs the working directory to be a git work tree: /tmp is not one')
      await expect(controller.rewindSession(9)).rejects.toThrow('nothing to rewind to')
      await expect(controller.rewindSession(-1)).rejects.toThrow('rewind needs a number of turns (/rewind [n])')
      // `/rewind 0` (restore the latest checkpoint) with nothing recorded: same split —
      // not a repository here, "nothing to restore" inside one.
      await expect(controller.rewindSession(0)).rejects.toThrow('rewind needs the working directory to be a git work tree: /tmp is not one')
      expect(calls.some(call => call[0] === 'session/fork')).toBe(false)

      // Inside a git work tree the refusal says the other thing: the turn predates
      // this TUI session, so it was never captured.
      const repo = mkdtempSync(join(tmpdir(), 'dsh-tui-rewind-nockpt-'))
      try {
        execFileSync('git', ['-C', repo, 'init', '-q'])
        ;(controller as unknown as { state: { cwd: string } }).state.cwd = repo
        await expect(controller.rewindSession(1)).rejects.toThrow(
          'no checkpoint for turn 2 — checkpoints are recorded from when this TUI session opened, so earlier turns cannot be rewound to',
        )
        await expect(controller.rewindSession(0)).rejects.toThrow('nothing to restore: this session has no checkpoint')
      } finally {
        rmSync(repo, { recursive: true, force: true })
      }
    } finally {
      if (previousState === undefined) delete process.env.XDG_STATE_HOME
      else process.env.XDG_STATE_HOME = previousState
      rmSync(state, { recursive: true, force: true })
    }
  })

  it('names the real reason a turn has no checkpoint (audit B15)', async () => {
    resetCaptureFailures()
    const state = mkdtempSync(join(tmpdir(), 'dsh-tui-rewind-reason-state-'))
    const repo = mkdtempSync(join(tmpdir(), 'dsh-tui-rewind-reason-'))
    const previousState = process.env.XDG_STATE_HOME
    execFileSync('git', ['-C', repo, 'init', '-q'])
    process.env.XDG_STATE_HOME = join(state, 'state')
    const make = (): SessionController => {
      const fake = fakeConnection({ 'session/fork': () => ({ sessionId: 'child' }) })
      ;(fake.connection as { capabilities: unknown }).capabilities = { dshTui: { version: 1, methods: ['session/fork'] } }
      const controller = new SessionController(fake.connection)
      ;(controller as unknown as { state: { cwd: string } }).state.cwd = repo
      return controller
    }
    try {
      // A capture that failed: the refusal names the error the capture reported.
      const failed = make()
      ;(failed as unknown as { turnCount: number }).turnCount = 3
      recordCaptureFailure(failed.getSnapshot().sessionId, 2, 'git add -A: boom')
      await expect(failed.rewindSession(1)).rejects.toThrow(
        'no checkpoint for turn 2 — its capture failed: git add -A: boom',
      )

      // A turn the 50-turn cap dropped: the refusal says so instead of blaming the TUI.
      const capped = make()
      const cappedId = capped.getSnapshot().sessionId
      for (let turn = 1; turn <= MAX_CHECKPOINTS_PER_SESSION + 7; turn += 1) {
        saveCheckpoint({ sessionId: cappedId, turn, tree: 'a'.repeat(40), createdAt: turn })
      }
      ;(capped as unknown as { turnCount: number }).turnCount = MAX_CHECKPOINTS_PER_SESSION + 7
      await expect(capped.rewindSession(54)).rejects.toThrow(
        `no checkpoint for turn 3 — it is older than the last ${MAX_CHECKPOINTS_PER_SESSION} turns, which are the ones kept`,
      )

      // A turn from before this TUI session is still the ordinary case.
      const fresh = make()
      ;(fresh as unknown as { turnCount: number }).turnCount = 2
      await expect(fresh.rewindSession(1)).rejects.toThrow(
        'no checkpoint for turn 1 — checkpoints are recorded from when this TUI session opened, so earlier turns cannot be rewound to',
      )

      // `/rewind 0` names the failure too when nothing was ever captured.
      const nothing = make()
      ;(nothing as unknown as { turnCount: number }).turnCount = 4
      recordCaptureFailure(nothing.getSnapshot().sessionId, 4, 'snapshot failed')
      await expect(nothing.rewindSession(0)).rejects.toThrow(
        'nothing to restore: this session has no checkpoint (the capture for turn 4 failed: snapshot failed)',
      )
    } finally {
      resetCaptureFailures()
      if (previousState === undefined) delete process.env.XDG_STATE_HOME
      else process.env.XDG_STATE_HOME = previousState
      rmSync(repo, { recursive: true, force: true })
      rmSync(state, { recursive: true, force: true })
    }
  })

  it('refuses to rewind without the bridge capability or while a turn runs', async () => {
    const { connection } = fakeConnection()
    const controller = new SessionController(connection)
    await expect(controller.rewindSession(1)).rejects.toThrow('rewind needs the sessionData service in this profile')

    const capable = fakeConnection({ 'session/fork': () => ({ sessionId: 'child' }) })
    ;(capable.connection as { capabilities: unknown }).capabilities = { dshTui: { version: 1, methods: ['session/fork'] } }
    const busy = new SessionController(capable.connection)
    capable.notify('session.status', { sessionId: busy.getSnapshot().sessionId, status: 'running' })
    await expect(busy.rewindSession(1)).rejects.toThrow('session is still running')
    expect(busy.getSnapshot().hint).toBe('still running')
    expect(capable.calls.some(call => call[0] === 'session/fork')).toBe(false)
  })

  it('refuses a rewind before touching the checkpoint store when the bridge advertises no session/fork (audit B16)', async () => {
    // A profile without the `sessionData` service: the bridge advertises no
    // `session/fork`, so the capability check refuses the rewind up front — before the
    // pre-rewind snapshot, the fork and the carry-over would have written anything.
    const repo = mkdtempSync(join(tmpdir(), 'dsh-tui-rewind-nocap-repo-'))
    const state = mkdtempSync(join(tmpdir(), 'dsh-tui-rewind-nocap-state-'))
    const previousState = process.env.XDG_STATE_HOME
    execFileSync('git', ['-C', repo, 'init', '-q'])
    writeFileSync(join(repo, 'a.txt'), 'one\n', 'utf8')
    process.env.XDG_STATE_HOME = join(state, 'state')
    try {
      const { connection, calls } = fakeConnection()
      ;(connection.target as unknown as { cwd: string }).cwd = repo
      // No `session/fork` in the advertised methods (the default fake bridge has none).
      const controller = new SessionController(connection)
      const sessionId = controller.getSnapshot().sessionId
      ;(controller as unknown as { turnCount: number }).turnCount = 2
      saveCheckpoint({ sessionId, turn: 1, seq: 4, tree: 'a'.repeat(40), createdAt: 1 })
      const store = checkpointsPath(sessionId)
      const before = readFileSync(store)
      expect(existsSync(checkpointMetaPath(sessionId))).toBe(false)

      await expect(controller.rewindSession(1)).rejects.toThrow('rewind needs the sessionData service in this profile')

      // Byte-identical store, no capture-failure sidecar, no fork request, and the
      // working tree is exactly as it was. (`/rewind 0` never forks, so it is not
      // refused here — see the audit B24 case.)
      expect(readFileSync(store).equals(before)).toBe(true)
      expect(existsSync(checkpointMetaPath(sessionId))).toBe(false)
      expect(calls.some(call => call[0] === 'session/fork')).toBe(false)
      expect(readFileSync(join(repo, 'a.txt'), 'utf8')).toBe('one\n')
      expect(controller.getSnapshot().sessionId).toBe(sessionId)
    } finally {
      if (previousState === undefined) delete process.env.XDG_STATE_HOME
      else process.env.XDG_STATE_HOME = previousState
      rmSync(repo, { recursive: true, force: true })
      rmSync(state, { recursive: true, force: true })
    }
  })

  it('runs /rewind 0 without session/fork, since it never forks (audit B24)', async () => {
    const repo = mkdtempSync(join(tmpdir(), 'dsh-tui-rewind0-nocap-repo-'))
    const state = mkdtempSync(join(tmpdir(), 'dsh-tui-rewind0-nocap-state-'))
    const previousState = process.env.XDG_STATE_HOME
    execFileSync('git', ['-C', repo, 'init', '-q'])
    execFileSync('git', ['-C', repo, 'config', 'user.email', 'test@example.invalid'])
    execFileSync('git', ['-C', repo, 'config', 'user.name', 'Test'])
    writeFileSync(join(repo, 'a.txt'), 'one\n', 'utf8')
    execFileSync('git', ['-C', repo, 'add', '-A'])
    execFileSync('git', ['-C', repo, 'commit', '-qm', 'init'])
    process.env.XDG_STATE_HOME = join(state, 'state')
    try {
      writeFileSync(join(repo, 'a.txt'), 'two\n', 'utf8')
      const tree = await gitTreeSnapshot(repo)
      // The default fake bridge advertises no `session/fork`: a profile without the
      // `sessionData` service. `/rewind 0` restores the working tree inside the session
      // and never forks, so the missing capability must not refuse it.
      const { connection, calls } = fakeConnection()
      ;(connection.target as unknown as { cwd: string }).cwd = repo
      const controller = new SessionController(connection)
      const sessionId = controller.getSnapshot().sessionId
      ;(controller as unknown as { turnCount: number }).turnCount = 1
      saveCheckpoint({ sessionId, turn: 1, tree: tree ?? '', createdAt: 1, repoRoot: repo })
      // Uncommitted work that the restore displaces — kept as the entry's rewind state.
      writeFileSync(join(repo, 'hand.txt'), 'made by hand\n', 'utf8')

      const info = await controller.rewindSession(0)
      expect(info).toMatchObject({ turnsBack: 0, turn: 1, treeRestored: true, sessionId })
      expect(existsSync(join(repo, 'hand.txt'))).toBe(false)
      expect(readFileSync(join(repo, 'a.txt'), 'utf8')).toBe('two\n')
      expect(calls.some(call => call[0] === 'session/fork')).toBe(false)
      const entry = loadCheckpoints(sessionId).find(item => item.turn === 1)
      expect(entry?.rewind?.tree).toMatch(/^[0-9a-f]{40,64}$/)
    } finally {
      if (previousState === undefined) delete process.env.XDG_STATE_HOME
      else process.env.XDG_STATE_HOME = previousState
      rmSync(repo, { recursive: true, force: true })
      rmSync(state, { recursive: true, force: true })
    }
  })

  it('resumes the child and notes it when the tree cannot be restored', async () => {
    const state = mkdtempSync(join(tmpdir(), 'dsh-tui-rewind-nogit-state-'))
    const repo = mkdtempSync(join(tmpdir(), 'dsh-tui-rewind-badtree-'))
    const previousState = process.env.XDG_STATE_HOME
    execFileSync('git', ['-C', repo, 'init', '-q'])
    writeFileSync(join(repo, 'a.txt'), 'one\n', 'utf8')
    process.env.XDG_STATE_HOME = join(state, 'state')
    try {
      const { connection, calls } = fakeConnection({
        'session/fork': () => ({ sessionId: 'child-nogit', at: 4 }),
        'session/history': () => ({ sessionId: 'child-nogit', header: { cwd: repo }, total: 0, events: [], nextCursor: null }),
        'session/working-directory/get': () => ({ cwd: repo }),
        'session/close': () => ({ closed: true }),
        'session/set-config': () => ({ selection: { provider: 'flare', model: 'local-model' } }),
      })
      ;(connection.target as unknown as { cwd: string }).cwd = repo
      ;(connection as { capabilities: unknown }).capabilities = {
        dshTui: { version: 1, methods: ['session/close', 'session/set-config', 'session/history', 'session/fork'] },
      }
      const controller = new SessionController(connection)
      const parent = controller.getSnapshot().sessionId
      // A real checkpoint tree (the pre-fork availability check passes, review B11) whose
      // checkout step then fails: the snapshot succeeds so the rewind may proceed, the fork
      // happens, and only the restore cannot finish.
      const tree = (await gitTreeSnapshot(repo)) ?? ''
      saveCheckpoint({ sessionId: parent, turn: 1, seq: 4, tree, createdAt: 1, repoRoot: repo })
      ;(controller as unknown as { turnCount: number }).turnCount = 2

      const spy = vi.spyOn(checkpointState, 'restoreGitTree').mockResolvedValue({
        ok: false, restored: 0, removed: 0, error: 'simulated checkout failure',
      })
      try {
        const info = await controller.rewindSession(1)
        expect(calls.find(call => call[0] === 'session/fork')).toEqual(['session/fork', { sessionId: parent, at: 4, origin: 'rewind' }])
        expect(info).toMatchObject({ sessionId: 'child-nogit', treeRestored: false })
        // The conversation still rewound: the child is active and an error notice explains the tree.
        expect(controller.getSnapshot().sessionId).toBe('child-nogit')
        const notices = controller.getSnapshot().items
          .filter((item): item is Extract<typeof item, { kind: 'notice' }> => item.kind === 'notice')
          .map(item => item.text)
        expect(notices.some(text => text.startsWith('rewind: the working tree was not restored'))).toBe(true)
        // The move itself is still noted, before the tree error.
        expect(notices).toContain(`Rewound 1 turn to child-no from ${parent.slice(0, 8)} · turn 1`)
      } finally {
        spy.mockRestore()
      }
    } finally {
      if (previousState === undefined) delete process.env.XDG_STATE_HOME
      else process.env.XDG_STATE_HOME = previousState
      rmSync(state, { recursive: true, force: true })
      rmSync(repo, { recursive: true, force: true })
    }
  })

  it('refuses to rewind, changing nothing, when the working tree cannot be snapshotted', async () => {
    const repo = mkdtempSync(join(tmpdir(), 'dsh-tui-rewind-s9-'))
    const state = mkdtempSync(join(tmpdir(), 'dsh-tui-rewind-s9-state-'))
    const previousState = process.env.XDG_STATE_HOME
    execFileSync('git', ['-C', repo, 'init', '-q'])
    execFileSync('git', ['-C', repo, 'config', 'user.email', 'test@example.invalid'])
    execFileSync('git', ['-C', repo, 'config', 'user.name', 'Test'])
    writeFileSync(join(repo, 'a.txt'), 'one\n', 'utf8')
    execFileSync('git', ['-C', repo, 'add', '-A'])
    execFileSync('git', ['-C', repo, 'commit', '-qm', 'init'])
    process.env.XDG_STATE_HOME = join(state, 'state')
    try {
      const { connection, calls } = fakeConnection({
        'session/fork': () => ({ sessionId: 'child-s9', at: 4 }),
        'session/history': () => ({ sessionId: 'child-s9', header: { cwd: repo }, total: 0, events: [], nextCursor: null }),
        'session/working-directory/get': () => ({ cwd: repo }),
        'session/close': () => ({ closed: true }),
        'session/set-config': () => ({ selection: { provider: 'flare', model: 'local-model' } }),
      })
      ;(connection.target as unknown as { cwd: string }).cwd = repo
      ;(connection as { capabilities: unknown }).capabilities = {
        dshTui: { version: 1, methods: ['session/close', 'session/set-config', 'session/history', 'session/fork'] },
      }
      const controller = new SessionController(connection)
      const parent = controller.getSnapshot().sessionId
      const tree = await gitTreeSnapshot(repo)
      expect(tree).toMatch(/^[0-9a-f]{40,64}$/)
      saveCheckpoint({ sessionId: parent, turn: 1, seq: 4, tree: tree ?? '', createdAt: 1 })
      ;(controller as unknown as { turnCount: number }).turnCount = 2
      // Turn 2 left work on disk that a rewind would overwrite.
      writeFileSync(join(repo, 'a.txt'), 'two\n', 'utf8')
      writeFileSync(join(repo, 'b.txt'), 'created in turn 2\n', 'utf8')
      // Break the repository, so the pre-rewind snapshot cannot be taken.
      rmSync(join(repo, '.git'), { recursive: true, force: true })

      await expect(controller.rewindSession(1)).rejects.toThrow(/^could not snapshot the working tree: /)
      // Nothing moved: no fork, no checkout, the later turn's files are still there,
      // the active session is still the parent and the store was not touched.
      expect(calls.some(call => call[0] === 'session/fork')).toBe(false)
      expect(readFileSync(join(repo, 'a.txt'), 'utf8')).toBe('two\n')
      expect(readFileSync(join(repo, 'b.txt'), 'utf8')).toBe('created in turn 2\n')
      expect(controller.getSnapshot().sessionId).toBe(parent)
      const stored = loadCheckpoints(parent)
      expect(stored).toHaveLength(1)
      expect(stored[0]).toMatchObject({ turn: 1, seq: 4, tree })
      expect(stored[0]?.rewind).toBeUndefined()
    } finally {
      if (previousState === undefined) delete process.env.XDG_STATE_HOME
      else process.env.XDG_STATE_HOME = previousState
      rmSync(state, { recursive: true, force: true })
      rmSync(repo, { recursive: true, force: true })
    }
  })

  it('refuses a rewind before forking when the checkpoint records no worktree root (legacy entry)', async () => {
    const repo = mkdtempSync(join(tmpdir(), 'dsh-tui-rewind-legacy-'))
    const state = mkdtempSync(join(tmpdir(), 'dsh-tui-rewind-legacy-state-'))
    const previousState = process.env.XDG_STATE_HOME
    execFileSync('git', ['-C', repo, 'init', '-q'])
    execFileSync('git', ['-C', repo, 'config', 'user.email', 'test@example.invalid'])
    execFileSync('git', ['-C', repo, 'config', 'user.name', 'Test'])
    writeFileSync(join(repo, 'a.txt'), 'one\n', 'utf8')
    execFileSync('git', ['-C', repo, 'add', '-A'])
    execFileSync('git', ['-C', repo, 'commit', '-qm', 'init'])
    process.env.XDG_STATE_HOME = join(state, 'state')
    try {
      const { connection, calls } = fakeConnection({
        'session/fork': () => ({ sessionId: 'child-legacy', at: 4 }),
        'session/history': () => ({ sessionId: 'child-legacy', header: { cwd: repo }, total: 0, events: [], nextCursor: null }),
        'session/working-directory/get': () => ({ cwd: repo }),
        'session/close': () => ({ closed: true }),
        'session/set-config': () => ({ selection: { provider: 'flare', model: 'local-model' } }),
      })
      ;(connection.target as unknown as { cwd: string }).cwd = repo
      ;(connection as { capabilities: unknown }).capabilities = {
        dshTui: { version: 1, methods: ['session/close', 'session/set-config', 'session/history', 'session/fork'] },
      }
      const controller = new SessionController(connection)
      const parent = controller.getSnapshot().sessionId
      // A legacy entry: written before `repoRoot` was recorded, so it cannot be placed in
      // any work tree. Restoring it would guess which worktree it came from.
      const tree = await gitTreeSnapshot(repo)
      saveCheckpoint({ sessionId: parent, turn: 1, seq: 4, tree: tree ?? '', createdAt: 1 })
      ;(controller as unknown as { turnCount: number }).turnCount = 2
      writeFileSync(join(repo, 'a.txt'), 'two\n', 'utf8')

      await expect(controller.rewindSession(1)).rejects.toThrow(
        'checkpoint for turn 1 has no worktree root (older store format) — use conversation-only rewind (double-Esc picker)',
      )
      // Refused before anything moved: the conversation was not forked, no recovery point
      // was recorded, the session is still the parent and the working tree is untouched.
      expect(calls.some(call => call[0] === 'session/fork')).toBe(false)
      expect(controller.getSnapshot().sessionId).toBe(parent)
      expect(readFileSync(join(repo, 'a.txt'), 'utf8')).toBe('two\n')
      expect(loadCheckpoints(parent)[0]?.rewind).toBeUndefined()

      // `/rewind 0` refuses the same way, before recording or restoring anything.
      await expect(controller.rewindSession(0)).rejects.toThrow(
        'checkpoint for turn 1 has no worktree root (older store format) — use conversation-only rewind (double-Esc picker)',
      )
      expect(readFileSync(join(repo, 'a.txt'), 'utf8')).toBe('two\n')
      expect(loadCheckpoints(parent)[0]?.rewind).toBeUndefined()
    } finally {
      if (previousState === undefined) delete process.env.XDG_STATE_HOME
      else process.env.XDG_STATE_HOME = previousState
      rmSync(state, { recursive: true, force: true })
      rmSync(repo, { recursive: true, force: true })
    }
  })

  it('refuses a rewind before forking when the checkpoint belongs to another worktree', async () => {
    const parent = mkdtempSync(join(tmpdir(), 'dsh-tui-rewind-worktree-'))
    const repo = join(parent, 'main')
    const other = join(parent, 'other')
    const state = mkdtempSync(join(tmpdir(), 'dsh-tui-rewind-worktree-state-'))
    const previousState = process.env.XDG_STATE_HOME
    mkdirSync(repo, { recursive: true })
    execFileSync('git', ['-C', repo, 'init', '-q'])
    execFileSync('git', ['-C', repo, 'config', 'user.email', 'test@example.invalid'])
    execFileSync('git', ['-C', repo, 'config', 'user.name', 'Test'])
    writeFileSync(join(repo, 'a.txt'), 'one\n', 'utf8')
    execFileSync('git', ['-C', repo, 'add', '-A'])
    execFileSync('git', ['-C', repo, 'commit', '-qm', 'init'])
    // A second worktree of the same repository: they share one object store.
    execFileSync('git', ['-C', repo, 'worktree', 'add', '-q', '-b', 'other', other])
    process.env.XDG_STATE_HOME = join(state, 'state')
    try {
      const { connection, calls } = fakeConnection({
        'session/fork': () => ({ sessionId: 'child-other-wt', at: 4 }),
        'session/history': () => ({ sessionId: 'child-other-wt', header: { cwd: repo }, total: 0, events: [], nextCursor: null }),
        'session/working-directory/get': () => ({ cwd: repo }),
        'session/close': () => ({ closed: true }),
        'session/set-config': () => ({ selection: { provider: 'flare', model: 'local-model' } }),
      })
      ;(connection.target as unknown as { cwd: string }).cwd = repo
      ;(connection as { capabilities: unknown }).capabilities = {
        dshTui: { version: 1, methods: ['session/close', 'session/set-config', 'session/history', 'session/fork'] },
      }
      const controller = new SessionController(connection)
      const sessionId = controller.getSnapshot().sessionId
      // The checkpoint was captured in the *other* worktree: the tree id resolves here too
      // (shared object store), so restoring it would write that worktree's files over this
      // one. It has to refuse before the conversation is forked.
      const tree = await gitTreeSnapshot(repo)
      saveCheckpoint({ sessionId, turn: 1, seq: 4, tree: tree ?? '', createdAt: 1, repoRoot: other })
      ;(controller as unknown as { turnCount: number }).turnCount = 2
      writeFileSync(join(repo, 'a.txt'), 'two\n', 'utf8')
      writeFileSync(join(other, 'a.txt'), 'other worktree content\n', 'utf8')

      await expect(controller.rewindSession(1)).rejects.toThrow(/^refusing to rewind: checkpoint belongs to worktree /)
      expect(calls.some(call => call[0] === 'session/fork')).toBe(false)
      expect(controller.getSnapshot().sessionId).toBe(sessionId)
      // Neither worktree was touched and no recovery point was recorded.
      expect(readFileSync(join(repo, 'a.txt'), 'utf8')).toBe('two\n')
      expect(readFileSync(join(other, 'a.txt'), 'utf8')).toBe('other worktree content\n')
      expect(loadCheckpoints(sessionId)[0]?.rewind).toBeUndefined()

      // `/rewind 0` refuses too, before it records the pre-restore state.
      await expect(controller.rewindSession(0)).rejects.toThrow(/^refusing to rewind: checkpoint belongs to worktree /)
      expect(readFileSync(join(repo, 'a.txt'), 'utf8')).toBe('two\n')
      expect(loadCheckpoints(sessionId)[0]?.rewind).toBeUndefined()
    } finally {
      if (previousState === undefined) delete process.env.XDG_STATE_HOME
      else process.env.XDG_STATE_HOME = previousState
      rmSync(state, { recursive: true, force: true })
      rmSync(parent, { recursive: true, force: true })
    }
  })

  it('keeps the pre-rewind state recoverable with /rewind 0', async () => {
    const repo = mkdtempSync(join(tmpdir(), 'dsh-tui-rewind-b11-'))
    const state = mkdtempSync(join(tmpdir(), 'dsh-tui-rewind-b11-state-'))
    const previousState = process.env.XDG_STATE_HOME
    execFileSync('git', ['-C', repo, 'init', '-q'])
    execFileSync('git', ['-C', repo, 'config', 'user.email', 'test@example.invalid'])
    execFileSync('git', ['-C', repo, 'config', 'user.name', 'Test'])
    writeFileSync(join(repo, 'a.txt'), 'one\n', 'utf8')
    execFileSync('git', ['-C', repo, 'add', '-A'])
    execFileSync('git', ['-C', repo, 'commit', '-qm', 'init'])
    process.env.XDG_STATE_HOME = join(state, 'state')
    try {
      const log = [
        { type: 'turn/start', time: 1000, data: { turn: 1 } },
        { type: 'user/message', time: 1001, data: { content: [{ type: 'text', text: 'first' }], source: { kind: 'user' } } },
        { type: 'turn/end', seq: 4, time: 1500, data: { reason: { kind: 'completed' } } },
        { type: 'turn/start', time: 2000, data: { turn: 2 } },
        { type: 'user/message', time: 2001, data: { content: [{ type: 'text', text: 'second' }], source: { kind: 'user' } } },
        { type: 'turn/end', seq: 9, time: 2500, data: { reason: { kind: 'completed' } } },
      ]
      const { connection } = fakeConnection({
        'session/fork': () => ({ sessionId: 'child-b11', at: 4 }),
        'session/history': () => ({ sessionId: 'child-b11', header: { cwd: repo }, total: log.length, events: log, nextCursor: null }),
        'session/working-directory/get': () => ({ cwd: repo }),
        'session/close': () => ({ closed: true }),
        'session/set-config': () => ({ selection: { provider: 'flare', model: 'local-model' } }),
      })
      ;(connection.target as unknown as { cwd: string }).cwd = repo
      ;(connection as { capabilities: unknown }).capabilities = {
        dshTui: { version: 1, methods: ['session/close', 'session/set-config', 'session/history', 'session/fork'] },
      }
      const controller = new SessionController(connection)
      const parent = controller.getSnapshot().sessionId
      // Turn 1 leaves a.txt at 'two'; turn 2 at 'three' and adds c.txt.
      writeFileSync(join(repo, 'a.txt'), 'two\n', 'utf8')
      const tree1 = await gitTreeSnapshot(repo)
      saveCheckpoint({ sessionId: parent, turn: 1, seq: 4, tree: tree1 ?? '', createdAt: 1, repoRoot: repo })
      writeFileSync(join(repo, 'a.txt'), 'three\n', 'utf8')
      writeFileSync(join(repo, 'c.txt'), 'made in turn 2\n', 'utf8')
      const tree2 = await gitTreeSnapshot(repo)
      saveCheckpoint({ sessionId: parent, turn: 2, seq: 9, tree: tree2 ?? '', createdAt: 2, repoRoot: repo })
      ;(controller as unknown as { turnCount: number }).turnCount = 2

      await controller.rewindSession(1)
      expect(readFileSync(join(repo, 'a.txt'), 'utf8')).toBe('two\n')
      expect(existsSync(join(repo, 'c.txt'))).toBe(false)
      // The parent's turn-2 checkpoint still holds what turn 2 produced, its fork point
      // intact, with the pre-rewind tree recorded beside it.
      const parentAfterRewind = loadCheckpoints(parent).find(entry => entry.turn === 2)
      expect(parentAfterRewind).toMatchObject({ turn: 2, seq: 9, tree: tree2 })
      expect(parentAfterRewind?.rewind).toMatchObject({ tree: expect.stringMatching(/^[0-9a-f]{40,64}$/) })

      // `/rewind 0` in the child undoes that rewind: the pre-rewind tree comes back.
      writeFileSync(join(repo, 'a.txt'), 'four\n', 'utf8')
      const undone = await controller.rewindSession(0)
      expect(undone).toMatchObject({ sessionId: 'child-b11', turnsBack: 0, treeRestored: true })
      expect(undone.at).toBeUndefined()
      expect(readFileSync(join(repo, 'a.txt'), 'utf8')).toBe('three\n')
      expect(readFileSync(join(repo, 'c.txt'), 'utf8')).toBe('made in turn 2\n')

      // Resuming the parent does not clobber its checkpoints — the baseline leaves the
      // recorded turn alone — and `/rewind 0` there restores the same pre-rewind state.
      await controller.resumeSession(parent)
      const parentAfterResume = loadCheckpoints(parent).find(entry => entry.turn === 2)
      expect(parentAfterResume).toMatchObject({ turn: 2, seq: 9, tree: tree2 })
      writeFileSync(join(repo, 'a.txt'), 'hand edit\n', 'utf8')
      const parentUndone = await controller.rewindSession(0)
      expect(parentUndone).toMatchObject({ sessionId: parent, turnsBack: 0, treeRestored: true })
      expect(readFileSync(join(repo, 'a.txt'), 'utf8')).toBe('three\n')
      expect(readFileSync(join(repo, 'c.txt'), 'utf8')).toBe('made in turn 2\n')
      // A second `/rewind 0` swaps back to the state the first one displaced: the
      // hand edit was recorded as the entry's `rewind` state before the restore, so
      // nothing it deleted or reverted is lost (audit B18).
      const again = await controller.rewindSession(0)
      expect(again.treeRestored).toBe(true)
      expect(readFileSync(join(repo, 'a.txt'), 'utf8')).toBe('hand edit\n')
      // And a third one swaps forward again — the two states toggle.
      const third = await controller.rewindSession(0)
      expect(third.treeRestored).toBe(true)
      expect(readFileSync(join(repo, 'a.txt'), 'utf8')).toBe('three\n')
    } finally {
      if (previousState === undefined) delete process.env.XDG_STATE_HOME
      else process.env.XDG_STATE_HOME = previousState
      rmSync(state, { recursive: true, force: true })
      rmSync(repo, { recursive: true, force: true })
    }
  })

  it('refuses a rewind when the pre-rewind recovery point cannot be recorded (audit S9)', async () => {
    const repo = mkdtempSync(join(tmpdir(), 'dsh-tui-rewind-s9-'))
    const state = mkdtempSync(join(tmpdir(), 'dsh-tui-rewind-s9-state-'))
    const previousState = process.env.XDG_STATE_HOME
    execFileSync('git', ['-C', repo, 'init', '-q'])
    execFileSync('git', ['-C', repo, 'config', 'user.email', 'test@example.invalid'])
    execFileSync('git', ['-C', repo, 'config', 'user.name', 'Test'])
    writeFileSync(join(repo, 'a.txt'), 'one\n', 'utf8')
    execFileSync('git', ['-C', repo, 'add', '-A'])
    execFileSync('git', ['-C', repo, 'commit', '-qm', 'init'])
    process.env.XDG_STATE_HOME = join(state, 'state')
    try {
      const { connection, calls } = fakeConnection()
      ;(connection.target as unknown as { cwd: string }).cwd = repo
      ;(connection as { capabilities: unknown }).capabilities = {
        dshTui: { version: 1, methods: ['session/close', 'session/set-config', 'session/history', 'session/fork'] },
      }
      const controller = new SessionController(connection)
      const parent = controller.getSnapshot().sessionId
      // Turn 1 leaves a.txt at 'two'; turn 2 at 'three' and adds c.txt.
      writeFileSync(join(repo, 'a.txt'), 'two\n', 'utf8')
      const tree1 = await gitTreeSnapshot(repo)
      saveCheckpoint({ sessionId: parent, turn: 1, seq: 4, tree: tree1 ?? '', createdAt: 1, repoRoot: repo })
      writeFileSync(join(repo, 'a.txt'), 'three\n', 'utf8')
      writeFileSync(join(repo, 'c.txt'), 'made in turn 2\n', 'utf8')
      ;(controller as unknown as { turnCount: number }).turnCount = 2

      // The store cannot be written: a directory sits where the store's lock file
      // belongs and looks stale, so `withStoreLock` fails at once (no 3 s wait) and
      // `saveRewindState` reports the same failure an unwritable state dir would.
      const lock = `${checkpointsPath(parent)}.lock`
      mkdirSync(lock)
      const past = new Date(Date.now() - 60_000)
      utimesSync(lock, past, past)

      await expect(controller.rewindSession(1)).rejects.toThrow('could not record the pre-rewind state:')
      // Nothing forked, nothing checked out: what turn 2 produced is still on disk and
      // the session is still the parent's.
      expect(calls.some(call => call[0] === 'session/fork')).toBe(false)
      expect(readFileSync(join(repo, 'a.txt'), 'utf8')).toBe('three\n')
      expect(readFileSync(join(repo, 'c.txt'), 'utf8')).toBe('made in turn 2\n')
      expect(controller.getSnapshot().sessionId).toBe(parent)
    } finally {
      if (previousState === undefined) delete process.env.XDG_STATE_HOME
      else process.env.XDG_STATE_HOME = previousState
      rmSync(state, { recursive: true, force: true })
      rmSync(repo, { recursive: true, force: true })
    }
  })

  it('records the snapshot /rewind 0 takes, so a hand-made file survives two calls (audit B18)', async () => {
    const repo = mkdtempSync(join(tmpdir(), 'dsh-tui-rewind-b18-'))
    const state = mkdtempSync(join(tmpdir(), 'dsh-tui-rewind-b18-state-'))
    const previousState = process.env.XDG_STATE_HOME
    execFileSync('git', ['-C', repo, 'init', '-q'])
    execFileSync('git', ['-C', repo, 'config', 'user.email', 'test@example.invalid'])
    execFileSync('git', ['-C', repo, 'config', 'user.name', 'Test'])
    writeFileSync(join(repo, 'a.txt'), 'one\n', 'utf8')
    execFileSync('git', ['-C', repo, 'add', '-A'])
    execFileSync('git', ['-C', repo, 'commit', '-qm', 'init'])
    process.env.XDG_STATE_HOME = join(state, 'state')
    try {
      const { connection } = fakeConnection()
      ;(connection.target as unknown as { cwd: string }).cwd = repo
      ;(connection as { capabilities: unknown }).capabilities = {
        dshTui: { version: 1, methods: ['session/close', 'session/set-config', 'session/history', 'session/fork'] },
      }
      const controller = new SessionController(connection)
      const parent = controller.getSnapshot().sessionId
      writeFileSync(join(repo, 'a.txt'), 'two\n', 'utf8')
      const tree1 = await gitTreeSnapshot(repo)
      saveCheckpoint({ sessionId: parent, turn: 1, tree: tree1 ?? '', createdAt: 1, repoRoot: repo })
      ;(controller as unknown as { turnCount: number }).turnCount = 1

      // Uncommitted work no turn ever recorded: a file made by hand.
      writeFileSync(join(repo, 'hand.txt'), 'made by hand\n', 'utf8')

      const first = await controller.rewindSession(0)
      expect(first).toMatchObject({ turnsBack: 0, treeRestored: true })
      // The restore removed the hand-made file, as restoring turn 1 must …
      expect(existsSync(join(repo, 'hand.txt'))).toBe(false)
      // … but the snapshot it took was recorded as the entry's own rewind state, so it
      // is a recovery point and not just the list of what to remove.
      const entry = loadCheckpoints(parent).find(item => item.turn === 1)
      expect(entry?.rewind?.tree).toMatch(/^[0-9a-f]{40,64}$/)

      // A second `/rewind 0` swaps back: the hand-made file returns with its content.
      const second = await controller.rewindSession(0)
      expect(second.treeRestored).toBe(true)
      expect(readFileSync(join(repo, 'hand.txt'), 'utf8')).toBe('made by hand\n')
      expect(readFileSync(join(repo, 'a.txt'), 'utf8')).toBe('two\n')

      // The same guard covers this path: when the pre-restore state cannot be
      // recorded, nothing is restored (audit S9).
      const lock = `${checkpointsPath(parent)}.lock`
      mkdirSync(lock)
      const past = new Date(Date.now() - 60_000)
      utimesSync(lock, past, past)
      await expect(controller.rewindSession(0)).rejects.toThrow('could not record the pre-restore state:')
      expect(readFileSync(join(repo, 'hand.txt'), 'utf8')).toBe('made by hand\n')
    } finally {
      if (previousState === undefined) delete process.env.XDG_STATE_HOME
      else process.env.XDG_STATE_HOME = previousState
      rmSync(state, { recursive: true, force: true })
      rmSync(repo, { recursive: true, force: true })
    }
  })

  it('refuses prompts, config writes and nested switches while a session switch is in flight', async () => {
    const releases: Array<() => void> = []
    const { connection, calls } = fakeConnection({
      'session/resume': () => new Promise(resolve => { releases.push(() => resolve({})) }),
      'session/history': () => ({ sessionId: 'old-session', header: {}, total: 0, events: [] }),
      'session/working-directory/get': () => ({ cwd: '/work' }),
      'session/set-config': (params: any) => ({
        selection: { provider: params.provider ?? 'flare', model: params.model ?? 'local-model' },
      }),
    })
    const controller = new SessionController(connection)
    const switching = controller.resumeSession('old-session')
    // The lock is held from the call itself, so a prompt typed during the first await is
    // refused while the session is still being closed and replayed.
    expect(controller.getSnapshot().switching).toBe(true)

    const beforeItems = controller.getSnapshot().items.length
    await controller.submit('typed too early')
    await controller.steer('steered too early')
    expect(controller.getSnapshot().hint).toBe('switching session')
    // No phantom user message and no request against the session being left.
    expect(controller.getSnapshot().items.length).toBe(beforeItems)
    expect(calls.filter(call => call[0] === 'session/query' || call[0] === 'session/steer')).toEqual([])

    // Config writes are refused too: none of them may hit a half-switched session.
    await expect(controller.setModel('flare', 'other')).rejects.toThrow('session switch already in progress')
    await expect(controller.setEffort('low')).rejects.toThrow('session switch already in progress')
    await expect(controller.selectPreset('other')).rejects.toThrow('session switch already in progress')
    await expect(controller.setWorkingDirectory('/elsewhere')).rejects.toThrow('session switch already in progress')
    // A second switch is refused instead of interleaving with the first.
    await expect(controller.resumeSession('another')).rejects.toThrow('session switch already in progress')
    await expect(controller.forkSession('branch')).rejects.toThrow('session switch already in progress')
    await expect(controller.rewindSession(1)).rejects.toThrow('session switch already in progress')
    // `/new` returns early with the same hint instead of throwing.
    await controller.newSession()
    expect(controller.getSnapshot().hint).toBe('switching session')
    expect(controller.getSnapshot().switching).toBe(true)

    for (const release of releases) release()
    await switching
    expect(controller.getSnapshot().switching).toBe(false)

    // Once the switch is over the same prompt goes through like any other.
    await controller.submit('now it can go')
    expect(controller.getSnapshot().items.filter(item => item.kind === 'user').map(item => item.text)).toEqual(['now it can go'])
    expect(calls.some(call => call[0] === 'session/query')).toBe(true)
  })

  it('shares one switch lock across fork -> resume, so a fork never refuses its own child', async () => {
    const { connection, calls } = fakeConnection({
      'session/fork': () => ({ sessionId: 'child-7', title: 'forked' }),
      'session/history': (params: any) => ({ sessionId: params.sessionId, header: { cwd: '/work' }, total: 0, events: [] }),
      'session/working-directory/get': () => ({ cwd: '/work' }),
      'session/set-config': (params: any) => ({
        selection: { provider: params.provider ?? 'flare', model: params.model ?? 'local-model' },
      }),
    })
    ;(connection.capabilities as { dshTui?: { methods: string[] } }).dshTui?.methods.push('session/fork')
    const controller = new SessionController(connection)
    const info = await controller.forkSession('branch')
    expect(info.sessionId).toBe('child-7')
    expect(info.forkTitle).toBe('forked')
    expect(controller.getSnapshot().sessionId).toBe('child-7')
    expect(controller.getSnapshot().switching).toBe(false)
    expect(calls.some(call => call[0] === 'session/fork')).toBe(true)
  })

  it('releases the switch lock when the controller closes or the child exits', async () => {
    const never = (): Promise<unknown> => new Promise(() => {})
    const closing = fakeConnection({ 'session/resume': never })
    const closed = new SessionController(closing.connection)
    void closed.resumeSession('old-session')
    expect(closed.getSnapshot().switching).toBe(true)
    await closed.close()
    expect(closed.getSnapshot().switching).toBe(false)

    const exiting = fakeConnection({ 'session/resume': never })
    const exited = new SessionController(exiting.connection)
    void exited.resumeSession('old-session')
    expect(exited.getSnapshot().switching).toBe(true)
    exiting.exit({ code: 1, signal: null })
    expect(exited.getSnapshot().switching).toBe(false)
    // A dead child does not leave the prompt refused as "switching" forever.
    await exited.submit('after exit')
    expect(exited.getSnapshot().hint).not.toBe('switching session')
  })

  it('cancels approvals and questions raised while a resume is entering its session', async () => {
    let releaseRoute: (value: unknown) => void = () => {}
    const routeAnswer = new Promise(resolve => { releaseRoute = resolve })
    let asked: () => void = () => {}
    const routeAsked = new Promise<void>(resolve => { asked = resolve })
    const { connection, request } = fakeConnection({
      'session/resume': () => ({}),
      'session/history': () => ({ sessionId: 'old-session', header: { cwd: '/work' }, total: 0, events: [] }),
      'session/working-directory/get': () => ({ cwd: '/work' }),
      // The read-back of the resumed agent's route is the last await before the switch
      // commits the new session id.
      'session/set-config': () => { asked(); return routeAnswer },
    })
    const controller = new SessionController(connection)
    const leaving = controller.getSnapshot().sessionId
    const resuming = controller.resumeSession('old-session')
    await routeAsked
    expect(controller.getSnapshot().switching).toBe(true)

    // A worker of the session being left raises a prompt during that await: the screen it
    // was raised for is going away, so it is cancelled at once instead of being queued
    // under the old session and leaking into the resumed one.
    await expect(request('approval/request', { sessionId: leaving, callId: 'late', toolName: 'bash' }))
      .resolves.toEqual({ outcome: 'cancelled' })
    await expect(request('user-question/ask', { sessionId: leaving, requestId: 'q-late', questions: [{ id: 'q', question: '?' }] }))
      .resolves.toEqual({ cancelled: true })
    expect(controller.getSnapshot().pendingApproval).toBeUndefined()
    expect(controller.getSnapshot().pendingQuestion).toBeUndefined()
    expect(controller.pendingApprovals()).toEqual([])

    releaseRoute({ selection: { provider: 'flare', model: 'resumed-model' } })
    await resuming
    const state = controller.getSnapshot()
    expect(state.sessionId).toBe('old-session')
    expect(state.pendingApproval).toBeUndefined()
    expect(state.pendingQuestion).toBeUndefined()
    expect(controller.pendingApprovals()).toEqual([])
  })

  it('accepts a prompt for the resumed session during its baseline capture, and still cancels one for the session being left', async () => {
    let releaseCapture: (value: unknown) => void = () => {}
    const captureGate = new Promise(resolve => { releaseCapture = resolve })
    let captureStarted: () => void = () => {}
    const captureEntered = new Promise<void>(resolve => { captureStarted = resolve })
    const capture = checkpointState.captureBaselineCheckpoint
    const spy = vi.spyOn(checkpointState, 'captureBaselineCheckpoint').mockImplementation(async (input: any) => {
      captureStarted()
      await captureGate
      return await capture(input)
    })
    try {
      const { connection, request } = fakeConnection({
        'session/resume': () => ({}),
        // One `turn/end` in the log, so the resume records a baseline checkpoint — and that
        // capture is the gated await the prompts below arrive during.
        'session/history': () => ({
          sessionId: 'new-session', header: { cwd: '/work' }, total: 1,
          events: [{ type: 'turn/end', seq: 1, data: { reason: { kind: 'completed' } } }], nextCursor: null,
        }),
        'session/working-directory/get': () => ({ cwd: '/work' }),
        'session/set-config': () => ({ selection: { provider: 'flare', model: 'resumed-model' } }),
      })
      const controller = new SessionController(connection)
      const leaving = controller.getSnapshot().sessionId
      const resuming = controller.resumeSession('new-session')
      await captureEntered
      // The switch has committed the new session; only the baseline capture is still running.
      expect(controller.getSnapshot().sessionId).toBe('new-session')
      expect(controller.getSnapshot().switching).toBe(true)

      // A prompt addressed to the session that is now on screen is genuine: it is shown
      // (not cancelled) even though the switch lock is still held for the capture.
      void request('approval/request', { sessionId: 'new-session', callId: 'fresh', toolName: 'bash' })
      expect(controller.getSnapshot().pendingApproval).toMatchObject({ callId: 'fresh' })
      void request('user-question/ask', { sessionId: 'new-session', requestId: 'q-fresh', questions: [{ id: 'q', question: '?' }] })
      expect(controller.getSnapshot().pendingQuestion).toBeDefined()

      // A prompt naming the session we just left is still cancelled at once: it can never
      // be shown on the new session's screen.
      await expect(request('approval/request', { sessionId: leaving, callId: 'stale', toolName: 'bash' }))
        .resolves.toEqual({ outcome: 'cancelled' })
      await expect(request('user-question/ask', { sessionId: leaving, requestId: 'q-stale', questions: [{ id: 'q', question: '?' }] }))
        .resolves.toEqual({ cancelled: true })
      expect(controller.getSnapshot().pendingApproval).toMatchObject({ callId: 'fresh' })

      releaseCapture(undefined)
      await resuming
      // The capture finishing does not drop the new session's own pending prompts, and the
      // switch lock is released with the session.
      expect(controller.getSnapshot().switching).toBe(false)
      expect(controller.getSnapshot().pendingApproval).toMatchObject({ callId: 'fresh' })
      expect(controller.getSnapshot().pendingQuestion).toBeDefined()
    } finally {
      spy.mockRestore()
    }
  })

  it('never drives switchDepth negative when the child exits mid-switch', async () => {
    const releases: Array<() => void> = []
    const { connection, exit } = fakeConnection({
      'session/resume': () => new Promise(resolve => { releases.push(() => resolve({})) }),
      'session/history': (params: any) => ({ sessionId: params.sessionId, header: { cwd: '/work' }, total: 0, events: [] }),
      'session/working-directory/get': () => ({ cwd: '/work' }),
      'session/set-config': (params: any) => ({
        selection: { provider: params.provider ?? 'flare', model: params.model ?? 'local-model' },
      }),
    })
    const controller = new SessionController(connection)
    const depth = (): number => (controller as unknown as { switchDepth: number }).switchDepth

    const resuming = controller.resumeSession('old-session')
    expect(depth()).toBe(1)
    // The child dies while the switch is in flight: the exit handler releases the lock by
    // zeroing the depth.
    exit({ code: 1, signal: null })
    expect(depth()).toBe(0)
    // The in-flight switch now unwinds: the decrement clamps at zero instead of going to
    // -1, which would leave the lock permanently "held" for every later switch.
    for (const release of releases) release()
    await resuming.catch(() => {})
    expect(depth()).toBe(0)
    expect(controller.getSnapshot().switching).toBe(false)

    // A later switch still acquires the lock and releases it cleanly.
    releases.length = 0
    const second = controller.resumeSession('other-session')
    expect(depth()).toBe(1)
    expect(controller.getSnapshot().switching).toBe(true)
    for (const release of releases) release()
    await second
    expect(depth()).toBe(0)
    expect(controller.getSnapshot().switching).toBe(false)
  })
})

describe('prompt queue (Wave 3A: Tab queues a follow-up while busy)', () => {
  /** Let the drain's `queueMicrotask(() => submit(...))` run to completion. */
  const flush = async (): Promise<void> => { await new Promise(resolve => { setImmediate(resolve) }) }
  /**
   * Wait until `ready` holds, then let one more macrotask pass.
   *
   * A drained prompt now waits for the just-finished turn's background checkpoint capture
   * (review S06), so its `session/query` goes out a few milliseconds after the idle
   * notification rather than on the next tick.
   */
  const until = async (ready: () => boolean): Promise<void> => {
    const deadline = Date.now() + 10_000
    while (Date.now() < deadline && !ready()) await flush()
    await flush()
  }

  it('enqueues, pops the newest and clears prompts', () => {
    const { connection } = fakeConnection()
    const controller = new SessionController(connection)
    expect(controller.getSnapshot().queuedPrompts).toEqual([])
    expect(controller.enqueuePrompt('   ')).toBe(false)
    expect(controller.getSnapshot().queuedPrompts).toEqual([])
    expect(controller.enqueuePrompt('  one  ')).toBe(true)
    expect(controller.enqueuePrompt('two')).toBe(true)
    expect(controller.getSnapshot().queuedPrompts).toEqual(['one', 'two'])
    // The newest one comes back first: ↑ edits what was just queued.
    expect(controller.popQueuedPrompt()).toBe('two')
    expect(controller.getSnapshot().queuedPrompts).toEqual(['one'])
    expect(controller.clearQueuedPrompts()).toBe(1)
    expect(controller.getSnapshot().queuedPrompts).toEqual([])
    expect(controller.clearQueuedPrompts()).toBe(0)
    expect(controller.popQueuedPrompt()).toBeUndefined()
  })

  it('refuses to queue while a session switch is in flight, with the switching hint', async () => {
    const releases: Array<() => void> = []
    const { connection, calls } = fakeConnection({
      'session/resume': () => new Promise(resolve => { releases.push(() => resolve({})) }),
      'session/history': () => ({ sessionId: 'old-session', header: {}, total: 0, events: [] }),
      'session/working-directory/get': () => ({ cwd: '/work' }),
      'session/set-config': (params: any) => ({
        selection: { provider: params.provider ?? 'flare', model: params.model ?? 'local-model' },
      }),
    })
    const controller = new SessionController(connection)
    const switching = controller.resumeSession('old-session')
    expect(controller.getSnapshot().switching).toBe(true)
    expect(controller.enqueuePrompt('queued during the switch')).toBe(false)
    expect(controller.getSnapshot().hint).toBe('switching session')
    expect(controller.getSnapshot().queuedPrompts).toEqual([])
    for (const release of releases) release()
    await switching
    await flush()
    expect(calls.filter(call => call[0] === 'session/query')).toEqual([])
    // Once the switch is over the same prompt queues like any other.
    expect(controller.enqueuePrompt('after the switch')).toBe(true)
    expect(controller.getSnapshot().queuedPrompts).toEqual(['after the switch'])
  })

  it('auto-drains the queue FIFO once a completed turn settles', async () => {
    const { connection, notify, calls } = fakeConnection()
    const controller = new SessionController(connection)
    const sessionId = controller.getSnapshot().sessionId
    await controller.submit('first')
    notify('session.status', { sessionId, status: 'running' })
    expect(controller.enqueuePrompt('second')).toBe(true)
    expect(controller.enqueuePrompt('third')).toBe(true)
    // Nothing goes out while the turn is still running.
    await flush()
    expect(calls.filter(call => call[0] === 'session/query').map(call => call[1])).toEqual([
      { sessionId, contentBlocks: [{ type: 'text', text: 'first' }] },
    ])

    notify('session.event', { sessionId, event: { type: 'turn/end', data: { reason: { kind: 'completed' } } } })
    notify('session.status', { sessionId, status: 'idle' })
    await until(() => calls.filter(call => call[0] === 'session/query').length >= 2)
    expect(calls.filter(call => call[0] === 'session/query').map(call => call[1])).toEqual([
      { sessionId, contentBlocks: [{ type: 'text', text: 'first' }] },
      { sessionId, contentBlocks: [{ type: 'text', text: 'second' }] },
    ])
    expect(controller.getSnapshot().queuedPrompts).toEqual(['third'])
    expect(controller.getSnapshot().items.some(item => item.kind === 'user' && item.text === 'second')).toBe(true)

    // The drained prompt is a turn of its own: its completion drains the next one.
    notify('session.status', { sessionId, status: 'running' })
    notify('session.event', { sessionId, event: { type: 'turn/end', data: { reason: { kind: 'completed' } } } })
    notify('session.status', { sessionId, status: 'idle' })
    await until(() => calls.filter(call => call[0] === 'session/query').length >= 3)
    expect(calls.filter(call => call[0] === 'session/query').map(call => call[1])).toEqual([
      { sessionId, contentBlocks: [{ type: 'text', text: 'first' }] },
      { sessionId, contentBlocks: [{ type: 'text', text: 'second' }] },
      { sessionId, contentBlocks: [{ type: 'text', text: 'third' }] },
    ])
    expect(controller.getSnapshot().queuedPrompts).toEqual([])
  })

  it('parks the queue instead of draining after an interrupted or failed turn', async () => {
    for (const reason of [{ kind: 'aborted' }, { kind: 'error' }, 'failed'] as const) {
      const { connection, notify, calls } = fakeConnection()
      const controller = new SessionController(connection)
      const sessionId = controller.getSnapshot().sessionId
      await controller.submit('first')
      notify('session.status', { sessionId, status: 'running' })
      expect(controller.enqueuePrompt('parked')).toBe(true)
      notify('session.event', { sessionId, event: { type: 'turn/end', data: { reason } } })
      notify('session.status', { sessionId, status: 'idle' })
      await flush()
      // No surprise follow-up on a turn that did not complete: the prompt stays queued.
      expect(calls.filter(call => call[0] === 'session/query').map(call => call[1])).toEqual([
        { sessionId, contentBlocks: [{ type: 'text', text: 'first' }] },
      ])
      expect(controller.getSnapshot().queuedPrompts).toEqual(['parked'])
      // And the user can still pop it back for editing.
      expect(controller.popQueuedPrompt()).toBe('parked')
    }
  })

  it('clears the queue on a session switch without draining it into the new session', async () => {
    const { connection, notify, calls } = fakeConnection({
      'session/set-config': (params: any) => ({
        selection: { provider: params.provider ?? 'flare', model: params.model ?? 'local-model' },
      }),
    })
    const controller = new SessionController(connection)
    const firstSession = controller.getSnapshot().sessionId
    await controller.submit('first')
    notify('session.status', { sessionId: firstSession, status: 'running' })
    expect(controller.enqueuePrompt('parked for the old session')).toBe(true)
    // The turn aborts, so the prompt is parked rather than drained.
    notify('session.event', { sessionId: firstSession, event: { type: 'turn/end', data: { reason: { kind: 'aborted' } } } })
    notify('session.status', { sessionId: firstSession, status: 'idle' })
    await flush()
    expect(controller.getSnapshot().queuedPrompts).toEqual(['parked for the old session'])

    await controller.newSession()
    expect(controller.getSnapshot().sessionId).not.toBe(firstSession)
    expect(controller.getSnapshot().queuedPrompts).toEqual([])
    await flush()
    // The parked prompt belonged to the closed session and must never reach the new one.
    expect(calls.filter(call => call[0] === 'session/query').map(call => call[1])).toEqual([
      { sessionId: firstSession, contentBlocks: [{ type: 'text', text: 'first' }] },
    ])
  })

  it('drops the queue when the controller closes', async () => {
    const { connection, notify, calls } = fakeConnection()
    const controller = new SessionController(connection)
    const sessionId = controller.getSnapshot().sessionId
    await controller.submit('first')
    notify('session.status', { sessionId, status: 'running' })
    expect(controller.enqueuePrompt('queued')).toBe(true)
    notify('session.event', { sessionId, event: { type: 'turn/end', data: { reason: { kind: 'completed' } } } })
    await controller.close()
    await flush()
    expect(controller.getSnapshot().queuedPrompts).toEqual([])
    // Closing wins the race with the drain: nothing is submitted after the pipe is gone.
    expect(calls.filter(call => call[0] === 'session/query').map(call => call[1])).toEqual([
      { sessionId, contentBlocks: [{ type: 'text', text: 'first' }] },
    ])
  })

  it('ignores a late session.query.completed for an earlier turn after the queue drained', async () => {
    const { connection, notify, calls } = fakeConnection({ 'session/steer': () => ({ steered: true }) })
    ;(connection as { capabilities: { dshTui: { methods: string[] } } }).capabilities.dshTui.methods.push('session/steer')
    const controller = new SessionController(connection)
    const sessionId = controller.getSnapshot().sessionId
    const queries = (): unknown[] => calls.filter(call => call[0] === 'session/query').map(call => call[1])

    await controller.submit('first')
    notify('session.status', { sessionId, status: 'running' })
    expect(controller.enqueuePrompt('second')).toBe(true)
    notify('session.event', { sessionId, event: { type: 'turn/end', data: { reason: { kind: 'completed' } } } })
    notify('session.status', { sessionId, status: 'idle' })
    await until(() => queries().length >= 2)
    // The queue already submitted `second`: two queries are outstanding now.
    expect(queries()).toEqual([
      { sessionId, contentBlocks: [{ type: 'text', text: 'first' }] },
      { sessionId, contentBlocks: [{ type: 'text', text: 'second' }] },
    ])
    expect(controller.getSnapshot().inFlight).toBe(true)

    // The completion of `first` arrives late (it travels apart from turn/end and
    // session.status): one query is still running, so `inFlight` must stay true.
    notify('session.query.completed', { sessionId })
    expect(controller.getSnapshot().inFlight).toBe(true)

    // A steer therefore steers the running turn rather than firing a duplicate query.
    await controller.steer('focus on the tests')
    expect(queries()).toEqual([
      { sessionId, contentBlocks: [{ type: 'text', text: 'first' }] },
      { sessionId, contentBlocks: [{ type: 'text', text: 'second' }] },
    ])
    expect(calls).toContainEqual(['session/steer', { sessionId, contentBlocks: [{ type: 'text', text: 'focus on the tests' }] }])

    // Only the completion of the last outstanding query settles the turn.
    notify('session.query.completed', { sessionId })
    expect(controller.getSnapshot().inFlight).toBe(false)
    // A duplicate completion for nothing outstanding is harmless.
    notify('session.query.completed', { sessionId })
    expect(controller.getSnapshot().inFlight).toBe(false)
  })

  it('counts a steer fallback to session/query so its completion cannot settle a drained turn early', async () => {
    // This bridge advertises no `session/steer`: steer() falls back to `session/query`, whose
    // own `session.query.completed` will arrive and has to be counted like submit's query.
    const { connection, notify, calls } = fakeConnection()
    const controller = new SessionController(connection)
    const sessionId = controller.getSnapshot().sessionId
    const queries = (): unknown[] => calls.filter(call => call[0] === 'session/query').map(call => call[1])

    await controller.submit('first')
    notify('session.status', { sessionId, status: 'running' })
    expect(controller.enqueuePrompt('second')).toBe(true)
    await controller.steer('nudge')
    expect(queries()).toEqual([
      { sessionId, contentBlocks: [{ type: 'text', text: 'first' }] },
      { sessionId, contentBlocks: [{ type: 'text', text: 'nudge' }] },
    ])

    // The turn completes and the queue drains `second` as a third outstanding query.
    notify('session.event', { sessionId, event: { type: 'turn/end', data: { reason: { kind: 'completed' } } } })
    notify('session.status', { sessionId, status: 'idle' })
    await until(() => queries().length >= 3)
    expect(queries()).toEqual([
      { sessionId, contentBlocks: [{ type: 'text', text: 'first' }] },
      { sessionId, contentBlocks: [{ type: 'text', text: 'nudge' }] },
      { sessionId, contentBlocks: [{ type: 'text', text: 'second' }] },
    ])
    expect(controller.getSnapshot().inFlight).toBe(true)

    // The completions of `first` and of the steer's fallback query arrive late: the drained
    // turn's own query is still outstanding, so `inFlight` must stay true.
    notify('session.query.completed', { sessionId })
    notify('session.query.completed', { sessionId })
    expect(controller.getSnapshot().inFlight).toBe(true)
    notify('session.query.completed', { sessionId })
    expect(controller.getSnapshot().inFlight).toBe(false)
  })

  it('keeps a queue parked by a failed turn parked across a later manual completed turn', async () => {
    const { connection, notify, calls } = fakeConnection()
    const controller = new SessionController(connection)
    const sessionId = controller.getSnapshot().sessionId
    const queries = (): unknown[] => calls.filter(call => call[0] === 'session/query').map(call => call[1])

    await controller.submit('first')
    notify('session.status', { sessionId, status: 'running' })
    expect(controller.enqueuePrompt('parked-a')).toBe(true)
    expect(controller.enqueuePrompt('parked-b')).toBe(true)
    notify('session.event', { sessionId, event: { type: 'turn/end', data: { reason: { kind: 'aborted' } } } })
    notify('session.status', { sessionId, status: 'idle' })
    notify('session.query.completed', { sessionId })
    await flush()
    expect(controller.getSnapshot().queuedPrompts).toEqual(['parked-a', 'parked-b'])

    // Popping one entry (the queue is not emptied) leaves the park in place.
    expect(controller.popQueuedPrompt()).toBe('parked-b')
    expect(controller.getSnapshot().queuedPrompts).toEqual(['parked-a'])

    // A later completed turn of some other prompt is NOT the user re-queuing: the parked
    // prompt must not fire by surprise after the failure.
    await controller.submit('manual')
    notify('session.status', { sessionId, status: 'running' })
    notify('session.event', { sessionId, event: { type: 'turn/end', data: { reason: { kind: 'completed' } } } })
    notify('session.status', { sessionId, status: 'idle' })
    notify('session.query.completed', { sessionId })
    await flush()
    expect(controller.getSnapshot().queuedPrompts).toEqual(['parked-a'])
    expect(queries()).toEqual([
      { sessionId, contentBlocks: [{ type: 'text', text: 'first' }] },
      { sessionId, contentBlocks: [{ type: 'text', text: 'manual' }] },
    ])

    // Clearing the parked queue releases the flag: a fresh queue drains on the next
    // completed turn like any other.
    expect(controller.clearQueuedPrompts()).toBe(1)
    expect(controller.enqueuePrompt('fresh')).toBe(true)
    await controller.submit('manual-two')
    notify('session.status', { sessionId, status: 'running' })
    notify('session.event', { sessionId, event: { type: 'turn/end', data: { reason: { kind: 'completed' } } } })
    notify('session.status', { sessionId, status: 'idle' })
    await until(() => queries().length >= 4)
    expect(controller.getSnapshot().queuedPrompts).toEqual([])
    expect(queries()).toEqual([
      { sessionId, contentBlocks: [{ type: 'text', text: 'first' }] },
      { sessionId, contentBlocks: [{ type: 'text', text: 'manual' }] },
      { sessionId, contentBlocks: [{ type: 'text', text: 'manual-two' }] },
      { sessionId, contentBlocks: [{ type: 'text', text: 'fresh' }] },
    ])
  })

  it('releases a parked queue when its last entry is popped back for editing', async () => {
    const { connection, notify, calls } = fakeConnection()
    const controller = new SessionController(connection)
    const sessionId = controller.getSnapshot().sessionId
    const queries = (): unknown[] => calls.filter(call => call[0] === 'session/query').map(call => call[1])

    await controller.submit('first')
    notify('session.status', { sessionId, status: 'running' })
    expect(controller.enqueuePrompt('only')).toBe(true)
    notify('session.event', { sessionId, event: { type: 'turn/end', data: { reason: { kind: 'error' } } } })
    notify('session.status', { sessionId, status: 'idle' })
    notify('session.query.completed', { sessionId })
    await flush()
    expect(controller.getSnapshot().queuedPrompts).toEqual(['only'])

    // Popping the only entry empties the queue, which releases the park; editing and
    // re-queuing it lets the next completed turn drain it.
    expect(controller.popQueuedPrompt()).toBe('only')
    expect(controller.enqueuePrompt('only edited')).toBe(true)
    await controller.submit('manual')
    notify('session.status', { sessionId, status: 'running' })
    notify('session.event', { sessionId, event: { type: 'turn/end', data: { reason: { kind: 'completed' } } } })
    notify('session.status', { sessionId, status: 'idle' })
    await until(() => queries().some(query => JSON.stringify(query).includes('only edited')))
    expect(queries().at(-1)).toEqual({ sessionId, contentBlocks: [{ type: 'text', text: 'only edited' }] })
    expect(controller.getSnapshot().queuedPrompts).toEqual([])
  })

  it('keeps the queued head when the next turn starts in the same notification chunk (review B03)', async () => {
    const { connection, notify, calls } = fakeConnection()
    const controller = new SessionController(connection)
    const sessionId = controller.getSnapshot().sessionId
    const queries = (): unknown[] => calls.filter(call => call[0] === 'session/query').map(call => call[1])

    await controller.submit('first')
    notify('session.status', { sessionId, status: 'running' })
    expect(controller.enqueuePrompt('A')).toBe(true)
    expect(controller.enqueuePrompt('B')).toBe(true)

    // A completed turn, its idle status and the next turn's running status arrive in one
    // chunk: the drain's microtask then runs against a turn that is already running.
    notify('session.event', { sessionId, event: { type: 'turn/end', data: { reason: { kind: 'completed' } } } })
    notify('session.status', { sessionId, status: 'idle' })
    notify('session.status', { sessionId, status: 'running' })
    await flush()

    // The head was never removed, so A is not lost: nothing went out for it.
    expect(controller.getSnapshot().queuedPrompts).toEqual(['A', 'B'])
    expect(queries()).toEqual([{ sessionId, contentBlocks: [{ type: 'text', text: 'first' }] }])

    // The running turn completes: the queue drains A, then B.
    notify('session.event', { sessionId, event: { type: 'turn/end', data: { reason: { kind: 'completed' } } } })
    notify('session.status', { sessionId, status: 'idle' })
    await until(() => queries().length >= 2)
    expect(queries()).toEqual([
      { sessionId, contentBlocks: [{ type: 'text', text: 'first' }] },
      { sessionId, contentBlocks: [{ type: 'text', text: 'A' }] },
    ])
    expect(controller.getSnapshot().queuedPrompts).toEqual(['B'])

    notify('session.status', { sessionId, status: 'running' })
    notify('session.event', { sessionId, event: { type: 'turn/end', data: { reason: { kind: 'completed' } } } })
    notify('session.status', { sessionId, status: 'idle' })
    await until(() => queries().length >= 3)
    expect(queries().at(-1)).toEqual({ sessionId, contentBlocks: [{ type: 'text', text: 'B' }] })
    expect(controller.getSnapshot().queuedPrompts).toEqual([])
  })
})

describe('session/query receipts and native command completions (review B01)', () => {
  it('settles ordinary prompts and a native command without a dangling completion count (B01)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-tui-b01-'))
    const previousState = process.env.XDG_STATE_HOME
    process.env.XDG_STATE_HOME = join(dir, 'state')
    try {
      let promptCount = 0
      let commandCount = 0
      const log = [
        { type: 'turn/start', time: 1000, data: { turn: 1 } },
        { type: 'user/message', time: 1001, data: { content: [{ type: 'text', text: 'first prompt' }], source: { kind: 'user' } } },
        { type: 'turn/end', seq: 1, time: 2000, data: { reason: { kind: 'completed' } } },
        { type: 'turn/start', time: 3000, data: { turn: 2 } },
        { type: 'user/message', time: 3001, data: { content: [{ type: 'text', text: 'second prompt' }], source: { kind: 'user' } } },
        { type: 'turn/end', seq: 4, time: 4000, data: { reason: { kind: 'completed' } } },
      ]
      const { connection, notify, calls } = fakeConnection({
        // The installed SDK's receipt: an ordinary prompt settles through status/turn-end,
        // a native command through one correlated `session.query.completed`.
        'session/query': (params: any) => {
          const text = String(params?.contentBlocks?.[0]?.text ?? '')
          if (text.startsWith('/')) {
            commandCount += 1
            return { kind: 'command', execution: { commandId: `cmd-${commandCount}` } }
          }
          promptCount += 1
          return { kind: 'prompt', messageId: `msg-${promptCount}` }
        },
        'session/fork': (params: any) => ({ sessionId: 'child-b01', at: params.at }),
        'session/history': () => ({ sessionId: 'child-b01', header: { cwd: dir }, total: log.length, events: log, nextCursor: null }),
        'session/working-directory/get': () => ({ cwd: dir }),
        'session/close': () => ({ closed: true }),
        'session/set-config': (params: any) => ({
          selection: {
            provider: params.provider ?? 'flare',
            model: params.model ?? 'local-model',
            ...(typeof params.reasoningEffort === 'string' ? { reasoningEffort: params.reasoningEffort } : {}),
          },
        }),
      })
      ;(connection.target as unknown as { cwd: string }).cwd = dir
      ;(connection as { capabilities: unknown }).capabilities = {
        dshTui: { version: 1, methods: ['session/cancel', 'session/close', 'session/set-config', 'session/history', 'session/fork'] },
      }
      const controller = new SessionController(connection)
      const sessionId = controller.getSnapshot().sessionId

      // Two ordinary prompts: no completion ever arrives for them; status + turn/end settle.
      for (const text of ['first prompt', 'second prompt']) {
        await controller.submit(text)
        notify('session.status', { sessionId, status: 'running' })
        notify('session.event', { sessionId, event: { type: 'turn/end', data: { reason: { kind: 'completed' } } } })
        notify('session.status', { sessionId, status: 'idle' })
        expect(controller.getSnapshot().inFlight, text).toBe(false)
      }

      // A native command: the correlated completion is what ends it (a native command's
      // turn need not emit its own turn/end).
      await controller.submit('/permission read-only', false)
      expect(controller.getSnapshot().inFlight).toBe(true)
      notify('session.query.completed', { sessionId, commandId: 'cmd-1', finishReason: 'stop' })
      expect(controller.getSnapshot().inFlight).toBe(false)

      // A second command whose completion reports a failure still ends the command.
      await controller.submit('/compact', false)
      expect(controller.getSnapshot().inFlight).toBe(true)
      notify('session.query.completed', { sessionId, commandId: 'cmd-2', finishReason: 'error' })
      expect(controller.getSnapshot().inFlight).toBe(false)

      // Nothing dangles: `/rewind` is not refused as still running.
      const info = await controller.rewindSession(1, { restoreTree: false })
      expect(info).toMatchObject({ sessionId: 'child-b01', turn: 1, turnsBack: 1, at: 1, conversationOnly: true })
      expect(calls.find(call => call[0] === 'session/fork')).toEqual(['session/fork', { sessionId, at: 1, origin: 'rewind' }])
    } finally {
      if (previousState === undefined) delete process.env.XDG_STATE_HOME
      else process.env.XDG_STATE_HOME = previousState
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('matches a command completion that arrives before its receipt (B01)', async () => {
    let release: (value: unknown) => void = () => {}
    const receipt = new Promise(resolve => { release = resolve })
    const { connection, notify } = fakeConnection({ 'session/query': () => receipt })
    const controller = new SessionController(connection)
    const sessionId = controller.getSnapshot().sessionId
    const pending = controller.submit('/compact', false)
    // Let the query go out: its receipt is now in flight.
    await new Promise(resolve => { setImmediate(resolve) })
    // The SDK sends a command's lifecycle notifications before the query response.
    notify('session.query.completed', { sessionId, commandId: 'cmd-early', finishReason: 'stop' })
    expect(controller.getSnapshot().inFlight).toBe(true)
    release({ kind: 'command', execution: { commandId: 'cmd-early' } })
    await pending
    // The receipt consumed its early completion: nothing is left outstanding.
    expect(controller.getSnapshot().inFlight).toBe(false)
  })

  it('ignores a late command completion for a finished command while a later prompt runs (B01)', async () => {
    const { connection, notify } = fakeConnection({
      'session/query': (params: any) => {
        const text = String(params?.contentBlocks?.[0]?.text ?? '')
        return text.startsWith('/')
          ? { kind: 'command', execution: { commandId: 'cmd-1' } }
          : { kind: 'prompt', messageId: 'msg-1' }
      },
    })
    const controller = new SessionController(connection)
    const sessionId = controller.getSnapshot().sessionId

    await controller.submit('/permission workspace-write', false)
    notify('session.query.completed', { sessionId, commandId: 'cmd-1', finishReason: 'stop' })
    expect(controller.getSnapshot().inFlight).toBe(false)

    await controller.submit('do the thing')
    notify('session.status', { sessionId, status: 'running' })
    // A duplicate completion for the finished command must not settle the running prompt.
    notify('session.query.completed', { sessionId, commandId: 'cmd-1', finishReason: 'stop' })
    expect(controller.getSnapshot().inFlight).toBe(true)
    // The prompt itself has no completion: status idle settles it.
    notify('session.event', { sessionId, event: { type: 'turn/end', data: { reason: { kind: 'completed' } } } })
    notify('session.status', { sessionId, status: 'idle' })
    expect(controller.getSnapshot().inFlight).toBe(false)
  })
})

describe('rewind labels follow turn boundaries, not user messages (review B05)', () => {
  it('labels each turn by the prompt that started it when a steer joined an earlier turn', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-tui-b05-'))
    const previousState = process.env.XDG_STATE_HOME
    process.env.XDG_STATE_HOME = join(dir, 'state')
    try {
      const { connection, notify } = fakeConnection({ 'session/steer': () => ({ steered: true }) })
      ;(connection.target as unknown as { cwd: string }).cwd = dir
      ;(connection as { capabilities: { dshTui: { methods: string[] } } }).capabilities.dshTui.methods.push('session/steer')
      const controller = new SessionController(connection)
      const sessionId = controller.getSnapshot().sessionId

      const endTurn = (): void => {
        notify('session.event', { sessionId, event: { type: 'turn/end', data: { reason: { kind: 'completed' } } } })
        notify('session.status', { sessionId, status: 'idle' })
      }
      // Turn 1: prompt A with a steered follow-up S inside it.
      await controller.submit('A')
      notify('session.status', { sessionId, status: 'running' })
      await controller.steer('S')
      endTurn()
      await controller.submit('B')
      notify('session.status', { sessionId, status: 'running' })
      endTurn()
      await controller.submit('C')
      notify('session.status', { sessionId, status: 'running' })
      endTurn()

      // Turn 2's label is B — the prompt that started it — not S, the steered follow-up
      // inside turn 1, and turn 3's is C (not B).
      expect(controller.rewindTargets()).toEqual([
        { turnsBack: 1, turn: 3, text: 'C', hasCheckpoint: false },
        { turnsBack: 2, turn: 2, text: 'B', hasCheckpoint: false },
      ])
      // The transcript really holds both messages of turn 1 before B.
      const userTexts = controller.getSnapshot().items
        .filter(item => item.kind === 'user')
        .map(item => (item as { text: string }).text)
      expect(userTexts).toEqual(['A', 'S', 'B', 'C'])
    } finally {
      if (previousState === undefined) delete process.env.XDG_STATE_HOME
      else process.env.XDG_STATE_HOME = previousState
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('keeps a turn with no user message empty instead of borrowing another prompt (B05)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-tui-b05-empty-'))
    const previousState = process.env.XDG_STATE_HOME
    process.env.XDG_STATE_HOME = join(dir, 'state')
    try {
      const { connection, notify } = fakeConnection()
      ;(connection.target as unknown as { cwd: string }).cwd = dir
      const controller = new SessionController(connection)
      const sessionId = controller.getSnapshot().sessionId
      const completeTurn = (): void => {
        notify('session.event', { sessionId, event: { type: 'turn/end', data: { reason: { kind: 'completed' } } } })
        notify('session.status', { sessionId, status: 'idle' })
      }

      await controller.submit('first')
      notify('session.status', { sessionId, status: 'running' })
      completeTurn()
      // A native command's turn: submitted without an echo, so it has no user message.
      await controller.submit('/compact', false)
      completeTurn()
      await controller.submit('third')
      notify('session.status', { sessionId, status: 'running' })
      completeTurn()

      expect(controller.rewindTargets()).toEqual([
        { turnsBack: 1, turn: 3, text: 'third', hasCheckpoint: false },
        { turnsBack: 2, turn: 2, text: '', hasCheckpoint: false },
      ])
    } finally {
      if (previousState === undefined) delete process.env.XDG_STATE_HOME
      else process.env.XDG_STATE_HOME = previousState
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('restores the same per-turn labels from a replayed history (B05)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-tui-b05-replay-'))
    const previousState = process.env.XDG_STATE_HOME
    process.env.XDG_STATE_HOME = join(dir, 'state')
    try {
      const events = [
        { type: 'turn/start', time: 1000, data: { turn: 1 } },
        { type: 'user/message', time: 1001, data: { content: [{ type: 'text', text: 'A' }], source: { kind: 'user' } } },
        { type: 'user/message', time: 1002, data: { content: [{ type: 'text', text: 'S' }], source: { kind: 'user' } } },
        { type: 'turn/end', time: 2000, data: { reason: { kind: 'completed' } } },
        { type: 'turn/start', time: 3000, data: { turn: 2 } },
        { type: 'user/message', time: 3001, data: { content: [{ type: 'text', text: 'B' }], source: { kind: 'user' } } },
        { type: 'turn/end', time: 4000, data: { reason: { kind: 'completed' } } },
        { type: 'turn/start', time: 5000, data: { turn: 3 } },
        { type: 'user/message', time: 5001, data: { content: [{ type: 'text', text: 'C' }], source: { kind: 'user' } } },
        { type: 'turn/end', time: 6000, data: { reason: { kind: 'completed' } } },
      ]
      const { connection } = fakeConnection({
        'session/history': () => ({ sessionId: 'old-session', header: { cwd: dir }, total: events.length, events, nextCursor: null }),
        'session/working-directory/get': () => ({ cwd: dir }),
      })
      const controller = new SessionController(connection)
      await controller.resumeSession('old-session')
      // Replay associates prompts with the same turn boundaries the live path does: turn
      // 2's label is B (the steered S belongs to turn 1), turn 3's is C.
      expect(controller.rewindTargets()).toEqual([
        { turnsBack: 1, turn: 3, text: 'C', hasCheckpoint: false },
        { turnsBack: 2, turn: 2, text: 'B', hasCheckpoint: false },
      ])
    } finally {
      if (previousState === undefined) delete process.env.XDG_STATE_HOME
      else process.env.XDG_STATE_HOME = previousState
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('staged pending rewind and unreplayable checkpoints', () => {
  /** A git repository at `a.txt = one`, plus an isolated `XDG_STATE_HOME` for the store. */
  function fixture(prefix: string): { repo: string; canonicalRepo: string; restore: () => void } {
    const repo = mkdtempSync(join(tmpdir(), `${prefix}repo-`))
    const state = mkdtempSync(join(tmpdir(), `${prefix}state-`))
    execFileSync('git', ['-C', repo, 'init', '-q'])
    execFileSync('git', ['-C', repo, 'config', 'user.email', 'test@example.invalid'])
    execFileSync('git', ['-C', repo, 'config', 'user.name', 'Test'])
    writeFileSync(join(repo, 'a.txt'), 'one\n', 'utf8')
    execFileSync('git', ['-C', repo, 'add', '-A'])
    execFileSync('git', ['-C', repo, 'commit', '-qm', 'init'])
    const previous = process.env.XDG_STATE_HOME
    process.env.XDG_STATE_HOME = join(state, 'state')
    return {
      repo,
      canonicalRepo: realpathSync(repo),
      restore: () => {
        if (previous === undefined) delete process.env.XDG_STATE_HOME
        else process.env.XDG_STATE_HOME = previous
        rmSync(repo, { recursive: true, force: true })
        rmSync(state, { recursive: true, force: true })
      },
    }
  }

  /** Two completed turns with no `seq` on their events: positions are log indices. */
  const twoTurnLog = [
    { type: 'turn/start', time: 1000, data: { turn: 1 } },
    { type: 'user/message', time: 1001, data: { content: [{ type: 'text', text: 'first' }], source: { kind: 'user' } } },
    { type: 'turn/end', time: 2000, data: { reason: { kind: 'completed' } } },
    { type: 'turn/start', time: 3000, data: { turn: 2 } },
    { type: 'user/message', time: 3001, data: { content: [{ type: 'text', text: 'second' }], source: { kind: 'user' } } },
    { type: 'turn/end', time: 4000, data: { reason: { kind: 'completed' } } },
  ]

  const noticesOf = (controller: SessionController): string[] => controller.getSnapshot().items
    .filter((item): item is Extract<typeof item, { kind: 'notice' }> => item.kind === 'notice')
    .map(item => item.text)

  /** A fake bridge whose history is `events` and whose `session/fork` yields `childId`. */
  function bridge(repo: string, events: unknown[], childId: string): ReturnType<typeof fakeConnection> {
    const fake = fakeConnection({
      'session/resume': () => ({}),
      'session/fork': (params: any) => ({ sessionId: childId, at: params.at }),
      'session/history': (params: any) => ({
        sessionId: params.sessionId, header: { cwd: repo }, total: events.length, events, nextCursor: null,
      }),
      'session/working-directory/get': () => ({ cwd: repo }),
      'session/close': () => ({ closed: true }),
      'session/set-config': () => ({ selection: { provider: 'flare', model: 'local-model' } }),
    })
    ;(fake.connection.target as unknown as { cwd: string }).cwd = repo
    ;(fake.connection as { capabilities: unknown }).capabilities = {
      dshTui: { version: 1, methods: ['session/close', 'session/set-config', 'session/history', 'session/fork'] },
    }
    return fake
  }

  it('stages the pending rewind before restoring the tree and clears it once the restore succeeds', async () => {
    const fx = fixture('dsh-tui-pending-ok-')
    const realRestore = checkpointState.restoreGitTree
    const stagedDuringRestore: Array<ReturnType<typeof loadPendingRewind>> = []
    const spy = vi.spyOn(checkpointState, 'restoreGitTree').mockImplementation(
      async (cwd: string, tree: string, options?: any) => {
        stagedDuringRestore.push(loadPendingRewind('child-ok'))
        return await realRestore(cwd, tree, options)
      },
    )
    try {
      writeFileSync(join(fx.repo, 'a.txt'), 'two\n', 'utf8')
      const tree1 = await gitTreeSnapshot(fx.repo)
      writeFileSync(join(fx.repo, 'a.txt'), 'three\n', 'utf8')
      writeFileSync(join(fx.repo, 'c.txt'), 'made in turn 2\n', 'utf8')
      const tree2 = await gitTreeSnapshot(fx.repo)

      const { connection } = bridge(fx.repo, twoTurnLog, 'child-ok')
      const controller = new SessionController(connection)
      const parent = controller.getSnapshot().sessionId
      ;(controller as unknown as { turnCount: number }).turnCount = 2
      saveCheckpoint({ sessionId: parent, turn: 1, seq: 2, tree: tree1 ?? '', createdAt: 1, repoRoot: fx.repo })
      saveCheckpoint({ sessionId: parent, turn: 2, seq: 5, tree: tree2 ?? '', createdAt: 2, repoRoot: fx.repo })

      const info = await controller.rewindSession(1)
      expect(info).toMatchObject({ sessionId: 'child-ok', turn: 1, treeRestored: true })

      // The marker was already on disk when the restore ran, naming both trees and the
      // worktree, so a crash at that point leaves a recoverable record.
      expect(stagedDuringRestore).toHaveLength(1)
      expect(stagedDuringRestore[0]).toMatchObject({
        fromSessionId: parent,
        childSessionId: 'child-ok',
        targetTurn: 1,
        tree: tree1,
        currentTree: tree2,
        repoRoot: fx.canonicalRepo,
      })
      // …and it is gone once the restore succeeded, with the tree actually restored.
      expect(loadPendingRewind('child-ok')).toBeUndefined()
      expect(readFileSync(join(fx.repo, 'a.txt'), 'utf8')).toBe('two\n')
      expect(existsSync(join(fx.repo, 'c.txt'))).toBe(false)
    } finally {
      spy.mockRestore()
      fx.restore()
    }
  })

  it('clears the pending rewind when the live tree restore fails (H1)', async () => {
    const fx = fixture('dsh-tui-pending-fail-')
    try {
      // A real tree (so the pre-fork availability check passes, review B11): the live
      // restore is attempted and fails at the checkout step.
      writeFileSync(join(fx.repo, 'a.txt'), 'one\n', 'utf8')
      const tree = (await gitTreeSnapshot(fx.repo)) ?? ''
      const { connection } = bridge(fx.repo, twoTurnLog, 'child-fail')
      const controller = new SessionController(connection)
      const parent = controller.getSnapshot().sessionId
      ;(controller as unknown as { turnCount: number }).turnCount = 2
      saveCheckpoint({ sessionId: parent, turn: 1, seq: 2, tree, createdAt: 1, repoRoot: fx.repo })
      writeFileSync(join(fx.repo, 'a.txt'), 'two\n', 'utf8')

      const spy = vi.spyOn(checkpointState, 'restoreGitTree').mockResolvedValue({
        ok: false, restored: 0, removed: 0, error: 'simulated checkout failure',
      })
      try {
        const info = await controller.rewindSession(1)
        expect(info).toMatchObject({ sessionId: 'child-fail', treeRestored: false })
        // The live attempt settled: its failure is already on screen, so the marker must not
        // outlive it. `pendingRewind` on disk means the process died mid-restore, nothing else.
        expect(loadPendingRewind('child-fail')).toBeUndefined()
        // The tree is untouched and the transcript does not claim it was restored.
        expect(readFileSync(join(fx.repo, 'a.txt'), 'utf8')).toBe('two\n')
        const notices = noticesOf(controller)
        expect(notices.some(text => text.startsWith('rewind: the working tree was not restored'))).toBe(true)
        expect(notices.some(text => text.startsWith('Completed interrupted rewind'))).toBe(false)
      } finally {
        spy.mockRestore()
      }
    } finally {
      fx.restore()
    }
  })

  it('clears the marker after a restore-hazard refusal and keeps edits made in the child (H1)', async () => {
    const fx = fixture('dsh-tui-pending-hazard-')
    try {
      // An ignored file the turn-1 tree holds: the turn-2 snapshot cannot bring its edited
      // bytes back, so the restore refuses before touching anything (audit S18).
      writeFileSync(join(fx.repo, '.gitignore'), 'env.local\n', 'utf8')
      writeFileSync(join(fx.repo, 'env.local'), 'in-tree\n', 'utf8')
      execFileSync('git', ['-C', fx.repo, 'add', '-f', '.gitignore', 'env.local'])
      execFileSync('git', ['-C', fx.repo, 'commit', '-qm', 'add ignored env'])
      const tree1 = (await gitTreeSnapshot(fx.repo)) ?? ''
      // Turn 2 un-tracks the file (keeping it on disk) and edits it, so no snapshot holds
      // the edited bytes.
      execFileSync('git', ['-C', fx.repo, 'rm', '-q', '--cached', 'env.local'])
      writeFileSync(join(fx.repo, 'env.local'), 'edited after turn 1\n', 'utf8')
      writeFileSync(join(fx.repo, 'a.txt'), 'two\n', 'utf8')

      const { connection } = bridge(fx.repo, twoTurnLog, 'child-hazard')
      const controller = new SessionController(connection)
      const parent = controller.getSnapshot().sessionId
      ;(controller as unknown as { turnCount: number }).turnCount = 2
      saveCheckpoint({ sessionId: parent, turn: 1, seq: 2, tree: tree1, createdAt: 1, repoRoot: fx.repo })

      const info = await controller.rewindSession(1)
      expect(info).toMatchObject({ sessionId: 'child-hazard', treeRestored: false })
      expect(noticesOf(controller).some(text => text.includes('refusing to restore'))).toBe(true)
      // The refusal was reported, so the marker must not be replayed on the next resume.
      expect(loadPendingRewind('child-hazard')).toBeUndefined()
      expect(readFileSync(join(fx.repo, 'env.local'), 'utf8')).toBe('edited after turn 1\n')

      // Work done in the child afterwards is never clobbered by a resumed recovery.
      writeFileSync(join(fx.repo, 'a.txt'), 'CHILD WORK\n', 'utf8')
      const resumed = bridge(fx.repo, twoTurnLog, 'child-unused')
      const next = new SessionController(resumed.connection)
      await next.resumeSession('child-hazard')
      expect(readFileSync(join(fx.repo, 'a.txt'), 'utf8')).toBe('CHILD WORK\n')
      expect(readFileSync(join(fx.repo, 'env.local'), 'utf8')).toBe('edited after turn 1\n')
      const nextNotices = noticesOf(next)
      expect(nextNotices.some(text => text.startsWith('rewind recovery'))).toBe(false)
      expect(nextNotices.some(text => text.startsWith('Completed interrupted rewind'))).toBe(false)
    } finally {
      fx.restore()
    }
  })

  it('leaves a working tree edited after a crashed rewind alone and warns (H1)', async () => {
    const fx = fixture('dsh-tui-pending-diverge-')
    try {
      writeFileSync(join(fx.repo, 'a.txt'), 'two\n', 'utf8')
      const tree1 = (await gitTreeSnapshot(fx.repo)) ?? ''
      writeFileSync(join(fx.repo, 'a.txt'), 'three\n', 'utf8')
      const stagedTree = (await gitTreeSnapshot(fx.repo)) ?? ''
      saveCheckpoint({ sessionId: 'parent-diverge', turn: 1, seq: 2, tree: tree1, createdAt: 1, repoRoot: fx.repo })
      expect(savePendingRewind('child-diverge', {
        fromSessionId: 'parent-diverge',
        childSessionId: 'child-diverge',
        targetTurn: 1,
        tree: tree1,
        currentTree: stagedTree,
        repoRoot: fx.canonicalRepo,
        createdAt: Date.now(),
      }).ok).toBe(true)
      // The user edited the tree after the crash: an automatic restore would destroy it.
      writeFileSync(join(fx.repo, 'a.txt'), 'edited after crash\n', 'utf8')

      const { connection } = bridge(fx.repo, twoTurnLog, 'child-unused')
      const controller = new SessionController(connection)
      await controller.resumeSession('child-diverge')

      expect(readFileSync(join(fx.repo, 'a.txt'), 'utf8')).toBe('edited after crash\n')
      const notices = noticesOf(controller)
      expect(notices.some(text => text.startsWith('rewind recovery skipped: the working tree changed'))).toBe(true)
      expect(notices.some(text => text.startsWith('Completed interrupted rewind'))).toBe(false)
      // The marker is kept: the rewind never ran, so an explicit `/rewind` can still take it.
      expect(loadPendingRewind('child-diverge')).toMatchObject({ tree: tree1, currentTree: stagedTree })
    } finally {
      fx.restore()
    }
  })

  it('clears a staged marker quietly when the tree already holds the target (H1)', async () => {
    const fx = fixture('dsh-tui-pending-done-')
    const realRestore = checkpointState.restoreGitTree
    const restoreCalls: string[] = []
    const spy = vi.spyOn(checkpointState, 'restoreGitTree').mockImplementation(
      async (cwd: string, tree: string, options?: any) => {
        restoreCalls.push(tree)
        return await realRestore(cwd, tree, options)
      },
    )
    try {
      writeFileSync(join(fx.repo, 'a.txt'), 'two\n', 'utf8')
      const tree1 = (await gitTreeSnapshot(fx.repo)) ?? ''
      writeFileSync(join(fx.repo, 'a.txt'), 'three\n', 'utf8')
      const stagedTree = (await gitTreeSnapshot(fx.repo)) ?? ''
      saveCheckpoint({ sessionId: 'parent-done', turn: 1, seq: 2, tree: tree1, createdAt: 1, repoRoot: fx.repo })
      expect(savePendingRewind('child-done', {
        fromSessionId: 'parent-done',
        childSessionId: 'child-done',
        targetTurn: 1,
        tree: tree1,
        currentTree: stagedTree,
        repoRoot: fx.canonicalRepo,
        createdAt: Date.now(),
      }).ok).toBe(true)
      // The restore had already run before the crash: the tree is back at turn 1.
      writeFileSync(join(fx.repo, 'a.txt'), 'two\n', 'utf8')

      const { connection } = bridge(fx.repo, twoTurnLog, 'child-unused')
      const controller = new SessionController(connection)
      await controller.resumeSession('child-done')

      // Nothing was checked out, the marker is gone and the recovery stayed quiet.
      expect(restoreCalls).toEqual([])
      expect(loadPendingRewind('child-done')).toBeUndefined()
      expect(noticesOf(controller).some(text => text.startsWith('Completed interrupted rewind'))).toBe(false)
      // The bookkeeping the crash also skipped was filled in, so `/rewind 0` can undo it.
      const carried = loadCheckpoints('child-done')
      expect(carried.find(entry => entry.turn === 1)?.tree).toBe(tree1)
      expect(carried.find(entry => entry.turn === 1)?.rewind?.tree).toBe(stagedTree)
    } finally {
      spy.mockRestore()
      fx.restore()
    }
  })

  it('does not auto-restore a staged rewind older than the recovery window (H1)', async () => {
    const fx = fixture('dsh-tui-pending-expired-')
    try {
      writeFileSync(join(fx.repo, 'a.txt'), 'two\n', 'utf8')
      const tree1 = (await gitTreeSnapshot(fx.repo)) ?? ''
      writeFileSync(join(fx.repo, 'a.txt'), 'three\n', 'utf8')
      const stagedTree = (await gitTreeSnapshot(fx.repo)) ?? ''
      const stage = (createdAt: number): void => {
        expect(savePendingRewind('child-old', {
          fromSessionId: 'parent-old',
          childSessionId: 'child-old',
          targetTurn: 1,
          tree: tree1,
          currentTree: stagedTree,
          repoRoot: fx.canonicalRepo,
          createdAt,
        }).ok).toBe(true)
      }
      const twoDays = 2 * 24 * 60 * 60 * 1000

      // Two days old with the tree exactly as staged: the marker is stale evidence rather
      // than a pending crash, so nothing is restored and the marker is cleared with a warning.
      stage(Date.now() - twoDays)
      const first = new SessionController(bridge(fx.repo, twoTurnLog, 'child-unused').connection)
      await first.resumeSession('child-old')
      expect(readFileSync(join(fx.repo, 'a.txt'), 'utf8')).toBe('three\n')
      expect(loadPendingRewind('child-old')).toBeUndefined()
      const firstNotices = noticesOf(first)
      expect(firstNotices.some(text => text.startsWith('rewind recovery skipped: the staged rewind to turn 1 is older than'))).toBe(true)
      expect(firstNotices.some(text => text.startsWith('Completed interrupted rewind'))).toBe(false)

      // The window is a field, so a caller that needs a longer one still restores the marker.
      stage(Date.now() - twoDays)
      const second = new SessionController(bridge(fx.repo, twoTurnLog, 'child-unused').connection)
      ;(second as unknown as { pendingRewindMaxAgeMs: number }).pendingRewindMaxAgeMs = 7 * 24 * 60 * 60 * 1000
      await second.resumeSession('child-old')
      expect(readFileSync(join(fx.repo, 'a.txt'), 'utf8')).toBe('two\n')
      expect(loadPendingRewind('child-old')).toBeUndefined()
      expect(noticesOf(second)).toContain('Completed interrupted rewind to turn 1')
    } finally {
      fx.restore()
    }
  })

  it('refuses a checkpoint whose recorded seq is not a valid event position (H1/L9)', async () => {
    // A fractional or negative-fractional `seq` reaches the guard verbatim: the store parse
    // used to floor it (1.5 -> 1, -0.5 -> 0), which turned an invalid event position into a
    // valid-looking one and cut the fork at the wrong event.
    for (const [label, seq] of [
      ['negative', -1], ['unsafe', 2 ** 53], ['fractional', 1.5], ['negative-fractional', -0.5],
    ] as const) {
      const fx = fixture(`dsh-tui-unreplayable-${label}-seq-`)
      try {
        const tree1 = (await gitTreeSnapshot(fx.repo)) ?? ''
        const { connection, calls } = bridge(fx.repo, twoTurnLog, 'child-badseq')
        const controller = new SessionController(connection)
        const parent = controller.getSnapshot().sessionId
        ;(controller as unknown as { turnCount: number }).turnCount = 2
        saveCheckpoint({ sessionId: parent, turn: 1, seq, tree: tree1, createdAt: 1, repoRoot: fx.repo })
        writeFileSync(join(fx.repo, 'a.txt'), 'two\n', 'utf8')

        await expect(controller.rewindSession(1)).rejects.toThrow(/CHECKPOINT_UNREPLAYABLE.*not a valid event position/)
        // Refused before anything moves: no fork, no staged marker, the tree untouched.
        expect(calls.some(call => call[0] === 'session/fork')).toBe(false)
        expect(loadPendingRewind('child-badseq')).toBeUndefined()
        expect(readFileSync(join(fx.repo, 'a.txt'), 'utf8')).toBe('two\n')
        expect(controller.getSnapshot().sessionId).toBe(parent)
      } finally {
        fx.restore()
      }
    }
  })

  it('completes a staged rewind on resume, restoring the tree, noting it and clearing the marker', async () => {
    const fx = fixture('dsh-tui-pending-recover-')
    try {
      writeFileSync(join(fx.repo, 'a.txt'), 'two\n', 'utf8')
      const tree1 = (await gitTreeSnapshot(fx.repo)) ?? ''
      writeFileSync(join(fx.repo, 'a.txt'), 'three\n', 'utf8')
      writeFileSync(join(fx.repo, 'c.txt'), 'made in turn 2\n', 'utf8')
      const tree2 = (await gitTreeSnapshot(fx.repo)) ?? ''

      // What a crash between the fork and the checkout leaves behind: the parent's
      // checkpoints, the child's marker, and the child's store with nothing else in it.
      saveCheckpoint({ sessionId: 'parent-crash', turn: 1, seq: 2, tree: tree1, createdAt: 1, repoRoot: fx.repo })
      expect(savePendingRewind('child-crash', {
        fromSessionId: 'parent-crash',
        childSessionId: 'child-crash',
        targetTurn: 1,
        tree: tree1,
        currentTree: tree2,
        repoRoot: fx.canonicalRepo,
        // Freshly staged: a marker inside the 24h recovery window.
        createdAt: Date.now(),
      }).ok).toBe(true)

      const { connection } = bridge(fx.repo, twoTurnLog, 'child-unused')
      const controller = new SessionController(connection)
      await controller.resumeSession('child-crash')

      // The interrupted restore finished: the working tree is back at turn 1.
      expect(readFileSync(join(fx.repo, 'a.txt'), 'utf8')).toBe('two\n')
      expect(existsSync(join(fx.repo, 'c.txt'))).toBe(false)
      // The marker is cleared, the owed checkpoints and the pre-rewind state are
      // recorded, and the transcript says what happened.
      expect(loadPendingRewind('child-crash')).toBeUndefined()
      const carried = loadCheckpoints('child-crash')
      expect(carried.find(entry => entry.turn === 1)?.tree).toBe(tree1)
      expect(carried.find(entry => entry.turn === 1)?.rewind?.tree).toBe(tree2)
      expect(noticesOf(controller)).toContain('Completed interrupted rewind to turn 1')
    } finally {
      fx.restore()
    }
  })

  it('refuses a staged rewind that names another worktree and keeps the marker intact', async () => {
    const fx = fixture('dsh-tui-pending-wrong-')
    const other = mkdtempSync(join(tmpdir(), 'dsh-tui-pending-other-'))
    execFileSync('git', ['-C', other, 'init', '-q'])
    execFileSync('git', ['-C', other, 'config', 'user.email', 'test@example.invalid'])
    execFileSync('git', ['-C', other, 'config', 'user.name', 'Test'])
    writeFileSync(join(other, 'a.txt'), 'other\n', 'utf8')
    execFileSync('git', ['-C', other, 'add', '-A'])
    execFileSync('git', ['-C', other, 'commit', '-qm', 'init'])
    try {
      writeFileSync(join(fx.repo, 'a.txt'), 'three\n', 'utf8')
      const currentTree = (await gitTreeSnapshot(fx.repo)) ?? ''
      const otherCanonical = realpathSync(other)
      // The marker belongs to `other`, but this session resumes inside `fx.repo`.
      expect(savePendingRewind('child-wrong', {
        fromSessionId: 'parent-wrong',
        childSessionId: 'child-wrong',
        targetTurn: 1,
        tree: 'c'.repeat(40),
        currentTree,
        repoRoot: otherCanonical,
        // Freshly staged: a marker inside the 24h recovery window.
        createdAt: Date.now(),
      }).ok).toBe(true)

      const { connection } = bridge(fx.repo, twoTurnLog, 'child-unused')
      const controller = new SessionController(connection)
      await controller.resumeSession('child-wrong')

      // Nothing was restored and nothing was claimed: the marker survives for the
      // worktree it actually belongs to.
      expect(readFileSync(join(fx.repo, 'a.txt'), 'utf8')).toBe('three\n')
      expect(loadPendingRewind('child-wrong')).toMatchObject({ repoRoot: otherCanonical, tree: 'c'.repeat(40) })
      const notices = noticesOf(controller)
      expect(notices.some(text => text.startsWith('rewind recovery failed:'))).toBe(true)
      expect(notices.some(text => text.startsWith('Completed interrupted rewind'))).toBe(false)
    } finally {
      rmSync(other, { recursive: true, force: true })
      fx.restore()
    }
  })

  it('refuses a checkpoint whose recorded seq is past the end of the session log (CHECKPOINT_UNREPLAYABLE)', async () => {
    const fx = fixture('dsh-tui-unreplayable-seq-')
    try {
      const tree1 = (await gitTreeSnapshot(fx.repo)) ?? ''
      const { connection, calls } = bridge(fx.repo, twoTurnLog, 'child-seq')
      const controller = new SessionController(connection)
      const parent = controller.getSnapshot().sessionId
      ;(controller as unknown as { turnCount: number }).turnCount = 2
      // The log holds six events; the checkpoint claims it ended at seq 99.
      saveCheckpoint({ sessionId: parent, turn: 1, seq: 99, tree: tree1, createdAt: 1, repoRoot: fx.repo })
      writeFileSync(join(fx.repo, 'a.txt'), 'two\n', 'utf8')

      await expect(controller.rewindSession(1)).rejects.toThrow(/CHECKPOINT_UNREPLAYABLE/)
      // Refused before anything moves: no fork, no restore, no staged marker, same session.
      expect(calls.some(call => call[0] === 'session/fork')).toBe(false)
      expect(loadPendingRewind('child-seq')).toBeUndefined()
      expect(readFileSync(join(fx.repo, 'a.txt'), 'utf8')).toBe('two\n')
      expect(controller.getSnapshot().sessionId).toBe(parent)
    } finally {
      fx.restore()
    }
  })

  it('refuses a checkpoint that predates a compaction boundary (CHECKPOINT_UNREPLAYABLE)', async () => {
    for (const compactionType of ['compaction/end', 'compaction/summary'] as const) {
      const fx = fixture(`dsh-tui-unreplayable-${compactionType.replace('/', '-')}-`)
      try {
        const tree1 = (await gitTreeSnapshot(fx.repo)) ?? ''
        // Turn 1 ends at index 2; the history is summarized at index 3, before turn 2.
        const compactedLog = [
          { type: 'turn/start', time: 1000, data: { turn: 1 } },
          { type: 'user/message', time: 1001, data: { content: [{ type: 'text', text: 'first' }], source: { kind: 'user' } } },
          { type: 'turn/end', time: 2000, data: { reason: { kind: 'completed' } } },
          { type: compactionType, time: 2500, data: { compactionId: 'c1' } },
          { type: 'turn/start', time: 3000, data: { turn: 2 } },
          { type: 'user/message', time: 3001, data: { content: [{ type: 'text', text: 'second' }], source: { kind: 'user' } } },
          { type: 'turn/end', time: 4000, data: { reason: { kind: 'completed' } } },
        ]
        const { connection, calls } = bridge(fx.repo, compactedLog, 'child-compacted')
        const controller = new SessionController(connection)
        const parent = controller.getSnapshot().sessionId
        ;(controller as unknown as { turnCount: number }).turnCount = 2
        saveCheckpoint({ sessionId: parent, turn: 1, seq: 2, tree: tree1, createdAt: 1, repoRoot: fx.repo })
        writeFileSync(join(fx.repo, 'a.txt'), 'two\n', 'utf8')

        await expect(controller.rewindSession(1)).rejects.toThrow(/CHECKPOINT_UNREPLAYABLE.*predates a compaction boundary/)
        expect(calls.some(call => call[0] === 'session/fork')).toBe(false)
        expect(loadPendingRewind('child-compacted')).toBeUndefined()
        expect(readFileSync(join(fx.repo, 'a.txt'), 'utf8')).toBe('two\n')
        expect(controller.getSnapshot().sessionId).toBe(parent)
      } finally {
        fx.restore()
      }
    }
  })

  it('does not treat a failed or standalone error-free compaction as a boundary (RT-M3)', async () => {
    // `compaction/end` closes one attempt, and only an attempt that actually replaced
    // history is a boundary: `error` marks a failed attempt (nothing replaced), and a
    // standalone (`turn: null`) transaction between turns that wrote no `compaction/summary`
    // (a prune-only compaction) leaves every turn's surface as the checkpoint saw it.
    const turn1 = [
      { type: 'turn/start', time: 1000, data: { turn: 1 } },
      { type: 'user/message', time: 1001, data: { content: [{ type: 'text', text: 'first' }], source: { kind: 'user' } } },
      { type: 'turn/end', time: 2000, data: { reason: { kind: 'completed' } } },
    ]
    const turn2 = [
      { type: 'turn/start', time: 3000, data: { turn: 2 } },
      { type: 'user/message', time: 3001, data: { content: [{ type: 'text', text: 'second' }], source: { kind: 'user' } } },
      { type: 'turn/end', time: 4000, data: { reason: { kind: 'completed' } } },
    ]
    const nonBoundaries: Array<{ name: string; childId: string; event: Record<string, unknown> }> = [
      {
        name: 'failed',
        childId: 'child-rtm3-failed',
        // A compaction attempt that errored: `data.error` is truthy.
        event: { type: 'compaction/end', time: 2500, data: { compactionId: 'c1', turn: null, error: 'model timeout' } },
      },
      {
        name: 'standalone',
        childId: 'child-rtm3-standalone',
        // Error-free but standalone (`turn: null`) with no `compaction/summary` anywhere.
        event: { type: 'compaction/end', time: 2500, data: { compactionId: 'c1', turn: null } },
      },
    ]
    for (const { name, childId, event } of nonBoundaries) {
      const fx = fixture(`dsh-tui-rtm3-${name}-`)
      try {
        const tree1 = (await gitTreeSnapshot(fx.repo)) ?? ''
        const { connection, calls } = bridge(fx.repo, [...turn1, event, ...turn2], childId)
        const controller = new SessionController(connection)
        const parent = controller.getSnapshot().sessionId
        ;(controller as unknown as { turnCount: number }).turnCount = 2
        saveCheckpoint({ sessionId: parent, turn: 1, seq: 2, tree: tree1, createdAt: 1, repoRoot: fx.repo })
        writeFileSync(join(fx.repo, 'a.txt'), 'two\n', 'utf8')

        // The rewind goes through: the event was not a boundary, so the checkpoint is
        // still replayable and the tree is restored to turn 1's content.
        const info = await controller.rewindSession(1)
        expect(info).toMatchObject({ sessionId: childId, turn: 1, treeRestored: true })
        expect(calls.some(call => call[0] === 'session/fork')).toBe(true)
        expect(readFileSync(join(fx.repo, 'a.txt'), 'utf8')).toBe('one\n')
      } finally {
        fx.restore()
      }
    }

    // Control: a completed `compaction/summary` in the same log is still a boundary, even
    // when the standalone `compaction/end` that closes it carries `turn: null` — so the
    // passing cases above mean the failed/standalone attempts were skipped, not that the
    // guard stopped working.
    const control = fixture('dsh-tui-rtm3-control-')
    try {
      const tree1 = (await gitTreeSnapshot(control.repo)) ?? ''
      const events = [
        ...turn1,
        { type: 'compaction/summary', time: 2400, data: { compactionId: 'c1' } },
        { type: 'compaction/end', time: 2500, data: { compactionId: 'c1', turn: null } },
        ...turn2,
      ]
      const { connection, calls } = bridge(control.repo, events, 'child-rtm3-control')
      const controller = new SessionController(connection)
      const parent = controller.getSnapshot().sessionId
      ;(controller as unknown as { turnCount: number }).turnCount = 2
      saveCheckpoint({ sessionId: parent, turn: 1, seq: 2, tree: tree1, createdAt: 1, repoRoot: control.repo })
      writeFileSync(join(control.repo, 'a.txt'), 'two\n', 'utf8')

      await expect(controller.rewindSession(1)).rejects.toThrow(/CHECKPOINT_UNREPLAYABLE.*predates a compaction boundary/)
      expect(calls.some(call => call[0] === 'session/fork')).toBe(false)
      expect(readFileSync(join(control.repo, 'a.txt'), 'utf8')).toBe('two\n')
    } finally {
      control.restore()
    }
  })

  it('rewinds past a later prune-only compaction to a checkpoint captured after a summary compaction (R15)', async () => {
    // A summary compaction (`c3`) really did replace history; the checkpoint below was
    // captured after it. A later prune-only standalone attempt (`c4`, a `turn: null` end with
    // no summary of its own) replaced nothing, so it is not a boundary — the classification
    // is per attempt, not "did this log hold a summary anywhere" (Round-3 R15).
    const turn1 = [
      { type: 'turn/start', time: 1000, data: { turn: 1 } },
      { type: 'user/message', time: 1001, data: { content: [{ type: 'text', text: 'first' }], source: { kind: 'user' } } },
      { type: 'turn/end', time: 2000, data: { reason: { kind: 'completed' } } },
    ]
    const summaryCompaction = [
      { type: 'compaction/start', time: 2100, data: { compactionId: 'c3' } },
      { type: 'compaction/summary', time: 2200, data: { compactionId: 'c3' } },
      { type: 'compaction/end', time: 2300, data: { compactionId: 'c3', turn: null } },
    ]
    const turn2 = [
      { type: 'turn/start', time: 3000, data: { turn: 2 } },
      { type: 'user/message', time: 3001, data: { content: [{ type: 'text', text: 'second' }], source: { kind: 'user' } } },
      { type: 'turn/end', time: 4000, data: { reason: { kind: 'completed' } } },
    ]
    const pruneOnly = [
      { type: 'compaction/start', time: 4100, data: { compactionId: 'c4' } },
      { type: 'compaction/end', time: 4200, data: { compactionId: 'c4', turn: null } },
    ]
    const turn3 = [
      { type: 'turn/start', time: 5000, data: { turn: 3 } },
      { type: 'user/message', time: 5001, data: { content: [{ type: 'text', text: 'third' }], source: { kind: 'user' } } },
      { type: 'turn/end', time: 6000, data: { reason: { kind: 'completed' } } },
    ]
    const events = [...turn1, ...summaryCompaction, ...turn2, ...pruneOnly, ...turn3]

    // Control: turn 1 sits BEFORE the summary compaction, so its checkpoint still predates a
    // real boundary (the summary at index 4) and is refused.
    const before = fixture('dsh-tui-r15-before-')
    try {
      const tree1 = (await gitTreeSnapshot(before.repo)) ?? ''
      const { connection, calls } = bridge(before.repo, events, 'child-r15-before')
      const controller = new SessionController(connection)
      const parent = controller.getSnapshot().sessionId
      ;(controller as unknown as { turnCount: number }).turnCount = 3
      saveCheckpoint({ sessionId: parent, turn: 1, seq: 2, tree: tree1, createdAt: 1, repoRoot: before.repo })
      writeFileSync(join(before.repo, 'a.txt'), 'two\n', 'utf8')

      // `turnCount` is 3: `/rewind 2` cuts at turn 1, whose checkpoint predates the summary.
      await expect(controller.rewindSession(2)).rejects.toThrow(/CHECKPOINT_UNREPLAYABLE.*predates a compaction boundary/)
      expect(calls.some(call => call[0] === 'session/fork')).toBe(false)
      expect(readFileSync(join(before.repo, 'a.txt'), 'utf8')).toBe('two\n')
    } finally {
      before.restore()
    }

    // Turn 2 sits after the summary compaction and before the prune-only attempt: the
    // checkpoint is replayable and the rewind restores its tree.
    const after = fixture('dsh-tui-r15-after-')
    try {
      const tree2 = (await gitTreeSnapshot(after.repo)) ?? ''
      const { connection, calls } = bridge(after.repo, events, 'child-r15-after')
      const controller = new SessionController(connection)
      const parent = controller.getSnapshot().sessionId
      ;(controller as unknown as { turnCount: number }).turnCount = 3
      saveCheckpoint({ sessionId: parent, turn: 2, seq: 8, tree: tree2, createdAt: 1, repoRoot: after.repo })
      writeFileSync(join(after.repo, 'a.txt'), 'three\n', 'utf8')

      // `/rewind 1` cuts at turn 2: the checkpoint sits after the real compaction and before
      // the prune-only attempt, so it is replayable.
      const info = await controller.rewindSession(1)
      expect(info).toMatchObject({ sessionId: 'child-r15-after', turn: 2, treeRestored: true })
      expect(calls.some(call => call[0] === 'session/fork')).toBe(true)
      expect(readFileSync(join(after.repo, 'a.txt'), 'utf8')).toBe('one\n')
    } finally {
      after.restore()
    }
  })
})

describe('rewind & checkpoint data-loss guards (review S05, S06, S07)', () => {
  /** A git repository at `a.txt = one` plus an isolated checkpoint state dir. */
  function fixture(prefix: string): { repo: string; restore: () => void } {
    const repo = mkdtempSync(join(tmpdir(), `${prefix}repo-`))
    const state = mkdtempSync(join(tmpdir(), `${prefix}state-`))
    execFileSync('git', ['-C', repo, 'init', '-q'])
    execFileSync('git', ['-C', repo, 'config', 'user.email', 'test@example.invalid'])
    execFileSync('git', ['-C', repo, 'config', 'user.name', 'Test'])
    writeFileSync(join(repo, 'a.txt'), 'one\n', 'utf8')
    execFileSync('git', ['-C', repo, 'add', '-A'])
    execFileSync('git', ['-C', repo, 'commit', '-qm', 'init'])
    const previousState = process.env.XDG_STATE_HOME
    process.env.XDG_STATE_HOME = join(state, 'state')
    return {
      repo,
      restore: () => {
        if (previousState === undefined) delete process.env.XDG_STATE_HOME
        else process.env.XDG_STATE_HOME = previousState
        rmSync(repo, { recursive: true, force: true })
        rmSync(state, { recursive: true, force: true })
      },
    }
  }

  const noticesOf = (controller: SessionController): string[] => controller.getSnapshot().items
    .filter((item): item is Extract<typeof item, { kind: 'notice' }> => item.kind === 'notice')
    .map(item => item.text)

  /** Every checkpoint pin ref in `repo`: `refname objectname` lines. */
  const pinsOf = (repo: string): string[] => {
    const listed = execFileSync('git', ['-C', repo, 'for-each-ref', '--format=%(refname) %(objectname)', 'refs/dsh-tui/checkpoints/'], { encoding: 'utf8' }).trim()
    return listed.length === 0 ? [] : listed.split('\n')
  }

  /** Poll until `ready` holds, so a background capture's outcome can be observed. */
  const until = async (ready: () => boolean, label: string): Promise<void> => {
    const deadline = Date.now() + 10_000
    while (Date.now() < deadline && !ready()) await new Promise(resolve => { setTimeout(resolve, 10) })
    expect(ready(), `timed out waiting for ${label}`).toBe(true)
  }

  it('keeps the only saved undo swap destination, and prints no "Restored", when /rewind 0 is refused (S05)', async () => {
    const fx = fixture('dsh-tui-s05-')
    try {
      // The pre-rewind undo tree the checkpoint's `rewind` points at: `.env` is tracked.
      writeFileSync(join(fx.repo, '.env'), 'SECRET=one\n', 'utf8')
      execFileSync('git', ['-C', fx.repo, 'add', '-A'])
      execFileSync('git', ['-C', fx.repo, 'commit', '-qm', 'track env'])
      const undoTree = (await gitTreeSnapshot(fx.repo)) ?? ''

      // The state the session holds now: `.env` untracked, ignored and edited by hand, so
      // no snapshot can hold those bytes. Restoring the undo tree would overwrite them.
      execFileSync('git', ['-C', fx.repo, 'rm', '-q', '--cached', '.env'])
      writeFileSync(join(fx.repo, '.gitignore'), '.env\n', 'utf8')
      writeFileSync(join(fx.repo, '.env'), 'SECRET=edited by hand\n', 'utf8')
      const checkpointTree = (await gitTreeSnapshot(fx.repo)) ?? ''

      const { connection } = fakeConnection()
      ;(connection.target as unknown as { cwd: string }).cwd = fx.repo
      const controller = new SessionController(connection)
      const sessionId = controller.getSnapshot().sessionId
      ;(controller as unknown as { turnCount: number }).turnCount = 1
      saveCheckpoint({ sessionId, turn: 1, tree: checkpointTree, createdAt: 1, repoRoot: fx.repo })
      expect(saveRewindState(sessionId, 1, undoTree, undefined, () => 4242, fx.repo).ok).toBe(true)

      const info = await controller.rewindSession(0)
      expect(info).toMatchObject({ turnsBack: 0, turn: 1, treeRestored: false })
      // Nothing on disk changed: the ignored hand edit still holds its bytes.
      expect(readFileSync(join(fx.repo, '.env'), 'utf8')).toBe('SECRET=edited by hand\n')
      // The transcript reports the refusal and never announces a restore that did not run.
      const notices = noticesOf(controller)
      expect(notices.some(text => text.startsWith('Restored '))).toBe(false)
      expect(notices.some(text => text.startsWith('rewind: the working tree was not restored'))).toBe(true)
      // The only saved undo swap destination is untouched — not replaced by the snapshot.
      const entry = loadCheckpoints(sessionId).find(item => item.turn === 1)
      expect(entry?.rewind).toMatchObject({ tree: undoTree, createdAt: 4242 })
      expect(entry?.tree).toBe(checkpointTree)
    } finally {
      fx.restore()
    }
  })

  it('leaves no undo record behind when the first /rewind 0 is refused, so a retry restores the checkpoint (M02)', async () => {
    const fx = fixture('dsh-tui-m02-')
    try {
      // The checkpoint holds `a.txt` as an untracked-but-visible file (its content at
      // turn 1), which is what a capture of a state holding `a.txt` records.
      execFileSync('git', ['-C', fx.repo, 'rm', '-q', '--cached', 'a.txt'])
      const checkpointTree = (await gitTreeSnapshot(fx.repo)) ?? ''
      // A later hand edit, hidden from captures by `.git/info/exclude`: the snapshot a
      // refusal records therefore does not contain `a.txt` at all.
      writeFileSync(join(fx.repo, '.git', 'info', 'exclude'), 'a.txt\n', 'utf8')
      writeFileSync(join(fx.repo, 'a.txt'), 'edited by hand\n', 'utf8')

      const { connection } = fakeConnection()
      ;(connection.target as unknown as { cwd: string }).cwd = fx.repo
      const controller = new SessionController(connection)
      const sessionId = controller.getSnapshot().sessionId
      ;(controller as unknown as { turnCount: number }).turnCount = 1
      saveCheckpoint({ sessionId, turn: 1, tree: checkpointTree, createdAt: 1, repoRoot: fx.repo })

      // First attempt: refused, because the ignored hand edit is in no checkpoint.
      const first = await controller.rewindSession(0)
      expect(first).toMatchObject({ turnsBack: 0, turn: 1, treeRestored: false })
      expect(readFileSync(join(fx.repo, 'a.txt'), 'utf8')).toBe('edited by hand\n')
      // The refusal changed nothing, so it left no swap record behind either: had the
      // snapshot stayed in the `rewind` field, the retry below would restore *that* (an
      // empty tree, since `a.txt` was ignored) instead of the checkpoint.
      const refused = loadCheckpoints(sessionId).find(item => item.turn === 1)
      expect(refused?.rewind).toBeUndefined()
      expect(refused?.tree).toBe(checkpointTree)

      // Move the obstruction aside and retry: the checkpoint's own tree comes back.
      writeFileSync(join(fx.repo, '.git', 'info', 'exclude'), '', 'utf8')
      const retry = await controller.rewindSession(0)
      expect(retry).toMatchObject({ turnsBack: 0, turn: 1, treeRestored: true, restoredFiles: 1 })
      expect(readFileSync(join(fx.repo, 'a.txt'), 'utf8')).toBe('one\n')
      // A restore that finished releases the pin it held for its target tree.
      const pins = pinsOf(fx.repo)
      expect(pins.some(line => line.startsWith(`${checkpointPinRef(sessionId, 'restore-target')} `))).toBe(false)
    } finally {
      fx.restore()
    }
  })

  it('keeps the swap record and both pins when a /rewind 0 stops after writing (H01)', async () => {
    const fx = fixture('dsh-tui-h01-')
    try {
      const checkpointTree = (await gitTreeSnapshot(fx.repo)) ?? ''
      writeFileSync(join(fx.repo, 'a.txt'), 'edited\n', 'utf8')

      const { connection } = fakeConnection()
      ;(connection.target as unknown as { cwd: string }).cwd = fx.repo
      const controller = new SessionController(connection)
      const sessionId = controller.getSnapshot().sessionId
      ;(controller as unknown as { turnCount: number }).turnCount = 1
      saveCheckpoint({ sessionId, turn: 1, tree: checkpointTree, createdAt: 1, repoRoot: fx.repo })

      // A restore that stopped after writing one file: it already changed the working
      // tree, so rolling the swap record back would drop the only reference to the state
      // it displaced (re-audit H01).
      vi.spyOn(checkpointState, 'restoreGitTree').mockResolvedValueOnce({
        ok: false, restored: 1, removed: 0, error: 'git checkout-index failed', wroteFiles: true,
      })
      const info = await controller.rewindSession(0)
      expect(info).toMatchObject({ turnsBack: 0, turn: 1, treeRestored: false })
      const entry = loadCheckpoints(sessionId).find(item => item.turn === 1)
      // The pre-restore snapshot stays recorded as the undo state …
      const snapshotTree = entry?.rewind?.tree
      expect(typeof snapshotTree).toBe('string')
      expect(snapshotTree).not.toBe(checkpointTree)
      expect(entry?.rewind?.createdAt).toBeGreaterThan(1)
      // … and both swap trees are pinned: the snapshot as the entry's undo tree, the
      // restore target under a durable unique recovery ref — never the temporary
      // `restore-target` key the next `/rewind 0` would claim (Round-3 R05).
      const pins = pinsOf(fx.repo)
      expect(pins).toContain(`${checkpointPinRef(sessionId, 'turn-1-rewind')} ${snapshotTree as string}`)
      const recovery = pins
        .map(line => line.split(' '))
        .filter(([ref]) => ref.startsWith(checkpointPinRef(sessionId, 'recovery-')))
      const recoveryRef = recovery.find(([, tree]) => tree === checkpointTree)?.[0] ?? ''
      expect(recoveryRef.startsWith(`${checkpointPinRef(sessionId, 'recovery-')}`)).toBe(true)
      expect(pins.some(line => line.startsWith(`${checkpointPinRef(sessionId, 'restore-target')} `))).toBe(false)
      expect(pins.some(line => line.startsWith(`${checkpointPinRef(sessionId, 'restore-snapshot')} `))).toBe(false)
      // The transcript names the partial restore and where the displaced state went.
      const notices = noticesOf(controller)
      expect(notices.some(text => text.startsWith('rewind: the working tree was only partly restored'))).toBe(true)
      expect(notices.some(text => text.includes(recoveryRef))).toBe(true)
      expect(notices.some(text => text.startsWith('Restored '))).toBe(false)
    } finally {
      vi.restoreAllMocks()
      fx.restore()
    }
  })

  it('keeps a partial-restore recovery ref through the next /rewind 0 and git gc --prune=now (R05)', async () => {
    const fx = fixture('dsh-tui-r05-')
    try {
      // Turn 1's checkpoint is the committed state; the tree a `/rewind 0` will restore is
      // the undo swap an earlier `/rewind` recorded — a state holding `f/item` with unique
      // bytes — and it survives this operation only through its own pin.
      const checkpointTree = (await gitTreeSnapshot(fx.repo)) ?? ''
      mkdirSync(join(fx.repo, 'f'))
      writeFileSync(join(fx.repo, 'f', 'item'), 'user data\n', 'utf8')
      const undoTree = (await gitTreeSnapshot(fx.repo)) ?? ''
      expect(undoTree).not.toBe('')
      expect(undoTree).not.toBe(checkpointTree)

      const { connection } = fakeConnection()
      ;(connection.target as unknown as { cwd: string }).cwd = fx.repo
      const controller = new SessionController(connection)
      const sessionId = controller.getSnapshot().sessionId
      ;(controller as unknown as { turnCount: number }).turnCount = 1
      saveCheckpoint({ sessionId, turn: 1, tree: checkpointTree, createdAt: 1, repoRoot: fx.repo })
      expect(saveRewindState(sessionId, 1, undoTree, undefined, () => 4242, fx.repo).ok).toBe(true)

      // The state the failed restore displaces: `f/item` recreated, `a.txt` edited, and a
      // file the target tree does not hold so the restore has a removal candidate to check.
      writeFileSync(join(fx.repo, 'a.txt'), 'two\n', 'utf8')
      writeFileSync(join(fx.repo, 'f', 'item'), 'recreated\n', 'utf8')
      writeFileSync(join(fx.repo, 'later.txt'), 'made after the checkpoint\n', 'utf8')
      // The review's reproduction: a read-only `f` (`0555`) makes `checkout-index` fail on
      // `f/item` after it already wrote `a.txt`. A root process bypasses directory
      // permissions, so there the same post-checkout failure is produced through a
      // `core.excludesFile` that is a directory once the checkout has run.
      chmodSync(join(fx.repo, 'f'), 0o555)
      let modeBlocksWrites = true
      try {
        writeFileSync(join(fx.repo, 'f', 'probe.txt'), 'x')
        rmSync(join(fx.repo, 'f', 'probe.txt'), { force: true })
        modeBlocksWrites = false
      } catch {
        modeBlocksWrites = true
      }
      if (!modeBlocksWrites) {
        // Root: no mode blocks the write, so the restore point's checkout is made to
        // succeed and the ignore check that follows it to fail. `core.excludesFile` names
        // `f`, which is absent while the pre-restore snapshot is taken (a missing excludes
        // file is empty to git) and is a directory once the checkout has restored `f/item`.
        rmSync(join(fx.repo, 'f'), { recursive: true, force: true })
        execFileSync('git', ['-C', fx.repo, 'config', 'core.excludesFile', join(fx.repo, 'f')])
      }

      const first = await controller.rewindSession(0)
      expect(first).toMatchObject({ turnsBack: 0, turn: 1, treeRestored: false })
      const partialNotice = noticesOf(controller).find(text => text.startsWith('rewind: the working tree was only partly restored'))
      expect(partialNotice).toBeDefined()
      // The notice names a durable recovery ref of this session — not the temporary
      // `restore-target` key the next `/rewind 0` would claim and then delete.
      const recoveryRef = partialNotice?.match(/refs\/dsh-tui\/checkpoints\/\S+/)?.[0] ?? ''
      expect(recoveryRef.startsWith(checkpointPinRef(sessionId, 'recovery-'))).toBe(true)
      const pins = pinsOf(fx.repo)
      expect(pins).toContain(`${recoveryRef} ${undoTree}`)
      expect(pins).toContain(`${checkpointPinRef(sessionId, 'turn-1-rewind')} ${(loadCheckpoints(sessionId).find(item => item.turn === 1)?.rewind?.tree) as string}`)
      expect(pins.some(line => line.startsWith(`${checkpointPinRef(sessionId, 'restore-target')} `))).toBe(false)
      expect(pins.some(line => line.startsWith(`${checkpointPinRef(sessionId, 'restore-snapshot')} `))).toBe(false)

      // Clear the obstruction and follow the advice: `/rewind 0` restores the displaced
      // state. That attempt takes the temporary `restore-target` pin again — and must not
      // take the recovery reference with it.
      chmodSync(join(fx.repo, 'f'), 0o755)
      if (!modeBlocksWrites) execFileSync('git', ['-C', fx.repo, 'config', '--unset', 'core.excludesFile'])
      const second = await controller.rewindSession(0)
      expect(second).toMatchObject({ turnsBack: 0, turn: 1, treeRestored: true })
      expect(readFileSync(join(fx.repo, 'a.txt'), 'utf8')).toBe('two\n')
      const afterRetry = pinsOf(fx.repo)
      expect(afterRetry.some(line => line.startsWith(`${checkpointPinRef(sessionId, 'restore-target')} `))).toBe(false)
      expect(afterRetry).toContain(`${recoveryRef} ${undoTree}`)
      // The recovery reference is the only owner of the target tree: no store field and no
      // other pin names it (the swap record now holds the state the failed attempt saved).
      expect(afterRetry.filter(line => line.split(' ')[1] === undoTree)).toEqual([`${recoveryRef} ${undoTree}`])

      // Aggressive maintenance: the target tree and its unique blob stay reachable only
      // because the recovery reference still points at the tree.
      execFileSync('git', ['-C', fx.repo, 'gc', '--prune=now', '--quiet'])
      const catFile = (spec: string): boolean => {
        try {
          execFileSync('git', ['-C', fx.repo, 'cat-file', '-e', spec], { stdio: 'pipe' })
          return true
        } catch {
          return false
        }
      }
      expect(catFile(`${undoTree}^{tree}`)).toBe(true)
      const blobId = execFileSync('git', ['-C', fx.repo, 'rev-parse', `${undoTree}:f/item`], { encoding: 'utf8' }).trim()
      expect(execFileSync('git', ['-C', fx.repo, 'cat-file', '-p', blobId], { encoding: 'utf8' })).toBe('user data\n')
      // Control: the reference really is the only owner of that tree.
      execFileSync('git', ['-C', fx.repo, 'update-ref', '-d', recoveryRef])
      execFileSync('git', ['-C', fx.repo, 'gc', '--prune=now', '--quiet'])
      expect(catFile(`${undoTree}^{tree}`)).toBe(false)
    } finally {
      vi.restoreAllMocks()
      fx.restore()
    }
  })

  it('retires a partial-restore recovery ref once that tree is restored (R05)', async () => {
    const fx = fixture('dsh-tui-r05-retire-')
    try {
      const checkpointTree = (await gitTreeSnapshot(fx.repo)) ?? ''
      writeFileSync(join(fx.repo, 'b.txt'), 'unique bytes\n', 'utf8')
      const undoTree = (await gitTreeSnapshot(fx.repo)) ?? ''
      writeFileSync(join(fx.repo, 'a.txt'), 'two\n', 'utf8')
      writeFileSync(join(fx.repo, 'b.txt'), 'replaced\n', 'utf8')

      const { connection } = fakeConnection()
      ;(connection.target as unknown as { cwd: string }).cwd = fx.repo
      const controller = new SessionController(connection)
      const sessionId = controller.getSnapshot().sessionId
      ;(controller as unknown as { turnCount: number }).turnCount = 1
      saveCheckpoint({ sessionId, turn: 1, tree: checkpointTree, createdAt: 1, repoRoot: fx.repo })
      expect(saveRewindState(sessionId, 1, undoTree, undefined, () => 4242, fx.repo).ok).toBe(true)

      // A restore that stopped after writing leaves the target tree under a recovery ref.
      vi.spyOn(checkpointState, 'restoreGitTree').mockResolvedValueOnce({
        ok: false, restored: 1, removed: 0, error: 'git checkout-index failed', wroteFiles: true,
      })
      await controller.rewindSession(0)
      const recoveryOf = (): string[] => pinsOf(fx.repo)
        .filter(line => line.startsWith(`${checkpointPinRef(sessionId, 'recovery-')}`))
      expect(recoveryOf()).toContain(`${recoveryOf()[0]?.split(' ')[0]} ${undoTree}`)

      // Point the swap back at that same tree and restore it for real: the tree is
      // resolved, so the reference it needed is retired.
      expect(saveRewindState(sessionId, 1, undoTree, undefined, () => 4343, fx.repo).ok).toBe(true)
      const retry = await controller.rewindSession(0)
      expect(retry).toMatchObject({ turnsBack: 0, turn: 1, treeRestored: true })
      expect(readFileSync(join(fx.repo, 'b.txt'), 'utf8')).toBe('unique bytes\n')
      expect(recoveryOf()).toEqual([])
    } finally {
      vi.restoreAllMocks()
      fx.restore()
    }
  })

  it('refuses the /rewind 0 before moving the swap record when a swap pin cannot be written (R05)', async () => {
    const fx = fixture('dsh-tui-r05-pin-')
    try {
      const checkpointTree = (await gitTreeSnapshot(fx.repo)) ?? ''
      writeFileSync(join(fx.repo, 'a.txt'), 'two\n', 'utf8')
      const { connection } = fakeConnection()
      ;(connection.target as unknown as { cwd: string }).cwd = fx.repo
      const controller = new SessionController(connection)
      const sessionId = controller.getSnapshot().sessionId
      ;(controller as unknown as { turnCount: number }).turnCount = 1
      saveCheckpoint({ sessionId, turn: 1, tree: checkpointTree, createdAt: 1, repoRoot: fx.repo })

      // The snapshot pin the swap record depends on cannot be written: the restore refuses
      // before `saveRewindState` moves the entry's undo state, so nothing is displaced and
      // the working tree is untouched.
      const pin = checkpointState.pinCheckpointTree
      vi.spyOn(checkpointState, 'pinCheckpointTree').mockImplementation((root, sid, key, tree, env) =>
        key === 'restore-snapshot' ? { ok: false, error: 'refused by test' } : pin(root, sid, key, tree, env))
      await expect(controller.rewindSession(0)).rejects.toThrow(/could not pin both trees this rewind swaps/)
      expect(readFileSync(join(fx.repo, 'a.txt'), 'utf8')).toBe('two\n')
      const entry = loadCheckpoints(sessionId).find(item => item.turn === 1)
      expect(entry?.rewind).toBeUndefined()
      expect(entry?.tree).toBe(checkpointTree)
      const pins = pinsOf(fx.repo)
      expect(pins.some(line => line.startsWith(`${checkpointPinRef(sessionId, 'restore-target')} `))).toBe(false)
      expect(pins.some(line => line.startsWith(`${checkpointPinRef(sessionId, 'restore-snapshot')} `))).toBe(false)
    } finally {
      vi.restoreAllMocks()
      fx.restore()
    }
  })

  it('verifies the recovery ref before the swap and keeps the advertised ref alive (T06)', async () => {
    const fx = fixture('dsh-tui-t06-')
    try {
      // Turn 1's checkpoint is the committed state; the tree a `/rewind 0` restores is the
      // undo swap an earlier `/rewind` recorded — holding `f/item` with unique bytes.
      const checkpointTree = (await gitTreeSnapshot(fx.repo)) ?? ''
      mkdirSync(join(fx.repo, 'f'))
      writeFileSync(join(fx.repo, 'f', 'item'), 'user data\n', 'utf8')
      const undoTree = (await gitTreeSnapshot(fx.repo)) ?? ''
      expect(undoTree).not.toBe('')
      expect(undoTree).not.toBe(checkpointTree)

      const { connection } = fakeConnection()
      ;(connection.target as unknown as { cwd: string }).cwd = fx.repo
      const controller = new SessionController(connection)
      const sessionId = controller.getSnapshot().sessionId
      ;(controller as unknown as { turnCount: number }).turnCount = 1
      saveCheckpoint({ sessionId, turn: 1, tree: checkpointTree, createdAt: 1, repoRoot: fx.repo })
      expect(saveRewindState(sessionId, 1, undoTree, undefined, () => 4242, fx.repo).ok).toBe(true)
      expect(pinsOf(fx.repo)).toContain(`${checkpointPinRef(sessionId, 'turn-1-rewind')} ${undoTree}`)

      // The live state this attempt displaces.
      writeFileSync(join(fx.repo, 'a.txt'), 'two\n', 'utf8')
      writeFileSync(join(fx.repo, 'f', 'item'), 'recreated\n', 'utf8')

      // The recovery reference cannot be created. The old flow created it only after a
      // partial restore, fell back to the temporary `restore-target` key and unpinned that
      // key in the same step — advertising a ref that did not exist while `git gc` pruned
      // the tree it claimed to keep. Now the swap refuses before moving anything (T06).
      vi.spyOn(checkpointState, 'pinRecoveryTree').mockImplementation(() => ({ ok: false, error: 'refused by test' }))
      await expect(controller.rewindSession(0)).rejects.toThrow(/could not pin the tree this rewind restores for recovery/)
      // Nothing moved: working tree, swap record and every ref it names are intact.
      expect(readFileSync(join(fx.repo, 'a.txt'), 'utf8')).toBe('two\n')
      expect(readFileSync(join(fx.repo, 'f', 'item'), 'utf8')).toBe('recreated\n')
      expect(loadCheckpoints(sessionId).find(item => item.turn === 1)?.rewind?.tree).toBe(undoTree)
      const refusedPins = pinsOf(fx.repo)
      expect(refusedPins).toContain(`${checkpointPinRef(sessionId, 'turn-1-rewind')} ${undoTree}`)
      expect(refusedPins.some(line => line.startsWith(`${checkpointPinRef(sessionId, 'restore-target')} `))).toBe(false)
      expect(refusedPins.some(line => line.startsWith(`${checkpointPinRef(sessionId, 'restore-snapshot')} `))).toBe(false)
      expect(refusedPins.some(line => line.startsWith(checkpointPinRef(sessionId, 'recovery-')))).toBe(false)

      // A pin that reports success without writing anything is caught by the read-back and
      // refuses the same way: no unverified ref is ever advertised.
      vi.restoreAllMocks()
      vi.spyOn(checkpointState, 'pinRecoveryTree').mockImplementation(() => ({
        ok: true, key: 'recovery-unverified', ref: checkpointPinRef(sessionId, 'recovery-unverified'),
      }))
      await expect(controller.rewindSession(0)).rejects.toThrow(/could not pin the tree this rewind restores for recovery/)
      expect(pinsOf(fx.repo).some(line => line.startsWith(checkpointPinRef(sessionId, 'recovery-')))).toBe(false)
      vi.restoreAllMocks()

      // With pinning working again the recovery reference already exists when the checkout
      // starts: a restore that stops after writing keeps exactly that verified ref, and the
      // notice names it.
      const pinsAtCheckout: string[] = []
      vi.spyOn(checkpointState, 'restoreGitTree').mockImplementationOnce(async () => {
        pinsAtCheckout.push(...pinsOf(fx.repo).filter(line => line.endsWith(` ${undoTree}`)))
        return { ok: false as const, restored: 1, removed: 0, error: 'git checkout-index failed', wroteFiles: true }
      })
      const partial = await controller.rewindSession(0)
      expect(partial).toMatchObject({ turnsBack: 0, turn: 1, treeRestored: false })
      expect(pinsAtCheckout.some(line => line.startsWith(checkpointPinRef(sessionId, 'recovery-')))).toBe(true)
      const partialNotice = noticesOf(controller).find(text => text.startsWith('rewind: the working tree was only partly restored'))
      const recoveryRef = partialNotice?.match(/refs\/dsh-tui\/checkpoints\/\S+/)?.[0] ?? ''
      expect(recoveryRef.startsWith(checkpointPinRef(sessionId, 'recovery-'))).toBe(true)
      const afterPartial = pinsOf(fx.repo)
      expect(afterPartial).toContain(`${recoveryRef} ${undoTree}`)
      // The advertised reference is the only owner of the target tree from here on.
      expect(afterPartial.filter(line => line.split(' ')[1] === undoTree)).toEqual([`${recoveryRef} ${undoTree}`])

      // Aggressive maintenance: the advertised ref really keeps the tree and its unique blob.
      execFileSync('git', ['-C', fx.repo, 'gc', '--prune=now', '--quiet'])
      const catFile = (spec: string): boolean => {
        try {
          execFileSync('git', ['-C', fx.repo, 'cat-file', '-e', spec], { stdio: 'pipe' })
          return true
        } catch {
          return false
        }
      }
      expect(catFile(`${undoTree}^{tree}`)).toBe(true)
      const blobId = execFileSync('git', ['-C', fx.repo, 'rev-parse', `${undoTree}:f/item`], { encoding: 'utf8' }).trim()
      expect(execFileSync('git', ['-C', fx.repo, 'cat-file', '-p', blobId], { encoding: 'utf8' })).toBe('user data\n')
    } finally {
      vi.restoreAllMocks()
      fx.restore()
    }
  })

  it('waits for the predecessor turn\'s checkpoint capture before admitting the next prompt (S06)', async () => {
    const fx = fixture('dsh-tui-s06-')
    const realCapture = checkpointState.captureTurnCheckpoint
    let release: () => void = () => {}
    const gate = new Promise<void>((resolve) => { release = resolve })
    const started: number[] = []
    const spy = vi.spyOn(checkpointState, 'captureTurnCheckpoint').mockImplementation(async (input) => {
      started.push(input.turn)
      await gate
      return await realCapture(input)
    })
    try {
      writeFileSync(join(fx.repo, 'f.txt'), 'third\n', 'utf8')
      const queries: Array<{ sessionId: string }> = []
      const { connection, notify } = fakeConnection({
        'session/query': (params: any) => {
          queries.push(params)
          // The queued turn mutates the tracked file the moment its prompt is admitted.
          if (queries.length === 1) writeFileSync(join(fx.repo, 'f.txt'), 'fourth\n', 'utf8')
          return {}
        },
        'session/working-directory/get': () => ({ cwd: fx.repo }),
        'session/set-config': () => ({ selection: { provider: 'flare', model: 'local-model' } }),
      })
      ;(connection.target as unknown as { cwd: string }).cwd = fx.repo
      const controller = new SessionController(connection)
      const sessionId = controller.getSnapshot().sessionId
      ;(controller as unknown as { turnCount: number }).turnCount = 3

      // Turn 3 ends with `f=third`; a follow-up is already queued behind it.
      expect(controller.enqueuePrompt('make fourth')).toBe(true)
      notify('session.event', { sessionId, event: { type: 'turn/end', seq: 5, data: { reason: { kind: 'completed' } } } })
      notify('session.status', { sessionId, status: 'idle' })
      // Let the queue drain run as far as it can while the capture is still gated: with
      // prompt admission ungated, turn 4's query would go out now (writing `fourth` before
      // the capture snapshots the tree).
      for (let i = 0; i < 50; i += 1) await new Promise(resolve => { setImmediate(resolve) })
      expect(started).toEqual([4])
      expect(queries).toEqual([])

      release()
      await until(() => queries.length >= 1, 'the drained prompt to reach dsh')
      const checkpoint = loadCheckpoints(sessionId).find(entry => entry.turn === 4)
      expect(checkpoint).toBeDefined()
      // Turn 3's tree holds the file as it stood when the turn ended — never `fourth`.
      expect(execFileSync('git', ['-C', fx.repo, 'show', `${checkpoint?.tree ?? ''}:f.txt`], { encoding: 'utf8' }))
        .toBe('third\n')
      // The admission did mutate the file — after the capture had settled.
      expect(readFileSync(join(fx.repo, 'f.txt'), 'utf8')).toBe('fourth\n')
    } finally {
      spy.mockRestore()
      fx.restore()
    }
  }, 30_000)

  it('never dispatches a prompt that was cancelled while it waited for the capture (H03)', async () => {
    const fx = fixture('dsh-tui-h03-')
    const realCapture = checkpointState.captureTurnCheckpoint
    let release: () => void = () => {}
    const gate = new Promise<void>((resolve) => { release = resolve })
    const started: number[] = []
    const spy = vi.spyOn(checkpointState, 'captureTurnCheckpoint').mockImplementation(async (input) => {
      started.push(input.turn)
      await gate
      return await realCapture(input)
    })
    const flushAll = async (): Promise<void> => {
      for (let i = 0; i < 20; i += 1) await new Promise(resolve => { setImmediate(resolve) })
    }
    try {
      writeFileSync(join(fx.repo, 'f.txt'), 'third\n', 'utf8')
      const { connection, notify, calls } = fakeConnection({
        'session/working-directory/get': () => ({ cwd: fx.repo }),
        'session/set-config': () => ({ selection: { provider: 'flare', model: 'local-model' } }),
      })
      ;(connection.target as unknown as { cwd: string }).cwd = fx.repo
      const controller = new SessionController(connection)
      const sessionId = controller.getSnapshot().sessionId
      ;(controller as unknown as { turnCount: number }).turnCount = 3

      // Turn 3 ends with `f=third`; two follow-ups are queued behind it.
      expect(controller.enqueuePrompt('make fourth')).toBe(true)
      expect(controller.enqueuePrompt('make fifth')).toBe(true)
      notify('session.event', { sessionId, event: { type: 'turn/end', seq: 5, data: { reason: { kind: 'completed' } } } })
      notify('session.status', { sessionId, status: 'idle' })
      // The drain admits `make fourth` and parks there: busy, no query out, waiting for
      // turn 4's capture.
      await until(() => controller.getSnapshot().inFlight, 'the drained prompt to park on the capture')
      expect(started).toEqual([4])
      expect(calls.filter(call => call[0] === 'session/query')).toEqual([])

      // The user cancels while the prompt is parked: the cancel goes out on its own.
      const dispatched = (): string[] => calls
        .map(call => call[0])
        .filter(method => method === 'session/query' || method === 'session/steer')
      await controller.cancel()
      expect(calls.some(call => call[0] === 'session/cancel')).toBe(true)

      release()
      await until(
        () => started.length === 1 && !controller.getSnapshot().inFlight,
        'the cancelled admission to settle busy state',
      )
      await flushAll()

      // The cancelled prompt never reached dsh, and the tree still holds turn 3's state.
      expect(dispatched()).toEqual([])
      expect(readFileSync(join(fx.repo, 'f.txt'), 'utf8')).toBe('third\n')
      // Busy state is settled and the follow-up behind it is parked, not fired onto the
      // cancelled turn.
      expect(controller.getSnapshot().inFlight).toBe(false)
      expect(controller.getSnapshot().queuedPrompts).toEqual(['make fifth'])
      notify('session.status', { sessionId, status: 'idle' })
      await flushAll()
      expect(dispatched()).toEqual([])
      expect(controller.getSnapshot().queuedPrompts).toEqual(['make fifth'])
      // Its label was dropped with the admission: the next turn is labelled by its own prompt.
      expect((controller as unknown as { pendingTurnPrompt: string | undefined }).pendingTurnPrompt).toBeUndefined()
    } finally {
      spy.mockRestore()
      fx.restore()
    }
  }, 30_000)

  it('removes the echo of a prompt cancelled before it reached dsh and clears stopping (R21)', async () => {
    const fx = fixture('dsh-tui-r21-')
    const realCapture = checkpointState.captureTurnCheckpoint
    let release: () => void = () => {}
    const gate = new Promise<void>((resolve) => { release = resolve })
    const started: number[] = []
    const spy = vi.spyOn(checkpointState, 'captureTurnCheckpoint').mockImplementation(async (input) => {
      started.push(input.turn)
      await gate
      return await realCapture(input)
    })
    const flushAll = async (): Promise<void> => {
      for (let i = 0; i < 20; i += 1) await new Promise(resolve => { setImmediate(resolve) })
    }
    try {
      writeFileSync(join(fx.repo, 'f.txt'), 'third\n', 'utf8')
      const { connection, notify, calls } = fakeConnection({
        'session/working-directory/get': () => ({ cwd: fx.repo }),
        'session/set-config': () => ({ selection: { provider: 'flare', model: 'local-model' } }),
      })
      ;(connection.target as unknown as { cwd: string }).cwd = fx.repo
      const controller = new SessionController(connection)
      const sessionId = controller.getSnapshot().sessionId
      ;(controller as unknown as { turnCount: number }).turnCount = 3
      const userEchoes = (): string[] => controller.getSnapshot().items
        .filter(item => item.kind === 'user')
        .map(item => (item as { text: string }).text)

      // Turn 3 ends with `f=third`, its capture is held, and a queued follow-up parks on it.
      expect(controller.enqueuePrompt('make fourth')).toBe(true)
      notify('session.event', { sessionId, event: { type: 'turn/end', seq: 5, data: { reason: { kind: 'completed' } } } })
      notify('session.status', { sessionId, status: 'idle' })
      await until(() => controller.getSnapshot().inFlight, 'the drained prompt to park on the capture')
      expect(started).toEqual([4])
      // The parked prompt reads as the user's message while it waits for the capture.
      expect(userEchoes()).toEqual(['make fourth'])

      // Cancelled while parked: the prompt never reached dsh, so its echo leaves the
      // transcript and `stopping` — which no server reply will ever settle — clears at once.
      await controller.cancel()
      expect(calls.some(call => call[0] === 'session/cancel')).toBe(true)
      expect(userEchoes()).toEqual([])
      expect(controller.getSnapshot().stopping).toBe(false)

      release()
      await until(
        () => started.length === 1 && !controller.getSnapshot().inFlight,
        'the cancelled admission to settle busy state',
      )
      await flushAll()
      // Releasing the capture changes nothing: no echo, no stopping, and nothing sent.
      expect(calls.filter(call => call[0] === 'session/query')).toEqual([])
      expect(userEchoes()).toEqual([])
      expect(controller.getSnapshot().stopping).toBe(false)
      expect(readFileSync(join(fx.repo, 'f.txt'), 'utf8')).toBe('third\n')
    } finally {
      spy.mockRestore()
      fx.restore()
    }
  }, 30_000)

  it('abandons a prompt parked on a capture when the child exits or the controller closes (U18)', async () => {
    const fx = fixture('dsh-tui-u18-')
    const realCapture = checkpointState.captureTurnCheckpoint
    const flushAll = async (): Promise<void> => {
      for (let i = 0; i < 20; i += 1) await new Promise(resolve => { setImmediate(resolve) })
    }
    /** Hold the next turn capture open until the returned release runs. */
    const held = () => {
      let release: () => void = () => {}
      const gate = new Promise<void>((resolve) => { release = resolve })
      const started: number[] = []
      let finished = 0
      const spy = vi.spyOn(checkpointState, 'captureTurnCheckpoint').mockImplementation(async (input) => {
        started.push(input.turn)
        await gate
        const result = await realCapture(input)
        finished += 1
        return result
      })
      return { started, finished: () => finished, release: () => { release() }, restore: () => { spy.mockRestore() } }
    }
    const userEchoes = (controller: SessionController): string[] => controller.getSnapshot().items
      .filter(item => item.kind === 'user')
      .map(item => (item as { text: string }).text)
    try {
      writeFileSync(join(fx.repo, 'f.txt'), 'third\n', 'utf8')

      /**
       * Park a prompt on a held turn-4 capture and return everything the assertions read:
       * the controller, its fake connection, the echo list at park time, and the hold.
       */
      const parked = async () => {
        const hold = held()
        const fake = fakeConnection({
          'session/working-directory/get': () => ({ cwd: fx.repo }),
          'session/set-config': () => ({ selection: { provider: 'flare', model: 'local-model' } }),
        })
        ;(fake.connection.target as unknown as { cwd: string }).cwd = fx.repo
        const controller = new SessionController(fake.connection)
        const sessionId = controller.getSnapshot().sessionId
        ;(controller as unknown as { turnCount: number }).turnCount = 3
        expect(controller.enqueuePrompt('CANCELED')).toBe(true)
        fake.notify('session.event', { sessionId, event: { type: 'turn/end', seq: 5, data: { reason: { kind: 'completed' } } } })
        fake.notify('session.status', { sessionId, status: 'idle' })
        await until(() => controller.getSnapshot().inFlight, 'the drained prompt to park on the capture')
        expect(hold.started).toEqual([4])
        // The parked prompt reads as the user's message while it waits for the capture.
        expect(userEchoes(controller)).toEqual(['CANCELED'])
        expect(controller.getSnapshot().pendingEchoIds ?? []).toHaveLength(1)
        expect(controller.getSnapshot().title).toBe('')
        return { controller, fake, hold }
      }

      // (a) The bridge child exits while the prompt waits: the admission is invalidated
      // synchronously, the unsent echo leaves the transcript, no title names the prompt, and
      // releasing the capture sends no `session/query` against the dead pipe.
      const exitRun = await parked()
      exitRun.fake.exit({ code: 1, signal: null })
      expect(userEchoes(exitRun.controller)).toEqual([])
      expect(exitRun.controller.getSnapshot().pendingEchoIds ?? []).toEqual([])
      expect(exitRun.controller.getSnapshot().title).toBe('')
      exitRun.hold.release()
      await until(
        () => exitRun.hold.finished() === 1 && !exitRun.controller.getSnapshot().inFlight,
        'the abandoned prompt to settle busy state',
      )
      await flushAll()
      expect(exitRun.fake.calls.filter(call => call[0] === 'session/query')).toEqual([])
      expect(userEchoes(exitRun.controller)).toEqual([])
      expect(exitRun.controller.getSnapshot().title).toBe('')
      exitRun.hold.restore()

      // (b) The controller closes while the prompt waits: same abandonment, no query leaves
      // the closing connection, and the title is not taken from the prompt dsh never saw.
      const closeRun = await parked()
      await closeRun.controller.close()
      expect(userEchoes(closeRun.controller)).toEqual([])
      expect(closeRun.controller.getSnapshot().title).toBe('')
      closeRun.hold.release()
      await until(
        () => closeRun.hold.finished() === 1 && !closeRun.controller.getSnapshot().inFlight,
        'the abandoned prompt to settle busy state',
      )
      await flushAll()
      await closeRun.controller.cancel()
      expect(closeRun.fake.calls.filter(call => call[0] === 'session/query')).toEqual([])
      expect(userEchoes(closeRun.controller)).toEqual([])
      expect(closeRun.controller.getSnapshot().title).toBe('')
      expect(closeRun.controller.getSnapshot().inFlight).toBe(false)
      closeRun.hold.restore()
    } finally {
      fx.restore()
    }
  }, 30_000)

  it('never dispatches a steer that was cancelled while it waited for the capture (H03)', async () => {
    const fx = fixture('dsh-tui-h03-steer-')
    const realCapture = checkpointState.captureTurnCheckpoint
    let release: () => void = () => {}
    const gate = new Promise<void>((resolve) => { release = resolve })
    const started: number[] = []
    const spy = vi.spyOn(checkpointState, 'captureTurnCheckpoint').mockImplementation(async (input) => {
      started.push(input.turn)
      await gate
      return await realCapture(input)
    })
    const flushAll = async (): Promise<void> => {
      for (let i = 0; i < 20; i += 1) await new Promise(resolve => { setImmediate(resolve) })
    }
    try {
      writeFileSync(join(fx.repo, 'f.txt'), 'third\n', 'utf8')
      const { connection, notify, calls } = fakeConnection({
        'session/working-directory/get': () => ({ cwd: fx.repo }),
        'session/set-config': () => ({ selection: { provider: 'flare', model: 'local-model' } }),
      })
      ;(connection.target as unknown as { cwd: string }).cwd = fx.repo
      const controller = new SessionController(connection)
      const sessionId = controller.getSnapshot().sessionId
      ;(controller as unknown as { turnCount: number }).turnCount = 3

      // Turn 3 ends (its capture is gated) and the next turn starts running: a steer typed
      // now is parked on the capture before it reaches dsh.
      notify('session.event', { sessionId, event: { type: 'turn/end', seq: 5, data: { reason: { kind: 'completed' } } } })
      notify('session.status', { sessionId, status: 'running' })
      await until(() => started.length === 1, 'turn 4\'s capture to start')
      const steering = controller.steer('late steer')
      await flushAll()
      expect(calls.filter(call => call[0] === 'session/query' || call[0] === 'session/steer')).toEqual([])

      // Cancelled before the capture settles: the steer never goes out.
      await controller.cancel()
      release()
      await steering
      await flushAll()
      expect(calls.filter(call => call[0] === 'session/query' || call[0] === 'session/steer')).toEqual([])
      expect(calls.some(call => call[0] === 'session/cancel')).toBe(true)
      expect((controller as unknown as { pendingTurnPrompt: string | undefined }).pendingTurnPrompt).toBeUndefined()
    } finally {
      spy.mockRestore()
      fx.restore()
    }
  }, 30_000)

  it('holds local work until the capture settles and refuses it after a cancel (M03)', async () => {
    const fx = fixture('dsh-tui-m03-')
    const realCapture = checkpointState.captureTurnCheckpoint
    let release: () => void = () => {}
    const gate = new Promise<void>((resolve) => { release = resolve })
    const spy = vi.spyOn(checkpointState, 'captureTurnCheckpoint').mockImplementation(async (input) => {
      await gate
      return await realCapture(input)
    })
    const flushAll = async (): Promise<void> => {
      for (let i = 0; i < 20; i += 1) await new Promise(resolve => { setImmediate(resolve) })
    }
    try {
      writeFileSync(join(fx.repo, 'f.txt'), 'third\n', 'utf8')
      const { connection, notify } = fakeConnection({
        'session/working-directory/get': () => ({ cwd: fx.repo }),
        'session/set-config': () => ({ selection: { provider: 'flare', model: 'local-model' } }),
      })
      ;(connection.target as unknown as { cwd: string }).cwd = fx.repo
      const controller = new SessionController(connection)
      const sessionId = controller.getSnapshot().sessionId
      ;(controller as unknown as { turnCount: number }).turnCount = 3

      // A turn ends and its capture is still snapshotting the tree: the local-shell
      // admission the composer books waits for it (re-audit M03).
      notify('session.event', { sessionId, event: { type: 'turn/end', seq: 5, data: { reason: { kind: 'completed' } } } })
      const booked = controller.awaitCaptureAdmission()
      let outcome: boolean | undefined
      void booked.then(value => { outcome = value })
      await flushAll()
      expect(outcome).toBeUndefined()
      // Cancelled while it waited: the work is refused once the capture settles.
      await controller.cancel()
      release()
      expect(await booked).toBe(false)
      // The capture recorded the tree as the turn left it, with nothing local written.
      const checkpoint = loadCheckpoints(sessionId).find(entry => entry.turn === 4)
      expect(execFileSync('git', ['-C', fx.repo, 'show', `${checkpoint?.tree ?? ''}:f.txt`], { encoding: 'utf8' }))
        .toBe('third\n')

      // An admission no cancel landed on is granted once the captures settled.
      expect(await controller.awaitCaptureAdmission()).toBe(true)
    } finally {
      spy.mockRestore()
      fx.restore()
    }
  }, 30_000)

  it('never starts a waiting local shell across a rewind, nor a rewind under a running one (R06)', async () => {
    const fx = fixture('dsh-tui-r06-')
    const realCapture = checkpointState.captureTurnCheckpoint
    const realRestore = checkpointState.restoreGitTree
    let releaseCapture: () => void = () => {}
    const captureGate = new Promise<void>((resolve) => { releaseCapture = resolve })
    let releaseCheckout: () => void = () => {}
    const checkoutGate = new Promise<void>((resolve) => { releaseCheckout = resolve })
    let checkoutStarted: () => void = () => {}
    const inCheckout = new Promise<void>((resolve) => { checkoutStarted = resolve })
    const captureSpy = vi.spyOn(checkpointState, 'captureTurnCheckpoint').mockImplementation(async (input) => {
      await captureGate
      return await realCapture(input)
    })
    const restoreSpy = vi.spyOn(checkpointState, 'restoreGitTree').mockImplementation(async (...args) => {
      // A deliberately delayed checkout: the window a local `!<command>` could write into.
      checkoutStarted()
      await checkoutGate
      return await realRestore(...args)
    })
    const flushAll = async (): Promise<void> => {
      for (let i = 0; i < 20; i += 1) await new Promise(resolve => { setImmediate(resolve) })
    }
    try {
      writeFileSync(join(fx.repo, 'f.txt'), 'third\n', 'utf8')
      const { connection, notify } = fakeConnection({
        'session/working-directory/get': () => ({ cwd: fx.repo }),
        'session/set-config': () => ({ selection: { provider: 'flare', model: 'local-model' } }),
      })
      ;(connection.target as unknown as { cwd: string }).cwd = fx.repo
      const controller = new SessionController(connection)
      const sessionId = controller.getSnapshot().sessionId
      ;(controller as unknown as { turnCount: number }).turnCount = 3
      const turn1Tree = (await gitTreeSnapshot(fx.repo)) ?? ''
      saveCheckpoint({ sessionId, turn: 1, tree: turn1Tree, createdAt: 1, repoRoot: fx.repo })

      // Turn 4 ends and its capture is still snapshotting the tree.
      notify('session.event', { sessionId, event: { type: 'turn/end', seq: 5, data: { reason: { kind: 'completed' } } } })
      const shellId = controller.appendShell('touch written-during-rewind')
      const shellAdmission = controller.awaitShellAdmission(shellId)
      let admitted: boolean | undefined
      void shellAdmission.then(value => { admitted = value })
      await flushAll()
      expect(admitted).toBeUndefined()

      // `/rewind 0` starts while the shell waits on the capture: the switch invalidates the
      // pending admission synchronously, so the shell never starts once the capture settles.
      const rewind = controller.rewindSession(0)
      await flushAll()
      releaseCapture()
      expect(await shellAdmission).toBe(false)
      await inCheckout

      // Mid-checkout the switch lock still holds: a shell booked now is refused outright,
      // so nothing can write into the tree the restore is rewriting.
      const lateId = controller.appendShell('touch written-mid-checkout')
      expect(await controller.awaitShellAdmission(lateId)).toBe(false)
      releaseCheckout()
      const info = await rewind
      expect(info.turnsBack).toBe(0)
      expect(existsSync(join(fx.repo, 'written-during-rewind'))).toBe(false)

      // A shell that has actually been admitted blocks a rewind: its writes would race the
      // checkout, and the restore would overwrite what it just wrote.
      const runningId = controller.appendShell('sleep 30')
      expect(await controller.awaitShellAdmission(runningId)).toBe(true)
      await expect(controller.rewindSession(0)).rejects.toThrow(/local shell is still running/)
      expect(controller.getSnapshot().hint).toBe('local shell running')
      // Once the command settles the rewind is allowed again — and a rewind that ran while
      // the registration was stale would be the bug this refusal exists to prevent.
      controller.releaseShell(runningId)
      restoreSpy.mockImplementation(async (...args) => await realRestore(...args))
      await expect(controller.rewindSession(0)).resolves.toMatchObject({ turnsBack: 0 })
    } finally {
      captureSpy.mockRestore()
      restoreSpy.mockRestore()
      fx.restore()
    }
  }, 30_000)

  it('pairs a local shell admission with a concurrent rewind with no microtask gap (T05)', async () => {
    const fx = fixture('dsh-tui-t05-')
    const realRestore = checkpointState.restoreGitTree
    let releaseCheckout: () => void = () => {}
    const checkoutGate = new Promise<void>((resolve) => { releaseCheckout = resolve })
    let checkoutStarted = false
    const restoreSpy = vi.spyOn(checkpointState, 'restoreGitTree').mockImplementation(async (...args) => {
      checkoutStarted = true
      await checkoutGate
      return await realRestore(...args)
    })
    try {
      writeFileSync(join(fx.repo, 'f.txt'), 'third\n', 'utf8')
      const { connection } = fakeConnection({
        'session/working-directory/get': () => ({ cwd: fx.repo }),
        'session/set-config': () => ({ selection: { provider: 'flare', model: 'local-model' } }),
      })
      ;(connection.target as unknown as { cwd: string }).cwd = fx.repo
      const controller = new SessionController(connection)
      const sessionId = controller.getSnapshot().sessionId
      ;(controller as unknown as { turnCount: number }).turnCount = 1
      writeFileSync(join(fx.repo, 'f.txt'), 'one\n', 'utf8')
      const turn1Tree = (await gitTreeSnapshot(fx.repo)) ?? ''
      saveCheckpoint({ sessionId, turn: 1, tree: turn1Tree, createdAt: 1, repoRoot: fx.repo })
      writeFileSync(join(fx.repo, 'f.txt'), 'third\n', 'utf8')

      // Book a local shell admission and hand the tick to the microtask queue: a `/rewind 0`
      // starting exactly where the old validation-to-registration hop sat used to take the
      // switch lock while the admission still reported true (Round-4 T05).
      const shellId = controller.appendShell('touch written-during-rewind')
      const admission = controller.awaitShellAdmission(shellId)
      await Promise.resolve()
      const rewind = controller.rewindSession(0)
      const rewindOutcome = rewind.then(
        info => ({ ok: true as const, info }),
        (error: unknown) => ({ ok: false as const, error: error instanceof Error ? error.message : String(error) }),
      )
      const admitted = await admission
      releaseCheckout()
      const outcome = await rewindOutcome

      // Never both: an admitted shell holds its registration, so the rewind refused before
      // touching git; otherwise the rewind ran and the shell was refused admission.
      if (admitted) {
        expect(outcome.ok).toBe(false)
        expect(outcome.ok ? '' : outcome.error).toMatch(/local shell is still running/)
        expect(checkoutStarted).toBe(false)
        controller.releaseShell(shellId)
      } else {
        expect(outcome.ok).toBe(true)
        expect(checkoutStarted).toBe(true)
        expect(readFileSync(join(fx.repo, 'f.txt'), 'utf8')).toBe('one\n')
      }
      // A switch that starts while a shell waits refuses that admission outright: the
      // rewind takes the switch lock and bumps the admission generation in the same tick.
      const waiting = controller.appendShell('touch written-after-switch')
      const pending = controller.awaitShellAdmission(waiting)
      await expect(controller.rewindSession(0)).resolves.toMatchObject({ turnsBack: 0 })
      expect(await pending).toBe(false)
    } finally {
      restoreSpy.mockRestore()
      fx.restore()
    }
  }, 30_000)

  it('never overwrites stored checkpoints when a stock-mode resume replays no history (S07)', async () => {
    const fx = fixture('dsh-tui-s07-stock-')
    try {
      // Two turns of an earlier run are on disk: turn 1 = `one`, turn 2 = `two`.
      writeFileSync(join(fx.repo, 'a.txt'), 'one\n', 'utf8')
      const tree1 = (await gitTreeSnapshot(fx.repo)) ?? ''
      saveCheckpoint({ sessionId: 'stock-session', turn: 1, seq: 2, tree: tree1, createdAt: 1, repoRoot: fx.repo })
      writeFileSync(join(fx.repo, 'a.txt'), 'two\n', 'utf8')
      const tree2 = (await gitTreeSnapshot(fx.repo)) ?? ''
      saveCheckpoint({ sessionId: 'stock-session', turn: 2, seq: 5, tree: tree2, createdAt: 2, repoRoot: fx.repo })

      // A stock bridge advertises no `session/history`: the resume replays nothing at all.
      const { connection, notify, calls } = fakeConnection({
        'session/resume': () => ({}),
        'session/working-directory/get': () => ({ cwd: fx.repo }),
        'session/close': () => ({ closed: true }),
        'session/set-config': () => ({ selection: { provider: 'deepseek-official', model: 'deepseek-chat' } }),
      }, { methods: ['session/close', 'session/set-config', 'session/fork'] })
      ;(connection.target as unknown as { cwd: string }).cwd = fx.repo
      const controller = new SessionController(connection)
      await controller.resumeSession('stock-session')

      // A third prompt runs and ends: numbered 1 from the empty replay, the number turn 1
      // already holds. Recording it would displace the original first tree and boundary.
      writeFileSync(join(fx.repo, 'a.txt'), 'third\n', 'utf8')
      notify('session.event', { sessionId: 'stock-session', event: { type: 'turn/end', seq: 38, data: { reason: { kind: 'completed' } } } })
      await until(
        () => noticesOf(controller).some(text => text.includes('checkpoint for turn 1 not recorded')),
        'the turn-1 checkpoint skip notice',
      )
      const stored = loadCheckpoints('stock-session')
      expect(stored.map(entry => entry.turn)).toEqual([1, 2])
      expect(stored.find(entry => entry.turn === 1)).toMatchObject({ tree: tree1, seq: 2 })
      expect(stored.find(entry => entry.turn === 2)).toMatchObject({ tree: tree2, seq: 5 })
      // The skip names the cause, and a numbered rewind refuses instead of cutting at a guess.
      expect(noticesOf(controller).some(text => text.includes('stock bridge'))).toBe(true)
      await expect(controller.rewindSession(1)).rejects.toThrow(/rewind cannot number the session's turns/)
      expect(calls.some(call => call[0] === 'session/fork')).toBe(false)
    } finally {
      fx.restore()
    }
  })

  it('never overwrites stored checkpoints when an older history page fails to load (S07)', async () => {
    const fx = fixture('dsh-tui-s07-page-')
    try {
      writeFileSync(join(fx.repo, 'a.txt'), 'one\n', 'utf8')
      const tree1 = (await gitTreeSnapshot(fx.repo)) ?? ''
      saveCheckpoint({ sessionId: 'page-session', turn: 1, seq: 2, tree: tree1, createdAt: 1, repoRoot: fx.repo })
      writeFileSync(join(fx.repo, 'a.txt'), 'two\n', 'utf8')
      const tree2 = (await gitTreeSnapshot(fx.repo)) ?? ''
      saveCheckpoint({ sessionId: 'page-session', turn: 2, seq: 5, tree: tree2, createdAt: 2, repoRoot: fx.repo })

      // The newest page arrives (one `turn/end`, really turn 4); the older page fails, so
      // the replay is a suffix and `countTurnEnds` numbers that turn 1.
      const newest = [
        { type: 'turn/start', seq: 20, time: 3000, data: { turn: 4 } },
        { type: 'user/message', seq: 21, time: 3001, data: { content: [{ type: 'text', text: 'fourth' }], source: { kind: 'user' } } },
        { type: 'turn/end', seq: 22, time: 3500, data: { reason: { kind: 'completed' } } },
      ]
      const { connection, notify } = fakeConnection({
        'session/resume': () => ({}),
        'session/history': (params: any) => {
          if (typeof params?.before === 'number') throw new Error('history page failed')
          return { sessionId: 'page-session', header: { cwd: fx.repo }, total: 12, events: newest, nextCursor: 5 }
        },
        'session/working-directory/get': () => ({ cwd: fx.repo }),
        'session/close': () => ({ closed: true }),
        'session/set-config': () => ({ selection: { provider: 'flare', model: 'local-model' } }),
      })
      ;(connection.target as unknown as { cwd: string }).cwd = fx.repo
      ;(connection as { capabilities: unknown }).capabilities = {
        dshTui: { version: 1, methods: ['session/close', 'session/set-config', 'session/history', 'session/fork'] },
      }
      writeFileSync(join(fx.repo, 'a.txt'), 'baseline at resume\n', 'utf8')
      const controller = new SessionController(connection)
      await controller.resumeSession('page-session')
      // The baseline's turn number (1) is a guess: the stored turn-1 checkpoint is kept.
      expect(loadCheckpoints('page-session').find(entry => entry.turn === 1)).toMatchObject({ tree: tree1, seq: 2 })
      expect(noticesOf(controller).some(text => text.includes('checkpoint baseline for turn 1 not recorded'))).toBe(true)

      // The next turn is numbered 2 from the suffix; turn 2's real checkpoint stays put.
      writeFileSync(join(fx.repo, 'a.txt'), 'fifth\n', 'utf8')
      notify('session.event', { sessionId: 'page-session', event: { type: 'turn/end', seq: 30, data: { reason: { kind: 'completed' } } } })
      await until(
        () => noticesOf(controller).some(text => text.includes('checkpoint for turn 2 not recorded')),
        'the turn-2 checkpoint skip notice',
      )
      const stored = loadCheckpoints('page-session')
      expect(stored.find(entry => entry.turn === 1)).toMatchObject({ tree: tree1, seq: 2 })
      expect(stored.find(entry => entry.turn === 2)).toMatchObject({ tree: tree2, seq: 5 })
      expect(noticesOf(controller).some(text => text.includes('history page failed'))).toBe(true)
    } finally {
      fx.restore()
    }
  })

  /** A stock bridge (no `session/history`): the resume replays nothing, so the turn count is a guess. */
  const stockBridge = (repo: string): ReturnType<typeof fakeConnection> => {
    const fake = fakeConnection({
      'session/resume': () => ({}),
      'session/working-directory/get': () => ({ cwd: repo }),
      'session/close': () => ({ closed: true }),
      'session/set-config': () => ({ selection: { provider: 'deepseek-official', model: 'deepseek-chat' } }),
    }, { methods: ['session/close', 'session/set-config', 'session/fork'] })
    ;(fake.connection.target as unknown as { cwd: string }).cwd = repo
    return fake
  }

  it('writes no numbered checkpoint while the turn count is unknown (H02)', async () => {
    const fx = fixture('dsh-tui-h02-skip-')
    try {
      // The store holds the real turn 2 at sequence 29 and no turn 1 at all: a replay that
      // numbers the next turn 1 with a free number must not mint a false entry ahead of it.
      writeFileSync(join(fx.repo, 'a.txt'), 'second\n', 'utf8')
      const tree2 = (await gitTreeSnapshot(fx.repo)) ?? ''
      saveCheckpoint({ sessionId: 'h02-skip', turn: 2, seq: 29, tree: tree2, createdAt: 2, repoRoot: fx.repo })

      const { connection, notify } = stockBridge(fx.repo)
      const controller = new SessionController(connection)
      await controller.resumeSession('h02-skip')

      writeFileSync(join(fx.repo, 'a.txt'), 'third\n', 'utf8')
      notify('session.event', { sessionId: 'h02-skip', event: { type: 'turn/end', seq: 43, data: { reason: { kind: 'completed' } } } })
      await until(
        () => noticesOf(controller).some(text => text.includes('checkpoint for turn 1 not recorded')),
        'the turn-1 checkpoint skip notice',
      )
      // Nothing was written: no false entry 1 at sequence 43 ahead of the real turn 2.
      const stored = loadCheckpoints('h02-skip')
      expect(stored.map(entry => entry.turn)).toEqual([2])
      expect(stored[0]).toMatchObject({ tree: tree2, seq: 29 })
      expect(noticesOf(controller).some(text => text.includes('stock bridge'))).toBe(true)

      // A further turn is skipped too, and the same cause is not warned about twice.
      notify('session.event', { sessionId: 'h02-skip', event: { type: 'turn/end', seq: 50, data: { reason: { kind: 'completed' } } } })
      await new Promise(resolve => { setTimeout(resolve, 100) })
      expect(loadCheckpoints('h02-skip').map(entry => entry.turn)).toEqual([2])
      expect(noticesOf(controller).filter(text => text.includes('not recorded')).length).toBe(1)
      // The numbered rewind still refuses rather than cutting at a guess.
      await expect(controller.rewindSession(1)).rejects.toThrow(/rewind cannot number the session's turns/)
    } finally {
      fx.restore()
    }
  }, 30_000)

  it('skips the resume baseline while the turn count is unknown (H02)', async () => {
    const fx = fixture('dsh-tui-h02-baseline-')
    try {
      // The newest page arrives (one `turn/end`, really turn 4); the older page fails, so
      // the replay is a suffix and `countTurnEnds` numbers that turn 1. The store is empty,
      // so the old collision-only guard would have written the guess as a baseline entry.
      const newest = [
        { type: 'turn/start', seq: 20, time: 3000, data: { turn: 4 } },
        { type: 'user/message', seq: 21, time: 3001, data: { content: [{ type: 'text', text: 'fourth' }], source: { kind: 'user' } } },
        { type: 'turn/end', seq: 22, time: 3500, data: { reason: { kind: 'completed' } } },
      ]
      const { connection } = fakeConnection({
        'session/resume': () => ({}),
        'session/history': (params: any) => {
          if (typeof params?.before === 'number') throw new Error('history page failed')
          return { sessionId: 'h02-baseline', header: { cwd: fx.repo }, total: 12, events: newest, nextCursor: 5 }
        },
        'session/working-directory/get': () => ({ cwd: fx.repo }),
        'session/close': () => ({ closed: true }),
        'session/set-config': () => ({ selection: { provider: 'flare', model: 'local-model' } }),
      })
      ;(connection.target as unknown as { cwd: string }).cwd = fx.repo
      ;(connection as { capabilities: unknown }).capabilities = {
        dshTui: { version: 1, methods: ['session/close', 'session/set-config', 'session/history', 'session/fork'] },
      }
      writeFileSync(join(fx.repo, 'a.txt'), 'baseline at resume\n', 'utf8')
      const controller = new SessionController(connection)
      await controller.resumeSession('h02-baseline')

      expect(loadCheckpoints('h02-baseline')).toEqual([])
      expect(noticesOf(controller).some(text => text.includes('checkpoint baseline for turn 1 not recorded'))).toBe(true)
      expect(noticesOf(controller).some(text => text.includes('history page failed'))).toBe(true)
    } finally {
      fx.restore()
    }
  }, 30_000)

  it('/rewind 0 restores the newest stored checkpoint when the turn count is unknown (H02)', async () => {
    const fx = fixture('dsh-tui-h02-rewind0-')
    try {
      writeFileSync(join(fx.repo, 'a.txt'), 'first\n', 'utf8')
      const tree1 = (await gitTreeSnapshot(fx.repo)) ?? ''
      saveCheckpoint({ sessionId: 'h02-zero', turn: 1, seq: 12, tree: tree1, createdAt: 1, repoRoot: fx.repo })
      writeFileSync(join(fx.repo, 'a.txt'), 'second\n', 'utf8')
      const tree2 = (await gitTreeSnapshot(fx.repo)) ?? ''
      saveCheckpoint({ sessionId: 'h02-zero', turn: 2, seq: 29, tree: tree2, createdAt: 2, repoRoot: fx.repo })

      const { connection, notify } = stockBridge(fx.repo)
      const controller = new SessionController(connection)
      await controller.resumeSession('h02-zero')

      // Turn three, numbered 1 by the empty stock replay: the guessed count that used to
      // decide which stored entry `/rewind 0` restored.
      writeFileSync(join(fx.repo, 'a.txt'), 'third\n', 'utf8')
      notify('session.event', { sessionId: 'h02-zero', event: { type: 'turn/end', seq: 43, data: { reason: { kind: 'completed' } } } })
      await until(
        () => noticesOf(controller).some(text => text.includes('checkpoint for turn 1 not recorded')),
        'the turn-1 checkpoint skip notice',
      )

      // Filtering by the guessed count chose turn 1 (`first`); the newest stored checkpoint
      // — turn 2, `second` — is what the working tree goes back to.
      const info = await controller.rewindSession(0)
      expect(info).toMatchObject({ turnsBack: 0, turn: 2, treeRestored: true })
      expect(readFileSync(join(fx.repo, 'a.txt'), 'utf8')).toBe('second\n')
      expect(noticesOf(controller).some(text => text.startsWith('Restored turn 2'))).toBe(true)
      // The state this attempt displaced (`third`) is kept as turn 2's undo state...
      const entry = loadCheckpoints('h02-zero').find(item => item.turn === 2)
      expect(entry?.tree).toBe(tree2)
      expect(entry?.rewind?.tree).toBeDefined()
      expect(execFileSync('git', ['-C', fx.repo, 'show', `${entry?.rewind?.tree}:a.txt`], { encoding: 'utf8' })).toBe('third\n')
      // ...so a second `/rewind 0` swaps back to it.
      const back = await controller.rewindSession(0)
      expect(back).toMatchObject({ turnsBack: 0, turn: 2, treeRestored: true })
      expect(readFileSync(join(fx.repo, 'a.txt'), 'utf8')).toBe('third\n')
    } finally {
      fx.restore()
    }
  }, 30_000)

  it('refuses /rewind 0 with the unknown-count reason when the store names no checkpoint (H02)', async () => {
    const fx = fixture('dsh-tui-h02-empty-')
    try {
      const { connection, notify } = stockBridge(fx.repo)
      const controller = new SessionController(connection)
      await controller.resumeSession('h02-empty')
      writeFileSync(join(fx.repo, 'a.txt'), 'third\n', 'utf8')
      notify('session.event', { sessionId: 'h02-empty', event: { type: 'turn/end', seq: 43, data: { reason: { kind: 'completed' } } } })
      await until(
        () => noticesOf(controller).some(text => text.includes('checkpoint for turn 1 not recorded')),
        'the turn-1 checkpoint skip notice',
      )
      // No stored checkpoint to select and no turn number to search by: the refusal names
      // the unknown count instead of blaming a capture for a guessed turn.
      await expect(controller.rewindSession(0))
        .rejects.toThrow(/nothing to restore: this session has no checkpoint \(the session history is unavailable in this profile \(stock bridge\)/)
      expect(readFileSync(join(fx.repo, 'a.txt'), 'utf8')).toBe('third\n')
    } finally {
      fx.restore()
    }
  }, 30_000)
})

describe('rewind refuses a pruned checkpoint tree before forking (review B11)', () => {
  /** A git repository at `a.txt = one` plus an isolated checkpoint state dir. */
  function fixture(prefix: string): { repo: string; restore: () => void } {
    const repo = mkdtempSync(join(tmpdir(), `${prefix}repo-`))
    const state = mkdtempSync(join(tmpdir(), `${prefix}state-`))
    execFileSync('git', ['-C', repo, 'init', '-q'])
    execFileSync('git', ['-C', repo, 'config', 'user.email', 'test@example.invalid'])
    execFileSync('git', ['-C', repo, 'config', 'user.name', 'Test'])
    writeFileSync(join(repo, 'a.txt'), 'one\n', 'utf8')
    execFileSync('git', ['-C', repo, 'add', '-A'])
    execFileSync('git', ['-C', repo, 'commit', '-qm', 'init'])
    const previousState = process.env.XDG_STATE_HOME
    process.env.XDG_STATE_HOME = join(state, 'state')
    return {
      repo,
      restore: () => {
        if (previousState === undefined) delete process.env.XDG_STATE_HOME
        else process.env.XDG_STATE_HOME = previousState
        rmSync(repo, { recursive: true, force: true })
        rmSync(state, { recursive: true, force: true })
      },
    }
  }

  /** Two completed turns with no `seq`: positions are log indices. */
  const twoTurnLog = [
    { type: 'turn/start', time: 1000, data: { turn: 1 } },
    { type: 'user/message', time: 1001, data: { content: [{ type: 'text', text: 'first' }], source: { kind: 'user' } } },
    { type: 'turn/end', time: 2000, data: { reason: { kind: 'completed' } } },
    { type: 'turn/start', time: 3000, data: { turn: 2 } },
    { type: 'user/message', time: 3001, data: { content: [{ type: 'text', text: 'second' }], source: { kind: 'user' } } },
    { type: 'turn/end', time: 4000, data: { reason: { kind: 'completed' } } },
  ]

  /** A fake bridge whose history is `twoTurnLog` and whose `session/fork` yields `childId`. */
  function bridge(repo: string, childId: string): ReturnType<typeof fakeConnection> {
    const fake = fakeConnection({
      'session/resume': () => ({}),
      'session/fork': (params: any) => ({ sessionId: childId, at: params.at }),
      'session/history': (params: any) => ({
        sessionId: params.sessionId, header: { cwd: repo }, total: twoTurnLog.length, events: twoTurnLog, nextCursor: null,
      }),
      'session/working-directory/get': () => ({ cwd: repo }),
      'session/close': () => ({ closed: true }),
      'session/set-config': () => ({ selection: { provider: 'flare', model: 'local-model' } }),
    })
    ;(fake.connection.target as unknown as { cwd: string }).cwd = repo
    ;(fake.connection as { capabilities: unknown }).capabilities = {
      dshTui: { version: 1, methods: ['session/close', 'session/set-config', 'session/history', 'session/fork'] },
    }
    return fake
  }

  /** Two uncommitted snapshots plus their stored checkpoints, and a controller at turn 2. */
  async function staged(fx: { repo: string }, childId: string) {
    // Uncommitted content: the snapshot trees' objects are reachable from nothing but the
    // pin refs a checkpoint writes, so losing those lets `git gc --prune=now` drop them.
    writeFileSync(join(fx.repo, 'a.txt'), 'uncommitted one\n', 'utf8')
    const tree1 = (await gitTreeSnapshot(fx.repo)) ?? ''
    writeFileSync(join(fx.repo, 'a.txt'), 'uncommitted two\n', 'utf8')
    const tree2 = (await gitTreeSnapshot(fx.repo)) ?? ''
    const { connection, calls } = bridge(fx.repo, childId)
    const controller = new SessionController(connection)
    const parent = controller.getSnapshot().sessionId
    ;(controller as unknown as { turnCount: number }).turnCount = 2
    saveCheckpoint({ sessionId: parent, turn: 1, seq: 2, tree: tree1, createdAt: 1, repoRoot: fx.repo })
    saveCheckpoint({ sessionId: parent, turn: 2, seq: 5, tree: tree2, createdAt: 2, repoRoot: fx.repo })
    return { controller, parent, tree1, tree2, calls }
  }

  it('refuses a rewind whose checkpoint tree git gc pruned, before the fork (B11)', async () => {
    const fx = fixture('dsh-tui-b11-pruned-')
    try {
      const { controller, parent, tree1, calls } = await staged(fx, 'child-pruned')
      // Simulate maintenance after the pins were lost: the tree objects become unreachable
      // and `git gc --prune=now` drops them while the store still names the tree.
      expect(unpinSessionCheckpointTrees(fx.repo, parent).ok).toBe(true)
      execFileSync('git', ['-C', fx.repo, 'gc', '--prune=now'], { stdio: 'ignore' })
      expect(await ensureCheckpointTreeAvailable(fx.repo, tree1)).toMatchObject({ ok: false, available: false })

      await expect(controller.rewindSession(1)).rejects
        .toThrow(/refusing to rewind: the checkpoint for turn 1 cannot be restored .*not in this repository/)

      // Nothing moved: the conversation was never forked and the working tree is untouched.
      expect(calls.some(call => call[0] === 'session/fork')).toBe(false)
      expect(readFileSync(join(fx.repo, 'a.txt'), 'utf8')).toBe('uncommitted two\n')
      // A refused rewind records no pre-rewind recovery point either.
      const stored = loadCheckpoints(parent).find(entry => entry.turn === 2)
      expect(stored?.rewind).toBeUndefined()
    } finally {
      fx.restore()
    }
  })

  it('restores a pinned checkpoint tree that survives git gc --prune=now (B11 control)', async () => {
    const fx = fixture('dsh-tui-b11-pinned-')
    try {
      const { controller, tree1, calls } = await staged(fx, 'child-pinned')
      // The pin refs the checkpoint wrote keep the objects alive across the same prune.
      execFileSync('git', ['-C', fx.repo, 'gc', '--prune=now'], { stdio: 'ignore' })
      expect(await ensureCheckpointTreeAvailable(fx.repo, tree1)).toMatchObject({ ok: true, available: true })

      const info = await controller.rewindSession(1)
      expect(info).toMatchObject({ sessionId: 'child-pinned', turn: 1, treeRestored: true })
      expect(calls.some(call => call[0] === 'session/fork')).toBe(true)
      expect(readFileSync(join(fx.repo, 'a.txt'), 'utf8')).toBe('uncommitted one\n')
    } finally {
      fx.restore()
    }
  })
})

/**
 * The connecting TUI shell (v0.6.2 Pass 2 P4): a `SessionController.pending(target)` exists
 * before `connect()` resolves. Its state names the target (`connecting: true`), the
 * composer accepts input that queues and dispatches once `attach(connection)` adopts the
 * live connection, and a controller closed before the connection arrives never leaks it.
 */
describe('connecting shell: SessionController.pending and attach (v0.6.2 Pass 2 P4)', () => {
  const pendingTarget = (overrides: Record<string, unknown> = {}): {
    name: string; profile: string; dshHome: string; cwd: string; patches: string[]; env: Record<string, string>
  } => ({
    name: 'flare', profile: 'flare', dshHome: '/tmp/.dsh', cwd: '/tmp', patches: [], env: {}, ...overrides,
  })

  it('exists before any connection with a connecting state that names the target', () => {
    const controller = SessionController.pending(pendingTarget() as never)
    const state = controller.getSnapshot()
    expect(state.connecting).toBe(true)
    expect(state.target).toBe('flare')
    expect(state.profile).toBe('flare')
    expect(state.cwd).toBe('/tmp')
    // A provisional banner is there from the first frame (rendered in the live region
    // while connecting) and the profile resolves by the target's profile name.
    expect(state.items[0]).toMatchObject({ kind: 'banner', target: 'flare', profile: 'flare' })
    expect(state.bridgeMethods).toEqual([])
    expect(controller.profile.id).toBe('flare')
    expect(controller.nativeCommandNames()).toBeUndefined()
  })

  it('queues an early prompt and dispatches it on attach, hydrating in place', async () => {
    const controller = SessionController.pending(pendingTarget() as never)
    const before = controller.getSnapshot()
    const sessionId = before.sessionId
    const bannerId = before.items[0]!.id

    // Typing + Enter while still connecting: resolves immediately, shows the echo in the
    // live tail (a pending echo) and reaches no RPC.
    await controller.submit('early prompt')
    const queued = controller.getSnapshot()
    const echo = queued.items.find(item => item.kind === 'user')
    expect(echo).toMatchObject({ kind: 'user', text: 'early prompt' })
    expect(queued.pendingEchoIds).toContain(echo!.id)
    expect(queued.connecting).toBe(true)

    const { connection, calls, notify } = fakeConnection({
      'session/query': () => ({ kind: 'prompt', messageId: 'm1' }),
    })
    await controller.attach(connection)
    const attached = controller.getSnapshot()
    expect(attached.connecting).toBe(false)
    // Hydrated in place: same session, same banner item, real route/model from the bridge.
    expect(attached.sessionId).toBe(sessionId)
    expect(attached.items[0]).toMatchObject({ kind: 'banner', id: bannerId, model: 'local-model', provider: 'flare' })
    // The connection's capabilities and profile resolution took effect on attach.
    expect(attached.bridgeMethods).toContain('permission/catalog')
    expect(controller.profile.id).toBe('flare')
    // The queued prompt was dispatched against the attached connection.
    await vi.waitFor(() => {
      expect(calls.some(call => call[0] === 'session/query')).toBe(true)
    })
    const query = calls.find(call => call[0] === 'session/query')
    expect(query?.[1]).toMatchObject({ sessionId, contentBlocks: [{ type: 'text', text: 'early prompt' }] })
    // The prompt is now a settled user row (no longer a pending echo), and live
    // notifications from the attached child reach the controller.
    expect(controller.getSnapshot().pendingEchoIds ?? []).toEqual([])
    notify('session.status', { sessionId, status: 'running' })
    expect(controller.getSnapshot().status).toBe('running')
  })

  it('holds a second early prompt as a queued follow-up instead of dropping it', async () => {
    const controller = SessionController.pending(pendingTarget() as never)
    await controller.submit('first prompt')
    await controller.submit('second prompt')
    expect(controller.getSnapshot().queuedPrompts).toEqual(['second prompt'])
    const { connection, calls } = fakeConnection({
      'session/query': () => ({ kind: 'prompt', messageId: 'm1' }),
    })
    await controller.attach(connection)
    await vi.waitFor(() => {
      const queries = calls.filter(call => call[0] === 'session/query')
      expect(queries).toHaveLength(1)
      expect(queries[0]?.[1]).toMatchObject({ contentBlocks: [{ type: 'text', text: 'first prompt' }] })
    })
    expect(controller.getSnapshot().queuedPrompts).toEqual(['second prompt'])
  })

  it('runs a registered startup resume before the queued prompt, which lands in the resumed session', async () => {
    const controller = SessionController.pending(pendingTarget() as never)
    controller.registerStartupTask(async () => { await controller.resumeSession('old-session') })
    const { connection, calls } = fakeConnection({
      'session/query': () => ({ kind: 'prompt', messageId: 'm1' }),
    })
    await controller.submit('early prompt')
    await controller.attach(connection)
    // The resume ran first: the session is the resumed one, not the provisional uuid.
    expect(controller.getSnapshot().sessionId).toBe('old-session')
    await vi.waitFor(() => {
      expect(calls.some(call => call[0] === 'session/query')).toBe(true)
    })
    const query = calls.find(call => call[0] === 'session/query')
    expect(query?.[1]).toMatchObject({ sessionId: 'old-session', contentBlocks: [{ type: 'text', text: 'early prompt' }] })
    expect(controller.getSnapshot().items.some(item => item.kind === 'user' && item.text === 'early prompt')).toBe(true)
  })

  it('drops queued prompts and echoes when cancel arrives while connecting', async () => {
    const controller = SessionController.pending(pendingTarget() as never)
    await controller.submit('cancel me')
    expect(controller.getSnapshot().items.some(item => item.kind === 'user')).toBe(true)
    await controller.cancel()
    expect(controller.getSnapshot().items.some(item => item.kind === 'user')).toBe(false)
    expect(controller.getSnapshot().pendingEchoIds ?? []).toEqual([])
    expect(controller.getSnapshot().stopping).toBe(false)
    const { connection, calls } = fakeConnection({
      'session/query': () => ({ kind: 'prompt', messageId: 'm1' }),
    })
    await controller.attach(connection)
    await Promise.resolve()
    await Promise.resolve()
    expect(calls.filter(call => call[0] === 'session/query')).toEqual([])
  })

  it('closes a late connection and rejects queued RPCs when closed before attach', async () => {
    const controller = SessionController.pending(pendingTarget() as never)
    const pendingList = controller.listSessions({ limit: 1 })
    await controller.close()
    await expect(pendingList).rejects.toThrow(/connection closed/)
    const { connection, calls } = fakeConnection()
    let closed = 0
    connection.close = async () => { closed += 1 }
    await controller.attach(connection)
    expect(closed).toBe(1)
    expect(calls).toEqual([])
    expect(controller.getSnapshot().connecting).toBe(false)
  })

  it('flushes an RPC queued while connecting onto the attached connection', async () => {
    const controller = SessionController.pending(pendingTarget() as never)
    const { connection, calls } = fakeConnection({
      'session/list': () => ({ sessions: [{ sessionId: 's1', cwd: '/tmp', createdAt: 1, title: 'earlier', preview: 'p' }], total: 1 }),
    })
    const listing = controller.listSessions({ limit: 1 })
    await Promise.resolve()
    // The placeholder holds the request until the real connection exists.
    expect(calls).toEqual([])
    await controller.attach(connection)
    await expect(listing).resolves.toHaveLength(1)
    expect(calls.find(call => call[0] === 'session/list')).toEqual(['session/list', { limit: 1 }])
  })

  it('re-resolves the profile capability-first and native commands on attach', async () => {
    const controller = SessionController.pending(pendingTarget({ name: 'dsh-tui', profile: 'dsh-tui' }) as never)
    expect(controller.profile.id).toBe('dst')
    const { connection } = fakeConnection({}, { target: { name: 'dsh-tui', profile: 'dsh-tui' } })
    ;(connection as unknown as { rows: unknown }).rows = [
      { id: 'permission-presets', name: '@deepseek-ai/dsh-permission-presets', disabled: false, config: {} },
    ]
    await controller.attach(connection)
    // The bridge advertises flare/* verbs, so the capability-first rule wins over the name.
    expect(controller.profile.id).toBe('flare')
    expect((controller.getSnapshot().profileExtension as { id?: string }).id).toBe('flare')
    expect(controller.nativeCommandNames()?.has('/permission')).toBe(true)
    expect(controller.getSnapshot().bridgeMethods).toContain('flare/btw')
  })

  it('carries connecting-phase follow-ups onto the resumed session while keeping pop and clear live (v0.6.4 M02)', async () => {
    const controller = SessionController.pending(pendingTarget() as never)
    controller.registerStartupTask(async () => { await controller.resumeSession('old-session'); return true })
    await controller.submit('first prompt')
    await controller.submit('second prompt')
    // The strip shows the follow-up while connecting; ↑ pops it and drops the deferred copy.
    expect(controller.getSnapshot().queuedPrompts).toEqual(['second prompt'])
    expect(controller.popQueuedPrompt()).toBe('second prompt')
    expect(controller.getSnapshot().queuedPrompts).toEqual([])
    await controller.submit('second prompt')
    await controller.submit('third prompt')
    expect(controller.getSnapshot().queuedPrompts).toEqual(['second prompt', 'third prompt'])

    const { connection, calls, notify } = fakeConnection({
      'session/query': () => ({ kind: 'prompt', messageId: 'm1' }),
    })
    const queries = (): unknown[] => calls.filter(call => call[0] === 'session/query').map(call => call[1])
    await controller.attach(connection)
    expect(controller.getSnapshot().sessionId).toBe('old-session')
    await vi.waitFor(() => {
      expect(queries()).toEqual([{ sessionId: 'old-session', contentBlocks: [{ type: 'text', text: 'first prompt' }] }])
    })
    // The follow-ups survived the session switch, in order.
    expect(controller.getSnapshot().queuedPrompts).toEqual(['second prompt', 'third prompt'])

    // The first turn completes: `second` drains, `third` stays queued behind it.
    notify('session.status', { sessionId: 'old-session', status: 'running' })
    notify('session.event', { sessionId: 'old-session', event: { type: 'turn/end', data: { reason: { kind: 'completed' } } } })
    notify('session.status', { sessionId: 'old-session', status: 'idle' })
    notify('session.query.completed', { sessionId: 'old-session' })
    await vi.waitFor(() => {
      expect(queries()).toEqual([
        { sessionId: 'old-session', contentBlocks: [{ type: 'text', text: 'first prompt' }] },
        { sessionId: 'old-session', contentBlocks: [{ type: 'text', text: 'second prompt' }] },
      ])
    })
    expect(controller.getSnapshot().queuedPrompts).toEqual(['third prompt'])
  })

  it('clears connecting-phase follow-ups with clearQueuedPrompts while connecting (v0.6.4 M02)', async () => {
    const controller = SessionController.pending(pendingTarget() as never)
    await controller.submit('first prompt')
    await controller.submit('second prompt')
    expect(controller.getSnapshot().queuedPrompts).toEqual(['second prompt'])
    expect(controller.clearQueuedPrompts()).toBe(1)
    expect(controller.getSnapshot().queuedPrompts).toEqual([])
    const { connection, calls } = fakeConnection({
      'session/query': () => ({ kind: 'prompt', messageId: 'm1' }),
    })
    await controller.attach(connection)
    await vi.waitFor(() => {
      expect(calls.filter(call => call[0] === 'session/query')).toHaveLength(1)
    })
    // The cleared follow-up was dropped from the deferred queue too, so it never dispatches.
    expect(controller.getSnapshot().queuedPrompts).toEqual([])
  })

  it('holds connecting prompts back and restores the draft when startup selection fails (v0.6.4 H03)', async () => {
    const controller = SessionController.pending(pendingTarget() as never)
    controller.registerStartupTask(async () => false)
    await controller.submit('first prompt')
    await controller.submit('second prompt')
    const { connection, calls, notify } = fakeConnection({
      'session/query': () => ({ kind: 'prompt', messageId: 'm1' }),
    })
    await controller.attach(connection)
    await new Promise(resolve => { setImmediate(resolve) })
    // Nothing was dispatched onto the provisional session the startup selection never chose.
    expect(calls.filter(call => call[0] === 'session/query')).toEqual([])
    const state = controller.getSnapshot()
    expect(state.connecting).toBe(false)
    expect(state.sessionId).toBe(controller.getSnapshot().sessionId)
    expect(state.restoredDraft).toBe('first prompt')
    expect(state.queuedPrompts).toEqual(['second prompt'])
    expect(state.items.some(item => item.kind === 'user')).toBe(false)
    expect(state.pendingEchoIds ?? []).toEqual([])
    // The draft is handed back exactly once.
    expect(controller.takeRestoredDraft()).toBe('first prompt')
    expect(controller.takeRestoredDraft()).toBeUndefined()

    // An explicit submit releases the parking: the follow-up drains after its own turn.
    const sessionId = state.sessionId
    await controller.submit('first prompt')
    notify('session.status', { sessionId, status: 'running' })
    notify('session.event', { sessionId, event: { type: 'turn/end', data: { reason: { kind: 'completed' } } } })
    notify('session.status', { sessionId, status: 'idle' })
    notify('session.query.completed', { sessionId })
    await vi.waitFor(() => {
      expect(calls.filter(call => call[0] === 'session/query')).toHaveLength(2)
    })
    expect(controller.getSnapshot().queuedPrompts).toEqual([])
  })

  it('refuses local shell admission while the shell is still connecting (v0.6.4 M03)', async () => {
    const controller = SessionController.pending(pendingTarget() as never)
    const shellId = controller.appendShell('pwd > startup-cwd')
    expect(await controller.awaitShellAdmission(shellId)).toBe(false)
    const { connection } = fakeConnection()
    await controller.attach(connection)
    const lateId = controller.appendShell('pwd')
    expect(await controller.awaitShellAdmission(lateId)).toBe(true)
  })

  /** The texts of every `session/query` the controller has sent, in order. */
  const queryTexts = (calls: unknown[][]): string[] =>
    calls.filter(call => call[0] === 'session/query')
      .map(call => (call[1] as { contentBlocks?: Array<{ text?: string }> })?.contentBlocks?.[0]?.text ?? '')

  it('runs a native slash command queued between two connecting prompts in exact order (v0.6.5 N03)', async () => {
    const controller = SessionController.pending(pendingTarget() as never)
    await controller.submit('first prompt')
    await controller.submit('/permission read-only', false)
    await controller.submit('second prompt')
    // Both follow-ups — the native command included — wait in the ordered queue.
    expect(controller.getSnapshot().queuedPrompts).toEqual(['/permission read-only', 'second prompt'])
    const { connection, calls, notify } = fakeConnection({
      'session/query': (params: any) => (
        params?.contentBlocks?.[0]?.text === '/permission read-only'
          ? { kind: 'command', execution: { commandId: 'cmd-perm' } }
          : { kind: 'prompt', messageId: 'm1' }
      ),
    })
    const sessionId = controller.getSnapshot().sessionId
    await controller.attach(connection)
    await vi.waitFor(() => { expect(queryTexts(calls)).toEqual(['first prompt']) })
    expect(controller.getSnapshot().queuedPrompts).toEqual(['/permission read-only', 'second prompt'])
    expect(controller.getSnapshot().hint).toBe('')

    // The first turn completes: the native command runs next, never `second`.
    notify('session.status', { sessionId, status: 'running' })
    notify('session.event', { sessionId, event: { type: 'turn/end', data: { reason: { kind: 'completed' } } } })
    notify('session.status', { sessionId, status: 'idle' })
    notify('session.query.completed', { sessionId })
    await vi.waitFor(() => { expect(queryTexts(calls)).toEqual(['first prompt', '/permission read-only']) })
    expect(controller.getSnapshot().queuedPrompts).toEqual(['second prompt'])
    expect(controller.getSnapshot().hint).toBe('')

    // The native command's own `session.query.completed` releases `second` (N03: a command
    // emits no `turn/end`, so its completion has to drain the queue).
    notify('session.query.completed', { sessionId, commandId: 'cmd-perm' })
    await vi.waitFor(() => {
      expect(queryTexts(calls)).toEqual(['first prompt', '/permission read-only', 'second prompt'])
    })
    expect(controller.getSnapshot().queuedPrompts).toEqual([])
    expect(controller.getSnapshot().hint).toBe('')
  })

  it('drains a prompt queued behind a leading connecting native command (v0.6.5 N03)', async () => {
    const controller = SessionController.pending(pendingTarget() as never)
    await controller.submit('/permission read-only', false)
    await controller.submit('prompt')
    expect(controller.getSnapshot().queuedPrompts).toEqual(['prompt'])
    const { connection, calls, notify } = fakeConnection({
      'session/query': (params: any) => (
        params?.contentBlocks?.[0]?.text === '/permission read-only'
          ? { kind: 'command', execution: { commandId: 'cmd-perm' } }
          : { kind: 'prompt', messageId: 'm1' }
      ),
    })
    const sessionId = controller.getSnapshot().sessionId
    await controller.attach(connection)
    await vi.waitFor(() => { expect(queryTexts(calls)).toEqual(['/permission read-only']) })
    expect(controller.getSnapshot().queuedPrompts).toEqual(['prompt'])
    // The command settles cleanly: the queued prompt drains right after it.
    notify('session.query.completed', { sessionId, commandId: 'cmd-perm' })
    await vi.waitFor(() => { expect(queryTexts(calls)).toEqual(['/permission read-only', 'prompt']) })
    expect(controller.getSnapshot().queuedPrompts).toEqual([])
  })

  it('parks queued prompts when a connecting native command fails (v0.6.5 N03)', async () => {
    // A failed completion payload parks the queue: the prompt never runs under a bad preset.
    const rejected = SessionController.pending(pendingTarget() as never)
    await rejected.submit('/permission invalid-preset', false)
    await rejected.submit('prompt')
    const rejectedFx = fakeConnection({
      'session/query': () => Promise.reject(new Error('unknown preset invalid-preset')),
    })
    await rejected.attach(rejectedFx.connection)
    await vi.waitFor(() => { expect(rejectedFx.calls.some(call => call[0] === 'session/query')).toBe(true) })
    await new Promise(resolve => { setImmediate(resolve) })
    expect(queryTexts(rejectedFx.calls)).toEqual(['/permission invalid-preset'])
    expect(rejected.getSnapshot().queuedPrompts).toEqual(['prompt'])

    // A completion reporting failure parks it too.
    const failed = SessionController.pending(pendingTarget() as never)
    await failed.submit('/permission invalid-preset', false)
    await failed.submit('prompt')
    const failedFx = fakeConnection({
      'session/query': () => ({ kind: 'command', execution: { commandId: 'cmd-bad' } }),
    })
    const sessionId = failed.getSnapshot().sessionId
    await failed.attach(failedFx.connection)
    await vi.waitFor(() => { expect(queryTexts(failedFx.calls)).toEqual(['/permission invalid-preset']) })
    failedFx.notify('session.query.completed', { sessionId, commandId: 'cmd-bad', ok: false, error: 'unknown preset' })
    await new Promise(resolve => { setImmediate(resolve) })
    await new Promise(resolve => { setImmediate(resolve) })
    expect(queryTexts(failedFx.calls)).toEqual(['/permission invalid-preset'])
    expect(failed.getSnapshot().queuedPrompts).toEqual(['prompt'])
  })

  it('keeps a failed-resume startup sequence parked until the restored head prompt itself is submitted (v0.6.5 N11)', async () => {
    const controller = SessionController.pending(pendingTarget() as never)
    controller.registerStartupTask(async () => false)
    await controller.submit('first prompt')
    await controller.submit('second prompt')
    const { connection, calls, notify } = fakeConnection({
      'session/query': () => ({ kind: 'prompt', messageId: 'm1' }),
    })
    await controller.attach(connection)
    await new Promise(resolve => { setImmediate(resolve) })
    const state = controller.getSnapshot()
    expect(state.restoredDraft).toBe('first prompt')
    expect(state.queuedPrompts).toEqual(['second prompt'])
    const sessionId = state.sessionId

    // The composer still holds an unrelated draft (`three`), so the restored head prompt
    // has not been adopted yet: submitting `three` must NOT release the parked follow-up.
    await controller.submit('three')
    notify('session.status', { sessionId, status: 'running' })
    notify('session.event', { sessionId, event: { type: 'turn/end', data: { reason: { kind: 'completed' } } } })
    notify('session.status', { sessionId, status: 'idle' })
    notify('session.query.completed', { sessionId })
    await new Promise(resolve => { setImmediate(resolve) })
    await new Promise(resolve => { setImmediate(resolve) })
    expect(queryTexts(calls)).toEqual(['three'])
    expect(controller.getSnapshot().queuedPrompts).toEqual(['second prompt'])

    // Once the composer is free it adopts `first prompt`; submitting it runs `first` and
    // only then drains `second`.
    expect(controller.takeRestoredDraft()).toBe('first prompt')
    expect(controller.takeRestoredDraft()).toBeUndefined()
    await controller.submit('first prompt')
    notify('session.status', { sessionId, status: 'running' })
    notify('session.event', { sessionId, event: { type: 'turn/end', data: { reason: { kind: 'completed' } } } })
    notify('session.status', { sessionId, status: 'idle' })
    notify('session.query.completed', { sessionId })
    await vi.waitFor(() => {
      expect(queryTexts(calls)).toEqual(['three', 'first prompt', 'second prompt'])
    })
    expect(controller.getSnapshot().queuedPrompts).toEqual([])
  })
})

describe('native command rows and command/done correlation (v0.6.5 review)', () => {
  const pendingTarget = (overrides: Record<string, unknown> = {}): {
    name: string; profile: string; dshHome: string; cwd: string; patches: string[]; env: Record<string, string>
  } => ({
    name: 'flare', profile: 'flare', dshHome: '/tmp', cwd: '/tmp', patches: [], env: {}, ...overrides,
  })
  const queryTexts = (calls: unknown[][]): string[] =>
    calls.filter(call => call[0] === 'session/query')
      .map(call => (call[1] as { contentBlocks?: Array<{ text?: string }> })?.contentBlocks?.[0]?.text ?? '')
  const commandRows = (controller: SessionController): string[] =>
    controller.getSnapshot().items
      .filter((item): item is Extract<ReturnType<SessionController['getSnapshot']>['items'][number], { kind: 'command' }> => item.kind === 'command')
      .map(item => item.text)

  it('refuses a native slash command while busy without logging a command row (v0.6.5 review)', async () => {
    const { connection, calls, notify } = fakeConnection({
      'session/query': () => ({ kind: 'prompt', messageId: 'm1' }),
    })
    const controller = new SessionController(connection)
    const sessionId = controller.getSnapshot().sessionId
    await controller.submit('one')
    notify('session.status', { sessionId, status: 'running' })
    const before = calls.filter(call => call[0] === 'session/query').length

    await controller.submit('/permission read-only', false, '/Permission read-only')
    expect(controller.getSnapshot().hint).toBe('still running')
    expect(calls.filter(call => call[0] === 'session/query')).toHaveLength(before)
    expect(commandRows(controller)).toEqual([])

    // The refused command never ran, so completing the turn leaves no phantom row either.
    notify('session.event', { sessionId, event: { type: 'turn/end', data: { reason: { kind: 'completed' } } } })
    notify('session.status', { sessionId, status: 'idle' })
    expect(commandRows(controller)).toEqual([])
  })

  it('logs a connecting native command only on the session where it dispatches (v0.6.5 review)', async () => {
    // Failed startup resume: the command never runs, so the transcript keeps no row for it.
    const failed = SessionController.pending(pendingTarget() as never)
    failed.registerStartupTask(async () => false)
    await failed.submit('/permission read-only', false, '/Permission read-only')
    expect(commandRows(failed)).toEqual([])
    const failedFx = fakeConnection()
    await failed.attach(failedFx.connection)
    await new Promise(resolve => { setImmediate(resolve) })
    expect(commandRows(failed)).toEqual([])
    expect(failedFx.calls.filter(call => call[0] === 'session/query')).toEqual([])
    // The restored draft keeps what the user typed rather than the canonical submission.
    expect(failed.getSnapshot().restoredDraft).toBe('/Permission read-only')

    // Successful startup resume: the row appears once the command dispatches, on the
    // resumed session, with the text the user typed rather than the canonical submission.
    const controller = SessionController.pending(pendingTarget({ cwd: '/tmp' }) as never)
    controller.registerStartupTask(async () => { await controller.resumeSession('old-session'); return true })
    await controller.submit('/permission read-only', false, '/Permission read-only')
    expect(commandRows(controller)).toEqual([])
    const { connection, calls } = fakeConnection({
      'session/query': () => ({ kind: 'command', execution: { commandId: 'cmd-perm' } }),
    })
    await controller.attach(connection)
    await vi.waitFor(() => { expect(queryTexts(calls)).toEqual(['/permission read-only']) })
    expect(controller.getSnapshot().sessionId).toBe('old-session')
    expect(commandRows(controller)).toEqual(['/Permission read-only'])
    const query = calls.find(call => call[0] === 'session/query')
    expect(query?.[1]).toMatchObject({ sessionId: 'old-session', contentBlocks: [{ type: 'text', text: '/permission read-only' }] })
  })

  it('logs a queued connecting native command when it drains, not while it waits (v0.6.5 review)', async () => {
    const controller = SessionController.pending(pendingTarget() as never)
    await controller.submit('first prompt')
    await controller.submit('/compact', false, '/Compact')
    expect(commandRows(controller)).toEqual([])
    const { connection, calls, notify } = fakeConnection({
      'session/query': (params: any) => (
        params?.contentBlocks?.[0]?.text === '/compact'
          ? { kind: 'command', execution: { commandId: 'cmd-compact' } }
          : { kind: 'prompt', messageId: 'm1' }
      ),
    })
    const sessionId = controller.getSnapshot().sessionId
    await controller.attach(connection)
    await vi.waitFor(() => { expect(queryTexts(calls)).toEqual(['first prompt']) })
    // Still queued: no row yet.
    expect(commandRows(controller)).toEqual([])

    notify('session.status', { sessionId, status: 'running' })
    notify('session.event', { sessionId, event: { type: 'turn/end', data: { reason: { kind: 'completed' } } } })
    notify('session.status', { sessionId, status: 'idle' })
    notify('session.query.completed', { sessionId })
    await vi.waitFor(() => { expect(queryTexts(calls)).toEqual(['first prompt', '/compact']) })
    expect(commandRows(controller)).toEqual(['/Compact'])
  })

  it('ignores an unrelated or stale command/done so it never parks the queue (v0.6.5 review)', async () => {
    const controller = SessionController.pending(pendingTarget() as never)
    await controller.submit('/permission read-only', false)
    await controller.submit('prompt')
    const { connection, calls, notify } = fakeConnection({
      'session/query': (params: any) => (
        params?.contentBlocks?.[0]?.text === '/permission read-only'
          ? { kind: 'command', execution: { commandId: 'cmd-ours' } }
          : { kind: 'prompt', messageId: 'm1' }
      ),
    })
    const sessionId = controller.getSnapshot().sessionId
    await controller.attach(connection)
    await vi.waitFor(() => { expect(queryTexts(calls)).toEqual(['/permission read-only']) })

    // A failure reported for some other command id (a stale event from another source) must
    // not mark this command failed: its clean completion still drains the queued prompt.
    notify('session.event', { sessionId, event: { type: 'command/done', data: { commandId: 'cmd-foreign', kind: 'error', text: 'foreign failed' } } })
    notify('session.query.completed', { sessionId, commandId: 'cmd-ours' })
    await vi.waitFor(() => { expect(queryTexts(calls)).toEqual(['/permission read-only', 'prompt']) })
    expect(controller.getSnapshot().queuedPrompts).toEqual([])
  })

  it('parks the queue when the correlated command/done or an anonymous one reports failure (v0.6.5 review)', async () => {
    // Correlated by commandId.
    const correlated = SessionController.pending(pendingTarget() as never)
    await correlated.submit('/permission invalid-preset', false)
    await correlated.submit('prompt')
    const correlatedFx = fakeConnection({
      'session/query': (params: any) => (
        params?.contentBlocks?.[0]?.text === '/permission invalid-preset'
          ? { kind: 'command', execution: { commandId: 'cmd-ours' } }
          : { kind: 'prompt', messageId: 'm1' }
      ),
    })
    const correlatedSession = correlated.getSnapshot().sessionId
    await correlated.attach(correlatedFx.connection)
    await vi.waitFor(() => { expect(queryTexts(correlatedFx.calls)).toEqual(['/permission invalid-preset']) })
    correlatedFx.notify('session.event', { sessionId: correlatedSession, event: { type: 'command/done', data: { commandId: 'cmd-ours', kind: 'error', text: 'unknown preset' } } })
    correlatedFx.notify('session.query.completed', { sessionId: correlatedSession, commandId: 'cmd-ours' })
    await new Promise(resolve => { setImmediate(resolve) })
    await new Promise(resolve => { setImmediate(resolve) })
    expect(queryTexts(correlatedFx.calls)).toEqual(['/permission invalid-preset'])
    expect(correlated.getSnapshot().queuedPrompts).toEqual(['prompt'])

    // Anonymous command/done while the command is the only one pending.
    const anonymous = SessionController.pending(pendingTarget() as never)
    await anonymous.submit('/permission invalid-preset', false)
    await anonymous.submit('prompt')
    const anonymousFx = fakeConnection({ 'session/query': () => ({}) })
    const anonymousSession = anonymous.getSnapshot().sessionId
    await anonymous.attach(anonymousFx.connection)
    await vi.waitFor(() => { expect(queryTexts(anonymousFx.calls)).toEqual(['/permission invalid-preset']) })
    anonymousFx.notify('session.event', { sessionId: anonymousSession, event: { type: 'command/done', data: { kind: 'error', text: 'unknown preset' } } })
    anonymousFx.notify('session.query.completed', { sessionId: anonymousSession })
    await new Promise(resolve => { setImmediate(resolve) })
    await new Promise(resolve => { setImmediate(resolve) })
    expect(queryTexts(anonymousFx.calls)).toEqual(['/permission invalid-preset'])
    expect(anonymous.getSnapshot().queuedPrompts).toEqual(['prompt'])
  })

  it('keeps a pre-receipt foreign command/done out of the in-flight command state (v0.6.5 review)', async () => {
    // A stale failure for some other command id arrives BEFORE our `session/query` receipt
    // names our command. Collecting the id must not mark our command failed on its own: our
    // receipt names a different id, so the clean completion still drains the queued prompt.
    const controller = SessionController.pending(pendingTarget() as never)
    await controller.submit('/permission read-only', false)
    await controller.submit('prompt')
    let releaseReceipt: ((value: unknown) => void) | undefined
    const receipt = new Promise((resolve) => { releaseReceipt = resolve })
    const { connection, calls, notify } = fakeConnection({
      'session/query': (params: any) => (
        params?.contentBlocks?.[0]?.text === '/permission read-only' ? receipt : { kind: 'prompt', messageId: 'm1' }
      ),
    })
    const sessionId = controller.getSnapshot().sessionId
    await controller.attach(connection)
    await vi.waitFor(() => { expect(queryTexts(calls)).toEqual(['/permission read-only']) })

    notify('session.event', { sessionId, event: { type: 'command/done', data: { commandId: 'cmd-foreign', kind: 'error', text: 'foreign failed' } } })
    releaseReceipt?.({ kind: 'command', execution: { commandId: 'cmd-ours' } })
    await new Promise(resolve => { setImmediate(resolve) })
    notify('session.query.completed', { sessionId, commandId: 'cmd-ours' })
    await vi.waitFor(() => { expect(queryTexts(calls)).toEqual(['/permission read-only', 'prompt']) })
    expect(controller.getSnapshot().queuedPrompts).toEqual([])

    // The same ordering with the matching id DOES mark the command failed and parks the
    // queued prompt behind it.
    const parked = SessionController.pending(pendingTarget() as never)
    await parked.submit('/permission invalid-preset', false)
    await parked.submit('prompt')
    let releaseParked: ((value: unknown) => void) | undefined
    const parkedReceipt = new Promise((resolve) => { releaseParked = resolve })
    const parkedFx = fakeConnection({
      'session/query': (params: any) => (
        params?.contentBlocks?.[0]?.text === '/permission invalid-preset' ? parkedReceipt : { kind: 'prompt', messageId: 'm1' }
      ),
    })
    const parkedSession = parked.getSnapshot().sessionId
    await parked.attach(parkedFx.connection)
    await vi.waitFor(() => { expect(queryTexts(parkedFx.calls)).toEqual(['/permission invalid-preset']) })

    parkedFx.notify('session.event', { sessionId: parkedSession, event: { type: 'command/done', data: { commandId: 'cmd-ours', kind: 'error', text: 'unknown preset' } } })
    releaseParked?.({ kind: 'command', execution: { commandId: 'cmd-ours' } })
    await new Promise(resolve => { setImmediate(resolve) })
    parkedFx.notify('session.query.completed', { sessionId: parkedSession, commandId: 'cmd-ours' })
    await new Promise(resolve => { setImmediate(resolve) })
    await new Promise(resolve => { setImmediate(resolve) })
    expect(queryTexts(parkedFx.calls)).toEqual(['/permission invalid-preset'])
    expect(parked.getSnapshot().queuedPrompts).toEqual(['prompt'])
  })
})

describe('v0.6.6 Piece 1: native-command steering, admission and completion correlation (G03, N13, A01)', () => {
  const target = (): {
    name: string; profile: string; dshHome: string; cwd: string; patches: string[]; env: Record<string, string>
  } => ({ name: 'flare', profile: 'flare', dshHome: '/tmp', cwd: '/tmp', patches: [], env: {} })
  const queryTexts = (calls: unknown[][]): string[] =>
    calls.filter(call => call[0] === 'session/query')
      .map(call => (call[1] as { contentBlocks?: Array<{ text?: string }> })?.contentBlocks?.[0]?.text ?? '')
  const steerTexts = (calls: unknown[][]): string[] =>
    calls.filter(call => call[0] === 'session/steer')
      .map(call => (call[1] as { contentBlocks?: Array<{ text?: string }> })?.contentBlocks?.[0]?.text ?? '')
  const enableSteer = (connection: unknown): void => {
    ;(connection as { capabilities: { dshTui: { methods: string[] } } }).capabilities.dshTui.methods.push('session/steer')
  }
  const settleMicrotasks = async (): Promise<void> => {
    for (let index = 0; index < 3; index += 1) await new Promise(resolve => { setImmediate(resolve) })
  }

  it('queues a steer behind an in-flight native command and parks it when the command fails (G03)', async () => {
    const { connection, calls, notify } = fakeConnection({
      'session/steer': () => ({ steered: true }),
      'session/query': (params: any) => (
        params?.contentBlocks?.[0]?.text === '/permission bad-value'
          ? { kind: 'command', execution: { commandId: 'cmd-perm' } }
          : { kind: 'prompt', messageId: 'm1' }
      ),
    })
    enableSteer(connection)
    const controller = new SessionController(connection)
    const sessionId = controller.getSnapshot().sessionId
    const submitting = controller.submit('/permission bad-value', false)
    // The native command is in flight synchronously: a steer arriving in the same tick is
    // queued behind it and never sent as `session/steer`.
    await controller.steer('two')
    expect(steerTexts(calls)).toEqual([])
    expect(controller.getSnapshot().queuedPrompts).toEqual(['two'])
    await submitting
    await settleMicrotasks()
    expect(queryTexts(calls)).toEqual(['/permission bad-value'])

    // The command fails: the queued prompt stays parked so it never runs under the
    // previous permission preset.
    notify('session.query.completed', { sessionId, commandId: 'cmd-perm', ok: false })
    await settleMicrotasks()
    expect(steerTexts(calls)).toEqual([])
    expect(queryTexts(calls)).toEqual(['/permission bad-value'])
    expect(controller.getSnapshot().queuedPrompts).toEqual(['two'])
  })

  it('drains a queued prompt after an in-flight native command succeeds (G03)', async () => {
    const { connection, calls, notify } = fakeConnection({
      'session/steer': () => ({ steered: true }),
      'session/query': (params: any) => (
        params?.contentBlocks?.[0]?.text === '/permission read-only'
          ? { kind: 'command', execution: { commandId: 'cmd-perm' } }
          : { kind: 'prompt', messageId: 'm1' }
      ),
    })
    enableSteer(connection)
    const controller = new SessionController(connection)
    const sessionId = controller.getSnapshot().sessionId
    const submitting = controller.submit('/permission read-only', false)
    await controller.steer('two')
    await submitting
    expect(steerTexts(calls)).toEqual([])
    expect(controller.getSnapshot().queuedPrompts).toEqual(['two'])

    notify('session.query.completed', { sessionId, commandId: 'cmd-perm' })
    await vi.waitFor(() => {
      expect(queryTexts(calls)).toEqual(['/permission read-only', 'two'])
    })
    expect(steerTexts(calls)).toEqual([])
    expect(controller.getSnapshot().queuedPrompts).toEqual([])
  })

  it('waits for the first session/query admission before steering (Residual N13)', async () => {
    let admitted = false
    let releaseQuery: ((value: unknown) => void) | undefined
    const firstQuery = new Promise((resolve) => {
      releaseQuery = (value) => { admitted = true; resolve(value) }
    })
    const { connection, calls } = fakeConnection({
      'session/query': () => firstQuery,
      'session/steer': (params: any) => {
        if (!admitted) return Promise.reject(new Error('unknown session'))
        return { steered: true, text: params?.contentBlocks?.[0]?.text }
      },
    })
    enableSteer(connection)
    const controller = new SessionController(connection)
    const submitting = controller.submit('one')
    const steering = controller.steer('two')
    // Let every microtask run while the query is still unresolved: no steer may go out
    // before the server has admitted the session.
    await settleMicrotasks()
    expect(steerTexts(calls)).toEqual([])
    releaseQuery?.({ kind: 'prompt', messageId: 'm1' })
    await Promise.all([submitting, steering])
    expect(steerTexts(calls)).toEqual(['two'])
    const notices = controller.getSnapshot().items.filter(item => item.kind === 'notice')
    expect(notices.some(item => (item as { text?: string }).text?.includes('steer failed') === true)).toBe(false)
  })

  it('removes an orphan steer echo and preserves the text when session/steer rejects (Residual N13)', async () => {
    // A still-running turn: the rejected text is queued behind it.
    const { connection } = fakeConnection({
      'session/steer': () => Promise.reject(new Error('unknown session')),
    })
    enableSteer(connection)
    const controller = new SessionController(connection)
    await controller.submit('one')
    await controller.steer('two')
    let state = controller.getSnapshot()
    expect(state.items.some(item => item.kind === 'user' && (item as { text?: string }).text === 'two')).toBe(false)
    expect(state.queuedPrompts).toEqual(['two'])
    expect(state.pendingEchoIds ?? []).toEqual([])

    // A turn that ends before the rejection lands restores the text as an editable draft.
    let endingNotify: ((method: string, params: unknown) => void) | undefined
    let endingSession = ''
    const ending = fakeConnection({
      'session/steer': () => {
        endingNotify?.('session.status', { sessionId: endingSession, status: 'idle' })
        return Promise.reject(new Error('unknown session'))
      },
    })
    enableSteer(ending.connection)
    const second = new SessionController(ending.connection)
    endingNotify = ending.notify
    endingSession = second.getSnapshot().sessionId
    await second.submit('one')
    ending.notify('session.status', { sessionId: endingSession, status: 'running' })
    await second.steer('two')
    const finalState = second.getSnapshot()
    expect(finalState.items.some(item => item.kind === 'user' && (item as { text?: string }).text === 'two')).toBe(false)
    expect(finalState.restoredDraft).toBe('two')
    expect(finalState.queuedPrompts).toEqual([])
  })

  it('ignores a failed session.query.completed for a foreign commandId (A01)', async () => {
    const { connection, calls, notify } = fakeConnection({
      'session/query': (params: any) => (
        params?.contentBlocks?.[0]?.text === '/permission read-only'
          ? { kind: 'command', execution: { commandId: 'cmd-ours' } }
          : { kind: 'prompt', messageId: 'm1' }
      ),
    })
    const controller = SessionController.pending(target() as never)
    await controller.submit('/permission read-only', false)
    await controller.submit('prompt')
    const sessionId = controller.getSnapshot().sessionId
    await controller.attach(connection)
    await vi.waitFor(() => { expect(queryTexts(calls)).toEqual(['/permission read-only']) })

    // A failed completion for another command id must not mark ours failed: its clean
    // completion still drains the queued prompt.
    notify('session.query.completed', { sessionId, commandId: 'cmd-foreign', ok: false })
    notify('session.query.completed', { sessionId, commandId: 'cmd-ours' })
    await vi.waitFor(() => { expect(queryTexts(calls)).toEqual(['/permission read-only', 'prompt']) })
    expect(controller.getSnapshot().queuedPrompts).toEqual([])
  })

  it('ignores a failed session.query.completed for a foreign commandId arriving before the receipt (A01)', async () => {
    let releaseReceipt: ((value: unknown) => void) | undefined
    const receipt = new Promise((resolve) => { releaseReceipt = resolve })
    const { connection, calls, notify } = fakeConnection({
      'session/query': (params: any) => (
        params?.contentBlocks?.[0]?.text === '/permission read-only' ? receipt : { kind: 'prompt', messageId: 'm1' }
      ),
    })
    const controller = SessionController.pending(target() as never)
    await controller.submit('/permission read-only', false)
    await controller.submit('prompt')
    const sessionId = controller.getSnapshot().sessionId
    await controller.attach(connection)
    await vi.waitFor(() => { expect(queryTexts(calls)).toEqual(['/permission read-only']) })

    // The failed completion for another command arrives before our receipt names ours:
    // recording it must not mark our command failed, so our own clean completion drains.
    notify('session.query.completed', { sessionId, commandId: 'cmd-foreign', ok: false })
    releaseReceipt?.({ kind: 'command', execution: { commandId: 'cmd-ours' } })
    await settleMicrotasks()
    notify('session.query.completed', { sessionId, commandId: 'cmd-ours' })
    await vi.waitFor(() => { expect(queryTexts(calls)).toEqual(['/permission read-only', 'prompt']) })
    expect(controller.getSnapshot().queuedPrompts).toEqual([])
  })

  it('keeps a pending failed-resume restored draft when a steer is rejected (v0.6.6 Piece 1 review)', async () => {
    const pendingTargetLocal = (): {
      name: string; profile: string; dshHome: string; cwd: string; patches: string[]; env: Record<string, string>
    } => target()
    const controller = SessionController.pending(pendingTargetLocal() as never)
    controller.registerStartupTask(async () => false)
    await controller.submit('first prompt')
    await controller.submit('second prompt')
    let notifyRef: ((method: string, params: unknown) => void) | undefined
    const { connection, notify } = fakeConnection({
      'session/query': () => ({ kind: 'prompt', messageId: 'm1' }),
      'session/steer': () => {
        const sessionId = controller.getSnapshot().sessionId
        notifyRef?.('session.status', { sessionId, status: 'idle' })
        return Promise.reject(new Error('unknown session'))
      },
      'session/cancel': () => ({}),
    })
    notifyRef = notify
    enableSteer(connection)
    await controller.attach(connection)
    await new Promise(resolve => { setImmediate(resolve) })
    let state = controller.getSnapshot()
    expect(state.restoredDraft).toBe('first prompt')
    expect(state.queuedPrompts).toEqual(['second prompt'])

    // The user submits the unrelated draft `three`, then a steer fails after the turn ended:
    // its text must not overwrite the pending startup draft neither flip N11's adoption flag.
    await controller.submit('three')
    notify('session.status', { sessionId: state.sessionId, status: 'running' })
    await controller.steer('four')
    state = controller.getSnapshot()
    expect(state.restoredDraft).toBe('first prompt')
    expect(state.queuedPrompts).toEqual(['second prompt', 'four'])
    expect(state.items.some(item => item.kind === 'user' && (item as { text?: string }).text === 'four')).toBe(false)
    // The adopted draft is still the startup prompt, so the parked queue stays parked until
    // it is actually submitted.
    expect(controller.takeRestoredDraft()).toBe('first prompt')
  })

  it('cancel() wakes a steer awaiting first-turn admission at once and drops its echo (v0.6.6 Piece 1 review)', async () => {
    let releaseQuery: ((value: unknown) => void) | undefined
    const firstQuery = new Promise((resolve) => { releaseQuery = resolve })
    const { connection, calls } = fakeConnection({
      'session/query': () => firstQuery,
      'session/steer': () => ({ steered: true }),
      'session/cancel': () => ({}),
    })
    enableSteer(connection)
    const controller = new SessionController(connection)
    const submitting = controller.submit('one')
    const steering = controller.steer('two')
    await settleMicrotasks()
    // The steer is parked on the first query's admission with its optimistic echo pending.
    expect(controller.getSnapshot().pendingEchoIds ?? []).toHaveLength(1)

    const cancelling = controller.cancel()
    // The steer resolves before the in-flight `session/query` ever settles.
    await steering
    const state = controller.getSnapshot()
    expect(state.pendingEchoIds ?? []).toEqual([])
    expect(state.items.some(item => item.kind === 'user' && (item as { text?: string }).text === 'two')).toBe(false)
    expect(steerTexts(calls)).toEqual([])

    releaseQuery?.({ kind: 'prompt', messageId: 'm1' })
    await Promise.all([submitting, cancelling])
  })
})
