/** DSH model adapter backed by Flare's continuation-gRPC service. */
import { createHash, randomUUID } from 'node:crypto';
import { importHostDsh } from './host-dsh.js';
import { FlareClient } from './client.js';

const { BlockAssembler, LlmAdapter, LlmError } = await importHostDsh('@deepseek-ai/dsh-llm');
import {
  MAIN_ALLOWED_TOOLS,
  allowedToolChoice,
  buildFlareWireTools,
  strictToolsEnabled,
} from './catalog.js';
import { LoopGuard } from './loop-guard.js';
import { normalizeServerUrl } from './discovery.js';
import {
  hasActiveContinuationPins,
  recordPromptTokens,
  recordTrunkLeaf,
  retireContinuation as retireContinuationState,
} from './state.js';

const MAX_LOOP_BREAKS_PER_TURN = 2;

class LoopDetectedError extends Error {
  constructor(detection) {
    super(detection.reason);
    this.name = 'LoopDetectedError';
    this.loopDetected = true;
    this.detection = detection;
  }
}

const ROLE = {
  system: 'ROLE_SYSTEM',
  developer: 'ROLE_DEVELOPER',
  user: 'ROLE_USER',
  assistant: 'ROLE_ASSISTANT',
  tool: 'ROLE_TOOL',
};

