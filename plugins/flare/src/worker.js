/** Flare Code scout/audit/modify forked worker loop. */
import fsp from 'node:fs/promises';
import path from 'node:path';
import {
  MAX_FORK_PROMPT_CHARS,
  MIN_KEPT_REASONING_CHARS,
  allowedToolChoice,
  modifyAllowedTools,
  parseWorkerReturnJson,
  scoutAllowedTools,
  strictToolsEnabled,
  supportsContinueFinalMessage,
} from './catalog.js';
export { MIN_KEPT_REASONING_CHARS, supportsContinueFinalMessage };
import {
  OverlayWorkspace,
  SHELL_FLUSH_CHUNK_BYTES,
  SHELL_FLUSH_INTERVAL_MS,
  SHELL_LIVE_HEAD_BUDGET,
  readFileBounded,
  resolveEffectiveEntry,
  truncateUtf8Bytes,
} from './workspaces.js';
import { containsGitComponent } from './containment.js';
import { LoopGuard, WorkerProgressGuard } from './loop-guard.js';
import { addTouchedFiles } from './state.js';
import { ownerLabel, partitionConflicts } from './conflicts.js';

const ROLE = {
  system: 'ROLE_SYSTEM',
  developer: 'ROLE_DEVELOPER',
  user: 'ROLE_USER',
  assistant: 'ROLE_ASSISTANT',
  tool: 'ROLE_TOOL',
};

/**
 * The default `modify` round budget: the backstop for a worker doing endlessly
 * *different* calls (kept for backwards compatibility with callers/tests).
 */
export const MAX_ROUNDS = 128;
/**
 * The default round budget for read-only `scout`/`audit` workers and `/btw` side
 * questions: enough for a focused investigation without a 100+ round marathon.
 */
export const SCOUT_AUDIT_MAX_ROUNDS = 32;
/**
 * Round at which a `modify` worker gets one soft half-budget nudge (default 128-round
 * budget), well before the final wrap-up warning.
 */
export const MODIFY_HALF_BUDGET_NUDGE_ROUND = 64;
/**
 * How many rounds before the limit the worker is told to wrap up, so it can call
 * `finish` itself (summary, pins, honest success flag) instead of being cut off.
 */
export const ROUND_LIMIT_NUDGE_ROUNDS = 2;
const MAX_PREMATURE_FINISH_RETRIES = 2;
const MAX_LOOP_BREAKS_PER_WORKER = 2;
const MAX_INLINE_DIFF_LINES = 160;
const MAX_INLINE_DIFF_BYTES = 12 * 1024;

/** Tool-result text for a mutating modify-worker call refused after the session turns read-only. */
export const READ_ONLY_TOOL_ERROR = 'Refused: session permission mode is read-only.';
/** Summary when a modify worker discards its overlay because the session turned read-only. */
export const READ_ONLY_DISCARD_SUMMARY = 'session switched to read-only while the modify worker was running; overlay changes were discarded rather than written to disk';
/**
 * Tool-result text when the user interrupted the worker's active tool: the tool is
 * cancelled, its row is an error, and the worker keeps its workspace (and its overlay)
 * alive for the next round instead of ending the turn.
 */
export const WORKER_TOOL_INTERRUPTED_RESULT = 'Interrupted by user: active tool was cancelled while preserving the workspace overlay. Check any user steering message or adjust your approach.';

/** Code points kept of a running worker's trailing reasoning preview. */
export const WORKER_REASONING_TAIL_CHARS = 512;
/**
 * Minimum spacing between `reasoningTail` snapshots while a worker's reasoning streams.
 * A snapshot replaces the previous one (a trailing window, not a delta), so one event
 * every 100 ms keeps a live preview without one notification per token.
 */
export const WORKER_REASONING_FLUSH_INTERVAL_MS = 100;
/**
 * The most image pins one worker result may carry, and the combined encoded-byte budget
 * across all of them. A worker returns whatever it pinned, so both are bounded before any
 * file is read and before the host attachment store sees the batch.
 */
export const MAX_IMAGE_PINS = 8;
export const MAX_IMAGE_PIN_TOTAL_BYTES = 16 * 1024 * 1024;
/**
 * The bounds one text pin batch is hydrated under: at most 16 snippets, 128 KiB read from
 * a single file and 512 KiB across the batch. Every pin reference is a file read, so an
 * unbounded batch (a worker is free to return any count) would read the whole repository.
 */
export const MAX_TEXT_PINS = 16;
export const MAX_TEXT_PIN_FILE_BYTES = 128 * 1024;
export const MAX_TEXT_PIN_TOTAL_BYTES = 512 * 1024;
/** Context lines kept on either side of a conflict marker block in auto conflict pins. */
export const CONFLICT_PIN_CONTEXT_LINES = 5;
/** Binary probe window matching upstream `BINARY_PROBE_BYTES` (8 KiB). */
const BINARY_PROBE_BYTES = 8 * 1024;

/**
 * The last `maxChars` Unicode code points of `text` — the trailing window the expanded
 * thinking preview renders. Counted in code points (not UTF-16 units), so an astral
 * character (a surrogate pair) is never split in half.
 *
 * Walks backwards from the end and stops once `maxChars` code points are counted, so the
 * work is bounded by the window rather than by the input length and no full code-point
 * array is allocated. Trimming a multi-megabyte string costs a scan of at most `maxChars`
 * code points, which is what makes it cheap enough to run on every reasoning append.
 */
export function tailChars(text, maxChars = WORKER_REASONING_TAIL_CHARS) {
  if (typeof text !== 'string' || text.length === 0) return '';
  const limit = Number.isFinite(maxChars) ? Math.max(0, Math.trunc(maxChars)) : 0;
  if (limit === 0) return '';
  let start = text.length;
  let counted = 0;
  while (start > 0 && counted < limit) {
    start -= 1;
    const code = text.charCodeAt(start);
    // The low half of a surrogate pair: step onto its high half so the pair stays whole.
    if (code >= 0xdc00 && code <= 0xdfff && start > 0) {
      const high = text.charCodeAt(start - 1);
      if (high >= 0xd800 && high <= 0xdbff) start -= 1;
    }
    counted += 1;
  }
  if (start === 0) return text;
  return text.slice(start);
}

/**
 * Append `text` to a trailing reasoning window, keeping only the last `maxChars` code
 * points.
 *
 * The window is trimmed on every append, so the buffer stays bounded (at most `maxChars`
 * code points) however long the reasoning stream runs — the stream's history is never
 * retained, and a snapshot emits the buffer without re-scanning everything reasoned so far.
 */
export function appendTailWindow(window, text, maxChars = WORKER_REASONING_TAIL_CHARS) {
  const base = typeof window === 'string' ? window : '';
  if (typeof text !== 'string' || text.length === 0) return base;
  const limit = Number.isFinite(maxChars) ? Math.max(0, Math.trunc(maxChars)) : 0;
  // A chunk of at least `2 * limit` UTF-16 units carries at least `limit` code points (the
  // worst case is all surrogate pairs), so it fills the window on its own and the old
  // buffer can never contribute to the result — no concatenation needed.
  if (limit > 0 && text.length >= 2 * limit) return tailChars(text, limit);
  return tailChars(base + text, limit);
}

class WorkerLoopDetected extends Error {
  constructor(detection) {
    super(detection.reason);
    this.name = 'WorkerLoopDetected';
    this.detection = detection;
  }
}

function createAppendQueue() {
  const items = [];
  let waiter;
  let ended = false;
  return {
    push(text, flush) {
      if (ended || typeof text !== 'string' || text.length === 0) return;
      items.push({ text, flush_prefill: flush === true });
      if (waiter !== undefined) {
        const resolve = waiter;
        waiter = undefined;
        resolve();
      }
    },
    end() {
      ended = true;
      if (waiter !== undefined) {
        const resolve = waiter;
        waiter = undefined;
        resolve();
      }
    },
    async *iterator() {
      while (true) {
        if (items.length > 0) {
          yield items.shift();
        } else if (ended) {
          return;
        } else {
          await new Promise((resolve) => { waiter = resolve; });
        }
      }
    },
  };
}

/**
 * The continuation id carried by an `Append` response — or by a failure that opened one
 * before the stream broke, so the caller can still delete it instead of leaking it.
 */
function appendContinuationId(result) {
  const extract = (value, depth = 0) => {
    if (value === null || typeof value !== 'object') return undefined;
    const candidates = [
      value.continuation?.continuation_id,
      value.continuation_id,
      value.continuationId,
      value.metadata?.continuation_id,
      value.metadata?.continuationId,
    ];
    for (const candidate of candidates) {
      if (typeof candidate === 'string' && candidate.length > 0) return candidate;
    }
    if (depth >= 2) return undefined;
    return extract(value.cause, depth + 1) ?? extract(value.error, depth + 1);
  };
  if (result === null || typeof result !== 'object') return undefined;
  if (Object.prototype.hasOwnProperty.call(result, '__error')) return extract(result.__error);
  return extract(result) ?? extract(result.error);
}

function textMessage(role, text) {
  return { role: ROLE[role], parts: [{ text }] };
}

function toolResultMessage(callId, name, content, isError = false, imageUrls = []) {
  return {
    role: ROLE.tool,
    parts: [{
      tool_result: {
        id: callId,
        name,
        content,
        is_error: isError,
        image_urls: imageUrls,
      },
    }],
  };
}

/**
 * One signal that aborts when the outer worker signal or a round's tool controller fires.
 * The tool controller alone is aborted by a staged Esc (`interruptTools()`), so a running
 * shell child dies while the worker, its continuation and its overlay stay alive.
 *
 * @param {AbortSignal | undefined} outer full-worker abort signal
 * @param {AbortController} controller per-round tool controller
 * @returns {AbortSignal} linked tool signal
 */
function linkToolSignal(outer, controller) {
  if (outer === undefined || outer === null) return controller.signal;
  if (typeof AbortSignal.any === 'function') return AbortSignal.any([outer, controller.signal]);
  if (outer.aborted) controller.abort(outer.reason);
  else outer.addEventListener('abort', () => controller.abort(outer.reason), { once: true });
  return controller.signal;
}

function clampSummary(text, maxChars) {
  const first = String(text ?? '').split('\n')[0].trim();
  if (first.length <= maxChars) return first;
  return `${first.slice(0, maxChars)}…`;
}

function progressText(value, maxChars) {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim();
  return text.length > maxChars ? `${text.slice(0, maxChars - 1)}…` : text;
}

const NUDGE_FALLBACK = 'loop guard nudge';

/**
 * The message text for a `nudge` progress event.
 *
 * A loop-guard verdict carries its text in `message` (when the verdict is a nudge)
 * or `reason` (when it terminates), so a call site that picks the wrong field — or a
 * verdict that omits it — interpolates `undefined` and the host renders
 * `nudge: undefined`. Take the candidates in order, skip anything that is not a
 * usable string, and fall back to a fixed label.
 */
export function nudgeText(...candidates) {
  for (const candidate of candidates) {
    if (typeof candidate !== 'string') continue;
    const text = candidate.replace(/\s+/g, ' ').trim();
    if (text.length === 0) continue;
    if (text === 'undefined' || text === 'null') continue;
    return text;
  }
  return NUDGE_FALLBACK;
}

/** A compact one-line description of a workspace tool call for progress updates. */
function summarizeToolCall(name, args) {
  if (name === 'shell') return progressText(args?.command, 100);
  if (name === 'read') {
    const file = progressText(args?.path, 80);
    if (file.length === 0) return '';
    const start = Number(args?.start_line);
    const end = Number(args?.end_line);
    if (Number.isFinite(start) && args?.start_line !== undefined && args?.start_line !== null) {
      return `${file}:${start}${Number.isFinite(end) && args?.end_line !== undefined && args?.end_line !== null && end !== start ? `-${end}` : ''}`;
    }
    return file;
  }
  if (name === 'grep') {
    const pattern = progressText(args?.pattern, 70);
    if (pattern.length === 0) return '';
    const where = progressText(args?.path, 60);
    return where.length > 0 ? `${pattern}, ${where}` : pattern;
  }
  if (name === 'edit' || name === 'write' || name === 'view_image') return progressText(args?.path, 100);
  if (name === 'finish') return '';
  return '';
}

function parseArgs(raw) {
  if (raw === undefined || raw === null || raw === '') return {};
  if (typeof raw === 'object') return raw;
  try {
    return JSON.parse(String(raw));
  } catch {
    return {};
  }
}

/**
 * The pins a worker asked for, read verbatim from `repoRoot`.
 *
 * `queued` says the worker's own edits were NOT applied to `repoRoot` yet (an early joiner
 * of a parallel `modify` batch): the snippets were read from the pre-batch tree, so the
 * label has to say so instead of promising a view that already includes this worker's work.
 */
function formatPinsBlock(pins, dropped, queued = false) {
  if (pins.length === 0 && dropped === 0) return '';
  let out = '';
  if (pins.length > 0) {
    out += queued
      ? "\n\nPins (verbatim from pre-batch disk; this worker's edits are queued):"
      : '\n\nPins (verbatim from disk):';
    for (const pin of pins) {
      const header = pin.note.length > 0
        ? `\n--- ${pin.path}:${pin.start_line}-${pin.end_line} (${pin.note}) ---\n`
        : `\n--- ${pin.path}:${pin.start_line}-${pin.end_line} ---\n`;
      out += header + pin.snippet;
    }
  }
  if (dropped > 0) out += `\n[dropped ${dropped} invalid/out-of-repo pin reference(s)]`;
  return out;
}

/** The image pins, attached in order; the same `queued` caveat as {@link formatPinsBlock}. */
function formatImagePinsBlock(pins, dropped, queued = false) {
  if (pins.length === 0 && dropped === 0) return '';
  let out = '';
  if (pins.length > 0) {
    out += queued
      ? "\n\nImage pins (attached visually in order from this worker's overlay or the pre-batch disk; this worker's edits are queued):"
      : '\n\nImage pins (attached visually in order from disk):';
    for (let index = 0; index < pins.length; index += 1) {
      const pin = pins[index];
      const dims = pin.width !== undefined && pin.height !== undefined ? `${pin.width}x${pin.height}, ` : '';
      const size = pin.byteLen < 1024 ? `${pin.byteLen} B` : `${(pin.byteLen / 1024).toFixed(1)} KiB`;
      const note = pin.note.length > 0 ? ` — ${pin.note}` : '';
      out += `\n[image ${index + 1}] ${pin.path} (${pin.mimeType}, ${dims}${size})${note}`;
    }
  }
  if (dropped > 0) out += `\n[dropped ${dropped} invalid/out-of-repo/oversized image pin reference(s)]`;
  return out;
}

