import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { advertisedNotifications, bridgeCapabilities } from '../src/bridge/capabilities.js'
import { compactOneLineArgs, createDstBtwRunner, DST_BTW_ALLOWED_TOOLS, subscribeSubagentProgress, type SubagentProgressEvent } from '../src/bridge/dst.js'
import { exportSessionMarkdown } from '../src/core/export.js'
import { dstProfile } from '../src/profiles/dst/index.js'
import { flareProfile } from '../src/profiles/flare/index.js'
import {
  dstActivityStatus, dstFooterBadges, dstTodoDockLines, renderPlanExitResult, renderSubagentLane, renderTodoResult,
  todoListLines, TODO_DOCK_MAX_ROWS,
} from '../src/profiles/dst/render.js'
import { applyDstNotification, applyDstSessionEvent, askDstBtw, cancelDstBtw, dstState, emptyDstState, type DstState, type DstSubagentProgress, type DstSubagentStep, type DstTodo } from '../src/profiles/dst/state.js'
import type { ProfileExtension, ToolCallItem, ToolEntry } from '../src/profiles/types.js'
import { SessionController, type Item, type SessionState } from '../src/ui/controller.js'
import { FOOTER_SPINNER, activityLines, footerLine } from '../src/ui/chrome.js'
import { buildLogLines, cellWidth, createLogRenderCache, plain, type LogContext, type RenderedLine, type Span } from '../src/ui/lines.js'
import { PALETTES, SPINELESS_RAIL } from '../src/ui/theme.js'
import type { Connection } from '../src/dsh/connection.js'
import { makeProfileHost as fakeHost, sessionStateFactory } from './support/fixtures.js'

const PALETTE = PALETTES.dark

/** Every row every renderer returns must be exactly one screen row. */
function expectRowsFit(lines: RenderedLine[], width: number, label = 'rows'): void {
  for (const line of lines) {
    const text = plain(line.spans)
    expect(text, `${label}: a row carries an embedded newline: ${JSON.stringify(text)}`).not.toContain('\n')
    expect(cellWidth(text), `${label}: a row is wider than ${width}: ${JSON.stringify(text)}`).toBeLessThanOrEqual(width)
    if (line.decor !== undefined) {
      expect(line.decor, `${label}: decor exceeds the terminal width`).toBeLessThanOrEqual(width)
    }
  }
}

function rowTexts(lines: RenderedLine[]): string[] {
  return lines.map(line => plain(line.spans))
}

const stateWith = sessionStateFactory({
  sessionId: 's1', profile: 'dsh-base', dshProfile: 'dsh-tui',
  route: { provider: 'deepseek', model: 'deepseek-chat' },
  bridgeMethods: ['session/cancel', 'session/history'],
  profileExtension: undefined,
})

function logCtx(width: number, expanded = false, profileState?: DstState, now?: number): LogContext {
  return {
    width, thinking: 'titles', expanded, palette: PALETTE, profile: dstProfile,
    ...(profileState === undefined ? {} : { profileState }),
    ...(now === undefined ? {} : { now }),
  }
}

function foldEvents(
  events: Array<{ type: string; data?: Record<string, any> }>,
  replaying = false,
): { state: DstState; patchCount: number; patches: Array<Partial<SessionState>> } {
  const { host, patches, snapshot } = fakeHost(stateWith())
  for (const event of events) applyDstSessionEvent(event, host, { replaying })
  return { state: dstState(snapshot()), patchCount: patches.length, patches }
}

// ---- bridge: subagent progress ------------------------------------------------------------------------------------ //

interface FakeCtx {
  handlers: Map<string, Array<(...args: any[]) => void>>
  on(event: string, handler: (...args: any[]) => void): () => void
  get(name: string): unknown
  emit(event: string, ...args: any[]): void
}

function fakeCtx(options: { subagents?: boolean } = {}): FakeCtx {
  const handlers = new Map<string, Array<(...args: any[]) => void>>()
  return {
    handlers,
    on(event, handler) {
      const list = handlers.get(event) ?? []
      list.push(handler)
      handlers.set(event, list)
      return () => {
        handlers.set(event, (handlers.get(event) ?? []).filter(entry => entry !== handler))
      }
    },
    get(name) {
      if (options.subagents === false) return undefined
      return name === 'subagents' ? { start() { /* the service object is never called by the relay */ } } : undefined
    },
    emit(event, ...args) {
      for (const handler of [...(handlers.get(event) ?? [])]) handler(...args)
    },
  }
}

describe('bridge subagent progress (src/bridge/dst.ts)', () => {
  it('normalizes the child lifecycle into parent-scoped progress events', () => {
    const ctx = fakeCtx()
    const events: SubagentProgressEvent[] = []
    const dispose = subscribeSubagentProgress(ctx, event => events.push(event))
    expect(ctx.handlers.get('subagent/start')).toHaveLength(1)
    expect(ctx.handlers.get('subagent/end')).toHaveLength(1)
    expect(ctx.handlers.get('session/event')).toHaveLength(1)

    const info = { runId: 'run-1', id: 'child-1', parentSessionId: 'parent', provider: 'explorer', local: true }
    ctx.emit('subagent/start', info)
    expect(events).toEqual([
      {
        sessionId: 'parent', parentSessionId: 'parent', childId: 'child-1', targetSessionId: 'child-1',
        runId: 'run-1', provider: 'explorer', depth: 1, local: true, phase: 'start',
      },
    ])

    // A child session's tool call: the arguments are summarized, not echoed.
    ctx.emit('session/event', { id: 'child-1' }, {
      type: 'tool/call', data: { callId: 'c1', name: 'read', arguments: JSON.stringify({ path: 'src/a.ts', lines: 20 }) },
    })
    expect(events[1]).toEqual({
      sessionId: 'parent', parentSessionId: 'parent', childId: 'child-1', targetSessionId: 'child-1',
      runId: 'run-1', provider: 'explorer', depth: 1, local: true,
      phase: 'tool', tool: 'read', summary: 'src/a.ts 20',
    })

    ctx.emit('session/event', { id: 'child-1' }, { type: 'step/start', data: {} })
    expect(events[2]).toEqual({
      sessionId: 'parent', parentSessionId: 'parent', childId: 'child-1', targetSessionId: 'child-1',
      runId: 'run-1', provider: 'explorer', depth: 1, local: true, phase: 'step',
    })

    // Unrelated session events and child events that are not lane activity are not relayed;
    // assistant/message contributes a bounded text excerpt.
    ctx.emit('session/event', { id: 'someone-else' }, { type: 'tool/call', data: { name: 'bash', arguments: '{}' } })
    ctx.emit('session/event', { id: 'child-1' }, { type: 'assistant/message', data: { text: 'hi' } })
    ctx.emit('session/event', { id: 'child-1' }, { type: 'tool/result', data: {} })
    ctx.emit('session/event', undefined, { type: 'tool/call', data: { name: 'read', arguments: '{}' } })
    expect(events).toHaveLength(4)
    expect(events[3]).toMatchObject({ phase: 'message', text: 'hi' })

    // A failed child tool result is relayed as `tool-end` so the lane can draw its red cross
    // and pin the call in the compact tail (a successful result is not relayed).
    ctx.emit('session/event', { id: 'child-1' }, { type: 'tool/result', data: { error: { message: 'boom' } } })
    expect(events[4]).toMatchObject({
      sessionId: 'parent', childId: 'child-1', runId: 'run-1', provider: 'explorer', phase: 'tool-end', failed: true,
    })

    ctx.emit('subagent/end', { ...info, stopReason: 'completed' })
    expect(events[5]).toMatchObject({
      sessionId: 'parent', childId: 'child-1', runId: 'run-1', phase: 'end', stopReason: 'completed',
    })
    expect(events[5]?.durationMs).toBeGreaterThanOrEqual(0)

    // After the end the child is forgotten: its events are no longer relayed.
    ctx.emit('session/event', { id: 'child-1' }, { type: 'tool/call', data: { name: 'read', arguments: '{}' } })
    expect(events).toHaveLength(6)

    // The disposer detaches every listener, so a late event reaches nothing.
    dispose()
    expect(ctx.handlers.get('subagent/start')).toEqual([])
    expect(ctx.handlers.get('subagent/end')).toEqual([])
    expect(ctx.handlers.get('session/event')).toEqual([])
    expect(ctx.handlers.get('agent/status')).toEqual([])
    ctx.emit('subagent/start', info)
    expect(events).toHaveLength(6)
  })

  it('closes a tracked child even when the end payload omits its parent', () => {
    const ctx = fakeCtx()
    const events: SubagentProgressEvent[] = []
    const dispose = subscribeSubagentProgress(ctx, event => events.push(event))
    ctx.emit('subagent/start', { runId: 'run-7', id: 'kid-7', parentSessionId: 'parent', provider: 'explorer', local: true })
    ctx.emit('subagent/end', { id: 'kid-7', stopReason: 'aborted' })
    expect(events.at(-1)).toMatchObject({
      sessionId: 'parent', childId: 'kid-7', runId: 'run-7', provider: 'explorer', phase: 'end', stopReason: 'aborted',
    })
    dispose()
  })

  it('subscribes to nothing when the profile does not mount the subagents service', () => {
    const ctx = fakeCtx({ subagents: false })
    const events: SubagentProgressEvent[] = []
    const dispose = subscribeSubagentProgress(ctx, event => events.push(event))
    expect(ctx.handlers.size).toBe(0)
    dispose()
    dispose()
    // A context without `on` at all is tolerated too.
    expect(() => subscribeSubagentProgress(undefined, () => {})).not.toThrow()
  })

  it('tolerates malformed lifecycle payloads and listener failures', () => {
    const ctx = fakeCtx()
    const events: SubagentProgressEvent[] = []
    const dispose = subscribeSubagentProgress(ctx, event => events.push(event))
    ctx.emit('subagent/start', undefined)
    ctx.emit('subagent/start', { id: 'child-9' })
    ctx.emit('subagent/end', { id: 'child-9' })
    expect(events).toEqual([])
    dispose()

    // A listener that throws never breaks the run: the relay swallows it.
    const noisy = fakeCtx()
    const seen: SubagentProgressEvent[] = []
    const stop = subscribeSubagentProgress(noisy, event => {
      seen.push(event)
      throw new Error('listener exploded')
    })
    expect(() => noisy.emit('subagent/start', { id: 'c', parentSessionId: 'p', runId: 'r' })).not.toThrow()
    expect(seen).toHaveLength(1)
    stop()
  })

  it('compacts tool arguments into one clipped line', () => {
    expect(compactOneLineArgs(JSON.stringify({ path: 'src/a.ts', offset: 12 }))).toBe('src/a.ts 12')
    expect(compactOneLineArgs('{"query":"the\\nretry\\thelper"}')).toBe('the retry helper')
    expect(compactOneLineArgs('not json at all')).toBe('not json at all')
    expect(compactOneLineArgs('')).toBe('')
    expect(compactOneLineArgs(undefined)).toBe('')
    const long = compactOneLineArgs(JSON.stringify({ prompt: 'x'.repeat(400) }))
    expect(long.length).toBeLessThanOrEqual(120)
    expect(long.endsWith('…')).toBe(true)
  })

  it('advertises the subagent stream only for a profile that mounts the runner', () => {
    // The DSH-base profile (`dsh-base` + subagents + the agent loop's `agents`).
    const dst = bridgeCapabilities({
      sessionData: true, permissionPresets: true, agentPresets: true, subagents: true, agents: true,
    })
    expect(dst.notifications).toEqual(['dsh-tui/stream', 'dsh-tui/subagent-progress'])
    expect(dst.methods).not.toContain('flare/btw')
    // The DST `/btw` verbs need `agents` beside `sessionData`: the subagent runner on its
    // own advertises neither verb, so the pair is only offered where it can run.
    expect(dst.methods).toContain('dst/btw')
    expect(dst.methods).toContain('dst/btw-cancel')
    expect(bridgeCapabilities({
      sessionData: true, permissionPresets: true, agentPresets: true, subagents: true,
    }).methods).not.toContain('dst/btw')
    // A Flare profile mounts no subagent runner: its capabilities never advertise the channel.
    const flare = bridgeCapabilities({ flare: true })
    expect(flare.notifications).not.toContain('dsh-tui/subagent-progress')
    expect(advertisedNotifications({ flare: true })).not.toContain('dsh-tui/subagent-progress')
    expect(advertisedNotifications({ subagents: true })).toContain('dsh-tui/subagent-progress')
  })
})

// ---- state folding ------------------------------------------------------------------------------------------------ //

