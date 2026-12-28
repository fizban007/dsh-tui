/**
 * DST state: the profile's own view of a DSH-base session, folded out of its durable
 * session events (`plan/mode`, `goal/change`, `todo/write`) and its live subagent stream
 * (`dsh-tui/subagent-progress`).
 *
 * Everything here works on `ProfileNotificationHost` (the core's session-state surface)
 * and stores its result in `SessionState.profileState` — the core never reads the shape,
 * so no part of plan mode, goals, todos or subagents leaks into `src/ui/` or `src/core/`.
 *
 * Folding is idempotent: the same events replayed from a session log produce the same
 * state, which is what lets a resumed, forked or rewound session show what the live one
 * did.
 */
import type { ContextSkill } from '../../core/context.js'
import { BRIDGE_METHODS, BRIDGE_TIMELINE_NOTIFICATION } from '../../core/bridge-contract.js'
import type { Item } from '../../core/session.js'
import { askBtwWith, cancelBtwWith } from '../btw.js'
import type { ProfileNotificationHost } from '../types.js'
import {
  normalizeDstTimelineState, normalizeTimelineSummary, sameTimelineState,
  type DstTimelineState,
} from './timeline.js'

/** The status values `dsh-tool-todo` writes for one checklist entry. */
export type DstTodoStatus = 'pending' | 'in_progress' | 'completed'

/** One entry of the session's todo list (`todo/write`). */
export interface DstTodo {
  content: string
  status: DstTodoStatus
}

/** The session's current goal (`goal/change`), as the footer badge and `/goal` see it. */
export interface DstGoal {
  /** Stable goal identity across its durable revisions, when the event carried one. */
  id?: string
  objective: string
  /**
   * The goal's durable phase (`active`, `paused`, `blocked`, `complete`), or a legacy
   * status string (`completed`, `cleared`, …) for older logs.
   */
  status: string
  /** Model steps the goal has used so far. */
  roundsStarted: number
  maxRounds?: number
  /** Why the goal was blocked (`phase: 'blocked'`), when the runner named a reason. */
  blockedReason?: string
}

/** One child tool call on a running subagent's lane. */
export interface DstSubagentStep {
  tool?: string
  args?: string
  text: string
  /** The call reported a failure (a `tool-end` with an error, or a failed status hint). */
  failed?: boolean
}

/** Live progress of one subagent child run, keyed by the child session id. */
export interface DstSubagentProgress {
  childId: string
  /** Durable child session id accepted by `dst/subagent-cancel` (equal to `childId`). */
  targetSessionId: string
  runId: string
  /** The subagent provider / agent the runner named, when it named one. */
  provider?: string
  status: 'running' | 'done' | 'error'
  stopReason?: string
  /** Recent child tool calls, oldest first (a bounded ring). */
  steps: DstSubagentStep[]
  /** Child model steps started so far. */
  round: number
  startedAt: number
  durationMs?: number
}

/** One subagent row with the stable 1-based index `/subagents` shows and accepts. */
export interface DstSubagentRow {
  /** 1-based position in active-then-recent order (`#1`, `#2`, …). */
  index: number
  /** Key in `DstState.subagents` (the bridge child id). */
  childId: string
  entry: DstSubagentProgress
}

/** The durable child session id a cancel request must address for one subagent row. */
export function dstSubagentTarget(entry: DstSubagentProgress): string {
  const target = (entry as { targetSessionId?: unknown }).targetSessionId
  return typeof target === 'string' && target.length > 0 ? target : entry.childId
}

/**
 * Order subagents the way the `/subagents` card and subagent lanes read them: running
 * children first (oldest started first, so indices stay stable as new ones arrive), then
 * recent finished children (most recent first). Every row gets its 1-based index.
 */
export function orderDstSubagents(subagents: Record<string, DstSubagentProgress>): DstSubagentRow[] {
  const started = (entry: DstSubagentProgress): number | undefined => (
    typeof entry.startedAt === 'number' && Number.isFinite(entry.startedAt) && entry.startedAt > 0
      ? entry.startedAt
      : undefined
  )
  const rows = Object.entries(subagents ?? {}).map(([childId, entry]) => ({ childId, entry }))
  rows.sort((left, right) => {
    const leftRunning = left.entry.status === 'running'
    const rightRunning = right.entry.status === 'running'
    if (leftRunning !== rightRunning) return leftRunning ? -1 : 1
    const leftStarted = started(left.entry)
    const rightStarted = started(right.entry)
    if (leftStarted !== rightStarted) {
      if (leftStarted === undefined) return 1
      if (rightStarted === undefined) return -1
      return leftRunning ? leftStarted - rightStarted : rightStarted - leftStarted
    }
    return dstSubagentTarget(left.entry).localeCompare(dstSubagentTarget(right.entry))
      || left.childId.localeCompare(right.childId)
  })
  return rows.map((row, index) => ({ index: index + 1, ...row }))
}

