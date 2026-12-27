import { readFileSync } from 'node:fs'
import { describe, expect, it, vi } from 'vitest'
import {
  cancelBtw,
  clearFlareSessionState,
  discoverServers,
  FLARE_METHODS,
  flareRequest,
  interruptTool,
  isFlareMethod,
  parseCompactionThreshold,
  parseFlareAnswerFormat,
  runBtw,
  setAnswerFormat,
  setCompactionThreshold,
  setEndpoint,
  steerActiveFlareWorkers,
  subscribeTrunkProgress,
  subscribeWorkerProgress,
  type FlareBridgeHost,
} from '../src/bridge/flare.js'

/** A host whose `flare` service is a stub, with the bridge's usual session errors. */
function host(flare: any, sessions: Record<string, any> = { s1: { agent: { session: { id: 's1' } } } }): FlareBridgeHost {
  return {
    flare: () => flare,
    agentFor: (sessionId: unknown) => {
      if (typeof sessionId !== 'string' || sessionId.length === 0) throw new TypeError('sessionId must be a non-empty string')
      const record = sessions[sessionId]
      if (record === undefined) throw new Error(`unknown session ${sessionId}`)
      return record.agent
    },
    hasSession: (sessionId: string) => sessions[sessionId] !== undefined,
  }
}

/**
 * A host that lazily provisions the session record, the way the real bridge server does
 * (`getOrCreateSession`): an empty session map still yields a live agent for a fresh id.
 */
function lazyHost(flare: any): FlareBridgeHost {
  const sessions: Record<string, any> = {}
  return {
    flare: () => flare,
    agentFor: async (sessionId: unknown) => {
      if (typeof sessionId !== 'string' || sessionId.length === 0) throw new TypeError('sessionId must be a non-empty string')
      sessions[sessionId] ??= { agent: { session: { id: sessionId } } }
      return sessions[sessionId].agent
    },
    hasSession: (sessionId: string) => sessions[sessionId] !== undefined,
  }
}