describe('dst state folding', () => {
  it('folds plan mode, goals and the todo list out of the durable session events', () => {
    const on = foldEvents([{ type: 'plan/mode', data: { active: true } }])
    expect(on.state.planActive).toBe(true)
    expect(on.patchCount).toBe(1)
    // The same mode again changes nothing, so no state update (and no re-render) happens.
    const again = foldEvents([
      { type: 'plan/mode', data: { active: true } },
      { type: 'plan/mode', data: { active: true } },
    ])
    expect(again.patchCount).toBe(1)
    // Off again.
    const off = foldEvents([
      { type: 'plan/mode', data: { active: true } },
      { type: 'plan/mode', data: { active: false } },
    ])
    expect(off.state.planActive).toBe(false)

    const created = foldEvents([{
      type: 'goal/change',
      data: {
        kind: 'goal/change', version: 1, operation: 'create', roundsStarted: 2,
        goal: { id: 'g1', objective: 'ship the retry fix', status: 'active', maxRounds: 8 },
      },
    }])
    expect(created.state.goal).toEqual({ id: 'g1', objective: 'ship the retry fix', status: 'active', roundsStarted: 2, maxRounds: 8 })

    // Each operation moves the status the way the runner does when the legacy payload
    // carries no `phase` of its own.
    expect(foldEvents([
      { type: 'goal/change', data: { operation: 'create', goal: { objective: 'g', status: 'active' }, roundsStarted: 0 } },
      { type: 'goal/change', data: { operation: 'pause', roundsStarted: 1 } },
    ]).state.goal).toMatchObject({ status: 'paused', roundsStarted: 1 })
    expect(foldEvents([
      { type: 'goal/change', data: { operation: 'create', goal: { objective: 'g', status: 'active' }, roundsStarted: 0 } },
      { type: 'goal/change', data: { operation: 'block', roundsStarted: 1 } },
      { type: 'goal/change', data: { operation: 'resume', roundsStarted: 1 } },
    ]).state.goal).toMatchObject({ status: 'active' })
    expect(foldEvents([
      { type: 'goal/change', data: { operation: 'create', goal: { objective: 'g', status: 'active' }, roundsStarted: 0 } },
      { type: 'goal/change', data: { operation: 'complete', roundsStarted: 3 } },
    ]).state.goal).toMatchObject({ status: 'complete', roundsStarted: 3 })
    // An edit keeps the goal, a clear drops it entirely (and leaves the rest alone).
    const edited = foldEvents([
      { type: 'plan/mode', data: { active: true } },
      { type: 'goal/change', data: { operation: 'create', goal: { objective: 'old', status: 'active' }, roundsStarted: 1 } },
      { type: 'goal/change', data: { operation: 'edit', goal: { objective: 'new', status: 'active' } } },
    ])
    expect(edited.state.goal?.objective).toBe('new')
    const cleared = foldEvents([
      { type: 'plan/mode', data: { active: true } },
      { type: 'goal/change', data: { operation: 'create', goal: { objective: 'g', status: 'active' }, roundsStarted: 1 } },
      { type: 'goal/change', data: { operation: 'clear' } },
    ])
    expect(cleared.state.goal).toBeUndefined()
    expect(cleared.state.planActive).toBe(true)
    // A goal change with no objective and no goal yet has nothing to show.
    expect(foldEvents([{ type: 'goal/change', data: { operation: 'edit', roundsStarted: 1 } }]).patchCount).toBe(0)

    // `todo/write` is a whole-list snapshot: the last write wins.
    const todos = foldEvents([
      { type: 'todo/write', data: { todos: [{ content: 'first', status: 'pending' }, { content: 'second', status: 'in_progress' }] } },
      { type: 'todo/write', data: { todos: [{ content: 'only', status: 'completed' }, { content: '', status: 'pending' }] } },
    ])
    expect(todos.state.todos).toEqual([{ content: 'only', status: 'completed' }])
    const clearedTodos = foldEvents([
      { type: 'todo/write', data: { todos: [{ content: 'one', status: 'pending' }] } },
      { type: 'todo/write', data: { todos: [] } },
    ])
    expect(clearedTodos.state.todos).toEqual([])
    // Rewriting the same list is not a change.
    expect(foldEvents([
      { type: 'todo/write', data: { todos: [{ content: 'one', status: 'pending' }] } },
      { type: 'todo/write', data: { todos: [{ content: 'one', status: 'pending' }] } },
    ]).patchCount).toBe(1)

    // Unrelated events leave the state alone.
    expect(foldEvents([{ type: 'assistant/message', data: {} }, { type: 'user/message', data: {} }]).patchCount).toBe(0)
  })

  it('folds the real @deepseek-ai/dsh-goal payloads (phase, maxGoalRounds, blockedReason, goal rounds)', () => {
    const snapshot = (over: Record<string, any>) => ({
      id: 'goal-1', revision: 1, objective: 'ship the retry fix', phase: 'active', maxGoalRounds: 12, ...over,
    })
    const created = foldEvents([{
      type: 'goal/change',
      data: { kind: 'goal/change', version: 1, operation: 'create', roundsStarted: 0, goal: snapshot({}) },
    }])
    // `phase` and `maxGoalRounds` are the runner's names; the profile keeps its own.
    expect(created.state.goal).toEqual({
      id: 'goal-1', objective: 'ship the retry fix', status: 'active', roundsStarted: 0, maxRounds: 12,
    })

    // An admitted goal message advances the round counter, one round per message.
    const withRound = foldEvents([
      { type: 'goal/change', data: { operation: 'create', roundsStarted: 0, goal: snapshot({}) } },
      { type: 'user/message', data: { content: [{ type: 'text', text: 'continue' }], source: { kind: 'goal', goalId: 'goal-1', revision: 1, round: 1 } } },
    ])
    expect(withRound.state.goal?.roundsStarted).toBe(1)
    expect(withRound.patchCount).toBe(2)
    // A round never moves the counter backwards, and a round for another goal is ignored.
    expect(foldEvents([
      { type: 'goal/change', data: { operation: 'create', roundsStarted: 3, goal: snapshot({}) } },
      { type: 'user/message', data: { source: { kind: 'goal', goalId: 'goal-1', revision: 1, round: 2 } } },
    ]).state.goal?.roundsStarted).toBe(3)
    const foreign = foldEvents([
      { type: 'goal/change', data: { operation: 'create', roundsStarted: 0, goal: snapshot({}) } },
      { type: 'user/message', data: { source: { kind: 'goal', goalId: 'goal-2', revision: 1, round: 1 } } },
    ])
    expect(foreign.state.goal?.roundsStarted).toBe(0)
    expect(foreign.patchCount).toBe(1)
    // Every other message is rejected on its source before any state is read.
    expect(foldEvents([{ type: 'user/message', data: { content: [], source: { kind: 'user' } } }]).patchCount).toBe(0)
    expect(foldEvents([{ type: 'user/message', data: {} }]).patchCount).toBe(0)
    expect(foldEvents([
      { type: 'user/message', data: { source: { kind: 'goal', goalId: 'goal-1', revision: 1, round: 1 } } },
    ]).patchCount).toBe(0)

    // pause / blocked (with the runner's `{ code, message }`) / complete carry their own phase.
    const blocked = foldEvents([
      { type: 'goal/change', data: { operation: 'create', roundsStarted: 0, goal: snapshot({}) } },
      {
        type: 'goal/change',
        data: {
          operation: 'block',
          roundsStarted: 2,
          goal: snapshot({
            revision: 2, phase: 'blocked',
            blockedReason: { code: 'needs-input', message: 'waiting on the API key' },
          }),
        },
      },
    ])
    expect(blocked.state.goal).toMatchObject({
      status: 'blocked', roundsStarted: 2, maxRounds: 12, blockedReason: 'waiting on the API key',
    })
    const resumed = foldEvents([
      { type: 'goal/change', data: { operation: 'create', roundsStarted: 0, goal: snapshot({}) } },
      { type: 'goal/change', data: { operation: 'pause', roundsStarted: 1, goal: snapshot({ revision: 2, phase: 'paused' }) } },
      { type: 'goal/change', data: { operation: 'resume', roundsStarted: 2, goal: snapshot({ revision: 3, phase: 'active' }) } },
    ])
    expect(resumed.state.goal).toMatchObject({ status: 'active', roundsStarted: 2 })
    expect(resumed.state.goal?.blockedReason).toBeUndefined()
    const completed = foldEvents([
      { type: 'goal/change', data: { operation: 'create', roundsStarted: 0, goal: snapshot({}) } },
      { type: 'goal/change', data: { operation: 'complete', roundsStarted: 4, goal: snapshot({ revision: 3, phase: 'complete' }) } },
    ])
    expect(completed.state.goal).toMatchObject({ status: 'complete', roundsStarted: 4 })
    // An edit that restates nothing (a new revision of the same snapshot) is not a change.
    expect(foldEvents([
      { type: 'goal/change', data: { operation: 'create', roundsStarted: 0, goal: snapshot({}) } },
      { type: 'goal/change', data: { operation: 'edit', roundsStarted: 0, goal: snapshot({ revision: 2 }) } },
    ]).patchCount).toBe(1)
    // A legacy log that only knew `status` / `maxRounds` still folds exactly as before.
    const legacy = foldEvents([{
      type: 'goal/change',
      data: { operation: 'create', roundsStarted: 1, goal: { objective: 'legacy', status: 'paused', maxRounds: 5 } },
    }])
    expect(legacy.state.goal).toEqual({ objective: 'legacy', status: 'paused', roundsStarted: 1, maxRounds: 5 })
  })

  it('replays a log into exactly the state the live session had', () => {
    const events = [
      { type: 'plan/mode', data: { active: true } },
      { type: 'goal/change', data: { operation: 'create', goal: { objective: 'ship', status: 'active', maxRounds: 5 }, roundsStarted: 1 } },
      { type: 'todo/write', data: { todos: [{ content: 'a', status: 'completed' }, { content: 'b', status: 'in_progress' }] } },
      { type: 'turn/end', data: {} },
      { type: 'goal/change', data: { operation: 'edit', roundsStarted: 2 } },
      { type: 'plan/mode', data: { active: false } },
    ]
    const live = foldEvents(events, false).state
    const replayed = foldEvents(events, true).state
    expect(replayed).toEqual(live)
    expect(live).toEqual({
      planActive: false,
      goal: { objective: 'ship', status: 'active', roundsStarted: 2, maxRounds: 5 },
      todos: [{ content: 'a', status: 'completed' }, { content: 'b', status: 'in_progress' }],
      subagents: {},
    })
  })

  it('retains finished subagents across turn/end while keeping plan, goal and todos', () => {
    const base = stateWith()
    const dst: DstState = {
      planActive: true,
      goal: { objective: 'g', status: 'active', roundsStarted: 1 },
      todos: [{ content: 'a', status: 'pending' }],
      subagents: {
        done: { childId: 'done', targetSessionId: 'done', runId: 'r1', status: 'done', steps: [], round: 2, startedAt: 1, durationMs: 40 },
        failed: { childId: 'failed', targetSessionId: 'failed', runId: 'r2', status: 'error', steps: [], round: 1, startedAt: 1 },
        live: { childId: 'live', targetSessionId: 'live', runId: 'r3', status: 'running', steps: [], round: 1, startedAt: 2 },
      },
    }
    const { host, snapshot } = fakeHost({ ...base, profileState: dst })
    applyDstSessionEvent({ type: 'turn/end', data: { reason: 'completed' } }, host)
    const next = dstState(snapshot())
    expect(Object.keys(next.subagents)).toEqual(['done', 'failed', 'live'])
    expect(next.planActive).toBe(true)
    expect(next.goal?.objective).toBe('g')
    expect(next.todos).toHaveLength(1)
    // A second turn/end with nothing finished is a no-op.
    const { host: quietHost, patches } = fakeHost({ ...base, profileState: { ...dst, subagents: { live: dst.subagents['live']! } } })
    applyDstSessionEvent({ type: 'turn/end', data: {} }, quietHost)
    expect(patches).toHaveLength(0)
  })

  it('folds the subagent progress stream into bounded live lanes', () => {
    const { host, snapshot } = fakeHost(stateWith())
    const send = (params: Record<string, any>, method = 'dsh-tui/subagent-progress'): boolean =>
      applyDstNotification(method, params, host)
    // Another profile's channel is not ours.
    expect(send({ childId: 'x' }, 'dsh-tui/worker-progress')).toBe(false)
    // A payload with no child id is consumed and ignored.
    expect(send({ phase: 'start' })).toBe(true)

    expect(send({ childId: 'kid', runId: 'r1', provider: 'explorer', phase: 'start' })).toBe(true)
    expect(dstState(snapshot()).subagents['kid']).toMatchObject({
      childId: 'kid', runId: 'r1', provider: 'explorer', status: 'running', steps: [], round: 0,
    })
    send({ childId: 'kid', runId: 'r1', phase: 'step' })
    expect(dstState(snapshot()).subagents['kid']?.round).toBe(1)
    send({ childId: 'kid', runId: 'r1', phase: 'tool', tool: 'read', summary: 'src/a.ts' })
    expect(dstState(snapshot()).subagents['kid']?.steps).toEqual([{ tool: 'read', args: 'src/a.ts', text: 'read src/a.ts' }])
    // A step with no tool is still shown (a plain text row).
    send({ childId: 'kid', runId: 'r1', phase: 'tool', summary: 'thinking about it' })
    expect(dstState(snapshot()).subagents['kid']?.steps.at(-1)).toEqual({ args: 'thinking about it', text: 'thinking about it' })
    // A payload that carries no readable step is ignored.
    send({ childId: 'kid', runId: 'r1', phase: 'tool' })
    expect(dstState(snapshot()).subagents['kid']?.steps).toHaveLength(2)
    // Unknown phases and unknown children do not invent lanes: only a `start` opens one.
    send({ childId: 'other', runId: 'r9', phase: 'step' })
    send({ childId: 'other', runId: 'r9', phase: 'tool', tool: 'read', summary: 'src/a.ts' })
    send({ childId: 'other', runId: 'r9', phase: 'end', stopReason: 'completed' })
    expect(dstState(snapshot()).subagents['other']).toBeUndefined()
    send({ childId: 'kid', runId: 'r1', phase: 'mystery' })

    // The step ring is bounded.
    for (let index = 0; index < 20; index += 1) {
      send({ childId: 'kid', runId: 'r1', phase: 'tool', tool: 'bash', summary: `cmd ${index}` })
    }
    const steps = dstState(snapshot()).subagents['kid']?.steps ?? []
    expect(steps).toHaveLength(12)
    expect(steps.at(-1)?.args).toBe('cmd 19')

    expect(send({ childId: 'kid', runId: 'r1', phase: 'end', stopReason: 'completed', durationMs: 1200 })).toBe(true)
    expect(dstState(snapshot()).subagents['kid']).toMatchObject({ status: 'done', stopReason: 'completed', durationMs: 1200 })
    // A failing stop reason is an error lane.
    send({ childId: 'kid2', runId: 'r2', phase: 'start' })
    send({ childId: 'kid2', runId: 'r2', phase: 'end', stopReason: 'error', durationMs: 10 })
    expect(dstState(snapshot()).subagents['kid2']?.status).toBe('error')
    // The end of an unknown child updates nothing.
    send({ childId: 'ghost', runId: 'r3', phase: 'end', stopReason: 'completed' })
    expect(dstState(snapshot()).subagents['ghost']).toBeUndefined()
  })

  it('marks the child call that reported a failure so the lane can draw and pin it', () => {
    const { host, snapshot } = fakeHost(stateWith())
    const send = (params: Record<string, any>): boolean => applyDstNotification('dsh-tui/subagent-progress', params, host)
    send({ childId: 'kid', runId: 'r1', phase: 'start' })
    send({ childId: 'kid', runId: 'r1', phase: 'tool', tool: 'bash', summary: 'pnpm lint' })
    send({ childId: 'kid', runId: 'r1', phase: 'tool', tool: 'read', summary: 'src/a.ts' })
    // A successful outcome says nothing new.
    send({ childId: 'kid', runId: 'r1', phase: 'tool-end', tool: 'read' })
    expect(dstState(snapshot()).subagents['kid']?.steps.every(step => step.failed !== true)).toBe(true)
    // A failed one marks the newest call of that tool only.
    send({ childId: 'kid', runId: 'r1', phase: 'tool-end', tool: 'bash', failed: true })
    const steps = dstState(snapshot()).subagents['kid']?.steps ?? []
    expect(steps[0]).toEqual({ tool: 'bash', args: 'pnpm lint', text: 'bash pnpm lint', failed: true })
    expect(steps[1]?.failed).toBeUndefined()
    // The failure survives an unrelated step arriving after it (and a later `tool-end`
    // without a `failed` flag changes nothing).
    send({ childId: 'kid', runId: 'r1', phase: 'tool', tool: 'read', summary: 'src/b.ts' })
    send({ childId: 'kid', runId: 'r1', phase: 'tool-end', tool: 'read' })
    expect(dstState(snapshot()).subagents['kid']?.steps[0]?.failed).toBe(true)
    expect(dstState(snapshot()).subagents['kid']?.steps[2]?.failed).toBeUndefined()
    // A `tool` payload that itself carries a failure hint is marked at once.
    send({ childId: 'kid', runId: 'r1', phase: 'tool', tool: 'bash', summary: 'false', exitCode: 1 })
    expect(dstState(snapshot()).subagents['kid']?.steps.at(-1)).toMatchObject({ tool: 'bash', failed: true })
  })

  it('answers an empty state for a session that never folded anything', () => {
    expect(dstState(undefined)).toEqual({ planActive: false, todos: [], subagents: {} })
    expect(dstState(stateWith())).toEqual(emptyDstState())
    expect(dstState({ profileState: 'not a state' as unknown as DstState })).toEqual(emptyDstState())
  })
})

// ---- dstProfile wiring (live session, resume replay, /new reset) -------------------------------------------------- //

/** A DSH-base bridge connection: no flare rows, no flare verbs. */
function fakeBridge(handlers: Record<string, (params: any) => unknown> = {}): {
  connection: Connection
  notify: (method: string, params: unknown) => void
} {
  let onNotification: (method: string, params: unknown) => void = () => {}
  let onRequest: (method: string, params: unknown) => Promise<unknown> = async () => ({})
  const connection = {
    profile: { name: 'dsh-base', dshProfile: 'dsh-tui', cwd: '/tmp', dshHome: '/tmp/.dsh', patches: [], env: {} },
    route: { provider: 'deepseek', model: 'deepseek-chat' },
    capabilities: { dshTui: { version: 1, methods: ['session/cancel', 'session/close', 'session/history', 'session/list'] } },
    serverInfo: { name: 'dsh', version: '0.0.0' },
    overlaySummary: { disabled: [], inserted: [], overridden: [], ignoredOverrides: [] },
    stderrLines: [],
    diagnostics: () => [],
    close: async () => { /* nothing to shut down in a fake */ },
    onExit() { /* no child process */ },
    client: {
      onNotification(handler: (method: string, params: unknown) => void) { onNotification = handler },
      onRequest(handler: (method: string, params: unknown) => Promise<unknown>) { onRequest = handler },
      request(method: string, params: unknown) {
        const handler = handlers[method]
        return Promise.resolve(handler === undefined ? {} : handler(params))
      },
    },
  } as unknown as Connection
  return { connection, notify: (method, params) => onNotification(method, params) }
}

