/**
 * Shared test fixtures.
 *
 * The test suite used to carry its own copy of the same three builders in every file
 * that needed them — a `SessionState` skeleton (`stateWith`), a profile host
 * (`fakeHost`) and a fake bridge connection (`fakeConnection`). They had drifted
 * apart (different session ids, profiles, routes, capability lists), so the shared
 * shapes live here once and each file supplies only the defaults it actually cares
 * about.
 *
 * Nothing here reaches production code: every builder returns a plain value, so a
 * test can destructure what it needs and mutate the returned objects as before.
 */

import type { Connection, ConnectionExit } from '../../src/dsh/connection.js'
import { flareProfile } from '../../src/profiles/flare/index.js'
import type { ProfileNotificationHost } from '../../src/profiles/types.js'
import type { Item, SessionState } from '../../src/ui/controller.js'

/**
 * A complete `SessionState` skeleton: the Flare-profile defaults most renderer
 * tests want (session `s`, profile/dshProfile `flare`, the local Flare route, idle,
 * no bridge methods, no items). Anything the test cares about is passed as `extra`.
 */
export function makeSessionState(extra: Partial<SessionState> = {}): SessionState {
  return {
    sessionId: 's',
    profile: 'flare',
    dshProfile: 'flare',
    cwd: '/tmp',
    title: '',
    route: { provider: 'flare', model: 'local-model' },
    status: 'idle',
    inFlight: false,
    switching: false,
    items: [],
    live: { reasoning: '', text: '', tools: {} },
    hint: '',
    thinking: 'titles',
    bridgeMethods: [],
    stepChars: 0,
    streamChars: 0,
    stopping: false,
    profileExtension: flareProfile,
    ...extra,
  }
}

/**
 * `stateWith` for a file with its own profile defaults — a one-line wrapper so the
 * call sites keep reading `stateWith({ ... })` while the object shape stays here.
 */
export function sessionStateFactory(
  defaults: Partial<SessionState>,
): (extra?: Partial<SessionState>) => SessionState {
  return (extra: Partial<SessionState> = {}): SessionState => makeSessionState({ ...defaults, ...extra })
}

/**
 * The shared `stateWith`: either `stateWith(extra)` on the default state or
 * `stateWith(items, extra)` when the test starts from a transcript.
 */
export function stateWith(extra?: Partial<SessionState>): SessionState
export function stateWith(items: Item[], extra?: Partial<SessionState>): SessionState
export function stateWith(
  itemsOrExtra: Item[] | Partial<SessionState> = {},
  extra: Partial<SessionState> = {},
): SessionState {
  if (Array.isArray(itemsOrExtra)) return makeSessionState({ items: itemsOrExtra, ...extra })
  return makeSessionState({ ...itemsOrExtra, ...extra })
}

/** `stateWith(items, extra)` by name, for tests that want the transcript form explicit. */
export function stateWithItems(items: Item[], extra: Partial<SessionState> = {}): SessionState {
  return makeSessionState({ items, ...extra })
}

export interface FakeNotice {
  text: string
  style?: string
}

export interface FakeProfileHost {
  host: ProfileNotificationHost
  /** Every `host.addNotice(text, style)` call, in order. */
  notices: FakeNotice[]
  /** Every `host.set(patch)` call, in order. */
  patches: Array<Partial<SessionState>>
  /** The state after the recorded patches. */
  snapshot: () => SessionState
}

export interface ProfileHostOptions {
  /** Item-id allocator for `host.nextItemId` (default: a counter starting at 100). */
  nextItemId?: () => number
}

/**
 * A profile notification host for the profile hooks (`onNotification`,
 * `onSessionEvent`, …): records notices and patches, keeps the state it mutates and
 * hands out ids from a counter that starts at 100 (clear of the small ids tests use
 * in their own transcripts).
 */
export function makeProfileHost(state: SessionState, options: ProfileHostOptions = {}): FakeProfileHost {
  let current = state
  const notices: FakeNotice[] = []
  const patches: Array<Partial<SessionState>> = []
  let id = 100
  const nextItemId = options.nextItemId ?? ((): number => id++)
  const host: ProfileNotificationHost = {
    get state() { return current },
    set(patch) { patches.push(patch); current = { ...current, ...patch } },
    addNotice(text, style) { notices.push({ text, ...(style === undefined ? {} : { style }) }) },
    append() { /* not needed here */ },
    nextItemId,
    request: async () => ({}),
  }
  return { host, notices, patches, snapshot: () => current }
}

/** The bridge verbs a Flare-profile fake connection advertises by default. */
export const FLARE_BRIDGE_METHODS: readonly string[] = [
  'session/cancel', 'session/close', 'session/list', 'session/set-config', 'session/history',
  'llm/catalog', 'llm/model', 'permission/catalog', 'flare/btw',
]

