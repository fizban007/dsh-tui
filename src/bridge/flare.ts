/**
 * The Flare provider's bridge surface: the `flare/*` verbs and the provider's
 * progress subscriptions.
 *
 * Kept apart from `./plugin.ts` so the core bridge carries no Flare knowledge: the
 * plugin hands in a small host (`FlareBridgeHost`) for the two things these handlers
 * need — the `flare` service (absent on a non-Flare profile) and a session's live
 * agent — and only wires the progress subscriptions when that service is mounted.
 *
 * Every handler still throws a clear error when the service is missing, so a client
 * that ignores the capability advertisement gets an explanation rather than a silent
 * no-op.
 */

/** What the Flare bridge handlers need from the bridge server. */
export interface FlareBridgeHost {
  /** The profile's `flare` service, or `undefined` when it does not mount `plugins/flare/index.js`. */
  flare(): any
  /**
   * The live agent of a session, provisioned on demand when the host can create the
   * record (a fresh session before its first prompt). Throws/rejects `TypeError` or
   * `unknown session` like the bridge's other verbs, and may be async: callers await it.
   */
  agentFor(sessionId: unknown): any
  /** Whether this connection holds a live session record for the id. */
  hasSession(sessionId: string): boolean
}

/** The Flare verbs this module serves, in advertisement order. */
export const FLARE_METHODS = [
  'flare/allow-session',
  'flare/btw',
  'flare/btw-cancel',
  'flare/discover-servers',
  'flare/interrupt-tool',
  'flare/set-answer-format',
  'flare/set-compaction-threshold',
  'flare/set-endpoint',
] as const

/** Whether a method name belongs to the Flare provider's surface. */
export function isFlareMethod(method: string): boolean {
  return (FLARE_METHODS as readonly string[]).includes(method)
}

/**
 * Dispatch a `flare/*` request. Unknown methods are rejected loudly: the plugin only
 * routes the verbs above here.
 */
export async function flareRequest(host: FlareBridgeHost, method: string, params: any): Promise<any> {
  switch (method) {
    case 'flare/allow-session': return await allowSession(host, params)
    case 'flare/btw': return await runBtw(host, params)
    case 'flare/btw-cancel': return await cancelBtw(host, params)
    case 'flare/discover-servers': return await discoverServers(host, params)
    case 'flare/interrupt-tool': return await interruptTool(host, params)
    case 'flare/set-answer-format': return await setAnswerFormat(host, params)
    case 'flare/set-compaction-threshold': return await setCompactionThreshold(host, params)
    case 'flare/set-endpoint': return await setEndpoint(host, params)
    default: throw new Error(`unhandled flare method ${method}`)
  }
}

/** `flare/allow-session`: grant every flagged Flare worker action in a session for its lifetime. */
export async function allowSession(host: FlareBridgeHost, params: any): Promise<any> {
  const sessionId = params?.sessionId
  if (typeof sessionId !== 'string' || sessionId.length === 0) {
    throw new TypeError('sessionId must be a non-empty string')
  }
  const flare = host.flare()
  if (flare === undefined || typeof flare.allowSession !== 'function') {
    throw new Error('flare/allow-session needs the flare provider in this profile')
  }
  const agent = await host.agentFor(sessionId)
  flare.allowSession(agent.session.id)
  return {}
}

/**
 * `flare/btw`: run a read-only side-question Flare worker forked from the trunk continuation.
 *
 * `flare.runBtw` is added to the provider service by the Flare agent plugin, so a
 * provider-only profile mounts the service without it: the verb is advertised only when
 * this probe holds (`probeServiceAvailability` in `./capabilities.ts`).
 */
