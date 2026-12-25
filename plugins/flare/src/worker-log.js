/**
 * Compact, log-only metadata for every Flare worker run.
 *
 * Each `scout` / `audit` / `modify` / `/btw` worker leaves one `plugin:flare/worker`
 * record in its parent DSH session log: what was asked, how it ended, how many rounds
 * it spent, the tool/nudge steps it took (a bounded tail), which files a `modify`
 * worker changed and which files conflicted. The record is an `ignorable` plugin
 * record, so a reader that does not recognise the type keeps it and skips it, it never
 * enters the model-visible surface, and it rides along with fork and resume — which is
 * what lets a replayed session show what its workers actually did.
 *
 * Recording is best-effort: persisting a record must never fail, delay or reject the
 * worker call itself, and a worker whose host has no session store (or whose session
 * is a test stub) simply records nothing.
 */
import { importHostDsh } from './host-dsh.js';

/** The plugin record type written into the parent session log. */
export const FLARE_WORKER_RECORD_TYPE = 'plugin:flare/worker';
/** Record schema version: bump when the shape changes incompatibly. */
export const FLARE_WORKER_RECORD_VERSION = 1;

/** Steps kept per record: the tail is what matters (how the run ended), so old ones drop. */
const MAX_STEPS = 64;
const MAX_STEP_TEXT = 160;
const MAX_TASK_CHARS = 500;
const MAX_REASON_CHARS = 240;
const MAX_TOOL_CHARS = 64;
const MAX_FILES = 64;

const OUTCOMES = new Set(['succeeded', 'failed', 'round-limit', 'loop-detected', 'cancelled']);

const HOST_SESSION_STORE = '@deepseek-ai/dsh-session-store';

/** One line of plain text: whitespace collapsed, trimmed, and clipped with an ellipsis. */
function clipText(value, maxChars) {
  const text = typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '';
  if (text.length <= maxChars) return text;
  return `${text.slice(0, maxChars - 1)}…`;
}

/** A non-negative integer, or undefined when the value is not a finite number. */
function toCount(value) {
  const number = Number(value);
  if (!Number.isFinite(number)) return undefined;
  return Math.max(0, Math.trunc(number));
}

/** A finite positive integer, or undefined (Infinity / garbage mean "no budget"). */
function toPositiveInteger(value) {
  const number = Number(value);
  if (!Number.isFinite(number) || number < 1) return undefined;
  return Math.trunc(number);
}

/** Group changed files into the record's canonical buckets, capped with `filesDropped`. */
function normalizeFilesChanged(value) {
  if (value === null || typeof value !== 'object') return undefined;
  const buckets = { created: [], modified: [], deleted: [] };
  for (const key of ['created', 'modified', 'deleted']) {
    const list = Array.isArray(value[key]) ? value[key] : [];
    for (const entry of list) {
      const rel = typeof entry === 'string' ? entry.trim() : '';
      if (rel.length > 0) buckets[key].push(rel);
    }
  }
  const total = buckets.created.length + buckets.modified.length + buckets.deleted.length;
  if (total === 0) return undefined;
  if (total <= MAX_FILES) return { filesChanged: buckets };
  const kept = { created: [], modified: [], deleted: [] };
  let remaining = MAX_FILES;
  for (const key of ['created', 'modified', 'deleted']) {
    kept[key] = buckets[key].slice(0, remaining);
    remaining -= kept[key].length;
  }
  return { filesChanged: kept, filesDropped: total - MAX_FILES };
}

/** Conflict paths, accepting the batch's `{ rel }` objects as well as plain strings. */
function normalizeConflicts(value) {
  const out = [];
  for (const entry of Array.isArray(value) ? value : []) {
    const rel = typeof entry === 'string'
      ? entry
      : typeof entry?.rel === 'string'
        ? entry.rel
        : typeof entry?.path === 'string'
          ? entry.path
          : '';
    const trimmed = rel.trim();
    if (trimmed.length > 0) out.push(trimmed);
  }
  return out.length > 0 ? out : undefined;
}