function formatScoutOutput(success, summary, pins, droppedPins, imagePins = [], droppedImagePins = 0) {
  let out = `success: ${success}\nSummary: ${String(summary ?? '').trim()}`;
  out += formatPinsBlock(pins, droppedPins);
  out += formatImagePinsBlock(imagePins, droppedImagePins);
  return out;
}

function formatDiffSection(diff) {
  if (diff.files.length === 0) return '\n\nDiff: (no repository changes)';
  const fileList = diff.files.map(file => `${file.rel_path} (+${file.added_lines} -${file.removed_lines})`);
  const header = `\n\nChanged files (${diff.files.length}, +${diff.total_added} -${diff.total_removed}): ${fileList.join(', ')}`;
  const totalLines = diff.combined_diff.split('\n').length;
  if (totalLines <= MAX_INLINE_DIFF_LINES && Buffer.byteLength(diff.combined_diff, 'utf8') <= MAX_INLINE_DIFF_BYTES) {
    return `${header}\n\`\`\`diff\n${diff.combined_diff}\`\`\``;
  }
  let preview = '';
  let keptLines = 0;
  for (const line of diff.combined_diff.split('\n')) {
    if (keptLines >= MAX_INLINE_DIFF_LINES
      || (preview.length > 0 && Buffer.byteLength(preview + line + '\n', 'utf8') > MAX_INLINE_DIFF_BYTES)) break;
    preview += `${line}\n`;
    keptLines += 1;
  }
  const omitted = Math.max(0, totalLines - keptLines);
  return `${header}\n\`\`\`diff\n${preview}... [truncated ${omitted} remaining diff line(s); full files are on disk]\n\`\`\``;
}

/**
 * The summary of a modify worker stopped at its round limit. It has to say plainly that
 * the work it had already completed is in the repository: the trunk prompt says a failed
 * call writes nothing, and a capped worker is the exception — re-running the whole task
 * would throw away edits that are already on disk.
 */
function partialRoundLimitSummary(summary, diff) {
  const base = String(summary ?? '').trim();
  if (diff.files.length === 0) return `${base} — no repository changes had been made yet`;
  return `${base} — the work it had already completed was applied to the repository (see Changed files below); continue from it instead of repeating it`;
}

/**
 * A modify worker's changed files, grouped the way the worker-log record reports them
 * (the overlay diff's `kind` is `created` / `modified` / `deleted`).
 */
function filesChangedFromDiff(diff) {
  const created = [];
  const modified = [];
  const deleted = [];
  for (const file of Array.isArray(diff?.files) ? diff.files : []) {
    const rel = typeof file?.rel_path === 'string' ? file.rel_path : '';
    if (rel.length === 0) continue;
    if (file.kind === 'created') created.push(rel);
    else if (file.kind === 'deleted') deleted.push(rel);
    else modified.push(rel);
  }
  return { created, modified, deleted };
}

/** The paths of a worker's own merge conflicts, for the worker-log record. */
function conflictPathsOf(conflicts) {
  const out = [];
  for (const conflict of Array.isArray(conflicts) ? conflicts : []) {
    const rel = typeof conflict?.rel === 'string'
      ? conflict.rel
      : typeof conflict?.path === 'string'
        ? conflict.path
        : '';
    if (rel.length > 0) out.push(rel);
  }
  return out;
}

/**
 * The conflict section of a modify worker's result: one line per file that could not be
 * applied cleanly, with any candidate files preserved beside it. Only this worker's *own*
 * conflicts belong here — they are what fails the change. An attributed conflict came from
 * a sibling batch merge; one without an owner came from applying this worker's own change
 * (a blocked symlink escape, say), and the section says which. Empty when the change
 * applied cleanly (or the worker was not batched).
 */
export function formatConflictsBlock(conflicts, conflictPins = []) {
  if (!Array.isArray(conflicts) || conflicts.length === 0) return '';
  const lines = conflicts.map((conflict) => {
    const candidates = Array.isArray(conflict?.candidates) && conflict.candidates.length > 0
      ? `; candidates: ${conflict.candidates.join(', ')}`
      : '';
    const spans = formatConflictSpans(conflict);
    return `- ${conflict?.rel ?? '?'}${spans} — ${conflict?.reason ?? 'conflict'}${candidates}`;
  });
  const merged = conflicts.some(conflict => conflict?.owner !== undefined && conflict?.owner !== null);
  const header = merged
    ? `\n\nConflicts (${conflicts.length}) — this worker's change was merged with sibling modify workers and did not apply cleanly:`
    : `\n\nConflicts (${conflicts.length}) — this worker's change could not be applied to the repository:`;
  const pins = formatPinsBlock(Array.isArray(conflictPins) ? conflictPins : [], 0);
  return `${header}\n${lines.join('\n')}${pins}`;
}

/** Inline ` (L10-L18, L40-L46)` line spans for a conflict that wrote markers. */
function formatConflictSpans(conflict) {
  const spans = Array.isArray(conflict?.conflictSpans) ? conflict.conflictSpans : [];
  const formatted = [];
  for (const span of spans) {
    const start = Number(span?.startLine);
    const end = Number(span?.endLine);
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end)) continue;
    formatted.push(`L${start}-L${end}`);
  }
  return formatted.length > 0 ? ` (${formatted.join(', ')})` : '';
}

/**
 * The sibling-conflict section: files another modify worker in the batch could not
 * merge cleanly. This worker's own change applied, so the result stays
 * `success: true` — the owning worker is named instead of blaming this one.
 */
export function formatSiblingConflictsBlock(conflicts, conflictPins = []) {
  if (!Array.isArray(conflicts) || conflicts.length === 0) return '';
  const lines = conflicts.map((conflict) => {
    const candidates = Array.isArray(conflict?.candidates) && conflict.candidates.length > 0
      ? `; candidates: ${conflict.candidates.join(', ')}`
      : '';
    return `- ${conflict?.rel ?? '?'}${formatConflictSpans(conflict)} — ${conflict?.reason ?? 'conflict'}${candidates} (owner: ${ownerLabel(conflict?.owner)})`;
  });
  const pins = formatPinsBlock(Array.isArray(conflictPins) ? conflictPins : [], 0);
  return `\n\nSibling conflicts (${conflicts.length}) — other modify workers in this batch did not merge cleanly (this worker's own change applied):\n${lines.join('\n')}${pins}`;
}

/**
 * Appended to a batched `modify` result when this worker was an early joiner: the
 * batch applies or merges once the last sibling of the step settles, and the next
 * model request waits for it, so the change is in the repository before the model
 * acts on this result. A conflict it causes is reported on the last sibling.
 */
export const BATCH_QUEUED_NOTE = "\n\nBatch: this change is merged with the sibling modify workers' changes before your next step; a conflict it causes is listed under \"Sibling conflicts\" in the result of the sibling that finished last.";

/**
 * Where a pin path lands inside `root`, or undefined when it leaves the root or names a
 * `.git` segment. This is the lexical half only — a symlink is checked again after
 * {@link resolvePinFile} resolves it.
 */
function pinLexicalPath(root, raw) {
  const absolute = path.isAbsolute(raw) ? raw : path.resolve(root, raw);
  const rel = path.relative(root, absolute);
  if (rel.length === 0 || rel.startsWith('..') || path.isAbsolute(rel)) return undefined;
  if (containsGitComponent(rel)) return undefined;
  return absolute;
}

/**
 * The roots a pin may live in: the overlay's upper layer first when the worker's work is
 * still queued in a batch, then the repository itself.
 */
function pinRoots(canonicalRoot, overlayRoot) {
  return overlayRoot === undefined || overlayRoot === canonicalRoot
    ? [canonicalRoot]
    : [overlayRoot, canonicalRoot];
}

/**
 * Resolve one in-repository pin to the real file it names, or undefined when it may not be
 * read: outside every allowed root, inside `.git/` (before or after symlink resolution),
 * not a regular file, or larger than `maxBytes`.
 *
 * The `.git` check runs on the resolved path as well as the lexical one: a repository
 * symlink (`leak.png -> .git/hidden.png`) is clean until it is followed. `stat` follows
 * symlinks too, so a FIFO, socket, device or directory is refused here, before any read —
 * `readFile` on a FIFO with no writer never returns.
 */
async function resolvePinFile(roots, absolute, maxBytes) {
  const allowed = Array.isArray(roots) ? roots : [roots];
  let resolved;
  try {
    resolved = await fsp.realpath(absolute);
  } catch {
    return undefined;
  }
  const contained = allowed.some((root) => {
    const rel = path.relative(root, resolved);
    return rel.length > 0 && !rel.startsWith('..') && !path.isAbsolute(rel) && !containsGitComponent(rel);
  });
  if (!contained) return undefined;
  let st;
  try {
    st = await fsp.stat(resolved);
  } catch {
    return undefined;
  }
  if (!st.isFile()) return undefined;
  if (!Number.isFinite(st.size) || st.size > maxBytes) return undefined;
  return resolved;
}

/** `raw` as a `/`-separated path relative to `root`, or undefined when it leaves `root`. */
function pinRelativeIn(root, raw) {
  const absolute = pinLexicalPath(root, raw);
  if (absolute === undefined) return undefined;
  return path.relative(root, absolute).split(path.sep).join('/');
}

/**
 * The file a pin names in the overlay's merged view, or undefined when that view shows no
 * such path.
 *
 * The lookup goes through {@link resolveEffectiveEntry}: an upper entry shadows the
 * repository's copy, and a char-device whiteout, a `.wh.<name>` marker or an opaque upper
 * directory (`.wh..wh..opq` / `trusted.overlay.opaque`) removes the lower one — so an
 * early joiner's pin never resurrects a file its worker deleted.
 */
async function resolveMergedPin(merged, roots, canonicalRoot, overlayRoot, raw, maxBytes) {
  const rel = pinRelativeIn(canonicalRoot, raw) ?? pinRelativeIn(overlayRoot, raw);
  if (rel === undefined) return undefined;
  const entry = await resolveEffectiveEntry(merged, rel);
  if (entry === undefined) return undefined;
  if (entry.kind !== 'file' && entry.kind !== 'symlink') return undefined;
  return await resolvePinFile(roots, entry.absolute, maxBytes);
}

/**
 * Hydrate the text pins a worker asked for, bounded in pin count, per-file bytes and
 * aggregate bytes.
 *
 * Each file is read through an open descriptor ({@link readFileBounded}): the type and size
 * checked are the ones of the bytes returned, so a FIFO cannot hang the read and a file
 * swapped for a symlink between a stat and a read cannot redirect it. A pin that leaves the
 * repository, names `.git/`, is not a regular file, or does not fit the remaining budget is
 * dropped and counted.
 *
 * @param {string} repoRoot repository the pin paths are relative to.
 * @param {Array<{ path?: unknown, note?: unknown, start_line?: unknown, end_line?: unknown }>} requested text pins
 * @param {{ maxPins?: number, perFileBytes?: number, maxTotalBytes?: number }} [options]
 */
export async function hydratePins(repoRoot, requested, options = {}) {
  const maxPins = Number.isFinite(options?.maxPins) ? Math.max(0, Math.trunc(options.maxPins)) : MAX_TEXT_PINS;
  const perFileBytes = Number.isFinite(options?.perFileBytes)
    ? Math.max(0, Math.trunc(options.perFileBytes))
    : MAX_TEXT_PIN_FILE_BYTES;
  const maxTotalBytes = Number.isFinite(options?.maxTotalBytes)
    ? Math.max(0, Math.trunc(options.maxTotalBytes))
    : MAX_TEXT_PIN_TOTAL_BYTES;
  const canonicalRoot = await fsp.realpath(repoRoot).catch(() => path.resolve(repoRoot));
  const pins = [];
  let dropped = 0;
  let totalBytes = 0;
  for (const pin of requested) {
    const raw = String(pin.path ?? '').trim();
    if (raw.length === 0) {
      dropped += 1;
      continue;
    }
    // Count and byte caps, checked before any read: a worker returns whatever pin
    // references it chose, and every one of them is a file read.
    const room = Math.min(perFileBytes, maxTotalBytes - totalBytes);
    if (pins.length >= maxPins || room <= 0) {
      dropped += 1;
      continue;
    }
    try {
      const absolute = pinLexicalPath(canonicalRoot, raw);
      if (absolute === undefined) {
        dropped += 1;
        continue;
      }
      const resolved = await resolvePinFile([canonicalRoot], absolute, room);
      if (resolved === undefined) {
        dropped += 1;
        continue;
      }
      const read = await readFileBounded(resolved, room);
      if (!read.ok) {
        dropped += 1;
        continue;
      }
      // Binary/NUL content is rejected cleanly instead of decoding into garbled UTF-8 text
      // (upstream flare-code probes the first 8 KiB for NUL, then requires valid UTF-8).
      const probe = read.bytes.subarray(0, Math.min(read.bytes.length, BINARY_PROBE_BYTES));
      if (probe.includes(0) || !Buffer.from(read.bytes.toString('utf8'), 'utf8').equals(read.bytes)) {
        dropped += 1;
        continue;
      }
      const lines = read.bytes.toString('utf8').split(/\r?\n/);
      if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
      const start = Math.max(1, Number(pin.start_line));
      if (lines.length === 0 || !Number.isSafeInteger(start) || start > lines.length) {
        dropped += 1;
        continue;
      }
      // Clamp the requested end to the file: a pin spanning past EOF lands on the last
      // line (and an end below start includes at least the start line), matching upstream.
      const end = Math.min(lines.length, Math.max(start, Number(pin.end_line)));
      if (!Number.isSafeInteger(end) || end < start) {
        dropped += 1;
        continue;
      }
      let snippet = '';
      for (let lineNo = start; lineNo <= end; lineNo += 1) {
        snippet += `L${lineNo}: ${lines[lineNo - 1]}\n`;
      }
      totalBytes += read.bytes.length;
      pins.push({ ...pin, path: raw, start_line: start, end_line: end, snippet });
    } catch {
      dropped += 1;
    }
  }
  return { pins, dropped };
}

/**
 * Auto-hydrate verbatim disk pins spanning `±CONFLICT_PIN_CONTEXT_LINES` around every
 * conflict marker block reported in `conflicts`, matching upstream flare-code's
 * `hydrate_conflict_pins`. Overlapping or adjacent expanded spans in the same file are
 * merged, and binary/structural conflicts without marker spans are skipped.
 *
 * @param {string} repoRoot repository the conflict paths are relative to.
 * @param {any[]} conflicts merge conflict entries (`rel`, `reason`, `conflictSpans`).
 * @returns {Promise<any[]>} hydrated pins, in conflict/span order.
 */
