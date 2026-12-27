/**
 * Loaded-context report types and the generic `/context` row formatter.
 *
 * The bridge's `session/context` RPC produces a profile-agnostic breakdown of the
 * active session; the TUI renders it as a compact `/context` card. When the RPC is
 * unavailable (a stock SDK server or an older bridge), the same formatter falls back
 * to the live `SessionState` telemetry — model route, context window, token usage and
 * transcript counts — so `/context` never depends on a profile-specific feature.
 *
 * Pure and dependency-free beyond session types: no profile names live here.
 */
import type { SessionState } from './session.js'

/** One loaded skill summary reported by an ecosystem listing. */
export interface ContextSkill {
  name: string
  description?: string
  source?: string
  /** Whether a user can invoke the skill as `/<name>` (resolved invocation policy). */
  userInvocable?: boolean
}

/** One configured MCP server summary (credential-free). */
export interface ContextMcpServer {
  name: string
  status?: string
  transport?: string
  toolCount: number
  tools?: string[]
  error?: string
}

/** Loaded-context model identity. */
export interface SessionContextModel {
  provider?: string
  id?: string
  name?: string
  reasoningEffort?: string
}

/** Token usage of the latest request plus the session's request count. */
export interface SessionContextTokens {
  /** Prompt tokens of the latest request (fresh + cached/reused). */
  prompt?: number
  /** Fresh (uncached) input tokens of the latest request. */
  fresh?: number
  /** Cached/reused input tokens of the latest request. */
  cached?: number
  /** Cache-write input tokens of the latest request, when reported. */
  cacheWrite?: number
  /** Output tokens of the latest request. */
  output?: number
  /** Provider total for the latest request, when reported or derivable. */
  total?: number
  /** Number of settled model requests in the session. */
  requests?: number
  /** Cached share of the latest prompt, as a 0-100 percentage. */
  cacheHitPercent?: number
  /** Prompt occupancy of the context window, as a 0-100 percentage. */
  percentOfWindow?: number
}

/** Registered tool count and a bounded list of tool names. */
export interface SessionContextTools {
  count: number
  names: string[]
  truncated?: boolean
}

/** The `session/context` response. Optional blocks are omitted when their service is unmounted. */
export interface SessionContextReport {
  sessionId?: string
  model?: SessionContextModel
  contextWindow?: number
  tokens?: SessionContextTokens
  messages?: number
  turns?: number
  tools?: SessionContextTools
  instructions?: { count: number }
  skills?: { count: number }
  mcp?: { servers: number; connected: number; tools: number }
}

/** A bounded non-negative integer from an untrusted value, or undefined. */
function count(value: unknown): number | undefined {
  const number = Number(value)
  if (!Number.isFinite(number) || number < 0) return undefined
  return Math.trunc(number)
}

/** A positive integer (capacity/window) from an untrusted value, or undefined. */
function capacity(value: unknown): number | undefined {
  const number = count(value)
  return number !== undefined && number > 0 ? number : undefined
}

/** One clipped nonempty string from an untrusted value, or undefined. */
function label(value: unknown, max: number): string | undefined {
  if (typeof value !== 'string') return undefined
  const clean = value.replace(/\s+/g, ' ').trim()
  if (clean.length === 0) return undefined
  return clean.length <= max ? clean : `${clean.slice(0, max - 1)}…`
}

/** Group-separated integer for the card. */
function amount(value: number): string {
  return Math.max(0, Math.trunc(value)).toLocaleString('en-US')
}

function plural(value: number, singular: string, pluralForm = `${singular}s`): string {
  return `${amount(value)} ${value === 1 ? singular : pluralForm}`
}

const MAX_DISPLAY_TOOL_NAMES = 12

/**
 * Build the `/context` card rows from a bridge report and the live session state.
 * Every value is defensive: a malformed or partial report degrades to the live
 * telemetry or an explicit unknown/empty line, never an exception.
 */
