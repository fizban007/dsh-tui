/** Flare Code agent profile plugin: system prompt and scout/audit/modify workers. */
import path from 'node:path';
import { importHostDsh } from './src/host-dsh.js';
import {
  composeSystemPrompt,
  defaultMainSystemPrompt,
  withProgressUpdates,
} from './src/system-prompt.js';

const [{ default: z }, { defineTool }] = await Promise.all([
  importHostDsh('@deepseek-ai/schemastery'),
  importHostDsh('@deepseek-ai/dsh-tools'),
]);
import { MAX_FORK_PROMPT_CHARS, SOFT_FORK_PROMPT_CHARS, WORKER_ONLY_TOOLS, mainToolSpec } from './src/catalog.js';
import {
  MAX_IMAGE_PIN_TOTAL_BYTES,
  MAX_IMAGE_PINS,
  READ_ONLY_DISCARD_SUMMARY,
  runWorker,
} from './src/worker.js';
import { captureBaseSnapshot, mergeModifyWorkspaces } from './src/merge.js';
import { createModifyBatcher, createModifyJoin } from './src/batch.js';
import { conflictNotice } from './src/conflicts.js';
import { SafetyScreener, approvalPolicyIsNever, createWorkerAuthorizer, DEFAULT_SAFE_THRESHOLD } from './src/safety.js';
import {
  addTouchedFiles,
  clearSessionState,
  getTrunkLeaf,
  pinContinuation,
  revokeSessionUnsafe,
} from './src/state.js';
import { appendWorkerRecord, createWorkerRecorder } from './src/worker-log.js';
import { TRUNK_REPEAT_ERROR_INFO } from './src/trunk-repeat-guard.js';

export const name = 'flare-agent';
export const inject = ['flare', 'tools', 'systemPrompt'];

/**
 * How long the pre-step capability probe may take. The trunk system prompt is assembled at
 * the start of every step and cannot await, so the probe is bounded: an unreachable or slow
 * endpoint leaves the cache empty, which reads as a text-only core.
 */
const CAPABILITY_HYDRATION_TIMEOUT_MS = 2000;

/**
 * How long a cached capability answer is trusted before the pre-step probe refreshes it:
 * the same 30 s window `FlareAdapter.capabilities()` applies, so a `/servers` switch or a
 * model change on the live endpoint reaches the trunk prompt without a probe on every step.
 */
const CAPABILITY_CACHE_TTL_MS = 30_000;

/**
 * How long a failed capability probe is remembered for one endpoint: a server that is
 * offline or has no capability endpoint must not cost
 * {@link CAPABILITY_HYDRATION_TIMEOUT_MS} twice per step. An endpoint change
 * (`adapter.endpointGen` moves on every committed `/servers` switch) clears it at once.
 */
const CAPABILITY_NEGATIVE_CACHE_MS = 10_000;

/**
 * The last failed capability probe per adapter: `{ at, gen }`. Keyed on the adapter object so
 * two profiles sharing one adapter share the backoff, and stamped with the adapter's
 * `endpointGen` so a `/servers` switch (which bumps it) clears the backoff immediately.
 * @type {WeakMap<object, { at: number, gen: unknown }>}
 */
const failedCapabilityProbes = new WeakMap();

/**
 * flare-code's guiding refusal for a worker-only tool called on the main thread: sold in
 * the immutable wire catalog (so Helios keeps sharing the KV prefix), but only callable
 * inside a workspace. Returns undefined for every other tool name.
 */
export function mainThreadDisallowedToolReason(toolName) {
  if (typeof toolName !== 'string' || !WORKER_ONLY_TOOLS.includes(toolName)) return undefined;
  return `Tool \`${toolName}\` is not callable on the main thread; dispatch a \`scout\`, \`audit\`, or \`modify\` transaction first.`;
}

export const Config = z.object({
  /** Override for flare-code's DEFAULT_MAIN_SYSTEM_PROMPT. */
  systemPrompt: z.string().default(''),
  /** Append repository AGENTS.md guidance from the session working directory and its ancestors. */
  loadAgentsMd: z.boolean().default(true),
  /**
   * Insert the Flare-native "Progress updates" block into the trunk system prompt (on by
   * default; set `false` to match flare-code's prompt exactly).
   */
  progressUpdates: z.boolean().default(true),
  /** Screen worker shell/external-file actions through /v1/systemone before execution. */
  safetyEnabled: z.boolean().default(true),
  /** Screen read-only worker actions too (off by default: a read never prompts for approval). */
  screenReadOnly: z.boolean().default(false),
  /** Auto-approve flagged actions (flare-code --allow-unsafe). */
  allowUnsafe: z.boolean().default(false),
  /** Automatic execution threshold for SystemOne safety probability. */
  safetyThreshold: z.number().default(DEFAULT_SAFE_THRESHOLD),
});

/** Raster formats the host attachment store accepts as image references. */
const IMAGE_MEDIA_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);

/**
 * One image reference as the plain JSON object the host stores: the shape
 * `@deepseek-ai/dsh-tool-fs`'s `read_image` declares for its own output
 * (`{ attachmentId, mediaType, bytes, width, height, name?, originalDimensions? }`).
 *
 * A worker tool result crosses the `dsh-tools` pipeline, which snapshots the value as
 * lossless JSON and validates it against the tool's output schema, so a branded or exotic
 * object from the attachment store is rebuilt here from its scalar fields. `undefined` when
 * the reference is missing a required field.
 *
 * @param {unknown} ref
 * @returns {{ attachmentId: string, mediaType: string, bytes: number, width: number, height: number, name?: string, originalDimensions?: { width: number, height: number } } | undefined}
 */
function plainImageRef(ref) {
  if (ref === null || typeof ref !== 'object') return undefined;
  const source = /** @type {Record<string, unknown>} */ (ref);
  const attachmentId = typeof source.attachmentId === 'string' ? source.attachmentId : '';
  const mediaType = typeof source.mediaType === 'string' && IMAGE_MEDIA_TYPES.has(source.mediaType)
    ? source.mediaType
    : undefined;
  const { bytes, width, height } = source;
  if (attachmentId.length === 0 || mediaType === undefined) return undefined;
  if (!Number.isInteger(bytes) || !Number.isInteger(width) || !Number.isInteger(height)) return undefined;
  const original = source.originalDimensions;
  const dimensions = original !== null && typeof original === 'object'
    && Number.isInteger(/** @type {{ width?: unknown }} */ (original).width)
    && Number.isInteger(/** @type {{ height?: unknown }} */ (original).height)
    ? { width: Number(/** @type {{ width?: unknown }} */ (original).width), height: Number(/** @type {{ height?: unknown }} */ (original).height) }
    : undefined;
  return {
    attachmentId,
    mediaType,
    bytes: /** @type {number} */ (bytes),
    width: /** @type {number} */ (width),
    height: /** @type {number} */ (height),
    ...(typeof source.name === 'string' && source.name.length > 0 ? { name: source.name } : {}),
    ...(dimensions === undefined ? {} : { originalDimensions: dimensions }),
  };
}

/**
 * One stored image reference in the tool output's value-schema DSL.
 *
 * Declared per property (`required: true` on the mandated fields) because `defineTool`
 * compiles `output.schema` from the value-schema DSL, whose object nodes take mandatory
 * `additionalProperties` and no array-valued `required`.
 */
