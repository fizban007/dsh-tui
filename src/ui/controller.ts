import { randomUUID } from 'node:crypto'
import type { Connection } from '../dsh/connection.js'
import { cleanToolOutput, diffsFromMeta, textFromBlocks, type FileDiff } from '../core/tools.js'
import type { ModelRoute } from '../types.js'

export type ApprovalOutcome = 'allowed-once' | 'rejected' | 'cancelled'

export type Item =
  | { id: number; kind: 'user'; text: string }
  | { id: number; kind: 'assistant'; text: string }
  | { id: number; kind: 'reasoning'; text: string }
  | { id: number; kind: 'tool-call'; callId: string; name: string; args: string }
  | { id: number; kind: 'tool-result'; callId: string; name: string; status: 'ok' | 'error'; output: string; diffs?: FileDiff[] }
  | { id: number; kind: 'turn-end'; reason: string; durationMs?: number }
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

export interface CatalogModel {
  provider: string
  id: string
  name: string
  description?: string
}

export interface Catalog {
  providers: Array<{ id: string; name: string }>
  models: CatalogModel[]
}

export interface ModelDetails {
  provider: string
  id: string
  name: string
  contextWindow?: number
  reasoningEfforts: Array<{ id: string; name: string; description?: string }>
  defaultEffort?: string
}

export interface SessionState {
  sessionId: string
  profile: string
  cwd: string
  title: string
  route: ModelRoute
  status: 'idle' | 'running'
  inFlight: boolean
  items: Item[]
  live: LiveState
  hint: string
  usage?: Usage
  pendingApproval?: PendingApproval
  showThinking: boolean
  bridgeMethods: string[]
  contextWindow?: number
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

/** One session's conversation state, fed by the bridge's notifications and server requests. */
export class SessionController {
  private state: SessionState
  private readonly listeners = new Set<() => void>()
  private readonly blockTypes = new Map<number, string>()
  private nextId = 1
  private turnStartedAt: number | undefined
  private closing = false

  constructor(private readonly connection: Connection) {
    const capabilities = connection.capabilities as { dshTui?: { methods?: string[] } } | undefined
    this.state = {
      sessionId: randomUUID(),
      profile: connection.target.profile,
      cwd: connection.target.cwd,
      title: '',
      route: connection.route,
      status: 'idle',
      inFlight: false,
      items: [],
      live: emptyLive(),
      hint: '',
      showThinking: true,
      bridgeMethods: capabilities?.dshTui?.methods ?? [],
    }
    connection.client.onNotification((method, params) => { this.onNotification(method, params) })
    connection.client.onRequest((method, params) => this.onRequest(method, params))
    if (this.state.bridgeMethods.includes('llm/model')) void this.refreshContextWindow()
  }

