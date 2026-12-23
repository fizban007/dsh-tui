import type { Readable, Writable } from 'node:stream'

export interface RpcRequestOptions {
  signal?: AbortSignal
}

export class RpcError extends Error {
  constructor(readonly code: number, message: string, readonly data?: unknown) {
    super(message)
    this.name = 'RpcError'
  }
}

type RequestHandler = (method: string, params: unknown) => unknown | Promise<unknown>
type NotificationHandler = (method: string, params: unknown) => void
type ProtocolErrorHandler = (line: string) => void

interface Pending {
  method: string
  resolve: (value: unknown) => void
  reject: (error: Error) => void
  cleanup: () => void
}

/** Newline-delimited JSON-RPC 2.0 client over a child's stdio. */
export class JsonRpcClient {
  private buffer = ''
  private nextId = 1
  private readonly pending = new Map<number, Pending>()
  private requestHandler: RequestHandler | undefined
  private notificationHandler: NotificationHandler | undefined
  private protocolErrorHandler: ProtocolErrorHandler | undefined
  private started = false
  private failure: Error | undefined
  private readonly decoder = new TextDecoder()

  constructor(private readonly input: Readable, private readonly output: Writable) {}

  start(): void {
    if (this.started) return
    this.started = true
    this.input.on('data', (chunk: Buffer | string) => { this.onData(chunk) })
    this.input.on('end', () => { this.fail(new Error('connection closed')) })
    this.input.on('error', (error: Error) => { this.fail(error) })
  }

  onRequest(handler: RequestHandler): void { this.requestHandler = handler }
  onNotification(handler: NotificationHandler): void { this.notificationHandler = handler }
  onProtocolError(handler: ProtocolErrorHandler): void { this.protocolErrorHandler = handler }

  private onData(chunk: Buffer | string): void {
    this.buffer += typeof chunk === 'string' ? chunk : this.decoder.decode(chunk, { stream: true })
    for (;;) {
      const index = this.buffer.indexOf('\n')
      if (index < 0) break
      const line = this.buffer.slice(0, index).trim()
      this.buffer = this.buffer.slice(index + 1)
      if (line.length > 0) this.onLine(line)
    }
  }

  private onLine(line: string): void {
    let message: unknown
    try { message = JSON.parse(line) } catch {
      try { this.protocolErrorHandler?.(line) } catch { /* diagnostics must not kill the reader */ }
      return
    }
    if (message === null || typeof message !== 'object') {
      try { this.protocolErrorHandler?.(line) } catch { /* diagnostics must not kill the reader */ }
      return
    }
    const msg = message as { id?: number | string; method?: string; params?: unknown; result?: unknown; error?: { code?: number; message?: string; data?: unknown } }
    const hasId = Object.prototype.hasOwnProperty.call(msg, 'id')
    const hasMethod = typeof msg.method === 'string'
    if (hasId && hasMethod) {
      void this.handleServerRequest(msg.id as number, msg.method as string, msg.params)
      return
    }
    if (hasId) {
      const pending = this.pending.get(msg.id as number)
      if (pending === undefined) return
      this.pending.delete(msg.id as number)
      pending.cleanup()
      if (msg.error !== undefined) {
        pending.reject(new RpcError(msg.error.code ?? -32603, msg.error.message ?? 'JSON-RPC error', msg.error.data))
      } else {
        pending.resolve(msg.result)
      }
      return
    }
    if (hasMethod) {
      try { this.notificationHandler?.(msg.method as string, msg.params) } catch { /* a consumer bug must not kill the reader */ }
    }
  }

  private async handleServerRequest(id: number, method: string, params: unknown): Promise<void> {
    try {
      const handler = this.requestHandler
      if (handler === undefined) throw new RpcError(-32601, `no handler for ${method}`)
      const result = await handler(method, params)
      this.write({ jsonrpc: '2.0', id, result: result ?? {} })
    } catch (error) {
      const code = error instanceof RpcError ? error.code : -32603
      this.write({ jsonrpc: '2.0', id, error: { code, message: error instanceof Error ? error.message : String(error) } })
    }
  }

  request(method: string, params?: object, options: RpcRequestOptions = {}): Promise<unknown> {
    if (this.failure !== undefined) return Promise.reject(this.failure)
    if (options.signal?.aborted === true) return Promise.reject(new Error('aborted'))
    const id = this.nextId++
    return new Promise<unknown>((resolve, reject) => {
      const onAbort = (): void => {
        const pending = this.pending.get(id)
        if (pending === undefined) return
        this.pending.delete(id)
        pending.cleanup()
        reject(new Error('aborted'))
      }
      const cleanup = (): void => { options.signal?.removeEventListener('abort', onAbort) }
      this.pending.set(id, { method, resolve, reject, cleanup })
      options.signal?.addEventListener('abort', onAbort, { once: true })
      this.write({ jsonrpc: '2.0', id, method, ...(params === undefined ? {} : { params }) })
    })
  }

  notify(method: string, params?: object): void {
    if (this.failure !== undefined) return
    this.write({ jsonrpc: '2.0', method, ...(params === undefined ? {} : { params }) })
  }

  private write(message: object): void {
    try {
      this.output.write(JSON.stringify(message) + '\n')
    } catch (error) {
      this.fail(error instanceof Error ? error : new Error(String(error)))
    }
  }

  private fail(error: Error): void {
    if (this.failure !== undefined) return
    this.failure = error
    for (const pending of this.pending.values()) {
      pending.cleanup()
      pending.reject(error)
    }
    this.pending.clear()
  }
}