export async function hydrateConflictPins(repoRoot, conflicts) {
  const requested = [];
  for (const conflict of Array.isArray(conflicts) ? conflicts : []) {
    const spans = Array.isArray(conflict?.conflictSpans) ? conflict.conflictSpans : [];
    if (spans.length === 0) continue;
    const expanded = [];
    for (const span of spans) {
      const start = Number(span?.startLine);
      const end = Number(span?.endLine);
      if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end)) continue;
      expanded.push([
        Math.max(1, start - CONFLICT_PIN_CONTEXT_LINES),
        end + CONFLICT_PIN_CONTEXT_LINES,
      ]);
    }
    expanded.sort((a, b) => (a[0] - b[0]) || (a[1] - b[1]));
    const merged = [];
    for (const [start, end] of expanded) {
      const previous = merged[merged.length - 1];
      if (previous !== undefined && start <= previous[1] + 1) {
        if (end > previous[1]) previous[1] = end;
      } else {
        merged.push([start, end]);
      }
    }
    for (const [start, end] of merged) {
      requested.push({
        path: conflict.rel,
        start_line: start,
        end_line: end,
        note: `merge conflict: ${conflict.reason}`,
      });
    }
  }
  if (requested.length === 0) return [];
  const hydrated = await hydratePins(repoRoot, requested);
  return hydrated.pins;
}

/** The magic-byte signatures of the image formats a worker may pin or view. */
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const GIF87A_MAGIC = Buffer.from('GIF87a', 'ascii');
const GIF89A_MAGIC = Buffer.from('GIF89a', 'ascii');
const RIFF_MAGIC = Buffer.from('RIFF', 'ascii');
const WEBP_MAGIC = Buffer.from('WEBP', 'ascii');

function matchesMagic(bytes, magic, offset = 0) {
  if (bytes.length < offset + magic.length) return false;
  for (let index = 0; index < magic.length; index += 1) {
    if (bytes[offset + index] !== magic[index]) return false;
  }
  return true;
}

/**
 * The MIME type an image's own magic bytes name, or undefined when they name no image.
 *
 * A file extension is only a claim the worker (or a stray file) makes: `shot.png` holding
 * prose is not an image, and a JPEG named `shot.png` is a JPEG. The bytes decide, and the
 * verified format is what the pin is labelled with.
 */
function sniffImageMime(bytes) {
  if (!Buffer.isBuffer(bytes) || bytes.length < 3) return undefined;
  if (matchesMagic(bytes, PNG_MAGIC)) return 'image/png';
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  if (matchesMagic(bytes, GIF87A_MAGIC) || matchesMagic(bytes, GIF89A_MAGIC)) return 'image/gif';
  if (matchesMagic(bytes, RIFF_MAGIC) && matchesMagic(bytes, WEBP_MAGIC, 8)) return 'image/webp';
  return undefined;
}

/**
 * Hydrate the image pins a worker asked for, bounded in count, per-image bytes and
 * aggregate bytes.
 *
 * Each pin resolves inside `repoRoot`, and — for an early joiner of a parallel `modify`
 * batch, whose overlay has not been applied yet — through the overlay's merged view
 * (`options.overlayRoot`): an image the worker created lives only in its upper layer, an
 * upper edit shadows the repository's copy, and a whiteout or an opaque upper directory
 * hides the lower file, so a pin never resurrects an image the worker deleted. Bytes come
 * from one opened descriptor ({@link readFileBounded}), the format from the file's own
 * magic bytes ({@link sniffImageMime}), and every root is checked the same way: lexical
 * containment, no `.git` segment, `realpath` containment and `.git` re-check, then `stat`
 * (regular file, size within the remaining budget) before any bytes are read.
 *
 * @param {string} repoRoot repository the pin paths are relative to.
 * @param {Array<{ path?: unknown, note?: unknown }>} requested image pins the worker asked for.
 * @param {number} maxBytes per-image byte budget.
 * @param {{ overlayRoot?: string, maxPins?: number, maxTotalBytes?: number }} [options]
 */
export async function hydrateImagePins(repoRoot, requested, maxBytes, options = {}) {
  const maxPins = Number.isFinite(options?.maxPins)
    ? Math.max(0, Math.trunc(options.maxPins))
    : MAX_IMAGE_PINS;
  const maxTotalBytes = Number.isFinite(options?.maxTotalBytes)
    ? Math.max(0, Math.trunc(options.maxTotalBytes))
    : MAX_IMAGE_PIN_TOTAL_BYTES;
  const perImageBytes = Number.isFinite(maxBytes) ? Math.max(0, Math.trunc(maxBytes)) : 0;
  const canonicalRoot = await fsp.realpath(repoRoot).catch(() => path.resolve(repoRoot));
  const overlayRoot = typeof options?.overlayRoot === 'string' && options.overlayRoot.length > 0
    ? await fsp.realpath(options.overlayRoot).catch(() => path.resolve(options.overlayRoot))
    : undefined;
  const roots = pinRoots(canonicalRoot, overlayRoot);
  // With an overlay, every pin is looked up in its merged view rather than by trying each
  // layer in turn: trying the repository after the overlay is what would resurrect a file
  // the overlay deleted (a whiteout) or hid (an opaque directory).
  const merged = overlayRoot === undefined || overlayRoot === canonicalRoot
    ? undefined
    : { repoRoot: canonicalRoot, upper: overlayRoot };
  const pins = [];
  let dropped = 0;
  let totalBytes = 0;
  for (const pin of requested) {
    const raw = String(pin.path ?? '').trim();
    if (raw.length === 0) {
      dropped += 1;
      continue;
    }
    // Count and aggregate-byte caps, applied before any file is read: a worker returns
    // whatever it pinned, and an unbounded batch would be read (and handed to the host
    // attachment store) in full.
    const room = Math.min(perImageBytes, maxTotalBytes - totalBytes);
    if (pins.length >= maxPins || room <= 0) {
      dropped += 1;
      continue;
    }
    let resolved;
    if (merged !== undefined && overlayRoot !== undefined) {
      resolved = await resolveMergedPin(merged, roots, canonicalRoot, overlayRoot, raw, room);
    } else {
      const absolute = pinLexicalPath(canonicalRoot, raw);
      resolved = absolute === undefined ? undefined : await resolvePinFile(roots, absolute, room);
    }
    if (resolved === undefined) {
      dropped += 1;
      continue;
    }
    const read = await readFileBounded(resolved, room);
    if (!read.ok || read.bytes.length > room) {
      dropped += 1;
      continue;
    }
    const bytes = read.bytes;
    // The format comes from the bytes, never from the extension: `text.png` holding prose
    // is not an image, and a JPEG named `shot.png` is a JPEG.
    const mimeType = sniffImageMime(bytes);
    if (mimeType === undefined) {
      dropped += 1;
      continue;
    }
    totalBytes += bytes.length;
    pins.push({
      path: raw,
      note: pin.note ?? '',
      mimeType,
      byteLen: bytes.length,
      bytes,
      dataUrl: `data:${mimeType};base64,${bytes.toString('base64')}`,
    });
  }
  return { pins, dropped };
}

/**
 * The tool result a `/btw` fork sends for a main-thread call whose result has not been
 * recorded yet: it closes the assistant's tool-call block so the fork's delta is a valid
 * continuation, and tells the side-question model to ignore the call entirely.
 */
const BTW_IGNORE_DIRECTIVE = "[SIDE QUESTION (/btw) — this main-thread tool call is running in a separate worker; ignore it here and answer ONLY the user's side question below.]";

/** The call id a DSH `tool` message answers, or '' when it names none. */
function dshToolCallId(message) {
  const id = message?.toolCallId ?? message?.source?.callId ?? '';
  return typeof id === 'string' ? id : '';
}

/**
 * Content block types the trunk adapter's message mapping understands. A trailing `/btw`
 * message is filtered to these before it is mapped, so an unknown block drops out of the
 * delta instead of making the whole message fall back to the plain text form (re-audit M10).
 */
const BTW_ADAPTER_BLOCKS = new Set([
  'text', 'reasoning', 'tool-call', 'tool-addition', 'tool-removal', 'file', 'image',
]);

/** The blocks of a trailing `/btw` message the adapter mapping can carry (tool messages keep theirs). */
function btwAdapterContent(message) {
  const content = Array.isArray(message.content) ? message.content : [];
  if (message.role === 'tool') return content;
  return content.filter(block => BTW_ADAPTER_BLOCKS.has(block?.type));
}

/**
 * Wire message(s) for one DSH transcript message replayed in a `/btw` fork delta.
 *
 * The fork continues the anchor continuation, so anything the trunk wrote after it — the
 * real tool results of the anchor's calls, and the user text of a turn it has not continued
 * yet — has to be replayed for the side question to see the same conversation the user is
 * looking at (review F15). `toolNames` resolves a tool result's name from the calls the
 * whole history declares: the suffix alone does not name them (review F16).
 *
 * When the service has the adapter's own mapping (`FlareAdapter.mapMessages`, passed as
 * `mapping`), it is the authority: a trailing message reaches the fork with the parts the
 * trunk's own turns carry — the real tool name, and `image_url` entries for image blocks
 * instead of an `[image]` placeholder (re-audit M10). The plain mapping below is the
 * fallback for a service without it, or for a message it cannot map.
 *
 * @param {any} message DSH transcript message
 * @param {Map<string, string> | undefined} toolNames
 * @param {((message: any) => Promise<any[]>) | undefined} [mapping] adapter-backed mapping
 * @returns {Promise<any[]>} wire delta messages
 */
async function btwWireMessages(message, toolNames, mapping = undefined) {
  if (message === null || typeof message !== 'object') return [];
  const content = Array.isArray(message.content) ? message.content : [];
  if (typeof mapping === 'function') {
    const blocks = btwAdapterContent(message);
    if (message.role !== 'tool' && blocks.length === 0) return [];
    try {
      const mapped = await mapping({ ...message, content: blocks });
      const cleaned = [];
      for (const entry of Array.isArray(mapped) ? mapped : []) {
        if (entry?.role === ROLE.tool) {
          cleaned.push(entry);
          continue;
        }
        // `mapMessages` guarantees at least one part per message, emitting an empty text part
        // for blocks that carried none: an empty trailing message reads as nothing.
        const parts = (Array.isArray(entry?.parts) ? entry.parts : [])
          .filter(part => !(part !== null && typeof part === 'object' && part.text === '' && Object.keys(part).length === 1));
        if (parts.length > 0) cleaned.push({ ...entry, parts });
      }
      if (cleaned.length > 0) return cleaned;
    } catch {
      /* a message the adapter cannot map falls back to the plain text form below */
    }
  }
  if (message.role === 'tool') {
    const callId = dshToolCallId(message);
    const texts = [];
    for (const block of content) {
      if (block?.type === 'text' && typeof block.text === 'string') texts.push(block.text);
      else if (block?.type === 'file') texts.push(`[file: ${block.attachment?.name ?? 'attachment'}]`);
      else if (block?.type === 'image') texts.push('[image]');
    }
    const name = toolNames instanceof Map ? (toolNames.get(callId) ?? '') : '';
    return [toolResultMessage(callId, name, texts.join('\n'), message.isError === true)];
  }
  const parts = [];
  for (const block of content) {
    switch (block?.type) {
      case 'text':
        if (typeof block.text === 'string' && block.text.length > 0) parts.push({ text: block.text });
        break;
      case 'reasoning':
        if (typeof block.text === 'string' && block.text.length > 0) parts.push({ reasoning: block.text });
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
      case 'file':
        parts.push({ text: `[file: ${block.attachment?.name ?? 'attachment'}]` });
        break;
      case 'image':
        parts.push({ text: '[image]' });
        break;
      default:
        break;
    }
  }
  if (parts.length === 0) return [];
  return [{ role: ROLE[message.role] ?? ROLE.user, parts }];
}

/**
 * The first delta of a `/btw` fork: one result per main-thread call of the anchor turn
 * (the real result when the transcript already has it, the ignore directive for a call
 * still running — or for a call of a rebuilt root that has none), then every remaining
 * message the trunk wrote after the anchor, then the side question itself (review F15,
 * re-audit M09/M10).
 *
 * @param {any[]} allTurnCalls the calls the fork's continuation ends on
 * @param {any[]} trailing transcript messages written after that continuation
 * @param {Map<string, string> | undefined} toolNames
 * @param {string} prompt the side question
 * @param {((message: any) => Promise<any[]>) | undefined} [mapping] adapter-backed mapping
 */
async function btwForkDelta(allTurnCalls, trailing, toolNames, prompt, mapping = undefined) {
  const answers = new Map();
  for (const message of trailing) {
    if (message?.role !== 'tool') continue;
    const callId = dshToolCallId(message);
    if (callId.length > 0 && !answers.has(callId)) answers.set(callId, message);
  }
  const deltas = [];
  const consumed = new Set();
  for (const call of allTurnCalls) {
    const answer = answers.get(call.id);
    if (answer === undefined) {
      deltas.push(toolResultMessage(call.id, call.name, BTW_IGNORE_DIRECTIVE, false));
      continue;
    }
    consumed.add(answer);
    deltas.push(...(await btwWireMessages(answer, toolNames, mapping)));
  }
  for (const message of trailing) {
    if (consumed.has(message)) continue;
    deltas.push(...(await btwWireMessages(message, toolNames, mapping)));
  }
  deltas.push(textMessage('user', prompt));
  return deltas;
}

/**
 * Whether a turn failure means the server no longer holds the parent continuation: a
 * transport NOT_FOUND/FAILED_PRECONDITION (`rebuildable`) or a stream `error` event with
 * that code. Such a fork can be rebuilt once from a root minted off the trunk history.
 */
function isMissingParentError(error) {
  if (error === null || typeof error !== 'object') return false;
  if (/** @type {{ rebuildable?: unknown }} */ (error).rebuildable === true) return true;
  const code = typeof error.code === 'string' ? error.code.toLowerCase() : '';
  return code === 'not_found' || code === 'failed_precondition';
}

function buildForkActivationDeltas(allTurnCalls, activeCallId, activeAssignment, statusLabel, userDirective) {
  const total = allTurnCalls.length;
  const activeIndex = allTurnCalls.findIndex(call => call.id === activeCallId);
  const activePos = activeIndex >= 0 ? activeIndex + 1 : 1;
  const preview = clampSummary(activeAssignment, MAX_FORK_PROMPT_CHARS);
  const deltas = allTurnCalls.map((call, index) => {
    const callNum = index + 1;
    const content = call.id === activeCallId
      ? (total > 1
        ? `${statusLabel} — ACTIVE CALL ${activePos} OF ${total}: ${preview}`
        : `${statusLabel} — ACTIVE TRANSACTION SCOPE: ${preview}`)
      : `[PARALLEL SIBLING — call ${callNum} of ${total} is running independently in its own separate worker (no collision); ignore it here and focus only on your active assignment, call ${activePos} of ${total} (${preview}).]`;
    return toolResultMessage(call.id, call.name, content, false);
  });
  deltas.push(textMessage('user', userDirective));
  return deltas;
}

