/** DSH model adapter backed by Flare's continuation-gRPC service. */
import { createHash, randomUUID } from 'node:crypto';
import { importHostDsh } from './host-dsh.js';
import { FlareClient } from './client.js';

const { BlockAssembler, LlmAdapter, LlmError } = await importHostDsh('@deepseek-ai/dsh-llm');
import {
  MAIN_ALLOWED_TOOLS,
  MIN_KEPT_REASONING_CHARS,
  allowedToolChoice,
  buildFlareWireTools,
  strictToolsEnabled,
  supportsContinueFinalMessage,
} from './catalog.js';
export { MIN_KEPT_REASONING_CHARS, supportsContinueFinalMessage };
import { LoopGuard } from './loop-guard.js';
import { normalizeServerUrl } from './discovery.js';
import {
  TRUNK_REPEAT_NUDGE,
  TRUNK_REPEAT_WARNING,
  TrunkRepeatGuard,
  toolCallSignatureFromBlocks,
} from './trunk-repeat-guard.js';
export {
  TRUNK_REPEAT_ERROR_INFO,
  TRUNK_REPEAT_NUDGE,
  TRUNK_REPEAT_WARNING,
  TrunkRepeatGuard,
  toolCallSignatureFromBlocks,
} from './trunk-repeat-guard.js';
import {
  hasActiveContinuationPins,
  recordPromptTokens,
  recordTrunkLeaf,
  retireContinuation as retireContinuationState,
} from './state.js';

const MAX_LOOP_BREAKS_PER_TURN = 2;
/**
 * Ceiling on one native answer format payload (`schema` / `grammar`), in UTF-8 bytes —
 * the same 256 KiB limit the CLI's `--output-schema` / `--output-lark` flags enforce
 * (`MAX_EXEC_ANSWER_FORMAT_BYTES`). Rejected here as well so an oversized JSON-RPC
 * payload never reaches the per-session format store (kahawai audit M4).
 */
export const MAX_ANSWER_FORMAT_BYTES = 256 * 1024;
/**
 * Ceiling on `max_output_tokens`: the Helios wire field is uint32, so a value above
 * 0xFFFFFFFF wraps to 0 there and the server silently applies its own default
 * (v0.6.4 L05). `--max-tokens` rejects it at the CLI too; this is the last gate before
 * the field is serialized on either StartTurn path.
 */
export const MAX_OUTPUT_TOKENS = 0xFFFFFFFF;

/**
 * Validate a caller's `maxTokens` option before it is serialized as `max_output_tokens`.
 * Only a positive integer inside the uint32 range reaches the wire.
 */
export function validateMaxOutputTokens(maxTokens) {
  if (typeof maxTokens !== 'number' || !Number.isInteger(maxTokens) || maxTokens <= 0 || maxTokens > MAX_OUTPUT_TOKENS) {
    throw new LlmError(
      `llm-flare: maxTokens must be a positive integer up to ${MAX_OUTPUT_TOKENS} (got ${JSON.stringify(maxTokens)})`,
      'INVALID_MAX_TOKENS',
    );
  }
  return maxTokens;
}

/**
 * How long a cached `GetCapabilities` answer stays fresh: the budget followers and the
 * model metadata read it from here, and a fresh read is one coalesced RPC (v0.6.2 P5).
 */
const CAPABILITIES_CACHE_TTL_MS = 30_000;
/**
 * How long `resolveModel` waits for the startup capability warmup before answering
 * `initialize` with optimistic model metadata anyway. The warmup begins when the plugin
 * applies, so a healthy endpoint has usually answered by the time `initialize` arrives;
 * this grace keeps its context window and reasoning efforts when it is merely a few
 * milliseconds behind, and an unresponsive endpoint costs at most this much (v0.6.2 P5).
 */
const CAPABILITIES_INIT_GRACE_MS = 100;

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

/** Wire `finish_reason` values that name a tool-call stop. */
const FINISH_TOOL_REASONS = new Set(['tool_calls', 'tool_use', 'tool-calls']);
/** Wire `finish_reason` values that name a token/limit truncation. */
const FINISH_LIMIT_REASONS = new Set([
  'length', 'max_tokens', 'max-tokens', 'max_output_tokens', 'max-output-tokens', 'maxtokens',
  'token_limit', 'content_filter', 'content-filter',
]);
/** Wire `finish_reason` values that name an aborted/cancelled turn. */
const FINISH_ABORT_REASONS = new Set(['cancelled', 'canceled', 'aborted']);
/** Wire `finish_reason` values that name a clean end of turn. */
const FINISH_STOP_REASONS = new Set(['stop', 'end_turn', 'end-turn', 'stop_sequence', 'completed']);

/**
 * Map a wire `finish_reason` onto DSH's {@link FinishReason} vocabulary.
 *
 * Every reason outside the enumerated sets is an `error` (v0.6.4 M12): defaulting an
 * unrecognized or empty `finish_reason` to `stop` reported `finish_reason: 'error'`,
 * `'cancelled'` or `'max_output_tokens'` as a cleanly completed turn (`dst exec` exit 0).
 * An empty `finish_reason` still allows the structural tool-call signal to name the stop,
 * because servers that omit the field rely on the blocks alone.
 * @param {unknown} raw
 * @param {boolean} hasToolCallsValue
 * @returns {{ kind: 'stop' } | { kind: 'tool-calls' } | { kind: 'max-tokens' } | { kind: 'aborted', failure: { code: string, message: string } } | { kind: 'error', failure: { code: string, message: string } }}
 */
