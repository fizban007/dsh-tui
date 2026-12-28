/**
 * The DST profile: the DSH-base front end.
 *
 * No Flare commands, hints, worker lanes or `/btw` — instead everything the DSH-base
 * rows bring with them: plan mode (`/plan`, `exit_plan_mode`), goals (`/goal`), the
 * session todo list (`todo_write`, `/todos`), live subagent lanes, footer badges for
 * that state, and argument summaries for the DSH-base web and subagent tools.
 *
 * All of it reaches the core through `ProfileExtension`: the core stores the profile's
 * state in `SessionState.profileState`, passes it to the renderers and never reads its
 * shape.
 */
import { parseArgs } from '../../core/tools.js'
import { BRIDGE_METHODS } from '../../core/bridge-contract.js'
import type { CommandSpec } from '../../core/commands.js'
import type { SessionState } from '../../core/session.js'
import { btwActivityStatus, btwCardMarkdown, isLiveBtwItem, renderBtwCard, runningBtw } from '../btw.js'
import type { ProfileExtension } from '../types.js'
import {
  dstActivityStatus, dstArgSummary, dstFooterBadges, dstTimelineDockLines, dstTodoDockLines, planMarkdown,
  renderPlanExitResult, renderSubagentLane, renderTimelineToolResult, renderTodoResult, todoListLines,
} from './render.js'
import {
  applyDstNotification, applyDstSessionEvent, askDstBtw, cancelDstBtw, dstState, normalizeTodos,
  refreshDstTimeline,
} from './state.js'
import { createDstExecEvents } from './exec-events.js'
import {
  ensureDstSkillsLoaded, showDstJobs, showDstMcp, showDstSkills, showDstSubagents,
} from './ecosystem.js'

function busyState(state: SessionState): boolean {
  return state.inFlight || state.status === 'running'
}

/**
 * Whether a DST `subagent` lane of this session is still running: a `subagent` tool call
 * with no matching `tool-result` yet.
 *
 * A running lane animates its spinner from the wall clock, so the TUI keeps its 50 ms tick
 * alive while one is in flight — a subagent waiting on a long tool call still moves on
 * screen (v0.5.4).
 */
function hasRunningSubagentLane(state: SessionState): boolean {
  const answered = new Set<string>()
  for (const item of state.items) if (item.kind === 'tool-result') answered.add(item.callId)
  return state.items.some(item =>
    item.kind === 'tool-call' && item.name === 'subagent' && !answered.has(item.callId))
}

const SKILL_NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/

function skillCommands(state: SessionState): CommandSpec[] {
  const commands: CommandSpec[] = []
  const seen = new Set<string>()
  for (const skill of dstState(state).userSkills ?? []) {
    if (skill === null || typeof skill !== 'object' || skill.userInvocable === false) continue
    const name = typeof skill.name === 'string' ? skill.name.trim() : ''
    if (!SKILL_NAME.test(name) || seen.has(name)) continue
    seen.add(name)
    const description = typeof skill.description === 'string'
      ? skill.description.replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 120)
      : ''
    commands.push({
      name: `/${name}`,
      about: description.length > 0 ? description : 'skill',
      group: 'Skills',
      kind: 'local',
    })
  }
  return commands
}