export function contextRows(
  report: SessionContextReport | undefined,
  state: SessionState,
): Array<[string, string]> {
  const rows: Array<[string, string]> = []
  const safeReport = report !== undefined && report !== null && typeof report === 'object' ? report : undefined

  // Model: prefer the live session route when the report omitted it.
  const provider = label(safeReport?.model?.provider, 80) ?? label(state.route?.provider, 80)
  const id = label(safeReport?.model?.id, 120) ?? label(state.route?.model, 120)
  const name = label(safeReport?.model?.name, 120)
  const effort = label(safeReport?.model?.reasoningEffort, 60)
    ?? (typeof state.route?.reasoningEffort === 'string' ? label(state.route.reasoningEffort, 60) : undefined)
  const modelParts: string[] = []
  if (provider !== undefined && id !== undefined) modelParts.push(`${provider}/${id}`)
  else if (id !== undefined) modelParts.push(id)
  else if (provider !== undefined) modelParts.push(provider)
  if (name !== undefined && name !== id && name !== provider) modelParts.push(name)
  if (effort !== undefined) modelParts.push(`effort ${effort}`)
  if (modelParts.length > 0) rows.push(['Model', modelParts.join(' · ')])

  const contextWindow = capacity(safeReport?.contextWindow) ?? capacity(state.contextWindow)
  const reportTokens = safeReport?.tokens ?? {}
  const liveUsage = state.usage
  const reportFresh = count(reportTokens.fresh)
  const reportCached = count(reportTokens.cached)
  const reportCacheWrite = count(reportTokens.cacheWrite)
  const reportOutput = count(reportTokens.output)
  const liveFresh = count(liveUsage?.inputTokens)
  const liveCached = count(liveUsage?.cacheReadTokens)
  const liveOutput = count(liveUsage?.outputTokens)
  const fresh = reportFresh ?? liveFresh
  const cached = reportCached ?? liveCached
  const cacheWrite = reportCacheWrite
  const output = reportOutput ?? liveOutput
  let prompt = count(reportTokens.prompt)
  if (prompt === undefined && (fresh !== undefined || cached !== undefined || cacheWrite !== undefined)) {
    prompt = (fresh ?? 0) + (cached ?? 0) + (cacheWrite ?? 0)
  }
  const total = count(reportTokens.total)
    ?? (liveUsage?.totalTokens !== undefined ? count(liveUsage.totalTokens) : undefined)
  const requests = count(reportTokens.requests)
    ?? (state.sessionUsage !== undefined && state.sessionUsage.requests > 0 ? count(state.sessionUsage.requests) : undefined)
  const percent = count(reportTokens.percentOfWindow)
    ?? (contextWindow !== undefined && prompt !== undefined ? Math.round((100 * prompt) / contextWindow) : undefined)
  const cacheHit = count(reportTokens.cacheHitPercent)
    ?? (prompt !== undefined && prompt > 0 && cached !== undefined ? Math.round((100 * cached) / prompt) : undefined)

  if (prompt !== undefined) {
    if (contextWindow !== undefined) {
      const remaining = Math.max(0, contextWindow - prompt)
      rows.push(['Context', `${amount(prompt)} / ${amount(contextWindow)} (${percent ?? 0}%) · ${amount(remaining)} remaining`])
    } else {
      rows.push(['Context', `${amount(prompt)} tokens · window unknown`])
    }
  } else if (contextWindow !== undefined) {
    rows.push(['Context', `window ${amount(contextWindow)} tokens · no request yet`])
  } else {
    rows.push(['Context', 'no request yet'])
  }

  if (prompt === undefined && fresh === undefined && cached === undefined && output === undefined) {
    rows.push(['Tokens', 'no tokens reported yet'])
  } else {
    const parts: string[] = []
    if (prompt !== undefined) parts.push(`prompt ${amount(prompt)}`)
    if (fresh !== undefined) parts.push(`fresh ${amount(fresh)}`)
    if (cached !== undefined) parts.push(`cached ${amount(cached)}`)
    if (cacheHit !== undefined && cached !== undefined && cacheHit <= 100) parts.push(`hit ${cacheHit}%`)
    if (output !== undefined) parts.push(`output ${amount(output)}`)
    if (total !== undefined && total !== ((prompt ?? 0) + (output ?? 0))) parts.push(`total ${amount(total)}`)
    if (requests !== undefined && requests > 0) parts.push(`${plural(requests, 'request')}`)
    rows.push(['Tokens', parts.length > 0 ? parts.join(' · ') : 'no tokens reported yet'])
  }

  const messages = count(safeReport?.messages)
    ?? count(state.items.filter(item => item.kind === 'user' || item.kind === 'assistant').length)
  const turns = count(safeReport?.turns)
    ?? count(state.items.filter(item => item.kind === 'turn-end').length)
  rows.push(['Messages', amount(messages ?? 0)])
  rows.push(['Turns', amount(turns ?? 0)])

  const reportTools = safeReport?.tools !== undefined && safeReport.tools !== null ? safeReport.tools : undefined
  if (reportTools !== undefined) {
    const countTools = count(reportTools.count) ?? 0
    const names = Array.isArray(reportTools.names)
      ? reportTools.names
        .map(entry => label(entry, 80))
        .filter((entry): entry is string => entry !== undefined)
      : []
    const shown = names.slice(0, MAX_DISPLAY_TOOL_NAMES)
    const hidden = names.length - shown.length
    let value = `${plural(countTools, 'tool')} registered`
    if (shown.length > 0) value += ` · ${shown.join(', ')}${hidden > 0 ? ` · +${hidden} more` : ''}`
    if (reportTools.truncated === true) value += ' · list truncated'
    rows.push(['Tools', value])
  } else {
    const seen = [...new Set(state.items
      .filter((item): item is Extract<typeof item, { kind: 'tool-call' }> => item.kind === 'tool-call')
      .map(item => label(item.name, 80))
      .filter((entry): entry is string => entry !== undefined))]
    const shown = seen.slice(0, MAX_DISPLAY_TOOL_NAMES)
    rows.push(['Tools', shown.length > 0
      ? `${plural(seen.length, 'tool')} seen · ${shown.join(', ')}${seen.length > shown.length ? ' · +more' : ''}`
      : 'not reported'])
  }

  const instructionCount = count(safeReport?.instructions?.count)
  if (instructionCount !== undefined) {
    rows.push(['Instructions', `${plural(instructionCount, 'file')} loaded`])
  }
  const skillCount = count(safeReport?.skills?.count)
  if (skillCount !== undefined) {
    rows.push(['Skills', `${plural(skillCount, 'skill')} loaded`])
  }
  if (safeReport?.mcp !== undefined && safeReport.mcp !== null) {
    const servers = count(safeReport.mcp.servers) ?? 0
    const connected = count(safeReport.mcp.connected) ?? 0
    const tools = count(safeReport.mcp.tools) ?? 0
    rows.push(['MCP', `${plural(servers, 'server')} · ${amount(connected)} connected · ${plural(tools, 'tool')}`])
  }

  return rows
}