export function finishReason(raw, hasToolCallsValue) {
  const norm = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  if (FINISH_TOOL_REASONS.has(norm)) return { kind: 'tool-calls' };
  if (FINISH_LIMIT_REASONS.has(norm)) return { kind: 'max-tokens' };
  if (FINISH_ABORT_REASONS.has(norm)) {
    return { kind: 'aborted', failure: { code: 'ABORTED', message: `Flare turn finished with ${norm}` } };
  }
  if (FINISH_STOP_REASONS.has(norm)) return hasToolCallsValue ? { kind: 'tool-calls' } : { kind: 'stop' };
  if (norm.length === 0) {
    return hasToolCallsValue
      ? { kind: 'tool-calls' }
      : { kind: 'error', failure: { code: 'FINISH_ERROR', message: 'Flare turn completed without a finish_reason' } };
  }
  return {
    kind: 'error',
    failure: { code: 'FINISH_ERROR', message: `Flare turn finished with unrecognized reason: ${String(raw)}` },
  };
}

function requestInput(options) {
  if (options.system === undefined) return [...options.messages];
  return [
    { role: 'system', content: [{ type: 'text', text: options.system }], source: { kind: 'system-prompt' } },
    ...options.messages,
  ];
}

/** Stable identity of the latest user turn, so repeat state resets on a new prompt. */
function trunkRepeatUserKey(messages) {
  const list = Array.isArray(messages) ? messages : [];
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const message = list[i];
    if (message?.role !== 'user') continue;
    const content = Array.isArray(message.content)
      ? message.content
      : [{ type: 'text', text: String(message.content ?? '') }];
    return `${i}:${hashBlocks(content)}`;
  }
  return 'no-user';
}

/**
 * Validate and normalize one native answer format (`flare/set-answer-format` payload).
 *
 * Shapes mirror flare-code's `AnswerFormat`: `{ kind: 'none' }`, `{ kind: 'json_object' }`,
 * `{ kind: 'json_schema', schema }` and `{ kind: 'lark', grammar }`. Returns `undefined`
 * for anything malformed so the bridge boundary can reject it cleanly.
 * @param {unknown} format
 * @returns {{ kind: 'none' } | { kind: 'json_object' } | { kind: 'json_schema', schema: string } | { kind: 'lark', grammar: string } | undefined}
 */
export function normalizeAnswerFormat(format) {
  if (format === null || typeof format !== 'object' || Array.isArray(format)) return undefined;
  const record = /** @type {Record<string, unknown>} */ (format);
  const kind = record.kind;
  const keys = Object.keys(record);
  if (kind === 'none' || kind === 'json_object') {
    return keys.every(key => key === 'kind') ? { kind } : undefined;
  }
  if (kind === 'json_schema') {
    if (!keys.every(key => key === 'kind' || key === 'schema')) return undefined;
    if (typeof record.schema !== 'string' || record.schema.trim().length === 0) return undefined;
    // Same 256 KiB UTF-8 ceiling the CLI applies (`--output-schema`): an oversized schema
    // would otherwise be stored by the adapter and sent with every following StartTurn
    // (kahawai audit M4).
    if (Buffer.byteLength(record.schema, 'utf8') > MAX_ANSWER_FORMAT_BYTES) return undefined;
    let parsed;
    try {
      parsed = JSON.parse(record.schema);
    } catch {
      return undefined;
    }
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined;
    return { kind: 'json_schema', schema: record.schema };
  }
  if (kind === 'lark') {
    if (!keys.every(key => key === 'kind' || key === 'grammar')) return undefined;
    if (typeof record.grammar !== 'string' || record.grammar.trim().length === 0) return undefined;
    if (Buffer.byteLength(record.grammar, 'utf8') > MAX_ANSWER_FORMAT_BYTES) return undefined;
    return { kind: 'lark', grammar: record.grammar };
  }
  return undefined;
}

/**
 * The `[OUTPUT FORMAT]` user-delta instruction describing the required final answer.
 *
 * Matches flare-code's `AnswerFormat::prompt_instruction`: because message 0 (`system`)
 * stays byte-identical to preserve the server's KV prefix cache, the format has to travel
 * in the user turn's delta so the model knows how to satisfy the constraint once tool
 * calls finish.
 * @param {{ kind: string, schema?: string, grammar?: string } | undefined} format
 * @returns {string | undefined}
 */
export function answerFormatInstruction(format) {
  if (format === undefined || format === null) return undefined;
  switch (format.kind) {
    case 'json_object':
      return '[OUTPUT FORMAT] After all tool calls complete, respond ONLY with a valid JSON object (no Markdown fences or surrounding prose).';
    case 'json_schema':
      return `[OUTPUT FORMAT] After all tool calls complete, respond ONLY with a JSON value matching this exact JSON Schema (no Markdown fences or surrounding prose):\n${format.schema ?? ''}`;
    case 'lark':
      return `[OUTPUT FORMAT] After all tool calls complete, your final answer must match this exact Lark grammar:\n${format.grammar ?? ''}`;
    default:
      return undefined;
  }
}