  private async refreshContextWindow(): Promise<void> {
    try {
      const info = await this.modelInfo()
      if (typeof info.contextWindow === 'number') this.set({ contextWindow: info.contextWindow })
    } catch { /* model metadata is optional */ }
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

  addNotice(text: string, level: 'info' | 'error' = 'info'): void {
    this.append({ id: this.nextId++, kind: 'notice', text, level })
  }

  setHint(hint: string): void {
    this.set({ hint })
  }

  toggleThinking(): void {
    const showThinking = !this.state.showThinking
    this.set({ showThinking, hint: showThinking ? 'thinking shown' : 'thinking hidden' })
  }

  lastAssistantText(): string | undefined {
    for (let index = this.state.items.length - 1; index >= 0; index--) {
      const item = this.state.items[index]
      if (item?.kind === 'assistant') return item.text
    }
    return undefined
  }

  statusLines(): string[] {
    const state = this.state
    const route = `${state.route.provider}/${state.route.model}${state.route.reasoningEffort === undefined ? '' : ` · effort ${state.route.reasoningEffort}`}`
    const lines = [
      `target: ${this.connection.target.name} (profile ${state.profile}, ${state.bridgeMethods.length > 0 ? 'bridge' : 'stock SDK server'})`,
      `cwd: ${state.cwd}`,
      `route: ${route}`,
      `session: ${state.sessionId}${state.title.length > 0 ? ` — ${state.title}` : ''}`,
      state.usage === undefined
        ? 'tokens: none reported yet'
        : `tokens: in ${state.usage.inputTokens ?? 0} · out ${state.usage.outputTokens ?? 0} · total ${state.usage.totalTokens ?? 0}${state.contextWindow === undefined ? '' : ` (context ${state.contextWindow})`}`,
      `capabilities: ${state.bridgeMethods.length > 0 ? state.bridgeMethods.join(', ') : 'stock (no extensions)'}`,
    ]
    const diagnostics = this.connection.diagnostics()
    lines.push(diagnostics.length > 0 ? `diagnostics: ${diagnostics.slice(0, 3).join(' | ')}` : 'diagnostics: none')
    return lines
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
      this.addNotice(`send failed: ${error instanceof Error ? error.message : String(error)}`, 'error')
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

  async newSession(): Promise<void> {
    if (this.state.inFlight || this.state.status === 'running') {
      this.set({ hint: 'still running — Ctrl+C to cancel' })
      return
    }
    const previous = this.state.sessionId
    try { await this.connection.client.request('session/close', { sessionId: previous }) } catch { /* stock server has no close */ }
    this.blockTypes.clear()
    this.turnStartedAt = undefined
    this.set({
      sessionId: randomUUID(), title: '', status: 'idle', inFlight: false,
      items: [], live: emptyLive(), hint: 'new session', usage: undefined, pendingApproval: undefined,
    })
  }

  async setModel(provider: string, model: string): Promise<void> {
    try {
      const result = await this.connection.client.request('session/set-config', {
        sessionId: this.state.sessionId, provider, model, reasoningEffort: null,
      }) as { selection?: { provider?: string; model?: string } }
      const next: ModelRoute = {
        provider: result?.selection?.provider ?? provider,
        model: result?.selection?.model ?? model,
      }
      this.set({ route: next, hint: `model: ${next.provider}/${next.model}` })
      void this.refreshContextWindow()
    } catch (error) {
      this.addNotice(`model change failed: ${error instanceof Error ? error.message : String(error)}`, 'error')
    }
  }

  async setEffort(effort: string | null): Promise<void> {
    try {
      const result = await this.connection.client.request('session/set-config', {
        sessionId: this.state.sessionId, reasoningEffort: effort,
      }) as { selection?: { provider?: string; model?: string; reasoningEffort?: string } }
      const selection = result?.selection
      const route: ModelRoute = {
        provider: selection?.provider ?? this.state.route.provider,
        model: selection?.model ?? this.state.route.model,
        ...(selection?.reasoningEffort === undefined ? {} : { reasoningEffort: selection.reasoningEffort }),
      }
      this.set({ route, hint: `effort: ${route.reasoningEffort ?? 'default'}` })
    } catch (error) {
      this.addNotice(`effort change failed: ${error instanceof Error ? error.message : String(error)}`, 'error')
    }
  }

  async catalog(): Promise<Catalog> {
    return await this.connection.client.request('llm/catalog', {}) as Catalog
  }

  async modelInfo(): Promise<ModelDetails> {
    return await this.connection.client.request('llm/model', {
      provider: this.state.route.provider, model: this.state.route.model,
    }) as ModelDetails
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
      this.addNotice('a question was asked (interactive answers arrive in M3) — dismissed', 'info')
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
        if (this.turnStartedAt === undefined) this.turnStartedAt = Date.now()
        this.set({ status: 'running', inFlight: true })
      } else {
        this.blockTypes.clear()
        this.turnStartedAt = undefined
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
          id: this.nextId++, kind: 'tool-call',
          callId: String(data.callId ?? ''), name: String(data.name ?? 'tool'), args: String(data.arguments ?? ''),
        })
        break
      }
      case 'tool/result': {
        const message = (data.message ?? {}) as Record<string, any>
        const callId = String(message.toolCallId ?? data.callId ?? '')
        let name = 'tool'
        for (let index = this.state.items.length - 1; index >= 0; index--) {
          const item = this.state.items[index]
          if (item?.kind === 'tool-call' && (callId === '' || item.callId === callId)) { name = item.name; break }
        }
        const failed = data.error !== undefined || message.isError === true
        const diffs = diffsFromMeta(data.meta)
        this.append({
          id: this.nextId++, kind: 'tool-result', callId, name,
          status: failed ? 'error' : 'ok',
          output: cleanToolOutput(textFromBlocks(message.content)),
          ...(diffs === undefined ? {} : { diffs }),
        })
        break
      }
      case 'turn/end': {
        const reason = typeof data.reason === 'string' ? data.reason : String(data.reason?.kind ?? 'ended')
        const durationMs = this.turnStartedAt === undefined ? undefined : Date.now() - this.turnStartedAt
        this.set({
          items: [...this.state.items, { id: this.nextId++, kind: 'turn-end', reason, ...(durationMs === undefined ? {} : { durationMs }) }],
        })
        break
      }
      case 'error': {
        const message = data.message ?? data.error?.message ?? data.reason ?? JSON.stringify(data)
        this.addNotice(`error: ${typeof message === 'string' ? message : JSON.stringify(message)}`, 'error')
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