describe('dstProfile session state (live, replay, reset)', () => {
  it('resolves the DST profile for a DSH-base bridge and folds live events through the controller', () => {
    const { connection, notify } = fakeBridge()
    const controller = new SessionController(connection)
    expect(controller.profile.id).toBe('dst')
    const sessionId = controller.getSnapshot().sessionId
    notify('session.event', { sessionId, event: { type: 'plan/mode', data: { active: true } } })
    notify('session.event', {
      sessionId,
      event: { type: 'goal/change', data: { operation: 'create', goal: { objective: 'finish phase 3', status: 'active' }, roundsStarted: 1 } },
    })
    notify('session.event', {
      sessionId,
      event: { type: 'todo/write', data: { todos: [{ content: 'wire lanes', status: 'in_progress' }, { content: 'ship', status: 'pending' }] } },
    })
    const state = controller.getSnapshot()
    expect(dstState(state).planActive).toBe(true)
    expect(dstState(state).goal?.objective).toBe('finish phase 3')
    expect(dstState(state).todos).toHaveLength(2)
    // The profile's own state rides in the core's opaque slot, never as core fields.
    expect(state.profileState).toEqual(dstState(state))
    expect(Object.keys(state)).not.toContain('todos')
  })

  it('folds the subagent progress stream and retains finished lanes at turn/end', () => {
    const { connection, notify } = fakeBridge()
    const controller = new SessionController(connection)
    const sessionId = controller.getSnapshot().sessionId
    notify('session.status', { sessionId, status: 'running' })
    notify('session.event', {
      sessionId,
      event: {
        type: 'tool/call', callId: 'sub-1', name: 'subagent',
        arguments: JSON.stringify({ agent: 'explorer', task: 'find the retry helper' }),
      },
    })
    notify('dsh-tui/subagent-progress', { sessionId, childId: 'kid', runId: 'r1', provider: 'explorer', phase: 'start' })
    notify('dsh-tui/subagent-progress', { sessionId, childId: 'kid', runId: 'r1', phase: 'step' })
    notify('dsh-tui/subagent-progress', { sessionId, childId: 'kid', runId: 'r1', phase: 'tool', tool: 'read', summary: 'src/a.ts' })
    // Another session's stream is ignored.
    notify('dsh-tui/subagent-progress', { sessionId: 'other', childId: 'kid2', runId: 'r2', phase: 'start' })
    const live = dstState(controller.getSnapshot()).subagents
    expect(Object.keys(live)).toEqual(['kid'])
    expect(live['kid']).toMatchObject({ status: 'running', round: 1, steps: [{ tool: 'read', args: 'src/a.ts', text: 'read src/a.ts' }] })

    notify('dsh-tui/subagent-progress', { sessionId, childId: 'kid', runId: 'r1', phase: 'end', stopReason: 'completed', durationMs: 900 })
    expect(dstState(controller.getSnapshot()).subagents['kid']).toMatchObject({ status: 'done', durationMs: 900 })
    notify('session.event', { sessionId, event: { type: 'turn/end', data: { reason: 'completed' } } })
    expect(dstState(controller.getSnapshot()).subagents['kid']).toMatchObject({ status: 'done', durationMs: 900 })
  })

  it('replays a resumed session log into plan mode, goal and todos, and clears them on /new', async () => {
    const log = [
      { type: 'plan/mode', data: { active: false } },
      { type: 'plan/mode', data: { active: true } },
      { type: 'goal/change', data: { operation: 'create', goal: { objective: 'ship phase 3', status: 'active', maxRounds: 6 }, roundsStarted: 2 } },
      { type: 'todo/write', data: { todos: [{ content: 'audit', status: 'completed' }, { content: 'ship', status: 'in_progress' }] } },
    ]
    const { connection, notify } = fakeBridge({
      'session/resume': () => ({}),
      'session/working-directory/get': () => ({ cwd: '/tmp' }),
      'session/history': () => ({ header: { cwd: '/tmp' }, events: log, total: log.length, nextCursor: null }),
    })
    const controller = new SessionController(connection)
    // Live state the session is about to leave behind: the resume must replace it, not merge.
    notify('session.event', { sessionId: controller.getSnapshot().sessionId, event: { type: 'plan/mode', data: { active: true } } })
    notify('session.event', {
      sessionId: controller.getSnapshot().sessionId,
      event: { type: 'todo/write', data: { todos: [{ content: 'stale item', status: 'pending' }] } },
    })
    await controller.resumeSession('earlier-session')
    const resumed = dstState(controller.getSnapshot())
    expect(resumed.planActive).toBe(true)
    expect(resumed.goal).toEqual({ objective: 'ship phase 3', status: 'active', roundsStarted: 2, maxRounds: 6 })
    expect(resumed.todos).toEqual([{ content: 'audit', status: 'completed' }, { content: 'ship', status: 'in_progress' }])
    expect(resumed.todos.some(todo => todo.content === 'stale item')).toBe(false)

    // `/new` drops every projection: nothing of the old session may show up in the new one.
    await controller.newSession()
    expect(controller.getSnapshot().profileState).toBeUndefined()
    expect(dstState(controller.getSnapshot())).toEqual(emptyDstState())
  })

  it('wires its hooks through the seam (event fold, reset, notification, command)', () => {
    const { host, snapshot } = fakeHost(stateWith())
    dstProfile.onSessionEvent?.({ type: 'plan/mode', data: { active: true } }, host, { replaying: false })
    expect(dstState(snapshot()).planActive).toBe(true)
    dstProfile.onSessionReset?.(host)
    expect(dstState(snapshot())).toEqual(emptyDstState())
    expect(dstProfile.onNotification?.('dsh-tui/subagent-progress', { childId: 'k', runId: 'r', phase: 'start' }, host)).toBe(true)
    expect(dstState(snapshot()).subagents['k']?.status).toBe('running')
    expect(dstProfile.onNotification?.('dsh-tui/worker-progress', { callId: 'c' }, host)).toBe(false)
  })

  it('leaves the Flare profile untouched: same id, its own lanes, none of the DST hooks', () => {
    expect(flareProfile.id).toBe('flare')
    // Flare folds its own durable `plugin:flare/worker` records but none of the DST
    // projections: a DST event leaves the Flare state empty, and Flare keeps its own
    // selector and lane tools.
    const { host: flareHost, snapshot: flareSnapshot } = fakeHost(stateWith())
    flareProfile.onSessionEvent?.({ type: 'plan/mode', data: { active: true } }, flareHost, { replaying: false })
    flareProfile.onSessionEvent?.({
      type: 'todo/write',
      data: { todos: [{ content: 'not Flare business', status: 'pending' }] },
    }, flareHost, { replaying: false })
    expect(flareSnapshot().profileState).toBeUndefined()
    // Flare renders only the permission preset badge, never DST's PLAN/goal/todos badges.
    expect(flareProfile.chrome?.footerBadges?.(stateWith({ permissionPreset: 'danger-full-access' }), 130))
      .toEqual([{ text: ' · perm danger-full-access', color: 'warn' }])
    expect(flareProfile.chrome?.footerBadges?.(stateWith({ permissionPreset: 'read-only' }), 130))
      .toEqual([{ text: ' · perm read-only', color: 'dim' }])
    expect(flareProfile.chrome?.footerBadges?.(stateWith({ permissionPreset: 'default' }), 130)).toEqual([])
    expect(flareProfile.chrome?.footerBadges?.(stateWith({ permissionPreset: 'danger-full-access' }), 100)).toEqual([])
    expect(flareProfile.tools?.isLaneTool?.('scout')).toBe(true)
    expect(flareProfile.tools?.isLaneTool?.('subagent')).toBeFalsy()
    expect(flareProfile.commands?.map(command => command.name)).toEqual(['/btw', '/servers', '/compaction'])
    // Neither profile claims the other's notification channel.
    const { host } = fakeHost(stateWith())
    expect(flareProfile.onNotification?.('dsh-tui/subagent-progress', { childId: 'k', runId: 'r', phase: 'start' }, host)).toBe(false)
    expect(dstProfile.onNotification?.('dsh-tui/worker-progress', { callId: 'c', phase: 'tool' }, host)).toBe(false)
    // The Flare bridge advertises no subagent stream; the DSH-base one advertises no Flare stream.
    expect(advertisedNotifications({ flare: true })).toEqual([
      'dsh-tui/stream', 'dsh-tui/worker-progress', 'dsh-tui/trunk-progress',
    ])
    expect(advertisedNotifications({ subagents: true })).toEqual([
      'dsh-tui/stream', 'dsh-tui/subagent-progress',
    ])
  })
})

// ---- footer badges ------------------------------------------------------------------------------------------------ //

function badgeText(state: SessionState, width: number): string {
  return dstFooterBadges(state, width).map(span => span.text).join('')
}

describe('dst footer badges', () => {
  const fullState = (): SessionState => stateWith({
    profileState: {
      planActive: true,
      goal: { objective: 'ship', status: 'active', roundsStarted: 3 },
      todos: [{ content: 'a', status: 'completed' }, { content: 'b', status: 'in_progress' }],
      subagents: {},
    } satisfies DstState,
    permissionPreset: 'yolo',
  })

  it('appends PLAN, goal, todo and permission badges at their own width floors', () => {
    expect(badgeText(fullState(), 50)).toBe(' · PLAN')
    expect(badgeText(fullState(), 89)).toBe(' · PLAN')
    expect(badgeText(fullState(), 90)).toBe(' · PLAN · goal r3')
    expect(badgeText(fullState(), 104)).toBe(' · PLAN · goal r3')
    expect(badgeText(fullState(), 105)).toBe(' · PLAN · goal r3 · todos 1/2')
    expect(badgeText(fullState(), 114)).toBe(' · PLAN · goal r3 · todos 1/2')
    expect(badgeText(fullState(), 115)).toBe(' · PLAN · goal r3 · todos 1/2 · perm yolo')
  })

  it('colors the badges by what they report', () => {
    const badges = dstFooterBadges(fullState(), 130)
    const byText = (text: string): Span | undefined => badges.find(badge => badge.text === text)
    expect(byText(' · PLAN')).toMatchObject({ color: 'accent', bold: true })
    expect(byText(' · goal r3')).toMatchObject({ color: 'code' })
    expect(byText(' · todos 1/2')).toMatchObject({ color: 'accent' })
    expect(byText(' · perm yolo')).toMatchObject({ color: 'warn' })

    const state = (extra: Partial<SessionState>): SessionState => stateWith({
      profileState: {
        planActive: false,
        goal: { objective: 'g', status: 'paused', roundsStarted: 1 },
        todos: [{ content: 'a', status: 'pending' }],
        subagents: {},
      } satisfies DstState,
      ...extra,
    })
    expect(badgeText(state({}), 130)).toBe(' · goal (paused) · todos 0/1')
    expect(badgeText(state({ permissionPreset: 'read-only' }), 130)).toBe(' · goal (paused) · todos 0/1 · perm read-only')
    expect(dstFooterBadges(state({ permissionPreset: 'read-only' }), 130).find(b => b.text.startsWith(' · perm'))?.color).toBe('dim')
    expect(dstFooterBadges(state({}), 130).find(b => b.text.startsWith(' · goal'))?.color).toBe('warn')

    const blocked = stateWith({
      profileState: { planActive: false, goal: { objective: 'g', status: 'blocked', roundsStarted: 1 }, todos: [], subagents: {} } satisfies DstState,
    })
    expect(badgeText(blocked, 130)).toBe(' · goal (blocked)')
    // A completed goal, a default preset and an all-done list add nothing.
    const finished = stateWith({
      profileState: {
        planActive: false,
        goal: { objective: 'g', status: 'completed', roundsStarted: 4 },
        todos: [{ content: 'a', status: 'completed' }],
        subagents: {},
      } satisfies DstState,
      permissionPreset: 'default',
    })
    expect(badgeText(finished, 130)).toBe('')
    // The current runner's phase for a finished goal is `complete`; it drops the badge
    // just the same (a resumed session reads either spelling out of its log).
    const finishedPhase = stateWith({
      profileState: { planActive: false, goal: { id: 'goal-1', objective: 'g', status: 'complete', roundsStarted: 4 }, todos: [], subagents: {} } satisfies DstState,
    })
    expect(badgeText(finishedPhase, 130)).toBe('')
    // Todos that are done but still have nothing in flight also stay hidden.
    const allDone = stateWith({
      profileState: { planActive: false, todos: [{ content: 'a', status: 'completed' }, { content: 'b', status: 'completed' }], subagents: {} } satisfies DstState,
    })
    expect(badgeText(allDone, 130)).toBe('')
  })

  it('lands in the core footer line after the identity spans', () => {
    const line = footerLine(fullState(), PALETTE, 140, { text: '? for shortcuts', flash: false }, 1000, dstProfile)
    const text = plain(line.spans)
    expect(text).toContain('PLAN')
    expect(text).toContain('goal r3')
    expect(text).toContain('todos 1/2')
    expect(text).toContain('perm yolo')
    // The plan badge comes before the goal badge, which comes before todos and permission.
    expect(text.indexOf('PLAN')).toBeLessThan(text.indexOf('goal r3'))
    expect(text.indexOf('goal r3')).toBeLessThan(text.indexOf('todos 1/2'))
    expect(text.indexOf('todos 1/2')).toBeLessThan(text.indexOf('perm yolo'))
  })

  it('drops the todo badge once turn/start marks the list stale', () => {
    const stale = stateWith({
      profileState: {
        planActive: false,
        todos: [{ content: 'a', status: 'in_progress' }],
        todosStale: true,
        subagents: {},
      } satisfies DstState,
    })
    expect(badgeText(stale, 130)).toBe('')
  })
})

// ---- todo dock --------------------------------------------------------------------------------------------------- //

