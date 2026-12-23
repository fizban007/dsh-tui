import { randomUUID } from 'node:crypto'
import type { Connection } from '../dsh/connection.js'
import { cleanToolOutput, diffsFromMeta, textFromBlocks, type FileDiff } from '../core/tools.js'
import { reasoningTitle, type Span } from './lines.js'
import type { ModelRoute } from '../types.js'

export type ApprovalOutcome = 'allowed-once' | 'rejected' | 'cancelled'
export type ThinkingMode = 'titles' | 'full' | 'off'
export const VERSION = '0.0.0'

export type Item =
  | { id: number; kind: 'banner'; target: string; profile?: string; model: string; effort?: string; provider: string; cwd: string; version: string }
  | { id: number; kind: 'user'; text: string }
  | { id: number; kind: 'command'; text: string }
  | { id: number; kind: 'info'; lines: Span[][] }
  | { id: number; kind: 'assistant'; text: string }
  | { id: number; kind: 'reasoning'; title: string; body: string; text: string }
  | { id: number; kind: 'tool-call'; callId: string; name: string; args: string; startedAt: number }
  | { id: number; kind: 'tool-result'; callId: string; name: string; status: 'ok' | 'error'; output: string; diffs?: FileDiff[]; durationMs?: number; errorText?: string }
  | { id: number; kind: 'turn-end'; outcome: string; reason?: string; durationMs?: number }
  | { id: number; kind: 'notice'; text: string; style: 'dim' | 'warn' | 'err' }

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
  target: string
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
  thinking: ThinkingMode
  bridgeMethods: string[]
  contextWindow?: number
  runStartedAt?: number
  /** Wall-clock start of the current model step's stream; undefined once the step stops streaming. */
  streamStartedAt?: number
  /** Characters streamed in the current model step (the live tok/s numerator). */
  stepChars: number
  streamChars: number
  stopping: boolean
  /** Output tokens per second of the last completed model step. */
  tokensPerSec?: number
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
  private nextId = 1
  private closing = false
  private stepStartedAt: number | undefined

  constructor(private readonly connection: Connection) {
    const capabilities = connection.capabilities as { dshTui?: { methods?: string[] } } | undefined
    const route = connection.route
    this.state = {
      sessionId: randomUUID(),
      target: connection.target.name,
      profile: connection.target.profile,
      cwd: connection.target.cwd,
      title: '',
      route,
      status: 'idle',
      inFlight: false,
      items: [this.bannerItem()],
      live: emptyLive(),
      hint: '',
      thinking: 'titles',
      bridgeMethods: capabilities?.dshTui?.methods ?? [],
      stepChars: 0,
      streamChars: 0,
      stopping: false,
    }
    connection.client.onNotification((method, params) => { this.onNotification(method, params) })
    connection.client.onRequest((method, params) => this.onRequest(method, params))
    if (this.state.bridgeMethods.includes('llm/model')) void this.refreshContextWindow()
  }

  private bannerItem(): Item {
    const route = this.state?.route ?? this.connection.route
    return {
      id: this.nextId++, kind: 'banner', target: this.connection.target.name, profile: this.connection.target.profile,
      model: route.model, provider: route.provider, cwd: this.connection.target.cwd, version: VERSION,
      ...(route.reasoningEffort === undefined ? {} : { effort: route.reasoningEffort }),
    }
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

  addNotice(text: string, style: 'dim' | 'warn' | 'err' = 'dim'): void {
    this.append({ id: this.nextId++, kind: 'notice', text, style })
  }

  addCommand(text: string): void {
    this.append({ id: this.nextId++, kind: 'command', text })
  }

  addInfo(lines: Span[][] | string[]): void {
    const spans = lines.map(line => typeof line === 'string' ? [{ text: line }] : line)
    this.append({ id: this.nextId++, kind: 'info', lines: spans })
  }

  setHint(hint: string): void {
    this.set({ hint })
  }

  statusRows(): Array<[string, string]> {
    const state = this.state
    const route = `${state.route.model} · ${state.route.reasoningEffort ?? 'default'} · ${state.route.provider}`
    const usage = state.usage
    // dsh adapters (flare especially) report fresh prompt tokens as inputTokens and the reused prefix as
    // cacheReadTokens: the context is their sum, the prompt.
    const cache = usage?.cacheReadTokens ?? 0
    const promptTokens = (usage?.inputTokens ?? 0) + cache
    const cached = usage !== undefined && promptTokens > 0 && cache > 0
      ? ` (${Math.round(100 * cache / promptTokens)}% cached)`
      : ''
    const context = usage === undefined
      ? 'no request yet'
      : `${promptTokens.toLocaleString()} tokens${state.contextWindow === undefined ? '' : ` of ${state.contextWindow.toLocaleString()} (${Math.round(100 * promptTokens / state.contextWindow)}%)`}`
    const tokens = usage === undefined
      ? 'no tokens reported yet'
      : `in ${promptTokens.toLocaleString()}${cached} · out ${(usage.outputTokens ?? 0).toLocaleString()}`
    const diagnostics = this.connection.diagnostics()
    return [
      ['Model', route],
      ['Target', `${this.connection.target.name} (profile ${state.profile}, ${state.bridgeMethods.length > 0 ? 'bridge' : 'stock SDK server'})`],
      ['Context', context],
      ['Tokens', tokens],
      ['Session', `${state.sessionId}${state.title.length > 0 ? ` — ${state.title}` : ''}`],
      ['Cwd', state.cwd],
      ['Capabilities', state.bridgeMethods.length > 0 ? state.bridgeMethods.join(', ') : 'stock (no extensions)'],
      ['Diagnostics', diagnostics.length > 0 ? diagnostics.slice(0, 2).join(' | ') : 'none'],
    ]
  }

  lastAssistantText(): string | undefined {
    for (let index = this.state.items.length - 1; index >= 0; index--) {
      const item = this.state.items[index]
      if (item?.kind === 'assistant') return item.text
    }
    return undefined
  }

  setThinking(thinking: ThinkingMode): void {
    this.set({ thinking })
  }

  async submit(text: string, echo = true): Promise<void> {
    const clean = text.trim()
    if (clean.length === 0) return
    if (this.state.inFlight || this.state.status === 'running') {
      this.set({ hint: 'still running' })
      return
    }
    if (echo) this.append({ id: this.nextId++, kind: 'user', text: clean })
    this.set({ inFlight: true, hint: '', live: emptyLive(), pendingApproval: undefined })
    try {
      await this.connection.client.request('session/query', {
        sessionId: this.state.sessionId,
        contentBlocks: [{ type: 'text', text: clean }],
      })
    } catch (error) {
      this.set({ inFlight: false })
      this.addNotice(`send failed: ${error instanceof Error ? error.message : String(error)}`, 'err')
    }
  }

  async cancel(): Promise<void> {
    this.set({ stopping: true })
    try {
      await this.connection.client.request('session/cancel', { sessionId: this.state.sessionId })
    } catch (error) {
      this.set({ stopping: false })
      this.addNotice(`cancel failed: ${error instanceof Error ? error.message : String(error)}`, 'err')
    }
  }

  async newSession(): Promise<void> {
    if (this.state.inFlight || this.state.status === 'running') {
      this.set({ hint: 'still running' })
      return
    }
    const previous = this.state.sessionId
    try { await this.connection.client.request('session/close', { sessionId: previous }) } catch { /* stock server has no close */ }
    this.set({
      sessionId: randomUUID(), title: '', status: 'idle', inFlight: false, items: [], live: emptyLive(),
      hint: '', usage: undefined, pendingApproval: undefined, runStartedAt: undefined, streamStartedAt: undefined,
      stepChars: 0, streamChars: 0, stopping: false, tokensPerSec: undefined,
    })
    this.set({ items: [this.bannerItem()] })
    this.addInfo([[{ text: `New session ${this.state.sessionId.slice(0, 8)}`, dim: true }]])
  }

  async setModel(provider: string, model: string): Promise<ModelRoute> {
    const result = await this.connection.client.request('session/set-config', {
      sessionId: this.state.sessionId, provider, model, reasoningEffort: null,
    }) as { selection?: { provider?: string; model?: string } }
    const next: ModelRoute = { provider: result?.selection?.provider ?? provider, model: result?.selection?.model ?? model }
    this.set({ route: next })
    void this.refreshContextWindow()
    return next
  }

  async setEffort(effort: string | null): Promise<ModelRoute> {
    const result = await this.connection.client.request('session/set-config', {
      sessionId: this.state.sessionId, reasoningEffort: effort,
    }) as { selection?: { provider?: string; model?: string; reasoningEffort?: string } }
    const selection = result?.selection
    const route: ModelRoute = {
      provider: selection?.provider ?? this.state.route.provider,
      model: selection?.model ?? this.state.route.model,
      ...(selection?.reasoningEffort === undefined ? {} : { reasoningEffort: selection.reasoningEffort }),
    }
    this.set({ route })
    return route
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
            this.set({ pendingApproval: undefined })
            resolve(result)
          },
        }
        this.set({ pendingApproval: pending })
      })
    }
    if (method === 'user-question/ask') {
      this.addNotice('a question was asked (interactive answers arrive in M3) — dismissed', 'dim')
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
        this.set({
          status: 'running', inFlight: true, stopping: false,
          ...(this.state.runStartedAt === undefined ? { runStartedAt: Date.now() } : {}),
        })
      } else {
        this.stepStartedAt = undefined
        this.set({
          status: 'idle', inFlight: false, live: emptyLive(), stopping: false,
          runStartedAt: undefined, streamStartedAt: undefined, stepChars: 0, streamChars: 0,
        })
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
      case 'text-delta':
        if (typeof chunk.text === 'string' && chunk.text.length > 0) {
          const length = chunk.text.length
          this.set({
            live: { ...live, text: live.text + chunk.text },
            streamChars: this.state.streamChars + length,
            stepChars: this.state.stepChars + length,
            ...(this.state.streamStartedAt === undefined ? { streamStartedAt: Date.now() } : {}),
          })
        }
        break
      case 'reasoning-delta':
        if (typeof chunk.text === 'string' && chunk.text.length > 0) {
          const length = chunk.text.length
          this.set({
            live: { ...live, reasoning: live.reasoning + chunk.text },
            streamChars: this.state.streamChars + length,
            stepChars: this.state.stepChars + length,
            ...(this.state.streamStartedAt === undefined ? { streamStartedAt: Date.now() } : {}),
          })
        }
        break
      case 'finish':
        this.set({ streamStartedAt: undefined, stepChars: 0 })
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
    const time = typeof event.time === 'number' ? event.time : Date.now()
    switch (event.type) {
      case 'step/start': {
        this.stepStartedAt = time
        break
      }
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
        if (reasoning.trim().length > 0) {
          const { title, body } = reasoningTitle(reasoning)
          items.push({ id: this.nextId++, kind: 'reasoning', title, body, text: reasoning })
        }
        if (text.trim().length > 0) items.push({ id: this.nextId++, kind: 'assistant', text })
        const usage = data.usage === undefined ? this.state.usage : (normalizeUsage(data.usage) ?? this.state.usage)
        let tokensPerSec = this.state.tokensPerSec
        const outputTokens = typeof data.usage?.outputTokens === 'number' ? data.usage.outputTokens : undefined
        if (outputTokens !== undefined && outputTokens > 0 && this.stepStartedAt !== undefined) {
          const seconds = (time - this.stepStartedAt) / 1000
          if (seconds > 0.05) tokensPerSec = outputTokens / seconds
        }
        this.stepStartedAt = undefined
        this.set({
          items, live: emptyLive(), streamStartedAt: undefined, stepChars: 0,
          ...(usage === undefined ? {} : { usage }),
          ...(tokensPerSec === undefined ? {} : { tokensPerSec }),
        })
        break
      }
      case 'tool/call': {
        if (this.state.streamStartedAt !== undefined) this.set({ streamStartedAt: undefined, stepChars: 0 })
        this.append({
          id: this.nextId++, kind: 'tool-call',
          callId: String(data.callId ?? ''), name: String(data.name ?? 'tool'), args: String(data.arguments ?? ''),
          startedAt: time,
        })
        break
      }
      case 'tool/result': {
        const message = (data.message ?? {}) as Record<string, any>
        const callId = String(message.toolCallId ?? data.callId ?? '')
        let name = 'tool'
        let startedAt: number | undefined
        for (let index = this.state.items.length - 1; index >= 0; index--) {
          const item = this.state.items[index]
          if (item?.kind === 'tool-call' && (callId === '' || item.callId === callId)) {
            name = item.name
            startedAt = item.startedAt
            break
          }
        }
        const failed = data.error !== undefined || message.isError === true
        const diffs = diffsFromMeta(data.meta)
        const errorText = data.error === undefined ? undefined : String(data.error?.reason ?? data.error?.code ?? 'failed')
        this.append({
          id: this.nextId++, kind: 'tool-result', callId, name,
          status: failed ? 'error' : 'ok',
          output: cleanToolOutput(textFromBlocks(message.content)),
          ...(diffs === undefined ? {} : { diffs }),
          ...(startedAt === undefined ? {} : { durationMs: Math.max(0, time - startedAt) }),
          ...(errorText === undefined ? {} : { errorText }),
        })
        break
      }
      case 'turn/end': {
        const rawReason = data.reason
        const kind = typeof rawReason === 'string' ? rawReason : String(rawReason?.kind ?? 'ended')
        const why = typeof rawReason === 'object' && rawReason !== null && rawReason.reason !== undefined
          ? String(typeof rawReason.reason === 'string' ? rawReason.reason : rawReason.reason?.kind ?? '')
          : undefined
        const outcome = kind === 'completed' ? 'completed' : kind === 'aborted' ? 'interrupted' : kind
        const durationMs = this.state.runStartedAt === undefined ? undefined : Math.max(0, time - this.state.runStartedAt)
        this.set({
          items: [...this.state.items, {
            id: this.nextId++, kind: 'turn-end', outcome,
            ...(why === undefined || why.length === 0 ? {} : { reason: why }),
            ...(durationMs === undefined ? {} : { durationMs }),
          }],
        })
        break
      }
      case 'error': {
        const message = data.message ?? data.error?.message ?? data.reason ?? JSON.stringify(data)
        this.addNotice(`error: ${typeof message === 'string' ? message : JSON.stringify(message)}`, 'err')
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