describe('the flare/* bridge verbs (extracted to src/bridge/flare.ts)', () => {
  it('routes only the three Flare verbs', async () => {
    expect([...FLARE_METHODS]).toEqual([
      'flare/allow-session',
      'flare/btw',
      'flare/btw-cancel',
      'flare/discover-servers',
      'flare/interrupt-tool',
      'flare/set-answer-format',
      'flare/set-compaction-threshold',
      'flare/set-endpoint',
    ])
    expect(isFlareMethod('flare/btw')).toBe(true)
    expect(isFlareMethod('flare/discover-servers')).toBe(true)
    expect(isFlareMethod('flare/interrupt-tool')).toBe(true)
    expect(isFlareMethod('flare/set-answer-format')).toBe(true)
    expect(isFlareMethod('flare/set-compaction-threshold')).toBe(true)
    expect(isFlareMethod('flare/set-endpoint')).toBe(true)
    expect(isFlareMethod('session/fork')).toBe(false)
    expect(isFlareMethod('flare/other')).toBe(false)
    await expect(flareRequest(host({}), 'flare/unknown', {})).rejects.toThrow('unhandled flare method flare/unknown')
  })

  it('validates sessionId, question, and provider before provisioning or looking up a session', async () => {
    // Bad ids fail first, even when no Flare provider is mounted.
    await expect(flareRequest(host(undefined), 'flare/allow-session', { sessionId: '' }))
      .rejects.toThrow('sessionId must be a non-empty string')
    await expect(flareRequest(host(undefined), 'flare/btw', { sessionId: '', question: 'x' }))
      .rejects.toThrow('sessionId must be a non-empty string')
    // On a non-lazy host with a Flare provider, a missing session still surfaces `unknown session`.
    const withFlare = host({ allowSession: () => {}, runBtw: async () => ({ output: '' }) })
    await expect(flareRequest(withFlare, 'flare/allow-session', { sessionId: 'nope' }))
      .rejects.toThrow('unknown session nope')
    await expect(flareRequest(withFlare, 'flare/btw', { sessionId: 'nope', question: 'x' }))
      .rejects.toThrow('unknown session nope')
  })

  it('does not lazily provision a session on invalid questions or non-Flare profiles', async () => {
    const noFlare = lazyHost(undefined)
    await expect(flareRequest(noFlare, 'flare/allow-session', { sessionId: 'no-flare-1' }))
      .rejects.toThrow('flare/allow-session needs the flare provider in this profile')
    await expect(flareRequest(noFlare, 'flare/btw', { sessionId: 'no-flare-2', question: 'why?' }))
      .rejects.toThrow('flare/btw needs the flare provider and flare-agent in this profile')
    expect(noFlare.hasSession('no-flare-1')).toBe(false)
    expect(noFlare.hasSession('no-flare-2')).toBe(false)

    const withFlare = lazyHost({ runBtw: vi.fn(async () => ({ output: 'ok' })) })
    await expect(flareRequest(withFlare, 'flare/btw', { sessionId: 'empty-q', question: '   ' }))
      .rejects.toThrow('flare/btw requires a non-empty question')
    expect(withFlare.hasSession('empty-q')).toBe(false)
  })

  it('awaits a lazily provisioned session so a fresh idle session can /btw and /allow', async () => {
    // A fresh TUI session has no bridge record until its first prompt; the host creates
    // it on demand, so neither verb may treat the missing record as fatal.
    const runBtwSpy = vi.fn(async () => ({ output: 'because' }))
    const allowSessionSpy = vi.fn()
    const h = lazyHost({ runBtw: runBtwSpy, allowSession: allowSessionSpy })
    await expect(flareRequest(h, 'flare/btw', { sessionId: 'fresh-1', question: 'why?' }))
      .resolves.toEqual({ output: 'because' })
    const call = runBtwSpy.mock.calls[0] as unknown as [{ agent: any; question: string }]
    expect(call[0].agent).toEqual({ session: { id: 'fresh-1' } })
    expect(call[0].question).toBe('why?')
    await expect(flareRequest(h, 'flare/allow-session', { sessionId: 'fresh-2' })).resolves.toEqual({})
    expect(allowSessionSpy).toHaveBeenCalledWith('fresh-2')
    // The provisioned record is then held, so a later cancel/reuse sees the session.
    expect(h.hasSession('fresh-1')).toBe(true)
    // An async lookup that rejects still surfaces its own error, not a silent no-op.
    const failing: FlareBridgeHost = {
      flare: () => ({ runBtw: runBtwSpy }),
      agentFor: async () => { throw new Error('unknown session gone') },
      hasSession: () => false,
    }
    await expect(flareRequest(failing, 'flare/btw', { sessionId: 'gone', question: 'why?' }))
      .rejects.toThrow('unknown session gone')
    // Bad ids are still rejected before provisioning is attempted.
    await expect(flareRequest(h, 'flare/btw', { sessionId: '', question: 'why?' }))
      .rejects.toThrow('sessionId must be a non-empty string')
  })

  it('fails loudly, not silently, when the profile has no Flare provider', async () => {
    await expect(flareRequest(host(undefined), 'flare/allow-session', { sessionId: 's1' }))
      .rejects.toThrow('flare/allow-session needs the flare provider in this profile')
    await expect(flareRequest(host(undefined), 'flare/btw', { sessionId: 's1', question: 'why?' }))
      .rejects.toThrow('flare/btw needs the flare provider and flare-agent in this profile')
    await expect(flareRequest(host(undefined), 'flare/btw-cancel', { sessionId: 's1' }))
      .rejects.toThrow('flare/btw-cancel needs the flare provider and flare-agent in this profile')
  })

  it('validates the question and defaults the call id for /btw', async () => {
    const runBtwSpy = vi.fn(async () => ({ output: 'because' }))
    const h = host({ runBtw: runBtwSpy })
    await expect(runBtw(h, { sessionId: 's1', question: '   ' })).rejects.toThrow('flare/btw requires a non-empty question')
    expect(runBtwSpy).not.toHaveBeenCalled()
    await expect(flareRequest(h, 'flare/btw', { sessionId: 's1', question: '  why?  ' }))
      .resolves.toEqual({ output: 'because' })
    const call = runBtwSpy.mock.calls[0] as unknown as [{ agent: any; question: string; callId: string }]
    expect(call[0].agent).toEqual({ session: { id: 's1' } })
    expect(call[0].question).toBe('why?')
    expect(call[0].callId).toMatch(/^btw-\d+$/)
  })

  it('grants the session and cancels by session id, using an explicit call id when given', async () => {
    const allowSession = vi.fn()
    const cancelBtwSpy = vi.fn(() => ({ cancelled: 2 }))
    const h = host({ allowSession, cancelBtw: cancelBtwSpy })
    await expect(flareRequest(h, 'flare/allow-session', { sessionId: 's1' })).resolves.toEqual({})
    expect(allowSession).toHaveBeenCalledWith('s1')
    await expect(flareRequest(h, 'flare/btw-cancel', { sessionId: 's1' })).resolves.toEqual({ cancelled: 2 })
    expect(cancelBtwSpy).toHaveBeenLastCalledWith({ sessionId: 's1' })
    cancelBtwSpy.mockClear()
    await expect(flareRequest(h, 'flare/btw-cancel', { sessionId: 's1', callId: 'btw-7' }))
      .resolves.toEqual({ cancelled: 2 })
    expect(cancelBtwSpy).toHaveBeenLastCalledWith({ sessionId: 's1', callId: 'btw-7' })
  })

  it('cancels nothing for a session this connection does not hold', async () => {
    const cancelBtwSpy = vi.fn(() => ({ cancelled: 1 }))
    const h = host({ cancelBtw: cancelBtwSpy }, {})
    await expect(cancelBtw(h, { sessionId: 'elsewhere' })).resolves.toEqual({ cancelled: 0 })
    expect(cancelBtwSpy).not.toHaveBeenCalled()
    // The provider is checked before the session lookup, so a profile without the hook
    // gets its own explanation even for a session this connection does not hold.
    await expect(flareRequest(host({}, {}), 'flare/btw-cancel', { sessionId: 'elsewhere' }))
      .rejects.toThrow('flare/btw-cancel needs the flare provider and flare-agent in this profile')
  })

  it('interrupts only active worker tools, preserving the provider-only and sessionless paths', async () => {
    // Bad ids fail first even when no provider is mounted.
    await expect(flareRequest(host(undefined), 'flare/interrupt-tool', { sessionId: '' }))
      .rejects.toThrow('sessionId must be a non-empty string')
    await expect(flareRequest(host(undefined), 'flare/interrupt-tool', { sessionId: 's1' }))
      .rejects.toThrow('flare/interrupt-tool needs the flare provider and flare-agent in this profile')
    await expect(flareRequest(host({}), 'flare/interrupt-tool', { sessionId: 's1' }))
      .rejects.toThrow('flare/interrupt-tool needs the flare provider and flare-agent in this profile')
    // A provider hook without a held session is a clean `interrupted: false` no-op.
    const interruptActiveTool = vi.fn(() => true)
    const sessionless = host({ interruptActiveTool }, {})
    await expect(flareRequest(sessionless, 'flare/interrupt-tool', { sessionId: 'elsewhere' }))
      .resolves.toEqual({ interrupted: false })
    expect(interruptActiveTool).not.toHaveBeenCalled()
    // A held session forwards the id and reports the boolean result only.
    const withSession = host({ interruptActiveTool })
    await expect(flareRequest(withSession, 'flare/interrupt-tool', { sessionId: 's1' }))
      .resolves.toEqual({ interrupted: true })
    expect(interruptActiveTool).toHaveBeenCalledWith('s1')
    const noRunningTool = host({ interruptActiveTool: vi.fn(async () => false) })
    await expect(flareRequest(noRunningTool, 'flare/interrupt-tool', { sessionId: 's1' }))
      .resolves.toEqual({ interrupted: false })
    const weirdReply = host({ interruptActiveTool: vi.fn(() => 'yes') })
    await expect(interruptTool(weirdReply, { sessionId: 's1' })).resolves.toEqual({ interrupted: false })
  })

  it('routes trunk steer text to active Flare workers without breaking non-Flare profiles', () => {
    const steerActiveWorkers = vi.fn(() => 2)
    expect(steerActiveFlareWorkers({ steerActiveWorkers }, 's1', '  focus on tests  ')).toBe(2)
    expect(steerActiveWorkers).toHaveBeenCalledWith('s1', 'focus on tests')
    // Missing provider/hook, bad session ids, blank text and malformed replies all yield 0.
    expect(steerActiveFlareWorkers(undefined, 's1', 'focus')).toBe(0)
    expect(steerActiveFlareWorkers({}, 's1', 'focus')).toBe(0)
    expect(steerActiveFlareWorkers({ steerActiveWorkers }, '', 'focus')).toBe(0)
    expect(steerActiveFlareWorkers({ steerActiveWorkers }, 's1', '   ')).toBe(0)
    expect(steerActiveWorkers).toHaveBeenCalledTimes(1)
    const failing = { steerActiveWorkers: () => { throw new Error('boom') } }
    expect(steerActiveFlareWorkers(failing, 's1', 'focus')).toBe(0)
    for (const reply of [undefined, null, -1, '2', Number.NaN]) {
      expect(steerActiveFlareWorkers({ steerActiveWorkers: () => reply }, 's1', 'focus')).toBe(0)
    }
    expect(steerActiveFlareWorkers({ steerActiveWorkers: () => 1.5 }, 's1', 'focus')).toBe(1)
  })

  it('session/steer still calls the trunk agent.steer and routes the text to Flare workers (source guard)', () => {
    const source = readFileSync(new URL('../src/bridge/plugin.ts', import.meta.url), 'utf8')
    const start = source.indexOf('private async steerSession')
    const end = source.indexOf('\n  /** Resolve a Cordis service', start)
    const body = source.slice(start, end)
    const trunk = body.indexOf('agent.steer(')
    const route = body.indexOf('steerActiveFlareWorkers(')
    expect(trunk).toBeGreaterThan(-1)
    expect(route).toBeGreaterThan(trunk)
    expect(body).toContain('return { steered: true }')
  })

  it('subscribes to the provider hooks and disposes the way the provider asks', () => {
    const stop = vi.fn()
    const onWorkerProgress = vi.fn(() => stop)
    const onTrunkProgress = vi.fn(() => stop)
    expect(subscribeWorkerProgress({ onWorkerProgress }, () => {})).toBe(stop)
    expect(subscribeTrunkProgress({ onTrunkProgress }, () => {})).toBe(stop)
    // No provider / no hook: a no-op disposer, never a throw.
    const noop = subscribeWorkerProgress(undefined, () => {})
    expect(() => noop()).not.toThrow()
    const nonFunction = subscribeWorkerProgress({ onWorkerProgress: () => 'nope' }, () => {})
    expect(() => nonFunction()).not.toThrow()
    expect(subscribeTrunkProgress({}, () => {})).toBeTypeOf('function')
  })
})