export function workerUserPrompt(kind, question, capabilities) {
  const vision = Boolean(capabilities?.supports_vision);
  const callable = vision ? '`read`, `grep`, `view_image`, `shell`, `finish`' : '`read`, `grep`, `shell`, `finish`';
  const finishCall = vision ? '`finish(success: true, summary, pins, image_pins)`' : '`finish(success: true, summary, pins)`';
  const imageClause = vision ? ' and optional `image_pins` (only for images the coordinator must see directly)' : '';
  if (kind === 'modify') {
    return vision
      ? `[MODIFY — AUTONOMOUS BUILDER] You have ENTERED an isolated copy-on-write workspace.\nCallable tools right now: \`read\`, \`grep\`, \`view_image\`, \`edit\`, \`write\`, \`shell\`, \`finish\`.\nUnavailable tools here (will error if called): \`scout\`, \`audit\`, \`modify\`.\n\nYou are an autonomous builder whom the coordinator trusts to own this assignment end-to-end: read the full source files or images you need, implement changes directly in the workspace (not scratch copies in /tmp), run focused verification confirming all required outputs and checks pass, and call \`finish(success, summary, pins, image_pins)\` promptly once verified with \`success: true\`, a crisp authoritative summary of changes/APIs/verification results, empty \`pins\` unless specific lines need attention, and optional \`image_pins\` only for final images the coordinator must see directly. Chunk discipline: implement one self-contained milestone or fix, run the fastest focused check that proves it, then call \`finish(success: true, summary, pins, image_pins)\` promptly so your overlay is applied—do not hold multiple milestones or a full-suite run inside this worker. Keep the whole run focused: target under ~40 rounds and a few minutes; avoid long shell commands (well under the 120s default unless the assignment requires it) and never loop on the same failing check. If the assignment is larger than one chunk or you pass ~60 rounds (half the 128-round budget), stop at the first coherent verified state and call \`finish\` with what changed, what was verified, and what remains. Call \`finish(success: false, summary)\` only when no coherent working edit exists, because \`success: false\` rolls back the overlay.\n\n[YOUR MODIFY ASSIGNMENT]\n${question}`
      : `[MODIFY — AUTONOMOUS BUILDER] You have ENTERED an isolated copy-on-write workspace.\nCallable tools right now: \`read\`, \`grep\`, \`edit\`, \`write\`, \`shell\`, \`finish\`.\nUnavailable tools here (will error if called): \`scout\`, \`audit\`, \`modify\`.\n\nYou are an autonomous builder whom the coordinator trusts to own this assignment end-to-end: read the full source files you need, implement changes directly in the workspace (not scratch copies in /tmp), run focused verification confirming all required outputs and checks pass, and call \`finish(success, summary, pins)\` promptly once verified with \`success: true\`, a crisp authoritative summary of changes/APIs/verification results, and empty \`pins\` unless specific lines need attention. Chunk discipline: implement one self-contained milestone or fix, run the fastest focused check that proves it, then call \`finish(success: true, summary, pins)\` promptly so your overlay is applied—do not hold multiple milestones or a full-suite run inside this worker. Keep the whole run focused: target under ~40 rounds and a few minutes; avoid long shell commands (well under the 120s default unless the assignment requires it) and never loop on the same failing check. If the assignment is larger than one chunk or you pass ~60 rounds (half the 128-round budget), stop at the first coherent verified state and call \`finish\` with what changed, what was verified, and what remains. Call \`finish(success: false, summary)\` only when no coherent working edit exists, because \`success: false\` rolls back the overlay.\n\n[YOUR MODIFY ASSIGNMENT]\n${question}`;
  }
  if (kind === 'btw') {
    return vision
      ? `[SCOUT — /btw SIDE QUESTION] You have ENTERED an isolated read-only \`/btw\` side-question scout workspace (it did NOT fail or return empty; this answer will NOT be added to the main thread's history). Callable tools right now: \`read\`, \`grep\`, \`view_image\`, \`shell\`, \`finish\`. Unavailable tools here (will error if called): \`scout\`, \`audit\`, \`modify\`, \`edit\`, \`write\` (source tree is mounted read-only). As a rapid, laser-focused scout, answer ONLY the user's side question below quickly using \`read\`, \`grep\`, \`view_image\`, or \`shell\` if needed, then call \`finish(success: true, summary, pins, image_pins)\` alone with a clear, self-contained answer and optional targeted pins. Keep the side answer quick (target <=20 rounds; hard cap 32); do not chase unrelated details.\n\n${question}`
      : `[SCOUT — /btw SIDE QUESTION] You have ENTERED an isolated read-only \`/btw\` side-question scout workspace (it did NOT fail or return empty; this answer will NOT be added to the main thread's history). Callable tools right now: \`read\`, \`grep\`, \`shell\`, \`finish\`. Unavailable tools here (will error if called): \`scout\`, \`audit\`, \`modify\`, \`edit\`, \`write\` (source tree is mounted read-only). As a rapid, laser-focused scout, answer ONLY the user's side question below quickly using \`read\`, \`grep\`, or \`shell\` if needed, then call \`finish(success: true, summary, pins)\` alone with a clear, self-contained answer and optional targeted pins. Keep the side answer quick (target <=20 rounds; hard cap 32); do not chase unrelated details.\n\n${question}`;
  }
  if (kind === 'audit') {
    return `[AUDIT — READ-ONLY REVIEW SUB-MISSION] You have ENTERED an isolated read-only audit workspace.\nCallable tools right now: ${callable}.\nUnavailable tools here (will error if called): \`scout\`, \`audit\`, \`modify\`, \`edit\`, \`write\` (source tree is mounted read-only).\n\nThe user's original prompt above is the overarching MAIN MISSION handled by the coordinator and later specialists—do NOT edit files, prototype fixes, or write scratch scripts here. You are executing ONE targeted read-only AUDIT SUB-MISSION for the coordinator: inspect the named files, symbols, or stages against the stated invariants or expected behavior and report concrete violations, root causes, and edge cases with exact \`file:line\` evidence plus targeted \`pins\`${imageClause}—never dump whole files verbatim. Run diagnostics or tests only when this audit sub-mission explicitly asks or strictly requires them to confirm a violation. As soon as your audit findings are complete, call ${finishCall} immediately so the coordinator can act directly. Keep the audit bounded: inspect only the named files/symbols/stages, target <=20 rounds (hard cap 32), and call \`finish\` as soon as the findings are complete.\n\n[YOUR AUDIT SUB-MISSION]\n${question}`;
  }
  return `[SCOUT — SUB-MISSION] You have ENTERED an isolated read-only scout workspace.\nCallable tools right now: ${callable}.\nUnavailable tools here (will error if called): \`scout\`, \`audit\`, \`modify\`, \`edit\`, \`write\` (source tree is mounted read-only).\n\nThe user's original prompt above is the overarching MAIN MISSION handled by the coordinator and later specialists—NOT your job to solve here. You are executing ONE specific read-only SUB-MISSION for the coordinator. A scout ALWAYS answers the coordinator's specific sub-mission rapidly, accurately, and completely while staying laser-focused on that sub-mission alone—never expanding scope to solve, prototype, or test fixes for the overarching main mission (run diagnostics or benchmarks only when this sub-mission explicitly asks for them or they are strictly essential to answer it). As soon as you have the exact facts answering your sub-mission, call ${finishCall} immediately with a crisp, authoritative brief (exact file paths, symbols, types, signatures, invariants, line numbers, and requested outputs) plus targeted \`pins\`${imageClause} so the coordinator can move on. Scout budget: answer only the named sub-mission with targeted \`read\`/\`grep\` and short \`shell\` commands; target <=20 rounds (hard cap 32) and a few minutes, and do not launch a full reverse-engineering campaign or long-running experiments. If the question is still open when the budget is spent, call \`finish\` with the concrete findings and open questions rather than continuing.\n\n[YOUR SCOUT SUB-MISSION]\n${question}`;
}

async function streamWorkerTurn(client, start, signal, loopGuard, onReasoning) {
  let text = '';
  let reasoning = '';
  let parentPrefixTokens = 0;
  let completed;
  const callMap = new Map();
  for await (const event of client.sessionTurn(start, signal)) {
    if (event.started) {
      parentPrefixTokens = Number(event.started.parent_prefix_tokens ?? 0);
    } else if (event.reasoning_delta) {
      const chunk = event.reasoning_delta.text ?? '';
      reasoning += chunk;
      const detection = loopGuard.pushReasoning(chunk);
      if (detection !== undefined) throw new WorkerLoopDetected(detection);
      if (typeof onReasoning === 'function') onReasoning(chunk);
    } else if (event.text_delta) {
      const chunk = event.text_delta.text ?? '';
      text += chunk;
      const detection = loopGuard.pushText(chunk);
      if (detection !== undefined) throw new WorkerLoopDetected(detection);
    } else if (event.tool_call_delta) {
      const delta = event.tool_call_delta;
      const index = Number(delta.call_index ?? 0);
      const entry = callMap.get(index) ?? { id: '', name: '', arguments: '', argumentsJson: '' };
      if (typeof delta.id === 'string' && delta.id.length > 0) entry.id = delta.id;
      if (typeof delta.name === 'string' && delta.name.length > 0) entry.name = delta.name;
      if (typeof delta.arguments_delta === 'string') entry.arguments += delta.arguments_delta;
      if (delta.completed && typeof delta.arguments_json === 'string' && delta.arguments_json.length > 0) {
        entry.argumentsJson = delta.arguments_json;
      }
      if (typeof delta.arguments_delta === 'string' && delta.arguments_delta.length > 0) {
        const detection = loopGuard.pushToolArgs(index, entry.name || delta.name || '', delta.arguments_delta);
        if (detection !== undefined) throw new WorkerLoopDetected(detection);
      }
      callMap.set(index, entry);
    } else if (event.error) {
      // `Object.assign` rather than assigning `.code` afterwards: the error vocabulary is
      // carried on the thrown value, and this keeps its type visible to `checkJs`.
      throw Object.assign(new Error(`Flare worker turn failed (${event.error.code}): ${event.error.message}`), {
        code: event.error.code,
      });
    } else if (event.completed) {
      completed = event.completed;
      break;
    }
  }
  if (completed === undefined) throw new Error('Flare worker turn ended without completion');
  const toolCalls = [...callMap.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([index, entry]) => ({
      id: entry.id.length > 0 ? entry.id : `call-${index}`,
      name: entry.name,
      arguments: entry.argumentsJson.length > 0 ? entry.argumentsJson : entry.arguments,
    }));
  return {
    continuationId: completed.continuation?.continuation_id ?? '',
    finishReason: completed.finish_reason ?? '',
    promptTokens: Number(completed.prompt_tokens ?? 0),
    reusedTokens: Number(completed.reused_tokens ?? 0),
    outputTokens: Number(completed.output_tokens ?? 0),
    parentPrefixTokens,
    text,
    reasoning,
    toolCalls,
  };
}

/**
 * The tool error for one missing or mistyped required argument (review F09).
 *
 * Strict tools are off on some servers, so the model can call a workspace tool with a field
 * omitted or of the wrong type. `undefined` used to reach `write` (`String(content ?? '')`
 * truncated the file to nothing) and `edit` (interpolated into the file as the literal text
 * `undefined`). The failure is returned as a tool error the model can read, before the
 * workspace is touched; an intentionally supplied empty string stays valid for `content`
 * and `replacement`.
 */
function toolArgError(tool, field, requirement) {
  return {
    content: `Error: ${tool}: ${field} ${requirement}`,
    summary: tool.charAt(0).toUpperCase() + tool.slice(1),
    isError: true,
  };
}

/**
 * Validate one workspace tool call's required string arguments before dispatch.
 *
 * Each field is checked against the emptiness rule its own semantics need (review F09,
 * re-audit M06):
 * - `'trimmed'` — a name-like field (`path`, `command`): whitespace alone names nothing.
 * - `'raw'` — a literal (`edit.target`) or a regular expression (`grep.pattern`): a tab is
 *   a perfectly good target to replace and a single space is a real pattern, so only the
 *   empty string is missing. Trimming these rejected valid edits and matches.
 * - `'any'` — a field whose empty value is meaningful (`write.content`, `edit.replacement`).
 */
function validateToolArgs(name, args) {
  const requireString = (field, mode) => {
    const value = args?.[field];
    if (typeof value !== 'string') {
      const got = value === undefined ? 'missing' : `a ${value === null ? 'null' : typeof value}`;
      return toolArgError(name, field, `must be a string (argument is ${got})`);
    }
    if (mode === 'trimmed' && value.trim().length === 0) {
      return toolArgError(name, field, 'must not be empty');
    }
    if (mode === 'raw' && value.length === 0) {
      return toolArgError(name, field, 'must not be empty');
    }
    return undefined;
  };
  switch (name) {
    case 'read':
      return requireString('path', 'trimmed');
    case 'grep':
      return requireString('pattern', 'raw');
    case 'edit':
      return requireString('path', 'trimmed') ?? requireString('target', 'raw') ?? requireString('replacement', 'any');
    case 'write':
      return requireString('path', 'trimmed') ?? requireString('content', 'any');
    case 'shell':
      return requireString('command', 'trimmed');
    case 'view_image':
      return requireString('path', 'trimmed');
    default:
      return undefined;
  }
}

async function executeWorkspaceTool(workspace, capabilities, call, signal, onOutput) {
  const args = parseArgs(call.arguments);
  const argFailure = validateToolArgs(call.name, args);
  if (argFailure !== undefined) return argFailure;
  switch (call.name) {
    case 'read':
      return workspace.read(args.path, args.start_line, args.end_line);
    case 'grep':
      return workspace.grep(args, { signal });
    case 'edit':
      if (workspace.readOnly) return { content: 'Error: edit is not callable in a read-only workspace', summary: 'Edit', isError: true };
      return workspace.edit(args.path, args.target, args.replacement);
    case 'write':
      if (workspace.readOnly) return { content: 'Error: write is not callable in a read-only workspace', summary: 'Write', isError: true };
      return workspace.write(args.path, args.content);
    case 'shell':
      return workspace.shell(args.command, args.cwd, args.timeout_seconds, signal, onOutput, { callId: call.id });
    case 'view_image': {
      const raw = String(args.path ?? '').trim();
      if (raw.length === 0) return { content: 'Error: View: path must not be empty', summary: 'View', isError: true };
      if (containsGitComponent(raw)) {
        return { content: 'Error: refusing to read image files inside .git/ internals', summary: `View ${raw} (rejected)`, isError: true };
      }
      const maxBytes = capabilities.max_image_bytes ? Number(capabilities.max_image_bytes) : 16 * 1024 * 1024;
      // A worker's own overlay holds the images it just wrote: `view_image` reads through
      // the overlay's merged view, so an image created (or replaced) in the workspace is
      // the one that comes back, and one the worker deleted is gone rather than the
      // repository's stale copy.
      const overlayRoot = typeof workspace?.upper === 'string' && workspace.upper.length > 0
        ? workspace.upper
        : undefined;
      const hydrated = await hydrateImagePins(
        workspace.repoRoot,
        [{ path: raw, note: '' }],
        maxBytes,
        overlayRoot === undefined ? {} : { overlayRoot },
      );
      if (hydrated.pins.length === 0) {
        return { content: `Error: failed to read image ${raw}`, summary: `View ${raw}`, isError: true };
      }
      const pin = hydrated.pins[0];
      return {
        content: `[image ${raw}: ${pin.mimeType}, ${pin.byteLen} B]`,
        summary: `${raw} (${pin.mimeType})`,
        isError: false,
        imageUrls: [pin.dataUrl],
      };
    }
    default:
      return { content: `Error: tool ${call.name} is not callable in this transaction`, summary: call.name, isError: true };
  }
}

