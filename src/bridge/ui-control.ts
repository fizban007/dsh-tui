/**
 * Bridge-side `tuiControl` Cordis service: an interactive client's opt-in reverse-RPC
 * surface for status and composer insertion.
 *
 * The service is mounted only when `initialize` carries `capabilities.uiControl: true`
 * (the interactive TUI). A plugin-consumer obtains it through Cordis `ctx.inject`:
 * Cordis 4.x provides no separate `optional` inject key, but a dependency listed in
 * `inject` makes the consumer fiber pending until `ctx.provide('tuiControl', service)`
 * notifies it, and retracting the provision unloads the consumer's effects (closing
 * any resources it opened). Headless/exec clients never opt in, so they never see it.
 */
import {
  BRIDGE_UI_CONTROL_REQUEST,
  type TuiClientContext,
  type UiControlInsertRequest,
  type UiControlResponse,
} from '../core/bridge-contract.js'
import { sanitizeTuiClientContext } from '../core/ui-control.js'

export { sanitizeTuiClientContext } from '../core/ui-control.js'

/** Outbound reverse-RPC transport used by the service (matches JsonRpcLineTransport). */
export interface TuiControlTransport {
  request(method: string, params: object, signal?: AbortSignal): Promise<unknown>
}

/** The Cordis service mounted for an interactive client that opted in at initialize. */
export interface TuiControlService {
  readonly clientInfo: TuiClientContext
  status(signal?: AbortSignal): Promise<UiControlResponse>
  insert(
    req: Omit<UiControlInsertRequest, 'action'>,
    signal?: AbortSignal,
  ): Promise<UiControlResponse>
}

/** Whether an `initialize` params object explicitly opted into `tuiControl`. */
export function uiControlRequested(params: unknown): boolean {
  return params !== null && typeof params === 'object'
    && (params as { capabilities?: { uiControl?: unknown } }).capabilities?.uiControl === true
}

/** Build one `tuiControl` service over a transport and sanitized client facts. */
export function createTuiControlService(
  transport: TuiControlTransport,
  clientInfo: TuiClientContext,
): TuiControlService {
  const info: TuiClientContext = Object.freeze({ ...clientInfo })
  return {
    clientInfo: info,
    async status(signal?: AbortSignal): Promise<UiControlResponse> {
      return await transport.request(BRIDGE_UI_CONTROL_REQUEST, { action: 'status' }, signal) as UiControlResponse
    },
    async insert(
      req: Omit<UiControlInsertRequest, 'action'>,
      signal?: AbortSignal,
    ): Promise<UiControlResponse> {
      return await transport.request(
        BRIDGE_UI_CONTROL_REQUEST,
        { action: 'insert', ...req },
        signal,
      ) as UiControlResponse
    },
  }
}

interface MountedTuiControl {
  service: TuiControlService
  ctx: any
  dispose?: () => unknown
}

/**
 * Own the service's Cordis provision lifecycle.
 *
 * Cordis 4.3's `ctx.provide(name, value)` returns the effect disposer; invoking it (and
 * awaiting the returned promise) removes the implementation, notifies dependents such
 * as `ctx.inject(['tuiControl'], ...)` fibers, and waits for their effects to unload.
 * The non-Cordis fallback keeps fake/embedding contexts usable without throwing.
 */
export class TuiControlMount {
  private current: MountedTuiControl | undefined

  get mounted(): boolean {
    return this.current !== undefined
  }

  get service(): TuiControlService | undefined {
    return this.current?.service
  }

  mount(ctx: any, transport: TuiControlTransport, rawClientContext: unknown): TuiControlService {
    if (this.current !== undefined) return this.current.service
    const service = createTuiControlService(transport, sanitizeTuiClientContext(rawClientContext))
    let dispose: (() => unknown) | undefined
    if (typeof ctx?.provide === 'function') {
      const returned = ctx.provide('tuiControl', service)
      if (typeof returned === 'function') dispose = returned as () => unknown
    } else {
      try { ctx?.set?.('tuiControl', service) } catch { /* context without a service registry */ }
    }
    this.current = { service, ctx, ...(dispose === undefined ? {} : { dispose }) }
    return service
  }

  async retract(): Promise<void> {
    const previous = this.current
    this.current = undefined
    if (previous === undefined) return
    if (previous.dispose !== undefined) {
      try {
        await Promise.resolve(previous.dispose())
      } catch { /* the service is already gone */ }
      return
    }
    try { previous.ctx?.set?.('tuiControl', undefined) } catch { /* absent service registry */ }
  }
}