/** Everything the DST profile keeps for one session. */
export interface DstState {
  /** Plan mode is on (`plan/mode` active). */
  planActive: boolean
  goal?: DstGoal
  todos: DstTodo[]
  /**
   * Whether the todo dock is collapsed to its one-row header. Optional: omitted or
   * false means expanded, so the live checklist shows while active todos exist.
   */
  todosCollapsed?: boolean
  /**
   * Set by the next `turn/start` after a write: the list snapshot is retained for
   * `/todos`, but the dock and footer badge hide it until the next write. Optional:
   * omitted or false means the list is active in the current turn.
   */
  todosStale?: boolean
  subagents: Record<string, DstSubagentProgress>
  /** User-invocable skill summaries cached from `dst/skills` for this session. */
  userSkills?: ContextSkill[]
  /** The session whose skill list was requested (also marks a completed/attempted read). */
  skillsSessionId?: string
  /**
   * Read-only `dsh-timeline` summary for this session, refreshed through the bridge's
   * `timeline/state` RPC and kept live by `dsh-tui/timeline` notifications. Absent when
   * the capability is not advertised or the session has no timeline yet.
   */
  timeline?: DstTimelineState
}

/** Child tool calls kept per running subagent (newest last). */
const SUBAGENT_STEP_LIMIT = 12
/** Characters kept of one child tool call's argument summary. */
const SUBAGENT_ARGS_LIMIT = 80

/** A fresh, empty DST state: no plan, no goal, no todos, no subagents. */
export function emptyDstState(): DstState {
  return { planActive: false, todos: [], subagents: {} }
}

function isRecord(value: unknown): value is Record<string, any> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** The DST state carried by a session state, or an empty one when it has none yet. */
export function dstState(state: { profileState?: unknown } | undefined): DstState {
  const raw = state?.profileState
  if (!isRecord(raw)) return emptyDstState()
  return {
    planActive: raw.planActive === true,
    ...(isRecord(raw.goal) ? { goal: raw.goal as DstGoal } : {}),
    todos: Array.isArray(raw.todos) ? raw.todos as DstTodo[] : [],
    ...(typeof raw.todosCollapsed === 'boolean' ? { todosCollapsed: raw.todosCollapsed } : {}),
    ...(typeof raw.todosStale === 'boolean' ? { todosStale: raw.todosStale } : {}),
    subagents: isRecord(raw.subagents) ? raw.subagents as Record<string, DstSubagentProgress> : {},
    ...(Array.isArray(raw.userSkills) ? { userSkills: raw.userSkills as ContextSkill[] } : {}),
    ...(typeof raw.skillsSessionId === 'string' ? { skillsSessionId: raw.skillsSessionId } : {}),
    ...(raw.timeline !== undefined
      ? (() => {
          const timeline = normalizeDstTimelineState(raw.timeline)
          return timeline === undefined ? {} : { timeline }
        })()
      : {}),
  }
}

function sameGoal(left: DstGoal | undefined, right: DstGoal | undefined): boolean {
  if (left === right) return true
  if (left === undefined || right === undefined) return false
  return left.id === right.id
    && left.objective === right.objective
    && left.status === right.status
    && left.roundsStarted === right.roundsStarted
    && left.maxRounds === right.maxRounds
    && left.blockedReason === right.blockedReason
}

function sameTodos(left: readonly DstTodo[], right: readonly DstTodo[]): boolean {
  if (left.length !== right.length) return false
  return left.every((todo, index) => todo.content === right[index]?.content && todo.status === right[index]?.status)
}