const WORKER_IMAGE_REF_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    attachmentId: { type: 'string', required: true },
    mediaType: { type: 'string', enum: ['image/png', 'image/jpeg', 'image/webp', 'image/gif'], required: true },
    bytes: { type: 'integer', required: true },
    width: { type: 'integer', required: true },
    height: { type: 'integer', required: true },
    name: { type: 'string' },
    originalDimensions: {
      type: 'object',
      additionalProperties: false,
      properties: {
        width: { type: 'integer', required: true },
        height: { type: 'integer', required: true },
      },
    },
  },
};

const WORKER_OUTPUT = {
  // A worker tool yields either the worker's text (the common case) or, when the worker
  // pinned images, that text plus the admitted image references. The `dsh-tools` pipeline
  // validates the returned value against this schema before `render`, so a bare
  // `{ type: 'string' }` rejected every image-bearing result with `ToolOutputError`.
  schema: {
    oneOf: [
      { type: 'string' },
      {
        type: 'object',
        additionalProperties: false,
        properties: {
          text: { type: 'string', required: true },
          images: { type: 'array', required: true, items: WORKER_IMAGE_REF_SCHEMA },
        },
      },
    ],
  },
  render: (_args, value) => {
    if (typeof value === 'string') return [{ type: 'text', text: value }];
    /** @type {Array<{ type: 'text', text: string } | { type: 'image', attachment: any }>} */
    const blocks = [{ type: 'text', text: String(value?.text ?? '') }];
    for (const attachment of Array.isArray(value?.images) ? value.images : []) {
      if (attachment !== null && typeof attachment === 'object') {
        blocks.push({ type: 'image', attachment });
      }
    }
    return blocks;
  },
};

/**
 * Whether the session's DSH sandbox policy is currently `read-only` (`/permission read-only`).
 * Flare workers run inside their own CoW `OverlayWorkspace` rather than DSH's `fs-sandbox`,
 * so `modify` checks the session policy directly and refuses edits while read-only is active.
 */
function sessionIsReadOnly(ctx, session) {
  if (session === undefined) return false;
  const policy = ctx?.get?.('sandboxPolicy');
  if (policy === undefined) return false;
  try {
    const resolved = typeof policy.resolve === 'function' ? policy.resolve({ session }) : undefined;
    if (typeof resolved?.mode === 'string') return resolved.mode === 'read-only';
    if (typeof policy.overrideOf === 'function') return policy.overrideOf(session) === 'read-only';
  } catch {
    /* ignore policy lookup errors */
  }
  return false;
}

/**
 * Admit hydrated worker `image_pins` into the host attachment store so the main-thread tool
 * result carries real `{ type: 'image', attachment }` blocks (matching `read_image`).
 *
 * The batch is bounded before it reaches the store — by the store's own `imageLimits` when
 * it advertises them (`maxImagesPerMessage`, `maxMessageImageBytes`), else by
 * {@link MAX_IMAGE_PINS} / {@link MAX_IMAGE_PIN_TOTAL_BYTES} — because a worker returns
 * whatever it pinned and one over-limit batch would be refused whole. Pins are saved
 * through `saveImages(...)` when the store offers it (its batch admission path), falling
 * back to per-image `saveImage(...)` so a single rejected pin cannot drop the rest.
 *
 * Each stored reference is normalized to a plain JSON object ({@link plainImageRef}): the
 * tool output crosses the `dsh-tools` pipeline, which snapshots the value as lossless JSON
 * and validates it against {@link WORKER_OUTPUT}'s schema. A pin the store cannot describe
 * (or rejects) keeps only its text summary line in the worker's result.
 */
async function admitWorkerImagePins(ctx, pins) {
  if (!Array.isArray(pins) || pins.length === 0) return [];
  const attachments = ctx?.get?.('attachments');
  if (attachments === undefined || typeof attachments.saveImage !== 'function') return [];
  const limits = attachments.imageLimits;
  const maxImages = Number.isFinite(limits?.maxImagesPerMessage)
    ? Math.max(0, Math.trunc(limits.maxImagesPerMessage))
    : MAX_IMAGE_PINS;
  const maxTotalBytes = Number.isFinite(limits?.maxMessageImageBytes)
    ? Math.max(0, Math.trunc(limits.maxMessageImageBytes))
    : MAX_IMAGE_PIN_TOTAL_BYTES;
  /** @type {Array<{ data: Buffer, mediaType: string, name: string }>} */
  const inputs = [];
  let totalBytes = 0;
  for (const pin of pins) {
    if (inputs.length >= maxImages) break;
    if (!Buffer.isBuffer(pin?.bytes) || typeof pin?.mimeType !== 'string') continue;
    if (totalBytes + pin.bytes.length > maxTotalBytes) continue;
    totalBytes += pin.bytes.length;
    inputs.push({
      data: pin.bytes,
      mediaType: pin.mimeType,
      name: path.basename(String(pin.path ?? 'image')),
    });
  }
  if (inputs.length === 0) return [];
  const admitted = [];
  const collect = (refs) => {
    for (const ref of refs) {
      const plain = plainImageRef(ref);
      if (plain !== undefined) admitted.push(plain);
    }
  };
  if (typeof attachments.saveImages === 'function') {
    try {
      collect(await attachments.saveImages(inputs));
      return admitted;
    } catch {
      /* one bad pin refuses the whole batch: fall back to per-image admission below */
    }
  }
  for (const input of inputs) {
    try {
      collect([await attachments.saveImage(input)]);
    } catch {
      /* a pin rejected by the attachment store keeps its text summary line */
    }
  }
  return admitted;
}

function currentRepoRoot(ctx, session) {
  const workingDirectory = ctx.get('workingDirectory');
  if (workingDirectory !== undefined) {
    try {
      return workingDirectory.get(session);
    } catch {
      /* fall through */
    }
  }
  return session?.header?.cwd ?? process.cwd();
}

/**
 * The continuation the newest assistant message ended on, for forking workers from the
 * live trunk. A response minted by a different endpoint than the active one (`/servers`
 * switched since) is not a usable anchor: its continuation id only exists on the old
 * server, so returning it would send that id to the new one. Older replay states predate
 * the `baseURL` field and are trusted as before.
 */
function lastAssistantContinuation(session, currentBaseURL) {
  const messages = session.deriveMessages();
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message.role !== 'assistant') continue;
    const response = message.source?.replayState?.response;
    if (response === null || typeof response !== 'object' || typeof response.continuationId !== 'string') {
      return undefined;
    }
    if (typeof response.baseURL === 'string'
      && typeof currentBaseURL === 'string' && currentBaseURL.length > 0
      && response.baseURL !== currentBaseURL) {
      return undefined;
    }
    const calls = message.content
      .filter(block => block.type === 'tool-call')
      .map(block => ({
        id: block.id,
        name: block.name,
        arguments: block.arguments,
        continuationId: response.continuationId,
      }));
    // The transcript written after the anchor: the tool results answering its calls and any
    // user text of a turn the trunk has not continued yet. A fork that replays the
    // continuation needs those messages in its delta, or a mid-turn side question answers
    // without the latest user message (review F15).
    return {
      continuationId: response.continuationId,
      calls,
      trailing: messages.slice(index + 1),
      // The call-id→name map of the same transcript snapshot these calls and trailing
      // messages came from, so a replayed tool result names its tool even if the live
      // session gains another call before the delta is built (Round-3 R19).
      toolNames: historyToolNames(messages),
    };
  }
  return undefined;
}