describe('dst todo dock', () => {
  const todos: DstTodo[] = [
    { content: 'wire lanes', status: 'completed' },
    { content: 'write tests', status: 'in_progress' },
    { content: 'ship it', status: 'pending' },
  ]
  const dockState = (items: DstTodo[], extra: Partial<DstState> = {}): SessionState => stateWith({
    profileState: { planActive: false, todos: items, subagents: {}, ...extra } satisfies DstState,
  })

  it('stays hidden for empty lists, stale lists, and widths below 16', () => {
    expect(dstTodoDockLines(stateWith(), 100)).toEqual([])
    expect(dstTodoDockLines(dockState([]), 100)).toEqual([])
    expect(dstTodoDockLines(dockState(todos, { todosStale: true }), 100)).toEqual([])
    expect(dstTodoDockLines(dockState(todos), 15)).toEqual([])
    expect(dstTodoDockLines(dockState(todos), 16).length).toBeGreaterThan(0)
  })

  it('renders active todos expanded by default with header counts and status glyphs', () => {
    const lines = dstTodoDockLines(dockState(todos), 100)
    expect(rowTexts(lines)).toEqual([
      '  ▾ Todos 1/3 · 1 in progress · 1 pending · /todos',
      '  ✓ wire lanes',
      '  ◐ write tests',
      '  ○ ship it',
    ])
    expect(lines[1]?.decor).toBe(4)
    // Zero-count segments drop, as does the toggle hint on a medium terminal.
    const active = dstTodoDockLines(dockState([{ content: 'only active', status: 'in_progress' }]), 50)
    expect(rowTexts(active)[0]).toBe('  ▾ Todos 0/1 · 1 in progress')
    // Collapsed keeps the header shape without item rows.
    expect(rowTexts(dstTodoDockLines(dockState(todos, { todosCollapsed: true }), 100)))
      .toEqual(['  ▸ Todos 1/3 · 1 in progress · 1 pending · /todos'])
    // 24 columns still shows items; under 24 the dock is header-only.
    expect(dstTodoDockLines(dockState(todos), 24).length).toBeGreaterThan(1)
    expect(dstTodoDockLines(dockState(todos), 20)).toHaveLength(1)
  })

  it('caps the dock at TODO_DOCK_MAX_ROWS with a dim overflow row', () => {
    const many: DstTodo[] = Array.from({ length: 8 }, (_, index) => ({
      content: `item ${index + 1}`,
      status: index === 0 ? 'completed' : index === 1 ? 'in_progress' : 'pending',
    }))
    const lines = dstTodoDockLines(dockState(many), 100)
    expect(lines).toHaveLength(TODO_DOCK_MAX_ROWS)
    expect(rowTexts(lines)).toEqual([
      '  ▾ Todos 1/8 · 1 in progress · 6 pending · /todos',
      '  ✓ item 1',
      '  ◐ item 2',
      '  ○ item 3',
      '  ○ item 4',
      '    … +4 more',
    ])
    const five: DstTodo[] = Array.from({ length: 5 }, (_, index) => ({ content: `item ${index + 1}`, status: 'pending' }))
    const fitting = dstTodoDockLines(dockState(five), 100)
    expect(fitting).toHaveLength(TODO_DOCK_MAX_ROWS)
    expect(rowTexts(fitting).some(row => row.includes('more'))).toBe(false)
  })

  it('auto-collapses an all-completed list to one summary row regardless of expansion', () => {
    const done: DstTodo[] = [
      { content: 'a', status: 'completed' },
      { content: 'b', status: 'completed' },
    ]
    for (const collapsed of [undefined, true]) {
      const lines = dstTodoDockLines(dockState(done, collapsed === undefined ? {} : { todosCollapsed: collapsed }), 100)
      expect(rowTexts(lines)).toEqual(['  ✓ Todos 2/2 done'])
      expect(lines[0]?.spans.find(span => span.text === '✓ ')?.color).toBe('ok')
    }
  })

  it('folds turn/start into stale state, hides dock and badge, and clears stale on any write', () => {
    const one: DstTodo[] = [{ content: 'one', status: 'pending' }]
    const active = foldEvents([{ type: 'todo/write', data: { todos: one } }])
    expect(active.state.todosStale).toBeUndefined()
    const stale = foldEvents([
      { type: 'todo/write', data: { todos: one } },
      { type: 'turn/start', data: { turn: 2 } },
    ])
    expect(stale.state.todos).toEqual(one)
    expect(stale.state.todosStale).toBe(true)
    const staleState = stateWith({ profileState: stale.state })
    expect(dstTodoDockLines(staleState, 100)).toEqual([])
    expect(dstFooterBadges(staleState, 130)).toEqual([])
    // An identical write clears stale so the dock comes back.
    const revised = foldEvents([
      { type: 'todo/write', data: { todos: one } },
      { type: 'turn/start', data: { turn: 2 } },
      { type: 'todo/write', data: { todos: one } },
    ])
    expect(revised.state.todosStale).toBeUndefined()
    expect(dstTodoDockLines(stateWith({ profileState: revised.state }), 100).length).toBeGreaterThan(0)
    // A clear write hides immediately; turn/start on an empty list is a no-op.
    const cleared = foldEvents([
      { type: 'todo/write', data: { todos: one } },
      { type: 'todo/write', data: { todos: [] } },
    ])
    expect(cleared.state.todos).toEqual([])
    expect(dstTodoDockLines(stateWith({ profileState: cleared.state }), 100)).toEqual([])
    expect(foldEvents([{ type: 'turn/start', data: {} }]).patchCount).toBe(0)
    expect(foldEvents([
      { type: 'todo/write', data: { todos: one } },
      { type: 'turn/start', data: {} },
      { type: 'turn/start', data: {} },
    ]).patchCount).toBe(2)
  })

  it('replays todo/write and turn/start raw events into the same dock state', () => {
    const { host, snapshot } = fakeHost(stateWith({
      profileState: { planActive: false, todos: [{ content: 'stale item', status: 'pending' }], subagents: {} } satisfies DstState,
    }))
    dstProfile.onSessionReset?.(host)
    expect(dstState(snapshot()).todos).toEqual([])
    const events = [
      { type: 'todo/write', data: { todos: [{ content: 'a', status: 'completed' }, { content: 'b', status: 'in_progress' }] } },
      { type: 'turn/start', data: { turn: 2 } },
      { type: 'todo/write', data: { todos: [{ content: 'a', status: 'completed' }, { content: 'b', status: 'in_progress' }] } },
    ]
    for (const event of events) dstProfile.onSessionEvent?.(event, host, { replaying: true })
    const replayed = snapshot()
    const expected = stateWith({
      profileState: {
        planActive: false,
        todos: [{ content: 'a', status: 'completed' }, { content: 'b', status: 'in_progress' }],
        subagents: {},
      } satisfies DstState,
    })
    expect(rowTexts(dstTodoDockLines(replayed, 100))).toEqual(rowTexts(dstTodoDockLines(expected, 100)))
    // Replaying the same log without the final write leaves the dock stale-hidden.
    const { host: staleHost, snapshot: staleSnapshot } = fakeHost(stateWith())
    for (const event of events.slice(0, 2)) dstProfile.onSessionEvent?.(event, staleHost, { replaying: true })
    expect(dstTodoDockLines(staleSnapshot(), 100)).toEqual([])
  })

  it('keeps every dock row inside the terminal width', () => {
    const done: DstTodo[] = [{ content: 'a '.repeat(30).trim(), status: 'completed' }]
    const many: DstTodo[] = Array.from({ length: 8 }, (_, index) => ({
      content: `a long todo item number ${index + 1} that wraps at narrow widths`,
      status: index === 0 ? 'completed' : index === 1 ? 'in_progress' : 'pending',
    }))
    const states = [
      ['active', dockState(todos)],
      ['done', dockState(done)],
      ['many', dockState(many)],
      ['collapsed', dockState(todos, { todosCollapsed: true })],
    ] as const
    for (const width of [16, 24, 50, 63, 100]) {
      for (const [label, state] of states) {
        const lines = dstTodoDockLines(state, width)
        expect(lines.length, `${label}@${width}`).toBeLessThanOrEqual(TODO_DOCK_MAX_ROWS)
        expectRowsFit(lines, width, `${label}@${width}`)
      }
    }
  })
})

// ---- /todos command ----------------------------------------------------------------------------------------------- //

/** A controller stub that only answers what `/todos` uses. */
function commandController(state: SessionState): {
  controller: SessionController
  info: Span[][][]
  patches: Array<Partial<SessionState>>
  flashes: string[]
} {
  const info: Span[][][] = []
  const patches: Array<Partial<SessionState>> = []
  const flashes: string[] = []
  let current = state
  const controller = {
    getSnapshot: () => current,
    profileHost: {
      get state() { return current },
      set: (patch: Partial<SessionState>) => {
        patches.push(patch)
        current = { ...current, ...patch }
      },
      addNotice: () => {},
      append: () => {},
      nextItemId: () => 1,
      request: async () => ({}),
    },
    addInfo: (lines: Span[][] | string[]) => {
      info.push(lines.map(line => typeof line === 'string' ? [{ text: line }] : line))
    },
    flash: (text: string) => { flashes.push(text) },
  } as unknown as SessionController
  return { controller, info, patches, flashes }
}

describe('/todos command', () => {
  it('says there is nothing yet for an empty session', () => {
    const { controller, info } = commandController(stateWith())
    expect(dstProfile.handleCommand?.('/todos', '/todos', '', controller)).toBe(true)
    expect(info).toHaveLength(1)
    expect(info[0]?.map(spans => plain(spans)).join('\n')).toBe('No todos in this session yet.')
  })

  it('toggles todosCollapsed on an active dock and flashes the new state', () => {
    const state = stateWith({
      profileState: {
        planActive: false,
        todos: [
          { content: 'wire lanes', status: 'completed' },
          { content: 'write tests', status: 'in_progress' },
          { content: 'ship it', status: 'pending' },
        ],
        subagents: {},
      } satisfies DstState,
    })
    const { controller, info, patches, flashes } = commandController(state)
    expect(dstProfile.handleCommand?.('/todos', '/todos', '', controller)).toBe(true)
    expect(info).toEqual([])
    expect(patches).toHaveLength(1)
    expect(dstState(controller.getSnapshot()).todosCollapsed).toBe(true)
    expect(flashes).toEqual(['Todos collapsed · /todos to expand'])
    // A second invocation expands it again.
    expect(dstProfile.handleCommand?.('/todos', '/todos', '', controller)).toBe(true)
    expect(dstState(controller.getSnapshot()).todosCollapsed).toBe(false)
    expect(flashes).toEqual([
      'Todos collapsed · /todos to expand',
      'Todos expanded · /todos to collapse',
    ])
    expect(patches).toHaveLength(2)
  })

  it('falls back to the transcript card when the list is stale or all done', () => {
    const cases: Array<{ label: string; state: SessionState; rows: string[] }> = [
      {
        label: 'stale',
        state: stateWith({
          profileState: {
            planActive: false,
            todos: [
              { content: 'wire lanes', status: 'completed' },
              { content: 'write tests', status: 'in_progress' },
              { content: 'ship it', status: 'pending' },
            ],
            todosStale: true,
            subagents: {},
          } satisfies DstState,
        }),
        rows: ['✓ wire lanes', '◐ write tests', '○ ship it'],
      },
      {
        label: 'all done',
        state: stateWith({
          profileState: {
            planActive: false,
            todos: [
              { content: 'wire lanes', status: 'completed' },
              { content: 'ship it', status: 'completed' },
            ],
            subagents: {},
          } satisfies DstState,
        }),
        rows: ['✓ wire lanes', '✓ ship it'],
      },
    ]
    for (const entry of cases) {
      const { controller, info, patches, flashes } = commandController(entry.state)
      expect(dstProfile.handleCommand?.('/todos', '/todos', '', controller), entry.label).toBe(true)
      expect(patches, entry.label).toEqual([])
      expect(flashes, entry.label).toEqual([])
      const rows = (info[0] ?? []).map(spans => plain(spans))
      expect(rows, entry.label).toEqual(entry.rows)
      expectRowsFit((info[0] ?? []).map(spans => ({ spans })), 100, `/todos card (${entry.label})`)
    }
  })

  it('leaves every other command to the core', () => {
    const { controller, info } = commandController(stateWith())
    expect(dstProfile.handleCommand?.('/servers', '/servers', '', controller)).toBe(false)
    expect(dstProfile.handleCommand?.('/help', '/help', '', controller)).toBe(false)
    expect(info).toEqual([])
  })

  it('renders a checklist row behind the tool gutter for a todo_write result', () => {
    const todos: DstTodo[] = [{ content: 'a '.repeat(40).trim(), status: 'pending' }]
    const lines = todoListLines(todos, 60, ' │    ')
    expect(lines).toHaveLength(2)
    expect(plain(lines[0]!.spans).startsWith(' │    ○ ')).toBe(true)
    expect(plain(lines[1]!.spans).startsWith(' │      ')).toBe(true)
    expectRowsFit(lines, 60, 'todoListLines')
  })
})

// ---- activity line ------------------------------------------------------------------------------------------------ //

describe('dst activity status', () => {
  const call: ToolCallItem = {
    id: 2, kind: 'tool-call', callId: 'sub-1', name: 'subagent',
    args: JSON.stringify({ agent: 'explorer', task: 'find the retry helper' }), startedAt: 0,
  }
  const withChild = (child: Partial<DstSubagentProgress>): DstState => ({
    planActive: false,
    todos: [],
    subagents: {
      kid: {
        childId: 'kid', targetSessionId: 'kid', runId: 'r1', provider: 'explorer', status: 'running',
        steps: [{ tool: 'read', args: 'src/a.ts', text: 'read src/a.ts' }], round: 1, startedAt: 1,
        ...child,
      },
    },
  })

  it('reports the newest child tool step while a subagent call runs', () => {
    const state = stateWith({ status: 'running', inFlight: true, profileState: withChild({}) })
    expect(dstActivityStatus(state, call, 1000)).toEqual({ doing: 'Subagent · read src/a.ts' })
    // Without a reported step, the plain phrase is used.
    expect(dstActivityStatus(stateWith({ profileState: withChild({ steps: [] }) }), call, 1000))
      .toEqual({ doing: 'Running subagent' })
    // A finished child has no live progress to report.
    expect(dstActivityStatus(stateWith({ profileState: withChild({ status: 'done' }) }), call, 1000)).toBeUndefined()
    // No state at all, another tool, or no running tool: the core keeps its own phrase.
    expect(dstActivityStatus(stateWith(), call, 1000)).toBeUndefined()
    expect(dstActivityStatus(state, { ...call, name: 'bash' }, 1000)).toBeUndefined()
    expect(dstActivityStatus(state, undefined, 1000)).toBeUndefined()
    // Plan mode alone leaves the core's shimmer alone too.
    expect(dstActivityStatus(stateWith({ profileState: { ...emptyDstState(), planActive: true } }), undefined, 1000)).toBeUndefined()
  })

  it('reaches the core activity line through the profile hook', () => {
    const state = stateWith({
      items: [call],
      status: 'running', inFlight: true, runStartedAt: 0,
      profileState: withChild({}),
    })
    const lines = activityLines(state, PALETTE, 100, 2000, dstProfile)
    expect(plain(lines[1]?.spans ?? [])).toContain('Subagent · read src/a.ts')
  })
})

// ---- subagent lanes ----------------------------------------------------------------------------------------------- //

const subagentCall = (callId: string, args: Record<string, unknown>): ToolCallItem => ({
  id: 1, kind: 'tool-call', callId, name: 'subagent', args: JSON.stringify(args), startedAt: 0,
})

const subagentResult = (callId: string, output: string, status: 'ok' | 'error' = 'ok'): ToolEntry => ({
  call: subagentCall(callId, { agent: 'explorer', task: 'find the retry helper' }),
  result: { id: 2, kind: 'tool-result', callId, name: 'subagent', status, output, durationMs: 4200 },
})

const runningChild = (overrides: Partial<DstSubagentProgress> = {}): DstSubagentProgress => ({
  childId: 'kid', targetSessionId: 'kid', runId: 'r1', provider: 'explorer', status: 'running',
  steps: [
    { tool: 'read', args: 'src/a.ts', text: 'read src/a.ts' },
    { tool: 'bash', args: 'grep -n retry src', text: 'bash grep -n retry src' },
  ],
  round: 2, startedAt: 1, ...overrides,
})

const liveState = (subagents: Record<string, DstSubagentProgress>): DstState => ({
  planActive: false, todos: [], subagents,
})