function sameSubagent(left: DstSubagentProgress | undefined, right: DstSubagentProgress): boolean {
  if (left === undefined) return false
  if (dstSubagentTarget(left) !== dstSubagentTarget(right)) return false
  if (left.runId !== right.runId || left.status !== right.status || left.round !== right.round) return false
  if (left.stopReason !== right.stopReason || left.durationMs !== right.durationMs) return false
  if (left.steps.length !== right.steps.length) return false
  return left.steps.every((step, index) => {
    const other = right.steps[index]
    return other !== undefined && step.text === other.text && step.tool === other.tool && step.args === other.args
      && step.failed === other.failed
  })
}

/**
 * A status a goal's `operation` names, when the event's own snapshot does not.
 *
 * The real `@deepseek-ai/dsh-goal` snapshot carries `phase` on every mutation, so the
 * reported value wins whenever it is there; the operation is the fallback for a legacy
 * log that only sent `{ operation, roundsStarted }`. A completion is spelled `complete`
 * the way the current runner words it; a log that wrote `completed` stays that too, and
 * both are treated as finished.
 */
function goalStatusFor(operation: string, reported: string | undefined, previous: string | undefined): string {
  switch (operation) {
    case 'resume': return 'active'
    case 'pause': return 'paused'
    case 'block': return 'blocked'
    case 'complete': return reported ?? 'complete'
    case 'create':
    case 'edit': return reported ?? previous ?? 'active'
    default: return reported ?? previous ?? 'active'
  }
}

/** A goal phase that is over: neither of these belongs in the footer any more. */
export function goalIsFinished(status: string): boolean {
  return status === 'complete' || status === 'completed' || status === 'cleared'
}

/** The validated todo list from a `todo/write` payload (a whole-list snapshot). */
export function normalizeTodos(raw: unknown): DstTodo[] {
  if (!Array.isArray(raw)) return []
  const todos: DstTodo[] = []
  for (const entry of raw) {
    if (!isRecord(entry)) continue
    const content = typeof entry.content === 'string' ? entry.content.replace(/\s+/g, ' ').trim() : ''
    if (content.length === 0) continue
    const status: DstTodoStatus = entry.status === 'completed'
      ? 'completed'
      : entry.status === 'in_progress' ? 'in_progress' : 'pending'
    todos.push({ content, status })
  }
  return todos
}

/**
 * Fold one raw session event into the profile's state.
 *
 * `plan/mode` sets plan mode, `goal/change` creates, edits, pauses, resumes, completes,
 * blocks or clears the goal, `todo/write` replaces the checklist (whole-list last-wins)
 * and clears its stale flag, `turn/start` marks the last checklist stale so a finished
 * list stops lingering in the next turn, and `turn/end` drops the finished subagent
 * entries of the turn that just closed. Live events and the replayed log of a resumed
 * session go through the same code, so a resumed session shows the same plan, goal and
 * todo list the live one did.
 */