export const dstProfile: ProfileExtension = {
  id: 'dst',
  commands: [
    { name: '/btw', about: 'ask a read-only side question off the current turn (works while busy)', group: 'Conversation', kind: 'local' },
    { name: '/todos', about: 'show the current session todo checklist', group: 'Session', kind: 'local' },
    { name: '/skills', about: 'list loaded skills (/skills [filter])', group: 'Session', kind: 'local', requires: 'dst/skills' },
    { name: '/mcp', about: 'show configured MCP servers and their status', group: 'Session', kind: 'local', requires: 'dst/mcp' },
    { name: '/jobs', about: 'list background jobs (/jobs kill <id>)', group: 'Session', kind: 'local', requires: BRIDGE_METHODS.dstJobs },
    { name: '/subagents', about: 'list active and recent subagents (/subagents cancel <#|id>)', group: 'Session', kind: 'local', requires: BRIDGE_METHODS.dstSubagentCancel },
  ],
  dynamicCommands: skillCommands,
  onSessionReady: async (_state, host) => {
    await ensureDstSkillsLoaded(host)
    await refreshDstTimeline(host)
  },
  shortcutOverrides: {
    esc: 'stop the model or /btw',
  },
  chrome: {
    busyPlaceholder: state => (busyState(state) ? 'Steer (Enter) · queue next (Tab) · /btw' : undefined),
    activityStatus: (state, runningTool, nowMs) => dstActivityStatus(state, runningTool, nowMs) ?? btwActivityStatus(state, nowMs),
    footerBadges: (state, width) => dstFooterBadges(state, width),
    dockLines: (state, width) => [
      ...dstTimelineDockLines(state, width),
      ...dstTodoDockLines(state, width),
    ],
  },
  tools: {
    isLaneTool: name => name === 'subagent',
    toolArgSummary: (name, args) => dstArgSummary(name, args),
    renderToolLane: (entry, ctx, folds) => renderSubagentLane(entry, ctx, folds),
    renderToolResult(entry, ctx, open, target) {
      if (entry.result === undefined) return undefined
      if (entry.call.name === 'todo_write') return renderTodoResult(entry, ctx, open, target)
      if (entry.call.name === 'exit_plan_mode') return renderPlanExitResult(entry, ctx, open, target)
      const timeline = renderTimelineToolResult(entry, ctx, open, target)
      if (timeline !== undefined) return timeline
      return undefined
    },
  },
  items: {
    isLiveItem: item => isLiveBtwItem(item),
    renderCustomItem(item, ctx, folds) {
      if (item.kind !== 'btw') return undefined
      return renderBtwCard(item, ctx.width, {
        ...(folds === undefined ? {} : { folds }),
        expanded: ctx.expanded,
        inTurn: ctx.inTurn === true,
        ...(ctx.rail === undefined ? {} : { rail: ctx.rail }),
      })
    },
  },
  exportToolDetails(call, result, state) {
    if (call.name === 'todo_write' && result?.status !== 'error') {
      const args = parseArgs(call.args)
      const fromCall = args === undefined ? [] : normalizeTodos(args.todos)
      const todos = fromCall.length > 0 ? fromCall : dstState(state).todos
      if (todos.length === 0) return undefined
      const lines = todos.map(todo => {
        const mark = todo.status === 'completed' ? 'x' : ' '
        const note = todo.status === 'in_progress' ? ' _(in progress)_' : ''
        return `- [${mark}] ${todo.content}${note}`
      })
      return `**Checklist:**\n\n${lines.join('\n')}`
    }
    if (call.name === 'exit_plan_mode') {
      const plan = planMarkdown({ call, ...(result === undefined ? {} : { result }) })
      if (plan === undefined || plan.trim().length === 0) return undefined
      return `**Plan:**\n\n${plan.trim()}`
    }
    return undefined
  },
  exportCustomItem(item, _state) {
    if (item.kind !== 'btw') return undefined
    return btwCardMarkdown(item)
  },
  onSessionEvent(event, host, options) {
    applyDstSessionEvent(event, host, options ?? {})
  },
  onSessionReset(host) {
    // The controller has already dropped `profileState` with the session; this profile
    // keeps nothing else per session, so the hook only clears a stale value if one
    // survived a reset path that did not go through `SessionController`.
    if (host.state.profileState !== undefined) host.set({ profileState: undefined })
  },
  onNotification: (method, params, host) => applyDstNotification(method, params, host),
  createExecEvents: () => createDstExecEvents(),
  async onEscape(state, controller) {
    if (runningBtw(state) === undefined) return undefined
    const cancelled = await cancelDstBtw(controller.profileHost)
    return cancelled ? { flash: 'btw cancelled' } : {}
  },
  isActivityAnimating: state => runningBtw(state) !== undefined || hasRunningSubagentLane(state),
  handleCommand(name, _raw, args, controller) {
    if (name === '/btw') {
      void askDstBtw(controller.profileHost, args)
      return true
    }
    if (name === '/skills') {
      void showDstSkills(controller, args)
      return true
    }
    if (name === '/mcp') {
      void showDstMcp(controller)
      return true
    }
    if (name === '/jobs') {
      void showDstJobs(controller, args)
      return true
    }
    if (name === '/subagents') {
      void showDstSubagents(controller, args)
      return true
    }
    if (name !== '/todos') return false
    const dst = dstState(controller.getSnapshot())
    const todos = dst.todos
    if (todos.length === 0) {
      controller.addInfo([[{ text: 'No todos in this session yet.', dim: true }]])
      return true
    }
    const done = todos.filter(todo => todo.status === 'completed').length
    const active = todos.filter(todo => todo.status === 'in_progress').length
    const pending = todos.length - done - active
    if (dst.todosStale !== true && active + pending > 0) {
      const collapsed = dst.todosCollapsed === true
      controller.profileHost.set({ profileState: { ...dst, todosCollapsed: !collapsed } })
      controller.flash?.(collapsed ? 'Todos expanded · /todos to collapse' : 'Todos collapsed · /todos to expand', 2)
      return true
    }
    // The core's info renderer wraps each row to the terminal it is drawing in, so the
    // checklist is laid out here at the current width and re-wrapped there if narrower.
    const width = process.stdout.columns ?? 100
    controller.addInfo(todoListLines(todos, width).map(line => line.spans))
    return true
  },
}
