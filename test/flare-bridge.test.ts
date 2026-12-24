import { describe, expect, it, vi } from 'vitest'
import {
  cancelBtw,
  FLARE_METHODS,
  flareRequest,
  isFlareMethod,
  runBtw,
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
    expect([...FLARE_METHODS]).toEqual(['flare/allow-session', 'flare/btw', 'flare/btw-cancel'])
    expect(isFlareMethod('flare/btw')).toBe(true)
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
