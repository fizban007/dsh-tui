import { randomUUID } from 'node:crypto'
import type { Connection } from '../dsh/connection.js'
import type { ModelRoute } from '../types.js'

export type ApprovalOutcome = 'allowed-once' | 'rejected' | 'cancelled'

export type Item =
  | { id: number; kind: 'user'; text: string }
  | { id: number; kind: 'assistant'; text: string }
  | { id: number; kind: 'reasoning'; text: string }
  | { id: number; kind: 'tool'; callId: string; name: string; args: string; status: 'running' | 'ok' | 'error'; output?: string }
  | { id: number; kind: 'notice'; text: string; level: 'info' | 'error' }

export interface LiveTool { id?: string; name: string; args: string }
export interface LiveState { reasoning: string; text: string; tools: Record<number, LiveTool> }

export interface Usage {
  inputTokens?: number
  outputTokens?: number
  cacheReadTokens?: number
  totalTokens?: number
}

export interface PendingApproval {
  toolName: string
  reason?: string
  resolve: (result: { outcome: ApprovalOutcome }) => void
}

export interface SessionState {
  sessionId: string
  title: string
  route: ModelRoute
  status: 'idle' | 'running'
  inFlight: boolean
  items: Item[]
  live: LiveState
  hint: string
  usage?: Usage
  pendingApproval?: PendingApproval
}

function emptyLive(): LiveState {
  return { reasoning: '', text: '', tools: {} }
}

function normalizeUsage(raw: any): Usage | undefined {
  if (raw === null || typeof raw !== 'object') return undefined
  const usage: Usage = {}
  if (typeof raw.inputTokens === 'number') usage.inputTokens = raw.inputTokens
  if (typeof raw.outputTokens === 'number') usage.outputTokens = raw.outputTokens
  if (typeof raw.cacheReadTokens === 'number') usage.cacheReadTokens = raw.cacheReadTokens
  if (typeof raw.totalTokens === 'number') usage.totalTokens = raw.totalTokens
  return Object.keys(usage).length === 0 ? undefined : usage
}

function blocksText(content: unknown): string {
  if (!Array.isArray(content)) return typeof content === 'string' ? content : ''
  return content
    .map((block: any) => (block?.type === 'text' ? String(block.text ?? '') : block?.type === 'reasoning' ? String(block.text ?? block.thinking ?? '') : ''))
    .join('')
}

/** One session's conversation state, fed by the bridge's notifications and server requests. */
export class SessionController {
  private state: SessionState
  private readonly listeners = new Set<() => void>()
  private readonly blockTypes = new Map<number, string>()
  private nextId = 1
  private closing = false

