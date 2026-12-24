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
export const FLARE_METHODS = ['flare/allow-session', 'flare/btw', 'flare/btw-cancel'] as const

/** Whether a method name belongs to the Flare provider's surface. */
export function isFlareMethod(method: string): boolean {
  return (FLARE_METHODS as readonly string[]).includes(method)
}

/**
 * Dispatch a `flare/*` request. Unknown methods are rejected loudly: the plugin only
 * routes the three verbs above here.
 */
export async function flareRequest(host: FlareBridgeHost, method: string, params: any): Promise<any> {
  switch (method) {
    case 'flare/allow-session': return await allowSession(host, params)
    case 'flare/btw': return await runBtw(host, params)
    case 'flare/btw-cancel': return await cancelBtw(host, params)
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

/** `flare/btw`: run a read-only side-question Flare worker forked from the trunk continuation. */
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
