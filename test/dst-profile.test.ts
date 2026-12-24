import { describe, expect, it } from 'vitest'
import { advertisedNotifications, bridgeCapabilities } from '../src/bridge/capabilities.js'
import { compactOneLineArgs, subscribeSubagentProgress, type SubagentProgressEvent } from '../src/bridge/dst.js'
import { dstProfile } from '../src/profiles/dst/index.js'
import { flareProfile } from '../src/profiles/flare/index.js'
import { dstActivityStatus, dstFooterBadges, renderPlanExitResult, renderSubagentLane, renderTodoResult, todoListLines } from '../src/profiles/dst/render.js'
import { applyDstNotification, applyDstSessionEvent, dstState, emptyDstState, type DstState, type DstSubagentProgress, type DstTodo } from '../src/profiles/dst/state.js'
import type { ProfileExtension, ProfileNotificationHost, ToolCallItem, ToolEntry } from '../src/profiles/types.js'
import { SessionController, type Item, type SessionState } from '../src/ui/controller.js'
import { activityLines, footerLine } from '../src/ui/chrome.js'
import { buildLogLines, cellWidth, createLogRenderCache, plain, type LogContext, type RenderedLine, type Span } from '../src/ui/lines.js'
import { PALETTES } from '../src/ui/theme.js'
import type { Connection } from '../src/dsh/connection.js'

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

function stateWith(extra: Partial<SessionState> = {}): SessionState {
  return {
    sessionId: 's1', target: 'dsh-base', profile: 'dsh-tui', cwd: '/tmp', title: '',
    route: { provider: 'deepseek', model: 'deepseek-chat' },
    status: 'idle', inFlight: false, switching: false, items: [], live: { reasoning: '', text: '', tools: {} },
    hint: '', thinking: 'titles', bridgeMethods: ['session/cancel', 'session/history'], stepChars: 0, streamChars: 0, stopping: false,
    ...extra,
  }
}

function logCtx(width: number, expanded = false, profileState?: DstState): LogContext {
  return {
    width, thinking: 'titles', expanded, palette: PALETTE, profile: dstProfile,
    ...(profileState === undefined ? {} : { profileState }),
  }
}

