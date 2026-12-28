import { describe, expect, it } from 'vitest'
import { createOptionalStreams } from '../src/bridge/streams.js'

type Handler = (...args: any[]) => void

/** A minimal Cordis context: a service map plus event listeners with disposers. */
function fakeCordis(initial: Record<string, any> = {}) {
  const services = new Map<string, any>(Object.entries(initial))
  const listeners = new Map<string, Handler[]>()
  const ctx = {
    get: (name: string): any => services.get(name),
    on: (event: string, handler: Handler): (() => void) => {
      const list = listeners.get(event) ?? []
      list.push(handler)
      listeners.set(event, list)
      return () => {
        listeners.set(event, (listeners.get(event) ?? []).filter(entry => entry !== handler))
      }
    },
    off: (event: string, handler: Handler): void => {
      listeners.set(event, (listeners.get(event) ?? []).filter(entry => entry !== handler))
    },
  }
  return {
    ctx,
    /** Mount a service after the fact, as the loader does while composing the profile. */
    mount(name: string, service: any): void {
      services.set(name, service)
      for (const handler of [...(listeners.get('internal/service') ?? [])]) handler(name, service)
    },
    /** Remove a mounted service, as an HMR profile recomposition does on unload. */
    unmount(name: string): void {
      services.delete(name)
      for (const handler of [...(listeners.get('internal/service') ?? [])]) handler(name, undefined)
    },
    emit(event: string, ...args: any[]): void {
      for (const handler of [...(listeners.get(event) ?? [])]) handler(...args)
    },
    listenerCount(event: string): number {
      return (listeners.get(event) ?? []).length
    },
  }
}

/** A fake Flare provider exposing the two progress hooks the bridge subscribes to. */
function fakeFlare() {
  const workers: Array<(event: unknown) => void> = []
  const trunks: Array<(event: unknown) => void> = []
  const detach = (list: Array<(event: unknown) => void>, listener: (event: unknown) => void): (() => void) => () => {
    const index = list.indexOf(listener)
    if (index >= 0) list.splice(index, 1)
  }
  return {
    service: {
      onWorkerProgress: (listener: (event: unknown) => void) => {
        workers.push(listener)
        return detach(workers, listener)
      },
      onTrunkProgress: (listener: (event: unknown) => void) => {
        trunks.push(listener)
        return detach(trunks, listener)
      },
    },
    emitWorker: (event: unknown): void => { for (const listener of [...workers]) listener(event) },
    emitTrunk: (event: unknown): void => { for (const listener of [...trunks]) listener(event) },
    workerListeners: (): number => workers.length,
    trunkListeners: (): number => trunks.length,
  }
}

function host(cordis: ReturnType<typeof fakeCordis>, notifications: Array<{ method: string; params: any }>) {
  return createOptionalStreams({
    ctx: cordis.ctx,
    serviceOf: (ctx: any, name: string) => ctx.get(name),
    notify: (method: string, params: any) => { notifications.push({ method, params }) },
  })
}