export function applyDstSessionEvent(
  event: { type?: string; data?: Record<string, any> } | undefined,
  host: ProfileNotificationHost,
  _options: { replaying?: boolean } = {},
): void {
  const type = typeof event?.type === 'string' ? event.type : ''
  // Every session event reaches this hook, and most of them (`step/start`, `tool/call`,
  // stream chunks, ordinary messages) say nothing about the profile's projections: reject
  // them before touching the state at all.
  if (type !== 'plan/mode' && type !== 'goal/change' && type !== 'todo/write' && type !== 'turn/start'
    && type !== 'turn/end' && type !== 'user/message') return
  const data = isRecord(event?.data) ? event.data : {}
  if (type === 'user/message') {
    // The runner advances a goal's round counter by admitting one goal-sourced user
    // message per round (`data.source = { kind: 'goal', goalId, revision, round }`).
    // Every other message is rejected on the source alone, before any state is built.
    const source = isRecord(data.source) ? data.source : undefined
    if (source?.kind !== 'goal') return
    if (typeof source.round !== 'number' || !Number.isFinite(source.round)) return
    const current = dstState(host.state)
    const goal = current.goal
    if (goal === undefined) return
    // A message for a goal this session is not showing (a stale or foreign round) must
    // not touch the badge; when either side carries no id there is nothing to compare.
    if (goal.id !== undefined && typeof source.goalId === 'string' && source.goalId.length > 0 && source.goalId !== goal.id) return
    const round = Math.max(0, Math.trunc(source.round))
    if (round <= goal.roundsStarted) return
    host.set({ profileState: { ...current, goal: { ...goal, roundsStarted: round } } })
    return
  }
  const current = dstState(host.state)
  switch (type) {
    case 'plan/mode': {
      const active = data.active === true
      if (active === current.planActive) return
      host.set({ profileState: { ...current, planActive: active } })
      return
    }
    case 'goal/change': {
      const operation = typeof data.operation === 'string' ? data.operation : ''
      if (operation === 'clear') {
        if (current.goal === undefined) return
        const { goal: _cleared, ...rest } = current
        host.set({ profileState: rest })
        return
      }
      const raw = isRecord(data.goal) ? data.goal : {}
      const objective = typeof raw.objective === 'string' && raw.objective.trim().length > 0
        ? raw.objective.trim()
        : current.goal?.objective
      // Nothing to show without an objective (a change event for a goal this session
      // never created).
      if (objective === undefined) return
      // The real runner writes `phase`; older logs wrote `status`. Either names where the
      // goal is, and the operation's own word is only the fallback.
      const reportedStatus = typeof raw.phase === 'string' && raw.phase.length > 0
        ? raw.phase
        : typeof raw.status === 'string' && raw.status.length > 0 ? raw.status : undefined
      const status = goalStatusFor(operation, reportedStatus, current.goal?.status)
      const roundsStarted = typeof data.roundsStarted === 'number' && Number.isFinite(data.roundsStarted)
        ? Math.max(0, Math.trunc(data.roundsStarted))
        : typeof raw.roundsStarted === 'number' && Number.isFinite(raw.roundsStarted)
          ? Math.max(0, Math.trunc(raw.roundsStarted))
          : current.goal?.roundsStarted ?? 0
      // An edit that does not restate the round budget keeps the one already set. The
      // runner calls the budget `maxGoalRounds`; older logs called it `maxRounds`.
      const reportedRounds = typeof raw.maxGoalRounds === 'number' && Number.isFinite(raw.maxGoalRounds)
        ? raw.maxGoalRounds
        : typeof raw.maxRounds === 'number' && Number.isFinite(raw.maxRounds) ? raw.maxRounds : undefined
      const maxRounds = reportedRounds === undefined ? current.goal?.maxRounds : Math.max(0, Math.trunc(reportedRounds))
      const id = typeof raw.id === 'string' && raw.id.length > 0
        ? raw.id
        : current.goal?.id
      // A block carries `{ code, message }`; some logs wrote the reason as a plain string.
      const blocked = raw.blockedReason
      const blockedReason = typeof blocked === 'string' && blocked.trim().length > 0
        ? blocked.trim()
        : isRecord(blocked) && typeof blocked.message === 'string' && blocked.message.trim().length > 0
          ? blocked.message.trim()
          : status === 'blocked' ? current.goal?.blockedReason : undefined
      const goal: DstGoal = {
        ...(id === undefined ? {} : { id }),
        objective: objective.replace(/\s+/g, ' ').trim(),
        status,
        roundsStarted,
        ...(maxRounds === undefined ? {} : { maxRounds }),
        ...(blockedReason === undefined ? {} : { blockedReason }),
      }
      if (sameGoal(current.goal, goal)) return
      host.set({ profileState: { ...current, goal } })
      return
    }
    case 'todo/write': {
      const todos = normalizeTodos(data.todos)
      const unchanged = sameTodos(current.todos, todos)
      if (unchanged && current.todosStale !== true) return
      const { todosStale: _stale, ...rest } = current
      host.set({ profileState: { ...rest, todos } })
      return
    }
    case 'turn/start': {
      if (current.todos.length === 0 || current.todosStale === true) return
      host.set({ profileState: { ...current, todosStale: true } })
      return
    }
    case 'turn/end': {
      // Finished children belong to the turn that just closed; a still-running child is
      // kept so an open lane keeps its steps until its tool result lands.
      const entries = Object.entries(current.subagents)
      if (!entries.some(([, entry]) => entry.status !== 'running')) return
      const subagents: Record<string, DstSubagentProgress> = {}
      for (const [childId, entry] of entries) {
        if (entry.status === 'running') subagents[childId] = entry
      }
      host.set({ profileState: { ...current, subagents } })
      return
    }
    default:
      return
  }
}

/** Whether a child tool event reports a failure: an explicit `failed`, an error status or a non-zero exit. */
function stepFailedFlag(params: Record<string, any>): boolean {
  if (params?.failed === true || params?.isError === true) return true
  if (typeof params?.status === 'string' && /^(error|failed)$/i.test(params.status)) return true
  return typeof params?.exitCode === 'number' && Number.isFinite(params.exitCode) && params.exitCode !== 0
}