describe('flare/discover-servers and flare/set-endpoint (Wave 1B endpoint discovery)', () => {
  /** A host that must never be asked for a session: both verbs work before the first prompt. */
  function sessionlessHost(flare: any): FlareBridgeHost {
    return {
      flare: () => flare,
      agentFor: () => { throw new Error('sessionless verb must not provision a session') },
      hasSession: () => false,
    }
  }

  it('discovers servers with no session, forwarding cleaned saved urls and a timeout', async () => {
    const discoverServersSpy = vi.fn(async () => ({
      currentUrl: 'http://127.0.0.1:8001',
      servers: [{ url: 'http://127.0.0.1:8001', reachable: true, current: true }],
    }))
    const h = sessionlessHost({ discoverServers: discoverServersSpy })
    await expect(flareRequest(h, 'flare/discover-servers', {
      saved: [{ url: ' http://box.local:8001 ', name: 'box' }, { url: '   ' }, { name: 'no-url' }],
      timeoutMs: 250,
    })).resolves.toEqual({
      currentUrl: 'http://127.0.0.1:8001',
      configuredBaseUrl: '',
      servers: [{ url: 'http://127.0.0.1:8001', reachable: true, current: true }],
    })
    expect(discoverServersSpy).toHaveBeenCalledWith({
      saved: [{ url: 'http://box.local:8001', name: 'box' }],
      timeoutMs: 250,
    })
    // Nothing to forward: the provider is called with no overrides at all.
    discoverServersSpy.mockClear()
    await expect(discoverServers(h, { saved: 'nope', timeoutMs: -1 })).resolves.toEqual({
      currentUrl: 'http://127.0.0.1:8001',
      configuredBaseUrl: '',
      servers: [{ url: 'http://127.0.0.1:8001', reachable: true, current: true }],
    })
    expect(discoverServersSpy).toHaveBeenCalledWith({})
  })

  it('reports an empty discovery result instead of throwing on a malformed provider reply', async () => {
    const h = host({ discoverServers: async () => undefined })
    await expect(flareRequest(h, 'flare/discover-servers', {}))
      .resolves.toEqual({ currentUrl: '', configuredBaseUrl: '', servers: [] })
  })

  it('carries the configured endpoint so the TUI can skip credential confirmation for it', async () => {
    // The provider reports the configured (`llm-flare.baseURL`) endpoint with the result.
    const reported = host({
      discoverServers: async () => ({
        currentUrl: 'http://10.0.0.5:8001',
        configuredBaseUrl: 'http://127.0.0.1:8001',
        servers: [{ url: 'http://10.0.0.5:8001', source: 'mdns' }],
      }),
    })
    await expect(flareRequest(reported, 'flare/discover-servers', {})).resolves.toEqual({
      currentUrl: 'http://10.0.0.5:8001',
      configuredBaseUrl: 'http://127.0.0.1:8001',
      servers: [{ url: 'http://10.0.0.5:8001', source: 'mdns' }],
    })
    // An older provider that omits it falls back to the service's own getter.
    const viaGetter = host({
      configuredBaseURL: 'http://127.0.0.1:8001',
      discoverServers: async () => ({ currentUrl: 'http://127.0.0.1:8001', servers: [] }),
    })
    await expect(flareRequest(viaGetter, 'flare/discover-servers', {})).resolves.toEqual({
      currentUrl: 'http://127.0.0.1:8001',
      configuredBaseUrl: 'http://127.0.0.1:8001',
      servers: [],
    })
  })

  it('fails loudly for discovery and switching when the profile has no Flare provider or hook', async () => {
    await expect(flareRequest(host(undefined), 'flare/discover-servers', {}))
      .rejects.toThrow('flare/discover-servers needs the flare provider in this profile')
    await expect(flareRequest(host({}), 'flare/discover-servers', {}))
      .rejects.toThrow('flare/discover-servers needs the flare provider in this profile')
    await expect(flareRequest(host(undefined), 'flare/set-endpoint', { url: 'http://x:1' }))
      .rejects.toThrow('flare/set-endpoint needs the flare provider in this profile')
    await expect(flareRequest(host({}), 'flare/set-endpoint', { url: 'http://x:1' }))
      .rejects.toThrow('flare/set-endpoint needs the flare provider in this profile')
  })

  it('switches the endpoint with no session and summarises the new server capabilities', async () => {
    const setEndpointSpy = vi.fn(async () => ({
      url: 'http://127.0.0.1:8002',
      capabilities: {
        model_id: 'flare-1',
        served_names: ['flare-1', 'flare-1-mini'],
        max_model_len: 65536,
        max_concurrency: 4,
        supports_vision: true,
      },
    }))
    const h = sessionlessHost({ setEndpoint: setEndpointSpy })
    await expect(flareRequest(h, 'flare/set-endpoint', { url: '  http://127.0.0.1:8002  ' })).resolves.toEqual({
      url: 'http://127.0.0.1:8002',
      modelId: 'flare-1',
      servedNames: ['flare-1', 'flare-1-mini'],
      maxModelLen: 65536,
      maxConcurrency: 4,
      supportsVision: true,
    })
    expect(setEndpointSpy).toHaveBeenCalledWith('http://127.0.0.1:8002')
  })

  it('validates the endpoint url before touching the provider and tolerates a bare provider reply', async () => {
    const setEndpointSpy = vi.fn()
    await expect(flareRequest(host({ setEndpoint: setEndpointSpy }), 'flare/set-endpoint', { url: '   ' }))
      .rejects.toThrow('flare/set-endpoint requires a non-empty url')
    await expect(flareRequest(host(undefined), 'flare/set-endpoint', {}))
      .rejects.toThrow('flare/set-endpoint requires a non-empty url')
    expect(setEndpointSpy).not.toHaveBeenCalled()
    // A provider that commits without echoing a url or capabilities still yields a usable summary.
    const plain = host({ setEndpoint: async () => ({}) })
    await expect(setEndpoint(plain, { url: 'http://127.0.0.1:8003' })).resolves.toEqual({
      url: 'http://127.0.0.1:8003',
      modelId: '',
      servedNames: [],
      maxModelLen: 0,
      maxConcurrency: 0,
      supportsVision: false,
    })
  })

  it('forwards the caller\'s switch sequence so a superseded probe can be aborted (M2)', async () => {
    const setEndpointSpy = vi.fn(async () => ({
      url: 'http://127.0.0.1:8002',
      capabilities: { model_id: 'flare-1', served_names: ['flare-1'], max_model_len: 65536, max_concurrency: 4 },
    }))
    const h = sessionlessHost({ setEndpoint: setEndpointSpy })
    await expect(flareRequest(h, 'flare/set-endpoint', { url: 'http://127.0.0.1:8002', sequence: 3 }))
      .resolves.toMatchObject({ url: 'http://127.0.0.1:8002', modelId: 'flare-1' })
    expect(setEndpointSpy).toHaveBeenCalledWith('http://127.0.0.1:8002', undefined, 3)
    // A request without a sequence keeps the plain one-argument provider call.
    setEndpointSpy.mockClear()
    await flareRequest(h, 'flare/set-endpoint', { url: 'http://127.0.0.1:8002' })
    expect(setEndpointSpy).toHaveBeenCalledWith('http://127.0.0.1:8002')
    // A non-numeric sequence is ignored rather than forwarded as garbage.
    setEndpointSpy.mockClear()
    await flareRequest(h, 'flare/set-endpoint', { url: 'http://127.0.0.1:8002', sequence: 'soon' })
    expect(setEndpointSpy).toHaveBeenCalledWith('http://127.0.0.1:8002')
  })
})