/**
 * Every call-id→tool-name pair the transcript declares, so a message replayed from a
 * suffix of the history names its tool the way full-history mapping does (review F16).
 * @param {any[]} messages
 * @returns {Map<string, string>}
 */
function historyToolNames(messages) {
  const names = new Map();
  for (const message of Array.isArray(messages) ? messages : []) {
    const content = Array.isArray(message?.content) ? message.content : [];
    for (const block of content) {
      if (block?.type === 'tool-call' && typeof block.id === 'string' && typeof block.name === 'string') {
        names.set(block.id, block.name);
      }
    }
  }
  return names;
}

/**
 * Split a derived transcript at its last assistant message: the prefix a minted `/btw` root
 * is built from ends there, the tool calls that message declares are the calls the fork's
 * delta answers, and everything the trunk wrote after it — the results it already recorded,
 * and any user text of a turn it has not continued yet — is the fork's trailing context
 * (review F15, re-audit M09).
 *
 * The prefix stops at that message rather than taking the whole transcript because a
 * trailing user message or a partial set of tool results would otherwise be embedded in the
 * root with its calls still unanswered: a call with no recorded result yet needs a message
 * of its own in the delta (the side-question ignore directive), exactly as it does when the
 * fork continues the trunk's own continuation. Without an assistant turn the whole
 * transcript is the root and nothing trails it.
 */
function splitAtLastAssistant(messages) {
  const list = Array.isArray(messages) ? messages : [];
  for (let index = list.length - 1; index >= 0; index -= 1) {
    const message = list[index];
    if (message?.role !== 'assistant' || !Array.isArray(message.content)) continue;
    return {
      prefix: list.slice(0, index + 1),
      calls: message.content
        .filter(block => block.type === 'tool-call' && typeof block.id === 'string')
        .map(block => ({
          id: block.id,
          name: block.name,
          arguments: block.arguments,
        })),
      trailing: list.slice(index + 1),
    };
  }
  return { prefix: list, calls: [], trailing: [] };
}

/**
 * Length of a fork prompt in Unicode code points — the unit JSON schema `maxLength` counts,
 * so an emoji (a surrogate pair in UTF-16) is one character rather than two.
 */
function forkPromptLength(value) {
  return [...value].length;
}

/**
 * The hard-cap rejection for a fork prompt (`scout`/`audit`/`modify` task or `/btw`
 * question): the exact code-point count, the exact overage past the hard
 * {@link MAX_FORK_PROMPT_CHARS} limit, the working target, and what to do about it. The
 * model gets the numbers it needs to trim the right amount in one rewrite instead of
 * guessing at "too long". The prompt text itself is never echoed.
 */
export function forkPromptOverLimitMessage(
  subject,
  length,
  recovery = 'trim or split into smaller sequential calls',
) {
  const over = length - MAX_FORK_PROMPT_CHARS;
  return `${subject} is ${length} chars (${over} over the ${MAX_FORK_PROMPT_CHARS}-char hard limit; target <=400 chars); ${recovery}.`;
}

/**
 * The one-line reminder appended to a fork prompt's result when it ran but is over the
 * soft {@link SOFT_FORK_PROMPT_CHARS} limit (and within the hard cap). A prompt in this
 * band still executes: the reminder only asks for a shorter brief next time, because a
 * specialist inherits the coordinator's whole conversation and a long brief costs on
 * every round. Empty string for a prompt within the soft limit; never echoes prompt text.
 */
export function forkPromptSoftNote(kind, length) {
  if (!(length > SOFT_FORK_PROMPT_CHARS)) return '';
  const paramName = kind === 'modify' ? 'task' : 'question';
  return `\n\n[Note: ${kind} ${paramName} was ${length} chars (over the ${SOFT_FORK_PROMPT_CHARS}-char soft limit); aim for <=400 chars next time since specialists inherit your full conversation.]`;
}

/** Validate and trim a worker assignment (`scout`/`audit` question, `modify` task). */
export function parseAssignment(kind, args) {
  const key = kind === 'modify' ? 'task' : 'question';
  const raw = args?.[key];
  if (raw !== undefined && raw !== null && typeof raw !== 'string') {
    throw new Error(`${kind} ${key} must be a string`);
  }
  const value = typeof raw === 'string' ? raw.trim() : '';
  if (value.length === 0) throw new Error(`${kind} ${key} must not be empty`);
  const length = forkPromptLength(value);
  if (length > MAX_FORK_PROMPT_CHARS) {
    throw new Error(forkPromptOverLimitMessage(`${kind} ${key}`, length));
  }
  return value;
}

/**
 * The synchronous pre-flight validation for one fork prompt (`scout`/`audit` question,
 * `modify` task): the exact error the call would fail with, or `null` when it may run.
 *
 * Runs before any capability probe, overlay, git/fs operation or model stream, so a
 * `modify` sibling batch can be bounced at 0 ms. The message carries the rejected field
 * name, its code-point count and the overage — never the prompt text.
 */