/** One child's tool call as a bounded, one-line step row. */
function subagentStep(params: Record<string, any>): DstSubagentStep | undefined {
  const tool = typeof params.tool === 'string' && params.tool.length > 0 ? params.tool : undefined
  const raw = typeof params.summary === 'string' ? params.summary.replace(/\s+/g, ' ').trim() : ''
  const args = raw.length > SUBAGENT_ARGS_LIMIT ? `${raw.slice(0, SUBAGENT_ARGS_LIMIT - 1)}…` : raw
  const text = tool === undefined ? args : args.length === 0 ? tool : `${tool} ${args}`
  if (text.length === 0) return undefined
  return {
    ...(tool === undefined ? {} : { tool }),
    ...(args.length === 0 ? {} : { args }),
    ...(stepFailedFlag(params) ? { failed: true } : {}),
    text,
  }
}

/**
 * Apply one `dsh-tui/subagent-progress` notification: the child's start/step/tool/end
 * lifecycle folded into `DstState.subagents`.
 *
 * Returns true for its own channel (whatever the payload) and false for anything else,
 * so the core's dispatch never second-guesses the profile.
 */
export function applyDstNotification(
  method: string,
  params: Record<string, any>,
  host: ProfileNotificationHost,
): boolean {
  if (method === BRIDGE_TIMELINE_NOTIFICATION) {
    const snapshot = host.state
    const rawSessionId = typeof params?.sessionId === 'string' ? params.sessionId : snapshot.sessionId
    if (rawSessionId !== snapshot.sessionId) return true
    if (!snapshot.bridgeMethods.includes(BRIDGE_METHODS.timelineState)) return true
    const summary = normalizeTimelineSummary(params)
    if (summary === undefined) return true
    const current = dstState(snapshot)
    const next: DstTimelineState = {
      ...summary,
      sessionId: snapshot.sessionId,
      available: true,
    }
    if (sameTimelineState(current.timeline, next)) return true
    host.set({ profileState: { ...current, timeline: next } })
    return true
  }
  if (method !== 'dsh-tui/subagent-progress') return false
  const childId = typeof params?.childId === 'string' ? params.childId : ''
  if (childId.length === 0) return true
  const phase = typeof params.phase === 'string' ? params.phase : ''
  // A running `/btw` card receives its child tool steps on the same channel, keyed by its
  // `btwId` (`childId`). Update the card directly instead of opening a subagent lane.
  const btw = host.state.items.find((item): item is Extract<Item, { kind: 'btw' }> => item.kind === 'btw' && item.btwId === childId)
  if (btw !== undefined) {
    if (phase === 'tool') {
      const step = subagentStep(params)
      if (step !== undefined && btw.steps[btw.steps.length - 1] !== step.text) {
        const steps = [...btw.steps, step.text]
        while (steps.length > 6) steps.shift()
        host.set({
          items: host.state.items.map(item => item === btw ? { ...btw, steps } : item),
        })
      }
    }
    return true
  }
  const current = dstState(host.state)
  const previous = current.subagents[childId]
  // Only a `start` opens a lane: a step, tool or end for a child this session never saw
  // start belongs to a run it is not following, and inventing a lane for it would leave
  // an entry nothing ever retires.
  if (previous === undefined && phase !== 'start') return true
  const base = previous ?? {
    childId,
    targetSessionId: typeof params.targetSessionId === 'string' && params.targetSessionId.length > 0
      ? params.targetSessionId
      : childId,
    runId: typeof params.runId === 'string' ? params.runId : childId,
    status: 'running' as const,
    steps: [],
    round: 0,
    startedAt: Date.now(),
  }
  let next: DstSubagentProgress
  switch (phase) {
    case 'start':
      next = {
        childId,
        targetSessionId: typeof params.targetSessionId === 'string' && params.targetSessionId.length > 0
          ? params.targetSessionId
          : childId,
        runId: typeof params.runId === 'string' && params.runId.length > 0 ? params.runId : childId,
        ...(typeof params.provider === 'string' && params.provider.length > 0 ? { provider: params.provider } : {}),
        status: 'running',
        steps: previous?.steps ?? [],
        round: previous?.round ?? 0,
        startedAt: Date.now(),
      }
      break
    case 'step':
      next = { ...base, status: 'running', round: base.round + 1 }
      break
    case 'tool': {
      const step = subagentStep(params)
      if (step === undefined) return true
      const steps = [...base.steps, step]
      while (steps.length > SUBAGENT_STEP_LIMIT) steps.shift()
      next = { ...base, status: 'running', steps }
      break
    }
    case 'tool-end': {
      // A child tool call's outcome: a failure marks the newest step of that tool (or the
      // newest step at all) so the lane can show its red cross and pin it in the compact
      // tail instead of letting it elide away (v0.5.4). A success changes nothing.
      if (!stepFailedFlag(params)) return true
      const tool = typeof params.tool === 'string' && params.tool.length > 0 ? params.tool : undefined
      let target = -1
      for (let index = base.steps.length - 1; index >= 0; index -= 1) {
        const candidate = base.steps[index]
        if (candidate !== undefined && (tool === undefined || candidate.tool === tool)) { target = index; break }
      }
      if (target < 0) return true
      const steps = base.steps.map((step, index) => (index === target ? { ...step, failed: true } : step))
      next = { ...base, status: 'running', steps }
      break
    }
    case 'end': {
      const stopReason = typeof params.stopReason === 'string' && params.stopReason.length > 0 ? params.stopReason : undefined
      const failed = stopReason !== undefined && /error|fail|timeout|abort/i.test(stopReason)
      const durationMs = typeof params.durationMs === 'number' && Number.isFinite(params.durationMs)
        ? Math.max(0, Math.trunc(params.durationMs))
        : Math.max(0, Date.now() - base.startedAt)
      next = {
        ...base,
        status: failed ? 'error' : 'done',
        ...(stopReason === undefined ? {} : { stopReason }),
        durationMs,
      }
      break
    }
    default:
      return true
  }
  if (sameSubagent(previous, next)) return true
  host.set({ profileState: { ...current, subagents: { ...current.subagents, [childId]: next } } })
  return true
}