export async function runBtw(host: FlareBridgeHost, params: any): Promise<any> {
  const sessionId = params?.sessionId
  if (typeof sessionId !== 'string' || sessionId.length === 0) {
    throw new TypeError('sessionId must be a non-empty string')
  }
  const question = typeof params?.question === 'string' ? params.question.trim() : ''
  if (question.length === 0) throw new TypeError('flare/btw requires a non-empty question')
  const flare = host.flare()
  if (flare === undefined || typeof flare.runBtw !== 'function') {
    throw new Error('flare/btw needs the flare provider and flare-agent in this profile')
  }
  const agent = await host.agentFor(sessionId)
  const callId = typeof params?.callId === 'string' && params.callId.length > 0 ? params.callId : `btw-${Date.now()}`
  const result = await flare.runBtw({ agent, question, callId })
  return { output: typeof result?.output === 'string' ? result.output : '' }
}

/** `flare/btw-cancel`: abort the session's in-flight `/btw` workers (all of them, or one `callId`). */
export async function cancelBtw(host: FlareBridgeHost, params: any): Promise<any> {
  const sessionId = params?.sessionId
  if (typeof sessionId !== 'string' || sessionId.length === 0) throw new TypeError('sessionId must be a non-empty string')
  const flare = host.flare()
  if (flare === undefined || typeof flare.cancelBtw !== 'function') {
    throw new Error('flare/btw-cancel needs the flare provider and flare-agent in this profile')
  }
  const callId = typeof params?.callId === 'string' && params.callId.length > 0 ? params.callId : undefined
  if (!host.hasSession(sessionId)) return { cancelled: 0 }
  const result = flare.cancelBtw({ sessionId, ...(callId === undefined ? {} : { callId }) })
  return { cancelled: typeof result?.cancelled === 'number' ? result.cancelled : 0 }
}

/**
 * `flare/interrupt-tool`: stage-one Esc for a running Flare worker — cancel only its active
 * tool while preserving the worker's CoW overlay, so the worker can continue next round.
 * Served by the Flare agent plugin (`interruptActiveTool` on the provider service).
 */
export async function interruptTool(host: FlareBridgeHost, params: any): Promise<any> {
  const sessionId = params?.sessionId
  if (typeof sessionId !== 'string' || sessionId.length === 0) {
    throw new TypeError('sessionId must be a non-empty string')
  }
  const flare = host.flare()
  if (flare === undefined || typeof flare.interruptActiveTool !== 'function') {
    throw new Error('flare/interrupt-tool needs the flare provider and flare-agent in this profile')
  }
  if (!host.hasSession(sessionId)) return { interrupted: false }
  const result = await flare.interruptActiveTool(sessionId)
  return { interrupted: result === true }
}

/**
 * Route one trunk steering message to every active Flare worker in the session. The
 * bridge's `session/steer` still calls the trunk agent's own `steer`; this lets a running
 * worker receive the same guidance at its next tool-result boundary. Returns how many
 * workers queued it (0 on a non-Flare profile or a bare provider).
 */
export function steerActiveFlareWorkers(flare: any, sessionId: string, text: string): number {
  if (flare === undefined || typeof flare.steerActiveWorkers !== 'function') return 0
  if (typeof sessionId !== 'string' || sessionId.length === 0) return 0
  const clean = typeof text === 'string' ? text.trim() : ''
  if (clean.length === 0) return 0
  try {
    const count = flare.steerActiveWorkers(sessionId, clean)
    return typeof count === 'number' && Number.isFinite(count) && count > 0 ? Math.trunc(count) : 0
  } catch {
    return 0
  }
}

/**
 * `flare/discover-servers`: every Flare endpoint this machine can see — mDNS gateways,
 * previously saved URLs and the current one — each probed for its capabilities and
 * ranked. Needs no session: it works before the first prompt of a fresh TUI session.
 */
