/**
 * Host concurrency budget derived from the Flare server's `GetCapabilities`.
 *
 * flare-code sizes its worker fan-out from the server's `max_concurrency`
 * instead of a compiled-in constant. The DSH analogue is the agent loop's
 * `maxParallelToolCalls` field, which the loop reads once per tool batch, so a
 * live update applies to the next batch without a config write.
 */

/** cosmokit's cross-copy volatile write protocol (see `@deepseek-ai/cosmokit`). */
export const VOLATILE_WRITE = Symbol.for('cosmokit.volatile.write')

/**
 * The server's parallel-turn ceiling.
 * @param capabilities a `GetCapabilities` response.
 * @returns the positive integer ceiling, or `undefined` when the server advertises none.
 */
export function parallelBudgetFrom(capabilities) {
  const value = Math.floor(Number(capabilities?.max_concurrency))
  return Number.isFinite(value) && value >= 1 ? value : undefined
}

/**
 * Point the host agent loop's parallel tool-call budget at the server's
 * `max_concurrency`. The config field is a cosmokit volatile, so writing it is
 * live-only: no profile-patch rewrite and no loader reconcile.
 * @param ctx the plugin context (reads the optional `agentLoop` service).
 * @param capabilities a `GetCapabilities` response.
 * @returns the budget now in effect, or `undefined` when the server advertises
 * none or the profile has no writable agent loop.
 */
export function applyParallelBudget(ctx, capabilities) {
  const budget = parallelBudgetFrom(capabilities)
  if (budget === undefined) return undefined
  const ref = ctx?.get?.('agentLoop')?.config?.maxParallelToolCalls
  if (ref === null || typeof ref !== 'object' || typeof ref.get !== 'function') return undefined
  if (ref.get() === budget) return budget
  const write = ref[VOLATILE_WRITE]
  if (typeof write !== 'function') return undefined
  write.call(ref, budget)
  return budget
}

/**
 * Keep the budget following the server for the lifetime of the plugin: sync on
 * every capability refresh, and warm the capability cache once at startup so
 * the first tool batch already carries the server's ceiling.
 * @param ctx the plugin context.
 * @param adapter the Flare adapter that owns capability reads.
 * @param config plugin config; `followMaxConcurrency: false` disables the sync.
 * @returns disposer that stops following.
 */
export function followParallelBudget(ctx, adapter, config) {
  if (config?.followMaxConcurrency === false) return () => {}
  let applied
  let warned = false
  const log = (level, format, ...args) => {
    try {
      ctx?.logger?.[level]?.(format, ...args)
    } catch {
      /* logging never interrupts a launch */
    }
  }
  const sync = (capabilities) => {
    const advertised = parallelBudgetFrom(capabilities)
    const budget = applyParallelBudget(ctx, capabilities)
    if (budget === undefined) {
      // The server has a ceiling but this composition exposes no writable
      // agent-loop field (or a newer cosmokit dropped the write protocol).
      if (advertised !== undefined && !warned) {
        warned = true
        log('warn', 'llm-flare: server max_concurrency is %d but the agent loop budget was not writable; keeping the profile value', advertised)
      }
      return
    }
    if (budget === applied) return
    applied = budget
    log('info', 'llm-flare: parallel tool-call budget follows server max_concurrency (%d)', budget)
  }
  const stop = typeof adapter?.onCapabilities === 'function' ? adapter.onCapabilities(sync) : () => {}
  void Promise.resolve()
    .then(() => adapter.capabilities())
    .then(sync, () => { /* server offline: keep the profile's own budget */ })
  return stop
}
