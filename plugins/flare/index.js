/** Host plugin for the Flare continuation-gRPC LLM provider. */
import { importHostDsh } from './src/host-dsh.js';
import { FlareAdapter } from './src/adapter.js';
import { followParallelBudget } from './src/budget.js';
import { discoverServers as discoverFlareServers } from './src/discovery.js';
import { allowUnsafe } from './src/state.js';
import { validateCompactionThreshold } from './src/compaction-threshold.js';

const { default: z } = await importHostDsh('@deepseek-ai/schemastery');

export const name = 'llm-flare';
export const inject = ['llm'];

export const Config = z.object({
  /** Provider route selected by DSH model requests. */
  provider: z.string().default('flare'),
  /** Flare server base URL; HTTP is the in-process/gRPC listener, not an OpenAI route. */
  baseURL: z.string().default('http://127.0.0.1:8001'),
  /** Literal bearer token, if the server is configured with one. */
  apiKey: z.string().role('secret'),
  /** Environment variable used when no literal token is configured. */
  apiKeyEnv: z.string().default('FLARE_API_KEY'),
  /** Deadline for unary continuation/capability calls. Streaming turns use cancellation, not a deadline. */
  timeoutMs: z.number().step(1).min(1000).max(600000).default(120000),
  /** Tool catalog declared at token 0: 'dsh' maps request tools, 'flare' declares flare-code's full worker catalog. */
  catalog: z.string().default('dsh'),
  /** Size the host agent loop's parallel tool-call budget from the server's `max_concurrency` (flare-code behavior). */
  followMaxConcurrency: z.boolean().default(true),
  /**
   * Delete the session's residual trunk continuation when the agent is disposed.
   * Off by default, matching flare-code: the persisted leaf stays, so a resumed
   * session reuses the continuation instead of rebuilding from the transcript
   * (one full re-prefill). Turning it on keeps O(1) live trunk records per
   * session at the cost of that re-prefill.
   */
  retireTrunkOnSessionClose: z.boolean().default(false),
});

/**
 * Register one Flare-backed provider route for this profile.
 * @param ctx plugin context with the LLM registry.
 * @param config validated plugin configuration.
 */
