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
