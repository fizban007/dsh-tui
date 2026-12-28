/**
 * dsh-tui bridge plugin — the stock SDK JSON-RPC server plus the session verbs the TUI needs:
 * session/cancel, session/close, session/list, session/set-config, session/history, session/context,
 * session/rename, session/fork, session/set-permission.
 * What `initialize` advertises is decided in `./capabilities.ts`: a verb or notification
 * whose optional profile service is not mounted is left out (`session/fork` needs
 * `sessionData`, `permission/catalog` needs `permissionPresets`, `preset/*` needs
 * `agentPresets`, `dst/btw` needs `sessionData` plus `agents`, the `flare/*` surface needs
 * the Flare provider, and the Flare side-question verbs additionally need the agent plugin
 * mounted on it — `flare/btw`, `flare/btw-cancel` and `flare/interrupt-tool` are
 * advertised per verb from the provider's `runBtw` / `cancelBtw` / `interruptActiveTool`
 * functions. `flare/set-compaction-threshold` is gated on callable
 * `setCompactionThreshold` hooks on both the Flare provider and the mounted
 * `flare-compaction` engine, so a basic/absent engine never advertises it).
 * The Flare verbs live in `./flare.ts`, and the optional progress subscriptions (Flare and
 * subagent progress) are wired by `./streams.ts` — idempotently, so a service mounted after
 * this plugin is still subscribed.
 * Workspace full-text session search (`session/search`) is served by `./sessions.ts` through
 * the host's `ctx.sessionSearch` service (0.4.0-rc.1 `dsh-base`), capability-gated so a
 * profile without that service never advertises it.
 * Session deletion (`session/delete`) uses the host's verified deletion APIs through the
 * same module: `ctx.workspaceRegistry.deleteSession` when mounted, else the JSONL
 * persistence `reserveDeletion` contract, capability-gated so 0.3.x/SQLite profiles hide it.
 * DST subagent control and background-job verbs (`dst/subagent-cancel`, `dst/subagents`,
 * `dst/subagent-transcript`, `dst/subagent-steer`, `dst/jobs`, `dst/job-kill`) ride the
 * same `./dst.ts` runner and are advertised only when the mounted `subagents` capabilities
 * and `jobs.list` / `jobs.kill` functions exist.
 * The optional read-only `timeline/state` verb and `dsh-tui/timeline` summary stream live
 * in `./timeline.ts`, gated on the mounted `timeline` service plus `sessionProjections`.
 * Loaded by path from a generated launch overlay; resolves the dsh installation from argv[1].
 */
import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import {
  BRIDGE_CAPABILITIES_CHANGED_NOTIFICATION,
  BRIDGE_METHODS,
  BRIDGE_STREAM_NOTIFICATION,
} from '../core/bridge-contract.js'
import type {
  TuiClientContext,
  UiControlInsertRequest,
  UiControlResponse,
} from '../core/bridge-contract.js'
import { bridgeCapabilities, probeServiceAvailability, type BridgeServiceAvailability } from './capabilities.js'
import { collectSessionContext } from './context.js'
import { createDstBtwRunner, drainDstSubagentsForClose, isDstMethod, type DstBtwRunner } from './dst.js'
import {
  clearFlareSessionState, flareRequest, isFlareMethod, steerActiveFlareWorkers, type FlareBridgeHost,
} from './flare.js'
import { forkStoredSession } from './fork.js'
import { resolveSetPermissionRequest, setSessionPermission } from './permission.js'
import { renameSessionTitle } from './rename.js'
import { filterSessionTools } from './tool-filter.js'
import { createHistoryLogCache, readSessionHistory } from './history.js'
import {
  canonicalPath, createSessionDetailCache, deleteStoredSession, listSessionsFrom,
  searchSessions as searchSessionsRequest,
} from './sessions.js'
import { resolveSessionConfigChange } from './session-config.js'
import { createOptionalStreams } from './streams.js'
import { collectPlugins, setBundleEnabled, setPluginEnabled, type PluginMutationResult } from './plugins.js'
import { isTimelineMethod, timelineRequest, type TimelineHost } from './timeline.js'
import { TuiControlMount } from './ui-control.js'
import { availableNativeCommands } from '../dsh/profile.js'
import type { DshRow } from '../types.js'

/** The generic Cordis service published only to interactive `initialize` clients. */
export interface TuiControlService {
  readonly clientInfo: TuiClientContext
  status(signal?: AbortSignal): Promise<UiControlResponse>
  insert(
    req: Omit<UiControlInsertRequest, 'action'>,
    signal?: AbortSignal,
  ): Promise<UiControlResponse>
}
/**
 * Logs read whole from a persistence backend without an event count (the jsonl
 * store): the newest `session/history` page of a resume reads the log, and every
 * older page slices this cache instead of reading the file again.
 */
const historyLogCache = createHistoryLogCache()
/**
 * Per-session listing detail keyed by the snapshot's `revision` / `sizeBytes`: a
 * `session/list` ranks every candidate by its newest event, so without this every
 * log was re-read on every listing even when nothing had changed.
 */
const sessionDetailCache = createSessionDetailCache()

