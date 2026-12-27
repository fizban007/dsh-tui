/**
 * Capability-gated per-session tool filtering for `dst exec --tools/--disallowed-tools`.
 *
 * DSH's scoped `agent.ctx.tools.restrict()` masks inherited tools for one live agent while
 * leaving every other agent in the profile untouched. The agent's model-step tool
 * declarations come from `ctx.tools.getAll(agent)`, so hiding a tool here removes it both
 * from DSH model schemas and from Flare's `tool_choice.allowed_tools` (the Flare adapter
 * derives its allowed set from the declarations DSH passes in `options.tools`).
 */

export interface ToolFilterHost {
  /** The profile's `ctx.tools` service (`getAll` and the agent's `ctx.tools.restrict`). */
  tools: unknown
  /** Resolve the live agent for `sessionId`, provisioning a fresh session when needed. */
  agentFor(sessionId: string): Promise<any> | any
}

export interface ToolFilterResult {
  /** The tools the session can still call after this filter, in available order. */
  tools: string[]
  /** The tools available to the agent before this filter was applied. */
  available: string[]
}

interface ToolFilterRequest {
  allow?: string[] | undefined
  deny?: string[] | undefined
}

function parseNameList(raw: unknown, field: 'allow' | 'deny'): string[] | undefined {
  if (raw === undefined) return undefined
  if (!Array.isArray(raw)) throw new TypeError(`session/tool-filter ${field} must be an array of tool names`)
  const names: string[] = []
  for (const item of raw) {
    if (typeof item !== 'string') throw new TypeError(`session/tool-filter ${field} must name tools as strings`)
    const name = item.trim()
    if (name.length === 0) throw new TypeError(`session/tool-filter ${field} contains an empty tool name`)
    if (!names.includes(name)) names.push(name)
  }
  return names
}

function parseRequest(params: unknown): ToolFilterRequest {
  const p = (params ?? {}) as Record<string, unknown>
  if (typeof p.sessionId !== 'string' || p.sessionId.length === 0) {
    throw new TypeError('session/tool-filter needs a non-empty sessionId')
  }
  const allow = parseNameList(p.allow, 'allow')
  const deny = parseNameList(p.deny, 'deny')
  if (allow === undefined && deny === undefined) {
    throw new TypeError('session/tool-filter needs allow and/or deny')
  }
  return { allow, deny }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function toolNames(entries: unknown): string[] {
  if (!Array.isArray(entries)) throw new Error('the tools service returned no tool list')
  const names: string[] = []
  for (const entry of entries) {
    const name = typeof entry === 'string' ? entry : (entry as { name?: unknown } | undefined)?.name
    if (typeof name === 'string' && name.length > 0 && !names.includes(name)) names.push(name)
  }
  return names
}

/**
 * Apply an allow/deny filter to one live session and return the tools that remain.
 *
 * Validation is fail-closed and happens before any restriction is installed:
 * - both lists are checked against the tools the agent currently inherits, so a typo in
 *   either flag is an error rather than a silently ignored deny;
 * - an explicit non-empty allow list completely removed by deny is a contradiction;
 * - an explicit empty allow list (`--tools ""` is rejected at the CLI, so this means a
 *   direct RPC caller asking for zero tools) and a deny-only filter that removes every
 *   tool are allowed and leave the agent tool-less.
 */
export async function filterSessionTools(host: ToolFilterHost, params: unknown): Promise<ToolFilterResult> {
  const request = parseRequest(params)
  const sessionId = (params as { sessionId: string }).sessionId
  const service = host.tools as { getAll?: (agent: unknown) => unknown } | undefined | null
  if (service === undefined || service === null || typeof service.getAll !== 'function') {
    throw new Error('session/tool-filter needs the tools service in this profile')
  }
  const agent = await host.agentFor(sessionId)
  if (agent === undefined || agent === null) throw new Error(`session/tool-filter found no live agent for session ${sessionId}`)
  let available: string[]
  try {
    available = toolNames(service.getAll(agent))
  } catch (error) {
    throw new Error(`session/tool-filter could not read the session tools: ${errorMessage(error)}`)
  }
  const known = new Set(available)
  const knownList = available.length === 0 ? '(none)' : available.join(', ')
  for (const [field, list] of [['allow', request.allow], ['deny', request.deny]] as const) {
    if (list === undefined) continue
    const unknown = list.filter(name => !known.has(name))
    if (unknown.length > 0) {
      throw new Error(
        `session/tool-filter ${field} names unknown tool${unknown.length > 1 ? 's' : ''} ${unknown.map(name => JSON.stringify(name)).join(', ')}; available tools: ${knownList}`,
      )
    }
  }
  const deny = new Set(request.deny ?? [])
  const allow = request.allow === undefined ? undefined : new Set(request.allow)
  const effective = available.filter(name => (allow === undefined || allow.has(name)) && !deny.has(name))
  if (allow !== undefined && allow.size > 0 && effective.length === 0) {
    throw new Error('session/tool-filter is contradictory: allow and deny leave no tools')
  }
  const scoped = (agent as { ctx?: { tools?: { restrict?: (filter: { allow?: string[]; deny?: string[] }) => unknown } } }).ctx?.tools
  if (scoped === undefined || typeof scoped.restrict !== 'function') {
    throw new Error('session/tool-filter needs agent-scoped ctx.tools.restrict in this profile')
  }
  try {
    if (allow !== undefined) scoped.restrict({ allow: effective })
    else scoped.restrict({ deny: [...deny] })
  } catch (error) {
    throw new Error(`session/tool-filter could not restrict the session tools: ${errorMessage(error)}`)
  }
  return { tools: effective, available }
}
