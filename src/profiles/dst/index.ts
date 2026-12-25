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
import type { ProfileExtension } from '../types.js'
import { dstActivityStatus, dstArgSummary, dstFooterBadges, renderPlanExitResult, renderSubagentLane, renderTodoResult, todoListLines } from './render.js'
import { applyDstNotification, applyDstSessionEvent, dstState } from './state.js'

export const dstProfile: ProfileExtension = {
  id: 'dst',
  commands: [
    { name: '/todos', about: 'show the current session todo checklist', group: 'Session', kind: 'local' },
  ],
  chrome: {
    activityStatus: (state, runningTool, nowMs) => dstActivityStatus(state, runningTool, nowMs),
    footerBadges: (state, width) => dstFooterBadges(state, width),
  },
  tools: {
    isLaneTool: name => name === 'subagent',
    toolArgSummary: (name, args) => dstArgSummary(name, args),
    renderToolLane: (entry, ctx, folds) => renderSubagentLane(entry, ctx, folds),
    renderToolResult(entry, ctx, open, target) {
      if (entry.result === undefined) return undefined
      if (entry.call.name === 'todo_write') return renderTodoResult(entry, ctx, open, target)
      if (entry.call.name === 'exit_plan_mode') return renderPlanExitResult(entry, ctx, open, target)
      return undefined
    },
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
  handleCommand(name, _raw, _args, controller) {
    if (name !== '/todos') return false
    const todos = dstState(controller.getSnapshot()).todos
    if (todos.length === 0) {
      controller.addInfo([[{ text: 'No todos in this session yet.', dim: true }]])
      return true
    }
    // The core's info renderer wraps each row to the terminal it is drawing in, so the
    // checklist is laid out here at the current width and re-wrapped there if narrower.
    const width = process.stdout.columns ?? 100
    controller.addInfo(todoListLines(todos, width).map(line => line.spans))
    return true
  },
}