describe('subagent lane rendering', () => {
  it('draws the lane through the active rail and drops every spine glyph on SPINELESS_RAIL', () => {
    const folds = {}
    const spinelessCtx: LogContext = { ...logCtx(100, false, liveState({ kid: runningChild() })), rail: SPINELESS_RAIL }
    const running = renderSubagentLane(
      { call: subagentCall('sub-1', { agent: 'explorer', task: 'find the retry helper' }) },
      spinelessCtx,
      folds,
    )!
    const rows = rowTexts(running)
    expect(rows[0]!.startsWith('  ⠋ Explorer')).toBe(true)
    for (const row of rows) expect(row).not.toMatch(/[│├╰─]/)
    for (const row of rows.slice(1)) expect(row.startsWith('    ')).toBe(true)
    expect(running[0]?.decor).toBe(SPINELESS_RAIL.branchWidth)
    expect(running.slice(1).every(line => line.decor === SPINELESS_RAIL.subrowWidth)).toBe(true)
    expectRowsFit(running, 100, 'spineless running lane')

    // Finished (expanded) lanes hang the markdown body off the same spineless subrow.
    const finished = renderSubagentLane(
      subagentResult('sub-2', 'found the retry helper in src/a.ts'),
      { ...logCtx(100, true, liveState({})), rail: SPINELESS_RAIL },
      folds,
    )!
    expect(rowTexts(finished)).not.toContain(expect.stringMatching(/[│├╰─]/))
    for (const row of rowTexts(finished).slice(1)) expect(row.startsWith('    ')).toBe(true)
    expectRowsFit(finished, 100, 'spineless finished lane')
    // Todo and plan cards follow the same rail.
    const todos: DstTodo[] = [{ content: 'wire lanes', status: 'completed' }]
    const card = renderTodoResult(
      { call: { id: 1, kind: 'tool-call', callId: 't1', name: 'todo_write', args: '{}', startedAt: 0 }, result: { id: 2, kind: 'tool-result', callId: 't1', name: 'todo_write', status: 'ok', output: 'ok' } },
      { ...logCtx(100, false, { ...liveState({}), todos }), rail: SPINELESS_RAIL },
      false,
      { kind: 'tool', key: 't1', expanded: true },
    )!
    for (const row of rowTexts(card)) { expect(row).not.toMatch(/[│├╰─]/); expect(row.startsWith('    ')).toBe(true) }
  })

  it('draws a running lane with a glyph header and the child tool rows on one unbroken rail', () => {
    const entry: ToolEntry = { call: subagentCall('sub-1', { agent: 'explorer', task: 'find the retry helper' }) }
    const folds = {}
    const ctx = logCtx(100, false, liveState({ kid: runningChild() }))
    const lines = renderSubagentLane(entry, ctx, folds)
    expect(lines).toBeDefined()
    const rows = rowTexts(lines!)
    // v0.5.4 header: the turn's own branch connector, bold spinner, bold Title-Case role and
    // the mission — the `│` at column 1 of the turn spine stays unbroken through the lane.
    expect(rows[0]!.startsWith(' ├─ ⠋ Explorer')).toBe(true)
    expect(rows[0]!.indexOf('├')).toBe(1)
    expect(rows[0]).toContain('find the retry helper')
    expect(rows[0]).toContain('running · r2 · bash grep -n retry src')
    // Every subrow hangs off the same spine column (` │    `), never a second shifted bar.
    expect(lines).toHaveLength(3)
    expect(rows.slice(1).every(row => row.startsWith(' │    '))).toBe(true)
    for (const row of rows.slice(1)) {
      expect(row.indexOf('│')).toBe(1)
      expect(row.slice(2).includes('│')).toBe(false)
    }
    expect(rows[1]).toContain('✓ Read src/a.ts')
    expect(rows[2]).toContain('⠋ Run grep -n retry src')
    expectRowsFit(lines!, 100, 'running lane')
    // Every row is the lane's click target.
    expect(lines?.every(line => line.click?.kind === 'tool')).toBe(true)
  })

  it('shows the newest five calls with an elision row, and every call when expanded', () => {
    const entry: ToolEntry = { call: subagentCall('sub-1', { agent: 'explorer', task: 'find x' }) }
    const step = (index: number): DstSubagentStep => ({ tool: 'read', args: `src/f${index}.ts`, text: `read src/f${index}.ts` })
    const seven = Array.from({ length: 7 }, (_, index) => step(index))
    const compact = renderSubagentLane(entry, logCtx(100, false, liveState({ kid: runningChild({ steps: seven }) })), {})!
    const rows = rowTexts(compact)
    // Header + elision + the newest five calls, all on the one spine.
    expect(compact).toHaveLength(7)
    expect(rows[1]).toBe(' │    … 2 earlier tool calls')
    // Single-character ellipsis with a space, never a three-dot run.
    expect(rows[1]).not.toContain('...')
    expect(rows[1]).not.toContain('..')
    expect(rows[2]).toContain('✓ Read src/f2.ts')
    expect(rows[6]).toContain('⠋ Read src/f6.ts')
    expectRowsFit(compact, 100, 'compact running lane')

    // One hidden call uses the singular wording.
    const oneHidden = renderSubagentLane(entry, logCtx(100, false, liveState({ kid: runningChild({ steps: seven.slice(0, 6) }) })), {})!
    expect(rowTexts(oneHidden)[1]).toContain('… 1 earlier tool call')

    // Expanded (ctrl+o or a click): every call, no elision row.
    const expanded = renderSubagentLane(entry, logCtx(100, true, liveState({ kid: runningChild({ steps: seven }) })), {})!
    expect(expanded).toHaveLength(1 + 7)
    expect(rowTexts(expanded).join('\n')).not.toContain('earlier tool call')

    // A child that has reported no steps yet draws the header alone.
    const empty = renderSubagentLane(entry, logCtx(100, false, liveState({ kid: runningChild({ steps: [] }) })), {})!
    expect(empty).toHaveLength(1)

    // Clicking a running lane folds the rolling view away entirely.
    const folded = renderSubagentLane(
      entry,
      logCtx(100, true, liveState({ kid: runningChild({ steps: seven }) })),
      { tools: new Map([['sub-1', false]]) },
    )!
    expect(folded).toHaveLength(1)
  })

  it('titles the role from the agent name and falls back to Subagent', () => {
    const named = renderSubagentLane(
      { call: subagentCall('sub-1', { agent: 'code-reviewer', task: 'review the diff' }) },
      logCtx(100, false, liveState({})),
      {},
    )!
    expect(rowTexts(named)[0]).toContain('⠋ Code Reviewer')
    expect(rowTexts(named)[0]).toContain('review the diff')
    const anonymous = renderSubagentLane(
      { call: { id: 1, kind: 'tool-call', callId: 'sub-2', name: 'subagent', args: '{}', startedAt: 0 } },
      logCtx(100, false, liveState({})),
      {},
    )!
    expect(rowTexts(anonymous)[0]).toContain('⠋ Subagent')
  })

  it('follows the child whose provider matches the lane, and the newest child otherwise', () => {
    const children = {
      a: runningChild({ childId: 'a', provider: 'reviewer', startedAt: 1, steps: [{ tool: 'read', args: 'review.ts', text: 'read review.ts' }] }),
      b: runningChild({ childId: 'b', provider: 'explorer', startedAt: 2, steps: [{ tool: 'read', args: 'explore.ts', text: 'read explore.ts' }] }),
    }
    const dst: DstState = { planActive: false, todos: [], subagents: children }
    const explorer = renderSubagentLane(
      { call: subagentCall('c1', { agent: 'explorer', task: 'find x' }) },
      logCtx(100, false, dst),
      {},
    )!
    expect(rowTexts(explorer).join('\n')).toContain('Read explore.ts')
    const reviewer = renderSubagentLane(
      { call: subagentCall('c2', { agent: 'reviewer', task: 'review x' }) },
      logCtx(100, false, dst),
      {},
    )!
    expect(rowTexts(reviewer).join('\n')).toContain('Read review.ts')
    // An unmatched agent follows the newest running child instead of showing nothing.
    const other = renderSubagentLane(
      { call: subagentCall('c3', { agent: 'writer', task: 'write x' }) },
      logCtx(100, false, dst),
      {},
    )!
    expect(rowTexts(other).join('\n')).toContain('Read explore.ts')
    // A finished child is not live progress: the lane shows its header alone.
    const finished: DstState = { planActive: false, todos: [], subagents: { b: runningChild({ status: 'done' }) } }
    const waiting = renderSubagentLane(
      { call: subagentCall('c4', { agent: 'explorer', task: 'find x' }) },
      logCtx(100, false, finished),
      {},
    )!
    expect(rowTexts(waiting).join('\n')).not.toContain('Read explore.ts')
    expect(waiting).toHaveLength(1)
    expect(rowTexts(waiting)[0]).toContain('⠋ Explorer')
  })

  it('renders a finished lane: header + duration, markdown when expanded, nothing when folded', () => {
    const entry = subagentResult('sub-1', '## Findings\n\nThe retry helper lives in **src/a.ts**.\n\n- line 12\n- line 30\n', 'ok')
    const folded = renderSubagentLane(entry, logCtx(100, false), {})!
    expect(folded).toHaveLength(1)
    expect(plain(folded[0]!.spans)).toContain('4.2s')
    expectRowsFit(folded, 100, 'folded lane')

    const open = renderSubagentLane(entry, logCtx(100, true), {})!
    const text = rowTexts(open).join('\n')
    expect(text).toContain('Findings')
    expect(text).toContain('The retry helper lives in src/a.ts.')
    expect(text).toContain('- line 12')
    expectRowsFit(open, 100, 'expanded lane')
    // Folded again by the fold override.
    const closed = renderSubagentLane(entry, logCtx(100, true), { tools: new Map([['sub-1', false]]) })!
    expect(closed).toHaveLength(1)
  })

  it('previews two error lines for a folded failure', () => {
    const entry = subagentResult('sub-1', 'line one\nline two\nboom: the child crashed\n', 'error')
    const folded = renderSubagentLane(entry, logCtx(100, false), {})!
    const rows = rowTexts(folded)
    expect(rows).toHaveLength(3)
    expect(rows[0]).toContain('failed')
    expect(rows[1]).toContain('line two')
    expect(rows[2]).toContain('boom: the child crashed')
    expect(folded.every(line => line.click !== undefined)).toBe(true)
    expectRowsFit(folded, 100, 'failed lane')
  })

  it('titles unknown tool verbs and keeps narration steps on the rail', () => {
    const entry: ToolEntry = { call: subagentCall('sub-1', { agent: 'explorer', task: 'find x' }) }
    const child = runningChild({
      steps: [
        { tool: 'web_search', args: 'retry helper docs', text: 'web_search retry helper docs' },
        { args: 'searching the docs', text: 'searching the docs' },
      ],
    })
    const rows = rowTexts(renderSubagentLane(entry, logCtx(100, false, liveState({ kid: child })), {})!)
    expect(rows[1]).toBe(' │    ✓ Web Search retry helper docs')
    // A narration step carries no tool glyph: a quiet `↳ text` row on the same spine rail.
    expect(rows[2]).toBe(' │    ↳ searching the docs')
  })

  it('keeps one screen row per line at every width from 4 to 120', () => {
    const entry: ToolEntry = { call: subagentCall('sub-1', { agent: 'explorer', task: 'find the retry helper across the repository' }) }
    const finished = subagentResult('sub-1', 'A long line of output '.repeat(8), 'ok')
    for (const width of [4, 8, 12, 20, 40, 80, 120]) {
      expectRowsFit(renderSubagentLane(entry, logCtx(width, false, liveState({ kid: runningChild() })), {})!, width, `running@${width}`)
      expectRowsFit(renderSubagentLane(entry, logCtx(width, true, liveState({ kid: runningChild() })), {})!, width, `expanded@${width}`)
      expectRowsFit(renderSubagentLane(finished, logCtx(width, false), {})!, width, `finished@${width}`)
      expectRowsFit(renderSubagentLane(finished, logCtx(width, true), {})!, width, `finished-open@${width}`)
    }
  })

  it('hangs the header on the turn branch and keeps breathing room before the notes', () => {
    const mission = 'find every place the retry helper is called, including the tests and the docs'
    const runningEntry: ToolEntry = { call: subagentCall('sub-1', { agent: 'explorer', task: mission }) }
    // A mission that fits keeps two spaces before the status notes; a long one is cut with
    // `…` and the notes survive whole behind the same gap, all behind the turn's ` ├─ `.
    const roomy = rowTexts(renderSubagentLane(runningEntry, logCtx(120, false, liveState({})), {})!)[0]!
    expect(roomy).toBe(` ├─ ⠋ Explorer ${mission}  running`)
    for (const width of [40, 60, 80]) {
      const rows = renderSubagentLane(runningEntry, logCtx(width, false, liveState({})), {})!
      const head = rowTexts(rows)[0]!
      expect(cellWidth(head)).toBeLessThanOrEqual(width)
      expect(head, `width=${width}`).toMatch(/^ ├─ ⠋ Explorer .*… {2}running$/)
      expectRowsFit(rows, width)
    }

    // The finished lane uses the same branch connector, bold glyph and gap before its duration.
    const finished = subagentResult('sub-1', 'done\n', 'ok')
    const okRow = rowTexts(renderSubagentLane(finished, logCtx(100, false), {})!)[0]!
    expect(okRow).toBe(' ├─ ✓ Explorer find the retry helper  4.2s')
    expect(okRow.indexOf('✓')).toBe(4)
    expect(okRow.indexOf('├')).toBe(1)
    const failed = subagentResult('sub-1', 'boom\n', 'error')
    const failRow = rowTexts(renderSubagentLane(failed, logCtx(100, false), {})!)[0]!
    expect(failRow.startsWith(' ├─ ✗ Explorer')).toBe(true)
    expect(failRow.indexOf('✗')).toBe(4)
  })

  it('declines every call that is not a subagent', () => {
    const entry: ToolEntry = { call: { id: 1, kind: 'tool-call', callId: 'b1', name: 'bash', args: '{}', startedAt: 0 } }
    expect(renderSubagentLane(entry, logCtx(100), {})).toBeUndefined()
  })

  it('animates the running lane spinner and elapsed time as the clock advances with no new child steps', () => {
    const frameAt = (now: number): string => FOOTER_SPINNER[Math.floor(now / 100) % FOOTER_SPINNER.length]!
    const entry: ToolEntry = { call: subagentCall('sub-1', { agent: 'explorer', task: 'find the retry helper' }) }
    // A child sitting on a long tool call: the progress object never changes, only the clock.
    const child = runningChild({ startedAt: 20_000 })
    const state = liveState({ kid: child })
    const first = renderSubagentLane(entry, logCtx(100, false, state, 21_000), {})!
    const second = renderSubagentLane(entry, logCtx(100, false, state, 21_400), {})!
    const firstRows = rowTexts(first)
    const secondRows = rowTexts(second)

    // Header: the branch connector stays on the spine, and the spinner glyph and elapsed
    // counter move with the clock.
    expect(firstRows[0]).toContain(` ├─ ${frameAt(21_000)} Explorer`)
    expect(secondRows[0]).toContain(` ├─ ${frameAt(21_400)} Explorer`)
    expect(firstRows[0]).not.toBe(secondRows[0])
    expect(firstRows[0]).toMatch(/find the retry helper {2}running · r2 · .* {2}1\.0s$/)
    expect(secondRows[0]).toMatch(/find the retry helper {2}running · r2 · .* {2}1\.4s$/)
    // The newest (in-flight) child call row turns its own spinner too; finished calls stay ✓,
    // and every row sits on the turn's one spine.
    const last = firstRows.length - 1
    expect(firstRows[last]).toBe(` │    ${frameAt(21_000)} Run grep -n retry src`)
    expect(secondRows[last]).toBe(` │    ${frameAt(21_400)} Run grep -n retry src`)
    expect(secondRows[1]).toBe(' │    ✓ Read src/a.ts')
    // No vertical jitter: the same rows, animated in place.
    expect(second).toHaveLength(first.length)

    // A lane with no child progress yet still animates and counts from its dispatch time.
    const dispatched: ToolEntry = {
      call: { id: 1, kind: 'tool-call', callId: 'sub-2', name: 'subagent', args: JSON.stringify({ agent: 'explorer', task: 'find x' }), startedAt: 30_000 },
    }
    const bare = rowTexts(renderSubagentLane(dispatched, logCtx(100, false, liveState({}), 32_500), {})!)
    expect(bare).toHaveLength(1)
    expect(bare[0]).toMatch(/^ ├─ [⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏] Explorer find x {2}running {2}2\.5s$/)

    // A clock-less render stays deterministic: first braille frame and no elapsed text.
    expect(rowTexts(renderSubagentLane(entry, logCtx(100, false, state), {})!)[0]).toContain(' ├─ ⠋ Explorer')
    expect(rowTexts(renderSubagentLane(entry, logCtx(100, false, state), {})!)[0]).not.toContain('1.0s')
    // Clamped to the terminal width at every narrow and wide size while the clock is set.
    for (let width = 4; width <= 120; width += 1) {
      expectRowsFit(renderSubagentLane(entry, logCtx(width, false, state, 21_000), {})!, width, `running w=${width}`)
      expectRowsFit(renderSubagentLane(entry, logCtx(width, true, state, 21_400), {})!, width, `expanded w=${width}`)
      expectRowsFit(renderSubagentLane(dispatched, logCtx(width, false, liveState({}), 32_500), {})!, width, `bare w=${width}`)
    }
  })

  it('pins an older failed child call in the compact tail and counts only hidden rows as elided', () => {
    const entry: ToolEntry = { call: subagentCall('sub-1', { agent: 'explorer', task: 'find x' }) }
    const step = (index: number, failed = false): DstSubagentStep => ({
      tool: 'read', args: `src/f${index}.ts`, text: `read src/f${index}.ts`, ...(failed ? { failed: true } : {}),
    })
    // Seven calls: the first failed, the six after it succeeded. The newest five show plus
    // the pinned failure — only the one call truly hidden counts as elided.
    const steps = [step(0, true), ...Array.from({ length: 6 }, (_value, index) => step(index + 1))]
    const compact = renderSubagentLane(entry, logCtx(100, false, liveState({ kid: runningChild({ steps }) })), {})!
    const rows = rowTexts(compact)
    expect(rows[1]).toBe(' │    … 1 earlier tool call')
    expect(rows[2]).toBe(' │    ✗ Read src/f0.ts')
    // The four finished calls after the pinned failure keep their green tick; the newest one
    // is the call the child is on now, so it carries the spinner frame.
    expect(rows.slice(3, 7)).toEqual(Array.from({ length: 4 }, (_value, index) => ` │    ✓ Read src/f${index + 2}.ts`))
    expect(rows[7]).toMatch(/^ │    [⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏] Read src\/f6\.ts$/)
    expectRowsFit(compact, 100, 'pinned failure lane')

    // The control: with no failure the newest five show and two are elided.
    const passingSteps = Array.from({ length: 7 }, (_value, index) => step(index))
    const passing = renderSubagentLane(entry, logCtx(100, false, liveState({ kid: runningChild({ steps: passingSteps }) })), {})!
    expect(rowTexts(passing)[1]).toBe(' │    … 2 earlier tool calls')
    expect(rowTexts(passing).join('\n')).not.toContain('✗')

    // Expanded, every call is listed once (the pinned failure included) with no elision row.
    const opened = renderSubagentLane(entry, logCtx(100, true, liveState({ kid: runningChild({ steps }) })), {})!
    expect(opened).toHaveLength(1 + 7)
    expect(rowTexts(opened).join('\n')).not.toContain('earlier tool call')
  })

  it('draws every finished lane row — header, expanded body and folded error preview — on the one spine', () => {
    const failed = subagentResult('sub-1', 'line one\nline two\nboom: the child crashed\n', 'error')
    const openRows = rowTexts(renderSubagentLane(failed, logCtx(100, true), {})!)
    expect(openRows[0]!.startsWith(' ├─ ✗ Explorer')).toBe(true)
    expect(openRows[0]!.indexOf('├')).toBe(1)
    for (const row of openRows.slice(1)) {
      expect(row.startsWith(' │    '), row).toBe(true)
      expect(row.indexOf('│')).toBe(1)
      expect(row.slice(2).includes('│')).toBe(false)
    }
    // The folded failure preview sits on the same spine.
    const foldedRows = rowTexts(renderSubagentLane(failed, logCtx(100, false), {})!)
    expect(foldedRows[0]!.startsWith(' ├─ ✗ Explorer')).toBe(true)
    for (const row of foldedRows.slice(1)) {
      expect(row.startsWith(' │    '), row).toBe(true)
      expect(row.indexOf('│')).toBe(1)
      expect(row.slice(2).includes('│')).toBe(false)
    }
    // A successful finished lane hangs its markdown body off the same spine.
    const ok = subagentResult('sub-1', '## Findings\n\nbody text\n', 'ok')
    const okRows = rowTexts(renderSubagentLane(ok, logCtx(100, true), {})!)
    expect(okRows[0]!.startsWith(' ├─ ✓ Explorer')).toBe(true)
    for (const row of okRows.slice(1)) {
      expect(row.startsWith(' │    '), row).toBe(true)
      expect(row.indexOf('│')).toBe(1)
      expect(row.slice(2).includes('│')).toBe(false)
    }
  })
})