describe('flare/set-answer-format (Wave 4B native structured outputs)', () => {
  function sessionlessHost(flare: any): FlareBridgeHost {
    return {
      flare: () => flare,
      agentFor: () => { throw new Error('sessionless verb must not provision a session') },
      hasSession: () => false,
    }
  }

  it('validates the format payload at the bridge boundary', () => {
    expect(parseFlareAnswerFormat({ kind: 'none' })).toEqual({ kind: 'none' })
    expect(parseFlareAnswerFormat({ kind: 'json_object' })).toEqual({ kind: 'json_object' })
    const schema = '{"type":"object","properties":{"ok":{"type":"boolean"}},"required":["ok"]}'
    expect(parseFlareAnswerFormat({ kind: 'json_schema', schema })).toEqual({ kind: 'json_schema', schema })
    expect(parseFlareAnswerFormat({ kind: 'lark', grammar: 'start: "ok"\n' })).toEqual({ kind: 'lark', grammar: 'start: "ok"\n' })

    // Non-object shapes and unknown kinds.
    for (const bad of [undefined, null, 'json_object', [], 7]) {
      expect(() => parseFlareAnswerFormat(bad)).toThrow(TypeError)
    }
    expect(() => parseFlareAnswerFormat({ kind: 'yaml' })).toThrow('unknown answer format kind "yaml"')
    expect(() => parseFlareAnswerFormat({})).toThrow('unknown answer format kind')
    // Extra keys are refused on every kind.
    expect(() => parseFlareAnswerFormat({ kind: 'none', schema: '{}' })).toThrow('carries no field other than kind')
    expect(() => parseFlareAnswerFormat({ kind: 'json_object', grammar: 'x' })).toThrow('carries no field other than kind')
    expect(() => parseFlareAnswerFormat({ kind: 'json_schema', schema: '{}', extra: 1 })).toThrow('carries only kind and schema')
    expect(() => parseFlareAnswerFormat({ kind: 'lark', grammar: 'x', extra: 1 })).toThrow('carries only kind and grammar')
    // A schema must be a non-empty JSON object; a grammar a non-empty string.
    expect(() => parseFlareAnswerFormat({ kind: 'json_schema' })).toThrow('requires a non-empty schema string')
    expect(() => parseFlareAnswerFormat({ kind: 'json_schema', schema: '   ' })).toThrow('requires a non-empty schema string')
    expect(() => parseFlareAnswerFormat({ kind: 'json_schema', schema: 42 })).toThrow('requires a non-empty schema string')
    expect(() => parseFlareAnswerFormat({ kind: 'json_schema', schema: '{oops' })).toThrow('must be valid JSON')
    expect(() => parseFlareAnswerFormat({ kind: 'json_schema', schema: '[]' })).toThrow('must be a JSON object')
    expect(() => parseFlareAnswerFormat({ kind: 'json_schema', schema: '"text"' })).toThrow('must be a JSON object')
    expect(() => parseFlareAnswerFormat({ kind: 'lark' })).toThrow('requires a non-empty grammar string')
    expect(() => parseFlareAnswerFormat({ kind: 'lark', grammar: ' ' })).toThrow('requires a non-empty grammar string')
    // Schema and grammar payloads are capped at 256 KiB UTF-8 (kahawai audit M4).
    const limit = 256 * 1024
    expect(() => parseFlareAnswerFormat({ kind: 'lark', grammar: 'g'.repeat(limit + 1) }))
      .toThrow(`format "lark" grammar exceeds ${limit} bytes`)
    expect(() => parseFlareAnswerFormat({
      kind: 'json_schema', schema: `{"type":"object","description":"${'s'.repeat(limit)}"}`,
    })).toThrow(`format "json_schema" schema exceeds ${limit} bytes`)
    // Multi-byte content is measured in UTF-8 bytes, not characters.
    expect(() => parseFlareAnswerFormat({ kind: 'lark', grammar: 'é'.repeat(limit / 2 + 1) }))
      .toThrow(`format "lark" grammar exceeds ${limit} bytes`)
    // Exactly at the ceiling still passes.
    expect(parseFlareAnswerFormat({ kind: 'lark', grammar: 'g'.repeat(limit) }))
      .toEqual({ kind: 'lark', grammar: 'g'.repeat(limit) })
  })

  it('applies the format to the provider without provisioning a session', async () => {
    const setAnswerFormatSpy = vi.fn((sessionId, format) => format)
    const h = sessionlessHost({ setAnswerFormat: setAnswerFormatSpy })
    const schema = '{"type":"object"}'
    await expect(flareRequest(h, 'flare/set-answer-format', {
      sessionId: 'sess-1', format: { kind: 'json_schema', schema },
    })).resolves.toEqual({ format: { kind: 'json_schema', schema } })
    expect(setAnswerFormatSpy).toHaveBeenCalledWith('sess-1', { kind: 'json_schema', schema })

    // Clearing is the `none` kind.
    setAnswerFormatSpy.mockClear()
    await expect(setAnswerFormat(h, { sessionId: 'sess-1', format: { kind: 'none' } }))
      .resolves.toEqual({ format: { kind: 'none' } })
    expect(setAnswerFormatSpy).toHaveBeenCalledWith('sess-1', { kind: 'none' })

    // A provider whose return value is not an echo still answers with the applied format.
    const bare = sessionlessHost({ setAnswerFormat: () => undefined })
    await expect(setAnswerFormat(bare, { sessionId: 'sess-2', format: { kind: 'json_object' } }))
      .resolves.toEqual({ format: { kind: 'json_object' } })
  })

  it('rejects bad requests before touching the provider', async () => {
    const spy = vi.fn()
    const h = sessionlessHost({ setAnswerFormat: spy })
    await expect(setAnswerFormat(h, { sessionId: '', format: { kind: 'none' } }))
      .rejects.toThrow('sessionId must be a non-empty string')
    await expect(setAnswerFormat(h, { sessionId: 's', format: { kind: 'bogus' } }))
      .rejects.toThrow('unknown answer format kind')
    await expect(setAnswerFormat(h, { sessionId: 's' })).rejects.toThrow('format must be an object')
    // An oversized grammar (kahawai audit M4) is refused at the boundary before the provider.
    await expect(setAnswerFormat(h, {
      sessionId: 's', format: { kind: 'lark', grammar: 'g'.repeat(256 * 1024 + 1) },
    })).rejects.toThrow('format "lark" grammar exceeds 262144 bytes')
    expect(spy).not.toHaveBeenCalled()
    // No provider, or a provider without the hook: a clear error naming what the verb needs.
    await expect(setAnswerFormat(sessionlessHost(undefined), { sessionId: 's', format: { kind: 'json_object' } }))
      .rejects.toThrow('flare/set-answer-format needs the flare provider in this profile')
    await expect(setAnswerFormat(sessionlessHost({ allowSession() {} }), { sessionId: 's', format: { kind: 'json_object' } }))
      .rejects.toThrow('flare/set-answer-format needs the flare provider in this profile')
  })

  it('clears the provider-side session state on session close, tolerating a bare provider', () => {
    const clear = vi.fn()
    clearFlareSessionState(sessionlessHost({ clearAnswerFormat: clear }), 'sess-1')
    expect(clear).toHaveBeenCalledWith('sess-1')
    // A profile without the Flare provider, without the hook, or a throwing hook is a no-op.
    clearFlareSessionState(sessionlessHost(undefined), 'sess-1')
    clearFlareSessionState(sessionlessHost({}), 'sess-1')
    clearFlareSessionState(sessionlessHost({ clearAnswerFormat: () => { throw new Error('boom') } }), 'sess-1')
    clearFlareSessionState(sessionlessHost({ clearAnswerFormat: clear }), '')
    expect(clear).toHaveBeenCalledTimes(1)
  })
})