/**
 * The StartTurn `answer_constraint` for one answer format, or `undefined` for `none`.
 * @param {{ kind: string, schema?: string, grammar?: string } | undefined} format
 * @returns {Record<string, unknown> | undefined}
 */
export function answerConstraintFor(format) {
  if (format === undefined || format === null) return undefined;
  switch (format.kind) {
    case 'json_object':
      return { json_object: true };
    case 'json_schema':
      return { json_schema: format.schema };
    case 'lark':
      return { lark: format.grammar };
    default:
      return undefined;
  }
}

/**
 * Append the `[OUTPUT FORMAT]` instruction to the user message a delta carries.
 *
 * Only delta messages are touched — message 0 (`system`) is never rewritten, so the
 * server's KV prefix cache still hits on every turn. A delta with no user message (a
 * tool-result continuation) is left alone: the instruction already rides the user turn
 * that opened this generate cycle.
 * @param {any[]} delta wire delta messages
 * @param {string | undefined} instruction
 * @returns {any[]}
 */
function withFormatInstruction(delta, instruction) {
  if (instruction === undefined || !Array.isArray(delta)) return delta;
  let index = -1;
  for (let at = delta.length - 1; at >= 0; at -= 1) {
    if (delta[at]?.role === ROLE.user) {
      index = at;
      break;
    }
  }
  if (index < 0) return delta;
  const message = delta[index];
  const parts = Array.isArray(message.parts) ? [...message.parts] : [];
  let appended = false;
  for (let at = parts.length - 1; at >= 0; at -= 1) {
    const part = parts[at];
    if (part !== null && typeof part === 'object' && typeof part.text === 'string') {
      parts[at] = { ...part, text: `${part.text}\n\n${instruction}` };
      appended = true;
      break;
    }
  }
  if (!appended) parts.push({ text: instruction });
  const next = [...delta];
  next[index] = { ...message, parts };
  return next;
}