describe('optional bridge streams (Wave C1)', () => {
  it('relays subagent progress when the subagents service mounts after the first wire', () => {
    // At apply time the profile has not mounted `@deepseek-ai/dsh-subagent` yet: nothing
    // may be subscribed and nothing may be advertised-as-wired.
    const cordis = fakeCordis({})
    const notifications: Array<{ method: string; params: any }> = []
    const streams = host(cordis, notifications)
    streams.wire()
    expect(streams.wired()).toEqual({ flare: false, subagents: false, timeline: false })
    expect(cordis.listenerCount('subagent/start')).toBe(0)

    // The loader mounts it before `initialize`: the second wire (the one the plugin runs
    // right after `loader.await()`) must subscribe, so the advertised channel carries data.
    cordis.mount('subagents', {})
    streams.wire()
    expect(streams.wired()).toEqual({ flare: false, subagents: true, timeline: false })
    expect(cordis.listenerCount('subagent/start')).toBe(1)

    cordis.emit('subagent/start', { id: 'kid', parentSessionId: 'parent', runId: 'r1', provider: 'explorer' })
    expect(notifications).toEqual([{
      method: 'dsh-tui/subagent-progress',
      params: {
        sessionId: 'parent', parentSessionId: 'parent', childId: 'kid', targetSessionId: 'kid',
        runId: 'r1', provider: 'explorer', depth: 1, phase: 'start',
      },
    }])

    cordis.emit('subagent/end', { id: 'kid', parentSessionId: 'parent', runId: 'r1', stopReason: 'completed' })
    expect(notifications[1]).toMatchObject({
      method: 'dsh-tui/subagent-progress',
      params: { sessionId: 'parent', childId: 'kid', runId: 'r1', phase: 'end', stopReason: 'completed' },
    })
  })

  it('never subscribes twice however often it is wired', () => {
    const cordis = fakeCordis({ subagents: {} })
    const notifications: Array<{ method: string; params: any }> = []
    const streams = host(cordis, notifications)
    streams.wire()
    streams.wire()
    streams.wire()
    expect(cordis.listenerCount('subagent/start')).toBe(1)
    expect(streams.subscriptions()).toBe(1)

    cordis.emit('subagent/start', { id: 'kid', parentSessionId: 'parent', runId: 'r1' })
    // One relay per event: a duplicate subscription would send it twice.
    expect(notifications).toHaveLength(1)
  })

  it('wires the Flare provider streams when the provider mounts later', () => {
    const cordis = fakeCordis({})
    const notifications: Array<{ method: string; params: any }> = []
    const streams = host(cordis, notifications)
    streams.wire()

    const flare = fakeFlare()
    cordis.mount('flare', flare.service)
    streams.wire()
    expect(streams.wired()).toEqual({ flare: true, subagents: false, timeline: false })
    expect(flare.workerListeners()).toBe(1)
    expect(flare.trunkListeners()).toBe(1)

    flare.emitWorker({ sessionId: 's1', phase: 'tool' })
    flare.emitTrunk({ sessionId: 's1', text: 'hello' })
    // An event with no session id is not relayed.
    flare.emitWorker({ phase: 'tool' })
    expect(notifications).toEqual([
      { method: 'dsh-tui/worker-progress', params: { sessionId: 's1', phase: 'tool' } },
      { method: 'dsh-tui/trunk-progress', params: { sessionId: 's1', text: 'hello' } },
    ])
  })

  it('dispose detaches everything and lets a later wire rebuild', () => {
    const cordis = fakeCordis({})
    const notifications: Array<{ method: string; params: any }> = []
    const streams = host(cordis, notifications)
    const flare = fakeFlare()
    cordis.mount('flare', flare.service)
    cordis.mount('subagents', {})
    streams.wire()
    expect(streams.subscriptions()).toBe(3)
    expect(cordis.listenerCount('subagent/start')).toBe(1)

    streams.dispose()
    expect(streams.wired()).toEqual({ flare: false, subagents: false, timeline: false })
    expect(streams.subscriptions()).toBe(0)
    expect(flare.workerListeners()).toBe(0)
    expect(flare.trunkListeners()).toBe(0)
    expect(cordis.listenerCount('subagent/start')).toBe(0)

    // Nothing arrives after teardown.
    flare.emitWorker({ sessionId: 's1' })
    cordis.emit('subagent/start', { id: 'kid', parentSessionId: 'parent', runId: 'r1' })
    expect(notifications).toEqual([])

    streams.wire()
    expect(streams.wired()).toEqual({ flare: true, subagents: true, timeline: false })
    expect(streams.subscriptions()).toBe(3)
  })

  it('relays timeline summaries only while the timeline service is mounted and detaches on unload', () => {
    const cordis = fakeCordis({})
    const notifications: Array<{ method: string; params: any }> = []
    const streams = host(cordis, notifications)
    const listeners: Array<(...args: any[]) => void> = []
    const projections = {
      onChanged(listener: (...args: any[]) => void) {
        listeners.push(listener)
        return () => {
          const index = listeners.indexOf(listener)
          if (index >= 0) listeners.splice(index, 1)
        }
      },
    }
    streams.wire()
    expect(streams.wired().timeline).toBe(false)
    expect(listeners).toHaveLength(0)

    // Timeline absent: even a projection change for the key does not reach the wire.
    cordis.mount('sessionProjections', projections)
    streams.wire()
    expect(streams.wired().timeline).toBe(false)
    expect(listeners).toHaveLength(0)

    cordis.mount('timeline', { stateOf() {} })
    streams.wire()
    streams.wire()
    expect(streams.wired()).toEqual({ flare: false, subagents: false, timeline: true })
    expect(streams.subscriptions()).toBe(1)
    expect(listeners).toHaveLength(1)

    const view = {
      activeTreeId: 't1',
      annotations: [{ id: 'note-1' }],
      error: null,
      reports: [],
      trees: [{
        id: 't1', title: 'Plan', description: '', createdAt: 1, tasks: [
          { id: 'a', parent: null, title: 'A', status: 'done', done: [1, 1], timeShare: 1, remaining: 0, mode: 'serial', priority: null },
          { id: 'b', parent: null, title: 'B', status: 'active', done: [0, 2], timeShare: 3, remaining: null, mode: 'serial', priority: null },
        ],
      }],
    }
    // Another projection's change is ignored.
    for (const listener of [...listeners]) listener({ id: 'sess-1' }, 'title', { title: 'x' }, 6)
    expect(notifications).toEqual([])
    for (const listener of [...listeners]) listener({ id: 'sess-1' }, 'timeline', view, 7)
    expect(notifications).toHaveLength(1)
    expect(notifications[0]).toMatchObject({
      method: 'dsh-tui/timeline',
      params: {
        sessionId: 'sess-1',
        seq: 7,
        activeTreeId: 't1',
        reportCounts: [],
        annotationCount: 1,
        error: null,
      },
    })
    expect(notifications[0]?.params.trees[0]).toMatchObject({
      id: 't1', title: 'Plan', progress: { progress: 0.25, status: 'active' },
      counts: { done: 1, active: 1, pending: 0, blocked: 0, total: 2 },
    })

    // HMR unload: the internal/service removal event causes wire() to detach the projection
    // listener, so a late event cannot notify the client.
    cordis.unmount('timeline')
    streams.wire()
    expect(streams.wired()).toEqual({ flare: false, subagents: false, timeline: false })
    expect(streams.subscriptions()).toBe(0)
    expect(listeners).toHaveLength(0)
    for (const listener of [...listeners]) listener({ id: 'sess-1' }, 'timeline', view, 8)
    expect(notifications).toHaveLength(1)
  })

  it('dispose detaches the timeline projection listener', () => {
    const cordis = fakeCordis({})
    let active = 0
    cordis.mount('sessionProjections', {
      onChanged() {
        active += 1
        return () => { active -= 1 }
      },
    })
    cordis.mount('timeline', { stateOf() {} })
    const streams = host(cordis, [])
    streams.wire()
    expect(active).toBe(1)
    expect(streams.subscriptions()).toBe(1)
    streams.dispose()
    expect(active).toBe(0)
    expect(streams.wired().timeline).toBe(false)
    expect(streams.subscriptions()).toBe(0)
  })
})