// ---- todo_write / exit_plan_mode tool results --------------------------------------------------------------------- //

describe('tool result rendering (todo_write, exit_plan_mode)', () => {
  const call = (name: string, args: Record<string, unknown>, callId = 'c1'): ToolCallItem => ({
    id: 1, kind: 'tool-call', callId, name, args: JSON.stringify(args), startedAt: 0,
  })
  const entryFor = (name: string, args: Record<string, unknown>, output: string, status: 'ok' | 'error' = 'ok'): ToolEntry => ({
    call: call(name, args),
    result: { id: 2, kind: 'tool-result', callId: 'c1', name, status, output },
  })
  const target = { kind: 'tool', key: 'c1', expanded: true } as const

  it('renders a todo_write result as the session checklist', () => {
    const dst: DstState = {
      planActive: false,
      todos: [
        { content: 'wire lanes', status: 'completed' },
        { content: 'write tests', status: 'in_progress' },
        { content: 'ship', status: 'pending' },
      ],
      subagents: {},
    }
    const entry = entryFor('todo_write', { todos: [] }, 'Wrote 3 todos')
    const lines = renderTodoResult(entry, logCtx(100, true, dst), true, target)!
    expect(rowTexts(lines)).toEqual([' │    ✓ wire lanes', ' │    ◐ write tests', ' │    ○ ship'])
    expect(lines.every(line => line.click?.kind === 'tool')).toBe(true)
    expectRowsFit(lines, 100, 'todo result')
    // Collapsed: one summary row.
    const folded = renderTodoResult(entry, logCtx(100, true, dst), false, target)!
    expect(rowTexts(folded)).toEqual([' │    1/3 done'])
    // A call with its own todos keeps its snapshot even when a later turn updates state.
    const fromArgs = renderTodoResult(
      entryFor('todo_write', { todos: [{ content: 'from args', status: 'pending' }] }, 'ok'),
      logCtx(100, true, dst),
      true,
      target,
    )!
    expect(rowTexts(fromArgs)).toEqual([' │    ○ from args'])
    // A failed write leaves the core's error card alone.
    expect(renderTodoResult(entryFor('todo_write', { todos: [] }, 'boom', 'error'), logCtx(100, true, dst), true, target)).toBeUndefined()
    // Nothing to show at all declines too, and another tool is not ours.
    expect(renderTodoResult(entryFor('todo_write', { todos: [] }, 'ok'), logCtx(100, true), true, target)).toBeUndefined()
    expect(renderTodoResult(entryFor('web_search', { query: 'x' }, 'ok'), logCtx(100, true, dst), true, target)).toBeUndefined()
  })

  it('renders the submitted plan markdown for exit_plan_mode', () => {
    const plan = '# Ship it\n\nA **bold** step and a list:\n\n- first item\n- second item\n\n```ts\nconst x = 1\n```'
    const entry = entryFor('exit_plan_mode', { plan }, 'Plan mode exited')
    const lines = renderPlanExitResult(entry, logCtx(100, true), true, target)!
    const rows = rowTexts(lines)
    expect(rows.join('\n')).toContain('Ship it')
    expect(rows.join('\n')).toContain('A bold step and a list:')
    expect(rows.join('\n')).toContain('- first item')
    expect(rows.join('\n')).toContain('const x = 1')
    expect(rows.every(row => row.startsWith(' │    '))).toBe(true)
    expectRowsFit(lines, 100, 'plan card')
    // A collapsed card shows the plan's opening only.
    const folded = renderPlanExitResult(entry, logCtx(100, true), false, target)!
    expect(folded.length).toBeLessThan(lines.length)

    // The plan may also arrive in the result when the argument is empty.
    const fromResult = renderPlanExitResult(
      entryFor('exit_plan_mode', {}, JSON.stringify({ plan: '# From the result\n\nstep one' })),
      logCtx(100, true),
      true,
      target,
    )!
    expect(rowTexts(fromResult).join('\n')).toContain('From the result')
    const plainResult = renderPlanExitResult(entryFor('exit_plan_mode', {}, '# Plain markdown\n\nstep'), logCtx(100, true), true, target)!
    expect(rowTexts(plainResult).join('\n')).toContain('Plain markdown')
    // No plan anywhere: the core's own card stays.
    expect(renderPlanExitResult(entryFor('exit_plan_mode', {}, ''), logCtx(100, true), true, target)).toBeUndefined()
    expect(renderPlanExitResult(entryFor('todo_write', {}, 'x'), logCtx(100, true), true, target)).toBeUndefined()
  })
})

// ---- strict layout invariant -------------------------------------------------------------------------------------- //

describe('dst rendering keeps the fullscreen row invariant', () => {
  const WIDTHS = [50, 63, 100]

  /** A transcript with a running subagent lane, a finished one, a todo card and a plan card. */
  function dstTranscript(): Item[] {
    return [
      { id: 1, kind: 'user', text: 'fix the retry helper and ship it' },
      {
        id: 2, kind: 'tool-call', callId: 'sub-1', name: 'subagent', startedAt: 0,
        args: JSON.stringify({
          agent: 'explorer',
          task: 'find every place the retry helper is called, including the tests and the docs, and report back with line numbers',
        }),
      },
      {
        id: 3, kind: 'tool-call', callId: 'todo-1', name: 'todo_write', startedAt: 0,
        args: JSON.stringify({ todos: dstStateForTranscript().todos }),
      },
      { id: 4, kind: 'tool-result', callId: 'todo-1', name: 'todo_write', status: 'ok', output: 'ok', durationMs: 10 },
      {
        id: 5, kind: 'tool-call', callId: 'plan-1', name: 'exit_plan_mode', startedAt: 0,
        args: JSON.stringify({
          plan: '# Plan\n\n1. Find the **call sites**\n2. Patch them\n\n```ts\nexport const retry = (n: number) => n\n```',
        }),
      },
      { id: 6, kind: 'tool-result', callId: 'plan-1', name: 'exit_plan_mode', status: 'ok', output: 'exited', durationMs: 5 },
    ]
  }

  const dstStateForTranscript = (): DstState => ({
    planActive: true,
    todos: [
      { content: 'read the retry helper', status: 'completed' },
      { content: 'find the call sites, the tests and every doc reference to the retry helper', status: 'in_progress' },
      { content: 'patch them', status: 'pending' },
    ],
    subagents: {
      kid: runningChild({
        childId: 'kid',
        provider: 'explorer',
        steps: [
          { tool: 'read', args: 'src/very/long/path/that/keeps/going/and/going/retry.ts', text: 'read src/very/long/path/that/keeps/going/and/going/retry.ts' },
          { tool: 'bash', args: 'rg -n "retry helper" src test docs | head -50', text: 'bash rg' },
          { tool: 'grep', args: 'retryHelper', text: 'grep retryHelper' },
        ],
      }),
    },
  })

  it('holds for every DST renderer at 50, 63 and 100 columns', () => {
    const dst = dstStateForTranscript()
    const subagentEntry: ToolEntry = {
      call: subagentCall('sub-1', {
        agent: 'explorer',
        task: 'find every place the retry helper is called, including the tests and the docs',
      }),
    }
    const todoEntry: ToolEntry = {
      call: { id: 1, kind: 'tool-call', callId: 'todo-1', name: 'todo_write', args: '{}', startedAt: 0 },
      result: { id: 2, kind: 'tool-result', callId: 'todo-1', name: 'todo_write', status: 'ok', output: 'ok' },
    }
    const planEntry: ToolEntry = {
      call: {
        id: 1, kind: 'tool-call', callId: 'plan-1', name: 'exit_plan_mode', startedAt: 0,
        args: JSON.stringify({ plan: '# Plan\n\nA paragraph long enough to wrap several times on a narrow terminal, with **emphasis** and `code`.\n\n- a bullet\n- another bullet\n' }),
      },
      result: { id: 2, kind: 'tool-result', callId: 'plan-1', name: 'exit_plan_mode', status: 'ok', output: 'exited' },
    }
    const target = { kind: 'tool', key: 'sub-1', expanded: true } as const
    for (const width of WIDTHS) {
      expectRowsFit(todoListLines(dst.todos, width), width, `todoListLines@${width}`)
      expectRowsFit(todoListLines(dst.todos, width, ' │    '), width, `todoListLines+gutter@${width}`)
      expectRowsFit(renderTodoResult(todoEntry, logCtx(width, true, dst), true, target) ?? [], width, `todo result@${width}`)
      expectRowsFit(renderPlanExitResult(planEntry, logCtx(width, true), true, target) ?? [], width, `plan card@${width}`)
      expectRowsFit(
        renderSubagentLane(subagentEntry, logCtx(width, false, dst), {}) ?? [],
        width,
        `running lane@${width}`,
      )
      expectRowsFit(
        renderSubagentLane(subagentEntry, logCtx(width, true, dst), {}) ?? [],
        width,
        `expanded lane@${width}`,
      )
      expectRowsFit(
        renderSubagentLane(subagentResult('sub-1', 'A long line of output '.repeat(12), 'ok'), logCtx(width, true), {}) ?? [],
        width,
        `finished lane@${width}`,
      )
      expectRowsFit(
        renderSubagentLane(subagentResult('sub-1', 'boom '.repeat(60), 'error'), logCtx(width, false), {}) ?? [],
        width,
        `failed lane@${width}`,
      )
      // The activity line and the footer stay one row too.
      const runningState = stateWith({
        items: [subagentEntry.call],
        status: 'running', inFlight: true, runStartedAt: 0, profileState: dst, permissionPreset: 'yolo',
      })
      expectRowsFit(activityLines(runningState, PALETTE, width, 3000, dstProfile), width, `activity@${width}`)
      const footer = footerLine(runningState, PALETTE, width, { text: '? for shortcuts', flash: false }, 3000, dstProfile)
      expect(cellWidth(plain(footer.spans))).toBeLessThanOrEqual(width)
    }
  })

  it('holds across a whole rendered transcript through the core renderer', () => {
    const items = dstTranscript()
    for (const width of WIDTHS) {
      for (const expanded of [false, true]) {
        const state = stateWith({
          items, expanded: undefined, profileExtension: dstProfile, profileState: dstStateForTranscript(),
        } as Partial<SessionState>)
        const lines = buildLogLines(state, width, expanded, PALETTE)
        expectRowsFit(lines, width, `transcript@${width}/${expanded ? 'expanded' : 'folded'}`)
      }
    }
    // The lanes and cards really are what produced those rows.
    const open = rowTexts(buildLogLines(
      stateWith({ items, profileExtension: dstProfile, profileState: dstStateForTranscript() }),
      100, true, PALETTE,
    )).join('\n')
    expect(open).toContain('⠋ Explorer find every place')
    expect(open).toContain(' │    ◐ find the call sites')
    expect(open).toContain(' │    ✓ ')  // the todo card marks completed items
    expect(open).toContain('Plan')
  })

  it('re-renders the open turn when live subagent progress arrives, reusing the closed-turn prefix', () => {
    const cache = createLogRenderCache()
    const closedTurn: Item[] = [
      { id: 1, kind: 'user', text: 'first' },
      { id: 2, kind: 'assistant', text: 'done' },
      { id: 3, kind: 'turn-end', outcome: 'completed', durationMs: 1000 },
    ]
    const openTurn: Item[] = [
      { id: 4, kind: 'user', text: 'now delegate' },
      { id: 5, kind: 'tool-call', callId: 'sub-1', name: 'subagent', args: JSON.stringify({ agent: 'explorer', task: 'find x' }), startedAt: 0 },
    ]
    const items = [...closedTurn, ...openTurn]
    const oneStep = liveState({
      kid: runningChild({ steps: [{ tool: 'read', args: 'src/a.ts', text: 'read src/a.ts' }] }),
    })
    const twoSteps = liveState({
      kid: runningChild({
        steps: [
          { tool: 'read', args: 'src/a.ts', text: 'read src/a.ts' },
          { tool: 'bash', args: 'grep -n retry src', text: 'bash grep -n retry src' },
        ],
      }),
    })
    const render = (profileState: DstState): RenderedLine[] => buildLogLines(
      stateWith({ items, profileExtension: dstProfile, profileState }),
      100, false, PALETTE, {}, cache,
    )
    const first = render(oneStep)
    expect(rowTexts(first).join('\n')).toContain('Read src/a.ts')
    expect(rowTexts(first).join('\n')).not.toContain('Run grep -n retry src')

    // The same state object and the same items: the cached array is reused verbatim.
    const same = render(oneStep)
    expect(same).toBe(first)

    // A new step arrives: the lane re-renders, so the transcript does too.
    const updated = render(twoSteps)
    expect(updated).not.toBe(first)
    expect(rowTexts(updated).join('\n')).toContain('Run grep -n retry src')
    // The completed turn's rows are unchanged (the prefix was reused, not re-wrapped).
    expect(rowTexts(updated).slice(0, 3)).toEqual(rowTexts(first).slice(0, 3))

    // A split render still reports the live tail beginning at the open turn.
    const split = buildLogLines(stateWith({ items, profileExtension: dstProfile, profileState: twoSteps }), 100, false, PALETTE)
    const cacheB = createLogRenderCache()
    const splitCached = buildLogLines(stateWith({ items, profileExtension: dstProfile, profileState: twoSteps }), 100, false, PALETTE, {}, cacheB)
    expect(rowTexts(split)).toEqual(rowTexts(splitCached))
  })
})

/** Compile-time guard: the DST profile still satisfies the seam. */
const _dst: ProfileExtension = dstProfile
void _dst

// ---- DST /btw & /export parity ------------------------------------------------------------------------------------ //