export class FlareAdapter extends LlmAdapter {
  constructor(ctx, config) {
    super();
    this.ctx = ctx;
    this.config = config;
    this.fixedCatalog = config.catalog === 'flare';
    this.capabilitiesCache = undefined;
    /**
     * The in-flight `GetCapabilities` read every concurrent caller shares (v0.6.2 P5).
     *
     * `followParallelBudget` warms the cache when the plugin applies, and `initialize`
     * (via `resolveModel`) and the first turn ask again moments later: coalescing them on
     * one promise means a launch issues one RPC instead of two concurrent ones. Cleared
     * the moment the read settles, and dropped on a `/servers` switch so no caller joins a
     * read that belongs to the previous endpoint.
     * @type {Promise<any> | undefined}
     */
    this.capabilitiesPromise = undefined;
    /**
     * The shared state behind {@link capabilitiesPromise}: the underlying RPC runs on its
     * own `AbortController` (never a single caller's signal) and every waiter is
     * ref-counted, so one caller aborting never cancels an unaborted caller's read and the
     * shared RPC is cancelled only once every active waiter has aborted.
     * @type {{ promise: Promise<any>, controller: AbortController, waiters: number } | undefined}
     */
    this.capabilitiesShare = undefined;
    this.trunkSeq = 0;
    this.trunkRepeatGuard = new TrunkRepeatGuard();
    this.trunkProgressListeners = new Set();
    this.capabilityListeners = new Set();
    /**
     * Per-session native answer formats (`sessionId -> { kind, schema?, grammar? }`), set
     * through the bridge's `flare/set-answer-format` verb before a session's first prompt
     * (`dst exec --output-schema` / `--output-lark` / `--output-json`). An absent entry
     * means an unconstrained answer; the bridge clears the entry when the session closes.
     * @type {Map<string, { kind: string, schema?: string, grammar?: string }>}
     */
    this.answerFormats = new Map();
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
   * Set one session's native answer format (`{ kind: 'none' }` clears it).
   *
   * Called through the bridge's `flare/set-answer-format` verb before the session's
   * first prompt. The next trunk turn for that session reads it and applies the format's
   * `answer_constraint` / `[OUTPUT FORMAT]` instruction.
   * @param {string} sessionId
   * @param {unknown} format
   */
  setAnswerFormat(sessionId, format) {
    if (typeof sessionId !== 'string' || sessionId.length === 0) {
      throw new TypeError('sessionId must be a non-empty string');
    }
    const normalized = normalizeAnswerFormat(format);
    if (normalized === undefined) throw new TypeError('format must be a valid answer format');
    if (normalized.kind === 'none') this.answerFormats.delete(sessionId);
    else this.answerFormats.set(sessionId, normalized);
    return normalized;
  }

  /** The native answer format a session has, or `undefined` when unconstrained. */
  answerFormat(sessionId) {
    if (typeof sessionId !== 'string') return undefined;
    return this.answerFormats.get(sessionId);
  }

  /** Drop a session's answer format (called on `session/close` so the map cannot grow unbounded). */
  clearAnswerFormat(sessionId) {
    if (typeof sessionId !== 'string') return;
    this.answerFormats.delete(sessionId);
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
    this.trunkRepeatGuard?.resetAll();
    // A new generation: any capability read still in flight against the old client is
    // stale and must not repopulate the cache or re-emit for this server.
    this.endpointGen += 1;
    // Nobody may join a read that was started against the previous endpoint: the probe's
    // own answer becomes the cache right below. The stale read keeps running for its own
    // waiters (it holds its share through its local reference), but it is no longer this
    // adapter's in-flight read.
    this.capabilitiesPromise = undefined;
    this.capabilitiesShare = undefined;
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

  /**
   * Model metadata for `initialize` / `llm/model`.
   *
   * `dsh`'s `initialize` calls this through `resolveCallConfig`, so a blocking capability
   * read here put every millisecond of network RTT — or an offline endpoint's connection
   * error — on the launch path (`dst -p flare` could not start offline to let the user
   * switch servers via `/servers`). With the cache cold, the startup warmup gets only a
   * short grace ({@link capabilitiesForInit}); if it has not answered by then the model is
   * described optimistically from its configured name and the warmup keeps running in the
   * background with its error swallowed. Real turns (`generate`) still `await` the
   * capabilities before the first request, so a broken endpoint reports its transport
   * failure where it matters (v0.6.2 P5).
   */
  async resolveModel(provider, model, signal) {
    const cached = this.capabilitiesCache !== undefined
      && Date.now() - this.capabilitiesCache.at < CAPABILITIES_CACHE_TTL_MS
      ? this.capabilitiesCache.value
      : await this.capabilitiesForInit();
    return this.modelInfo(provider, model, cached ?? {});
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
    if (this.capabilitiesCache !== undefined && now - this.capabilitiesCache.at < CAPABILITIES_CACHE_TTL_MS) {
      return this.capabilitiesCache.value;
    }
    if (signal?.aborted) throw new LlmError('Flare request was aborted', 'ABORTED');
    // Coalesce: one in-flight read serves every concurrent caller (the startup budget warm
    // and `initialize`'s resolveModel, then the first turn), so a launch issues one
    // GetCapabilities RPC instead of two concurrent ones (v0.6.2 P5).
    //
    // The shared read runs on its own AbortController and every waiter is ref-counted
    // (startup audit M1): a caller's signal cancels only that caller's wait — an aborting
    // initiator never cross-cancels an unaborted joiner, and an aborting joiner is released
    // at once instead of being ignored until the initiator's read finishes. The underlying
    // RPC is cancelled only once every active waiter has aborted.
    let share = this.capabilitiesShare;
    if (share === undefined || this.capabilitiesPromise !== share.promise) {
      // Capture the generation (and client) before awaiting: a `/servers` switch can commit
      // while this read is in flight, and an old server's answer must never poison the new
      // server's cache or re-emit capabilities for it.
      const gen = this.endpointGen;
      const client = this.client;
      const controller = new AbortController();
      const promise = (async () => {
        const value = await client.getCapabilities(controller.signal);
        if (gen === this.endpointGen) {
          this.capabilitiesCache = { at: Date.now(), value };
          this.emitCapabilities(value);
        }
        return value;
      })();
      share = { promise, controller, waiters: 0 };
      this.capabilitiesShare = share;
      this.capabilitiesPromise = promise;
      const clear = () => {
        // Only clear our own slot: a `/servers` switch drops it (or the new endpoint's read
        // replaces it), and a stale settle must not wipe that later read.
        if (this.capabilitiesPromise === promise) {
          this.capabilitiesPromise = undefined;
          this.capabilitiesShare = undefined;
        }
      };
      promise.then(clear, clear);
    }
    const waiting = share;
    waiting.waiters += 1;
    let settled = false;
    let onAbort;
    /** Leave the waiter set exactly once, always detaching this caller's abort listener. */
    const release = (aborted) => {
      if (settled) return;
      settled = true;
      if (onAbort !== undefined) signal?.removeEventListener('abort', onAbort);
      waiting.waiters -= 1;
      if (aborted && waiting.waiters === 0) {
        // Every active waiter has aborted: cancel the shared RPC and detach it so the next
        // caller starts a fresh read instead of joining one that is being cancelled.
        if (this.capabilitiesShare === waiting) {
          this.capabilitiesPromise = undefined;
          this.capabilitiesShare = undefined;
        }
        waiting.controller.abort();
      }
    };
    if (signal === undefined || signal === null) {
      try {
        return await waiting.promise;
      } finally {
        release(false);
      }
    }
    return await new Promise((resolve, reject) => {
      onAbort = () => {
        release(true);
        reject(new LlmError('Flare request was aborted', 'ABORTED'));
      };
      signal.addEventListener('abort', onAbort, { once: true });
      waiting.promise.then(
        (value) => {
          release(false);
          resolve(value);
        },
        (error) => {
          release(false);
          reject(error);
        },
      );
    });
  }

  /**
   * Capabilities for `initialize`, bounded by a short grace period.
   *
   * The warmup `followParallelBudget` starts when the plugin applies usually answers before
   * `initialize` arrives; waiting briefly for it keeps the model's context window and
   * reasoning efforts in `initialize`'s validation. A slow or offline endpoint falls through
   * to the caller's optimistic model metadata instead of blocking the launch (v0.6.2 P5).
   * @returns the capabilities when they arrive in time, else `undefined`.
   */
  async capabilitiesForInit() {
    let timer;
    const grace = new Promise((resolve) => {
      timer = setTimeout(() => resolve(undefined), CAPABILITIES_INIT_GRACE_MS);
      // The grace timer must never hold the process open by itself.
      if (typeof timer.unref === 'function') timer.unref();
    });
    try {
      return (await Promise.race([this.capabilities(), grace])) ?? undefined;
    } catch {
      // Offline or refused: the caller answers optimistically and the first real use
      // reports the transport failure.
      return undefined;
    } finally {
      clearTimeout(timer);
    }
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

  /**
   * Consume a pending repeated-tool-call denial nudge for a DSH `tools/pre-execute`
   * execution. Returns the nudge reason when this call was part of a third consecutive
   * identical trunk round, otherwise undefined.
   */
  consumeTrunkRepeatNudge(exec) {
    try {
      return this.trunkRepeatGuard?.consumeNudge(exec);
    } catch {
      return undefined;
    }
  }

  /** Clear cross-round repeat state for one session (or the stateless key). */
  resetTrunkRepeatState(sessionId) {
    try {
      this.trunkRepeatGuard?.reset(typeof sessionId === 'string' ? sessionId : '');
    } catch {
      /* resetting repeat state is best effort */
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
    // Native structured output for this session (`flare/set-answer-format`): the format's
    // `[OUTPUT FORMAT]` instruction rides the user delta (never message 0 `system`, so the
    // server's KV prefix cache still hits). Deferred Lark leaves the user turn untouched
    // here — its instruction is sent with the constrained finalization turn once a
    // tool-free answer arrives (flare-code's `defer_lark_answer`).
    // Only the persistent trunk (`purpose === undefined`) carries the session's answer format:
    // an auxiliary call such as `purpose: 'compaction'` summarizes in handoff prose, and a
    // schema constraint there makes `FlareCompactionEngine.summarize` return schema JSON
    // instead of a summary (v0.6.4 M09).
    const answerFormat = persistent ? this.answerFormat(options.sessionId) : undefined;
    const activeFormat = answerFormat !== undefined && answerFormat.kind !== 'none' ? answerFormat : undefined;
    const deferLark = activeFormat !== undefined && activeFormat.kind === 'lark' && strictToolsEnabled(capabilities);
    if (activeFormat !== undefined && !deferLark) {
      turn = { ...turn, delta: withFormatInstruction(turn.delta, answerFormatInstruction(activeFormat)) };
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
          ...(activeFormat === undefined ? {} : { answerFormat: activeFormat }),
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
          const cleanReasoning = typeof error.detection?.cleanReasoning === 'string'
            ? error.detection.cleanReasoning
            : (typeof error.detection?.preLoopPrefix === 'string' ? error.detection.preLoopPrefix : '');
          const keptChars = Array.from(cleanReasoning).length;
          const useContinue = activeFormat === undefined
            && supportsContinueFinalMessage(capabilities, {
              strictTools: strictToolsEnabled(capabilities),
            })
            && keptChars >= MIN_KEPT_REASONING_CHARS;
          this.emitTrunkProgress({
            ...(progressSessionId === undefined ? {} : { sessionId: progressSessionId }),
            ...(attemptId === undefined ? {} : { attemptId }),
            type: 'loop-broken',
            reason: typeof error.detection?.reason === 'string' ? error.detection.reason : '',
            keptReasoningChars: useContinue ? keptChars : 0,
          });
          if (useContinue) {
            // Carry the clean pre-loop reasoning as an assistant delta and resume the
            // server's final message with `continue_final_message = "content"`.
            turn = {
              ...baseTurn,
              delta: [
                ...baseTurn.delta,
                { role: ROLE.assistant, parts: [{ reasoning: cleanReasoning }] },
              ],
              requireExactPrefix: false,
              continueFinalMessage: 'content',
              keptBreakReasoning: cleanReasoning,
            };
          } else {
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
              // `continue_final_message` recovery resumes a previous final message, which a
              // constrained answer cannot do (flare-code suppresses it whenever an answer
              // format is active): the recovery delta above is the only nudge.
              ...(activeFormat === undefined ? {} : { continueFinalMessage: '' }),
            };
          }
          continue;
        }
        const rebuildable = error?.rebuildable === true
          && contentEmitted === false
          && attempts === 0;
        if (!rebuildable) throw error;
        attempts += 1;
        const replacedParentId = turn.parentId;
        turn = (await this.createFromHistory(input, mappedTools, cacheSalt, options)).turn;
        // The rebuilt continuation starts from the undecorated history, so the format
        // instruction has to ride its delta again.
        if (activeFormat !== undefined && !deferLark) {
          turn = { ...turn, delta: withFormatInstruction(turn.delta, answerFormatInstruction(activeFormat)) };
        }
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
   * Delete a superseded continuation record. By default this is a plain record delete
   * with no prefix-cache eviction: trunk continuations are not ephemeral and the shared
   * trunk prefix is what every fork reuses. Passing `{ evictPrefixCache: true,
   * evictStopContinuationId }` deletes an ephemeral branch (a superseded deferred-Lark
   * draft): Helios evicts its unpinned VRAM checkpoints strictly beyond the stop
   * boundary, keeping the trunk prefix warm. A missing record comes back as NOT_FOUND
   * and is swallowed; an id a fork still names is deleted when that fork's pin releases.
   *
   * @param {string} continuationId
   * @param {{ evictPrefixCache?: boolean, evictStopContinuationId?: string }} [options]
   */
  retireContinuation(continuationId, options = undefined) {
    retireContinuationState(continuationId, () => {
      const deleteOptions = options?.evictPrefixCache === true
        ? {
            evictPrefixCache: true,
            ...(typeof options.evictStopContinuationId === 'string'
              && options.evictStopContinuationId.length > 0
              ? { evictStopContinuationId: options.evictStopContinuationId }
              : {}),
          }
        : undefined;
      Promise.resolve(deleteOptions === undefined
        ? this.client.deleteContinuation(continuationId)
        : this.client.deleteContinuation(continuationId, undefined, deleteOptions)).catch(() => {});
    });
  }

  async *turnChunks({
    turn, options, capabilities, mappedTools, toolsHash, inputHash, persistent, attemptId, answerFormat = undefined,
  }) {
    const strict = strictToolsEnabled(capabilities);
    const activeFormat = answerFormat !== undefined && answerFormat !== null && answerFormat.kind !== 'none'
      ? answerFormat
      : undefined;
    // Deferred Lark (flare-code's `defer_lark_answer`): while strict tools are active, tool
    // rounds run unconstrained and one tool-disabled finalization turn applies the grammar
    // once the model answers without calling a tool.
    const deferLark = activeFormat !== undefined && activeFormat.kind === 'lark' && strict;
    const start = {
      parent_continuation_id: turn.parentId,
      delta_messages: turn.delta,
      parallel_tool_calls: true,
      require_exact_prefix: turn.requireExactPrefix,
    };
    if (typeof turn.continueFinalMessage === 'string') {
      start.continue_final_message = turn.continueFinalMessage;
    }
    if (this.fixedCatalog) {
      const catalogNames = new Set(mappedTools.map(tool => tool.name));
      const offered = options.tools === undefined
        ? MAIN_ALLOWED_TOOLS
        : options.tools.map(tool => tool.name).filter(name => catalogNames.has(name));
      const allowed = offered.filter(name => catalogNames.has(name));
      if (strict) {
        // Always send the restriction, even for an empty list: the wire catalog is shared
        // with every worker branch, so omitting `tool_choice` when the caller offers no
        // tools leaves the whole declared catalog — the root's `scout`/`audit`/`modify`
        // included — callable on this turn (review F14).
        start.tool_choice = allowedToolChoice(allowed, false);
      }
    }
    if (options.reasoningEffort !== undefined) start.reasoning_effort = String(options.reasoningEffort);
    if (options.maxTokens !== undefined) start.max_output_tokens = validateMaxOutputTokens(options.maxTokens);
    if (typeof options.temperature === 'number') start.sampling = { temperature: options.temperature };
    if (activeFormat !== undefined) {
      // A constrained answer cannot resume a previous final message (`continue_final_message`
      // loop-break recovery), and the format itself rides `answer_constraint`: suppression
      // matches flare-code, which only enables continue_final_message without an answer format.
      start.continue_final_message = '';
      if (!deferLark) start.answer_constraint = answerConstraintFor(activeFormat);
    }

    const loopGuard = new LoopGuard();
    const previewSessionId = persistent && typeof options.sessionId === 'string' ? options.sessionId : undefined;
    const emitPreview = (type, text) => {
      if (previewSessionId !== undefined && attemptId !== undefined) {
        this.emitTrunkProgress({ sessionId: previewSessionId, attemptId, type, text });
      }
    };
    // The endpoint that answers this turn; a switch mid-turn must not relabel its replay.
    const clientBaseURL = this.client.baseURL;

    /** Stream one StartTurn into chunks plus its assembled blocks (usage/finish come later). */
    const collectTurn = async (turnStart, keptReasoning = undefined) => {
      const assembler = new BlockAssembler();
      const out = [];
      const emit = (chunk) => {
        assembler.push(chunk);
        out.push(chunk);
        return chunk;
      };
      const kept = typeof keptReasoning === 'string' && keptReasoning.length > 0
        ? keptReasoning
        : undefined;
      let nextIndex = 0;
      let text;
      let reasoning;
      const calls = new Map();
      let completed;
      for await (const event of this.client.sessionTurn(turnStart, options.signal)) {
        if (event.reasoning_delta) {
          if (reasoning === undefined) {
            const index = nextIndex++;
            const prefix = kept !== undefined ? `${kept}\n` : '';
            reasoning = { index, text: prefix };
            emit({ type: 'block-start', index, blockType: 'reasoning' });
            if (prefix.length > 0) {
              emit({ type: 'reasoning-delta', index, text: prefix });
            }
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
      if (reasoning === undefined && kept !== undefined) {
        const index = nextIndex++;
        reasoning = { index, text: kept };
        emit({ type: 'block-start', index, blockType: 'reasoning' });
        emit({ type: 'reasoning-delta', index, text: kept });
      }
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
      return { out, blocks: assembler.blocks(), completed };
    };

    /** The usage and finish chunks for one completed turn, with its persisted replay state. */
    const finalChunks = (collected, outputTokensOverride, { allowReplay = true } = {}) => {
      const { out, blocks, completed } = collected;
      const promptTokens = Number(completed.prompt_tokens ?? 0);
      const reusedTokens = Number(completed.reused_tokens ?? 0);
      const outputTokens = outputTokensOverride ?? Number(completed.output_tokens ?? 0);
      const usage = {
        inputTokens: Math.max(0, promptTokens - reusedTokens),
        outputTokens,
        cacheReadTokens: reusedTokens,
        totalTokens: promptTokens + outputTokens,
      };
      const continuationId = completed.continuation?.continuation_id ?? '';
      const reason = finishReason(completed.finish_reason, blocks.some(block => block.type === 'tool-call'));
      // A failed or aborted turn never becomes the session's trunk leaf or replay anchor: the
      // next turn must not fork from a continuation whose answer was cut off by an error
      // (v0.6.4 M12).
      const reusable = allowReplay && persistent && reason.kind !== 'error' && reason.kind !== 'aborted';
      if (reusable && continuationId.length > 0 && typeof options.sessionId === 'string') {
        recordTrunkLeaf(options.sessionId, continuationId);
      }
      const replay = reusable && continuationId.length > 0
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
      if (persistent) recordPromptTokens(options.sessionId, promptTokens, capabilities.max_model_len);
      return [
        ...out,
        { type: 'usage', usage },
        replay === undefined ? { type: 'finish', reason } : { type: 'finish', reason, replayState: replay },
      ];
    };

    const keptBreakReasoning = typeof turn.keptBreakReasoning === 'string' && turn.keptBreakReasoning.length > 0
      ? turn.keptBreakReasoning
      : undefined;
    const first = await collectTurn(start, keptBreakReasoning);
    if (options?.purpose === undefined) {
      const repeatCalls = first.blocks
        .filter(block => block.type === 'tool-call')
        .map(block => ({ id: block.id, name: block.name, arguments: block.arguments }));
      const repeatSessionKey = typeof options?.sessionId === 'string' ? options.sessionId : '';
      const verdict = this.trunkRepeatGuard.observe({
        sessionKey: repeatSessionKey,
        userKey: trunkRepeatUserKey(options?.messages),
        signature: toolCallSignatureFromBlocks(first.blocks),
        historyMessages: Array.isArray(options?.messages) ? options.messages : [],
      });
      if (verdict.action === 'nudge') {
        const instruction = activeFormat === undefined ? undefined : answerFormatInstruction(activeFormat);
        const nudge = typeof instruction === 'string' && instruction.length > 0
          ? `${TRUNK_REPEAT_NUDGE}\n${instruction}`
          : TRUNK_REPEAT_NUDGE;
        this.trunkRepeatGuard.setNudge(repeatSessionKey, repeatCalls, nudge);
      } else if (verdict.action === 'terminate') {
        try {
          this.ctx?.logger?.warn?.(TRUNK_REPEAT_WARNING);
        } catch {
          /* a logging failure never changes the stop outcome */
        }
        this.emitTrunkProgress({
          ...(previewSessionId === undefined ? {} : { sessionId: previewSessionId }),
          ...(attemptId === undefined ? {} : { attemptId }),
          type: 'warning',
          message: TRUNK_REPEAT_WARNING,
        });
        const synthetic = {
          out: [
            { type: 'block-start', index: 0, blockType: 'text' },
            { type: 'text-delta', index: 0, text: TRUNK_REPEAT_WARNING },
            { type: 'block-end', index: 0, block: { type: 'text', text: TRUNK_REPEAT_WARNING } },
          ],
          blocks: [{ type: 'text', text: TRUNK_REPEAT_WARNING }],
          completed: { ...first.completed, finish_reason: 'stop' },
        };
        for (const chunk of finalChunks(synthetic, undefined, { allowReplay: false })) yield chunk;
        return;
      }
    }
    const firstHasCalls = first.blocks.some(block => block.type === 'tool-call');
    const firstReason = finishReason(first.completed.finish_reason, firstHasCalls);
    // Only a clean `stop` draft is an answer to constrain (v0.6.4 M10): a draft the token
    // budget cut short (`length`/`max_tokens`) would have its truncation masked by the
    // finalization's clean `stop` (kahawai audit M1), and a draft that finished `error`,
    // `cancelled` or `aborted` must surface that finish as-is instead of being finalized
    // into a seemingly successful answer.
    if (deferLark && !firstHasCalls && firstReason.kind === 'stop') {
      // Tool-free unconstrained answer: run one constrained finalization turn with tools
      // disabled (an empty allowed list under strict tools) and emit that answer instead —
      // the unconstrained draft is replaced, and only the finalization's text/replay is
      // surfaced to the caller (flare-code's `defer_lark_answer`).
      //
      // The finalization must fork from the draft's own continuation: falling back to
      // `turn.parentId` would run the constrained turn against the pre-draft trunk, which
      // holds neither the user prompt delta nor the draft answer (v0.6.4 M10).
      const draftContId = typeof first.completed.continuation?.continuation_id === 'string'
        ? first.completed.continuation.continuation_id.trim()
        : '';
      if (draftContId.length === 0) {
        throw new LlmError(
          'Flare deferred-lark finalization requires a draft continuation id from the unconstrained turn',
          'DEFERRED_LARK_MISSING_CONTINUATION',
        );
      }
      // A server that answers the draft with the trunk parent it forked from (instead of a
      // new leaf) would run the constrained finalization against the pre-draft trunk — which
      // holds neither the user prompt delta nor the draft answer (v0.6.5 N16).
      if (draftContId === turn.parentId) {
        throw new LlmError(
          'Flare deferred-lark finalization cannot fork from the indistinguishable trunk parent',
          'DEFERRED_LARK_REUSED_PARENT',
        );
      }
      const larkPrompt = answerFormatInstruction(activeFormat) ?? '';
      const finalStart = {
        parent_continuation_id: draftContId,
        delta_messages: [{ role: ROLE.user, parts: [{ text: larkPrompt }] }],
        parallel_tool_calls: false,
        require_exact_prefix: false,
        answer_constraint: answerConstraintFor(activeFormat),
        continue_final_message: '',
      };
      if (strict) finalStart.tool_choice = allowedToolChoice([], false);
      if (options.reasoningEffort !== undefined) finalStart.reasoning_effort = String(options.reasoningEffort);
      if (options.maxTokens !== undefined) finalStart.max_output_tokens = validateMaxOutputTokens(options.maxTokens);
      if (typeof options.temperature === 'number') finalStart.sampling = { temperature: options.temperature };
      const second = await collectTurn(finalStart);
      // Validate the constrained answer BEFORE retiring the draft or recording any trunk
      // leaf/replay state (v0.6.4 M11): an unusable finalization must leave the draft intact
      // so the next turn does not fork from a retired continuation.
      const secondHasCalls = second.blocks.some(block => block.type === 'tool-call');
      const secondReason = finishReason(second.completed.finish_reason, secondHasCalls);
      if (secondHasCalls || secondReason.kind === 'tool-calls') {
        throw new LlmError('Flare constrained finalization returned unexpected tool calls', 'CONSTRAINED_TOOL_CALL');
      }
      if (secondReason.kind === 'stop') {
        // The whole visible answer is every text block joined: a reasoning-only turn has no
        // answer at all. Whether a non-empty answer matches the Lark grammar is the Helios
        // server's job; the client only guards against a successful-looking empty answer.
        const answerText = second.blocks
          .filter(block => block.type === 'text' && typeof block.text === 'string')
          .map(block => block.text)
          .join('');
        if (answerText.length === 0) {
          throw new LlmError('Flare constrained finalization returned no answer text', 'EMPTY_CONSTRAINED_ANSWER');
        }
      }
      // The draft's intermediate continuation is superseded by the finalization's own:
      // retire it best-effort once a usable replacement exists (flare-code retires its
      // `ephemeral_trunk_cont` the same way), never touching the trunk parent it forked from.
      // A finalization that ended `aborted` or `error` supersedes nothing: `finalChunks`
      // surfaces its reason without recording a trunk leaf or replay state (v0.6.4 M12).
      const replaceable = secondReason.kind === 'stop' || secondReason.kind === 'max-tokens';
      const replacedId = first.completed.continuation?.continuation_id;
      const replacementId = second.completed.continuation?.continuation_id;
      if (replaceable && typeof replacedId === 'string' && replacedId.length > 0
        && replacedId !== turn.parentId && replacedId !== replacementId) {
        // The draft forked from `turn.parentId` and is replaced by the constrained
        // finalization: evict the draft's own VRAM checkpoints strictly beyond the trunk
        // parent so the shared prefix stays cached for the next turn.
        this.retireContinuation(replacedId, {
          evictPrefixCache: true,
          ...(typeof turn.parentId === 'string' && turn.parentId.length > 0
            ? { evictStopContinuationId: turn.parentId }
            : {}),
        });
      }
      const totalOutput = Number(first.completed.output_tokens ?? 0) + Number(second.completed.output_tokens ?? 0);
      for (const chunk of finalChunks(second, totalOutput)) yield chunk;
      return;
    }
    if (first.blocks.length === 0) throw new LlmError('Flare returned an empty response', 'EMPTY_RESPONSE');
    for (const chunk of finalChunks(first)) yield chunk;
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
    // A pending shared capabilities read belongs to this adapter (startup audit M1):
    // detach and cancel it so a closed adapter leaves no RPC in flight and no waiter waiting
    // on a transport that is about to be torn down.
    const share = this.capabilitiesShare;
    this.capabilitiesPromise = undefined;
    this.capabilitiesShare = undefined;
    share?.controller.abort();
    this.trunkRepeatGuard?.resetAll();
    this.client.close();
  }
}