export async function discoverServers(host: FlareBridgeHost, params: any): Promise<any> {
  const flare = host.flare()
  if (flare === undefined || typeof flare.discoverServers !== 'function') {
    throw new Error('flare/discover-servers needs the flare provider in this profile')
  }
  const options: { saved?: Array<{ url: string; name?: string }>; timeoutMs?: number } = {}
  if (Array.isArray(params?.saved)) {
    const saved: Array<{ url: string; name?: string }> = []
    for (const entry of params.saved) {
      const url = typeof entry?.url === 'string' ? entry.url.trim() : ''
      if (url.length === 0) continue
      const name = typeof entry?.name === 'string' && entry.name.length > 0 ? entry.name : undefined
      saved.push(name === undefined ? { url } : { url, name })
    }
    if (saved.length > 0) options.saved = saved
  }
  const timeoutMs = Number(params?.timeoutMs)
  if (Number.isFinite(timeoutMs) && timeoutMs > 0) options.timeoutMs = timeoutMs
  const result = await flare.discoverServers(options)
  // The configured (`llm-flare.baseURL`) endpoint is what tells the TUI which host it may
  // keep sending credentials to without asking again; the provider reports it with the
  // discovery result, with the service's own getter as a fallback for older providers.
  const reportedConfigured = typeof result?.configuredBaseUrl === 'string' ? result.configuredBaseUrl : ''
  const serviceConfigured = typeof flare.configuredBaseURL === 'string' ? flare.configuredBaseURL : ''
  const configuredBaseUrl = reportedConfigured.length > 0 ? reportedConfigured : serviceConfigured
  return {
    currentUrl: typeof result?.currentUrl === 'string' ? result.currentUrl : '',
    configuredBaseUrl,
    servers: Array.isArray(result?.servers) ? result.servers : [],
  }
}

/**
 * One native structured-answer format (`flare/set-answer-format`), mirroring flare-code's
 * `AnswerFormat`: `none` clears the session's format, `json_object` and `json_schema` set a
 * JSON constraint, `lark` sets a grammar constraint.
 */
export type FlareAnswerFormat =
  | { kind: 'none' }
  | { kind: 'json_object' }
  | { kind: 'json_schema'; schema: string }
  | { kind: 'lark'; grammar: string }

/**
 * Ceiling on one answer format's `schema` / `grammar` payload, in UTF-8 bytes (256 KiB).
 *
 * The CLI's `--output-schema` / `--output-lark` flags cap their input at
 * `MAX_EXEC_ANSWER_FORMAT_BYTES`; the bridge boundary enforces the same ceiling so a
 * direct JSON-RPC call cannot store a payload the adapter would then send with every
 * following `StartTurn` (kahawai audit M4).
 */
export const MAX_FLARE_ANSWER_FORMAT_BYTES = 256 * 1024

/**
 * Read and validate the `format` payload of a `flare/set-answer-format` request.
 *
 * The bridge boundary is the one place a malformed format is refused, so the Flare adapter
 * only ever stores a well-formed shape: `json_schema` must carry a non-empty schema string
 * that parses as a JSON object (anything else could never constrain the server's
 * grammar), `lark` a non-empty grammar string, and neither form nor the empty kinds may
 * carry extra keys. Every failure is a `TypeError`, answered as an invalid-params error.
 */
export function parseFlareAnswerFormat(raw: unknown): FlareAnswerFormat {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new TypeError('format must be an object')
  }
  const record = raw as Record<string, unknown>
  const kind = record.kind
  const keys = Object.keys(record)
  if (kind === 'none' || kind === 'json_object') {
    for (const key of keys) {
      if (key !== 'kind') throw new TypeError(`format "${kind}" carries no field other than kind (got ${key})`)
    }
    return { kind }
  }
  if (kind === 'json_schema') {
    for (const key of keys) {
      if (key !== 'kind' && key !== 'schema') throw new TypeError(`format "json_schema" carries only kind and schema (got ${key})`)
    }
    const schema = record.schema
    if (typeof schema !== 'string' || schema.trim().length === 0) {
      throw new TypeError('format "json_schema" requires a non-empty schema string')
    }
    if (Buffer.byteLength(schema, 'utf8') > MAX_FLARE_ANSWER_FORMAT_BYTES) {
      throw new TypeError(`format "json_schema" schema exceeds ${MAX_FLARE_ANSWER_FORMAT_BYTES} bytes`)
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(schema)
    } catch {
      throw new TypeError('format "json_schema" schema must be valid JSON')
    }
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new TypeError('format "json_schema" schema must be a JSON object')
    }
    return { kind: 'json_schema', schema }
  }
  if (kind === 'lark') {
    for (const key of keys) {
      if (key !== 'kind' && key !== 'grammar') throw new TypeError(`format "lark" carries only kind and grammar (got ${key})`)
    }
    const grammar = record.grammar
    if (typeof grammar !== 'string' || grammar.trim().length === 0) {
      throw new TypeError('format "lark" requires a non-empty grammar string')
    }
    if (Buffer.byteLength(grammar, 'utf8') > MAX_FLARE_ANSWER_FORMAT_BYTES) {
      throw new TypeError(`format "lark" grammar exceeds ${MAX_FLARE_ANSWER_FORMAT_BYTES} bytes`)
    }
    return { kind: 'lark', grammar }
  }
  throw new TypeError(`unknown answer format kind ${JSON.stringify(kind)}`)
}