/** A host for the profile's session-event / notification hooks. */
function fakeHost(state: SessionState): {
  host: ProfileNotificationHost
  notices: Array<{ text: string; style?: string }>
  patches: Array<Partial<SessionState>>
  snapshot: () => SessionState
} {
  let current = state
  const notices: Array<{ text: string; style?: string }> = []
  const patches: Array<Partial<SessionState>> = []
  let id = 100
  const host: ProfileNotificationHost = {
    get state() { return current },
    set(patch) { patches.push(patch); current = { ...current, ...patch } },
    addNotice(text, style) { notices.push({ text, ...(style === undefined ? {} : { style }) }) },
    append() { /* not needed here */ },
    nextItemId: () => id++,
    request: async () => ({}),
  }
  return { host, notices, patches, snapshot: () => current }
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
      { sessionId: 'parent', childId: 'child-1', runId: 'run-1', provider: 'explorer', phase: 'start' },
    ])

    // A child session's tool call: the arguments are summarized, not echoed.
    ctx.emit('session/event', { id: 'child-1' }, {
      type: 'tool/call', data: { callId: 'c1', name: 'read', arguments: JSON.stringify({ path: 'src/a.ts', lines: 20 }) },
    })
    expect(events[1]).toEqual({
      sessionId: 'parent', childId: 'child-1', runId: 'run-1', provider: 'explorer',
      phase: 'tool', tool: 'read', summary: 'src/a.ts 20',
    })

    ctx.emit('session/event', { id: 'child-1' }, { type: 'step/start', data: {} })
    expect(events[2]).toEqual({
      sessionId: 'parent', childId: 'child-1', runId: 'run-1', provider: 'explorer', phase: 'step',
    })

    // Unrelated session events, and child events that are not lane activity, are not relayed.
    ctx.emit('session/event', { id: 'someone-else' }, { type: 'tool/call', data: { name: 'bash', arguments: '{}' } })
    ctx.emit('session/event', { id: 'child-1' }, { type: 'assistant/message', data: { text: 'hi' } })
    ctx.emit('session/event', { id: 'child-1' }, { type: 'tool/result', data: {} })
    ctx.emit('session/event', undefined, { type: 'tool/call', data: { name: 'read', arguments: '{}' } })
    expect(events).toHaveLength(3)

    ctx.emit('subagent/end', { ...info, stopReason: 'completed' })
    expect(events[3]).toMatchObject({
      sessionId: 'parent', childId: 'child-1', runId: 'run-1', phase: 'end', stopReason: 'completed',
    })
    expect(events[3]?.durationMs).toBeGreaterThanOrEqual(0)

    // After the end the child is forgotten: its events are no longer relayed.
    ctx.emit('session/event', { id: 'child-1' }, { type: 'tool/call', data: { name: 'read', arguments: '{}' } })
    expect(events).toHaveLength(4)

    // The disposer detaches every listener, so a late event reaches nothing.
    dispose()
    expect(ctx.handlers.get('subagent/start')).toEqual([])
    expect(ctx.handlers.get('subagent/end')).toEqual([])
    expect(ctx.handlers.get('session/event')).toEqual([])
    ctx.emit('subagent/start', info)
    expect(events).toHaveLength(4)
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
    // The DSH-base profile (`dsh-base` + `custom-web` + subagents).
    const dst = bridgeCapabilities({ sessionData: true, permissionPresets: true, agentPresets: true, subagents: true })
    expect(dst.notifications).toEqual(['dsh-tui/stream', 'dsh-tui/subagent-progress'])
    expect(dst.methods).not.toContain('flare/btw')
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

  it('drops finished subagents on turn/end while keeping plan, goal and todos', () => {
    const base = stateWith()
    const dst: DstState = {
      planActive: true,
      goal: { objective: 'g', status: 'active', roundsStarted: 1 },
      todos: [{ content: 'a', status: 'pending' }],
      subagents: {
        done: { childId: 'done', runId: 'r1', status: 'done', steps: [], round: 2, startedAt: 1, durationMs: 40 },
        failed: { childId: 'failed', runId: 'r2', status: 'error', steps: [], round: 1, startedAt: 1 },
        live: { childId: 'live', runId: 'r3', status: 'running', steps: [], round: 1, startedAt: 2 },
      },
    }
    const { host, snapshot } = fakeHost({ ...base, profileState: dst })
    applyDstSessionEvent({ type: 'turn/end', data: { reason: 'completed' } }, host)
    const next = dstState(snapshot())
    expect(Object.keys(next.subagents)).toEqual(['live'])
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
    target: { name: 'dsh-base', profile: 'dsh-tui', cwd: '/tmp', dshHome: '/tmp/.dsh', patches: [], env: {} },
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

  it('folds the subagent progress stream and drops finished lanes at turn/end', () => {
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
    expect(dstState(controller.getSnapshot()).subagents).toEqual({})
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
    expect(flareProfile.chrome?.footerBadges).toBeUndefined()
    expect(flareProfile.tools?.isLaneTool?.('scout')).toBe(true)
    expect(flareProfile.tools?.isLaneTool?.('subagent')).toBeFalsy()
    expect(flareProfile.commands?.map(command => command.name)).toEqual(['/btw'])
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
})

// ---- /todos command ----------------------------------------------------------------------------------------------- //

/** A controller stub that only answers what `/todos` uses. */
function commandController(state: SessionState): { controller: SessionController; info: Span[][][] } {
  const info: Span[][][] = []
  const controller = {
    getSnapshot: () => state,
    addInfo: (lines: Span[][] | string[]) => {
      info.push(lines.map(line => typeof line === 'string' ? [{ text: line }] : line))
    },
  } as unknown as SessionController
  return { controller, info }
}

describe('/todos command', () => {
  it('says there is nothing yet for an empty session', () => {
    const { controller, info } = commandController(stateWith())
    expect(dstProfile.handleCommand?.('/todos', '/todos', '', controller)).toBe(true)
    expect(info).toHaveLength(1)
    expect(info[0]?.map(spans => plain(spans)).join('\n')).toBe('No todos in this session yet.')
  })

  it('prints the checklist with a glyph per status', () => {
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
    const { controller, info } = commandController(state)
    expect(dstProfile.handleCommand?.('/todos', '/todos', '', controller)).toBe(true)
    const rows = (info[0] ?? []).map(spans => plain(spans))
    expect(rows).toEqual(['✓ wire lanes', '◐ write tests', '○ ship it'])
    expectRowsFit((info[0] ?? []).map(spans => ({ spans })), 100, '/todos card')
  })

  it('leaves every other command to the core', () => {
    const { controller, info } = commandController(stateWith())
    expect(dstProfile.handleCommand?.('/btw', '/btw why', 'why', controller)).toBe(false)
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
        childId: 'kid', runId: 'r1', provider: 'explorer', status: 'running',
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
  childId: 'kid', runId: 'r1', provider: 'explorer', status: 'running',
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
  it('draws a running lane with the live child tool rows in a fixed-height window', () => {
    const entry: ToolEntry = { call: subagentCall('sub-1', { agent: 'explorer', task: 'find the retry helper' }) }
    const folds = {}
    const ctx = logCtx(100, false, liveState({ kid: runningChild() }))
    const lines = renderSubagentLane(entry, ctx, folds)
    expect(lines).toBeDefined()
    const rows = rowTexts(lines!)
    expect(rows[0]).toContain(' ├─ ')
    expect(rows[0]).toContain('subagent(explorer · find the retry helper)')
    expect(rows[0]).toContain('running · r2 · bash grep -n retry src')
    // Default window is three rows, padded with the lane's gutter when fewer steps arrived.
    expect(lines).toHaveLength(1 + 3)
    expect(rows[1]).toContain(' │')
    expect(rows[2]).toContain('read(src/a.ts)')
    expect(rows[3]).toContain('$ grep -n retry src')
    expectRowsFit(lines!, 100, 'running lane')
    // Every row is the lane's click target.
    expect(lines?.every(line => line.click?.kind === 'tool')).toBe(true)
  })

  it('keeps the same height while child steps arrive and shows more rows when expanded', () => {
    const entry: ToolEntry = { call: subagentCall('sub-1', { agent: 'explorer', task: 'find x' }) }
    const empty = renderSubagentLane(entry, logCtx(100, false, liveState({ kid: runningChild({ steps: [] }) })), {})!
    const full = renderSubagentLane(entry, logCtx(100, false, liveState({ kid: runningChild() })), {})!
    expect(empty).toHaveLength(full.length)
    expect(empty).toHaveLength(4)

    const expanded = renderSubagentLane(entry, logCtx(100, true, liveState({ kid: runningChild() })), {})!
    expect(expanded).toHaveLength(1 + 6)
    // Clicking a running lane folds the rolling view away entirely.
    const folded = renderSubagentLane(
      entry,
      logCtx(100, true, liveState({ kid: runningChild() })),
      { tools: new Map([['sub-1', false]]) },
    )!
    expect(folded).toHaveLength(1)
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
    expect(rowTexts(explorer).join('\n')).toContain('read(explore.ts)')
    const reviewer = renderSubagentLane(
      { call: subagentCall('c2', { agent: 'reviewer', task: 'review x' }) },
      logCtx(100, false, dst),
      {},
    )!
    expect(rowTexts(reviewer).join('\n')).toContain('read(review.ts)')
    // An unmatched agent follows the newest running child instead of showing nothing.
    const other = renderSubagentLane(
      { call: subagentCall('c3', { agent: 'writer', task: 'write x' }) },
      logCtx(100, false, dst),
      {},
    )!
    expect(rowTexts(other).join('\n')).toContain('read(explore.ts)')
    // A finished child is not live progress: the lane shows its fixed empty window.
    const finished: DstState = { planActive: false, todos: [], subagents: { b: runningChild({ status: 'done' }) } }
    const waiting = renderSubagentLane(
      { call: subagentCall('c4', { agent: 'explorer', task: 'find x' }) },
      logCtx(100, false, finished),
      {},
    )!
    expect(rowTexts(waiting).join('\n')).not.toContain('read(explore.ts)')
    expect(waiting).toHaveLength(4)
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

  it('declines every call that is not a subagent', () => {
    const entry: ToolEntry = { call: { id: 1, kind: 'tool-call', callId: 'b1', name: 'bash', args: '{}', startedAt: 0 } }
    expect(renderSubagentLane(entry, logCtx(100), {})).toBeUndefined()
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
    expect(open).toContain(' ├─ subagent(explorer · find every place')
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
    expect(rowTexts(first).join('\n')).toContain('read(src/a.ts)')
    expect(rowTexts(first).join('\n')).not.toContain('$ grep -n retry src')

    // The same state object and the same items: the cached array is reused verbatim.
    const same = render(oneStep)
    expect(same).toBe(first)

    // A new step arrives: the lane re-renders, so the transcript does too.
    const updated = render(twoSteps)
    expect(updated).not.toBe(first)
    expect(rowTexts(updated).join('\n')).toContain('$ grep -n retry src')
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