describe('session/close clears the Flare answer-format state (Wave 4B)', () => {
  it('the bridge close handler drops the session answer format before dropping the record (source guard)', () => {
    const source = readFileSync(new URL('../src/bridge/plugin.ts', import.meta.url), 'utf8')
    // Every `flare/*` verb routes through `flareRequest`, which is what dispatches
    // `flare/set-answer-format` to its handler.
    expect(source).toContain('if (isFlareMethod(method)) return await flareRequest(this.flareHost(), method, params)')
    const close = source.slice(source.indexOf('private async closeSession'))
    const cleared = close.indexOf('clearFlareSessionState(this.flareHost(), sessionId)')
    expect(cleared).toBeGreaterThan(-1)
    // Cleared before the `record === undefined` early return, so a session with no live
    // record still releases the state its answer format occupied.
    expect(cleared).toBeLessThan(close.indexOf('if (record === undefined) return { closed: false }'))
    expect(cleared).toBeLessThan(close.indexOf('sessions.delete(sessionId)'))
  })
})

describe('flare/set-compaction-threshold (Piece #8 live Flare compaction threshold)', () => {
  function sessionlessHost(flare: any): FlareBridgeHost {
    return {
      flare: () => flare,
      agentFor: () => { throw new Error('sessionless verb must not provision a session') },
      hasSession: () => false,
    }
  }

  it('validates the ratio strictly in [0.50, 0.95] at the bridge boundary', () => {
    for (const ratio of [0.50, 0.5, 0.75, 0.85, 0.95]) {
      expect(parseCompactionThreshold(ratio)).toBe(ratio)
    }
    for (const bad of [0.49, 0.491, 0.951, 0.96, 0, 1, -0.5, NaN, Infinity, -Infinity, '0.85', null, undefined, {}, []]) {
      expect(() => parseCompactionThreshold(bad), JSON.stringify(bad)).toThrow(/0\.50.*0\.95/)
    }
  })

  it('reads the current threshold when no threshold is passed and needs no session', async () => {
    const get = vi.fn(() => 0.85)
    const h = sessionlessHost({ getCompactionThreshold: get })
    await expect(flareRequest(h, 'flare/set-compaction-threshold', {})).resolves.toEqual({ threshold: 0.85 })
    expect(get).toHaveBeenCalledTimes(1)
    await expect(flareRequest(h, 'flare/set-compaction-threshold', undefined)).resolves.toEqual({ threshold: 0.85 })
    await expect(setCompactionThreshold(h, {})).resolves.toEqual({ threshold: 0.85 })
  })

  it('validates and applies { threshold }, returning the applied ratio', async () => {
    const set = vi.fn((ratio: number) => ratio)
    const h = sessionlessHost({ setCompactionThreshold: set })
    await expect(flareRequest(h, 'flare/set-compaction-threshold', { threshold: 0.75 }))
      .resolves.toEqual({ threshold: 0.75 })
    expect(set).toHaveBeenCalledWith(0.75)
    // An undefined provider return still echoes the validated applied threshold.
    const bare = sessionlessHost({ setCompactionThreshold: () => undefined })
    await expect(setCompactionThreshold(bare, { threshold: 0.95 })).resolves.toEqual({ threshold: 0.95 })
    // Invalid thresholds fail before touching the provider.
    set.mockClear()
    for (const bad of [0.49, 0.96, NaN, '0.8', null]) {
      await expect(setCompactionThreshold(h, { threshold: bad }), String(bad)).rejects.toThrow(/0\.50.*0\.95/)
    }
    expect(set).not.toHaveBeenCalled()
  })

  it('fails clearly without a Flare provider or getter/setter hook', async () => {
    await expect(setCompactionThreshold(sessionlessHost(undefined), {}))
      .rejects.toThrow('flare/set-compaction-threshold needs the flare provider in this profile')
    await expect(setCompactionThreshold(sessionlessHost({}), { threshold: 0.75 }))
      .rejects.toThrow('flare/set-compaction-threshold needs the flare provider in this profile')
    await expect(setCompactionThreshold(sessionlessHost({ setCompactionThreshold() {} }), {}))
      .rejects.toThrow('flare/set-compaction-threshold needs the flare provider in this profile')
    await expect(setCompactionThreshold(sessionlessHost({ getCompactionThreshold: () => 0.85 }), { threshold: 0.75 }))
      .rejects.toThrow('flare/set-compaction-threshold needs the flare provider in this profile')
    await expect(setCompactionThreshold(sessionlessHost({ getCompactionThreshold: () => Number.NaN }), {}))
      .rejects.toThrow(/invalid threshold/)
  })
})