/**
 * `flare/set-answer-format`: set one session's native answer format before its first prompt.
 *
 * Headless runs (`dst exec --output-json/--output-schema/--output-lark`) call this after
 * connecting, before `session/query`: the Flare provider stores the format per session and
 * the adapter then attaches the matching `answer_constraint` and `[OUTPUT FORMAT]`
 * instruction to that session's trunk turns. Needs no provisioned session — the format is
 * keyed by session id and read when the first turn runs.
 */
export async function setAnswerFormat(host: FlareBridgeHost, params: any): Promise<any> {
  const sessionId = params?.sessionId
  if (typeof sessionId !== 'string' || sessionId.length === 0) {
    throw new TypeError('sessionId must be a non-empty string')
  }
  const format = parseFlareAnswerFormat(params?.format)
  const flare = host.flare()
  if (flare === undefined || typeof flare.setAnswerFormat !== 'function') {
    throw new Error('flare/set-answer-format needs the flare provider in this profile')
  }
  const applied = flare.setAnswerFormat(sessionId, format)
  const normalized = applied !== null && typeof applied === 'object' && typeof applied.kind === 'string'
    ? applied
    : format
  return { format: normalized }
}

/**
 * Drop the Flare-side per-session state a closed session held (its native answer format),
 * so a long-lived bridge process cannot accumulate it across sessions. Best effort: a
 * profile without the Flare provider, or a provider without the cleanup hook, is a no-op.
 */
export function clearFlareSessionState(host: FlareBridgeHost, sessionId: string): void {
  if (typeof sessionId !== 'string' || sessionId.length === 0) return
  try {
    const flare = host.flare()
    if (flare !== undefined && typeof flare.clearAnswerFormat === 'function') {
      flare.clearAnswerFormat(sessionId)
    }
  } catch {
    /* session cleanup must never fail a close */
  }
}

/** Lowest accepted Flare compaction threshold (context-window fraction). */
export const MIN_COMPACTION_THRESHOLD = 0.50
/** Highest accepted Flare compaction threshold (context-window fraction). */
export const MAX_COMPACTION_THRESHOLD = 0.95

/**
 * Validate one `flare/set-compaction-threshold` ratio at the bridge boundary: a finite
 * number in [0.50, 0.95]. Strings, NaN, infinities and out-of-range values are refused
 * fail-closed with a clear error naming the range.
 */
export function parseCompactionThreshold(raw: unknown): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) {
    throw new TypeError(`compaction threshold must be a finite number in the 0.50–0.95 range (got ${JSON.stringify(raw)})`)
  }
  if (raw < MIN_COMPACTION_THRESHOLD || raw > MAX_COMPACTION_THRESHOLD) {
    throw new RangeError(`compaction threshold must be in the 0.50–0.95 range (got ${raw})`)
  }
  return raw
}

/**
 * `flare/set-compaction-threshold`: read or update the live Flare compaction threshold.
 *
 * Passing `{ threshold }` validates and applies the ratio, returning `{ threshold }`;
 * passing no `threshold` reads the provider's current ratio and returns `{ threshold }`.
 * Needs no provisioned session — the threshold is provider-wide.
 */