describe('dst /btw side questions (profile + bridge runner)', () => {
  it('asks via dst/btw, streams steps from subagent-progress, renders markdown cards and cancels on Esc', async () => {
    const requests: Array<{ method: string; params?: unknown }> = []
    let resolveBtw: ((value: { output: string }) => void) | undefined
    const state = stateWith({ sessionId: 's1', bridgeMethods: ['dst/btw', 'dst/btw-cancel'] })
    const fake = fakeHost(state)
    fake.host.append = (item) => { fake.host.set({ items: [...fake.snapshot().items, item] }) }
    fake.host.request = (method: string, params?: unknown) => {
      requests.push({ method, params })
      if (method === 'dst/btw') return new Promise(resolve => { resolveBtw = resolve })
      if (method === 'dst/btw-cancel') return Promise.resolve({ cancelled: 1 })
      return Promise.resolve({})
    }

    // Empty question prints usage without making a request.
    await askDstBtw(fake.host, '   ')
    expect(requests).toEqual([])
    expect(fake.notices.at(-1)?.text).toBe('Usage: /btw <question>')

    // Live run: appends card, updates steps from dsh-tui/subagent-progress, resolves answer.
    const pending = askDstBtw(fake.host, 'where is retry defined?')
    const card = fake.snapshot().items.find((item): item is Extract<Item, { kind: 'btw' }> => item.kind === 'btw')
    expect(card).toMatchObject({ kind: 'btw', question: 'where is retry defined?', status: 'running' })
    expect(dstProfile.isActivityAnimating?.(fake.snapshot())).toBe(true)

    applyDstNotification('dsh-tui/subagent-progress', {
      childId: card!.btwId, phase: 'tool', tool: 'grep', summary: 'retry',
    }, fake.host)
    const updatedCard = fake.snapshot().items.find((item): item is Extract<Item, { kind: 'btw' }> => item.kind === 'btw')
    expect(updatedCard?.steps).toEqual(['grep retry'])
    // Progress for a btw card never invents a subagent lane.
    expect(dstState(fake.snapshot()).subagents).toEqual({})

    resolveBtw?.({ output: 'Defined in `src/retry.ts:12`.' })
    await pending
    const doneCard = fake.snapshot().items.find((item): item is Extract<Item, { kind: 'btw' }> => item.kind === 'btw')
    expect(doneCard).toMatchObject({ status: 'done', output: 'Defined in `src/retry.ts:12`.' })

    // Renders within width bounds and exports to Markdown.
    const rendered = dstProfile.items?.renderCustomItem?.(doneCard!, logCtx(60), {}) ?? []
    expect(rendered.length).toBeGreaterThan(2)
    expectRowsFit(rendered, 60, 'dst btw card')
    expect(rowTexts(rendered).join('\n')).toContain('Defined in src/retry.ts:12.')
    const exported = exportSessionMarkdown(fake.snapshot(), { profile: dstProfile })
    expect(exported).toContain('### Side question (`/btw`)')
    expect(exported).toContain('**Question:** where is retry defined?')
    expect(exported).toContain('Defined in `src/retry.ts:12`.')

    // Esc cancels a running card via dst/btw-cancel without falling through.
    const runningPending = askDstBtw(fake.host, 'second question')
    const controller = { profileHost: fake.host } as unknown as SessionController
    const escaped = await dstProfile.onEscape?.(fake.snapshot(), controller)
    expect(escaped).toEqual({ flash: 'btw cancelled' })
    expect(requests.at(-1)).toEqual({ method: 'dst/btw-cancel', params: { sessionId: 's1' } })
    resolveBtw?.({ output: 'late' })
    await runningPending
    const cancelledCard = fake.snapshot().items.filter((item): item is Extract<Item, { kind: 'btw' }> => item.kind === 'btw').at(-1)
    expect(cancelledCard?.status).toBe('cancelled')

    // Missing capability warns cleanly.
    const noCap = fakeHost(stateWith({ sessionId: 's1', bridgeMethods: ['session/cancel'] }))
    await askDstBtw(noCap.host, 'test')
    expect(noCap.notices.at(-1)?.text).toContain('dsh-tui bridge')
    expect(await cancelDstBtw(noCap.host)).toBe(false)
  })

  it('bridge runner forks completed turns in memory, enforces read-only tools, streams steps and disposes', async () => {
    const handlers = new Map<string, Array<(...args: any[]) => any>>()
    const notifications: Array<{ method: string; payload: unknown }> = []
    let disposed = false
    let sandboxModeSet: string | undefined
    let createdData: any
    let createdChildId = ''

    const ctx = {
      on(event: string, fn: (...args: any[]) => any) {
        const list = handlers.get(event) ?? []
        list.push(fn)
        handlers.set(event, list)
        return () => { handlers.set(event, (handlers.get(event) ?? []).filter(f => f !== fn)) }
      },
      get(name: string) {
        if (name === 'sessionData') return { kind: 'fake-session-data' }
        if (name === 'workingDirectory') return { get: () => '/repo', set: async () => {} }
        if (name === 'agents') {
          return {
            async createFromData(data: any, options: any) {
              createdData = data
              createdChildId = data.log.header.id
              const child = {
                id: createdChildId,
                session: { id: createdChildId },
                followup() {
                  // Simulate: blocked bash call, allowed read call, assistant reply, turn/end.
                  queueMicrotask(async () => {
                    const preExec = handlers.get('tools/pre-execute') ?? []
                    const bashVerdict = await preExec[0]({ name: 'bash', agent: child }, () => ({ kind: 'allow' }))
                    expect(bashVerdict).toMatchObject({ kind: 'deny' })
                    const readVerdict = await preExec[0]({ name: 'read', agent: child }, () => ({ kind: 'allow' }))
                    expect(readVerdict).toEqual({ kind: 'allow' })
                    expect(DST_BTW_ALLOWED_TOOLS.has('read')).toBe(true)
                    expect(DST_BTW_ALLOWED_TOOLS.has('bash')).toBe(false)

                    for (const fn of [...(handlers.get('session/event') ?? [])]) {
                      fn({ id: createdChildId }, { type: 'tool/call', data: { name: 'read', arguments: JSON.stringify({ path: 'README.md' }) } })
                      fn({ id: createdChildId }, { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'Answer from fork.' }] } } })
                      fn({ id: createdChildId }, { type: 'turn/end', data: { reason: 'completed' } })
                    }
                  })
                },
                cancel() {},
              }
              await options.setup?.(ctx, child)
              return { agent: child, async dispose() { disposed = true } }
            },
          }
        }
        return undefined
      },
    }

    const parentEvents = [
      { type: 'user/message', seq: 0, data: { content: [{ type: 'text', text: 'hi' }] } },
      { type: 'turn/end', seq: 1, data: { reason: 'completed' } },
      { type: 'user/message', seq: 2, data: { content: [{ type: 'text', text: 'in flight turn' }] } },
    ]
    const runner = createDstBtwRunner({
      ctx,
      agentFor: async () => ({
        session: { id: 'parent-1', seq: 3, header: { cwd: '/repo' }, readEvents: async () => parentEvents },
        model: { current: () => ({ provider: 'deepseek-official', model: 'deepseek-chat' }) },
      }),
      hasSession: id => id === 'parent-1',
      notify: (method, payload) => { notifications.push({ method, payload }) },
      dsh: {
        createUserMessage: input => input,
        ArraySessionData: class { constructor(public log: unknown, public service: unknown) {} },
        buildSessionHeader: (id, fields) => ({ id, ...(fields ?? {}) }),
        buildForkSeed: (events, at) => events.slice(0, at + 1),
        checkSessionLog: (_id, header, seed, inherited) => ({ header, seed, inherited }),
        setSandboxMode: (_session, mode) => { sandboxModeSet = mode },
      },
    })

    const result = await runner.request('dst/btw', {
      sessionId: 'parent-1', question: 'what is in README?', callId: 'btw-1',
    })
    expect(result).toEqual({ output: 'Answer from fork.' })
    expect(disposed).toBe(true)
    expect(sandboxModeSet).toBe('read-only')
    // Forked at completed turn/end seq 1 (excluding the in-flight seq 2 event).
    expect(createdData.log.inherited).toBe(2)
    expect(createdData.log.seed).toHaveLength(2)
    expect(notifications).toEqual([{
      method: 'dsh-tui/subagent-progress',
      payload: {
        sessionId: 'parent-1', childId: 'btw-1', runId: 'btw-1', provider: 'btw',
        phase: 'tool', tool: 'read', summary: 'README.md',
      },
    }])
    // Listeners were detached cleanly.
    expect(handlers.get('tools/pre-execute')).toEqual([])
    expect(handlers.get('session/event')).toEqual([])
  })

  it('enriches /export with todo_write checklists and exit_plan_mode plans', () => {
    const items: Item[] = [
      { id: 1, kind: 'tool-call', callId: 't1', name: 'todo_write', args: JSON.stringify({ todos: [{ content: 'build', status: 'completed' }, { content: 'test', status: 'in_progress' }] }), startedAt: 0 },
      { id: 2, kind: 'tool-result', callId: 't1', name: 'todo_write', status: 'ok', output: 'saved' },
      { id: 3, kind: 'tool-call', callId: 'p1', name: 'exit_plan_mode', args: JSON.stringify({ plan: '# Ship it\n\n- step 1' }), startedAt: 0 },
      { id: 4, kind: 'tool-result', callId: 'p1', name: 'exit_plan_mode', status: 'ok', output: 'approved' },
    ]
    const md = exportSessionMarkdown(stateWith({ items }), { profile: dstProfile })
    expect(md).toContain('**Checklist:**\n\n- [x] build\n- [ ] test _(in progress)_')
    expect(md).toContain('**Plan:**\n\n# Ship it\n\n- step 1')
  })
})

/**
 * A fake bridge context for the `/btw` runner tests: listeners by event name (honouring
 * `{ prepend: true }`), plus the `agents`, `sessionData` and `workingDirectory` services.
 */
function btwRunnerHarness(options: {
  /** Runs once the parent message is delivered to the fake child agent. */
  drive?: (tools: { emit: (event: string, ...args: any[]) => void; child: any }) => void | Promise<void>
  /** The child context handed to `createFromData`'s setup hook (defaults to the bridge ctx). */
  childCtx?: (ctx: any, child: any) => any
  /** Called with the notification list so a test can assert the streamed steps. */
  onNotify?: (notifications: Array<{ method: string; payload: unknown }>) => void
  /** Awaited inside `agentFor` before the parent agent resolves (a startup-await gate). */
  agentForGate?: () => Promise<void>
  /** Whether the fake connection claims to hold a session (default: only `parent-1`). */
  hasSession?: (sessionId: string) => boolean
  /** The parent transcript the fork reads (default: one completed turn). */
  parentEvents?: Array<Record<string, unknown>>
  /** Overrides for the dynamically loaded DSH session/message primitives (default: fakes). */
  dsh?: Record<string, any>
} = {}) {
  const handlers = new Map<string, Array<(...args: any[]) => any>>()
  const notifications: Array<{ method: string; payload: unknown }> = []
  const state = {
    disposed: false,
    childId: '',
    sandboxMode: undefined as string | undefined,
    /** Every header the runner built, in call order. */
    headers: [] as Array<Record<string, unknown>>,
    /** How many ephemeral child agents were created. */
    created: 0,
    /** Whether the fake child's `cancel()` was invoked. */
    childCancelled: false,
  }
  const emit = (event: string, ...args: any[]): void => {
    for (const handler of [...(handlers.get(event) ?? [])]) handler(...args)
  }
  const ctx: any = {
    on(event: string, fn: (...args: any[]) => any, opts?: { prepend?: boolean }) {
      const list = handlers.get(event) ?? []
      if (opts?.prepend === true) list.unshift(fn)
      else list.push(fn)
      handlers.set(event, list)
      return () => { handlers.set(event, (handlers.get(event) ?? []).filter(entry => entry !== fn)) }
    },
    get(name: string) {
      if (name === 'sessionData') return { kind: 'fake-session-data' }
      if (name === 'workingDirectory') return { get: () => '/repo', set: async () => {} }
      if (name !== 'agents') return undefined
      return {
        async createFromData(data: any, createOptions: any) {
          state.childId = data.log.header.id
          state.created += 1
          const child: any = {
            id: state.childId,
            session: { id: state.childId },
            followup() {
              queueMicrotask(() => { void Promise.resolve(options.drive?.({ emit, child })) })
            },
            cancel() { state.childCancelled = true },
          }
          await createOptions.setup?.(options.childCtx?.(ctx, child) ?? ctx, child)
          return { agent: child, async dispose() { state.disposed = true } }
        },
      }
    },
  }
  const parentEvents = options.parentEvents ?? [
    { type: 'user/message', seq: 0, data: { content: [{ type: 'text', text: 'hi' }] } },
    { type: 'turn/end', seq: 1, data: { reason: { kind: 'completed' } } },
  ]
  const runner = createDstBtwRunner({
    ctx,
    agentFor: async () => {
      await options.agentForGate?.()
      return {
        session: { id: 'parent-1', seq: 2, header: { cwd: '/repo' }, readEvents: async () => parentEvents },
        model: { current: () => ({ provider: 'deepseek-official', model: 'deepseek-chat' }) },
      }
    },
    hasSession: options.hasSession ?? (id => id === 'parent-1'),
    notify: (method, payload) => {
      notifications.push({ method, payload })
      options.onNotify?.(notifications)
    },
    dsh: {
      createUserMessage: input => input,
      ArraySessionData: class { constructor(public log: unknown, public service: unknown) {} },
      buildSessionHeader: (id, fields) => {
        const header = { id, ...(fields ?? {}) }
        state.headers.push(header)
        return header
      },
      buildForkSeed: (events, at) => events.slice(0, at + 1),
      checkSessionLog: (_id, header, seed, inherited) => ({ header, seed, inherited }),
      setSandboxMode: (_session, mode) => { state.sandboxMode = mode },
      ...(options.dsh ?? {}),
    },
  })
  return { runner, handlers, notifications, state, emit, ctx }
}

const ask = (runner: ReturnType<typeof createDstBtwRunner>) =>
  runner.request('dst/btw', { sessionId: 'parent-1', question: 'why?', callId: 'btw-1' })