/**
 * Collect one worker run's metadata as it happens, without touching what the worker
 * does or what the model sees: feed every progress event to `onProgress`, then call
 * `finish` once with how the run ended.
 *
 * @param {{ callId?: string, kind?: string, task?: string, maxRounds?: number, startedAt?: number }} init
 * @returns {{ onProgress(event: any): void, finish(meta?: any): any }}
 */
export function createWorkerRecorder({ callId, kind, task, maxRounds, startedAt } = {}) {
  const startTime = toCount(startedAt) ?? Date.now();
  const recordCallId = typeof callId === 'string' ? callId : '';
  const recordKind = typeof kind === 'string' && kind.trim().length > 0 ? kind.trim() : 'scout';
  const recordTask = clipText(task, MAX_TASK_CHARS);
  const budget = toPositiveInteger(maxRounds);

  let rounds = 0;
  const steps = [];
  let stepsDropped = 0;
  /**
   * Tool steps whose `tool-done` event has not arrived yet, by the worker's own call id:
   * the completion event adds the call's duration, shell exit status and failure flag to
   * the very step its `tool` event pushed (v0.5.4).
   * @type {Map<number, any>}
   */
  const pendingTools = new Map();

  const pushStep = (step) => {
    steps.push(step);
    if (steps.length > MAX_STEPS) {
      steps.shift();
      stepsDropped += 1;
    }
  };

  return {
    onProgress(event) {
      if (event === null || typeof event !== 'object') return;
      const eventRound = toCount(event.round);
      if (eventRound !== undefined && eventRound > rounds) rounds = eventRound;
      const round = eventRound ?? rounds;
      if (event.phase === 'tool') {
        const tool = clipText(event.tool, MAX_TOOL_CHARS);
        const summary = clipText(event.summary, MAX_STEP_TEXT);
        const step = { round, kind: 'tool', tool: tool.length > 0 ? tool : 'unknown' };
        if (summary.length > 0) step.summary = summary;
        const toolId = toCount(event.toolId);
        if (toolId !== undefined) pendingTools.set(toolId, step);
        pushStep(step);
        return;
      }
      if (event.phase === 'tool-done') {
        // Attach the call's outcome to the step its `tool` event pushed. A step already
        // shifted out of the 64-step tail is gone for good, which is fine: the record only
        // keeps the tail anyway. Fields stay JSON-plain and optional: a duration only when
        // measured, an exit status only when the call had one, `isError` only when true.
        const toolId = toCount(event.toolId);
        const step = toolId === undefined ? undefined : pendingTools.get(toolId);
        if (toolId !== undefined) pendingTools.delete(toolId);
        if (step === undefined) return;
        const durationMs = toCount(event.durationMs);
        if (durationMs !== undefined) step.durationMs = durationMs;
        const exitCode = toCount(event.exitCode);
        if (exitCode !== undefined) step.exitCode = exitCode;
        if (event.isError === true) step.isError = true;
        return;
      }
      if (event.phase === 'nudge') {
        const message = clipText(event.message, MAX_STEP_TEXT);
        // A verdict without text would render as `nudge: undefined` — never record one.
        if (message.length === 0 || message === 'undefined' || message === 'null') return;
        pushStep({ round, kind: 'nudge', message });
      }
    },

    /**
     * Build the final record. Every value is plain JSON (no `undefined`, `NaN` or
     * `Infinity`), because DSH's plugin record writer rejects anything that is not
     * losslessly serializable and drops the whole record when it does.
     */
    finish(meta = {}) {
      const endedAt = toCount(meta?.endedAt) ?? Date.now();
      const outcome = typeof meta?.outcome === 'string' && OUTCOMES.has(meta.outcome) ? meta.outcome : 'failed';
      const metaRounds = toCount(meta?.rounds);
      const effectiveRounds = metaRounds === undefined ? rounds : Math.max(rounds, metaRounds);
      const effectiveMaxRounds = toPositiveInteger(meta?.maxRounds) ?? budget;
      const reason = outcome === 'succeeded' ? '' : clipText(meta?.reason, MAX_REASON_CHARS);
      const files = normalizeFilesChanged(meta?.filesChanged);
      const conflicts = normalizeConflicts(meta?.conflicts);
      // How many pins the worker asked for (text and image pins): recorded as counts so a
      // finished lane's header can name `(N pins)` without re-parsing the result envelope
      // (v0.5.4). Zero means "no pins", so the keys are omitted then.
      const pins = toCount(meta?.pins);
      const imagePins = toCount(meta?.imagePins);
      return {
        version: FLARE_WORKER_RECORD_VERSION,
        callId: recordCallId,
        kind: recordKind,
        task: recordTask,
        startedAt: startTime,
        durationMs: Math.max(0, endedAt - startTime),
        outcome,
        rounds: effectiveRounds,
        ...(effectiveMaxRounds === undefined ? {} : { maxRounds: effectiveMaxRounds }),
        ...(reason.length > 0 ? { reason } : {}),
        steps: steps.map(step => ({ ...step })),
        ...(stepsDropped > 0 ? { stepsDropped } : {}),
        ...(files === undefined ? {} : { filesChanged: files.filesChanged }),
        ...(files?.filesDropped === undefined ? {} : { filesDropped: files.filesDropped }),
        ...(conflicts === undefined ? {} : { conflicts }),
        ...(pins === undefined || pins === 0 ? {} : { pins }),
        ...(imagePins === undefined || imagePins === 0 ? {} : { imagePins }),
      };
    },
  };
}