function clearDstTimeline(host: ProfileNotificationHost): void {
  const current = dstState(host.state)
  if (current.timeline === undefined) return
  const { timeline: _timeline, ...rest } = current
  host.set({ profileState: rest })
}

/**
 * Load or clear the DST timeline summary for the active session.
 *
 * Called from `onSessionReady` (initial attach, resume/fork/rewind) and again whenever the
 * bridge's capability set changes, so enabling or disabling `@deepseek-ai/dsh-timeline`
 * live through `/plugins` HMR refreshes or clears the progress strip immediately. A
 * late reply for a replaced session is discarded.
 */
export async function refreshDstTimeline(host: ProfileNotificationHost): Promise<void> {
  const snapshot = host.state
  if (!snapshot.bridgeMethods.includes(BRIDGE_METHODS.timelineState)) {
    clearDstTimeline(host)
    return
  }
  const sessionId = snapshot.sessionId
  if (sessionId.length === 0) return
  let raw: unknown
  try {
    raw = await host.request(BRIDGE_METHODS.timelineState, { sessionId, detail: 'summary' })
  } catch {
    return
  }
  const live = host.state
  if (live.sessionId !== sessionId) return
  if (!live.bridgeMethods.includes(BRIDGE_METHODS.timelineState)) {
    clearDstTimeline(host)
    return
  }
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw) || (raw as Record<string, unknown>).available === false) {
    clearDstTimeline(host)
    return
  }
  const summary = normalizeTimelineSummary(raw)
  if (summary === undefined) return
  const current = dstState(live)
  const next: DstTimelineState = {
    ...summary,
    sessionId,
    available: true,
  }
  if (sameTimelineState(current.timeline, next)) return
  host.set({ profileState: { ...current, timeline: next } })
}

/** Ask a read-only side question off the live session without touching the main transcript. */
export async function askDstBtw(host: ProfileNotificationHost, question: string): Promise<void> {
  await askBtwWith(host, question, {
    method: 'dst/btw',
    missingCapabilityNotice: 'btw needs the dsh-tui bridge in this profile',
  })
}

/** Cancel running `/btw` side questions on a DSH-base profile. */
export async function cancelDstBtw(host: ProfileNotificationHost): Promise<boolean> {
  return cancelBtwWith(host, 'dst/btw-cancel', 'btw cancel needs the dsh-tui bridge in this profile')
}