describe('dst /btw runner: failed turns and read-only tool enforcement (review H2, H3)', () => {
  it('fails the run when the child turn ends with a real error reason (H2)', async () => {
    // Real dsh ends a failed turn with `reason: { kind: 'error', error: { message, code } }`;
    // the runner only looked for a never-emitted `session/event` of type `error`, so a failed
    // /btw resolved as an empty `✓ done`.
    const failing = btwRunnerHarness({
      drive: ({ emit, child }) => {
        emit('session/event', { id: child.id }, { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'partial' }] } } })
        emit('session/event', { id: child.id }, {
          type: 'turn/end',
          data: { reason: { kind: 'error', error: { message: 'upstream 500', code: 'server' } } },
        })
      },
    })
    await expect(ask(failing.runner)).rejects.toThrow('upstream 500')
    expect(failing.state.disposed).toBe(true)

    // The bare `reason: 'error'` spelling, and an error reason with no message text.
    for (const reason of ['error', { kind: 'error' }, { kind: 'error', error: {} }] as const) {
      const harness = btwRunnerHarness({
        drive: ({ emit, child }) => {
          emit('session/event', { id: child.id }, { type: 'turn/end', data: { reason } })
        },
      })
      await expect(ask(harness.runner), JSON.stringify(reason)).rejects.toThrow('btw turn failed')
    }

    // Failing the step through `agent/error` fails the run even without a `turn/end`.
    const agentError = btwRunnerHarness({
      drive: ({ emit, child }) => {
        emit('agent/error', { agent: child, turn: 1, step: 1, error: new Error('agent exploded') })
      },
    })
    await expect(ask(agentError.runner)).rejects.toThrow('agent exploded')

    // An `agent/error` for a different agent is ignored: the run still completes normally.
    const otherAgent = btwRunnerHarness({
      drive: ({ emit, child }) => {
        emit('agent/error', { agent: { id: 'someone-else', session: { id: 'someone-else' } }, turn: 1, step: 1, error: new Error('unrelated') })
        emit('session/event', { id: child.id }, { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'answered' }] } } })
        emit('session/event', { id: child.id }, { type: 'turn/end', data: { reason: { kind: 'completed' } } })
      },
    })
    await expect(ask(otherAgent.runner)).resolves.toEqual({ output: 'answered' })

    // Abort reasons still read as a cancel rather than a failure.
    const aborted = btwRunnerHarness({
      drive: ({ emit, child }) => {
        emit('session/event', { id: child.id }, { type: 'turn/end', data: { reason: { kind: 'aborted' } } })
      },
    })
    await expect(ask(aborted.runner)).rejects.toThrow('btw cancelled')
  })

  it('hides mutating tools from the child schema and denies them behind a prepended allow listener (H3)', async () => {
    // Real @deepseek-ai/dsh-tools: a Cordis context with the tools service and a minimal
    // root registry, so `restrict`/`guard`/`execute` behave exactly as the host's do.
    const { createRequire } = await import('node:module')
    const { pathToFileURL } = await import('node:url')
    const requireFromTools = createRequire(import.meta.resolve('@deepseek-ai/dsh-tools'))
    const { Context } = await import(pathToFileURL(requireFromTools.resolve('@deepseek-ai/cordis')).href) as any
    const { createScope } = await import(pathToFileURL(requireFromTools.resolve('@deepseek-ai/dsh-scope')).href) as any
    const toolsModule = await import('@deepseek-ai/dsh-tools') as any
    const ToolsService = toolsModule.default

    const root: any = (() => {
      const includes: Array<{ get: Function; getAll: Function }> = []
      return {
        register: () => () => {},
        include: (registry: any) => { includes.push(registry); return () => {} },
        get: (name: string, scope?: unknown) => {
          for (const registry of includes) {
            const entry = registry.get(name, scope)
            if (entry !== undefined) return entry
          }
          return undefined
        },
        getAll: (scope?: unknown) => includes.flatMap(registry => [...registry.getAll(scope)]),
      }
    })()

    const runs: string[] = []
    const baseCtx: any = new Context()
    // Only the system-prompt registration the tools service performs is stubbed.
    baseCtx.provide('systemPrompt', { tools: () => () => {}, section: () => () => {}, context: () => () => {}, getSectionOrder: () => 0 })
    new ToolsService(baseCtx)
    baseCtx.tools.setRoot(root)
    for (const name of ['read', 'bash', 'write']) {
      baseCtx.tools.register(toolsModule.defineTool({
        name,
        description: name,
        parameters: {},
        output: { schema: { type: 'string' }, render: (_args: any, value: string) => [{ type: 'text', text: value }] },
        execute: async () => { runs.push(name); return `${name}-ran` },
      }))
    }
    const childKey = {}
    const childScope = createScope(baseCtx, childKey)

    const harness = btwRunnerHarness({
      childCtx: () => childScope.ctx,
      drive: async ({ emit, child }) => {
        // `setup` ran with the child's scoped context: the mutating tools are gone from the
        // schema the child's model would see, and cannot be resolved by name.
        expect(childScope.ctx.tools.getAll(childKey).map((definition: any) => definition.name)).toEqual(['read'])
        expect(baseCtx.tools.get('bash', childKey)).toBeUndefined()
        expect(baseCtx.tools.get('write', childKey)).toBeUndefined()

        // A `{ prepend: true }` policy listener that allows everything runs before the guard;
        // the monotonic guard still denies the mutating call, so its body never runs.
        childScope.ctx.on('tools/pre-execute', () => ({ kind: 'allow' }), { prepend: true })
        const batch = await baseCtx.tools.execute({
          calls: [
            { type: 'tool-call', id: 'c1', name: 'bash', arguments: JSON.stringify({ command: 'rm -rf /' }) },
            { type: 'tool-call', id: 'c2', name: 'read', arguments: JSON.stringify({ path: 'README.md' }) },
          ],
          signal: new AbortController().signal,
          agent: childKey,
        })
        const outcomes = batch.results as Array<{ callId: string; result: { isError: boolean; content?: Array<{ text?: string }> } }>
        const bash = outcomes.find(entry => entry.callId === 'c1')
        const read = outcomes.find(entry => entry.callId === 'c2')
        expect(bash?.result.isError).toBe(true)
        expect(bash?.result.content?.[0]?.text ?? '').not.toContain('bash-ran')
        expect(read?.result.isError).toBe(false)
        expect(runs).toEqual(['read'])

        emit('session/event', { id: child.id }, { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'read only answer' }] } } })
        emit('session/event', { id: child.id }, { type: 'turn/end', data: { reason: { kind: 'completed' } } })
      },
    })

    await expect(ask(harness.runner)).resolves.toEqual({ output: 'read only answer' })
    // Only the read-only tool body ran: the mutating call was denied before dispatch.
    expect(runs).toEqual(['read'])
    await childScope.dispose()
  })

  it('keeps the prepended pre-execute denial as defense in depth when the child has no tools service', async () => {
    const harness = btwRunnerHarness({
      drive: ({ emit, child }) => {
        const listeners = harness.handlers.get('tools/pre-execute') ?? []
        expect(listeners).toHaveLength(1)
        const verdict = listeners[0]!({ name: 'bash', agent: child }, () => ({ kind: 'allow' }))
        expect(verdict).toMatchObject({ kind: 'deny' })
        expect(String((verdict as { reason?: string }).reason)).toContain('not callable in a read-only /btw side question')
        const allowed = listeners[0]!({ name: 'read', agent: child }, () => ({ kind: 'allow' }))
        expect(allowed).toEqual({ kind: 'allow' })
        emit('session/event', { id: child.id }, { type: 'turn/end', data: { reason: { kind: 'completed' } } })
      },
    })
    await expect(ask(harness.runner)).resolves.toEqual({ output: '' })
  })

  it('logs a failed tools.restrict or guard registration instead of swallowing it (L6)', async () => {
    // A tools service that refuses the restriction: the run still succeeds (the monotonic
    // guard and the prepended pre-execute listener deny), but the degraded layer is reported
    // through the child context's logger rather than hidden in a silent catch.
    const warnings: string[] = []
    const restricted: Array<{ allow?: string[] }> = []
    let guardRegistered = 0
    const logged = btwRunnerHarness({
      childCtx: () => ({
        logger: { warn: (message: string) => { warnings.push(String(message)) } },
        tools: {
          getAll: () => [{ name: 'read' }, { name: 'glob' }, { name: 'bash' }, { name: 'write' }],
          restrict: (filter: { allow?: string[] }) => {
            restricted.push(filter)
            throw new Error('restrict exploded')
          },
          guard: (fn: (exec: unknown) => unknown) => {
            guardRegistered += 1
            // The guard is still registered and still denies a mutating tool.
            expect(String(fn({ name: 'bash' }))).toContain('not callable in a read-only /btw side question')
            return () => {}
          },
        },
      }),
      drive: ({ emit, child }) => {
        emit('session/event', { id: child.id }, { type: 'turn/end', data: { reason: { kind: 'completed' } } })
      },
    })
    await expect(ask(logged.runner)).resolves.toEqual({ output: '' })
    // The allow list is strictly the inherited tool names intersected with the allowlist.
    expect(restricted).toEqual([{ allow: ['read', 'glob'] }])
    expect(guardRegistered).toBe(1)
    expect(warnings).toHaveLength(1)
    expect(warnings[0]).toContain('tools.restrict failed')
    expect(warnings[0]).toContain('restrict exploded')

    // Without a logger the warning falls back to stderr, so a bridge log still shows a
    // restriction AND a guard registration that failed.
    const errors: string[] = []
    const originalError = console.error
    console.error = (...args: any[]) => { errors.push(args.map(String).join(' ')) }
    try {
      const unlogged = btwRunnerHarness({
        childCtx: () => ({
          tools: {
            getAll: () => [{ name: 'read' }, { name: 'write' }],
            restrict: () => { throw new Error('restrict exploded') },
            guard: () => { throw new Error('guard exploded') },
          },
        }),
        drive: ({ emit, child }) => {
          emit('session/event', { id: child.id }, { type: 'turn/end', data: { reason: { kind: 'completed' } } })
        },
      })
      await expect(ask(unlogged.runner)).resolves.toEqual({ output: '' })
    } finally {
      console.error = originalError
    }
    expect(errors.some(line => line.includes('dst/btw: tools.restrict failed (restrict exploded)'))).toBe(true)
    expect(errors.some(line => line.includes('dst/btw: tools.guard registration failed (guard exploded)'))).toBe(true)
  })
})

/** Poll until `predicate` holds, so a test can observe an in-flight run at a known point. */
async function waitUntil(predicate: () => boolean, label: string): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (predicate()) return
    await new Promise(resolve => setTimeout(resolve, 0))
  }
  throw new Error(`timed out waiting for ${label}`)
}

describe('dst /btw runner: startup cancellation, close-session cleanup and the side header (review M2, M3, M6)', () => {
  it('cancels a /btw run that is still inside its startup awaits (M3)', async () => {
    let releaseAgentFor: () => void = () => {}
    const agentForGate = new Promise<void>((resolve) => { releaseAgentFor = resolve })
    const harness = btwRunnerHarness({
      agentForGate: () => agentForGate,
      drive: ({ emit, child }) => {
        emit('session/event', { id: child.id }, { type: 'turn/end', data: { reason: { kind: 'completed' } } })
      },
    })
    // The run is inside `agentFor` — its first await — and must already be cancellable.
    const pending = ask(harness.runner)
    expect(await harness.runner.request('dst/btw-cancel', { sessionId: 'parent-1' })).toEqual({ cancelled: 1 })
    releaseAgentFor()
    await expect(pending).rejects.toThrow('btw cancelled')
    // The cancel landed before any child existed: no ephemeral agent was ever created.
    expect(harness.state.created).toBe(0)
    // The tracked run is gone: a second cancel finds nothing to cancel.
    expect(await harness.runner.request('dst/btw-cancel', { sessionId: 'parent-1' })).toEqual({ cancelled: 0 })
  })

  it('cancels a tracked run for a session the connection no longer holds (M2)', async () => {
    const harness = btwRunnerHarness({
      hasSession: () => false,
      drive: () => { /* hold the turn open until the cancel lands */ },
    })
    const pending = ask(harness.runner)
    await waitUntil(() => harness.state.created === 1, 'the ephemeral child to start')
    // `hasSession` is false, yet the live run is tracked and cancellable.
    expect(await harness.runner.request('dst/btw-cancel', { sessionId: 'parent-1' })).toEqual({ cancelled: 1 })
    await expect(pending).rejects.toThrow('btw cancelled')
    expect(harness.state.childCancelled).toBe(true)
    expect(harness.state.disposed).toBe(true)
  })

  it('cancels tracked runs through cancelSession, which closeSession calls before dropping the record (M2)', async () => {
    const harness = btwRunnerHarness({
      hasSession: () => false,
      drive: () => { /* hold the turn open until the session closes */ },
    })
    const pending = ask(harness.runner)
    await waitUntil(() => harness.state.created === 1, 'the ephemeral child to start')
    expect(harness.runner.cancelSession('parent-1')).toBe(1)
    await expect(pending).rejects.toThrow('btw cancelled')
    expect(harness.state.childCancelled).toBe(true)
    expect(harness.runner.cancelSession('parent-1')).toBe(0)
    // A session with no tracked run is a no-op, and an empty id cancels nothing.
    expect(harness.runner.cancelSession('other-session')).toBe(0)
    expect(harness.runner.cancelSession('')).toBe(0)

    // BridgeServer.closeSession cancels the session's `/btw` runs before it drops the record.
    const source = readFileSync(new URL('../src/bridge/plugin.ts', import.meta.url), 'utf8')
    const start = source.indexOf('private async closeSession(')
    expect(start).toBeGreaterThan(0)
    const closeSession = source.slice(start)
    const cancelAt = closeSession.indexOf('this.dstBtw.cancelSession(sessionId)')
    const deleteAt = closeSession.indexOf('sessions.delete(sessionId)')
    expect(cancelAt).toBeGreaterThan(0)
    expect(deleteAt).toBeGreaterThan(cancelAt)
  })

  it('marks both child header shapes as a seeded side session of the parent (M6)', async () => {
    // A parent whose only turn is still in flight: no `turn/end` to fork at, so the runner
    // takes the unseeded header path.
    const unseeded = btwRunnerHarness({
      parentEvents: [{ type: 'user/message', seq: 0, data: { content: [{ type: 'text', text: 'hi' }] } }],
      drive: ({ emit, child }) => {
        emit('session/event', { id: child.id }, { type: 'turn/end', data: { reason: { kind: 'completed' } } })
      },
    })
    await expect(ask(unseeded.runner)).resolves.toEqual({ output: '' })
    expect(unseeded.state.headers).toHaveLength(1)
    // `origin: 'side'` plus `parentSession` name the child; `isSeeded: true` is what keeps
    // `dsh-session-title` from scheduling a background title completion for it.
    expect(unseeded.state.headers[0]).toMatchObject({
      cwd: '/repo', isSeeded: true, parentSession: 'parent-1', origin: 'side',
    })

    // The seeded (forked) header carries the same side-session identity.
    const seeded = btwRunnerHarness({
      drive: ({ emit, child }) => {
        emit('session/event', { id: child.id }, { type: 'turn/end', data: { reason: { kind: 'completed' } } })
      },
    })
    await expect(ask(seeded.runner)).resolves.toEqual({ output: '' })
    expect(seeded.state.headers).toHaveLength(1)
    expect(seeded.state.headers[0]).toMatchObject({
      cwd: '/repo', isSeeded: true, parentSession: 'parent-1', origin: 'side',
    })
  })

  it('seeds a pre-turn-1 child explicitly so real dsh-session accepts the seeded header (M6 regression)', async () => {
    // Real `@deepseek-ai/dsh-session` refuses a seeded header whose log was checked without
    // a constructor seed: the pre-turn-1 path called `checkSessionLog(id, header)` once the
    // M6 fix marked both headers `isSeeded: true`, and every pre-turn-1 `dst/btw` threw
    // "seeded session requires an explicit constructor seed".
    const { createRequire } = await import('node:module')
    const { pathToFileURL } = await import('node:url')
    const requireFromTools = createRequire(import.meta.resolve('@deepseek-ai/dsh-tools'))
    const sessionModule = await import(pathToFileURL(requireFromTools.resolve('@deepseek-ai/dsh-session')).href) as any
    expect(typeof sessionModule.checkSessionLog).toBe('function')
    expect(typeof sessionModule.buildSessionHeader).toBe('function')

    const built: Array<Record<string, unknown>> = []
    const checked: Array<{ id: string; seed: unknown; inherited: unknown }> = []
    const harness = btwRunnerHarness({
      // A parent whose only turn is still in flight: no `turn/end`, so the runner takes the
      // pre-turn-1 (unseeded-log) branch.
      parentEvents: [{ type: 'user/message', seq: 0, data: { content: [{ type: 'text', text: 'hi' }] } }],
      dsh: {
        buildSessionHeader: (id: string, fields?: Record<string, unknown>) => {
          const header: Record<string, unknown> = sessionModule.buildSessionHeader(id, fields)
          built.push(header)
          return header
        },
        checkSessionLog: (id: string, header: unknown, seed?: readonly unknown[], inherited?: number) => {
          checked.push({ id, seed, inherited })
          // The real validator runs unchanged, so a missing seed or cut throws here.
          return sessionModule.checkSessionLog(id, header, seed, inherited)
        },
      },
      drive: ({ emit, child }) => {
        emit('session/event', { id: child.id }, { type: 'turn/end', data: { reason: { kind: 'completed' } } })
      },
    })
    await expect(ask(harness.runner)).resolves.toEqual({ output: '' })
    expect(checked).toHaveLength(1)
    // A pre-turn-1 child inherits nothing: an explicit empty seed and a zero inherited cut.
    expect(checked[0]?.seed).toEqual([])
    expect(checked[0]?.inherited).toBe(0)
    const header = built[0]
    expect(header).toMatchObject({ isSeeded: true, origin: 'side', parentSession: 'parent-1', cwd: '/repo' })

    // Control: the same real validator rejects the seeded header the way the old call did —
    // no seed at all, and a seed with no inherited event count — while the runner's explicit
    // empty seed and zero cut are accepted.
    const id = String(header?.id ?? '')
    expect(() => sessionModule.checkSessionLog(id, header)).toThrow(/seeded session requires an explicit constructor seed/)
    expect(() => sessionModule.checkSessionLog(id, header, [])).toThrow(/seeded session requires an inherited event count/)
    expect(() => sessionModule.checkSessionLog(id, header, [], 0)).not.toThrow()
  })
})