/** Deterministic JSON used only for local fingerprints. */
function stable(value) {
  if (value === undefined) return 'null';
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stable).join(',')}]`;
  const keys = Object.keys(value).filter(key => value[key] !== undefined).sort();
  return `{${keys.map(key => `${JSON.stringify(key)}:${stable(value[key])}`).join(',')}}`;
}

function fingerprint(value) {
  return createHash('sha256').update(stable(value)).digest('hex');
}

/**
 * The rejection of a `/servers` switch that a newer request superseded.
 *
 * `code`/`superseded` let the caller tell "the user already asked for another endpoint"
 * apart from "this endpoint could not be reached": only the latter is a failure worth
 * reporting, and only the latter leaves the endpoint where it was.
 */
function switchSupersededError() {
  return Object.assign(new Error('Flare endpoint switch superseded by a newer request'), {
    code: 'SWITCH_SUPERSEDED',
    superseded: true,
  });
}

/** Close a candidate client without letting a close failure mask the switch outcome. */
function closeCandidate(client) {
  try {
    client.close();
  } catch {
    /* closing a rejected candidate is best effort */
  }
}

/** The probe signal for a sequenced switch: the caller's signal plus this probe's abort. */
function linkSwitchSignals(callerSignal, probeSignal) {
  if (callerSignal === undefined || callerSignal === null) return probeSignal;
  if (typeof AbortSignal.any === 'function') return AbortSignal.any([callerSignal, probeSignal]);
  return probeSignal;
}

function canonicalBlock(block) {
  switch (block.type) {
    case 'text':
      return { type: 'text', text: block.text };
    case 'reasoning':
      return { type: 'reasoning', text: block.text };
    case 'tool-call':
      return { type: 'tool-call', id: block.id, name: block.name, arguments: block.arguments };
    case 'image':
      return {
        type: 'image',
        attachmentId: block.attachment?.attachmentId,
        mediaType: block.attachment?.mediaType,
        bytes: block.attachment?.bytes,
        width: block.attachment?.width,
        height: block.attachment?.height,
      };
    case 'file':
      return {
        type: 'file',
        attachmentId: block.attachment?.attachmentId,
        mediaType: block.attachment?.mediaType,
        bytes: block.attachment?.bytes,
      };
    case 'tool-addition':
    case 'tool-removal':
      return { type: block.type, toolName: block.toolName };
    default:
      return { type: block.type };
  }
}

function hashBlocks(blocks) {
  return fingerprint(blocks.map(canonicalBlock));
}

function positiveInteger(value) {
  const number = Number(value);
  return Number.isSafeInteger(number) && number > 0 ? number : undefined;
}

function modelIds(capabilities) {
  const ids = [];
  for (const name of capabilities.served_names ?? []) {
    if (typeof name === 'string' && name.length > 0 && !ids.includes(name)) ids.push(name);
  }
  if (typeof capabilities.model_id === 'string'
    && capabilities.model_id.length > 0
    && !ids.includes(capabilities.model_id)) {
    ids.push(capabilities.model_id);
  }
  return ids.length > 0 ? ids : ['local-model'];
}

function mapTools(tools, capabilities) {
  const strict = Boolean(capabilities.strict_tools && capabilities.speculative_grammar_delivery);
  return (tools ?? []).map(tool => ({
    name: tool.name,
    description: tool.description ?? '',
    parameters_json: JSON.stringify(tool.parameters ?? { type: 'object', properties: {} }),
    strict,
  }));
}

function splitHistory(messages) {
  let lastAssistant = -1;
  let lastSystem = -1;
  messages.forEach((message, index) => {
    if (message.role === 'assistant') lastAssistant = index;
    if (message.role === 'system') lastSystem = index;
  });
  const cut = lastAssistant >= 0 ? lastAssistant + 1 : lastSystem >= 0 ? lastSystem + 1 : 0;
  return { prefix: messages.slice(0, cut), delta: messages.slice(cut) };
}

function hasToolCalls(message) {
  return message.content.some(block => block.type === 'tool-call');
}

/**
 * Every `tool-call` id → name declared in `messages`.
 *
 * A tool result names its tool only by call id, so the name has to come from the message
 * that declared the call. Mapping a suffix of the history on its own (a continuation delta)
 * would lose every name declared before the suffix unless the caller passes this map along
 * (review F16).
 * @param {any[]} messages
 * @returns {Map<string, string>}
 */
function toolNamesFrom(messages) {
  const names = new Map();
  for (const message of messages) {
    for (const block of message.content) {
      if (block.type === 'tool-call' && typeof block.id === 'string') {
        names.set(block.id, block.name);
      }
    }
  }
  return names;
}

function finishReason(raw, hasToolCallsValue) {
  if (raw === 'tool_calls') return { kind: 'tool-calls' };
  if (raw === 'length' || raw === 'max_tokens') return { kind: 'max-tokens' };
  if (hasToolCallsValue) return { kind: 'tool-calls' };
  return { kind: 'stop' };
}

function requestInput(options) {
  if (options.system === undefined) return [...options.messages];
  return [
    { role: 'system', content: [{ type: 'text', text: options.system }], source: { kind: 'system-prompt' } },
    ...options.messages,
  ];
}

export class FlareAdapter extends LlmAdapter {
  constructor(ctx, config) {
    super();
    this.ctx = ctx;
    this.config = config;
    this.fixedCatalog = config.catalog === 'flare';
    this.capabilitiesCache = undefined;
    this.trunkSeq = 0;
    this.trunkProgressListeners = new Set();
    this.capabilityListeners = new Set();
    this.client = this.createClient(config);
    /**
     * The endpoint the profile was configured with (`llm-flare.baseURL`). It never
     * changes: a `/servers` switch moves `this.client.baseURL` away from it, and that
     * difference is what marks the active server as untrusted for safety screening (H2).
     */
    this.configuredBaseURL = this.client.baseURL;
    /**
     * Monotonic endpoint generation: bumped every time a `/servers` switch commits a new
     * client. An in-flight `capabilities()` read captures it before awaiting, so a slow
     * answer from the old server can never repopulate the cache or re-emit capabilities
     * for the new one (cache poisoning / stale budget sync).
     */
    this.endpointGen = 0;
    /** Turns currently streaming through `generate()`: a switch must not race one. */
    this.activeTurns = 0;
    /** Serializes `setBaseURL` calls so two concurrent switches run strictly in order. */
    this.switchQueue = Promise.resolve();
    /**
     * The newest sequenced `/servers` switch requested (`setBaseURL` third argument), 0 when
     * no caller passes a sequence. A probe whose sequence is older than this has been
     * superseded: it never commits the endpoint the user has already moved past.
     */
    this.switchSequence = 0;
    /** Aborts the probe of the newest sequenced switch when a newer one is requested. */
    this.activeSwitchAbort = undefined;
  }

  /** Build the Flare client for a config; an overridable seam so tests can fake an endpoint. */
  createClient(config) {
    return new FlareClient({
      baseURL: config.baseURL,
      apiKey: config.apiKey,
      apiKeyEnv: config.apiKeyEnv,
      timeoutMs: config.timeoutMs,
    });
  }

  /**
   * Switch the active Flare endpoint at runtime (`/servers`, Wave 1B).
   *
   * The candidate is probed before anything is committed: a client is built for the
   * new URL and `GetCapabilities` must answer before it becomes the live client. An
   * unreachable or invalid endpoint closes the candidate and throws, leaving the
   * current client working. On success the capability cache is refreshed and
   * `emitCapabilities` fires, so `followParallelBudget` re-syncs `maxParallelToolCalls`
   * for the new server, then the superseded client is closed.
   */
  /**
   * @param {string} rawUrl candidate endpoint
   * @param {AbortSignal} [signal] caller cancellation
   * @param {number} [sequence] monotonic `/servers` switch sequence: a probe older than the
   *   newest sequence requested is aborted and never commits
   */
  async setBaseURL(rawUrl, signal, sequence) {
    const seq = typeof sequence === 'number' && Number.isFinite(sequence) ? Math.trunc(sequence) : undefined;
    if (seq !== undefined && seq > this.switchSequence) {
      this.switchSequence = seq;
      // A newer switch supersedes the probe still in flight: abort its network wait so the
      // stale candidate stops burning the queue and can never commit an endpoint the user
      // has already moved past.
      const previous = this.activeSwitchAbort;
      this.activeSwitchAbort = undefined;
      try {
        previous?.abort();
      } catch {
        /* the probe already settled */
      }
    }
    // Serialize: two concurrent switches must run strictly in order, so the newer call
    // always commits last and the loser's client is closed instead of leaking.
    const run = this.switchQueue.then(() => this.commitBaseURL(rawUrl, signal, seq));
    this.switchQueue = run.then(() => undefined, () => undefined);
    return await run;
  }

  async commitBaseURL(rawUrl, signal, sequence) {
    const baseURL = normalizeServerUrl(rawUrl);
    // Superseded before even probing: the newer switch owns the endpoint.
    if (sequence !== undefined && sequence < this.switchSequence) throw switchSupersededError();
    // A turn or a worker fork still names a continuation on the current server: switching
    // now would leave its parent id stranded on an endpoint that is about to be closed.
    if (this.activeTurns > 0 || hasActiveContinuationPins()) {
      throw new Error('cannot switch Flare endpoint while a turn or worker is active');
    }
    const nextClient = this.createClient({ ...this.config, baseURL });
    // A sequenced switch owns the probe abort controller, so the next `/servers` request
    // can cancel this network wait instead of queueing behind it.
    const probeAbort = sequence === undefined ? undefined : new AbortController();
    if (probeAbort !== undefined) this.activeSwitchAbort = probeAbort;
    const probeSignal = probeAbort === undefined ? signal : linkSwitchSignals(signal, probeAbort.signal);
    let capabilities;
    try {
      capabilities = await nextClient.getCapabilities(probeSignal);
    } catch (error) {
      if (this.activeSwitchAbort === probeAbort) this.activeSwitchAbort = undefined;
      closeCandidate(nextClient);
      // An aborted probe of a superseded switch is not a failure: the newer switch's
      // endpoint is the one the user asked for.
      if (sequence !== undefined && sequence < this.switchSequence) throw switchSupersededError();
      throw error;
    }
    if (this.activeSwitchAbort === probeAbort) this.activeSwitchAbort = undefined;
    // The probe awaited the network: a newer switch may have been requested meanwhile. Its
    // endpoint is the one the user wants, so this candidate is closed instead of committed.
    if (sequence !== undefined && sequence < this.switchSequence) {
      closeCandidate(nextClient);
      throw switchSupersededError();
    }
    // The probe awaited the network: a turn or a worker fork can have started meanwhile.
    // Re-check before committing, so its continuation is never stranded on the old server.
    if (this.activeTurns > 0 || hasActiveContinuationPins()) {
      closeCandidate(nextClient);
      throw new Error('cannot switch Flare endpoint while a turn or worker is active');
    }
    const previous = this.client;
    this.client = nextClient;
    this.config = { ...this.config, baseURL };
    // A new generation: any capability read still in flight against the old client is
    // stale and must not repopulate the cache or re-emit for this server.
    this.endpointGen += 1;
    // Replace the cache with the probe result: the old server's capabilities never apply.
    this.capabilitiesCache = { at: Date.now(), value: capabilities };
    this.emitCapabilities(capabilities);
    try {
      previous.close();
    } catch {
      /* retiring the old endpoint never fails a switch */
    }
    return { url: this.client.baseURL, capabilities };
  }

  providerInfo(provider) {
    return { id: provider, name: 'Flare' };
  }

  async listModels(provider, signal) {
    const capabilities = await this.capabilities(signal);
    return modelIds(capabilities).map(id => ({
      provider,
      id,
      name: id,
      description: 'Local Flare model served through the continuation protocol',
      inputModalities: capabilities.supports_vision ? ['text', 'image'] : ['text'],
    }));
  }

  async resolveModel(provider, model, signal) {
    return this.modelInfo(provider, model, await this.capabilities(signal));
  }

  stream(options) {
    return this.generate(options);
  }

  /** Subscribe to fresh capability reads (the server's `max_concurrency` can change between launches). */
  onCapabilities(listener) {
    if (typeof listener !== 'function') return () => {};
    this.capabilityListeners.add(listener);
    return () => { this.capabilityListeners.delete(listener); };
  }

  emitCapabilities(capabilities) {
    for (const listener of [...this.capabilityListeners]) {
      try {
        listener(capabilities);
      } catch {
        /* a broken observer never interrupts generation */
      }
    }
  }

  async capabilities(signal) {
    const now = Date.now();
    if (this.capabilitiesCache !== undefined && now - this.capabilitiesCache.at < 30_000) {
      return this.capabilitiesCache.value;
    }
    // Capture the generation (and client) before awaiting: a `/servers` switch can commit
    // while this read is in flight, and an old server's answer must never poison the new
    // server's cache or re-emit capabilities for it.
    const gen = this.endpointGen;
    const client = this.client;
    const value = await client.getCapabilities(signal);
    if (gen === this.endpointGen) {
      this.capabilitiesCache = { at: Date.now(), value };
      this.emitCapabilities(value);
    }
    return value;
  }

  modelInfo(provider, model, capabilities) {
    const info = {
      provider,
      id: model,
      name: model,
      description: `Flare model ${capabilities.model_id ?? model}`,
      inputModalities: capabilities.supports_vision ? ['text', 'image'] : ['text'],
      systemPromptUpdate: 'in-history',
    };
    const contextWindow = positiveInteger(capabilities.max_model_len);
    if (contextWindow !== undefined) info.context = { contextWindow };
    const efforts = [...new Set((capabilities.reasoning_efforts ?? []).filter(Boolean))];
    if (efforts.length > 0) {
      info.reasoning = {
        efforts: efforts.map(effort => ({ id: effort, name: effort })),
        ...(efforts.includes(capabilities.default_reasoning_effort)
          ? { defaultEffort: capabilities.default_reasoning_effort }
          : {}),
      };
    }
    return info;
  }

  /** Subscribe to live trunk preview deltas (text/reasoning) before official chunks are yielded. */
  onTrunkProgress(listener) {
    if (typeof listener !== 'function') return () => {};
    this.trunkProgressListeners.add(listener);
    return () => { this.trunkProgressListeners.delete(listener); };
  }

  emitTrunkProgress(event) {
    for (const listener of [...this.trunkProgressListeners]) {
      try {
        listener(event);
      } catch {
        /* a broken observer never interrupts generation */
      }
    }
  }

  async *generate(options) {
    // Count the streaming turn for the whole generator lifetime (including when the
    // consumer closes early): `setBaseURL` refuses while a turn is active.
    this.activeTurns += 1;
    try {
      yield* this.generateInner(options);
    } finally {
      this.activeTurns = Math.max(0, this.activeTurns - 1);
    }
  }

  async *generateInner(options) {
    const input = requestInput(options);
    const capabilities = await this.capabilities(options.signal);
    const mappedTools = this.fixedCatalog
      ? buildFlareWireTools(capabilities)
      : mapTools(options.tools, capabilities);
    const toolsHash = fingerprint(mappedTools);
    const inputHash = fingerprint(await this.mapMessages(input, false, new Map()));
    const persistent = options.sessionId !== undefined && options.purpose === undefined;
    const cacheSalt = options.sessionId !== undefined
      ? `${options.sessionId}${options.purpose === undefined ? '' : `:${options.purpose}`}`
      : `flare-${randomUUID()}`;
    const anchor = persistent
      ? await this.reusableAnchor(input, options, toolsHash)
      : undefined;
    let turn;
    if (anchor !== undefined) {
      turn = {
        parentId: anchor.state.continuationId,
        // The suffix carries the tool results for calls the anchor (and the history before
        // it) declared: seed the id→name map from that prefix so a delta-mapped tool result
        // names its tool like full-history mapping does (review F16).
        delta: await this.mapMessages(
          input.slice(anchor.index + 1),
          true,
          new Map(),
          toolNamesFrom(input.slice(0, anchor.index + 1)),
        ),
        requireExactPrefix: hasToolCalls(anchor.message),
      };
    } else {
      // Mint the replacement before retiring anything (flare-code's order): a rejected
      // anchor's continuation record is deleted only once the fresh one exists.
      const superseded = persistent ? this.lastAssistantContinuationId(input) : undefined;
      turn = (await this.createFromHistory(input, mappedTools, cacheSalt, options)).turn;
      if (superseded !== undefined && superseded !== turn.parentId) this.retireContinuation(superseded);
    }
    let attempts = 0;
    let loopBreaks = 0;
    let baseTurn = turn;
    const progressSessionId = persistent && typeof options.sessionId === 'string' ? options.sessionId : undefined;
    while (true) {
      let contentEmitted = false;
      const attemptId = progressSessionId === undefined ? undefined : `trunk-${++this.trunkSeq}`;
      if (progressSessionId !== undefined) this.emitTrunkProgress({ sessionId: progressSessionId, attemptId, type: 'start' });
      try {
        for await (const chunk of this.turnChunks({
          turn,
          options,
          capabilities,
          mappedTools,
          toolsHash,
          inputHash,
          persistent,
          attemptId,
        })) {
          if (chunk.type !== 'usage' && chunk.type !== 'finish') contentEmitted = true;
          yield chunk;
        }
        return;
      } catch (error) {
        if (error?.loopDetected === true) {
          if (loopBreaks >= MAX_LOOP_BREAKS_PER_TURN) {
            throw new LlmError(
              `Flare entered a repetition loop after ${MAX_LOOP_BREAKS_PER_TURN} breaks (${error.detection.reason})`,
              'INVALID_RESPONSE',
            );
          }
          loopBreaks += 1;
          turn = {
            ...baseTurn,
            delta: [
              ...baseTurn.delta,
              {
                role: ROLE.user,
                parts: [{ text: 'You entered a repetition loop. Stop repeating and give a concise direct action or final answer.' }],
              },
            ],
            requireExactPrefix: false,
          };
          continue;
        }
        const rebuildable = error?.rebuildable === true
          && contentEmitted === false
          && attempts === 0;
        if (!rebuildable) throw error;
        attempts += 1;
        const replacedParentId = turn.parentId;
        turn = (await this.createFromHistory(input, mappedTools, cacheSalt, options)).turn;
        // The rebuilt turn is now the base a later loop-break restarts from, and the
        // continuation it replaces is only retired once the replacement exists.
        baseTurn = turn;
        if (replacedParentId !== turn.parentId) this.retireContinuation(replacedParentId);
      }
    }
  }

  async createFromHistory(input, mappedTools, cacheSalt, options) {
    const { prefix, delta } = splitHistory(input);
    const request = {
      messages: await this.mapMessages(prefix, true, new Map()),
      tools: mappedTools,
      cache_salt: cacheSalt,
      prefill: true,
    };
    if (options.reasoningEffort !== undefined) request.reasoning_effort = String(options.reasoningEffort);
    const info = await this.client.createContinuation(request, options.signal);
    return {
      continuation: info,
      turn: {
        parentId: info.continuation_id,
        // Tool results in the delta answer calls declared in the prefix continuation: seed
        // the id→name map from the prefix so the delta names them the same way (review F16).
        delta: await this.mapMessages(delta, true, new Map(), toolNamesFrom(prefix)),
        requireExactPrefix: false,
      },
    };
  }

  /**
   * Mint a temporary continuation for a `/btw` side question when the session has no
   * Flare assistant continuation to fork from (a fresh session, an in-flight first turn,
   * or a session resumed from a non-Flare profile). Leads with the composed trunk system
   * prompt plus the declared wire tool catalog under the session's `cache_salt`, and
   * preserves any prior non-system conversation turns in `messages` so resumed non-Flare
   * sessions and in-flight turns keep their context. When `messages` is empty, this is
   * the exact root record the first real trunk turn will create, so the trunk reuses the
   * prefix cache. The caller owns the id and must retire it when its fork ends.
   */
  async createRootContinuation({ sessionId, systemText, messages = [], signal, reasoningEffort }) {
    const capabilities = await this.capabilities(signal);
    const mappedTools = this.fixedCatalog
      ? buildFlareWireTools(capabilities)
      : mapTools([], capabilities);
    const history = Array.isArray(messages) ? messages : [];
    const tail = history[0]?.role === 'system' ? history.slice(1) : history;
    const input = [
      {
        role: 'system',
        content: [{ type: 'text', text: String(systemText ?? '') }],
        source: { kind: 'system-prompt' },
      },
      ...tail,
    ];
    const request = {
      messages: await this.mapMessages(input, true, new Map()),
      tools: mappedTools,
      cache_salt: `${sessionId}`,
      prefill: true,
    };
    if (reasoningEffort !== undefined) request.reasoning_effort = String(reasoningEffort);
    const info = await this.client.createContinuation(request, signal);
    return typeof info?.continuation_id === 'string' ? info.continuation_id : '';
  }

  async reusableAnchor(input, options, toolsHash) {
    let index = -1;
    for (let at = input.length - 1; at >= 0; at -= 1) {
      if (input[at].role === 'assistant') {
        index = at;
        break;
      }
    }
    if (index < 0) return undefined;
    const message = input[index];
    const source = message.source;
    const envelope = source?.kind === 'model' ? source.replayState : undefined;
    const state = envelope !== null && typeof envelope === 'object' ? envelope.response : undefined;
    if (state === null || typeof state !== 'object'
      || state.v !== 1
      || state.provider !== options.provider
      || state.model !== options.model
      || typeof state.continuationId !== 'string'
      || state.continuationId.length === 0
      || state.toolsHash !== toolsHash
      || (state.reasoningEffort ?? null) !== (options.reasoningEffort ?? null)
      // A continuation id only exists on the server that minted it: after an endpoint
      // switch (`/servers`) an old replayState can never be resumed (older states
      // predate the field and are trusted as before).
      || (state.baseURL !== undefined && state.baseURL !== this.client.baseURL)) {
      return undefined;
    }
    const prefix = await this.mapMessages(input.slice(0, index), false, new Map());
    if (fingerprint(prefix) !== state.inputHash) return undefined;
    if (hashBlocks(message.content) !== state.assistantHash) return undefined;
    return { index, message, state };
  }

  /**
   * The continuation id persisted on the newest assistant message, reusable or not.
   *
   * A continuation id only exists on the server that minted it: when the state's
   * `baseURL` names a different endpoint (a `/servers` switch happened since), the id
   * belongs to the old server and must not be retired against the new one (older states
   * predate the field and are trusted as before).
   */
  lastAssistantContinuationId(input) {
    for (let at = input.length - 1; at >= 0; at -= 1) {
      const message = input[at];
      if (message?.role !== 'assistant') continue;
      const envelope = message.source?.kind === 'model' ? message.source.replayState : undefined;
      const state = envelope !== null && typeof envelope === 'object' ? envelope.response : undefined;
      const id = state !== null && typeof state === 'object' ? state.continuationId : undefined;
      if (typeof id !== 'string' || id.length === 0) return undefined;
      const baseURL = state !== null && typeof state === 'object' ? state.baseURL : undefined;
      if (typeof baseURL === 'string' && baseURL !== this.client.baseURL) return undefined;
      return id;
    }
    return undefined;
  }

  /**
   * Delete a superseded trunk continuation record. This is a plain record delete —
   * no prefix-cache eviction, because flare-code evicts KV only for worker branches
   * and the shared trunk prefix is what every fork reuses. A missing record comes
   * back as NOT_FOUND and is swallowed; an id a fork still names is deleted when
   * that fork's pin releases.
   */
  retireContinuation(continuationId) {
    retireContinuationState(continuationId, () => {
      Promise.resolve(this.client.deleteContinuation(continuationId)).catch(() => {});
    });
  }

  async *turnChunks({
    turn, options, capabilities, mappedTools, toolsHash, inputHash, persistent, attemptId,
  }) {
    const start = {
      parent_continuation_id: turn.parentId,
      delta_messages: turn.delta,
      parallel_tool_calls: true,
      require_exact_prefix: turn.requireExactPrefix,
    };
    if (this.fixedCatalog) {
      const catalogNames = new Set(mappedTools.map(tool => tool.name));
      const offered = options.tools === undefined
        ? MAIN_ALLOWED_TOOLS
        : options.tools.map(tool => tool.name).filter(name => catalogNames.has(name));
      const allowed = offered.filter(name => catalogNames.has(name));
      if (strictToolsEnabled(capabilities)) {
        // Always send the restriction, even for an empty list: the wire catalog is shared
        // with every worker branch, so omitting `tool_choice` when the caller offers no
        // tools leaves the whole declared catalog — the root's `scout`/`audit`/`modify`
        // included — callable on this turn (review F14).
        start.tool_choice = allowedToolChoice(allowed, false);
      }
    }
    if (options.reasoningEffort !== undefined) start.reasoning_effort = String(options.reasoningEffort);
    if (options.maxTokens !== undefined) start.max_output_tokens = options.maxTokens;
    if (typeof options.temperature === 'number') start.sampling = { temperature: options.temperature };

    const assembler = new BlockAssembler();
    const out = [];
    const emit = (chunk) => {
      assembler.push(chunk);
      out.push(chunk);
      return chunk;
    };
    const loopGuard = new LoopGuard();
    const previewSessionId = persistent && typeof options.sessionId === 'string' ? options.sessionId : undefined;
    const emitPreview = (type, text) => {
      if (previewSessionId !== undefined && attemptId !== undefined) {
        this.emitTrunkProgress({ sessionId: previewSessionId, attemptId, type, text });
      }
    };
    let nextIndex = 0;
    let text;
    let reasoning;
    const calls = new Map();
    let completed;
    // The endpoint that answers this turn; a switch mid-turn must not relabel its replay.
    const clientBaseURL = this.client.baseURL;
    for await (const event of this.client.sessionTurn(start, options.signal)) {
      if (event.reasoning_delta) {
        if (reasoning === undefined) {
          const index = nextIndex++;
          reasoning = { index, text: '' };
          emit({ type: 'block-start', index, blockType: 'reasoning' });
        }
        reasoning.text += event.reasoning_delta.text;
        const detection = loopGuard.pushReasoning(event.reasoning_delta.text);
        if (detection !== undefined) throw new LoopDetectedError(detection);
        emitPreview('reasoning-delta', event.reasoning_delta.text);
        emit({ type: 'reasoning-delta', index: reasoning.index, text: event.reasoning_delta.text });
      } else if (event.text_delta) {
        if (text === undefined) {
          const index = nextIndex++;
          text = { index, text: '' };
          emit({ type: 'block-start', index, blockType: 'text' });
        }
        text.text += event.text_delta.text;
        const detection = loopGuard.pushText(event.text_delta.text);
        if (detection !== undefined) throw new LoopDetectedError(detection);
        emitPreview('text-delta', event.text_delta.text);
        emit({ type: 'text-delta', index: text.index, text: event.text_delta.text });
      } else if (event.tool_call_delta) {
        const delta = event.tool_call_delta;
        const callIndex = Number(delta.call_index ?? 0);
        const entry = calls.get(callIndex) ?? { id: '', name: '', arguments: '', argumentsJson: '' };
        if (typeof delta.id === 'string' && delta.id.length > 0) entry.id = delta.id;
        if (typeof delta.name === 'string' && delta.name.length > 0) entry.name = delta.name;
        if (typeof delta.arguments_delta === 'string') entry.arguments += delta.arguments_delta;
        if (delta.completed && typeof delta.arguments_json === 'string' && delta.arguments_json.length > 0) {
          entry.argumentsJson = delta.arguments_json;
        }
        if (typeof delta.arguments_delta === 'string' && delta.arguments_delta.length > 0) {
          const detection = loopGuard.pushToolArgs(callIndex, entry.name || delta.name || '', delta.arguments_delta);
          if (detection !== undefined) throw new LoopDetectedError(detection);
        }
        calls.set(callIndex, entry);
      } else if (event.error) {
        const failure = new LlmError(
          `Flare turn failed (${event.error.code}): ${event.error.message}`,
          'SERVER',
        );
        failure.rebuildable = event.error.code === 'failed_precondition' || event.error.code === 'not_found';
        throw failure;
      } else if (event.completed) {
        completed = event.completed;
        break;
      }
    }
    if (completed === undefined) throw new LlmError('Flare turn ended without completion', 'STREAM_CLOSED');
    if (reasoning !== undefined) {
      emit({
        type: 'block-end',
        index: reasoning.index,
        block: { type: 'reasoning', text: reasoning.text },
      });
    }
    if (text !== undefined) {
      emit({ type: 'block-end', index: text.index, block: { type: 'text', text: text.text } });
    }
    const orderedCalls = [...calls.entries()].sort((left, right) => left[0] - right[0]);
    for (const [callIndex, entry] of orderedCalls) {
      const name = entry.name;
      if (name.length === 0) continue;
      const id = entry.id.length > 0 ? entry.id : `call-${callIndex}`;
      const parameters = entry.argumentsJson.length > 0 ? entry.argumentsJson : entry.arguments;
      const args = parameters.length > 0 ? parameters : '{}';
      const index = nextIndex++;
      emit({ type: 'block-start', index, blockType: 'tool-call' });
      emit({ type: 'tool-call-delta', index, id, name, argumentsDelta: args });
      emit({ type: 'block-end', index, block: { type: 'tool-call', id, name, arguments: args } });
    }
    const blocks = assembler.blocks();
    if (blocks.length === 0) throw new LlmError('Flare returned an empty response', 'EMPTY_RESPONSE');
    const promptTokens = Number(completed.prompt_tokens ?? 0);
    const reusedTokens = Number(completed.reused_tokens ?? 0);
    const outputTokens = Number(completed.output_tokens ?? 0);
    const usage = {
      inputTokens: Math.max(0, promptTokens - reusedTokens),
      outputTokens,
      cacheReadTokens: reusedTokens,
      totalTokens: promptTokens + outputTokens,
    };
    const continuationId = completed.continuation?.continuation_id ?? '';
    if (persistent && continuationId.length > 0 && typeof options.sessionId === 'string') {
      recordTrunkLeaf(options.sessionId, continuationId);
    }
    const replay = persistent && continuationId.length > 0
      ? {
          response: {
            v: 1,
            provider: options.provider,
            model: options.model,
            continuationId,
            toolsHash,
            inputHash,
            reasoningEffort: options.reasoningEffort ?? null,
            assistantHash: hashBlocks(blocks),
            promptTokens,
            baseURL: clientBaseURL,
          },
        }
      : undefined;
    const reason = finishReason(completed.finish_reason, blocks.some(block => block.type === 'tool-call'));
    if (persistent) recordPromptTokens(options.sessionId, promptTokens, capabilities.max_model_len);
    emit({ type: 'usage', usage });
    emit(replay === undefined ? { type: 'finish', reason } : { type: 'finish', reason, replayState: replay });
    for (const chunk of out) yield chunk;
  }

  /**
   * Map DSH messages onto wire parts.
   *
   * `seedToolNames` carries the call-id→name map of the history before `messages`
   * (`{@link toolNamesFrom}`) — required whenever `messages` is a suffix whose tool results
   * answer calls declared earlier, so the delta naming matches full-history mapping
   * (review F16).
   * @param {any[]} messages
   * @param {boolean} wire
   * @param {Map<string, string>} imageCache
   * @param {Map<string, string>} [seedToolNames]
   */
  async mapMessages(messages, wire, imageCache, seedToolNames = undefined) {
    const toolNames = new Map(seedToolNames ?? []);
    for (const message of messages) {
      for (const block of message.content) {
        if (block.type === 'tool-call' && typeof block.id === 'string') {
          toolNames.set(block.id, block.name);
        }
      }
    }
    const mapped = [];
    for (const message of messages) {
      if (message.role === 'tool') {
        const callId = message.toolCallId ?? message.source?.callId ?? '';
        const texts = [];
        const images = [];
        for (const block of message.content) {
          if (block.type === 'text') texts.push(block.text);
          else if (block.type === 'image') images.push(await this.imageUrl(block.attachment, wire, imageCache));
          else if (block.type === 'file') texts.push(`[file: ${block.attachment?.name ?? 'attachment'}]`);
        }
        mapped.push({
          role: ROLE.tool,
          parts: [{
            tool_result: {
              id: callId,
              name: toolNames.get(callId) ?? '',
              content: texts.join('\n'),
              is_error: message.isError === true,
              image_urls: images,
            },
          }],
        });
        continue;
      }
      const parts = [];
      for (const block of message.content) {
        switch (block.type) {
          case 'text':
            parts.push({ text: block.text });
            break;
          case 'reasoning':
            parts.push({ reasoning: block.text });
            break;
          case 'image':
            parts.push({ image_url: await this.imageUrl(block.attachment, wire, imageCache) });
            break;
          case 'tool-call':
            parts.push({
              tool_call: {
                id: block.id,
                name: block.name,
                arguments_json: typeof block.arguments === 'string' ? block.arguments : '{}',
              },
            });
            break;
          case 'tool-addition':
            parts.push({ text: `[tool added: ${block.toolName}]` });
            break;
          case 'tool-removal':
            parts.push({ text: `[tool removed: ${block.toolName}]` });
            break;
          case 'file':
            parts.push({ text: `[file: ${block.attachment?.name ?? 'attachment'}]` });
            break;
          default:
            throw new LlmError(`llm-flare: unsupported content block "${block.type}"`, 'UNSUPPORTED_CONTENT');
        }
      }
      if (parts.length === 0) parts.push({ text: '' });
      mapped.push({ role: ROLE[message.role], parts });
    }
    return mapped;
  }

  async imageUrl(attachment, wire, imageCache) {
    if (!wire) {
      return `flare-image:${attachment.attachmentId}:${attachment.mediaType}:${attachment.width}x${attachment.height}`;
    }
    if (imageCache.has(attachment.attachmentId)) return imageCache.get(attachment.attachmentId);
    const attachments = this.ctx.get('attachments');
    if (attachments === undefined) {
      throw new LlmError('llm-flare: image input requires the attachment service', 'UNSUPPORTED_CONTENT');
    }
    const stored = await attachments.readImage(attachment);
    const url = `data:${stored.ref.mediaType};base64,${Buffer.from(stored.data).toString('base64')}`;
    imageCache.set(attachment.attachmentId, url);
    return url;
  }

  close() {
    this.client.close();
  }
}