export async function setCompactionThreshold(host: FlareBridgeHost, params: any): Promise<any> {
  const flare = host.flare()
  const raw = params !== null && typeof params === 'object' ? params.threshold : undefined
  if (raw === undefined) {
    if (flare === undefined || typeof flare.getCompactionThreshold !== 'function') {
      throw new Error('flare/set-compaction-threshold needs the flare provider in this profile')
    }
    const current = await flare.getCompactionThreshold()
    if (typeof current !== 'number' || !Number.isFinite(current)) {
      throw new Error('flare/set-compaction-threshold: the flare provider returned an invalid threshold')
    }
    return { threshold: current }
  }
  const threshold = parseCompactionThreshold(raw)
  if (flare === undefined || typeof flare.setCompactionThreshold !== 'function') {
    throw new Error('flare/set-compaction-threshold needs the flare provider in this profile')
  }
  const applied = await flare.setCompactionThreshold(threshold)
  return { threshold: typeof applied === 'number' && Number.isFinite(applied) ? applied : threshold }
}

/**
 * `flare/set-endpoint`: switch the live Flare endpoint to another server. The provider
 * probes the candidate first and only commits when it answers, so a typo or an offline
 * host leaves the current endpoint working. Needs no session.
 */
export async function setEndpoint(host: FlareBridgeHost, params: any): Promise<any> {
  const url = typeof params?.url === 'string' ? params.url.trim() : ''
  if (url.length === 0) throw new TypeError('flare/set-endpoint requires a non-empty url')
  const flare = host.flare()
  if (flare === undefined || typeof flare.setEndpoint !== 'function') {
    throw new Error('flare/set-endpoint needs the flare provider in this profile')
  }
  // The caller's monotonic switch sequence: a probe superseded by a newer `/servers` switch
  // is aborted and never commits, so the bridge endpoint is always the newest request.
  const sequence = typeof params?.sequence === 'number' && Number.isFinite(params.sequence)
    ? Math.trunc(params.sequence)
    : undefined
  const result = sequence === undefined
    ? await flare.setEndpoint(url)
    : await flare.setEndpoint(url, undefined, sequence)
  const capabilities = result?.capabilities !== null && typeof result?.capabilities === 'object'
    ? result.capabilities
    : {}
  const modelId = typeof capabilities.model_id === 'string' ? capabilities.model_id : ''
  const servedNames: string[] = []
  for (const name of Array.isArray(capabilities.served_names) ? capabilities.served_names : []) {
    if (typeof name === 'string' && name.length > 0 && !servedNames.includes(name)) servedNames.push(name)
  }
  // The adapter lists `model_id` among the served models too; keep both views identical.
  if (modelId.length > 0 && !servedNames.includes(modelId)) servedNames.push(modelId)
  const maxModelLen = Number(capabilities.max_model_len)
  const maxConcurrency = Number(capabilities.max_concurrency)
  return {
    url: typeof result?.url === 'string' && result.url.length > 0 ? result.url : url,
    modelId,
    servedNames,
    maxModelLen: Number.isFinite(maxModelLen) ? maxModelLen : 0,
    maxConcurrency: Number.isFinite(maxConcurrency) ? maxConcurrency : 0,
    supportsVision: capabilities.supports_vision === true,
  }
}

/**
 * Subscribe to the Flare provider's worker progress (`dsh-tui/worker-progress`).
 * Returns a no-op disposer when the provider is absent or exposes no hook.
 */
export function subscribeWorkerProgress(flare: any, listener: (event: unknown) => void): () => void {
  if (flare === undefined || typeof flare.onWorkerProgress !== 'function') return () => {}
  const dispose = flare.onWorkerProgress(listener)
  return typeof dispose === 'function' ? dispose : () => {}
}

/**
 * Subscribe to the Flare provider's live main-thread drafts (`dsh-tui/trunk-progress`).
 * Returns a no-op disposer when the provider is absent or exposes no hook.
 */
export function subscribeTrunkProgress(flare: any, listener: (event: unknown) => void): () => void {
  if (flare === undefined || typeof flare.onTrunkProgress !== 'function') return () => {}
  const dispose = flare.onTrunkProgress(listener)
  return typeof dispose === 'function' ? dispose : () => {}
}
