/**
 * DST's contribution to `dst exec --output-format ndjson`.
 *
 * The bridge relays `dsh-tui/subagent-progress` notifications (`SubagentProgressEvent` from
 * `src/bridge/dst.ts`) for every child run the `subagents` service starts. This module
 * translates them into the flattened `subagent_*` events of `dst`'s v1 NDJSON stream:
 * `subagent_started`, `subagent_tool_call`, `subagent_tool_result`, `subagent_completed`.
 *
 * One translator per exec run, so the per-child bookkeeping (which tool is in flight for a
 * child, so its `tool-end` names the right call) is scoped to that run.
 */
import type { ExecEventTranslator, ExecProfileEvent } from '../types.js'

function textField(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

function numberField(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

/** Build the per-run DST translator for `dst exec --output-format ndjson`. */
export function createDstExecEvents(): ExecEventTranslator {
  /** Child id → the tool of its newest `tool` phase, so a `tool-end` names what finished. */
  const inFlight = new Map<string, string>()

  const translateProgress = (params: Record<string, any>): ExecProfileEvent[] => {
    const childId = textField(params.childId)
    if (childId === undefined) return []
    const base: Record<string, unknown> = { childId }
    const runId = textField(params.runId)
    if (runId !== undefined) base.runId = runId
    const provider = textField(params.provider)
    if (provider !== undefined) base.provider = provider
    const phase = textField(params.phase)
    switch (phase) {
      case 'start':
        return [{ type: 'subagent_started', ...base }]
      case 'tool': {
        const tool = textField(params.tool) ?? 'tool'
        inFlight.set(childId, tool)
        const summary = textField(params.summary)
        return [{
          type: 'subagent_tool_call',
          ...base,
          tool,
          ...(summary === undefined ? {} : { summary }),
        }]
      }
      case 'tool-end': {
        const tool = textField(params.tool) ?? inFlight.get(childId) ?? 'tool'
        inFlight.delete(childId)
        return [{ type: 'subagent_tool_result', ...base, tool, failed: params.failed === true }]
      }
      case 'end': {
        inFlight.delete(childId)
        const durationMs = numberField(params.durationMs)
        const stopReason = textField(params.stopReason)
        return [{
          type: 'subagent_completed',
          ...base,
          ...(stopReason === undefined ? {} : { stopReason }),
          ...(durationMs === undefined ? {} : { durationMs }),
        }]
      }
      default:
        // `step` narration emits nothing of its own.
        return []
    }
  }

  return {
    notification(method, params) {
      if (method !== 'dsh-tui/subagent-progress') return undefined
      return translateProgress(params)
    },
  }
}