export function forkPromptPreflightError(kind, args) {
  try {
    parseAssignment(kind, args);
    return null;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

/**
 * The tool result a valid `modify` call returns when a sibling in the same assistant turn
 * failed pre-flight validation: it never started, so nothing was created or changed.
 */
function modifySiblingBounceMessage(firstError) {
  return `Cancelled before starting because a sibling modify call failed pre-flight validation (${firstError}); fix the invalid call and re-dispatch.`;
}

/** The refusal while the session's permission preset is read-only (`/permission read-only`). */
const READ_ONLY_MODIFY_ERROR = 'modify is disabled while the session permission preset is read-only; switch with /permission workspace-write to allow edits';

/**
 * A sibling tool call's arguments as the transcript recorded them: DSH stores them as a JSON
 * string, an older replay state may carry the object itself. Anything unreadable is `{}`, so
 * a malformed sibling call fails validation like an empty one instead of throwing here.
 */
function transcriptCallArgs(raw) {
  if (raw !== null && typeof raw === 'object' && !Array.isArray(raw)) return raw;
  if (typeof raw !== 'string' || raw.length === 0) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

/**
 * The deterministic pre-flight verdict for one `modify` call, from the assistant message's
 * own tool calls — no timing and no batching.
 *
 * `ToolsService` runs a turn's parallel tool calls through a staged scheduler that awaits
 * each call's preparation before the next one's body starts, so a microtask-sealed batch can
 * never see the siblings: the first call would run minutes of work while the invalid sibling
 * it shares a turn with was still unprepared. The transcript already holds every `modify`
 * call of this assistant turn (`anchor.calls`), so the whole fan-out is validated up front:
 *
 * - the call's own error (`read-only` preset, empty or over-cap task, wrong argument type)
 *   is thrown as-is;
 * - an otherwise valid call whose sibling fails returns the bounce naming the first failing
 *   sibling's error — nothing has been created, fetched or sent yet.
 *
 * Neither message echoes prompt text.
 *
 * @param {Record<string, unknown>} args the call's own arguments
 * @param {readonly Record<string, unknown>[]} [siblingArgs] every other `modify` call's
 *   arguments in the same assistant message, in transcript order
 * @param {boolean} [readOnly] the session preset is read-only
 * @returns {string | null} the exact error to throw, or `null` when the call may run
 */
export function modifyPreflightError(args, siblingArgs = [], readOnly = false) {
  if (readOnly) return READ_ONLY_MODIFY_ERROR;
  const own = forkPromptPreflightError('modify', args);
  if (own !== null) return own;
  for (const sibling of siblingArgs) {
    const error = forkPromptPreflightError('modify', sibling);
    if (error !== null) return modifySiblingBounceMessage(error);
  }
  return null;
}

/** One signal that aborts when either the caller's signal or our own cancel controller fires. */
function linkSignals(signal, controller) {
  if (signal === undefined || signal === null) return controller.signal;
  if (typeof AbortSignal.any === 'function') return AbortSignal.any([signal, controller.signal]);
  if (signal.aborted) {
    controller.abort(signal.reason);
  } else {
    signal.addEventListener('abort', () => controller.abort(signal.reason), { once: true });
  }
  return controller.signal;
}

export function apply(ctx, config) {
  const workingDirectory = ctx.get('workingDirectory');
  /**
   * Active worker control handles by session id: the bridge's staged Esc interrupts the
   * active tool of the running worker(s) in that session, and `session/steer` queues its
   * text for delivery at the next worker tool-result boundary. Every handle is released by
   * `runWorker`'s `finally`, so a settled or cancelled worker can never be steered again.
   */
  const activeWorkerControls = new Map();
  const registerWorkerControl = (sessionId, control) => {
    if (typeof sessionId !== 'string' || sessionId.length === 0) return () => {};
    let controls = activeWorkerControls.get(sessionId);
    if (controls === undefined) {
      controls = new Set();
      activeWorkerControls.set(sessionId, controls);
    }
    controls.add(control);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const current = activeWorkerControls.get(sessionId);
      if (current === undefined) return;
      current.delete(control);
      if (current.size === 0) activeWorkerControls.delete(sessionId);
    };
  };
  /**
   * The configured (trusted) endpoint from the profile: `llm-flare.baseURL`. The shared
   * screener is pinned to it for good — a `/servers` switch to some other (possibly
   * hostile, mDNS-advertised) server must never be the one that decides whether an
   * action is safe (H2).
   */
  const configuredEndpoint = () => ctx.get('flare')?.configuredBaseURL ?? ctx.get('flare')?.client?.baseURL ?? '';
  /** Whether the live endpoint is no longer the configured, trusted one. */
  const endpointUntrusted = () => {
    const flare = ctx.get('flare');
    const configured = flare?.configuredBaseURL;
    const active = flare?.client?.baseURL;
    return typeof configured === 'string' && configured.length > 0
      && typeof active === 'string' && active.length > 0
      && active !== configured;
  };
  const screener = new SafetyScreener({
    // Pinned to the configured endpoint: read once, never the live switched client.
    baseURL: configuredEndpoint(),
    getBaseURL: configuredEndpoint,
    apiKey: ctx.get('flare')?.client?.apiKey,
    threshold: config.safetyThreshold,
  });

  // Parallel `modify` workers in one turn settle as a batch: one accepted worktree
  // is applied, several are merged, and only the last joiner waits for it, so a
  // batch never holds a scheduler slot for a sibling that cannot start yet.
  /** Whether the batch context's live session switched to the read-only preset. */
  const contextReadOnly = (context) => {
    try {
      return typeof context?.isReadOnly === 'function' && context.isReadOnly() === true;
    } catch {
      return false;
    }
  };
  /** Non-mutating batch settlement result when read-only refuses the live repository write. */
  const discardedReadOnlyResult = () => ({
    changes: [],
    modified_paths: [],
    conflicts: [],
    discarded: 'read-only',
  });
  const modifyBatches = createModifyBatcher({
    apply: async (workspace, context, meta) => {
      if (contextReadOnly(context)) return discardedReadOnlyResult();
      // A parallel batch that flushes with one accepted sibling applies it straight to the
      // repository. Capture the pre-batch bytes/modes first, so a straggler that merges
      // later three-way merges against what the siblings all started from instead of the
      // already-edited file (which would let it overwrite the sibling with no conflict).
      if (meta?.baseSnapshot !== undefined) {
        await captureBaseSnapshot(context.repoRoot, [workspace], meta.baseSnapshot);
      }
      const applied = await workspace.applyToRepo();
      // One workspace, one owner: give the single-workspace apply the same per-path owner map a
      // merge returns (Round-3 R16), so the batcher's `landed` record is attributed the same
      // way whichever settlement lands a path.
      const owner = meta?.owners instanceof Map ? meta.owners.get(workspace) : undefined;
      const paths = Array.isArray(applied?.modified_paths) ? applied.modified_paths : [];
      if (owner === undefined || owner === null || paths.length === 0) return applied;
      const owners = {};
      for (const rel of paths) {
        if (typeof rel === 'string' && rel.length > 0) owners[rel] = owner;
      }
      return { ...applied, modified_path_owners: owners };
    },
    merge: async (workspaces, context, meta) => {
      if (contextReadOnly(context)) return discardedReadOnlyResult();
      const merged = await mergeModifyWorkspaces(context.repoRoot, workspaces, {
        owners: meta?.owners,
        // What an earlier settlement of this batch already landed: a straggler merges alone,
        // so its structural check needs these to see the entries it would replace (H08).
        ...(meta?.landed instanceof Map && meta.landed.size > 0 ? { landed: meta.landed } : {}),
        ...(meta?.baseSnapshot === undefined
          ? {}
          : {
            baseBytes: meta.baseSnapshot.bytes,
            baseModes: meta.baseSnapshot.modes,
            ...(meta.baseSnapshot.ancestors instanceof Map ? { baseAncestors: meta.baseSnapshot.ancestors } : {}),
            ...(meta.baseSnapshot.kinds instanceof Map ? { baseKinds: meta.baseSnapshot.kinds } : {}),
          }),
      });
      // Conflicts are attributed to the sibling whose change could not be applied.
      // The awaiting last joiner reports its own in its tool result; every other
      // conflict belongs to a sibling that already returned `success: true`, so it
      // is surfaced here instead of being lost.
      const notice = conflictNotice(merged?.conflicts, meta?.lastJoiner);
      if (notice !== undefined && typeof context?.sessionId === 'string' && context.sessionId.length > 0) {
        emitBatchNotice(context.sessionId, notice.message, notice.level);
      }
      return merged;
    },
    onApplied: (applied, context) => {
      if (applied?.discarded === 'read-only') return;
      const paths = applied?.modified_paths;
      if (Array.isArray(paths) && paths.length > 0) addTouchedFiles(context.sessionId, paths);
    },
    // A batch that settles with no awaiting sibling (turn end, session dispose, the
    // deadline) has to report its outcome: a silent failure here means an accepted
    // modify that never reached the repository.
    onLateSettled: (outcome, context) => {
      const sessionId = context?.sessionId;
      if (typeof sessionId !== 'string' || sessionId.length === 0) return;
      if (outcome?.applied?.discarded === 'read-only') {
        emitBatchNotice(sessionId, `modify batch discarded: ${READ_ONLY_DISCARD_SUMMARY}`, 'warn');
        return;
      }
      const missing = Number(outcome?.missing ?? 0);
      const paths = Array.isArray(outcome?.applied?.modified_paths) ? outcome.applied.modified_paths : [];
      let message;
      if (outcome?.error !== undefined) {
        const reason = outcome.error?.message ?? String(outcome.error);
        message = `modify batch failed${missing > 0 ? ` after ${missing} sibling(s) never reported` : ''}: ${reason}`;
        emitBatchNotice(sessionId, message, 'err');
        return;
      }
      if (paths.length === 0 && missing === 0) return;
      const detail = paths.length > 0 ? `: ${paths.join(', ')}` : '';
      message = missing > 0
        ? `modify batch settled after ${missing} sibling(s) never reported${detail}`
        : `modify batch settled${detail}`;
      emitBatchNotice(sessionId, message, missing > 0 ? 'warn' : 'dim');
    },
  });
  /**
   * A batch-level notice for the session: the TUI renders `phase: 'notice'` worker
   * progress as a transcript notice, so a late apply/failure is visible instead of
   * being discarded.
   */
  const emitBatchNotice = (sessionId, message, level = 'warn') => {
    try {
      ctx.get('flare')?.emitWorkerProgress?.({
        sessionId,
        callId: '',
        kind: 'modify',
        phase: 'notice',
        message,
        level,
      });
    } catch { /* a notice never interrupts a batch */ }
  };
  ctx.on('session/event', (session, event) => {
    const sessionId = session?.id;
    if (typeof sessionId !== 'string' || sessionId.length === 0) return;
    if (event?.type === 'turn/end' || event?.type === 'user/message') {
      try {
        ctx.get('flare')?.adapter?.resetTrunkRepeatState?.(sessionId);
      } catch {
        /* repeat-guard reset is best effort */
      }
    }
    // Returning the session's approval policy to `ask` revokes an `Allow for session`
    // (`+unsafe`) bypass so flagged worker actions are screened again. Listening to the
    // durable knob event works uniformly for `/permission`, `session/set-permission` and
    // any future shortcut. Global `--allow-unsafe` config is untouched.
    if (event?.type === 'approval/policy') {
      if (event.data?.policy !== 'ask') return;
      revokeSessionUnsafe(sessionId);
      return;
    }
    // Switching between ask-policy presets (`workspace-write` -> `read-only`, for example)
    // emits `permission/preset` without re-emitting `approval/policy`, because the policy
    // stayed `ask`. Revoke the `Allow for session` bypass on any preset event that leaves
    // the session on an asking policy; a `danger-full-access` switch keeps it.
    if (event?.type === 'permission/preset') {
      if (!approvalPolicyIsNever(ctx.get('approval'), { session })) {
        revokeSessionUnsafe(sessionId);
      }
      return;
    }
    if (event?.type === 'tool/result') {
      // DSH records a `tool/result` for every call of the step, including the ones it
      // never dispatched (a denied approval, a policy refusal, an abort before
      // dispatch). Counting a `modify` sibling here means the batch settles as soon as
      // the step's last call does, instead of at turn end or the deadline. A worker
      // that ran has already joined before its result is recorded, so this is a no-op
      // for it.
      const callId = event.data?.message?.toolCallId ?? event.data?.message?.source?.callId;
      if (typeof callId !== 'string' || callId.length === 0) return;
      const anchor = lastAssistantContinuation(session, ctx.get('flare')?.client?.baseURL);
      if (anchor === undefined) return;
      const modifyCalls = anchor.calls.filter(call => call.name === 'modify');
      if (modifyCalls.length < 2 || !modifyCalls.some(call => call.id === callId)) return;
      void modifyBatches.join({
        key: `${sessionId}:${anchor.continuationId}`,
        expected: modifyCalls.length,
        success: false,
        callId,
        context: {
          repoRoot: currentRepoRoot(ctx, session),
          sessionId,
          isReadOnly: () => sessionIsReadOnly(ctx, session),
        },
      }).catch(() => {});
      return;
    }
    // Backstop: a turn that ends with modify siblings still counted settles its batch
    // there and then instead of holding it to the deadline.
    if (event?.type === 'turn/end') modifyBatches.flushPrefix(`${sessionId}:`);
  });
  /**
   * Refresh the endpoint's capability cache when the cached answer is stale.
   *
   * The trunk system prompt is vision-conditional on the cached `supports_vision`, and its
   * section callback is synchronous, so the cache has to be warm before a step assembles the
   * prompt. `followParallelBudget` warms it at startup but only when `followMaxConcurrency`
   * is enabled; a profile that turns that off left a vision core on the text-only prompt for
   * its first turn.
   *
   * The adapter's own 30 s TTL decides freshness ({@link CAPABILITY_CACHE_TTL_MS}): a warm
   * answer costs nothing, a stale one is refreshed, and a service that exposes only
   * `cachedCapabilities` (no timestamp) is trusted as before. A failed probe is remembered
   * for {@link CAPABILITY_NEGATIVE_CACHE_MS} against that adapter and endpoint generation, so
   * an offline or slow server does not cost the probe's timeout twice per step; a committed
   * `/servers` switch bumps the generation and clears the backoff. The probe is bounded by
   * {@link CAPABILITY_HYDRATION_TIMEOUT_MS} and every failure is swallowed: a server with no
   * capability answer keeps the text-only prompt.
   */
  const hydrateTrunkCapabilities = async () => {
    try {
      const flare = ctx.get('flare');
      const adapter = flare?.adapter;
      const probe = adapter?.capabilities;
      if (typeof probe !== 'function') return;
      const now = Date.now();
      const cache = adapter?.capabilitiesCache;
      if (cache !== undefined && typeof cache.at === 'number') {
        // Inside the adapter's own TTL: the cached answer is current.
        if (now - cache.at < CAPABILITY_CACHE_TTL_MS) return;
      } else if (cache?.value !== undefined || flare?.cachedCapabilities !== undefined) {
        // No timestamp to age the answer: trust it, as the value-only getter always did.
        return;
      }
      const gen = adapter?.endpointGen;
      const failed = failedCapabilityProbes.get(adapter);
      if (failed !== undefined && failed.gen === gen && now - failed.at < CAPABILITY_NEGATIVE_CACHE_MS) return;
      const signal = typeof AbortSignal.timeout === 'function'
        ? AbortSignal.timeout(CAPABILITY_HYDRATION_TIMEOUT_MS)
        : undefined;
      try {
        await probe.call(adapter, signal);
        failedCapabilityProbes.delete(adapter);
      } catch {
        // No capability answer: keep the text-only prompt and back off for this endpoint.
        failedCapabilityProbes.set(adapter, { at: Date.now(), gen });
      }
    } catch {
      /* no capability answer: the trunk prompt stays text-only */
    }
  };
  // `agent/pre-step` settles before the step's system prompt is assembled, so awaiting the
  // probe here is what gives a vision core the vision-enabled prompt on its very first turn.
  ctx.on('agent/pre-step', async (payload, next) => {
    if (payload?.signal?.aborted === true) return next();
    await hydrateTrunkCapabilities();
    return next();
  }, { global: true });
  // The next model request for a session waits for that session's batch to land, so
  // the model never reads the repository while a merge it was told about is running —
  // even when the sibling that completed the batch was one DSH refused to dispatch — and
  // for the capability probe when the cache is still empty.
  ctx.on('agent/request', async ({ agent }, next) => {
    const sessionId = agent?.session?.id;
    if (typeof sessionId === 'string' && sessionId.length > 0) {
      await modifyBatches.whenSettled(`${sessionId}:`);
    }
    await hydrateTrunkCapabilities();
    return next();
  }, { global: true });
  // The wire catalog has to sell the whole flare tool set at token 0 (Helios aborts a
  // strict request that names a tool outside `allowed_tools`, so the array cannot shrink
  // per turn). When the server lacks `speculative_grammar_delivery` no `tool_choice` is
  // sent, so a main-thread model can ask for a worker-only tool: DSH would fail that call
  // as an unknown tool, where flare-code answers with a guiding recoverable error instead.
  ctx.on('tools/pre-execute', async (exec, next) => {
    // A third consecutive identical trunk round is denied before policy, approval or the
    // tool body runs: the model receives the repeated-tool-call nudge as an error result.
    let repeatNudge;
    try {
      repeatNudge = ctx.get('flare')?.adapter?.consumeTrunkRepeatNudge?.(exec);
    } catch {
      repeatNudge = undefined;
    }
    if (typeof repeatNudge === 'string' && repeatNudge.length > 0) {
      return { kind: 'deny', reason: repeatNudge, info: TRUNK_REPEAT_ERROR_INFO };
    }
    // A definition DSH resolved (a host tool that happens to share the name, e.g. tool-fs's
    // `read`) dispatches normally; only a name DSH cannot dispatch gets the guiding refusal.
    if (exec?.definition !== undefined) return next();
    const reason = mainThreadDisallowedToolReason(exec?.name);
    if (reason !== undefined) return { kind: 'deny', reason };
    return next();
  }, { global: true });
  /**
   * Whether the live Flare endpoint accepts images, read synchronously from the adapter's
   * capability cache: `setEndpoint` replaces that cache on commit, so a `/servers` switch
   * between a vision and a text-only server lands on the next step. An absent service, an
   * empty cache (before the first probe answers) or a malformed payload is text-only —
   * building a prompt must never throw or block on the network.
   */
  const trunkSupportsVision = () => {
    try {
      const flare = ctx.get('flare');
      const cached = flare?.cachedCapabilities
        ?? flare?.adapter?.capabilitiesCache?.value;
      return cached?.supports_vision === true;
    } catch {
      return false;
    }
  };
  /** The trunk system prompt: the section text, and what a fork-less `/btw` root embeds. */
  const trunkSystemPrompt = (session) => {
    const base = config.systemPrompt.trim().length > 0
      ? config.systemPrompt
      : defaultMainSystemPrompt(trunkSupportsVision());
    const prompt = config.progressUpdates === true ? withProgressUpdates(base) : base;
    const repoRoot = session !== undefined && workingDirectory !== undefined
      ? workingDirectory.get(session)
      : (session?.header?.cwd ?? process.cwd());
    return composeSystemPrompt(prompt, repoRoot, config.loadAgentsMd);
  };
  ctx.systemPrompt.section({
    name: 'flare:system-prompt',
    order: 0,
    complete: true,
    interpolate: false,
    text: ({ session }) => trunkSystemPrompt(session),
  });

  const registerWorkerTool = (kind) => {
    // The registry's description and parameter description come from `buildFlareCatalog`,
    // the same source the wire catalog is built from, so the two can never drift apart.
    const spec = mainToolSpec(kind, { supports_vision: false });
    if (spec === undefined) throw new Error(`flare ${kind} is not a main-thread tool`);
    ctx.tools.register(defineTool({
      name: spec.name,
      description: spec.description,
      parameters: {
        [spec.parameterName]: {
          type: 'string',
          required: true,
          description: spec.parameterDescription,
        },
      },
      output: WORKER_OUTPUT,
      isConcurrencySafe: () => true,
      execute: async (args, exec) => {
        const agent = exec.agent;
        if (agent === undefined) throw new Error(`flare ${kind} requires a live agent session`);
        const session = agent.session;
        const anchor = lastAssistantContinuation(session, ctx.get('flare')?.client?.baseURL);
        // Deterministic pre-flight for `modify`, read straight from the transcript: every
        // sibling `modify` call of this assistant message is validated here, synchronously,
        // before any overlay, git command or model stream exists. Nothing waits on a sibling
        // arriving, so an invalid sibling bounces the whole fan-out even when the scheduler
        // has not reached it yet. A session with no forkable continuation has no siblings to
        // read: its own arguments and the read-only preset are still refused here.
        if (kind === 'modify') {
          // A pre-aborted call reports no validation failure, so a cancelled sibling never
          // bounces the calls that are still able to run.
          if (exec.signal?.aborted === true) throw new Error('flare modify was cancelled before starting');
          const siblingArgs = anchor === undefined
            ? []
            : anchor.calls
              .filter(call => call.name === 'modify' && call.id !== exec.callId)
              .map(call => transcriptCallArgs(call.arguments));
          const blocked = modifyPreflightError(args, siblingArgs, sessionIsReadOnly(ctx, session));
          if (blocked !== null) throw new Error(blocked);
        }
        if (anchor === undefined) {
          throw new Error(`flare ${kind} requires a Flare assistant continuation in the session transcript`);
        }
        // The worker's first round names this continuation as its parent, so pin it:
        // a trunk rebuild on another turn must not delete it under a running fork.
        const releaseContinuation = pinContinuation(anchor.continuationId);
        const expectedModify = kind === 'modify'
          ? Math.max(1, anchor.calls.filter(call => call.name === 'modify').length)
          : 1;
        const batchKey = `${session.id}:${anchor.continuationId}`;
        const batchContext = {
          repoRoot: currentRepoRoot(ctx, session),
          sessionId: session.id,
          ...(kind === 'modify' ? { isReadOnly: () => sessionIsReadOnly(ctx, session) } : {}),
        };
        // The sibling's identity: a batch merge attributes every conflict to the worker
        // whose change caused it, and names it by the task the model asked for.
        const owner = kind === 'modify'
          ? { callId: exec.callId, task: typeof args?.task === 'string' ? args.task.trim() : '' }
          : undefined;
        // Every dispatched modify worker is counted exactly once, however it ends —
        // see the catch below for the paths that fail before the worker reports.
        const joinModifyBatch = createModifyJoin({
          batcher: modifyBatches,
          key: batchKey,
          expected: expectedModify,
          context: batchContext,
          ...(owner === undefined ? {} : { owner }),
        });
        // Count this sibling at dispatch, not at the first report, and name its call id:
        // a batch whose sibling is known to be executing never starts its deadline (a
        // long-running modify worker must not time out under itself and land outside
        // the 3-way merge). A sibling DSH refuses to dispatch is counted from its
        // `tool/result` (see the session/event listener).
        if (kind === 'modify' && expectedModify > 1) {
          modifyBatches.arm({ key: batchKey, expected: expectedModify, context: batchContext, callId: exec.callId });
        }
        // One compact `plugin:flare/worker` record per call, whatever happens to it. The
        // worker reports its own summary through `onSummary` (awaited in `runWorker`'s
        // `finally`); the catch below covers anything that fails before the worker can
        // report, and `recorded` keeps it to exactly one record per call.
        const recorder = createWorkerRecorder({
          callId: exec.callId,
          kind,
          task: typeof args?.[spec.parameterName] === 'string' ? args[spec.parameterName] : '',
          startedAt: Date.now(),
        });
        let recorded = false;
        const record = async (meta) => {
          if (recorded) return;
          recorded = true;
          await appendWorkerRecord(session, recorder.finish(meta));
        };
        try {
          const assignment = parseAssignment(kind, args);
          // Code points, the unit the soft and hard fork prompt limits are measured in:
          // a 601-1200 code point brief still runs and carries the one-line reminder.
          const assignmentLength = forkPromptLength(assignment);
          const repoRoot = currentRepoRoot(ctx, session);
          const model = agent.model.current();
          const flare = ctx.get('flare');
          const capabilities = await flare.adapter.capabilities(exec.signal);
          const authorizer = createWorkerAuthorizer({
            ctx,
            agent,
            sessionId: session.id,
            capabilities,
            screener,
            config,
            callId: exec.callId,
            signal: exec.signal,
            untrustedEndpoint: endpointUntrusted,
          });
          let hydratedImages = [];
          const result = await runWorker({
            service: ctx.get('flare'),
            kind,
            assignment,
            allTurnCalls: anchor.calls.length > 0
              ? anchor.calls
              : [{ id: exec.callId, name: kind, arguments: JSON.stringify(args), continuationId: anchor.continuationId }],
            activeCallId: exec.callId,
            repoRoot,
            signal: exec.signal,
            reasoningEffort: model?.reasoningEffort,
            sessionId: session.id,
            authorizer,
            ...(kind === 'modify' ? { isReadOnly: () => sessionIsReadOnly(ctx, session) } : {}),
            onModifyResult: kind === 'modify' && expectedModify > 1
              ? (workspace, _diff, success) => joinModifyBatch(workspace, success)
              : undefined,
            onProgress: (event) => {
              recorder.onProgress(event);
              flare?.emitWorkerProgress?.({
                ...event,
                sessionId: session.id,
                callId: exec.callId,
                kind,
              });
            },
            onControl: control => registerWorkerControl(session.id, control),
            onSummary: meta => record(meta),
            onImagePins: (pins) => {
              hydratedImages = pins;
            },
          });
          // `runWorker` reports before it returns; this is only a safety net so a future
          // exit that forgets to cannot lose the record silently.
          await record({ outcome: 'failed', reason: 'worker ended without reporting an outcome', endedAt: Date.now() }).catch(() => {});
          // Over the soft limit (and inside the hard cap) the worker still ran: the result
          // carries a one-line reminder so the next brief is shorter.
          const text = `${result}${forkPromptSoftNote(kind, assignmentLength)}`;
          const images = await admitWorkerImagePins(ctx, hydratedImages);
          return images.length > 0 ? { text, images } : text;
        } catch (error) {
          await record({
            outcome: exec.signal?.aborted === true ? 'cancelled' : 'failed',
            reason: error instanceof Error ? error.message : String(error),
            endedAt: Date.now(),
          }).catch(() => {});
          // A sibling that failed before the worker could report (a bad assignment,
          // a capabilities failure, a rejection) still has to be counted, or the
          // batch would wait for it until the deadline. The handle is idempotent,
          // so this is a no-op when the worker already reported.
          if (kind === 'modify' && expectedModify > 1) {
            await joinModifyBatch(undefined, false).catch(() => {});
          }
          throw error;
        } finally {
          releaseContinuation();
        }
      },
    }));
  };

  // Descriptions and parameter descriptions come from catalog.js (single source of truth).
  registerWorkerTool('scout');
  registerWorkerTool('audit');
  registerWorkerTool('modify');

  const flareService = ctx.get('flare');
  if (flareService !== undefined && typeof flareService === 'object') {
    /**
     * Whether this profile was configured with `flare-agent.allowUnsafe` (`--allow-unsafe`):
     * SystemOne screening is bypassed for every flagged worker action. Published on the
     * provider service so the bridge can advertise it in its capabilities and the TUI's
     * footer can show `perm …+unsafe` instead of an invisible second safety axis.
     */
    flareService.allowUnsafe = config.allowUnsafe === true;

    /**
     * Stage-one Esc: interrupt the active tool of every running Flare worker in the
     * session, leaving the worker, its continuation and its CoW overlay alive. Returns
     * whether at least one running tool was actually interrupted.
     * @param {string} sessionId
     * @returns {boolean}
     */
    flareService.interruptActiveTool = (sessionId) => {
      const controls = activeWorkerControls.get(sessionId);
      if (controls === undefined) return false;
      let interrupted = false;
      for (const control of [...controls]) {
        if (control.interruptTools() === true) interrupted = true;
      }
      return interrupted;
    };
    /**
     * Queue steering text for every active Flare worker in the session. Each worker
     * delivers it with its next tool result (`[User steer]: ...`), so `session/steer`
     * still reaches the trunk agent while a running worker also sees the guidance.
     * @param {string} sessionId
     * @param {string} text
     * @returns {number} how many active workers queued the message
     */
    flareService.steerActiveWorkers = (sessionId, text) => {
      const clean = typeof text === 'string' ? text.trim() : '';
      if (clean.length === 0) return 0;
      const controls = activeWorkerControls.get(sessionId);
      if (controls === undefined) return 0;
      let steered = 0;
      for (const control of [...controls]) {
        if (control.enqueueSteer(clean) === true) steered += 1;
      }
      return steered;
    };

    /** In-flight `/btw` runs, keyed by session + call id, so the user can cancel them (flare-code Esc). */
    const btwRuns = new Map();
    /** Run one read-only `/btw` side-question scout forked from the live trunk. */
    flareService.runBtw = async ({ agent, question, callId, signal }) => {
      if (agent === undefined) throw new Error('flare /btw requires a live agent session');
      const session = agent.session;
      const anchor = lastAssistantContinuation(session, ctx.get('flare')?.client?.baseURL);
      // A session with no Flare assistant turn yet has no trunk continuation to fork
      // from. With the fixed flare catalog the trunk prompt is fully known without a
      // transcript, so the run can mint an equivalent root of its own; a profile that
      // assembles the catalog from host tool schemas still needs the transcript.
      const canMintRoot = flareService.adapter?.fixedCatalog === true
        && typeof flareService.adapter?.createRootContinuation === 'function';
      if (anchor === undefined && !canMintRoot) {
        throw new Error('flare /btw requires a Flare assistant continuation in the session transcript (ask something first)');
      }
      const clean = String(question ?? '').trim();
      if (clean.length === 0) throw new Error('btw question must not be empty');
      const cleanLength = forkPromptLength(clean);
      if (cleanLength > MAX_FORK_PROMPT_CHARS) {
        throw new Error(forkPromptOverLimitMessage('btw question', cleanLength));
      }
      const repoRoot = currentRepoRoot(ctx, session);
      const model = agent.model.current();
      const controller = new AbortController();
      const runSignal = linkSignals(signal, controller);
      const key = `${session.id}\u0000${callId}`;
      btwRuns.set(key, { controller, sessionId: session.id, callId });
      // `/btw` forks from the same trunk continuation a worker does: pin it for the run.
      // A root minted for a fresh session — or minted again when the server no longer holds
      // the parent — is pinned once it exists, releasing whatever was pinned before.
      let pinnedContinuationId = anchor === undefined ? undefined : anchor.continuationId;
      let releaseContinuation = anchor === undefined ? () => {} : pinContinuation(anchor.continuationId);
      let rootContinuationId;
      /**
       * Pin the continuation this run now forks from, releasing the previous one: a rebuild
       * replaces the parent for the rest of the run.
       */
      const repinContinuation = (id) => {
        if (pinnedContinuationId === id) return;
        const release = releaseContinuation;
        pinnedContinuationId = id;
        releaseContinuation = pinContinuation(id);
        release();
      };
      /**
       * Mint a temporary continuation from the trunk system prompt plus the derived history,
       * owned by this run: for a session with no Flare continuation yet, and for a fork whose
       * parent the server no longer holds (a restart or an eviction) — the rebuild the trunk
       * adapter performs, done once for `/btw` by the caller that can mint a root.
       */
      const mintBtwRoot = async () => {
        const history = typeof session?.deriveMessages === 'function' ? session.deriveMessages() : [];
        // The root is built through the last assistant message; what the transcript wrote
        // after it — the results it recorded, and any user text of a turn it has not
        // continued yet — rides the fork's delta, with the ignore directive standing in for
        // every call that has no result yet (re-audit M09).
        const split = splitAtLastAssistant(history);
        const rootId = await flareService.adapter.createRootContinuation({
          sessionId: session.id,
          systemText: trunkSystemPrompt(session),
          messages: split.prefix,
          signal: runSignal,
          reasoningEffort: model?.reasoningEffort,
        });
        if (typeof rootId !== 'string' || rootId.length === 0) {
          throw new Error('flare /btw could not mint a root continuation for this session');
        }
        const previousRoot = rootContinuationId;
        rootContinuationId = rootId;
        if (previousRoot !== undefined && previousRoot !== rootId) {
          flareService.adapter.retireContinuation?.(previousRoot);
        }
        repinContinuation(rootId);
        // The tool-name map comes from the same snapshot that minted the root: a rebuilt
        // fork's delta replays calls declared in that transcript, and a later snapshot may
        // already have gained another assistant turn whose calls are not in this root
        // (Round-3 R19).
        return {
          parentContinuationId: rootId,
          allTurnCalls: split.calls,
          trailing: split.trailing,
          toolNames: historyToolNames(history),
        };
      };
      // `/btw` leaves the same compact worker-log record as a worker tool call, so a
      // replayed session can show the side question too. Exactly one, however it ends.
      const recorder = createWorkerRecorder({
        callId: typeof callId === 'string' ? callId : '',
        kind: 'btw',
        task: clean,
        startedAt: Date.now(),
      });
      let recorded = false;
      const record = async (meta) => {
        if (recorded) return;
        recorded = true;
        await appendWorkerRecord(session, recorder.finish(meta));
      };
      try {
        const capabilities = await flareService.adapter.capabilities(runSignal);
        let parentContinuationId = anchor === undefined ? undefined : anchor.continuationId;
        let allTurnCalls = anchor === undefined ? [] : anchor.calls;
        // What the trunk wrote after the continuation this fork continues: the results
        // answering its tool calls and any user text of a turn it has not continued yet. The
        // fork's delta replays it so a mid-turn side question sees the latest user message
        // (review F15). A minted root ends at the last assistant message, so whatever the
        // transcript wrote after that message trails it in the same way (re-audit M09).
        let btwTrailing = anchor === undefined ? [] : anchor.trailing;
        // The call-id→name map of the transcript snapshot the fork's delta replays: the
        // anchor's own snapshot, or the one the fresh root was minted from — never a later
        // read of the live session, which may already hold another assistant turn whose
        // calls the delta does not replay (Round-3 R19).
        let btwToolNames = anchor === undefined ? new Map() : anchor.toolNames;
        if (parentContinuationId === undefined) {
          // Fresh session, in-flight first turn, or cross-profile resume without a Flare
          // continuation: mint a temporary continuation from the trunk system prompt plus
          // any existing derived messages, and pin it until the worker finishes.
          const minted = await mintBtwRoot();
          parentContinuationId = minted.parentContinuationId;
          allTurnCalls = minted.allTurnCalls;
          btwTrailing = minted.trailing;
          btwToolNames = minted.toolNames;
        }
        const authorizer = createWorkerAuthorizer({
          ctx,
          agent,
          sessionId: session.id,
          capabilities,
          screener,
          config,
          callId,
          signal: runSignal,
          // `/btw` runs with no turn open, so a flagged action can never be
          // prompted; it is allowed outright after screening instead.
          allowIdleTurn: true,
          untrustedEndpoint: endpointUntrusted,
        });
        const output = await runWorker({
          service: flareService,
          kind: 'btw',
          assignment: clean,
          allTurnCalls,
          btwTrailing,
          btwToolNames,
          // The server may no longer hold the parent continuation (a restart, an eviction):
          // the worker rebuilds once against a root minted from the trunk prompt and history.
          rebuildBtwRoot: canMintRoot ? mintBtwRoot : undefined,
          parentContinuationId,
          activeCallId: callId,
          repoRoot,
          signal: runSignal,
          reasoningEffort: model?.reasoningEffort,
          sessionId: session.id,
          authorizer,
          onProgress: (event) => {
            recorder.onProgress(event);
            flareService.emitWorkerProgress?.({
              ...event,
              sessionId: session.id,
              callId,
              kind: 'btw',
            });
          },
          onSummary: meta => record(meta),
        });
        // A cancelled run resolves with the worker's "cancelled" summary; surface it as a cancel.
        if (runSignal.aborted) throw new Error('btw cancelled');
        // `runWorker` reports before it returns: a safety net only.
        await record({ outcome: 'failed', reason: 'btw ended without reporting an outcome', endedAt: Date.now() }).catch(() => {});
        return { output };
      } catch (error) {
        const cancelled = runSignal.aborted;
        await record({
          outcome: cancelled ? 'cancelled' : 'failed',
          reason: cancelled ? 'cancelled' : (error instanceof Error ? error.message : String(error)),
          endedAt: Date.now(),
        }).catch(() => {});
        if (cancelled) throw new Error('btw cancelled');
        throw error;
      } finally {
        btwRuns.delete(key);
        // A minted root is this run's alone: retiring it while still pinned defers the
        // delete until the release below, so the worker's last fork never loses it.
        if (rootContinuationId !== undefined) flareService.adapter.retireContinuation?.(rootContinuationId);
        releaseContinuation();
      }
    };
    /**
     * Abort in-flight `/btw` runs: every one in the session, or the single `callId`.
     * @param {{ sessionId?: string, callId?: string }} [options]
     */
    flareService.cancelBtw = ({ sessionId, callId } = {}) => {
      let cancelled = 0;
      for (const run of [...btwRuns.values()]) {
        if (sessionId !== undefined && run.sessionId !== sessionId) continue;
        if (callId !== undefined && run.callId !== callId) continue;
        if (run.controller.signal.aborted) continue;
        run.controller.abort(new Error('btw cancelled'));
        cancelled += 1;
      }
      return { cancelled };
    };
  }

  ctx.on('agent/disposed', ({ agent }) => {
    const sessionId = agent.session.id;
    // A batch that never saw all its siblings would otherwise wait for the
    // deadline; flush what was accepted for this session now.
    modifyBatches.dispose(`${sessionId}:`);
    // Retire the session's residual trunk leaf when asked to (`llm-flare.retireTrunkOnSessionClose`,
    // off by default like flare-code: keeping the leaf lets a resumed session reuse the
    // continuation instead of paying one full re-prefill via the `not_found` rebuild path).
    // A fork still pinning the id defers the delete until it ends.
    const adapter = ctx.get('flare')?.adapter;
    const leaf = getTrunkLeaf(sessionId);
    if (leaf !== undefined
      && adapter?.config?.retireTrunkOnSessionClose === true
      && typeof adapter?.retireContinuation === 'function') {
      adapter.retireContinuation(leaf);
    }
    clearSessionState(sessionId);
  });
}
