/**
 * Bridge-side context collectors: the generic `session/context` breakdown plus shared
 * defensive helpers for the read-only DSH ecosystem listings (`dst/skills`, `dst/mcp`).
 *
 * Everything reads mounted DSH services defensively (0.3.x and 0.4.0-rc.1 APIs differ in
 * small details) and returns bounded, credential-free plain JSON. Nothing here names a
 * profile: a DSH-base session and a Flare session use the same code path.
 */
import { redactSecrets, redactUrlCredentials } from '../core/redact.js'
import type {
  ContextMcpServer, ContextSkill, SessionContextReport,
} from '../core/context.js'

/** Bound on skill summaries one `dst/skills` response carries. */
export const MAX_SKILLS = 100
export const MAX_SKILL_NAME = 80
export const MAX_SKILL_DESCRIPTION = 200
export const MAX_SKILL_SOURCE = 64
/** Bounds on MCP server rows, tool names and diagnostics one `dst/mcp` response carries. */
export const MAX_MCP_SERVERS = 50
export const MAX_MCP_NAME = 80
export const MAX_MCP_STATUS = 40
export const MAX_MCP_TRANSPORT = 32
export const MAX_MCP_TOOLS = 20
export const MAX_MCP_TOOL_NAME = 80
export const MAX_MCP_ERROR = 240
/** Bounds on the loaded-context tool-name summary. */
export const MAX_CONTEXT_TOOL_NAMES = 40
export const MAX_CONTEXT_TOOL_NAME = 80

/** Resolve a Cordis service without tripping its inject guard when the service is absent. */
export function serviceOf(ctx: any, name: string): any {
  try {
    const value = ctx?.get?.(name)
    if (value !== undefined) return value
  } catch { /* fall through */ }
  try {
    return ctx?.[name]
  } catch {
    return undefined
  }
}

/** Whether `service` exposes a callable `name`. */
export function hasFunction(service: unknown, name: string): boolean {
  if (service === undefined || service === null) return false
  return typeof (service as Record<string, unknown>)[name] === 'function'
}

const UNSAFE_DISPLAY = /[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g

/** Collapse whitespace/control characters and bound a display string without splitting a surrogate pair. */
export function boundText(value: unknown, max: number): string {
  if (value === undefined || value === null) return ''
  const raw = typeof value === 'string' ? value : String(value)
  const clean = raw.replace(UNSAFE_DISPLAY, ' ').replace(/\s+/g, ' ').trim()
  const limit = Math.max(0, Math.trunc(max))
  if (limit === 0) return ''
  if (clean.length <= limit) return clean
  let cut = clean.slice(0, Math.max(0, limit - 1))
  const last = cut.charCodeAt(cut.length - 1)
  if (last >= 0xd800 && last <= 0xdbff) cut = cut.slice(0, -1)
  return `${cut.trimEnd()}…`
}

/** Replace whole URL tokens that carry credentials or a sensitive query value. */
function scrubCredentialUrls(text: string): string {
  return text.replace(/[a-z][a-z0-9+.-]*:\/\/[^\s"'<>]+/gi, token => {
    const trailing = /[)\].,;:!?]+$/.exec(token)?.[0] ?? ''
    const body = trailing.length > 0 ? token.slice(0, -trailing.length) : token
    return redactUrlCredentials(body) !== body ? `[redacted-url]${trailing}` : token
  })
}

/**
 * Sanitize an untrusted diagnostic string: credential templates, credentialed URLs,
 * auth headers/key-value secrets, token shapes (Bearer, sk-…, URL userinfo/query), then
 * bound the result. Never returns env vars, headers or raw credentialed URLs.
 */