function findDshRoot(): string {
  const override = process.env.DSH_TUI_DSH_ROOT
  if (override !== undefined && override.length > 0) return override
  const argv1 = process.argv[1]
  if (argv1 === undefined) throw new Error('dsh-tui bridge: process.argv[1] is empty')
  let dir = dirname(realpathSync(argv1))
  for (let depth = 0; depth < 12; depth++) {
    const pkgPath = join(dir, 'package.json')
    if (existsSync(pkgPath)) {
      try {
        const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as { name?: string }
        if (pkg.name === '@deepseek-ai/dsh') return dir
      } catch { /* keep walking */ }
    }
    const parent = dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  throw new Error(`dsh-tui bridge: could not find the dsh installation above ${argv1}`)
}

async function importFromDsh(root: string, specifier: string): Promise<any> {
  const require = createRequire(join(root, 'package.json'))
  const entry = require.resolve(specifier)
  return import(pathToFileURL(entry).href)
}

const dshRoot = findDshRoot()
const [serverModule, protocolModule, cordisModule, llmModule, sessionModule, sessionDataModule, sandboxPolicyModule] = await Promise.all([
  importFromDsh(dshRoot, '@deepseek-ai/dsh-sdk-jsonrpc-server'),
  importFromDsh(dshRoot, '@deepseek-ai/dsh-sdk-protocol'),
  importFromDsh(dshRoot, '@deepseek-ai/cordis'),
  importFromDsh(dshRoot, '@deepseek-ai/dsh-llm'),
  importFromDsh(dshRoot, '@deepseek-ai/dsh-session'),
  importFromDsh(dshRoot, '@deepseek-ai/dsh-session-data'),
  importFromDsh(dshRoot, '@deepseek-ai/dsh-sandbox-policy').catch(() => undefined),
])
const BaseServer = serverModule.HarnessSdkJsonRpcServer as new (ctx: any, transport: any, options?: any) => any
const JsonRpcLineTransport = protocolModule.JsonRpcLineTransport as new (input: any, output: any) => any
const CordisContext = cordisModule.Context ?? cordisModule.default?.Context
const createUserMessage = llmModule.createUserMessage
const dstBtwDsh = {
  createUserMessage,
  ArraySessionData: sessionDataModule.ArraySessionData,
  buildSessionHeader: sessionModule.buildSessionHeader,
  buildForkSeed: sessionModule.buildForkSeed,
  checkSessionLog: sessionModule.checkSessionLog,
  ...(typeof sandboxPolicyModule?.setSandboxMode === 'function' ? { setSandboxMode: sandboxPolicyModule.setSandboxMode } : {}),
}

/** Resolve a Cordis service without tripping its inject guard when the service is absent. */
function serviceOf(ctx: any, name: string): any {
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

/**
 * Native slash commands the composed profile can serve, recomputed from the live
 * Loader entry tree (the same module probe `availableNativeCommands` applies to a
 * `--dump-config` snapshot). `undefined` when this context has no Loader.
 */
function nativeCommandsForContext(ctx: any): string[] | undefined {
  const loader = serviceOf(ctx, 'loader')
  if (loader === undefined || loader === null || typeof loader.entries !== 'function') return undefined
  try {
    const rows: DshRow[] = []
    for (const entry of loader.entries()) {
      const options = entry?.options ?? {}
      if (options.group === true || typeof options.name !== 'string') continue
      let disabled = options.disabled === true
      try {
        if (typeof entry.disabled === 'boolean') disabled = entry.disabled || options.disabled === true
      } catch { /* keep the options value */ }
      rows.push({
        id: typeof options.id === 'string' ? options.id : String(entry?.id ?? ''),
        name: options.name,
        disabled,
        config: {},
      })
    }
    return [...availableNativeCommands(rows)]
  } catch {
    return undefined
  }
}

/** The `dsh-tui/capabilities-changed` payload: fresh `dshTui` capabilities plus live native commands. */
function capabilitiesChangedPayload(ctx: any): Record<string, unknown> {
  const capabilities = bridgeCapabilities(ctx)
  const nativeCommands = nativeCommandsForContext(ctx)
  return {
    ...capabilities,
    ...(nativeCommands === undefined ? {} : { nativeCommands }),
  }
}

class BridgeServer extends BaseServer {
  private readonly ctxRef: any
  private readonly transportRef: any
  private readonly dstBtw: DstBtwRunner
  private readonly tuiControl = new TuiControlMount()
  private capabilitiesNotifier: ((force?: boolean) => void) | undefined
  private pluginMutationDepth = 0

  constructor(ctx: any, transport: any, options: any) {
    super(ctx, transport, options)
    this.ctxRef = ctx
    this.transportRef = transport
    this.dstBtw = createDstBtwRunner({
      ctx,
      agentFor: async (sessionId: unknown) => (await this.ensureRecord(sessionId)).handle.agent,
      hasSession: (sessionId: string) => this.sessionsMap().has(sessionId),
      notify: (method: string, payload: unknown) => {
        try { transport.notify(method, payload) } catch { /* transport closed */ }
      },
      dsh: dstBtwDsh,
    })
  }

  async shutdown(): Promise<void> {
    this.dstBtw.cancelAll()
    await this.tuiControl.retract()
    await super.shutdown()
  }

  /** Wire the live capability-refresh notification sink (set by `apply`). */
  setCapabilitiesNotifier(notifier: ((force?: boolean) => void) | undefined): void {
    this.capabilitiesNotifier = notifier
  }

  /** Whether a plugin/bundle mutation is currently running (config reloads during it are its own). */
  isMutatingPlugins(): boolean {
    return this.pluginMutationDepth > 0
  }

  /** Emit the fresh capability snapshot; a closed transport is not an error. */
  emitCapabilitiesChanged(force = false): void {
    try { this.capabilitiesNotifier?.(force) } catch { /* transport closed */ }
  }

  /** Refuse plugin mutations while a turn is running, then announce an applied change. */
  private async mutatePlugins(operation: () => Promise<PluginMutationResult>): Promise<PluginMutationResult> {
    if (this.hasActiveTurn()) throw new Error('cannot change plugins while a turn is running')
    this.pluginMutationDepth += 1
    try {
      const result = await operation()
      if (result.application === 'applied') this.emitCapabilitiesChanged(true)
      return result
    } finally {
      this.pluginMutationDepth = Math.max(0, this.pluginMutationDepth - 1)
    }
  }

  private hasActiveTurn(): boolean {
    try {
      for (const record of this.sessionsMap().values()) {
        if ((record as { status?: unknown } | undefined)?.status === 'running') return true
        const agent = record?.handle?.agent
        if (agent?.status === 'running') return true
        if (agent?.session?.status === 'running') return true
      }
    } catch { /* no live sessions */ }
    return false
  }

  async initialize(params: any): Promise<any> {
    const result = await super.initialize(params)
    if (params?.capabilities?.uiControl === true) {
      // Interactive clients opt in during initialize (`capabilities.uiControl: true`).
      // Publish the generic Cordis service only then; headless/exec clients never see it.
      this.tuiControl.mount(this.ctxRef, this.transportRef, params?.clientContext)
    } else {
      await this.tuiControl.retract()
    }
    const baseCapabilities = result !== null && typeof result === 'object' ? result.capabilities : undefined
    return {
      ...(result ?? {}),
      capabilities: {
        ...(baseCapabilities ?? {}),
        // What this profile can actually serve: a verb whose optional service is not
        // mounted is left out, so a capability-reading client refuses `/fork` and
        // `/rewind` before anything changes (`./capabilities.ts`).
        dshTui: bridgeCapabilities(this.serviceAvailability(), this.bridgeProfile()),
      },
    }
  }

  /**
   * Opaque, profile-owned facts the bridge advertises in `initialize` (`dshTui.profile`).
   *
   * When the Flare provider is mounted with its agent plugin, its `allowUnsafe` config
   * (`--allow-unsafe`) is published so the TUI can show that SystemOne screening is bypassed
   * instead of an invisible second safety axis. Nothing here is read by the core: the TUI
   * stores the bag on `SessionState.bridgeProfile` and the active profile decides what it
   * means. Absent when no provider is mounted.
   */
  private bridgeProfile(): Record<string, unknown> | undefined {
    const flare = serviceOf(this.ctxRef, 'flare')
    if (flare === undefined || flare === null) return undefined
    const allowUnsafe = (flare as { allowUnsafe?: unknown }).allowUnsafe === true
    return { allowUnsafe }
  }

  /**
   * Which optional profile services this profile mounts, for the capability
   * advertisement. Read fresh on every `initialize` (the loader has awaited by then),
   * never cached: a service that goes away must stop being advertised.
   *
   * Each probe is the narrow check the corresponding handler needs — the capability is
   * only advertised when the verb would actually work (the probes themselves live in
   * `probeServiceAvailability`, pure and testable without loading dsh). `serviceOf`
   * resolves through `ctx.get` inside a try/catch (then a guarded property read), so a
   * missing optional service never trips a Cordis inject guard.
   */
  private serviceAvailability(): BridgeServiceAvailability {
    return probeServiceAvailability(name => serviceOf(this.ctxRef, name))
  }

  /** The host `./flare.ts` handlers need: the provider service plus session lookups. */
  private flareHost(): FlareBridgeHost {
    return {
      flare: () => this.service('flare'),
      // Lazily provisioned: a fresh TUI session has no record until its first prompt, and
      // `/btw` or a route change can legitimately land before that.
      agentFor: async (sessionId: unknown) => (await this.ensureRecord(sessionId)).handle.agent,
      hasSession: (sessionId: string) => this.sessionsMap().has(sessionId),
    }
  }

  /** The read-only timeline projection handler needs the context and the live session lookup. */
  private timelineHost(): TimelineHost {
    return {
      ctx: this.ctxRef,
      sessionFor: (sessionId: string) => this.sessionsMap().get(sessionId),
    }
  }

  async handleRequest(method: string, params: any): Promise<any> {
    // The Flare provider's verbs live in ./flare.ts; an unadvertised `flare/*` call still
    // reaches them and fails with its own explanation instead of a silent no-op.
    if (isFlareMethod(method)) return await flareRequest(this.flareHost(), method, params)
    if (isDstMethod(method)) return await this.dstBtw.request(method, params)
    if (isTimelineMethod(method)) return await timelineRequest(this.timelineHost(), method, params)
    switch (method) {
      case BRIDGE_METHODS.sessionCancel: return this.cancelSession(params)
      case BRIDGE_METHODS.sessionClose: return this.closeSession(params)
      case BRIDGE_METHODS.sessionSteer: return this.steerSession(params)
      case BRIDGE_METHODS.sessionList: return this.listSessions(params)
      case BRIDGE_METHODS.sessionSetConfig: return this.setSessionConfig(params)
      case BRIDGE_METHODS.sessionHistory: return this.sessionHistory(params)
      case BRIDGE_METHODS.sessionContext: return await this.sessionContext(params)
      case BRIDGE_METHODS.sessionRename: return await this.renameSession(params)
      case BRIDGE_METHODS.sessionToolFilter: return await this.toolFilterSession(params)
      case BRIDGE_METHODS.sessionFork: return this.forkSession(params)
      case BRIDGE_METHODS.sessionSearch: return await this.searchWorkspaceSessions(params)
      case BRIDGE_METHODS.sessionDelete: return await this.deleteStoredSession(params)
      case BRIDGE_METHODS.llmCatalog: return this.modelCatalog(params)
      case BRIDGE_METHODS.llmModel: return this.modelInfo(params)
      case BRIDGE_METHODS.permissionCatalog: return this.permissionCatalog()
      case BRIDGE_METHODS.sessionSetPermission: return this.setPermission(params)
      case BRIDGE_METHODS.presetList: return this.presetList(params)
      case BRIDGE_METHODS.presetSelect: return this.presetSelect(params)
      case BRIDGE_METHODS.pluginsList: return await collectPlugins(this.ctxRef)
      case BRIDGE_METHODS.pluginsSetEnabled: return await this.mutatePlugins(() => setPluginEnabled(this.ctxRef, params))
      case BRIDGE_METHODS.pluginsSetBundleEnabled: return await this.mutatePlugins(() => setBundleEnabled(this.ctxRef, params))
      default: return super.handleRequest(method, params)
    }
  }

  private sessionsMap(): Map<string, any> {
    return (this as any).sessions as Map<string, any>
  }

  private async steerSession(params: any): Promise<any> {
    const record = this.record(params?.sessionId)
    const agent = record.handle.agent
    if (typeof agent?.steer !== 'function') throw new Error('this agent does not support steering')
    const blocks = Array.isArray(params?.contentBlocks) ? params.contentBlocks : []
    const content = blocks
      .filter((block: any) => block?.type === 'text' && typeof block.text === 'string')
      .map((block: any) => ({ type: 'text', text: block.text }))
    if (content.length === 0 || content.every((block: any) => block.text.trim().length === 0)) {
      throw new TypeError('session/steer needs at least one non-blank text block')
    }
    agent.steer(createUserMessage({ content, source: { kind: 'user' } }))
    // A running Flare worker receives the same steer at its next tool-result boundary,
    // riding the tool result so its Helios continuation prefix stays unchanged.
    steerActiveFlareWorkers(this.service('flare'), params.sessionId, content.map((block: any) => block.text).join('\n\n'))
    return { steered: true }
  }

  /**
   * `session/context`: bounded loaded-context breakdown for the active session, generic
   * across profiles. Optional instructions/skills/MCP summaries are included only when
   * those services/plugins are mounted in the active composition.
   */
  private async sessionContext(params: any): Promise<any> {
    return await collectSessionContext({
      ctx: this.ctxRef,
      agentFor: async (sessionId: unknown) => (await this.ensureRecord(sessionId)).handle.agent,
    }, params)
  }

  /**
   * `session/rename`: validate a one-line title, persist it through DSH's session-title
   * service (`session/title` event, latest-wins fold), flush the live session so
   * `session/list` and `--resume <title>` see it immediately, and clear the listing cache.
   */
  private async renameSession(params: any): Promise<any> {
    const sessionId = params?.sessionId
    return await renameSessionTitle({
      sessionTitle: this.service('sessionTitle'),
      sessions: this.service('sessions'),
      sessionId,
      title: params?.title,
      sessionFor: async (id: string) => (await this.ensureRecord(id)).handle.agent.session,
      onRenamed: (id: string) => { sessionDetailCache.delete(id) },
    })
  }

  /**
   * `session/tool-filter`: mask inherited tools for one live session through the agent's
   * scoped `ctx.tools.restrict`. Fails closed before the restriction when a requested name
   * is not currently available or the allow/deny spec is contradictory.
   */
  private async toolFilterSession(params: any): Promise<any> {
    return await filterSessionTools({
      tools: this.service('tools'),
      agentFor: async (sessionId: string) => (await this.ensureRecord(sessionId)).handle.agent,
    }, params)
  }

  /** Resolve a Cordis service without tripping its inject guard when the service is absent. */
  private service(name: string): any {
    return serviceOf(this.ctxRef, name)
  }

  private record(sessionId: unknown): any {
    if (typeof sessionId !== 'string' || sessionId.length === 0) throw new TypeError('sessionId must be a non-empty string')
    const record = this.sessionsMap().get(sessionId)
    if (record === undefined) throw new Error(`unknown session ${sessionId}`)
    return record
  }

  /**
   * Resolve a session record, creating it under the initialized route when the connection
   * does not hold one yet (a fresh TUI session before its first prompt, or a call that
   * lands first). Falls back to the strict `unknown session` error when the base server
   * offers no provisioning hook (test fixtures, older SDKs).
   */
  private async ensureRecord(sessionId: unknown): Promise<any> {
    if (typeof sessionId !== 'string' || sessionId.length === 0) throw new TypeError('sessionId must be a non-empty string')
    const existing = this.sessionsMap().get(sessionId)
    if (existing !== undefined) return existing
    if (typeof (this as any).getOrCreateSession === 'function') {
      const created = await (this as any).getOrCreateSession(sessionId)
      if (created !== undefined) return created
    }
    throw new Error(`unknown session ${sessionId}`)
  }

  private async cancelSession(params: any): Promise<any> {
    const record = this.record(params?.sessionId)
    const agent = record.handle.agent
    if (typeof agent?.cancel !== 'function') throw new Error('this agent does not support cancellation')
    agent.cancel({ kind: 'user' })
    return {}
  }

  private async closeSession(params: any): Promise<any> {
    const sessionId = params?.sessionId
    if (typeof sessionId !== 'string' || sessionId.length === 0) throw new TypeError('sessionId must be a non-empty string')
    const sessions = this.sessionsMap()
    const record = sessions.get(sessionId)
    try { (this as any).sessionCreations?.delete?.(sessionId) } catch { /* optional private map */ }
    // A `/btw` run the client started on this session outlives the record: cancel it before
    // the record is dropped, so closing a session never leaves a child agent running.
    this.dstBtw.cancelSession(sessionId)
    // The Flare provider keeps per-session state (the native answer format set through
    // `flare/set-answer-format`): drop it with the session so a long-lived bridge cannot
    // accumulate it. Best effort and a no-op on a profile without the Flare provider.
    clearFlareSessionState(this.flareHost(), sessionId)
    // Best-effort descendant drain: closing a root record must not leave background
    // subagent children running outside the UI (mirrors SDK shutdown and ACP session close).
    try {
      await drainDstSubagentsForClose(this.ctxRef, sessionId)
    } catch { /* descendant drain is best-effort and never blocks close */ }
    if (record === undefined) return { closed: false }
    sessions.delete(sessionId)
    await record.handle.dispose()
    return { closed: true }
  }

  private async listSessions(params: any): Promise<any> {
    const persistence = this.service('sessionPersistence')
    if (persistence === undefined || typeof persistence.list !== 'function') {
      throw new Error('session/list needs the sessionPersistence service in this profile')
    }
    // The listing itself lives in ./sessions.ts (pure, tested with a fake persistence):
    // every candidate is ranked by last activity *before* the limit is applied, and a
    // log whose snapshot revision/size has not changed is served from the detail cache
    // instead of being read again. Paths are compared canonically: dsh stores
    // `realpathSync(cwd)` in a session header, so a TUI started through a symlinked
    // checkout (`~/s/dsh-tui` -> `/home/user/src/dsh-tui`) would otherwise match nothing.
    return await listSessionsFrom(persistence, this.sessionsMap(), params ?? {}, canonicalPath, sessionDetailCache)
  }

  /**
   * `session/search`: workspace-scoped full-text search through `ctx.sessionSearch`.
   * The workspace defaults to the live session's working directory (or the launch
   * directory when the request names neither `cwd` nor a live session); the pure
   * implementation in `./sessions.ts` validates bounds, canonicalizes the workspace,
   * sanitizes snippets and degrades gracefully when the index is cold or unavailable.
   */
  private async searchWorkspaceSessions(params: any): Promise<any> {
    const sessionSearch = this.service('sessionSearch')
    if (sessionSearch === undefined || sessionSearch === null) {
      throw new Error('session/search needs the sessionSearch service in this profile')
    }
    return await searchSessionsRequest(sessionSearch, params ?? {}, {
      defaultCwd: this.searchDefaultCwd(params),
      resolvePath: canonicalPath,
    })
  }

  /** The workspace a `session/search` request defaults to when it omits `cwd`. */
  private searchDefaultCwd(params: any): string {
    const sessionId = params?.sessionId
    if (typeof sessionId === 'string' && sessionId.length > 0) {
      const record = this.sessionsMap().get(sessionId)
      const session = record?.handle?.agent?.session
      try {
        const workingDirectory = this.service('workingDirectory')
        if (workingDirectory !== undefined && typeof workingDirectory.get === 'function' && session !== undefined && session !== null) {
          const cwd = workingDirectory.get(session)
          if (typeof cwd === 'string' && cwd.length > 0) return cwd
        }
      } catch { /* fall through to the session header cwd */ }
      const headerCwd = session?.header?.cwd
      if (typeof headerCwd === 'string' && headerCwd.length > 0) return headerCwd
    }
    return process.cwd()
  }

  /**
   * `session/delete`: permanently delete a stored session through the verified DSH
   * deletion service. The bridge's own live session map and the host's `sessions` store
   * are both checked first so a live/open session is never yanked out from under a turn;
   * the listing detail cache is cleared for every id the service confirms removed.
   */
  private async deleteStoredSession(params: any): Promise<any> {
    const liveSessions = this.service('sessions')
    const isLive = (sessionId: string): boolean => {
      if (this.sessionsMap().has(sessionId)) return true
      try {
        return liveSessions !== undefined && liveSessions !== null
          && typeof liveSessions.get === 'function' && liveSessions.get(sessionId) !== undefined
      } catch {
        return false
      }
    }
    return await deleteStoredSession({
      sessionPersistence: this.service('sessionPersistence'),
      workspaceRegistry: this.service('workspaceRegistry'),
      sessionId: params?.sessionId,
      isLive,
      onDeleted: (sessionIds) => {
        for (const id of sessionIds) sessionDetailCache.delete(id)
      },
    })
  }

  private async setSessionConfig(params: any): Promise<any> {
    // A route change before the first prompt still works: the session is created under the
    // initialized route, then the selection is recorded for the next model step.
    const record = await this.ensureRecord(params?.sessionId)
    const agent = record.handle.agent
    const modelControl = agent?.model
    if (modelControl === undefined || typeof modelControl.select !== 'function') {
      throw new Error('this agent does not support model selection')
    }
    const current = typeof modelControl.current === 'function' ? modelControl.current() : undefined
    // A request naming neither a route nor a `reasoningEffort` is a read-back of the
    // agent's current selection (a resumed session's agent was built elsewhere, so the
    // caller has no way to know what it is using). Naming an effort — including an
    // explicit `null` reset — is a mutation: `model.select` installs a complete
    // selection, so an omitted effort clears the previous one instead of inheriting it,
    // and the route keys carry over from the current selection (`./session-config.ts`).
    const change = resolveSessionConfigChange(params, current)
    if (change.kind === 'read-back') {
      const currentProvider = current?.provider
      const currentModel = current?.model
      if (typeof currentProvider !== 'string' || currentProvider.length === 0
        || typeof currentModel !== 'string' || currentModel.length === 0) {
        throw new Error('this agent has no model selection to read back')
      }
      return { selection: current }
    }
    if (change.kind === 'missing-route') throw new Error('session/set-config needs provider and model')
    const selection = change.selection
    const llm = this.service('llm')
    if (llm !== undefined && typeof llm.resolveModelInfo === 'function') {
      const info = await llm.resolveModelInfo(selection.provider, selection.model)
      if (selection.reasoningEffort !== undefined) {
        const efforts = info?.reasoning?.efforts
        if (Array.isArray(efforts) && efforts.length > 0 && !efforts.some((effort: any) => effort?.id === selection.reasoningEffort)) {
          throw new Error(`unknown reasoning effort "${selection.reasoningEffort}" for ${selection.provider}/${selection.model}`)
        }
      }
    }
    // The complete selection: an effort the request cleared is absent here, which is
    // what the host's model control reads as "adapter default" for the next step.
    modelControl.select(selection)
    const updated = typeof modelControl.current === 'function' ? modelControl.current() : selection
    return { selection: updated }
  }

  private async modelCatalog(params: any): Promise<any> {
    const llm = this.service('llm')
    if (llm === undefined || typeof llm.listModels !== 'function') throw new Error('llm/catalog needs the llm service in this profile')
    const filter = typeof params?.provider === 'string' ? params.provider : undefined
    const providers = (typeof llm.listProviders === 'function' ? llm.listProviders() : [])
      .map((provider: any) => ({ id: String(provider.id), name: String(provider.name ?? provider.id) }))
    const models: Array<Record<string, unknown>> = []
    for (const provider of providers) {
      if (filter !== undefined && provider.id !== filter) continue
      try {
        for (const model of await llm.listModels(provider.id)) {
          models.push({
            provider: String(model.provider ?? provider.id),
            id: String(model.id),
            name: String(model.name ?? model.id),
            ...(model.description === undefined ? {} : { description: String(model.description) }),
            ...(Array.isArray(model.inputModalities) ? { inputModalities: model.inputModalities.map(String) } : {}),
          })
        }
      } catch { /* a route whose catalog cannot be listed is skipped */ }
    }
    return { providers, models }
  }

  private async modelInfo(params: any): Promise<any> {
    const provider = params?.provider
    const model = params?.model
    if (typeof provider !== 'string' || typeof model !== 'string') throw new TypeError('llm/model needs provider and model strings')
    const llm = this.service('llm')
    if (llm === undefined || typeof llm.resolveModelInfo !== 'function') throw new Error('llm/model needs the llm service in this profile')
    const info = await llm.resolveModelInfo(provider, model)
    return {
      provider,
      id: String(info?.id ?? model),
      name: String(info?.name ?? model),
      ...(info?.context?.contextWindow === undefined ? {} : { contextWindow: info.context.contextWindow }),
      reasoningEfforts: (info?.reasoning?.efforts ?? []).map((effort: any) => ({
        id: String(effort.id),
        name: String(effort.name ?? effort.id),
        ...(effort.description === undefined ? {} : { description: String(effort.description) }),
      })),
      ...(info?.reasoning?.defaultEffort === undefined ? {} : { defaultEffort: String(info.reasoning.defaultEffort) }),
    }
  }

  private async permissionCatalog(): Promise<any> {
    const presets = this.service('permissionPresets')
    if (presets === undefined || typeof presets.catalog !== 'function') {
      throw new Error('permission/catalog needs the permissionPresets service in this profile')
    }
    const catalog = presets.catalog()
    return {
      options: (catalog?.options ?? []).map((option: any) => ({
        value: String(option.value),
        name: String(option.name ?? option.value),
        ...(typeof option.description === 'string' && option.description.length > 0 ? { description: option.description } : {}),
      })),
      ...(catalog?.defaultPreset === undefined ? {} : { defaultPreset: String(catalog.defaultPreset) }),
    }
  }

  /**
   * Switch one session's permission preset (`{ sessionId, preset }`).
   *
   * The decision and the switch live in ./permission.ts (pure, tested with a fake service):
   * the request is validated, the service and the preset are checked before a session is
   * provisioned, then the service's own `set(session, preset)` appends the durable
   * `permission/preset` event and moves the sandbox-mode and approval-policy knobs — the
   * same path the `/permission` slash command takes, reachable before the first prompt (a
   * headless `dst exec --permission <preset>`).
   */
  private async setPermission(params: any): Promise<any> {
    const request = resolveSetPermissionRequest(params)
    return await setSessionPermission(
      this.service('permissionPresets'),
      request,
      async () => (await this.ensureRecord(request.sessionId)).handle.agent.session,
    )
  }

  private async presetList(params: any): Promise<any> {
    const presets = this.service('agentPresets')
    if (presets === undefined) return { presets: [] }
    const defaultId = typeof presets.defaultId === 'string' && presets.defaultId.length > 0 ? String(presets.defaultId) : undefined
    const roster = typeof presets.remoteExportList === 'function'
      ? await presets.remoteExportList()
      : { presets: typeof presets.list === 'function' ? await presets.list() : [] }
    const entries: Array<{ id: string; isDefault: boolean; name?: string; description?: string; broken?: string }> = []
    for (const raw of Array.isArray(roster?.presets) ? roster.presets : []) {
      const id = typeof raw?.id === 'string' ? raw.id : ''
      if (id.length === 0) continue
      entries.push({
        id,
        isDefault: raw?.isDefault === true || (typeof raw?.isDefault !== 'boolean' && defaultId === id),
        ...(typeof raw?.name === 'string' && raw.name.length > 0 ? { name: raw.name } : {}),
        ...(typeof raw?.description === 'string' && raw.description.length > 0 ? { description: raw.description } : {}),
        ...(typeof raw?.broken === 'string' && raw.broken.length > 0 ? { broken: raw.broken } : {}),
      })
    }
    let current: string | undefined
    const sessionId = params?.sessionId
    if (typeof sessionId === 'string' && sessionId.length > 0) {
      const record = this.sessionsMap().get(sessionId)
      if (record !== undefined && typeof presets.presetForSession === 'function') {
        try {
          const recorded = presets.presetForSession(record.handle.agent.session)
          if (typeof recorded === 'string' && recorded.length > 0) current = recorded
        } catch { /* session without a preset projection */ }
      }
    }
    if (current === undefined) current = defaultId
    return {
      presets: entries,
      ...(defaultId === undefined ? {} : { defaultId }),
      ...(current === undefined ? {} : { current }),
    }
  }

  private async presetSelect(params: any): Promise<any> {
    const sessionId = params?.sessionId
    const preset = params?.preset
    if (typeof sessionId !== 'string' || sessionId.length === 0) throw new TypeError('sessionId must be a non-empty string')
    if (typeof preset !== 'string' || preset.length === 0) throw new TypeError('preset must be a non-empty string')
    const presets = this.service('agentPresets')
    if (presets === undefined || typeof presets.select !== 'function') throw new Error('this profile has no agent presets')
    const record = await this.ensureRecord(sessionId)
    try {
      const committed = await presets.select(record.handle.agent, preset)
      return { preset: typeof committed === 'string' && committed.length > 0 ? committed : preset }
    } catch (error: any) {
      const code = error?.code ?? error?.data?.code
      const message = error instanceof Error ? error.message : String(error)
      if (code === 'agent-preset/locked' || /already started/i.test(message)) {
        throw new Error('session already started under its current preset — use /new to choose another')
      }
      throw error instanceof Error ? error : new Error(message)
    }
  }

  private async sessionHistory(params: any): Promise<any> {
    const persistence = this.service('sessionPersistence')
    if (persistence === undefined || typeof persistence.open !== 'function') {
      throw new Error('session/history needs the sessionPersistence service in this profile')
    }
    // The paging itself lives in ./history.ts (pure, tested with a fake persistence):
    // a page is a window over the log plus the total, so a client can walk the whole
    // session instead of taking one slice from the end. The cache keeps a log the
    // jsonl store had to be read whole for, so a resume walk reads it once.
    return await readSessionHistory(persistence, params ?? {}, historyLogCache)
  }

  private async forkSession(params: any): Promise<any> {
    const sessionData = this.service('sessionData')
    if (sessionData === undefined || typeof sessionData.open !== 'function') {
      throw new Error('session/fork needs the sessionData service in this profile')
    }
    // The fork itself lives in ./fork.ts (pure, tested with a fake sessionData): a
    // stored session is opened for reading, forked into a seeded child through
    // storage, optionally titled, and the child's write handle is released so the
    // TUI can `session/resume` the new id.
    return await forkStoredSession(sessionData, params ?? {})
  }
}

export const name = 'dsh-tui-bridge'
export const inject = ['agents']

export function apply(ctx: any, config: any = {}): void {
  const transport = new JsonRpcLineTransport(process.stdin, process.stdout)
  const server = new BridgeServer(ctx, transport, {
    maxTokensAsSuccess: false,
    startupWaitMs: Number(config?.startupWaitMs ?? 0),
  })
  // Deduplicate watcher reloads after a mutation: an applied RPC always announces its
  // fresh snapshot, while an external config reload only announces a real change.
  let lastCapabilitiesSignature: string | undefined
  server.setCapabilitiesNotifier((force = false) => {
    const payload = capabilitiesChangedPayload(ctx)
    const signature = JSON.stringify({
      methods: payload.methods ?? [],
      profile: payload.profile ?? null,
      nativeCommands: payload.nativeCommands ?? null,
      notifications: payload.notifications ?? [],
    })
    if (force !== true && signature === lastCapabilitiesSignature) return
    lastCapabilitiesSignature = signature
    try { transport.notify(BRIDGE_CAPABILITIES_CHANGED_NOTIFICATION, payload) } catch { /* transport closed */ }
  })
  try { ctx.provide?.('sdkSessionActivation', { ready: true }) } catch { /* already provided */ }

  const root = CordisContext !== undefined ? ctx[CordisContext.root] : undefined
  const rootFiber = root?.fiber ?? ctx.root?.fiber
  let exitTask: Promise<void> | undefined
  const disposeAndExit = (): Promise<void> => {
    exitTask ??= (async () => {
      try { transport.flush?.() } catch { /* best effort */ }
      if (rootFiber !== undefined) {
        await Promise.allSettled([Promise.resolve().then(() => rootFiber.dispose())])
      }
      process.exit(0)
    })()
    return exitTask
  }

  // The optional progress streams (the Flare provider's and the subagent runner's) are
  // wired through one idempotent helper so a service that mounts *after* this plugin is
  // still subscribed — see `./streams.ts`.
  const optionalStreams = createOptionalStreams({
    ctx,
    serviceOf,
    notify: (method, payload) => {
      try { transport.notify(method, payload) } catch { /* transport closed */ }
    },
  })
  const wireOptionalStreams = (): void => { optionalStreams.wire() }
  wireOptionalStreams()
  let detachServiceListener: (() => void) | undefined
  let detachConfigReloadListener: (() => void) | undefined
  if (typeof ctx.on === 'function') {
    const onService = (): void => { wireOptionalStreams() }
    const onConfigReload = (): void => {
      // A mutation's own reconcile reload is announced once the RPC settles (when it
      // applied); only an external CLI/hand-edit reload needs the listener's notice.
      if (!server.isMutatingPlugins()) server.emitCapabilitiesChanged()
    }
    try {
      const dispose = ctx.on('internal/service', onService)
      detachServiceListener = typeof dispose === 'function'
        ? () => { try { dispose() } catch { /* already detached */ } }
        : () => { try { ctx.off?.('internal/service', onService) } catch { /* already detached */ } }
    } catch { /* this Cordis build has no internal/service event */ }
    try {
      const dispose = ctx.on('app-boot/config-reload', onConfigReload)
      detachConfigReloadListener = typeof dispose === 'function'
        ? () => { try { dispose() } catch { /* already detached */ } }
        : () => { try { ctx.off?.('app-boot/config-reload', onConfigReload) } catch { /* already detached */ } }
    } catch { /* this Cordis build has no app-boot/config-reload event */ }
  }
  ctx.effect(() => () => {
    detachServiceListener?.()
    detachServiceListener = undefined
    detachConfigReloadListener?.()
    detachConfigReloadListener = undefined
    server.setCapabilitiesNotifier(undefined)
    optionalStreams.dispose()
  }, 'dsh-tui.optional-streams')

  transport.onRequest(async (method: string, params: any) => {
    if (method === 'initialize') {
      const loader = ctx.get?.('loader')
      if (loader !== undefined && typeof loader.await === 'function') await loader.await()
      // The loader has settled the whole composition by now: every optional service is
      // mounted, so subscribe to whatever the synchronous pass at apply time missed
      // (before `handleRequest` reads the same services for the capability advertisement).
      wireOptionalStreams()
    }
    const result = await server.handleRequest(method, params)
    if (method === 'shutdown') setImmediate(() => { void disposeAndExit() })
    return result
  })

  // Live token deltas: wrap the llm/stream waterfall and relay chunks for this connection's sessions.
  const tap = (options: any, next: () => AsyncIterable<any>): AsyncIterable<any> => {
    const sessionId = options?.sessionId
    if (typeof sessionId !== 'string' || sessionId.length === 0) return next()
    return (async function* () {
      for await (const chunk of next()) {
        try { transport.notify(BRIDGE_STREAM_NOTIFICATION, { sessionId, chunk }) } catch { /* transport closed */ }
        yield chunk
      }
    })()
  }
  ctx.on('llm/stream', tap)

  // The optional progress streams above are attached by `optionalStreams` (one teardown
  // covers them): the Flare provider's `dsh-tui/worker-progress` / `dsh-tui/trunk-progress`
  // when `flare` is mounted, and `dsh-tui/subagent-progress` when `subagents` is.

  ctx.effect(() => {
    transport.start()
    return async () => {
      await server.shutdown()
      transport.close()
    }
  }, 'dsh-tui.serve')
}