export async function runWorker({
  service,
  kind,
  assignment,
  allTurnCalls,
  activeCallId,
  parentContinuationId = undefined,
  repoRoot,
  signal,
  reasoningEffort,
  onModifyResult = undefined,
  sessionId,
  authorizer,
  isReadOnly = undefined,
  onProgress,
  onSummary,
  onImagePins = undefined,
  onControl = undefined,
  maxRounds = undefined,
  btwTrailing = [],
  btwToolNames = undefined,
  rebuildBtwRoot = undefined,
}) {
  // `modify` defaults to 128 rounds, while read-only scout/audit workers (and /btw side
  // questions) default to 32. The loop guard (a repetition loop breaks twice then
  // terminates, and the progress guard terminates identical calls and redundant reads),
  // the output token limit, a model stop and a user abort all end a worker earlier; the
  // round limit is the last backstop for one making endlessly *different* calls. Hitting
  // it is not a rollback: a modify worker's partial work is applied and reported (see the
  // `partial` flag below). An explicit `maxRounds` overrides either default;
  // `maxRounds: Infinity` removes the cap outright.
  const defaultRoundLimit = kind === 'modify' ? MAX_ROUNDS : SCOUT_AUDIT_MAX_ROUNDS;
  const roundLimit = maxRounds === Number.POSITIVE_INFINITY
    ? Number.POSITIVE_INFINITY
    : Number.isFinite(maxRounds) && Number(maxRounds) >= 1
      ? Math.trunc(Number(maxRounds))
      : defaultRoundLimit;
  const capabilities = await service.adapter.capabilities(signal);
  const workspace = new OverlayWorkspace(repoRoot, { readOnly: kind !== 'modify' });
  if (typeof authorizer === 'function') workspace.setAuthorizer(authorizer);
  const readOnlyNow = () => {
    if (kind !== 'modify' || typeof isReadOnly !== 'function') return false;
    try {
      return isReadOnly() === true;
    } catch {
      return false;
    }
  };
  const allowedTools = kind === 'modify' ? modifyAllowedTools(capabilities) : scoutAllowedTools(capabilities);
  const statusLabel = kind === 'audit'
    ? 'ACTIVE READ-ONLY AUDIT TRANSACTION'
    : kind === 'scout'
      ? 'ACTIVE READ-ONLY TRANSACTION'
      : 'ACTIVE EDIT TRANSACTION';
  const prompt = workerUserPrompt(kind, assignment, capabilities);
  // The transcript the trunk wrote after the continuation the `/btw` fork continues,
  // replayed in the fork's first delta (review F15). A rebuilt root ends at the last
  // assistant message, so whatever the transcript wrote after that message trails it too
  // (re-audit M09).
  let btwTrailingMessages = kind === 'btw' && Array.isArray(btwTrailing) ? btwTrailing : [];
  /**
   * The trunk adapter's own message mapping for trailing `/btw` messages: the parts the
   * trunk's turns carry — the real tool name from the history's call ids, and `image_url`
   * entries for image blocks (re-audit M10). Absent on a service without it, in which case
   * `btwWireMessages` falls back to its plain text mapping.
   *
   * The mapping reads `btwToolNames` through its binding, so a rebuild that mints a fresh
   * root from a newer transcript snapshot swaps the seed for the retry's delta too
   * (Round-3 R19).
   */
  const btwImageCache = new Map();
  const btwMapping = kind === 'btw' && typeof service.adapter?.mapMessages === 'function'
    ? (message) => service.adapter.mapMessages([message], true, btwImageCache, btwToolNames)
    : undefined;
  let deltaMessages;
  if (kind === 'btw') {
    // `/btw` side questions fork the live trunk read-only: every main-thread tool call of the
    // anchor turn is answered (the real result when the transcript has it, the ignore
    // directive while it is still running), then whatever the trunk wrote after the anchor —
    // a new user message included — then the side question itself.
    deltaMessages = await btwForkDelta(allTurnCalls, btwTrailingMessages, btwToolNames, prompt, btwMapping);
  } else {
    deltaMessages = buildForkActivationDeltas(allTurnCalls, activeCallId, assignment, statusLabel, prompt);
  }
  /** Set once a batch owns the worktree: it is disposed when the batch settles, not here. */
  let workspaceHandedOff = false;
  /** Set when a single apply reported `unpreserved`: keep the overlay for recovery. */
  let workspaceRetained = false;
  let currentRound = 0;
  /** Monotonic id per tool call the worker announces, so `tool` and `tool-done` pair up. */
  let toolSeq = 0;
  /** True once a loop-guard verdict (repetition, redundant read, no-op shell) stopped the run. */
  let loopDetected = false;
  /**
   * True once the accepted change has been handed to the repository (or to the batch that
   * will write it). A failure after that point may have left files on disk, so the catch
   * must not claim `0 file changes were applied` — nor report the sibling failure a second
   * time, since the apply/merge path has already been entered.
   */
  let applyStarted = false;
  /**
   * How this run ended, for the host's worker-log record. The reporting tail sets it
   * before returning and the catch before rethrowing; `reportSummary` reads it once in
   * `finally`, so every exit — success, failure, cancellation, an unexpected throw —
   * reports exactly one summary and the returned string is never touched.
   */
  let completion;
  /**
   * What the worker returned (`finish` payload: success, summary, pins, image_pins), or
   * undefined until it reports. Declared before {@link reportSummary} so the early-exit
   * report below can read the pin counts without a temporal-dead-zone reference.
   */
  let workerReturn;
  let summaryReported = false;
  const reportSummary = async () => {
    if (summaryReported) return;
    summaryReported = true;
    if (typeof onSummary !== 'function') return;
    const meta = {
      outcome: typeof completion?.outcome === 'string' ? completion.outcome : (signal?.aborted ? 'cancelled' : 'failed'),
      ...(typeof completion?.reason === 'string' && completion.reason.length > 0 ? { reason: completion.reason } : {}),
      ...(completion?.filesChanged === undefined ? {} : { filesChanged: completion.filesChanged }),
      ...(completion?.conflicts === undefined ? {} : { conflicts: completion.conflicts }),
      rounds: currentRound,
      maxRounds: roundLimit,
      // How many pins the worker asked for (`pins`, `image_pins`): a finished lane's header
      // names the count without having to parse the result envelope (v0.5.4).
      ...(Array.isArray(workerReturn?.pins) && workerReturn.pins.length > 0 ? { pins: workerReturn.pins.length } : {}),
      ...(Array.isArray(workerReturn?.image_pins) && workerReturn.image_pins.length > 0
        ? { imagePins: workerReturn.image_pins.length }
        : {}),
      endedAt: Number.isFinite(completion?.endedAt) ? completion.endedAt : Date.now(),
    };
    try {
      await onSummary(meta);
    } catch {
      /* summary observers never interrupt a worker */
    }
  };
  let currentContinuationId = parentContinuationId ?? allTurnCalls[0]?.continuationId ?? '';
  if (currentContinuationId.length === 0) {
    if (kind === 'modify' && onModifyResult !== undefined) {
      await onModifyResult(workspace, undefined, false).catch(() => {});
    }
    await workspace.dispose();
    completion = { outcome: 'failed', reason: 'Flare worker requires the parent continuation id from the last assistant replayState' };
    await reportSummary();
    throw new Error('Flare worker requires the parent continuation id from the last assistant replayState');
  }
  let workerContinuation;
  /**
   * The trunk continuation this worker's branch hangs off (or the `/btw` root minted
   * when a missing parent was rebuilt). Ephemeral worker continuations are evicted
   * strictly beyond this boundary, which preserves the shared trunk prefix.
   */
  let workerParentContinuationId = currentContinuationId;
  let workspaceToolsExecuted = 0;
  let disallowedToolHits = 0;
  let prematureFinishRetries = 0;
  let emptyToolRetries = 0;
  /** True once a `/btw` fork rebuilt a lost parent continuation into a fresh root (review F15). */
  let btwRebuildAttempted = false;
  let isFirstRound = true;
  let loopBreaksUsed = 0;
  let roundLimitNudgeSent = false;
  let modifyHalfBudgetNudgeSent = false;
  let loopBreakBaseLen;
  /** Set after a loop break that carries clean reasoning into the next round only. */
  let continueFinalMessage = '';
  let currentContIsAppend = false;
  /**
   * Per-round tool cancellation, separate from the outer full-worker `signal`. A staged Esc
   * aborts only this controller: the running tool dies and reports an error result, while
   * the outer signal stays live so the worker continues with its overlay intact.
   */
  let roundToolController;
  let roundToolSignal;
  let activeToolRunning = false;
  let toolInterrupted = false;
  /** User steering received while the worker runs, drained at the next tool-result boundary. */
  const pendingSteers = [];
  /** Format and drain queued steering into a tool-result section (prefix-stable, no user delta). */
  const drainSteerBlock = () => {
    if (pendingSteers.length === 0) return '';
    return pendingSteers.splice(0).map(text => `[User steer]: ${text}`).join('\n\n');
  };
  /** The error tool result an interrupted tool reports to the model's next round. */
  const interruptedToolOutcome = (name) => ({
    content: WORKER_TOOL_INTERRUPTED_RESULT,
    summary: `${name} (interrupted)`,
    isError: true,
  });
  const hasRunningTool = () => activeToolRunning
    && roundToolController !== undefined
    && !roundToolController.signal.aborted
    && roundToolSignal?.aborted !== true;
  /**
   * Worker control handle exposed while the worker is active (and released in `finally`):
   * the bridge's `flare/interrupt-tool` interrupts only the active tool, and `session/steer`
   * queues user guidance for the next tool-result boundary.
   */
  const control = {
    hasRunningTool,
    interruptTools() {
      if (!hasRunningTool()) return false;
      toolInterrupted = true;
      roundToolController.abort(new Error('user interrupted active tool'));
      return true;
    },
    enqueueSteer(text) {
      if (typeof text !== 'string') return false;
      const clean = text.trim();
      if (clean.length === 0) return false;
      pendingSteers.push(clean);
      return true;
    },
  };
  let releaseControl;
  const progressGuard = new WorkerProgressGuard();
  const deleted = new Set();
  const client = service.client;
  const rawEmitProgress = (event) => {
    if (typeof onProgress !== 'function') return;
    try {
      onProgress(event);
    } catch {
      /* progress observers never interrupt a worker */
    }
  };
  // The worker's reasoning streams token by token; coalesce those deltas into
  // throttled `reasoning` progress events so a host's activity line can show what
  // the worker is thinking without one notification per token. Answer text is not
  // relayed. A pending delta always flushes before the next non-reasoning event
  // (round/tool/nudge/output) so the preview never trails reality.
  const REASONING_FLUSH_MS = 120;
  const REASONING_FLUSH_CHARS = 512;
  let reasoningBuffer = '';
  let reasoningTimer;
  const flushReasoning = () => {
    if (reasoningTimer !== undefined) {
      clearTimeout(reasoningTimer);
      reasoningTimer = undefined;
    }
    if (reasoningBuffer.length === 0) return;
    const text = reasoningBuffer;
    reasoningBuffer = '';
    rawEmitProgress({ phase: 'reasoning', round: currentRound, text });
  };
  // The host's expanded thinking preview renders a 512-code-point trailing window of what
  // the worker is reasoning about right now. It is a separate channel from the coalesced
  // `reasoning` deltas above (which feed the activity line's title): thinking starts with
  // the first reasoning delta, refreshes at most once every
  // WORKER_REASONING_FLUSH_INTERVAL_MS while reasoning streams, and is cleared the moment
  // a tool call starts, a tool result lands, or the worker finishes/cancels. Every event
  // reads `{ phase: 'thinking', round, thinking, reasoningTail }`; a snapshot replaces the
  // previous tail (it is never appended to), and the clear carries
  // `thinking: false, reasoningTail: ''`.
  //
  // `reasoningTailSource` holds the window itself, trimmed on every append: the stream's
  // full history is never retained, and a snapshot emits the buffer as-is instead of
  // re-scanning everything reasoned so far.
  let thinking = false;
  let reasoningTailSource = '';
  let thinkingLastEmitAt = 0;
  /** True when a reasoning delta arrived after the last snapshot: the phase end flushes it. */
  let thinkingDirty = false;
  let thinkingTimer;
  const clearThinkingTimer = () => {
    if (thinkingTimer !== undefined) {
      clearTimeout(thinkingTimer);
      thinkingTimer = undefined;
    }
  };
  const emitThinkingTail = () => {
    thinkingLastEmitAt = Date.now();
    thinkingDirty = false;
    rawEmitProgress({
      phase: 'thinking',
      round: currentRound,
      thinking: true,
      // Already the trailing window (bounded on append), so no scan is needed here.
      reasoningTail: reasoningTailSource,
    });
  };
  const scheduleThinkingTail = () => {
    const now = Date.now();
    const elapsed = now - thinkingLastEmitAt;
    if (!thinking || elapsed >= WORKER_REASONING_FLUSH_INTERVAL_MS) {
      thinking = true;
      clearThinkingTimer();
      emitThinkingTail();
      return;
    }
    if (thinkingTimer !== undefined) return;
    thinkingTimer = setTimeout(() => {
      thinkingTimer = undefined;
      if (!thinking) return;
      emitThinkingTail();
    }, WORKER_REASONING_FLUSH_INTERVAL_MS - elapsed);
  };
  const emitThinkingClear = () => {
    clearThinkingTimer();
    if (!thinking) return;
    // Flush the final window before clearing: the throttled snapshot can trail the last
    // reasoning delta, and the phase end is the one moment the whole window is known.
    if (thinkingDirty) emitThinkingTail();
    thinking = false;
    thinkingDirty = false;
    reasoningTailSource = '';
    thinkingLastEmitAt = 0;
    rawEmitProgress({ phase: 'thinking', round: currentRound, thinking: false, reasoningTail: '' });
  };
  const emitProgress = (event) => {
    if (event?.phase !== 'reasoning') flushReasoning();
    if (event?.phase !== 'thinking') emitThinkingClear();
    rawEmitProgress(event);
  };
  /**
   * Announce one tool call and return the id its completion event carries.
   *
   * The `tool` event starts the row (a running lane shows its spinner); the matching
   * `tool-done` event reports how long the call took, the shell exit status when it has
   * one, and whether it failed, so a lane can show `✓`/`✗` with a duration instead of a
   * perpetual spinner (v0.5.4).
   *
   * @param {number} round round number (1-based) the call belongs to
   * @param {string} tool tool name (`read`, `shell`, `finish`, …)
   * @param {string} summary one-line argument summary
   * @returns {number} the call's worker-local id
   */
  const beginToolProgress = (round, tool, summary) => {
    toolSeq += 1;
    // `startedAt` lets a running lane count elapsed time from the moment the call began,
    // instead of waiting for the `tool-done` duration while the lane sits on a long call.
    emitProgress({ phase: 'tool', round, tool, summary, toolId: toolSeq, startedAt: Date.now() });
    return toolSeq;
  };
  /**
   * Report one tool call's outcome: duration, exit status and failure flag.
   *
   * Every field is optional except `toolId` and `isError`: a `finish` call has no duration
   * or exit status, a non-shell call has no exit status, and a call whose duration was not
   * measured leaves `durationMs` out rather than claiming `0ms`.
   *
   * @param {number} round round number (1-based)
   * @param {number} toolId id returned by {@link beginToolProgress}
   * @param {string} tool tool name
   * @param {string | undefined} summary the call's argument summary
   * @param {{ durationMs?: number, exitCode?: number, isError?: boolean }} outcome
   */
  const finishToolProgress = (round, toolId, tool, summary, outcome) => {
    emitProgress({
      phase: 'tool-done',
      round,
      tool,
      toolId,
      ...(typeof summary === 'string' && summary.length > 0 ? { summary } : {}),
      ...(typeof outcome?.durationMs === 'number' && Number.isFinite(outcome.durationMs) && outcome.durationMs >= 0
        ? { durationMs: Math.trunc(outcome.durationMs) }
        : {}),
      ...(typeof outcome?.exitCode === 'number' && Number.isFinite(outcome.exitCode)
        ? { exitCode: Math.trunc(outcome.exitCode) }
        : {}),
      isError: outcome?.isError === true,
    });
  };
  const emitReasoning = (text) => {
    if (typeof text !== 'string' || text.length === 0) return;
    reasoningTailSource = appendTailWindow(reasoningTailSource, text, WORKER_REASONING_TAIL_CHARS);
    thinkingDirty = true;
    scheduleThinkingTail();
    reasoningBuffer += text;
    if (reasoningBuffer.length >= REASONING_FLUSH_CHARS) {
      flushReasoning();
      return;
    }
    if (reasoningTimer === undefined) reasoningTimer = setTimeout(flushReasoning, REASONING_FLUSH_MS);
  };
  /**
   * Delete one ephemeral worker continuation and eagerly evict its unpinned VRAM
   * checkpoints along the branch, stopping at `stopContinuationId` so the shared prefix
   * up to that boundary stays cached (Helios delete semantics, matching flare-code):
   * intermediate advances stop at the successor that continues the branch, a discarded
   * `Append` stops at the continuation it forked from, and final teardown stops at the
   * trunk continuation (or rebuilt `/btw` root) the worker's branch hangs off.
   */
  const deleteWorkerContinuation = async (id, stopContinuationId = workerParentContinuationId) => {
    if (!id || id === workerParentContinuationId) return;
    if (deleted.has(id)) return;
    deleted.add(id);
    const stop = typeof stopContinuationId === 'string' && stopContinuationId.length > 0
      ? stopContinuationId
      : workerParentContinuationId;
    const options = { evictPrefixCache: true };
    if (stop.length > 0 && stop !== id) options.evictStopContinuationId = stop;
    try {
      await client.deleteContinuation(id, undefined, options);
    } catch {
      /* best-effort eviction */
    }
  };

  try {
    if (typeof onControl === 'function') {
      try {
        const release = onControl(control);
        if (typeof release === 'function') releaseControl = release;
      } catch {
        /* a control observer must never interrupt a worker */
      }
    }
    // A `modify` worker runs inside an overlayfs edit workspace (its writes are applied
    // when it finishes): the flag rides the first event so a lane can label the run.
    emitProgress({ phase: 'start', round: 0, overlayfs: kind === 'modify', startedAt: Date.now() });
    // The loop runs at most `roundLimit` rounds; every exit below is a `break` (or a
    // `return` from the reporting tail) that sets `workerReturn`, so falling out of the
    // bottom means the worker never called `finish`.
    for (let round = 0; round < roundLimit; round += 1) {
      if (signal?.aborted) {
        workerReturn = { success: false, summary: 'cancelled', pins: [], image_pins: [] };
        break;
      }
      roundToolController = new AbortController();
      roundToolSignal = linkToolSignal(signal, roundToolController);
      toolInterrupted = false;
      emitProgress({ phase: 'round', round: round + 1 });
      currentRound = round + 1;
      const requireExactPrefix = loopBreaksUsed === 0
        && emptyToolRetries === 0
        && continueFinalMessage.length === 0
        && (!currentContIsAppend || deltaMessages.length === 0)
        && (!isFirstRound || allTurnCalls.length > 0);
      const start = {
        parent_continuation_id: currentContinuationId,
        delta_messages: deltaMessages,
        tools: [],
        parallel_tool_calls: true,
        require_exact_prefix: requireExactPrefix,
        ephemeral_prefix_cache: true,
      };
      if (reasoningEffort !== undefined && reasoningEffort !== null && String(reasoningEffort).length > 0) {
        start.reasoning_effort = String(reasoningEffort);
      }
      if (strictToolsEnabled(capabilities)) {
        start.tool_choice = allowedToolChoice(allowedTools, true);
      }
      if (continueFinalMessage.length > 0) {
        start.continue_final_message = continueFinalMessage;
      }
      const loopGuard = new LoopGuard();
      let done;
      try {
        try {
          done = await streamWorkerTurn(client, start, signal, loopGuard, emitReasoning);
        } finally {
          // `continue_final_message` applies to exactly one stream attempt; a later
          // loop break or retry must set it again explicitly.
          continueFinalMessage = '';
        }
      } catch (error) {
        if (error instanceof WorkerLoopDetected) {
          // `detection.reason` says what looped (a `finish` JSON summary, a `shell`
          // command, an `edit`/`write` payload, its period and repeats): surface it in
          // both the nudge and the terminal summary instead of the bare label.
          const detectionReason = typeof error.detection?.reason === 'string' ? error.detection.reason.trim() : '';
          if (loopBreaksUsed < MAX_LOOP_BREAKS_PER_WORKER) {
            loopBreaksUsed += 1;
            const cleanReasoning = typeof error.detection?.cleanReasoning === 'string'
              ? error.detection.cleanReasoning
              : (typeof error.detection?.preLoopPrefix === 'string' ? error.detection.preLoopPrefix : '');
            const keptChars = Array.from(cleanReasoning).length;
            const useContinue = supportsContinueFinalMessage(capabilities, {
              strictTools: strictToolsEnabled(capabilities),
            }) && keptChars >= MIN_KEPT_REASONING_CHARS;
            emitProgress({
              phase: 'nudge',
              round: round + 1,
              message: nudgeText(detectionReason.length > 0
                ? `repetition loop (${detectionReason}) — restarting worker`
                : 'repetition loop — restarting worker'),
              keptReasoningChars: useContinue ? keptChars : 0,
            });
            if (loopBreakBaseLen === undefined) loopBreakBaseLen = deltaMessages.length;
            else deltaMessages = deltaMessages.slice(0, loopBreakBaseLen);
            if (useContinue) {
              deltaMessages.push({
                role: ROLE.assistant,
                parts: [{ reasoning: cleanReasoning }],
              });
              continueFinalMessage = 'content';
            } else {
              deltaMessages.push(textMessage(
                'user',
                'You entered a repetition loop. Stop repeating and invoke the next workspace tool or call `finish(success, summary, pins)`.',
              ));
            }
            continue;
          }
          loopDetected = true;
          workerReturn = {
            success: false,
            summary: detectionReason.length > 0
              ? `worker entered a repetition loop after ${MAX_LOOP_BREAKS_PER_WORKER} breaks (${detectionReason})`
              : `worker entered a repetition loop after ${MAX_LOOP_BREAKS_PER_WORKER} breaks`,
            pins: [],
            image_pins: [],
          };
          break;
        }
        // The server no longer holds the parent continuation this fork asked to continue (a
        // restart, an eviction, a failed exact-prefix check): rebuild the side question once
        // on a root minted from the trunk prompt and history, exactly as the trunk adapter
        // does for its own turns (review F15). That root ends at the last assistant message,
        // so its delta answers the calls that message declares — with the recorded result, or
        // the ignore directive when the call still has none — and replays whatever the
        // transcript wrote after it before the question (re-audit M09).
        if (kind === 'btw'
          && !btwRebuildAttempted
          && round === 0
          && typeof rebuildBtwRoot === 'function'
          && isMissingParentError(error)) {
          btwRebuildAttempted = true;
          emitProgress({ phase: 'nudge', round: round + 1, message: nudgeText('parent continuation missing — rebuilding /btw root') });
          let rebuilt;
          try {
            rebuilt = await rebuildBtwRoot();
          } catch {
            // A root that cannot be minted leaves the original parent failure as the result.
            throw error;
          }
          if (typeof rebuilt?.parentContinuationId === 'string' && rebuilt.parentContinuationId.length > 0) {
            currentContinuationId = rebuilt.parentContinuationId;
            workerParentContinuationId = rebuilt.parentContinuationId;
            allTurnCalls = Array.isArray(rebuilt.allTurnCalls) ? rebuilt.allTurnCalls : [];
            btwTrailingMessages = Array.isArray(rebuilt.trailing) ? rebuilt.trailing : [];
            // The rebuilt root came from a transcript snapshot that may already declare a
            // call the original mapper never saw: replace the tool-name seed the delta's
            // message mapping reads, or that result would be replayed with no name
            // (Round-3 R19).
            if (rebuilt.toolNames instanceof Map) btwToolNames = rebuilt.toolNames;
            deltaMessages = await btwForkDelta(allTurnCalls, btwTrailingMessages, btwToolNames, prompt, btwMapping);
            // The failed attempt consumed no round: retry as the same first round.
            round -= 1;
            continue;
          }
        }
        throw error;
      }
      isFirstRound = false;
      loopBreakBaseLen = undefined;
      if (done.continuationId.length > 0) {
        if (workerContinuation !== undefined && workerContinuation !== done.continuationId) {
          await deleteWorkerContinuation(workerContinuation, done.continuationId);
        }
        if (done.continuationId !== currentContinuationId) workerContinuation = done.continuationId;
        currentContinuationId = done.continuationId;
        currentContIsAppend = false;
      }
      if (done.toolCalls.length === 0) {
        const parsed = parseWorkerReturnJson(done.text);
        if (parsed !== undefined) {
          workerReturn = parsed;
          break;
        }
        if (done.finishReason === 'length' || done.finishReason === 'max_tokens') {
          workerReturn = {
            success: false,
            summary: 'worker reached output token limit before calling finish',
            pins: [],
            image_pins: [],
          };
          break;
        }
        if (emptyToolRetries < 1) {
          emptyToolRetries += 1;
          emitProgress({ phase: 'nudge', round: round + 1, message: nudgeText('no tool call — retrying') });
          deltaMessages = [textMessage('user', 'Call a workspace tool to continue, or call `finish(success, summary, pins)` to return your result.')];
          continue;
        }
        workerReturn = {
          success: false,
          summary: done.text.trim().length > 0 ? done.text.trim() : 'worker stopped without calling finish',
          pins: [],
          image_pins: [],
        };
        break;
      }
      const workspaceCalls = done.toolCalls.filter(call => call.name !== 'finish');
      const finishCalls = done.toolCalls.filter(call => call.name === 'finish');
      if (workspaceCalls.length === 0 && finishCalls.length > 0) {
        const parsed = parseWorkerReturnJson(finishCalls[0].arguments);
        if (parsed === undefined) {
          deltaMessages = finishCalls.map(call => toolResultMessage(
            call.id,
            call.name,
            'invalid finish arguments; provide {"success": bool, "summary": string, "pins": [...]}',
            true,
          ));
          continue;
        }
        const prematureClose = workspaceToolsExecuted === 0
          && (!parsed.success || disallowedToolHits > 0 || kind === 'modify' || parsed.summary.trim().length === 0);
        if (prematureClose && prematureFinishRetries < MAX_PREMATURE_FINISH_RETRIES) {
          prematureFinishRetries += 1;
          emitProgress({ phase: 'nudge', round: round + 1, message: nudgeText('premature finish — retrying') });
          const nudge = kind === 'modify'
            ? `You are NOW INSIDE the freshly opened edit transaction (not on the main thread, and not in a dangling transaction). You have not called any workspace tools (\`read\`, \`grep\`, \`shell\`, \`edit\`, \`write\`) yet for: ${clampSummary(assignment, 200)}. Use workspace tools to perform the requested work now, then call \`finish(success, summary, pins)\` with your actual results.`
            : kind === 'audit'
              ? `You are NOW INSIDE the freshly opened read-only audit workspace (not on the main thread). You have not called \`read\`, \`grep\`, or \`shell\` yet for: ${clampSummary(assignment, 200)}. Call \`read\`, \`grep\`, or \`shell\` now to inspect the target code against the stated invariants, then call \`finish(success: true, summary, pins)\` with your structured file:line findings.`
              : `You are NOW INSIDE the freshly opened read-only scout workspace (not on the main thread). You have not called \`read\`, \`grep\`, or \`shell\` yet for: ${clampSummary(assignment, 200)}. Call \`read\`, \`grep\`, or \`shell\` now to gather actionable intelligence quickly, then call \`finish(success: true, summary, pins)\` with your synthesis.`;
          deltaMessages = finishCalls.map(call => toolResultMessage(call.id, call.name, nudge, true));
          continue;
        }
        {
          const finishSummary = parsed.success ? 'success' : 'failed';
          const finishToolId = beginToolProgress(round + 1, 'finish', finishSummary);
          // `finish` is immediate: it reports its outcome with no duration of its own.
          finishToolProgress(round + 1, finishToolId, 'finish', finishSummary, { isError: parsed.success !== true });
        }
        workerReturn = parsed;
        break;
      }
      const roundSignature = done.toolCalls.map(call => [call.name, call.arguments]);
      const roundVerdict = progressGuard.checkRoundSignature(roundSignature);
      if (roundVerdict.verdict === 'terminate') {
        emitProgress({ phase: 'nudge', round: round + 1, message: nudgeText(roundVerdict.reason, roundVerdict.message, 'repeated tool call') });
        loopDetected = true;
        workerReturn = { success: false, summary: roundVerdict.reason, pins: [], image_pins: [] };
        break;
      }
      if (roundVerdict.verdict === 'nudge') {
        emitProgress({ phase: 'nudge', round: round + 1, message: nudgeText(roundVerdict.message, roundVerdict.reason, 'repeated tool call') });
        deltaMessages = done.toolCalls.map(call => toolResultMessage(call.id, call.name, roundVerdict.message, true));
        continue;
      }
      const nextDeltas = [];
      let terminated;
      let roundHadRedundantRead = false;
      let roundHadFreshProgress = false;
      let usedAppended = false;
      const singleShell = done.toolCalls.length === 1
        && done.toolCalls[0].name === 'shell'
        && allowedTools.includes('shell');
      let appendQueue;
      let appendPromise;
      let appendStream;
      if (singleShell) {
        const call = done.toolCalls[0];
        appendQueue = createAppendQueue();
        appendStream = {
          headPushed: '',
          headPushedBytes: 0,
          headPending: '',
          headPendingBytes: 0,
          headExhausted: false,
          timer: undefined,
        };
        appendPromise = Promise.resolve()
          .then(() => client.append({
            parent_continuation_id: currentContinuationId,
            role: ROLE.tool,
            tool_call_id: call.id,
            tool_name: 'shell',
            is_error: false,
            tools: [],
            core_parameters: {},
            cache_salt: '',
            ephemeral_prefix_cache: true,
          }, appendQueue.iterator(), signal))
          .catch(error => ({ __error: error }));
      }
      const clearAppendTimer = () => {
        if (appendStream?.timer !== undefined) {
          clearTimeout(appendStream.timer);
          appendStream.timer = undefined;
        }
      };
      const flushAppendPending = () => {
        if (appendStream === undefined) return;
        if (appendStream.timer !== undefined) {
          clearTimeout(appendStream.timer);
          appendStream.timer = undefined;
        }
        if (appendStream.headPending.length === 0) return;
        const piece = appendStream.headPending;
        appendStream.headPending = '';
        appendStream.headPendingBytes = 0;
        appendStream.headPushed += piece;
        appendStream.headPushedBytes += Buffer.byteLength(piece, 'utf8');
        appendQueue?.push(piece, true);
      };
      const pushAppendHead = (chunk) => {
        if (appendStream === undefined || appendStream.headExhausted) return;
        if (typeof chunk !== 'string' || chunk.length === 0) return;
        const remaining = SHELL_LIVE_HEAD_BUDGET
          - appendStream.headPushedBytes - appendStream.headPendingBytes;
        const chunkBytes = Buffer.byteLength(chunk, 'utf8');
        if (chunkBytes <= remaining) {
          appendStream.headPending += chunk;
          appendStream.headPendingBytes += chunkBytes;
          if (appendStream.headPendingBytes >= SHELL_FLUSH_CHUNK_BYTES) flushAppendPending();
          if (appendStream.headPushedBytes + appendStream.headPendingBytes >= SHELL_LIVE_HEAD_BUDGET) {
            flushAppendPending();
            appendStream.headExhausted = true;
            clearAppendTimer();
          } else if (appendStream.headPendingBytes > 0 && appendStream.timer === undefined) {
            appendStream.timer = setTimeout(flushAppendPending, SHELL_FLUSH_INTERVAL_MS);
          }
          return;
        }
        const cut = truncateUtf8Bytes(chunk, Math.max(0, remaining));
        if (cut.length > 0) {
          appendStream.headPending += cut;
          appendStream.headPendingBytes += Buffer.byteLength(cut, 'utf8');
        }
        appendStream.headExhausted = true;
        flushAppendPending();
        clearAppendTimer();
      };
      const discardAppendStream = async () => {
        clearAppendTimer();
        if (appendQueue === undefined) {
          appendStream = undefined;
          return;
        }
        appendQueue.end();
        const appendResponse = await appendPromise;
        appendQueue = undefined;
        appendPromise = undefined;
        appendStream = undefined;
        const appendedId = appendContinuationId(appendResponse);
        if (typeof appendedId === 'string' && appendedId.length > 0
          && appendedId !== currentContinuationId) {
          await deleteWorkerContinuation(appendedId, currentContinuationId);
        }
      };
      for (const call of done.toolCalls) {
        if (signal?.aborted) break;
        if (call.name === 'finish') {
          // A finish that shares its round is answered with a retry error: report it as one.
          const finishToolId = beginToolProgress(round + 1, 'finish', '');
          finishToolProgress(round + 1, finishToolId, 'finish', '', { isError: true });
          nextDeltas.push(toolResultMessage(
            call.id,
            call.name,
            'Call `finish` alone after inspecting the other tool results.',
            true,
          ));
          continue;
        }
        if (!allowedTools.includes(call.name)) {
          disallowedToolHits += 1;
          emitProgress({
            phase: 'nudge',
            round: round + 1,
            message: nudgeText(
              typeof call.name === 'string' && call.name.length > 0 ? `disallowed tool ${call.name}` : '',
              'disallowed tool',
            ),
          });
          let msg;
          if (['scout', 'audit', 'modify'].includes(call.name)) {
            if (workspaceToolsExecuted === 0) {
              const label = kind === 'modify' ? 'edit workspace' : (kind === 'audit' ? 'read-only `audit` workspace' : 'read-only `scout` workspace');
              msg = `Tool \`${call.name}\` is only callable on the main thread — you are ALREADY inside the freshly opened ${label} for: ${clampSummary(assignment, 200)}. Use \`${allowedTools.join('`, `')}\` now, then call \`finish(success, summary, pins)\`.`;
            } else {
              msg = `Tool \`${call.name}\` is NOT available inside an active workspace (only callable on the main thread). Continue with your workspace tools (${allowedTools.join(', ')}) or call \`finish(success, summary, pins)\` alone once your mission is complete.`;
            }
          } else if (['edit', 'write'].includes(call.name) && kind !== 'modify') {
            msg = `Tool \`${call.name}\` is not callable inside a read-only \`${kind}\` transaction (callable tools here: \`read\`, \`grep\`, \`shell\`, \`finish\`). Call \`finish(success, summary, pins)\` alone to return to the main thread, where \`modify\` is callable.`;
          } else {
            msg = `Tool \`${call.name}\` is not callable in this transaction (callable tools: ${allowedTools.join(', ')}).`;
          }
          nextDeltas.push(toolResultMessage(call.id, call.name, msg, true));
          continue;
        }
        const parsedArgs = parseArgs(call.arguments);
        const toolSummary = summarizeToolCall(call.name, parsedArgs);
        const toolId = beginToolProgress(round + 1, call.name, toolSummary);
        if (call.name === 'read') {
          const verdict = progressGuard.checkReadBeforeExec(parsedArgs, roundHadRedundantRead);
          if (verdict.verdict === 'terminate') {
            emitProgress({ phase: 'nudge', round: round + 1, message: nudgeText(verdict.reason, verdict.message, 'redundant read') });
            // The call never ran: its row ends as a failure instead of a spinner that never stops.
            finishToolProgress(round + 1, toolId, call.name, toolSummary, { durationMs: 0, isError: true });
            loopDetected = true;
            terminated = verdict.reason;
            break;
          }
          if (verdict.verdict === 'nudge') {
            emitProgress({ phase: 'nudge', round: round + 1, message: nudgeText(verdict.message, verdict.reason, 'redundant read') });
            finishToolProgress(round + 1, toolId, call.name, toolSummary, { durationMs: 0, isError: true });
            roundHadRedundantRead = true;
            nextDeltas.push(toolResultMessage(call.id, call.name, verdict.message, true));
            continue;
          }
          progressGuard.resetNoopShells();
        }
        if (kind !== 'modify' && call.name === 'shell') {
          const verdict = progressGuard.checkScoutShellBeforeExec(parsedArgs);
          if (verdict.verdict === 'terminate') {
            emitProgress({ phase: 'nudge', round: round + 1, message: nudgeText(verdict.reason, verdict.message, 'no-op shell command') });
            finishToolProgress(round + 1, toolId, call.name, toolSummary, { durationMs: 0, isError: true });
            loopDetected = true;
            terminated = verdict.reason;
            break;
          }
          if (verdict.verdict === 'nudge') {
            emitProgress({ phase: 'nudge', round: round + 1, message: nudgeText(verdict.message, verdict.reason, 'no-op shell command') });
            finishToolProgress(round + 1, toolId, call.name, toolSummary, { durationMs: 0, isError: true });
            nextDeltas.push(toolResultMessage(call.id, call.name, verdict.message, true));
            continue;
          }
        }
        workspaceToolsExecuted += 1;
        let liveOutput = '';
        let liveOutputTimer;
        const flushLiveOutput = () => {
          if (liveOutputTimer !== undefined) {
            clearTimeout(liveOutputTimer);
            liveOutputTimer = undefined;
          }
          if (liveOutput.length === 0) return;
          const text = liveOutput;
          liveOutput = '';
          emitProgress({ phase: 'output', round: round + 1, tool: 'shell', text });
        };
        const onShellOutput = (chunk) => {
          if (appendStream !== undefined) pushAppendHead(chunk);
          liveOutput += chunk;
          if (liveOutput.length >= 512) flushLiveOutput();
          else if (liveOutputTimer === undefined) liveOutputTimer = setTimeout(flushLiveOutput, 80);
        };
        let outcome;
        const toolStartedAt = Date.now();
        activeToolRunning = true;
        try {
          if (toolInterrupted && roundToolSignal?.aborted === true) {
            outcome = interruptedToolOutcome(call.name);
          } else if (kind === 'modify'
            && (call.name === 'write' || call.name === 'edit' || call.name === 'shell')
            && readOnlyNow()) {
            outcome = {
              content: READ_ONLY_TOOL_ERROR,
              summary: `${call.name} (read-only)`,
              isError: true,
            };
          } else {
            outcome = await executeWorkspaceTool(workspace, capabilities, call, roundToolSignal, onShellOutput);
          }
          if (toolInterrupted && roundToolSignal?.aborted === true) {
            outcome = interruptedToolOutcome(call.name);
          }
        } catch (error) {
          if (toolInterrupted && signal?.aborted !== true) {
            outcome = interruptedToolOutcome(call.name);
          } else {
            // The call threw: its row reports the failure instead of a spinner that never ends.
            finishToolProgress(round + 1, toolId, call.name, toolSummary, {
              durationMs: Date.now() - toolStartedAt,
              isError: true,
            });
            await discardAppendStream();
            throw error;
          }
        } finally {
          activeToolRunning = false;
          clearAppendTimer();
          flushLiveOutput();
        }
        const toolDurationMs = Math.max(0, Date.now() - toolStartedAt);
        // The tool result is in: whatever thinking was on screen describes the step that
        // just ended, so the preview clears before the result is recorded.
        emitThinkingClear();
        let outcomeIsError = outcome.isError === true;
        if (!outcomeIsError) {
          roundHadFreshProgress = true;
          if (call.name === 'read') progressGuard.recordReadSuccess(parsedArgs, outcome.summary, outcome.content);
          else if (call.name === 'edit' || call.name === 'write') progressGuard.onWorkspaceMutation();
          else if (call.name === 'shell' && kind === 'modify') progressGuard.onWorkspaceMutation();
        }
        let readOnlyTrailer = '';
        if (kind !== 'modify') {
          const role = kind === 'audit' ? 'audit' : 'scout';
          const finishSig = capabilities?.supports_vision
            ? 'finish(success, summary, pins, image_pins)'
            : 'finish(success, summary, pins)';
          readOnlyTrailer = `\n\n[${role} — read-only (\`${allowedTools.join('`, `')}\`) — mission: ${clampSummary(assignment, 200)}. Stay on-mission and return your findings via \`${finishSig}\` once the requested review/information is gathered.]`;
        }
        let readonlyTerminate;
        if (kind !== 'modify' && call.name === 'shell'
          && outcome.content.toLowerCase().includes('read-only file system')) {
          const verdict = progressGuard.onScoutReadonlyWriteError();
          if (verdict.verdict === 'terminate') {
            loopDetected = true;
            readonlyTerminate = verdict.reason;
          } else if (verdict.verdict === 'nudge') {
            outcome.content += verdict.message;
            outcomeIsError = true;
          }
        }
        // The call is over: report how long it took, the shell exit status it had (when it
        // has one) and whether it failed, so a lane can mark the row and a persisted record
        // can replay the same facts (v0.5.4).
        finishToolProgress(round + 1, toolId, call.name, toolSummary, {
          durationMs: toolDurationMs,
          ...(typeof outcome.exitCode === 'number' ? { exitCode: outcome.exitCode } : {}),
          isError: outcomeIsError,
        });
        // Drain queued user steering at this tool-result boundary. It rides the tool result
        // (and the eager single-shell append stream) instead of adding a user delta message,
        // so the Helios continuation prefix stays exact.
        const steerBlock = drainSteerBlock();
        let content = outcome.content;
        if (readOnlyTrailer.length > 0) content += readOnlyTrailer;
        if (steerBlock.length > 0) content += `\n\n${steerBlock}`;
        if (appendQueue !== undefined && appendStream !== undefined) {
          clearAppendTimer();
          // Anything still buffered in the live-head window is part of the unsent suffix:
          // the final chunk carries it with the footer, trailers and `flush_prefill: false`.
          appendStream.headPending = '';
          appendStream.headPendingBytes = 0;
          const alreadyPushed = appendStream.headPushed;
          const prefixOk = content.startsWith(alreadyPushed);
          if (prefixOk) {
            const suffix = content.slice(alreadyPushed.length);
            if (suffix.length > 0) appendQueue.push(suffix, false);
          }
          appendQueue.end();
          const appendResponse = await appendPromise;
          appendQueue = undefined;
          appendPromise = undefined;
          appendStream = undefined;
          const appendFailed = appendResponse !== null && typeof appendResponse === 'object'
            && Object.prototype.hasOwnProperty.call(appendResponse, '__error');
          const appendedId = appendContinuationId(appendResponse);
          if (appendedId !== undefined && appendedId.length > 0
            && prefixOk && !appendFailed
            && !outcomeIsError && !signal?.aborted && appendedId !== currentContinuationId) {
            if (workerContinuation !== undefined && workerContinuation !== appendedId) {
              await deleteWorkerContinuation(workerContinuation, appendedId);
            }
            workerContinuation = appendedId;
            currentContinuationId = appendedId;
            currentContIsAppend = true;
            usedAppended = true;
          } else if (appendedId !== undefined && appendedId.length > 0
            && appendedId !== currentContinuationId) {
            await deleteWorkerContinuation(appendedId, currentContinuationId);
          }
        }
        if (readonlyTerminate !== undefined) terminated = readonlyTerminate;
        if (!usedAppended) {
          nextDeltas.push(toolResultMessage(
            call.id,
            call.name,
            content,
            outcomeIsError,
            outcome.imageUrls ?? [],
          ));
        }
        if (readonlyTerminate !== undefined) break;
      }
      if (appendQueue !== undefined) {
        // The round left before the consumption block above ran (an abort, or a guard that
        // terminated or nudged the shell before it executed). The eager append already
        // opened a server-side continuation we will never continue from: delete it, the
        // same way the error branch inside the loop does, so it does not leak.
        await discardAppendStream();
      }
      if (signal?.aborted) {
        workerReturn = { success: false, summary: 'cancelled', pins: [], image_pins: [] };
        break;
      }
      if (terminated !== undefined) {
        workerReturn = { success: false, summary: terminated, pins: [], image_pins: [] };
        break;
      }
      if (!roundHadRedundantRead && roundHadFreshProgress) progressGuard.resetRedundantReadStrikes();
      deltaMessages = usedAppended ? [] : nextDeltas;
      // A modify worker gets one soft half-budget nudge at round 64 (or half the explicit
      // budget when that is smaller) so it checkpoints a verified slice while there is
      // still time, well before the final wrap-up warning.
      const halfBudgetRound = Math.min(
        MODIFY_HALF_BUDGET_NUDGE_ROUND,
        Math.floor(roundLimit / 2),
      );
      if (!modifyHalfBudgetNudgeSent
        && kind === 'modify'
        && Number.isFinite(roundLimit)
        && roundLimit >= MODIFY_HALF_BUDGET_NUDGE_ROUND
        && round + 1 === halfBudgetRound
        && round + 1 < roundLimit - ROUND_LIMIT_NUDGE_ROUNDS) {
        modifyHalfBudgetNudgeSent = true;
        emitProgress({
          phase: 'nudge',
          round: round + 1,
          message: 'round budget — half rounds used, finish a verified slice soon',
        });
        deltaMessages.push(textMessage(
          'user',
          'You have used about half your round budget: stop expanding scope, verify the smallest coherent slice, and call `finish(success: true, summary, pins)` now so the overlay commits to the live repository (remaining work can continue in a follow-up `modify` worker).',
        ));
      }
      // The budget is nearly spent: say so once, so the worker can call `finish` itself
      // (its own summary, pins and success flag) instead of being stopped at the limit.
      const remainingRounds = roundLimit - (round + 1);
      if (!roundLimitNudgeSent
        && Number.isFinite(roundLimit)
        && remainingRounds > 0
        && remainingRounds <= ROUND_LIMIT_NUDGE_ROUNDS) {
        roundLimitNudgeSent = true;
        const roundsLeft = remainingRounds === 1 ? '1 round' : `${remainingRounds} rounds`;
        emitProgress({
          phase: 'nudge',
          round: round + 1,
          message: nudgeText(`round limit — ${roundsLeft} left, call finish now`),
        });
        deltaMessages.push(textMessage(
          'user',
          `${roundsLeft} remain before this worker's round limit (${roundLimit} rounds). Call \`finish(success, summary, pins)\` now with what you have: a worker stopped at the limit cannot report again${kind === 'modify' ? ', and its unfinished edits are applied as a partial result' : ''}.`,
        ));
      }
    }
    if (workerReturn === undefined) {
      // The loop ran out of rounds: the worker never called `finish`. That is not a
      // repetition loop — the loop guard (which reports its own `WorkerLoopDetected`
      // above) never fired — so the summary names the limit that was actually hit.
      // `partial` marks it for the reporting tail: a modify worker keeps the work it
      // already did instead of rolling it back, and says so in the result.
      workerReturn = {
        success: false,
        summary: `worker reached ${roundLimit}-round limit without calling finish`,
        pins: [],
        image_pins: [],
        partial: true,
      };
    }
    if (kind === 'modify') {
      /** Discard the overlay without touching the live repository after a read-only switch. */
      const discardReadOnly = async () => {
        if (onModifyResult !== undefined) await onModifyResult(workspace, undefined, false);
        completion = { outcome: 'failed', reason: READ_ONLY_DISCARD_SUMMARY };
        return `success: false\nSummary: ${READ_ONLY_DISCARD_SUMMARY}\n\n[0 file changes were applied to the repository; overlay changes were discarded]`;
      };
      // A worker that ran out of rounds keeps the work it already completed: the overlay
      // is applied and reported through the accepted-change path below (diff, changed
      // files, conflicts, batch join), while the result still opens with
      // `success: false` so the trunk knows the worker never reported completion — but
      // does not lose, or redo, the edits already on disk.
      //
      // Cancellation can land in the awaited steps that end the worker's final round
      // (deleting a superseded continuation) or in the diff generation below. Nothing of
      // the overlay is on disk at either point, so an aborted worker discards it and
      // reports cancelled instead of committing its edits and logging success (review F10).
      let diff;
      if (workerReturn.success || workerReturn.partial === true) {
        if (!signal?.aborted) diff = await workspace.diff();
        if (diff === undefined || signal?.aborted) {
          diff = undefined;
          workerReturn = { success: false, summary: 'cancelled', pins: [], image_pins: [] };
        }
      }
      const partial = workerReturn.partial === true;
      if (diff !== undefined) {
        if (readOnlyNow()) return await discardReadOnly();
        // The batch merge reports its conflicts back through the join; only the last
        // joiner awaits it, so only that sibling sees them.
        // Handing the worktree to the batch hands over its lifetime too: an early
        // joiner returns before the merge reads its upper layer, so only the batch
        // may dispose it (see `finally` below).
        if (onModifyResult !== undefined) workspaceHandedOff = true;
        // From here on the repository (or the batch that writes it) is being touched: a
        // failure now may leave files behind, so the catch tells the truth about that.
        applyStarted = true;
        const applied = onModifyResult !== undefined
          ? await onModifyResult(workspace, diff, true)
          : await workspace.applyToRepo();
        if (onModifyResult === undefined && applied?.unpreserved === true) workspaceRetained = true;
        if (applied?.discarded === 'read-only') {
          completion = { outcome: 'failed', reason: READ_ONLY_DISCARD_SUMMARY };
          return `success: false\nSummary: ${READ_ONLY_DISCARD_SUMMARY}\n\n[0 file changes were applied to the repository; overlay changes were discarded]`;
        }
        // Record touched files only once the single apply actually accepted the overlay:
        // a read-only discard must not leave the session's touched-file set naming paths
        // that never reached the repository. Parallel batches record accepted
        // `modified_paths` through the batcher's `onApplied` callback instead.
        if (onModifyResult === undefined && sessionId !== undefined) {
          addTouchedFiles(sessionId, diff.files.map(file => file.rel_path));
        }
        // An early joiner gets `undefined` back: its worktree is queued with the batch
        // and applied only when the last sibling reports, so its result must not imply
        // the repository already holds the change.
        const queued = onModifyResult !== undefined && applied === undefined;
        // Conflicts carry the sibling that owns them. Only this worker's own conflicts
        // fail it; a sibling's conflict (its worker has already reported `success: true`)
        // is named here and reported again through the batch notice.
        const { own: conflicts, siblings: siblingConflicts } = partitionConflicts(applied?.conflicts, activeCallId);
        const hydrated = await hydratePins(repoRoot, workerReturn.pins);
        // An early joiner's work is still queued in the batch, so an image the worker
        // created exists only in its overlay: those pins resolve there first (the
        // repository stays the fallback for an image that was already on disk).
        const overlayRoot = queued && typeof workspace.upper === 'string' && workspace.upper.length > 0
          ? workspace.upper
          : undefined;
        const imagePins = capabilities?.supports_vision
          ? await hydrateImagePins(
              repoRoot,
              workerReturn.image_pins ?? [],
              Number(capabilities.max_image_bytes ?? 16 * 1024 * 1024),
              overlayRoot === undefined ? {} : { overlayRoot },
            )
          : { pins: [], dropped: 0 };
        if (imagePins.pins.length > 0 && typeof onImagePins === 'function') {
          try {
            await onImagePins(imagePins.pins);
          } catch {
            /* an attachment observer never interrupts a worker */
          }
        }
        // A capped worker is never reported as a success, even when its diff applied
        // cleanly and no conflict was found: the trunk is told to continue from the
        // result, not that the mission completed.
        const succeeded = workerReturn.success && conflicts.length === 0;
        const summary = partial
          ? partialRoundLimitSummary(workerReturn.summary, diff)
          : workerReturn.summary.trim();
        let content = `success: ${succeeded ? 'true' : 'false'}\nSummary: ${summary}`;
        // Text pins are hydrated from the repository: when this worker's work is still queued
        // in the batch, that repository is the pre-batch tree and the label says so. Image
        // pins of a queued worker additionally resolve in its overlay (`workspace.upper`).
        content += formatPinsBlock(hydrated.pins, hydrated.dropped, queued);
        content += formatImagePinsBlock(imagePins.pins, imagePins.dropped, queued);
        content += formatDiffSection(diff);
        const conflictPins = await hydrateConflictPins(repoRoot, conflicts);
        const siblingConflictPins = await hydrateConflictPins(repoRoot, siblingConflicts);
        content += formatConflictsBlock(conflicts, conflictPins);
        content += formatSiblingConflictsBlock(siblingConflicts, siblingConflictPins);
        if (workspaceRetained && typeof workspace.root === 'string' && workspace.root.length > 0) {
          content += `\n\nRecovery: overlay kept for recovery at ${workspace.root}`;
        }
        if (queued) content += BATCH_QUEUED_NOTE;
        // What the run is remembered as: the diff was computed (and handed to the repo or
        // the batch), so its changed files belong to the record even when a conflict kept
        // the change from applying cleanly.
        const conflictPaths = conflictPathsOf(conflicts);
        const modifyOutcome = loopDetected
          ? 'loop-detected'
          : partial
            ? 'round-limit'
            : succeeded
              ? 'succeeded'
              : 'failed';
        completion = {
          outcome: modifyOutcome,
          ...(modifyOutcome === 'succeeded'
            ? {}
            : {
                reason: modifyOutcome === 'failed' && conflictPaths.length > 0
                  ? `merge conflicts (${conflictPaths.length}): ${conflictPaths.join(', ')}`
                  : workerReturn.summary.trim(),
              }),
          filesChanged: filesChangedFromDiff(diff),
          ...(conflictPaths.length > 0 ? { conflicts: conflictPaths } : {}),
        };
        return content;
      }
      if (onModifyResult !== undefined) await onModifyResult(workspace, undefined, false);
      const hydrated = await hydratePins(repoRoot, workerReturn.pins);
      let content = `success: false\nSummary: ${workerReturn.summary.trim()}`;
      content += formatPinsBlock(hydrated.pins, hydrated.dropped);
      content += '\n\n[worker reported failure; 0 file changes were applied to the repository]';
      // Nothing was written: the record reports the failure, no changed files, no conflicts.
      completion = {
        outcome: loopDetected ? 'loop-detected' : signal?.aborted ? 'cancelled' : 'failed',
        reason: workerReturn.summary.trim(),
      };
      return content;
    }
    const hydrated = await hydratePins(repoRoot, workerReturn.pins);
    const imagePins = capabilities?.supports_vision
      ? await hydrateImagePins(repoRoot, workerReturn.image_pins ?? [], Number(capabilities.max_image_bytes ?? 16 * 1024 * 1024))
      : { pins: [], dropped: 0 };
    if (imagePins.pins.length > 0 && typeof onImagePins === 'function') {
      try {
        await onImagePins(imagePins.pins);
      } catch {
        /* an attachment observer never interrupts a worker */
      }
    }
    const readOnlyOutcome = loopDetected
      ? 'loop-detected'
      : signal?.aborted
        ? 'cancelled'
        : workerReturn.partial === true
          ? 'round-limit'
          : workerReturn.success === true ? 'succeeded' : 'failed';
    completion = {
      outcome: readOnlyOutcome,
      ...(readOnlyOutcome === 'succeeded' ? {} : { reason: workerReturn.summary.trim() }),
    };
    return formatScoutOutput(
      workerReturn.success,
      workerReturn.summary,
      hydrated.pins,
      hydrated.dropped,
      imagePins.pins,
      imagePins.dropped,
    );
  } catch (error) {
    completion = {
      outcome: signal?.aborted ? 'cancelled' : 'failed',
      reason: signal?.aborted ? 'cancelled' : `worker error: ${error?.message ?? String(error)}`,
    };
    if (workerContinuation !== undefined) await deleteWorkerContinuation(workerContinuation);
    if (kind === 'modify') {
      // A failure once the apply/merge has begun must not claim the repository is untouched:
      // files may already be on disk (a copy, a chmod, a partial merge), and a retry that
      // believed `0 file changes` would redo work that is half applied. The batch has
      // already been told about this sibling when the apply started, so it is not reported
      // a second time here.
      if (applyStarted) {
        return `success: false\nSummary: worker error: ${error?.message ?? String(error)}\n\n[apply/merge failed after writing began; some repository changes may already be on disk — inspect git status before retrying]`;
      }
      if (onModifyResult !== undefined) await onModifyResult(workspace, undefined, false).catch(() => {});
      return `success: false\nSummary: worker error: ${error?.message ?? String(error)}\n\n[worker reported failure; 0 file changes were applied to the repository]`;
    }
    return formatScoutOutput(false, `worker error: ${error?.message ?? String(error)}`, [], 0);
  } finally {
    try {
      releaseControl?.();
    } catch {
      /* a control release must never break worker cleanup */
    }
    releaseControl = undefined;
    activeToolRunning = false;
    // Every exit — success, failure, cancellation, an unexpected throw — clears the live
    // thinking preview and its throttle timer: nothing may keep a thinking row (or a
    // pending timer) alive after the worker is gone.
    emitThinkingClear();
    flushReasoning();
    // Report before the cleanup: the run's outcome is known now, and the returned string
    // (and every exit above) is untouched by it.
    await reportSummary();
    if (workerContinuation !== undefined) await deleteWorkerContinuation(workerContinuation);
    if (!workspaceHandedOff && !workspaceRetained) await workspace.dispose();
  }
}
