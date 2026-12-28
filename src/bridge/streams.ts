/**
 * Wiring for the bridge's optional progress streams.
 *
 * `./capabilities.ts` probes the profile's optional services lazily — during
 * `initialize`, after the loader has awaited — so a profile that mounts the Flare
 * provider or the subagent runner *after* this plugin is applied advertises
 * `dsh-tui/worker-progress`, `dsh-tui/trunk-progress` and `dsh-tui/subagent-progress`.
 * Subscribing once synchronously at apply time missed exactly that case: the channel was
 * advertised and nothing was ever relayed on it.
 *
 * The wiring therefore lives here, away from the plugin's dsh imports, as one idempotent
 * `wire()` that can be called again whenever a service appears (on `internal/service`, and
 * again during `initialize` right after the loader settles) and never subscribes twice.
 * `dispose()` detaches everything the wiring attached, so one `ctx.effect` teardown frees
 * it all.
 */
import { hasSubagentsService, subscribeSubagentProgress } from './dst.js'
import { subscribeTrunkProgress, subscribeWorkerProgress } from './flare.js'
import { BRIDGE_TIMELINE_NOTIFICATION } from '../core/bridge-contract.js'
import { summarizeTimelineView } from './timeline.js'

/** What the optional-stream wiring needs from the bridge. */
export interface OptionalStreamsHost {
  /** The Cordis context the subagent stream subscribes on. */
  ctx: any
  /** Resolve a Cordis service without tripping its inject guard when absent. */
  serviceOf: (ctx: any, name: string) => any
  /** Emit a notification to the client; must never throw into the subscription. */
  notify: (method: string, params: any) => void
}

/** The state of the optional-stream wiring, for teardown and tests. */
export interface OptionalStreams {
  /**
   * Subscribe to every optional stream whose service is mounted now. Idempotent: a stream
   * already attached is never attached a second time, and a stream whose service is still
   * absent stays eligible for a later call.
   */
  wire(): void
  /** Detach every subscription and forget them, so a later `wire()` starts clean. */
  dispose(): void
  /** Which optional streams are attached right now (diagnostics/tests). */
  wired(): { flare: boolean; subagents: boolean; timeline: boolean }
  /** How many subscriptions are live (diagnostics/tests). */
  subscriptions(): number
}

/** Whether a progress event carries a session id worth relaying. */
function hasSession(event: any): boolean {
  return event !== null && typeof event === 'object' && typeof event.sessionId === 'string' && event.sessionId.length > 0
}

/** Build the idempotent optional-stream wiring for one bridge connection. */
export function createOptionalStreams(host: OptionalStreamsHost): OptionalStreams {
  const { ctx, serviceOf, notify } = host
  let wiredFlare = false
  let wiredSubagents = false
  let wiredTimeline = false
  let timelineStop: (() => void) | undefined
  let timelineProjections: any
  const disposers: Array<() => void> = []

  const wire = (): void => {
    if (!wiredFlare) {
      const flare = serviceOf(ctx, 'flare')
      if (flare !== undefined) {
        // Flare scout/audit/modify worker progress: relay the provider's live round/tool updates.
        const stopWorkerProgress = subscribeWorkerProgress(flare, (event: unknown) => {
          if (!hasSession(event)) return
          notify('dsh-tui/worker-progress', event)
        })
        // Live main-thread draft deltas before the official buffered chunks arrive.
        const stopTrunkProgress = subscribeTrunkProgress(flare, (event: unknown) => {
          if (!hasSession(event)) return
          notify('dsh-tui/trunk-progress', event)
        })
        disposers.push(stopWorkerProgress, stopTrunkProgress)
        wiredFlare = true
      }
    }
    if (!wiredSubagents) {
      // The runner's child-session activity (`@deepseek-ai/dsh-subagent`).
      if (hasSubagentsService(ctx)) {
        const stopSubagentProgress = subscribeSubagentProgress(ctx, (event) => {
          if (typeof event.sessionId !== 'string' || event.sessionId.length === 0) return
          notify('dsh-tui/subagent-progress', event)
        })
        disposers.push(stopSubagentProgress)
        wiredSubagents = true
      }
    }
    // The optional dsh-timeline plugin's `timeline` projection summary stream. Subscribe
    // only while the `timeline` service is mounted, and detach when it unloads (HMR):
    // `wire()` runs on every `internal/service` event, including service removal.
    const timeline = serviceOf(ctx, 'timeline')
    const projections = serviceOf(ctx, 'sessionProjections')
    if (timeline === undefined || projections === undefined || typeof projections.onChanged !== 'function') {
      if (wiredTimeline) stopTimeline()
    } else if (wiredTimeline && timelineProjections === projections) {
      // Already attached to this projection registry.
    } else {
      if (wiredTimeline) stopTimeline()
      try {
        const stop = projections.onChanged((session: any, key: string, value: unknown, seq: number) => {
          if (key !== 'timeline') return
          const sessionId = typeof session?.id === 'string' ? session.id : ''
          if (sessionId.length === 0) return
          try {
            notify(BRIDGE_TIMELINE_NOTIFICATION, {
              sessionId,
              ...summarizeTimelineView(value, seq),
            })
          } catch { /* a listener failure never breaks the projection drive */ }
        })
        timelineStop = typeof stop === 'function' ? stop : undefined
        timelineProjections = projections
        wiredTimeline = true
      } catch { /* a projection registry without an active effect leaves the channel unwired */ }
    }
  }

  const stopTimeline = (): void => {
    const stop = timelineStop
    timelineStop = undefined
    timelineProjections = undefined
    wiredTimeline = false
    if (stop !== undefined) {
      try { stop() } catch { /* already detached */ }
    }
  }

  const dispose = (): void => {
    // Detach every subscription this wiring made and allow a later wire() to rebuild.
    stopTimeline()
    for (const stop of disposers.splice(0)) {
      try { stop() } catch { /* already detached */ }
    }
    wiredFlare = false
    wiredSubagents = false
  }

  return {
    wire,
    dispose,
    wired: () => ({ flare: wiredFlare, subagents: wiredSubagents, timeline: wiredTimeline }),
    subscriptions: () => disposers.length + (wiredTimeline ? 1 : 0),
  }
}