export interface FakeConnectionOptions {
  /** Capability methods the bridge advertises (`capabilities.dshTui.methods`). */
  methods?: readonly string[]
  /** Overrides merged over the default profile (Flare profile, `/tmp`, its `API_KEY`). */
  profile?: Partial<Connection['profile']>
  /** Overrides merged over the default overlay summary. */
  overlaySummary?: Partial<Connection['overlaySummary']>
}

export interface FakeConnection {
  connection: Connection
  notify: (method: string, params: unknown) => void
  request: (method: string, params: unknown) => Promise<unknown>
  answer: (params: unknown) => Promise<unknown>
  calls: Array<[string, unknown]>
  stderrLines: string[]
  exit: (info: ConnectionExit) => void
}

/**
 * A fake bridge connection for `SessionController` tests: a Flare-profile connection,
 * the advertised capability methods, a recording `request`, notification/request
 * dispatch hooks, a stderr ring and an exit hook.
 *
 * `handlers` answers `client.request(method, params)` per method; anything without a
 * handler resolves `{}` (and is still recorded in `calls`).
 */
export function makeFakeConnection(
  handlers: Record<string, (params: any) => unknown> = {},
  options: FakeConnectionOptions = {},
): FakeConnection {
  let onNotification: (method: string, params: unknown) => void = () => {}
  let onRequest: (method: string, params: unknown) => Promise<unknown> = async () => ({})
  let exitHandler: ((exit: ConnectionExit) => void) | undefined
  const calls: Array<[string, unknown]> = []
  const stderrLines: string[] = []
  const profile = {
    name: 'flare', dshProfile: 'flare', cwd: '/tmp', dshHome: '/tmp/.dsh', patches: [],
    env: { API_KEY: 'sk-secret-12345678' },
    ...options.profile,
  }
  const overlaySummary = {
    disabled: ['headless-runner (@deepseek-ai/dsh-headless)'],
    inserted: ['sdk-app-startup', 'dsh-tui-bridge'],
    overridden: [], ignoredOverrides: [],
    ...options.overlaySummary,
  }
  const connection = {
    profile,
    route: { provider: 'flare', model: 'local-model' },
    // A Flare-profile bridge: the advertised `flare/*` verb is what resolves the Flare
    // profile extension (`src/profiles/resolve.ts`), and the worker/trunk progress
    // notifications are handled by that profile. `flare/btw-cancel` and
    // `flare/allow-session` stay unadvertised by default so the fallback paths remain
    // covered.
    capabilities: { dshTui: { version: 1, methods: [...(options.methods ?? FLARE_BRIDGE_METHODS)] } },
    serverInfo: { name: 'deepseek-harness-sdk-runtime', version: '9.9.9' },
    dshVersion: '9.9.9',
    overlaySummary,
    stderrLines,
    diagnostics: () => stderrLines,
    close: async () => { /* nothing to shut down in a fake */ },
    onExit(handler: (exit: ConnectionExit) => void) { exitHandler = handler },
    client: {
      onNotification(handler: (method: string, params: unknown) => void) { onNotification = handler },
      onRequest(handler: (method: string, params: unknown) => Promise<unknown>) { onRequest = handler },
      request(method: string, params: unknown, options?: { signal?: AbortSignal }) {
        calls.push([method, params])
        const handler = handlers[method]
        const result = Promise.resolve(handler === undefined ? {} : handler(params))
        // Mirror `JsonRpcClient.request`: a caller signal rejects the pending request on abort
        // instead of leaving a never-settling handler pinned (v0.6.4 M05).
        const signal = options?.signal
        if (signal === undefined) return result
        if (signal.aborted) return Promise.reject(new Error('aborted'))
        return new Promise<unknown>((resolve, reject) => {
          const onAbort = (): void => { reject(new Error('aborted')) }
          signal.addEventListener('abort', onAbort, { once: true })
          result.then(
            (value) => { signal.removeEventListener('abort', onAbort); resolve(value) },
            (error: unknown) => { signal.removeEventListener('abort', onAbort); reject(error) },
          )
        })
      },
    },
  } as unknown as Connection
  return {
    connection,
    notify: (method, params) => onNotification(method, params),
    request: (method, params) => onRequest(method, params),
    // Same call shape the tests used before: `answer(params)` reaches the registered
    // server-request handler directly (its first parameter carries the payload).
    answer: params => onRequest(params as unknown as string, undefined),
    calls,
    stderrLines,
    exit: (info: ConnectionExit) => exitHandler?.(info),
  }
}