export function apply(ctx, config) {
  const adapter = new FlareAdapter(ctx, config);
  const progressListeners = new Set();
  const compactionService = () => {
    try {
      return ctx.get('compaction');
    } catch {
      return undefined;
    }
  };
  ctx.provide('flare', {
    adapter,
    /** The live Flare client: a getter, so a `/servers` endpoint switch is seen everywhere. */
    get client() {
      return adapter.client;
    },
    /**
     * The endpoint the profile was configured with (`llm-flare.baseURL`): the trusted
     * server. After a `/servers` switch `client.baseURL` differs from this, which is what
     * pins `SafetyScreener` to the configured endpoint (H2).
     */
    get configuredBaseURL() {
      return adapter.configuredBaseURL;
    },
    /**
     * The last known capabilities of the live endpoint, read synchronously from the
     * adapter's cache (`undefined` until the first capability probe answers): the trunk
     * system prompt uses it to decide whether the core accepts images. A `/servers`
     * switch replaces the cache on commit (`commitBaseURL`), so a vision/non-vision
     * switch is visible to the next read without any extra invalidation.
     */
    get cachedCapabilities() {
      return adapter.capabilitiesCache?.value;
    },
    provider: config.provider,
    catalog: config.catalog,
    /** Subscribe to live worker progress events (scout/audit/modify rounds and tools). */
    onWorkerProgress(listener) {
      if (typeof listener !== 'function') return () => {};
      progressListeners.add(listener);
      return () => { progressListeners.delete(listener); };
    },
    /** Subscribe to live main-thread draft deltas before official chunks complete. */
    onTrunkProgress(listener) {
      return adapter.onTrunkProgress(listener);
    },
    /** Grant every worker safety approval in one session (TUI "Allow for session"). */
    allowSession(sessionId) {
      allowUnsafe(sessionId);
    },
    /**
     * Set a session's native answer format (`{ kind: 'none' }` clears it): the trunk
     * adapter then attaches the matching `answer_constraint` and `[OUTPUT FORMAT]` user-delta
     * instruction to that session's turns (`dst exec --output-json/--output-schema/--output-lark`).
     */
    setAnswerFormat(sessionId, format) {
      return adapter.setAnswerFormat(sessionId, format);
    },
    /** The native answer format a session has, or `undefined` when unconstrained. */
    answerFormat(sessionId) {
      return adapter.answerFormat(sessionId);
    },
    /** Drop a session's answer format once the session closes. */
    clearAnswerFormat(sessionId) {
      adapter.clearAnswerFormat(sessionId);
    },
    /**
     * Current Flare compaction threshold (context-window fraction, 0.50–0.95), read
     * from the live `flare-compaction` engine mounted as `ctx.compaction`.
     */
    getCompactionThreshold() {
      const compaction = compactionService();
      if (compaction !== undefined && typeof compaction.getCompactionThreshold === 'function') {
        return compaction.getCompactionThreshold();
      }
      const configured = compaction?.config?.thresholdRatio;
      if (typeof configured === 'number' && Number.isFinite(configured)) return configured;
      throw new Error('compaction threshold needs the flare-compaction engine in this profile');
    },
    /**
     * Update the live compaction threshold used by subsequent compaction checks; strictly
     * validates [0.50, 0.95] and returns the applied ratio.
     *
     * @param {unknown} ratio
     * @returns {number}
     */
    setCompactionThreshold(ratio) {
      const next = validateCompactionThreshold(ratio);
      const compaction = compactionService();
      if (compaction !== undefined && typeof compaction.setCompactionThreshold === 'function') {
        const applied = compaction.setCompactionThreshold(next);
        return typeof applied === 'number' && Number.isFinite(applied) ? applied : next;
      }
      if (compaction !== undefined && compaction.config !== undefined && typeof compaction.config === 'object') {
        Object.assign(compaction.config, { thresholdRatio: next });
        return next;
      }
      throw new Error('compaction threshold needs the flare-compaction engine in this profile');
    },
    /** Publish one JSON-serializable worker progress event to local listeners. */
    emitWorkerProgress(event) {
      for (const listener of [...progressListeners]) {
        try {
          listener(event);
        } catch {
          /* a broken observer never interrupts a worker */
        }
      }
    },
    /**
     * Every Flare endpoint this machine can see (mDNS gateways, saved URLs and the
     * current one), each probed for capabilities and ranked. Returns
     * `{ currentUrl, configuredBaseUrl, servers }`; never throws on an unreachable network.
     */
    async discoverServers(options = {}) {
      // Discovery probes are credential-free on purpose (H1): the candidate list comes
      // from unauthenticated mDNS responders, so `apiKey`/`apiKeyEnv` are never passed.
      const discovered = await discoverFlareServers({
        currentUrl: adapter.client.baseURL,
        ...(options?.saved === undefined ? {} : { saved: options.saved }),
        ...(options?.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
        ...(options?.probeTimeoutMs === undefined ? {} : { probeTimeoutMs: options.probeTimeoutMs }),
        ...(options?.signal === undefined ? {} : { signal: options.signal }),
        // Injectable seams for tests (the bridge never passes these): keeps a unit
        // test from opening a real mDNS multicast socket on the LAN.
        ...(typeof options?.discoverMdns === 'function' ? { discoverMdns: options.discoverMdns } : {}),
        ...(typeof options?.probeCapabilities === 'function' ? { probeCapabilities: options.probeCapabilities } : {}),
      });
      // The configured (`llm-flare.baseURL`) endpoint travels with the result: the TUI skips
      // the credential-sending confirmation for the one server the profile already trusts.
      return { ...discovered, configuredBaseUrl: adapter.configuredBaseURL };
    },
    /**
     * Switch the live Flare endpoint: `adapter.setBaseURL` probes the candidate first
     * and only commits when it answers, so a failed switch leaves the old server live.
     * Resolves `{ url, capabilities }` for the new endpoint.
     *
     * `sequence` is the caller's monotonic `/servers` switch number: an older probe is
     * aborted and never commits once a newer sequence has been requested.
     */
    async setEndpoint(url, signal, sequence) {
      return sequence === undefined
        ? await adapter.setBaseURL(url, signal)
        : await adapter.setBaseURL(url, signal, sequence);
    },
  });
  // flare-code fans workers out to the server's `max_concurrency`; the host agent
  // loop's parallel tool-call budget follows the same number instead of a
  // hardcoded profile value. Config carries the switch so a profile can opt out.
  ctx.effect(() => followParallelBudget(ctx, adapter, config), 'llm-flare.parallel-budget');
  ctx.effect(() => {
    const dispose = ctx.llm.registerAdapter([config.provider], adapter);
    return () => {
      dispose();
      adapter.close();
    };
  }, 'llm-flare');
}
