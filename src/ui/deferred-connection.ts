import type { Connection, ConnectionExit } from '../dsh/connection.js'
import type { JsonRpcClient } from '../protocol/client.js'
import type { ModelRoute, ResolvedProfile } from '../types.js'

/** One RPC issued while the real connection was still being established. */
interface QueuedRequest {
  method: string
  params: object | undefined
  options: { signal?: AbortSignal }
  resolve: (value: unknown) => void
  reject: (error: Error) => void
  cleanup: () => void
}

/**
 * A placeholder {@link Connection} for the connecting TUI shell (v0.6.2 Pass 2 P4).
 *
 * The interactive shell mounts as soon as the TUI bundle loads — before `connect()`
 * (`dsh` boot + `initialize`) resolves — so a `SessionController` exists for the
 * `Connecting…` frame before any child process is up. The controller still reads its
 * connection at construction (`profile`, `route`, `capabilities`, `rows`, diagnostics),
 * and a view can issue an early RPC (`session/list` for the resume picker,
 * `permission/catalog`). This proxy answers the local reads from the profile alone —
 * empty capabilities, no rows, an empty overlay summary — and queues every
 * `client.request` until {@link bind} hands it the real connection, then flushes the
 * queue in order.
 *
 * A queued request can be aborted through its own `signal` while it waits, and
 * `close()` before `bind()` marks the proxy closed: {@link bind} then closes the real
 * connection instead of adopting it and rejects everything still queued (the startup
 * abort that lands after a late-resolving `connect()`), so no `dsh` child or overlay
 * temp dir leaks.
 */
export class DeferredConnection implements Connection {
  readonly profile: ResolvedProfile
  /** Unknown until the overlay is written; bridge is the interactive default. */
  readonly mode: 'bridge' | 'stock' = 'bridge'
  readonly route: ModelRoute
  readonly child = undefined as unknown as Connection['child']
  readonly client: JsonRpcClient
  readonly serverInfo = undefined as unknown as Connection['serverInfo']
  readonly capabilities: unknown = undefined
  readonly overlayPath = ''
  readonly overlayText = ''
  readonly overlaySummary: Connection['overlaySummary'] = { disabled: [], inserted: [], overridden: [], ignoredOverrides: [] }
  readonly rows = undefined as unknown as Connection['rows']
  readonly stderrLines: string[] = []
  readonly protocolWarnings: string[] = []

  /** The real connection once bound. */
  private bound: Connection | undefined
  /** Whether `close()` ran before `bind()` (the startup was aborted). */
  private closed = false
  private queue: QueuedRequest[] = []
  private readonly notificationHandlers: Array<(method: string, params: unknown) => void> = []
  private readonly requestHandlers: Array<(method: string, params: unknown) => Promise<unknown>> = []
  private readonly exitHandlers: Array<(exit: ConnectionExit) => void> = []

  constructor(profile: ResolvedProfile) {
    this.profile = profile
    this.route = {
      provider: profile.provider ?? '',
      model: profile.model ?? '',
      ...(profile.effort === undefined ? {} : { reasoningEffort: profile.effort }),
    }
    const self = this
    this.client = {
      request(method: string, params?: object, options: { signal?: AbortSignal } = {}): Promise<unknown> {
        return self.deferRequest(method, params, options)
      },
      onNotification(handler: (method: string, params: unknown) => void): void {
        self.notificationHandlers.push(handler)
        self.bound?.client.onNotification(handler)
      },
      onRequest(handler: (method: string, params: unknown) => Promise<unknown>): void {
        self.requestHandlers.push(handler)
        self.bound?.client.onRequest(handler)
      },
    } as unknown as JsonRpcClient
  }

  /** Whether `close()` ran before the real connection arrived. */
  get isClosed(): boolean {
    return this.closed
  }

  /** Whether `bind()` already adopted a real connection. */
  get isBound(): boolean {
    return this.bound !== undefined
  }

  private deferRequest(method: string, params: object | undefined, options: { signal?: AbortSignal }): Promise<unknown> {
    if (this.bound !== undefined) return this.bound.client.request(method, params, options)
    if (this.closed) return Promise.reject(new Error('connection closed'))
    if (options.signal?.aborted === true) return Promise.reject(new Error('aborted'))
    return new Promise<unknown>((resolve, reject) => {
      const entry: QueuedRequest = { method, params, options, resolve, reject, cleanup: () => {} }
      const onAbort = (): void => {
        const at = this.queue.indexOf(entry)
        if (at >= 0) this.queue.splice(at, 1)
        entry.cleanup()
        reject(new Error('aborted'))
      }
      entry.cleanup = (): void => { options.signal?.removeEventListener('abort', onAbort) }
      options.signal?.addEventListener('abort', onAbort, { once: true })
      this.queue.push(entry)
    })
  }

  /**
   * Adopt the real connection: forward every registered handler to it and flush the
   * requests queued while connecting. When `close()` already ran, the real connection is
   * closed instead and the queued requests reject — the startup abort that raced a
   * late-resolving `connect()` never leaks the child or its overlay directory.
   */
  bind(connection: Connection): void {
    if (this.bound !== undefined) return
    this.bound = connection
    for (const handler of this.notificationHandlers) connection.client.onNotification(handler)
    for (const handler of this.requestHandlers) connection.client.onRequest(handler)
    for (const handler of this.exitHandlers) connection.onExit?.(handler)
    const queued = this.queue
    this.queue = []
    if (this.closed) {
      for (const entry of queued) {
        entry.cleanup()
        entry.reject(new Error('connection closed'))
      }
      void connection.close().catch(() => {})
      return
    }
    for (const entry of queued) {
      connection.client.request(entry.method, entry.params, entry.options).then(
        (value) => { entry.cleanup(); entry.resolve(value) },
        (error: unknown) => { entry.cleanup(); entry.reject(error instanceof Error ? error : new Error(String(error))) },
      )
    }
  }

  /**
   * Give up on the pending connection: mark closed and reject everything still queued.
   * Used when the startup is aborted before any real connection exists.
   */
  abandon(): void {
    this.closed = true
    const queued = this.queue
    this.queue = []
    for (const entry of queued) {
      entry.cleanup()
      entry.reject(new Error('connection closed'))
    }
  }

  onExit(handler: (exit: ConnectionExit) => void): void {
    this.exitHandlers.push(handler)
    this.bound?.onExit(handler)
  }

  diagnostics(): string[] {
    return this.bound?.diagnostics() ?? []
  }

  async close(): Promise<void> {
    const bound = this.bound
    this.abandon()
    if (bound !== undefined) await bound.close()
  }
}
