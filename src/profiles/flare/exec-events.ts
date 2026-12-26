/**
 * Flare's contribution to `dst exec --output-format ndjson`.
 *
 * The Flare plugin relays every scout/audit/modify worker's progress as
 * `dsh-tui/worker-progress` notifications (`{ ...event, sessionId, callId, kind }`, where the
 * event carries a `phase`). This module translates those notifications into the flattened
 * `fork_*` / `worker_*` events of `dst`'s v1 NDJSON stream, and closes a fork (`fork_completed`)
 * when the tool result of the call that started it arrives in the session log.
 *
 * One translator per exec run: the map of open forks is this run's state, so two runs never
 * see each other's workers. Nothing here imports the core exec runner — only the seam types.
 */
import type { ExecEventTranslator, ExecProfileEvent } from '../types.js'
import { FLARE_WORKER_TOOLS } from './tools.js'

/** Fields every worker event carries: which fork, which worker kind, which round. */
function forkBase(params: Record<string, any>): Record<string, unknown> {
  const base: Record<string, unknown> = {}
  const callId = typeof params.callId === 'string' && params.callId.length > 0 ? params.callId : undefined
  if (callId !== undefined) base.forkId = callId
  if (typeof params.kind === 'string' && params.kind.length > 0) base.kind = params.kind
  if (typeof params.round === 'number' && Number.isFinite(params.round)) base.round = params.round
  return base
}

function textField(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

function numberField(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

/** Build the per-run Flare translator for `dst exec --output-format ndjson`. */
export function createFlareExecEvents(): ExecEventTranslator {
  /** Fork id → the worker kind its `start` event named, so its tool result can close it. */
  const forks = new Map<string, { kind: string }>()
  /**
   * Fork id → whether its worker was last reported thinking. The worker flushes a
   * `phase: 'thinking'` snapshot every ~100 ms while it reasons; only a change of the active
   * state is an event (`worker_reasoning` carries the throttled tails).
   */
  const thinkingActive = new Map<string, boolean>()

  const translateProgress = (params: Record<string, any>): ExecProfileEvent[] => {
    const phase = textField(params.phase)
    const base = forkBase(params)
    switch (phase) {
      case 'start': {
        const forkId = typeof base.forkId === 'string' ? base.forkId : undefined
        if (forkId !== undefined && !forks.has(forkId)) {
          forks.set(forkId, { kind: typeof base.kind === 'string' ? base.kind : 'worker' })
        }
        return [{
          type: 'fork_started',
          ...base,
          ...(params.overlayfs === true ? { overlayfs: true } : {}),
        }]
      }
      case 'thinking': {
        // Transition-only: the 100 ms tail flush repeats the same `thinking: true` snapshot
        // many times per reasoning phase, and only entering/leaving the phase is an event.
        const forkId = typeof base.forkId === 'string' ? base.forkId : ''
        const active = params.thinking === true
        if (thinkingActive.get(forkId) === active) return []
        thinkingActive.set(forkId, active)
        return [{ type: 'worker_thinking', ...base, active }]
      }
      case 'reasoning': {
        const tail = textField(params.text) ?? textField(params.reasoningTail) ?? ''
        return [{ type: 'worker_reasoning', ...base, tail }]
      }
      case 'tool': {
        const toolId = numberField(params.toolId)
        const summary = textField(params.summary) ?? textField(params.text)
        return [{
          type: 'worker_tool_call',
          ...base,
          tool: textField(params.tool) ?? 'tool',
          ...(summary === undefined ? {} : { summary }),
          ...(toolId === undefined ? {} : { toolId }),
        }]
      }
      case 'tool-done': {
        const durationMs = numberField(params.durationMs)
        const exitCode = numberField(params.exitCode)
        const toolId = numberField(params.toolId)
        return [{
          type: 'worker_tool_result',
          ...base,
          tool: textField(params.tool) ?? 'tool',
          isError: params.isError === true,
          ...(durationMs === undefined ? {} : { durationMs }),
          ...(exitCode === undefined ? {} : { exitCode }),
          ...(toolId === undefined ? {} : { toolId }),
        }]
      }
      case 'output':
        return [{
          type: 'worker_shell_output',
          ...base,
          tool: textField(params.tool) ?? 'shell',
          chunk: typeof params.text === 'string' ? params.text : '',
        }]
      case 'nudge':
        return [{
          type: 'warning',
          source: 'worker_nudge',
          ...base,
          message: textField(params.message) ?? 'worker nudge',
        }]
      case 'notice':
        return [{
          type: 'warning',
          source: 'worker_notice',
          ...base,
          message: textField(params.message) ?? 'worker notice',
          ...(textField(params.level) === undefined ? {} : { level: params.level }),
        }]
      default:
        // `round` and any future bookkeeping phase emits nothing.
        return []
    }
  }

  return {
    notification(method, params) {
      if (method !== 'dsh-tui/worker-progress') return undefined
      return translateProgress(params)
    },
    sessionEvent(event) {
      if (event?.type !== 'tool/result') return undefined
      const data = (event.data ?? {}) as Record<string, any>
      const message = (data.message ?? {}) as Record<string, any>
      const callId = textField(message.toolCallId) ?? textField(data.callId) ?? textField(data.callID)
      if (callId === undefined) return undefined
      const fork = forks.get(callId)
      if (fork === undefined) return undefined
      forks.delete(callId)
      // A worker call is `scout`/`audit`/`modify`; its tool result is the fork's completion.
      const name = textField(data.name) ?? textField(message.name)
      const kind = name !== undefined && FLARE_WORKER_TOOLS.has(name) ? name : fork.kind
      const failed = data.error !== undefined || message.isError === true
      const output = textField(message.content?.[0]?.text) ?? textField(data.text)
      return [{
        type: 'fork_completed',
        forkId: callId,
        kind,
        succeeded: !failed,
        ...(output === undefined ? {} : { summary: output }),
      }]
    },
  }
}