  constructor(private readonly connection: Connection) {
    this.state = {
      sessionId: randomUUID(),
      title: '',
      route: connection.route,
      status: 'idle',
      inFlight: false,
      items: [],
      live: emptyLive(),
      hint: '',
    }
    connection.client.onNotification((method, params) => { this.onNotification(method, params) })
    connection.client.onRequest((method, params) => this.onRequest(method, params))
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  getSnapshot = (): SessionState => this.state

  private set(patch: Partial<SessionState>): void {
    this.state = { ...this.state, ...patch }
    for (const listener of [...this.listeners]) listener()
  }

  private append(item: Item): void {
    this.set({ items: [...this.state.items, item] })
  }

  private notice(text: string, level: 'info' | 'error' = 'info'): void {
    this.append({ id: this.nextId++, kind: 'notice', text, level })
  }

  async submit(text: string): Promise<void> {
    const clean = text.trim()
    if (clean.length === 0) return
    if (this.state.inFlight || this.state.status === 'running') {
      this.set({ hint: 'still running — Ctrl+C to cancel' })
      return
    }
    this.append({ id: this.nextId++, kind: 'user', text: clean })
    this.set({ inFlight: true, hint: '', live: emptyLive(), pendingApproval: undefined })
    try {
      await this.connection.client.request('session/query', {
        sessionId: this.state.sessionId,
        contentBlocks: [{ type: 'text', text: clean }],
      })
    } catch (error) {
      this.set({ inFlight: false })
      this.notice(`send failed: ${error instanceof Error ? error.message : String(error)}`, 'error')
    }
  }

  async cancel(): Promise<void> {
    try {
      await this.connection.client.request('session/cancel', { sessionId: this.state.sessionId })
      this.set({ hint: 'cancelling…' })
    } catch (error) {
      this.set({ hint: `cancel failed: ${error instanceof Error ? error.message : String(error)}` })
    }
  }

  answerApproval(outcome: ApprovalOutcome): void {
    const pending = this.state.pendingApproval
    if (pending === undefined) return
    pending.resolve({ outcome })
  }

  private onRequest(method: string, params: unknown): Promise<unknown> {
    const p = (params ?? {}) as Record<string, any>
    if (method === 'approval/request') {
      return new Promise(resolve => {
        const pending: PendingApproval = {
          toolName: String(p.toolName ?? 'tool'),
          ...(p.reason === undefined ? {} : { reason: String(p.reason) }),
          resolve: (result) => {
            this.set({ pendingApproval: undefined, hint: '' })
            resolve(result)
          },
        }
        this.set({ pendingApproval: pending })
      })
    }
    if (method === 'user-question/ask') {
      this.notice('a question was asked (interactive answers arrive in a later milestone) — dismissed', 'info')
      return Promise.resolve({ cancelled: true })
    }
    throw new Error(`unhandled server request ${method}`)
  }

  private onNotification(method: string, params: unknown): void {
    const p = (params ?? {}) as Record<string, any>
    if (method === 'dsh-tui/stream') {
      if (p.sessionId === this.state.sessionId) this.onStream((p.chunk ?? {}) as Record<string, any>)
      return
    }
    if (method === 'session.event') {
      if (p.sessionId === this.state.sessionId) this.onEvent((p.event ?? {}) as Record<string, any>)
      return
    }
    if (method === 'session.status') {
      if (p.sessionId !== this.state.sessionId) return
      if (p.status === 'running') {
        this.set({ status: 'running', inFlight: true })
      } else {
        this.blockTypes.clear()
        this.set({ status: 'idle', inFlight: false, live: emptyLive() })
      }
      return
    }
    if (method === 'session.query.completed') {
      if (p.sessionId === this.state.sessionId) this.set({ inFlight: false })
    }
  }

  private onStream(chunk: Record<string, any>): void {
    const live = this.state.live
    switch (chunk.type) {
      case 'block-start':
        if (typeof chunk.index === 'number') this.blockTypes.set(chunk.index, String(chunk.blockType ?? ''))
        break
      case 'text-delta':
        if (typeof chunk.text === 'string' && chunk.text.length > 0) this.set({ live: { ...live, text: live.text + chunk.text } })
        break
      case 'reasoning-delta':
        if (typeof chunk.text === 'string' && chunk.text.length > 0) this.set({ live: { ...live, reasoning: live.reasoning + chunk.text } })
        break
      case 'tool-call-delta': {
        const index = typeof chunk.index === 'number' ? chunk.index : 0
        const existing = live.tools[index] ?? { name: '', args: '' }
        const tool: LiveTool = {
          ...existing,
          ...(typeof chunk.name === 'string' && chunk.name.length > 0 ? { name: chunk.name } : {}),
          ...(typeof chunk.id === 'string' ? { id: chunk.id } : {}),
          args: existing.args + String(chunk.argumentsDelta ?? ''),
        }
        this.set({ live: { ...live, tools: { ...live.tools, [index]: tool } } })
        break
      }
      case 'usage': {
        const usage = normalizeUsage(chunk.usage)
        if (usage !== undefined) this.set({ usage })
        break
      }
      default:
        break
    }
  }

  private onEvent(event: Record<string, any>): void {
    const data = (event.data ?? {}) as Record<string, any>
    switch (event.type) {
      case 'session/title': {
        const title = data.title ?? data.name ?? data.text
        if (typeof title === 'string') this.set({ title })
        break
      }
      case 'assistant/message': {
        const blocks = (data.message?.content ?? []) as Array<Record<string, any>>
        const reasoning = blocks.filter(block => block.type === 'reasoning').map(block => String(block.text ?? block.thinking ?? '')).join('')
        const text = blocks.filter(block => block.type === 'text').map(block => String(block.text ?? '')).join('')
        const items = [...this.state.items]
        if (reasoning.trim().length > 0) items.push({ id: this.nextId++, kind: 'reasoning', text: reasoning })
        if (text.trim().length > 0) items.push({ id: this.nextId++, kind: 'assistant', text })
        const usage = data.usage === undefined ? this.state.usage : (normalizeUsage(data.usage) ?? this.state.usage)
        this.set({ items, live: emptyLive(), ...(usage === undefined ? {} : { usage }) })
        break
      }
      case 'tool/call': {
        this.append({
          id: this.nextId++,
          kind: 'tool',
          callId: String(data.callId ?? ''),
          name: String(data.name ?? 'tool'),
          args: String(data.arguments ?? ''),
          status: 'running',
        })
        break
      }
      case 'tool/result': {
        const message = (data.message ?? {}) as Record<string, any>
        const callId = String(message.toolCallId ?? data.callId ?? '')
        const output = blocksText(message.content)
        const failed = data.error !== undefined || message.isError === true
        const items = this.state.items.map(item => {
          if (item.kind !== 'tool') return item
          if (callId !== '' ? item.callId !== callId : item.status !== 'running') return item
          return { ...item, status: failed ? ('error' as const) : ('ok' as const), output }
        })
        this.set({ items })
        break
      }
      case 'turn/end': {
        const reason = typeof data.reason === 'string' ? data.reason : data.reason?.kind
        if (typeof reason === 'string' && reason !== 'completed') {
          this.notice(`turn ended: ${reason}`, reason === 'cancelled' || reason === 'aborted' ? 'info' : 'error')
        }
        break
      }
      case 'error': {
        const message = data.message ?? data.error?.message ?? data.reason ?? JSON.stringify(data)
        this.notice(`error: ${typeof message === 'string' ? message : JSON.stringify(message)}`, 'error')
        break
      }
      default:
        break
    }
  }

  async close(): Promise<void> {
    if (this.closing) return
    this.closing = true
    await this.connection.close()
  }
}