export function sanitizeErrorText(value: unknown, max = MAX_MCP_ERROR): string {
  const raw = typeof value === 'string'
    ? value
    : value instanceof Error ? value.message : value === undefined || value === null ? '' : String(value)
  if (raw.length === 0) return ''
  let text = raw.replace(/\$\{credential:[^}]*\}/gi, '[redacted]')
  text = scrubCredentialUrls(text)
  text = redactSecrets(text, [])
  // Standalone `Bearer <token>` (no Authorization key) is still a credential.
  text = text.replace(/\bBearer\s+[^\s"',;]+/gi, 'Bearer [redacted]')
  // Auth headers may carry an auth scheme (`Basic …`, `Digest …`) whose value is one
  // whitespace-delimited pair, so redact the whole value before the generic key pass.
  text = text.replace(
    /(["']?\b(?:authorization|proxy-authorization)\b["']?\s*[:=]\s*)(?:"[^"]*"|'[^']*'|(?:Bearer|Basic|Digest|Token)\s+[^\s,;"']+|[^\s,;]+)/gi,
    '$1[redacted]',
  )
  text = text.replace(
    /(["']?\b(?:authorization|proxy-authorization|x-api-key|api[-_]?key|access[-_]?token|refresh[-_]?token|token|secret|password|passwd|credentials?)\b["']?\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi,
    '$1[redacted]',
  )
  return boundText(text, max)
}

/** Normalize one skill summary from the skill registry (summary shape in 0.3.x/0.4.0-rc.1). */
export function normalizeSkillSummary(raw: any): ContextSkill | undefined {
  if (raw === null || typeof raw !== 'object') return undefined
  const name = boundText(raw.name, MAX_SKILL_NAME)
  if (name.length === 0) return undefined
  const description = boundText(raw.description, MAX_SKILL_DESCRIPTION)
  const source = boundText(raw.source, MAX_SKILL_SOURCE)
  const invocation = raw.invocation
  const userInvocable = invocation !== null && typeof invocation === 'object'
    && typeof invocation.userInvocable === 'boolean'
    ? invocation.userInvocable
    : typeof raw.userInvocable === 'boolean' ? raw.userInvocable : undefined
  return {
    name,
    ...(description.length > 0 ? { description } : {}),
    ...(source.length > 0 ? { source } : {}),
    ...(userInvocable === undefined ? {} : { userInvocable }),
  }
}

/** Read a server's transport from the MCP manager's live entry config without exposing any other field. */
function transportOf(view: any, entries: Record<string, any>): string | undefined {
  const direct = boundText(view?.transport, MAX_MCP_TRANSPORT)
  if (direct.length > 0) return direct
  const name = typeof view?.name === 'string' ? view.name : ''
  const entry = name.length > 0 && entries !== null && typeof entries === 'object' ? entries[name] : undefined
  const transport = boundText(entry?.transport, MAX_MCP_TRANSPORT)
  return transport.length > 0 ? transport : undefined
}

/** Read MCP manager entries from the Volatile config, defensively across manager builds. */
function mcpEntriesOf(manager: any): Record<string, any> {
  try {
    const servers = manager?.config?.servers
    const value = servers !== null && typeof servers === 'object' && typeof servers.get === 'function'
      ? servers.get()
      : servers
    return value !== null && typeof value === 'object' && !Array.isArray(value) ? value : {}
  } catch {
    return {}
  }
}

/**
 * Collect MCP tools from the live `ctx.tools` registry, grouped by server.
 *
 * MCP clients (direct `dsh-mcp-client` rows and manager-mounted instances alike) register
 * their tools on `ctx.tools` under `mcp__<server>__<raw>`; the live tool list gives their
 * names without touching any connection or configuration. Scoped to the active agent when
 * available (on-demand loads and restrictions are scope-sensitive).
 */
async function readMcpToolsByServer(ctx: any, agent?: any): Promise<Map<string, string[]>> {
  const byServer = new Map<string, string[]>()
  const tools = serviceOf(ctx, 'tools')
  if (hasFunction(tools, 'getAll')) {
    let defs: any
    try {
      defs = await Promise.resolve(tools.getAll(agent))
    } catch {
      try { defs = await Promise.resolve(tools.getAll()) } catch { defs = [] }
    }
    if (defs !== null && typeof defs === 'object' && typeof defs[Symbol.iterator] === 'function') {
      for (const definition of defs as Iterable<any>) {
        const publicName = typeof definition?.name === 'string' ? definition.name : ''
        if (!publicName.startsWith('mcp__')) continue
        const rest = publicName.slice('mcp__'.length)
        const separator = rest.indexOf('__')
        if (separator <= 0) continue
        const server = boundText(rest.slice(0, separator), MAX_MCP_NAME)
        if (server.length === 0) continue
        const rawTools = byServer.get(server) ?? []
        const rawName = boundText(rest.slice(separator + 2), MAX_MCP_TOOL_NAME)
        if (rawName.length > 0 && !rawTools.includes(rawName)) rawTools.push(rawName)
        byServer.set(server, rawTools)
      }
    }
  }
  return byServer
}

/**
 * Collect bounded, credential-free MCP server rows from the mounted `mcpManager` service.
 * Tool names come from the shared `ctx.tools` namespace; no config/env/headers/URLs leave
 * the manager.
 */
export async function readMcpServers(ctx: any, agent?: any): Promise<ContextMcpServer[]> {
  const manager = serviceOf(ctx, 'mcpManager')
  if (!hasFunction(manager, 'list')) return []
  let views: any[]
  try {
    const listed = await Promise.resolve(manager.list())
    views = Array.isArray(listed) ? listed : []
  } catch {
    return []
  }
  const entries = mcpEntriesOf(manager)
  const byServer = await readMcpToolsByServer(ctx, agent)
  const servers: ContextMcpServer[] = []
  for (const view of views.slice(0, MAX_MCP_SERVERS)) {
    if (view === null || typeof view !== 'object') continue
    const name = boundText(view.name, MAX_MCP_NAME)
    if (name.length === 0) continue
    const statusRaw = view.status !== null && typeof view.status === 'object' ? view.status : {}
    const status = boundText(statusRaw.state ?? view.status, MAX_MCP_STATUS)
    const transport = transportOf(view, entries)
    const connectedToolCount = statusRaw.state === 'connected' ? count(statusRaw.toolCount) : undefined
    const fallbackTools = Array.isArray(view.tools)
      ? view.tools.map((entry: unknown) => boundText(entry, MAX_MCP_TOOL_NAME)).filter((entry: string) => entry.length > 0)
      : (byServer.get(name) ?? [])
    const toolsList = fallbackTools.slice(0, MAX_MCP_TOOLS)
    const toolCount = connectedToolCount !== undefined
      ? connectedToolCount
      : Number.isFinite(Number(view.toolCount)) && Number(view.toolCount) >= 0
        ? Math.trunc(Number(view.toolCount))
        : fallbackTools.length
    const rawError = statusRaw.lastError ?? statusRaw.cleanupError ?? statusRaw.result?.cleanupError
      ?? statusRaw.error ?? view.error
      ?? (statusRaw.state === 'failed'
        ? statusRaw.reason === 'load' ? 'failed to load'
          : typeof statusRaw.reason === 'string' ? statusRaw.reason : undefined
        : undefined)
    const error = rawError === undefined ? '' : sanitizeErrorText(rawError, MAX_MCP_ERROR)
    servers.push({
      name,
      ...(status.length > 0 ? { status } : {}),
      ...(transport !== undefined ? { transport } : {}),
      toolCount,
      ...(toolsList.length > 0 ? { tools: toolsList } : {}),
      ...(error.length > 0 ? { error } : {}),
    })
  }
  return servers
}

/**
 * Collect bounded, credential-free MCP server rows for a `dsh-base` profile without
 * `ctx.mcpManager`.
 *
 * DSH-base mounts `ctx.mcpResources` (which has no public server-list API) and lets
 * deployments configure direct `dsh-mcp-client` rows; those clients register their tools on
 * `ctx.tools` as `mcp__<server>__<raw>`. The discovered tool names are therefore the only
 * readable source: each discovered server is reported `connected` with its tool count and
 * bounded tool names, and no transport/config/env/URL data is ever read. Returns `[]` when
 * no MCP tools are registered so `/mcp` renders `No MCP servers configured` cleanly.
 */
export async function readMcpFallbackServers(ctx: any, agent?: any): Promise<ContextMcpServer[]> {
  const byServer = await readMcpToolsByServer(ctx, agent)
  const servers: ContextMcpServer[] = []
  for (const [name, tools] of byServer) {
    if (servers.length >= MAX_MCP_SERVERS) break
    const serverName = boundText(name, MAX_MCP_NAME)
    if (serverName.length === 0) continue
    const toolsList = tools.slice(0, MAX_MCP_TOOLS)
    servers.push({
      name: serverName,
      status: 'connected',
      toolCount: tools.length,
      ...(toolsList.length > 0 ? { tools: toolsList } : {}),
    })
  }
  return servers
}

/** Build the skill-view lookup options the registry expects (`cwd` + calling-agent `scope`). */
export function skillLookupFor(ctx: any, agent: any, session: any): Record<string, unknown> {
  const lookup: Record<string, unknown> = {}
  if (agent !== undefined && agent !== null) lookup.scope = agent
  let cwd: string | undefined
  try {
    const workingDirectory = serviceOf(ctx, 'workingDirectory')
    if (workingDirectory !== undefined && typeof workingDirectory.get === 'function' && session !== undefined && session !== null) {
      const value = workingDirectory.get(session)
      if (typeof value === 'string' && value.length > 0) cwd = value
    }
  } catch { /* fall through to the header cwd */ }
  if (cwd === undefined && typeof session?.header?.cwd === 'string' && session.header.cwd.length > 0) {
    cwd = session.header.cwd
  }
  if (cwd !== undefined) lookup.cwd = cwd
  return lookup
}

function count(value: unknown): number | undefined {
  if (value === undefined || value === null) return undefined
  const number = Number(value)
  if (!Number.isFinite(number) || number < 0) return undefined
  return Math.trunc(number)
}

function capacity(value: unknown): number | undefined {
  const number = count(value)
  return number !== undefined && number > 0 ? number : undefined
}

function asArray(value: unknown): any[] {
  if (Array.isArray(value)) return value
  if (value !== null && typeof value === 'object' && typeof (value as any)[Symbol.iterator] === 'function') {
    return [...(value as Iterable<any>)]
  }
  return []
}

async function readSessionEvents(session: any): Promise<any[]> {
  if (typeof session?.readEvents === 'function') {
    try {
      const end = count(session.seq)
      const read = end !== undefined ? await Promise.resolve(session.readEvents(0, end)) : await Promise.resolve(session.readEvents())
      const events = asArray(read)
      if (events.length > 0 || end === 0) return events
    } catch { /* fall through to the synchronous snapshot when available */ }
  }
  if (typeof session?.snapshotEvents === 'function') {
    try { return asArray(session.snapshotEvents()) } catch { /* empty */ }
  }
  return []
}

function readDerivedMessages(session: any): { list: any[]; available: boolean } {
  if (typeof session?.deriveMessages !== 'function') return { list: [], available: false }
  try { return { list: asArray(session.deriveMessages()), available: true } } catch { return { list: [], available: false } }
}

interface UsageSample {
  input?: number
  cacheRead?: number
  cacheWrite?: number
  output?: number
  total?: number
}

function usageOf(raw: any): UsageSample | undefined {
  if (raw === null || typeof raw !== 'object') return undefined
  const sample: UsageSample = {
    input: count(raw.inputTokens),
    cacheRead: count(raw.cacheReadTokens),
    cacheWrite: count(raw.cacheWriteTokens),
    output: count(raw.outputTokens),
    total: count(raw.totalTokens),
  }
  if (Object.values(sample).every(value => value === undefined)) return undefined
  return sample
}

function applyInstructionSource(map: Map<string, string>, source: any): void {
  if (source === null || typeof source !== 'object') return
  if (source.kind !== 'agent-instructions' && source.kind !== 'instructions') return
  if (!Array.isArray(source.changes)) return
  for (const change of source.changes) {
    if (change === null || typeof change !== 'object') continue
    if (change.action !== 'set' && change.action !== 'replace' && change.action !== 'remove') continue
    const scope = typeof change.scope === 'string' && change.scope.length > 0 ? change.scope : undefined
    if (scope !== undefined) map.set(scope, change.action)
  }
}

/** Whether the agent-instructions plugin row is active in the current composition. */
function instructionsPluginMounted(ctx: any): boolean {
  if (serviceOf(ctx, 'agentInstructions') !== undefined || serviceOf(ctx, 'instructions') !== undefined) return true
  const loader = serviceOf(ctx, 'loader')
  try {
    if (loader !== undefined && typeof loader.entries === 'function') {
      for (const entry of loader.entries()) {
        if (entry === null || typeof entry !== 'object') continue
        if (entry.disabled === true) continue
        const options = entry.options !== null && typeof entry.options === 'object' ? entry.options : {}
        if (options.disabled === true) continue
        const name = typeof options.name === 'string' ? options.name : ''
        const id = typeof options.id === 'string' ? options.id : ''
        if (id === 'agent-instructions' || /(?:^|\/)dsh-agent-instructions$/i.test(name)) return true
      }
    }
  } catch { /* no loader in this host */ }
  return false
}

async function resolveModelInfoSafe(
  ctx: any,
  provider: string,
  modelId: string,
): Promise<any> {
  const llm = serviceOf(ctx, 'llm')
  if (!hasFunction(llm, 'resolveModelInfo')) return undefined
  const controller = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => {
      try { controller.abort() } catch { /* already aborted */ }
      resolve(undefined)
    }, 150)
    if (typeof timer.unref === 'function') timer.unref()
  })
  const lookup = Promise.resolve()
    .then(() => llm.resolveModelInfo(provider, modelId, controller.signal))
    .catch(() => undefined)
  try {
    return await Promise.race([lookup, timeout])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

/** What `collectSessionContext` needs from the bridge host. */
export interface SessionContextHost {
  ctx: any
  agentFor(sessionId: unknown): Promise<any> | any
}

/**
 * Collect the `session/context` report for one active session.
 *
 * Optional ecosystem summaries (`instructions`, `skills`, `mcp`) are present only when
 * their real DSH service/plugin is mounted; an absent service is omitted rather than
 * reported as a fabricated zero.
 */
export async function collectSessionContext(host: SessionContextHost, params: any): Promise<SessionContextReport> {
  const sessionId = params?.sessionId
  if (typeof sessionId !== 'string' || sessionId.length === 0) {
    throw new TypeError('sessionId must be a non-empty string')
  }
  const agent = await Promise.resolve(host.agentFor(sessionId))
  const session = agent?.session
  if (session === undefined || session === null) {
    throw new Error('session/context requires a live session')
  }
  const ctx = host.ctx
  const events = await readSessionEvents(session)
  const derived = readDerivedMessages(session)
  const messages = derived.list

  let latestUsage: UsageSample | undefined
  let usageRequests = 0
  let lastRequestContext: Record<string, any> | undefined
  let lastHeaderConfig: Record<string, any> | undefined
  const turnNumbers = new Set<number>()
  let turnStarts = 0
  const instructionState = new Map<string, string>()
  const messageTypes = new Set(['system/message', 'developer/message', 'user/message', 'assistant/message', 'tool/result'])
  let messageEvents = 0
  for (const event of events) {
    const type = typeof event?.type === 'string' ? event.type : ''
    const data = event?.data !== null && typeof event?.data === 'object' ? event.data : {}
    if (type === 'request/context' && data !== null && typeof data === 'object') {
      lastRequestContext = data
    } else if (type === 'request/header' && data.header?.config !== null && typeof data.header?.config === 'object') {
      lastHeaderConfig = data.header.config
    }
    if (type === 'turn/start' || type === 'turn/end') {
      if (type === 'turn/start') turnStarts += 1
      const turn = count(data.turn)
      if (turn !== undefined && turn > 0) turnNumbers.add(turn)
    }
    if (type === 'assistant/message') {
      const sample = usageOf(data.usage)
      if (sample !== undefined) {
        latestUsage = sample
        usageRequests += 1
      }
    }
    if (messageTypes.has(type)) messageEvents += 1
    if (type === 'user/message') applyInstructionSource(instructionState, data.source)
  }
  for (const message of messages) applyInstructionSource(instructionState, message?.source)

  let selection: any
  try {
    selection = typeof agent?.model?.current === 'function' ? agent.model.current() : undefined
  } catch { selection = undefined }
  let requestContext: any
  try {
    requestContext = typeof session.requestContext === 'function' ? session.requestContext() : undefined
  } catch { requestContext = undefined }
  const provider = boundText(
    selection?.provider ?? requestContext?.provider ?? lastRequestContext?.provider ?? lastHeaderConfig?.provider,
    80,
  )
  const modelId = boundText(
    selection?.model ?? requestContext?.model ?? lastRequestContext?.model ?? lastHeaderConfig?.model,
    120,
  )
  const reasoningEffort = boundText(selection?.reasoningEffort ?? lastHeaderConfig?.reasoningEffort, 60)
  const resolved = provider.length > 0 && modelId.length > 0
    ? await resolveModelInfoSafe(ctx, provider, modelId)
    : undefined
  const modelName = boundText(resolved?.name, 120)
  const model = {
    ...(provider.length > 0 ? { provider } : {}),
    ...(modelId.length > 0 ? { id: modelId } : {}),
    ...(modelName.length > 0 ? { name: modelName } : {}),
    ...(reasoningEffort.length > 0 ? { reasoningEffort } : {}),
  }

  const tokenMeter = serviceOf(ctx, 'tokenMeter')
  let pressure: any
  if (hasFunction(tokenMeter, 'contextPressure')) {
    try { pressure = await Promise.resolve(tokenMeter.contextPressure(session)) } catch { pressure = undefined }
  }
  const pressureTokens = count(pressure?.pressureTokens)
  const contextWindow = capacity(pressure?.contextWindow)
    ?? capacity(requestContext?.contextWindow)
    ?? capacity(lastRequestContext?.contextWindow)
    ?? capacity(resolved?.context?.contextWindow)

  const fresh = latestUsage?.input
  const cached = latestUsage?.cacheRead
  const cacheWrite = latestUsage?.cacheWrite
  const output = latestUsage?.output
  const hasPromptBucket = fresh !== undefined || cached !== undefined || cacheWrite !== undefined
  const prompt = hasPromptBucket ? (fresh ?? 0) + (cached ?? 0) + (cacheWrite ?? 0) : pressureTokens
  const total = latestUsage?.total
    ?? (prompt !== undefined || output !== undefined ? (prompt ?? 0) + (output ?? 0) : undefined)
  const cacheHitPercent = prompt !== undefined && prompt > 0 && cached !== undefined
    ? Math.round((100 * cached) / prompt)
    : undefined
  const percentOfWindow = contextWindow !== undefined && prompt !== undefined
    ? Math.round((100 * prompt) / contextWindow)
    : undefined
  const tokens = {
    ...(prompt !== undefined ? { prompt } : {}),
    ...(fresh !== undefined ? { fresh } : {}),
    ...(cached !== undefined ? { cached } : {}),
    ...(cacheWrite !== undefined ? { cacheWrite } : {}),
    ...(output !== undefined ? { output } : {}),
    ...(total !== undefined ? { total } : {}),
    ...(usageRequests > 0 ? { requests: usageRequests } : {}),
    ...(cacheHitPercent !== undefined ? { cacheHitPercent } : {}),
    ...(percentOfWindow !== undefined ? { percentOfWindow } : {}),
  }

  const messagesCount = derived.available ? messages.length : messageEvents
  const agents = serviceOf(ctx, 'agents')
  let turns = turnNumbers.size > 0 ? turnNumbers.size : turnStarts
  if (turns === 0 && hasFunction(agents, 'turnBoundaryOf')) {
    try {
      const boundary = agents.turnBoundaryOf(session)
      const lastTurn = count(boundary?.lastTurn)
      if (lastTurn !== undefined) turns = lastTurn
    } catch { /* boundary projection unavailable */ }
  }

  const toolsService = serviceOf(ctx, 'tools')
  let toolDefs: any[] = []
  if (hasFunction(toolsService, 'getAll')) {
    try {
      toolDefs = asArray(await Promise.resolve(toolsService.getAll(agent)))
    } catch {
      try { toolDefs = asArray(await Promise.resolve(toolsService.getAll())) } catch { toolDefs = [] }
    }
  }
  const toolNames: string[] = []
  const seenTools = new Set<string>()
  for (const definition of toolDefs) {
    const name = boundText(definition?.name, MAX_CONTEXT_TOOL_NAME)
    if (name.length > 0 && !seenTools.has(name)) {
      seenTools.add(name)
      toolNames.push(name)
    }
  }
  const toolsTruncated = toolNames.length > MAX_CONTEXT_TOOL_NAMES
  const tools = {
    count: toolDefs.length,
    names: toolsTruncated ? toolNames.slice(0, MAX_CONTEXT_TOOL_NAMES) : toolNames,
    ...(toolsTruncated ? { truncated: true } : {}),
  }

  const skillService = serviceOf(ctx, 'skills')
  let skills: { count: number } | undefined
  if (hasFunction(skillService, 'list') || hasFunction(skillService, 'snapshot')) {
    let countSkills = 0
    try {
      const lookup = skillLookupFor(ctx, agent, session)
      const listed = hasFunction(skillService, 'list')
        ? await Promise.resolve(skillService.list(lookup))
        : await Promise.resolve(skillService.snapshot(lookup))
      const list = Array.isArray(listed) ? listed : asArray(listed?.skills)
      countSkills = list.length
    } catch { countSkills = 0 }
    skills = { count: countSkills }
  }

  const mcpManager = serviceOf(ctx, 'mcpManager')
  let mcp: { servers: number; connected: number; tools: number } | undefined
  if (hasFunction(mcpManager, 'list')) {
    let serverCount = 0
    let connected = 0
    let toolCount = 0
    try {
      const listed = asArray(await Promise.resolve(mcpManager.list()))
      serverCount = listed.length
      for (const view of listed) {
        const status = view?.status !== null && typeof view?.status === 'object' ? view.status : {}
        if (status.state === 'connected') connected += 1
        const viewTools = count(status.toolCount)
        if (viewTools !== undefined) toolCount += viewTools
      }
    } catch {
      serverCount = 0
      connected = 0
      toolCount = 0
    }
    mcp = { servers: serverCount, connected, tools: toolCount }
  }

  const instructionCount = [...instructionState.values()].filter(action => action !== 'remove').length
  const instructions = instructionCount > 0 || instructionsPluginMounted(ctx)
    ? { count: instructionCount }
    : undefined

  return {
    sessionId: boundText(sessionId, 120),
    model,
    ...(contextWindow !== undefined ? { contextWindow } : {}),
    tokens,
    messages: messagesCount,
    turns,
    tools,
    ...(instructions !== undefined ? { instructions } : {}),
    ...(skills !== undefined ? { skills } : {}),
    ...(mcp !== undefined ? { mcp } : {}),
  }
}