/** The host's `appendPluginRecord`, resolved once from the running dsh install. */
let cachedAppendPluginRecord;

/**
 * Resolve `appendPluginRecord` from the module instance the host process already
 * loaded. `@deepseek-ai/dsh-session-store` reaches `Session`'s private fields through
 * a module-private WeakMap, so a second copy of the package (one loaded from this
 * repo instead of the running `dsh`) throws `Cannot read private member #appendRecord`
 * when handed a host `Session`. Resolving through the host entrypoint keeps the
 * module identity intact; a bare specifier import is only the fallback.
 */
async function loadAppendPluginRecord() {
  try {
    const loaded = await importHostDsh(HOST_SESSION_STORE);
    if (typeof loaded?.appendPluginRecord === 'function') return loaded.appendPluginRecord;
  } catch {
    /* this host has no session store */
  }
  return undefined;
}

async function resolveAppendPluginRecord(injected) {
  if (typeof injected === 'function') return injected;
  if (typeof cachedAppendPluginRecord === 'function') return cachedAppendPluginRecord;
  const loaded = await loadAppendPluginRecord();
  if (typeof loaded === 'function') cachedAppendPluginRecord = loaded;
  return loaded;
}

/**
 * Append one worker record to the parent DSH session log as an `ignorable: true`
 * plugin record. Never throws and never rejects: persistence is best-effort, so a
 * host without `@deepseek-ai/dsh-session-store`, a test-stub session, or a rejected
 * record cannot fail a worker call.
 *
 * @param {any} session the parent DSH session (or a stub in tests)
 * @param {any} record a record from {@link createWorkerRecorder}`.finish`
 * @param {{ appendPluginRecord?: (session: any, type: string, data: any) => any }} [options]
 *   `appendPluginRecord` overrides the lazy host resolution (tests inject it directly)
 * @returns {Promise<{ ok: true, seq: any } | { ok: false, error: string }>}
 */
export async function appendWorkerRecord(session, record, options = {}) {
  if (session === undefined || session === null) {
    return { ok: false, error: 'no session to record into' };
  }
  try {
    const appendPluginRecord = await resolveAppendPluginRecord(options?.appendPluginRecord);
    if (typeof appendPluginRecord !== 'function') {
      return { ok: false, error: 'appendPluginRecord is unavailable in this host' };
    }
    const seq = await appendPluginRecord(session, FLARE_WORKER_RECORD_TYPE, record);
    return { ok: true, seq };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}
