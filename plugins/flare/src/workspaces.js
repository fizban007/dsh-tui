/** Isolated copy-on-write workspaces over an overlayfs upper/lower pair. */
import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import { canonicalizeExisting, followLogicalLink, isInsideRoot, writeEscapesRepo } from './containment.js';
import { CANDIDATE_SUFFIX_LIMIT } from './conflicts.js';
import {
  CANDIDATE_UNIQUE_ATTEMPTS, applyRepoFileMode, atomicReplaceDirectoryWithFile, atomicReplaceFile, atomicReplaceSymlink,
  boundedCandidateName, candidateParentObstructed, createCandidateDirs, flattenedCandidateName,
  liveEntryChangedFromBase, mergeModifyWorkspaces, mergedMode,
} from './merge.js';

const DEFAULT_READ_MAX_LINES = 2000;
const DEFAULT_READ_MAX_BYTES = 64 * 1024;
const DEFAULT_SHELL_TIMEOUT_SECS = 120;
const MAX_SHELL_TIMEOUT_SECS = 600;
const SHELL_LIVE_HEAD_BUDGET = 24 * 1024;
const SHELL_SPILL_TAIL_BYTES = 8 * 1024;
const BINARY_PROBE_BYTES = 8 * 1024;
const GREP_DEFAULT_MAX_MATCHES = 50;
const GREP_MAX_MATCHES = 500;
const GREP_MAX_LINE_CHARS = 500;
const GREP_MAX_OUTPUT_BYTES = 32 * 1024;
/**
 * The largest file `grep` will read. A search reads each candidate whole, so a giant binary
 * blob or a mis-generated artefact (hundreds of megabytes) would be pulled into memory and
 * decoded for nothing; anything past this cap is skipped in a walk and refused when named
 * explicitly, which is what keeps one huge file from failing the whole search.
 */
export const GREP_MAX_FILE_BYTES = 16 * 1024 * 1024;
const GREP_PATTERN_SUMMARY_CHARS = 40;
/**
 * How long one `grep` search may run before the regex worker is killed and the search fails.
 * A catastrophic pattern (`(a+)+$` over a long run of `a`) never returns on its own, so the
 * deadline is what turns an unbounded scan into a bounded error. Injectable through
 * `grep(args, { timeoutMs })`.
 */
export const GREP_SEARCH_TIMEOUT_MS = 15_000;
/** The refusal every out-of-repository or `.git/` path gets from `grep`. */
const GREP_PATH_SCOPE_REASON = 'grep searches only repository files';
/**
 * The longest glob pattern (or ignore-file line) compiled into a matcher.
 *
 * A pattern becomes one NFA instruction per atom, so a multi-kilobyte pattern — a hostile
 * `glob` argument or a corrupt `.gitignore` line full of stars — would build a huge machine
 * and make every walk step expensive. A longer pattern is refused (an invalid `glob`
 * parameter) or skipped (an ignore-file line), bounding the cost of one rule.
 */
const GLOB_MAX_PATTERN_CHARS = 4096;
/**
 * The largest file `readEffective` loads into memory.
 *
 * A workspace reads content the worker (or the repository) chose, so a multi-gigabyte file
 * would be decoded whole before the line cap applied. `read` reports the size instead of
 * silently truncating it, and the read itself is bounded by a descriptor-level check so an
 * oversized file is never read.
 */
const MAX_EFFECTIVE_READ_BYTES = 64 * 1024 * 1024;

/**
 * Diagnostics for the `grep` regex worker: how many worker threads have been spawned and how
 * many are still alive. A finished `grep` call leaves zero alive — the matcher terminates its
 * worker in `finally` — which is what tests assert.
 */
let grepWorkersSpawned = 0;
let grepWorkersAlive = 0;

/** @returns {{ spawned: number, alive: number }} */
export function grepWorkerStats() {
  return { spawned: grepWorkersSpawned, alive: grepWorkersAlive };
}
/** Why a change that would land outside the repository is refused (same wording as `merge.js`). */
const BLOCKED_WRITE_REASON = 'blocked write outside repository through symlink';

function formatSize(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
}

function clampChars(text, max) {
  const first = String(text ?? '').split('\n')[0].trim();
  return first.length > max ? `${first.slice(0, max)}…` : first;
}

function hasGitComponent(rel) {
  return rel.split(/[\\/]+/).some(part => part.toLowerCase() === '.git');
}

function lstatSyncOrUndefined(target) {
  try {
    return fs.lstatSync(target);
  } catch {
    return undefined;
  }
}

/**
 * The file-descriptor flags a bounded workspace read opens with: read-only, non-blocking
 * and not following a symlink at the final component.
 *
 * The three together close the stat-then-read window: a path swapped for a FIFO between a
 * stat and a read cannot block (`O_NONBLOCK` makes a writer-less FIFO open return at once),
 * and a path swapped for a symlink cannot redirect the read outside the repository
 * (`O_NOFOLLOW` fails the open with `ELOOP`). A platform without a flag leaves it out.
 */
const BOUNDED_READ_FLAGS = fs.constants.O_RDONLY
  | (fs.constants.O_NONBLOCK ?? 0)
  | (fs.constants.O_NOFOLLOW ?? 0);

/**
 * Read a regular file's bytes through one open descriptor, bounded in size.
 *
 * The path is opened once with {@link BOUNDED_READ_FLAGS}, `fstat`-ed on that same
 * descriptor, and read from it: the size and type checked are the ones of the bytes
 * actually returned, so a file swapped between a separate stat and a read can neither
 * redirect the read nor make it hang. At most `maxBytes` bytes come back; one byte past the
 * cap is read so a file that grew while it was being read is reported too. The descriptor
 * is always closed.
 *
 * @param {string} target absolute path to read
 * @param {number} maxBytes largest acceptable file size
 * @returns {Promise<{ ok: true, bytes: Buffer } | { ok: false, code: 'not-regular' | 'too-large' | 'symlink' | 'unreadable', size?: number, error: string }>}
 */
export async function readFileBounded(target, maxBytes) {
  let handle;
  try {
    handle = await fsp.open(target, BOUNDED_READ_FLAGS);
  } catch (error) {
    const code = error?.code === 'ELOOP' ? 'symlink' : 'unreadable';
    return { ok: false, code, error: error instanceof Error ? error.message : String(error) };
  }
  try {
    const stat = await handle.stat();
    if (stat.isFile() !== true) {
      const kind = stat.isDirectory() ? 'directory' : stat.isFIFO() ? 'FIFO' : stat.isSymbolicLink() ? 'symlink' : 'special file';
      return { ok: false, code: stat.isSymbolicLink() ? 'symlink' : 'not-regular', error: `${kind}, not a regular file` };
    }
    if (!Number.isFinite(stat.size) || stat.size > maxBytes) {
      return { ok: false, code: 'too-large', size: stat.size, error: `file is too large (${stat.size} bytes; max ${maxBytes})` };
    }
    // One byte past the cap is enough to notice a file that grew after the `fstat`.
    const limit = Math.max(0, Math.min(maxBytes, stat.size) + 1);
    const buffer = Buffer.allocUnsafe(limit);
    let offset = 0;
    while (offset < limit) {
      const { bytesRead } = await handle.read(buffer, offset, limit - offset, offset);
      if (bytesRead <= 0) break;
      offset += bytesRead;
    }
    if (offset > maxBytes) {
      return { ok: false, code: 'too-large', size: offset, error: `file is too large (max ${maxBytes})` };
    }
    return { ok: true, bytes: buffer.subarray(0, offset) };
  } catch (error) {
    return { ok: false, code: 'unreadable', error: error instanceof Error ? error.message : String(error) };
  } finally {
    try {
      await handle.close();
    } catch {
      /* closing a handle that is already closed is not an error */
    }
  }
}

/**
 * The error a failed bounded read of `label` reports: an oversized file names its size and
 * the cap, anything else names the failure itself.
 */
function readEffectiveFailure(label, failure) {
  if (failure.code === 'too-large') {
    return `${label} is too large to read (${failure.size ?? 'unknown'} bytes; max ${MAX_EFFECTIVE_READ_BYTES})`;
  }
  return `failed to read ${label}: ${failure.error}`;
}

/**
 * Make a workspace tree removable: `chmod` every directory in it to `0o700` (best-effort,
 * never following a symlink), each directory before its children are read.
 *
 * An overlayfs mount with `userxattr` leaves the mount's work directory — `run-N/work/work`
 * — behind at mode `000`. `rm -r` cannot descend into a directory it may not search, so
 * the removal failed (it was caught and swallowed) and every shell run leaked its
 * `/tmp/dsh-flare-ws-*` tree. With the permissions restored the removal can read and unlink
 * everything inside.
 * @param {string} dir
 * @returns {Promise<void>}
 */
export async function makeRemovable(dir) {
  const stat = await lstatOrUndefined(dir);
  if (stat === undefined || stat.isSymbolicLink() || !stat.isDirectory()) return;
  if ((stat.mode & 0o700) !== 0o700) await fsp.chmod(dir, 0o700).catch(() => {});
  let entries;
  try {
    entries = await fsp.readdir(dir);
  } catch {
    return;
  }
  for (const entry of entries) await makeRemovable(path.join(dir, entry));
}

/**
 * Remove a workspace tree even when something inside it was left unreadable: restore the
 * directory bits, remove, and give a tree that is still there one more pass.
 * @param {string} dir
 * @returns {Promise<void>}
 */
async function removeTree(dir) {
  await makeRemovable(dir);
  await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
  if (!fs.existsSync(dir)) return;
  await makeRemovable(dir);
  await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
}

/** Whether `rel` lies inside the repository's `.git` directory. */
function isGitInternal(rel) {
  return rel === '.git' || rel.startsWith('.git/');
}

/** Whether `rel` is a loose git object — content-addressed, so its name is its bytes. */
function isGitObject(rel) {
  return rel.startsWith('.git/objects/');
}

/** `.git` internals are best-effort: a read-only object or index must not abort an apply. */
function isTolerableGitCopyError(error) {
  const code = error?.code;
  return code === 'EACCES' || code === 'EPERM' || code === 'EEXIST' || code === 'EROFS';
}

/** Directory names that are never part of a worker's change set (flare-code's is_always_ignored_dir_name). */
const ALWAYS_IGNORED_DIRS = new Set(['.git', 'node_modules', 'target', '.venv', '__pycache__']);
const CHECK_IGNORE_TIMEOUT_MS = 10_000;

/**
 * Whether any *directory* on the way to `rel` is an always-ignored name.
 * The final component is the path's own name, so a tracked file or directory
 * called `target` (or `node_modules`, …) is not ignored for its own sake —
 * only trees *inside* an ignored directory are.
 */
function hasAlwaysIgnoredAncestor(rel) {
  const parts = rel.split('/');
  parts.pop();
  return parts.some(part => ALWAYS_IGNORED_DIRS.has(part));
}

// ---------------------------------------------------------------------------
// grep helpers: pattern/glob translation, ignore rules, overlay directory view
// ---------------------------------------------------------------------------

/** Clip `text` to at most `max` Unicode code points (grep's line clip, no ellipsis). */
function clipCodePoints(text, max) {
  if (text.length <= max) return text;
  const chars = [...text];
  return chars.length <= max ? text : chars.slice(0, max).join('');
}

/** Clip `text` to `max` code points for a display summary, marking the cut with `…`. */
function clipSummary(text, max) {
  const chars = [...text];
  return chars.length <= max ? text : `${chars.slice(0, max).join('')}…`;
}

/** A character that is not a path separator: what a single `*` or `?` may consume. */
function isNonSlash(ch) {
  return ch !== '/';
}

/** Any character at all: what `**` may consume. */
function isAnyChar() {
  return true;
}

/**
 * Parse one glob pattern into a small syntax tree.
 *
 * Grammar: `\x` escapes a literal, `**\/` is a directory run, `**` crosses `/`, `*` does
 * not, `?` is one non-`/` character, `[...]`/`[!...]` is a character class (with `]` first
 * and `a-z` ranges), and `{a,b}` groups alternatives (nested). A malformed pattern throws,
 * with the same messages the regex translation used to raise.
 *
 * @param {string} pattern
 * @returns {Array<Record<string, any>>}
 */
function parseGlobAst(pattern) {
  let index = 0;

  /** One `[...]` class: its characters folded into literals and ranges. */
  const parseClass = () => {
    let cursor = index + 1;
    let negated = false;
    if (pattern[cursor] === '!' || pattern[cursor] === '^') {
      negated = true;
      cursor += 1;
    }
    const chars = [];
    if (pattern[cursor] === ']') {
      chars.push(']');
      cursor += 1;
    }
    while (cursor < pattern.length && pattern[cursor] !== ']') {
      const inner = pattern[cursor];
      // A backslash inside a class is a literal backslash (the character after it is read
      // as itself), matching what the regex translation emitted.
      if (inner === '\\') chars.push('\\');
      else if (inner === '^') chars.push('^');
      else chars.push(String(inner));
      cursor += 1;
    }
    if (cursor >= pattern.length) throw new Error('unterminated character class');
    index = cursor + 1;
    const singles = new Set();
    const ranges = [];
    for (let at = 0; at < chars.length; at += 1) {
      const char = chars[at];
      if (chars[at + 1] === '-' && at + 2 < chars.length) {
        const lo = (char ?? '').charCodeAt(0);
        const hi = (chars[at + 2] ?? '').charCodeAt(0);
        if (lo > hi) throw new Error('character class range out of order');
        ranges.push([lo, hi]);
        at += 2;
      } else {
        singles.add(char);
      }
    }
    const test = (ch) => {
      const code = ch.charCodeAt(0);
      let hit = singles.has(ch);
      if (!hit) {
        for (const [lo, hi] of ranges) {
          if (code >= lo && code <= hi) { hit = true; break; }
        }
      }
      // A bracket expression names one character *inside* a path segment: a negated class
      // (`[!a-z]`, `[^a-z]`) means "any character not listed", which as a regex also admitted
      // the path separator and let one class bridge two directories (`a[!0-9]x` matched
      // `a/bx`). `/` matches a class only when a positive class lists it.
      if (negated && ch === '/') return false;
      return negated ? !hit : hit;
    };
    return { type: 'class', test };
  };

  /** One `{a,b}` group: its comma-separated alternatives, parsed recursively. */
  const parseBrace = () => {
    index += 1;
    const options = [];
    while (true) {
      options.push(parseSequence(true));
      if (index >= pattern.length) throw new Error('unterminated brace');
      if (pattern[index] === ',') {
        index += 1;
        continue;
      }
      index += 1;
      break;
    }
    return { type: 'alt', options };
  };

  /** A whole-path (`**`) or directory-run (`**\/`) star node. */
  const starish = (node) => node.type === 'dstar' || node.type === 'dstarDir';

  /**
   * Push one star node, folding a star node that sits directly next to another into one.
   *
   * `**` accepts anything (including `/`), so it absorbs a neighbouring `**` or `**\/`; two
   * `**\/` runs stay one `**\/`. That is what a duplicated `**\/**` (or `**\/**\/`) pattern
   * means, and collapsing it keeps each duplicate from adding another instruction.
   */
  const pushStar = (items, node) => {
    const previous = items.length > 0 ? items[items.length - 1] : undefined;
    if (previous !== undefined && starish(previous)) {
      items[items.length - 1] = previous.type === 'dstar' || node.type === 'dstar'
        ? { type: 'dstar' }
        : { type: 'dstarDir' };
      return;
    }
    items.push(node);
  };

  /** A run of nodes; inside a brace group it stops at `,` or `}`. */
  const parseSequence = (inBraces) => {
    const items = [];
    while (index < pattern.length) {
      const char = pattern[index];
      if (inBraces === true && (char === ',' || char === '}')) break;
      if (char === '\\') {
        const next = pattern[index + 1];
        if (next === undefined) throw new Error('trailing backslash');
        items.push({ type: 'lit', ch: next });
        index += 2;
        continue;
      }
      if (char === '*') {
        // Consume the whole run of `*` at once: `***` / `****` is the same shape as `**`, so
        // a run of twenty thousand stars becomes one node instead of ten thousand of them.
        let end = index;
        while (pattern[end] === '*') end += 1;
        const run = end - index;
        if (run >= 2) {
          if (pattern[end] === '/') {
            pushStar(items, { type: 'dstarDir' });
            index = end + 1;
          } else {
            pushStar(items, { type: 'dstar' });
            index = end;
          }
          continue;
        }
        items.push({ type: 'star' });
        index = end;
        continue;
      }
      if (char === '?') {
        items.push({ type: 'q' });
        index += 1;
        continue;
      }
      if (char === '[') {
        items.push(parseClass());
        continue;
      }
      if (char === '{') {
        items.push(parseBrace());
        continue;
      }
      items.push({ type: 'lit', ch: char });
      index += 1;
    }
    return items;
  };

  return parseSequence(false);
}

/**
 * Compile one glob (`*`, `**`, `?`, `[abc]`, `{a,b}`) into a linear matcher.
 *
 * `**` crosses `/`, `*` does not, and `**\/` is a whole directory run (`**\/x` matches `x`
 * and `a/b/x`). The pattern becomes a small Thompson NFA — character, star and split
 * instructions — simulated one subject character at a time, so matching is
 * O(subject length x pattern length) in the worst case and never backtracks. A backtracking
 * `RegExp` re-scanned the subject exponentially for `*a*a*…*b` against 40 `a` characters
 * (~19 s); this matcher answers the same question in microseconds.
 *
 * @param {string} pattern
 * @returns {{ test: (subject: string) => boolean }}
 */
function compileGlobMatcher(pattern) {
  const text = String(pattern ?? '');
  // An oversized pattern is refused rather than compiled: one instruction per atom would make
  // a multi-kilobyte glob (or a corrupt ignore line) expensive on every walk step.
  if (text.length > GLOB_MAX_PATTERN_CHARS) throw new Error('glob pattern too long');
  const ast = parseGlobAst(text);
  // A literal-only pattern (the common `src/index.ts` case) is an equality check.
  if (ast.every(node => node.type === 'lit')) {
    const literal = ast.map(node => node.ch).join('');
    return { test: subject => String(subject) === literal };
  }
  /** @type {Array<{ op: string, test?: (ch: string) => boolean, to?: number, a?: number, b?: number }>} */
  const code = [];
  const emit = (instr) => {
    code.push(instr);
    return code.length - 1;
  };
  const compileNodes = (nodes, next) => {
    let start = next;
    for (let index = nodes.length - 1; index >= 0; index -= 1) {
      start = compileNode(nodes[index], start);
    }
    return start;
  };
  const compileNode = (node, next) => {
    if (node.type === 'lit') return emit({ op: 'char', test: ch => ch === node.ch, to: next });
    if (node.type === 'class') return emit({ op: 'char', test: node.test, to: next });
    if (node.type === 'q') return emit({ op: 'char', test: isNonSlash, to: next });
    if (node.type === 'star') return emit({ op: 'star', test: isNonSlash, to: next });
    if (node.type === 'dstar') return emit({ op: 'star', test: isAnyChar, to: next });
    if (node.type === 'dstarDir') return emit({ op: 'dirStar', to: next });
    // `{a,b}`: every alternative ends at `next`, chained behind split instructions.
    const starts = node.options.map(option => compileNodes(option, next));
    let entry = starts[starts.length - 1];
    for (let index = starts.length - 2; index >= 0; index -= 1) {
      entry = emit({ op: 'split', a: starts[index], b: entry });
    }
    return entry;
  };
  const matchPc = emit({ op: 'match' });
  const startPc = compileNodes(ast, matchPc);
  /**
   * Every instruction reachable from `seeds` without consuming a character. A `dirStar`
   * may only be left at a directory boundary (the start of the subject, or right after a
   * `/`), which is exactly what zero or more `non-slash-run` + `/` segments mean.
   */
  const closure = (seeds, position, subject) => {
    const out = new Set();
    const stack = [...seeds];
    while (stack.length > 0) {
      const pc = stack.pop();
      if (out.has(pc)) continue;
      out.add(pc);
      const instr = code[pc];
      if (instr.op === 'split') {
        stack.push(instr.a, instr.b);
      } else if (instr.op === 'star') {
        stack.push(instr.to);
      } else if (instr.op === 'dirStar') {
        if (position === 0 || subject[position - 1] === '/') stack.push(instr.to);
      }
    }
    return out;
  };
  return {
    test(subject) {
      const text = String(subject);
      let active = closure([startPc], 0, text);
      for (let position = 0; position < text.length; position += 1) {
        const ch = text[position] ?? '';
        const next = new Set();
        for (const pc of active) {
          const instr = code[pc];
          if (instr.op === 'char') {
            if (instr.test?.(ch) === true) next.add(instr.to);
          } else if (instr.op === 'dirStar') {
            next.add(pc);
          } else if (instr.op === 'star') {
            if (instr.test?.(ch) === true) next.add(pc);
          }
        }
        if (next.size === 0) return false;
        active = closure(next, position + 1, text);
      }
      return active.has(matchPc);
    },
  };
}

/**
 * Compile the `glob` argument into include/exclude matchers. A pattern without a `/` matches
 * at any depth (`*.js` covers `src/a.js`), a leading `!` excludes, excludes always win over
 * includes, and multiple positive globs OR together.
 *
 * @param {unknown} glob
 * @returns {{ includes: Array<{ test: (subject: string) => boolean }>, excludes: Array<{ test: (subject: string) => boolean }>, error?: string }}
 */
function compileGrepGlobs(glob) {
  const includes = [];
  const excludes = [];
  if (glob === undefined || glob === null) return { includes, excludes };
  const list = Array.isArray(glob) ? glob : [glob];
  for (const entry of list) {
    if (typeof entry !== 'string') return { includes, excludes, error: `invalid glob ${String(entry)}` };
    let text = entry.trim();
    if (text.length === 0) continue;
    let negated = false;
    if (text.startsWith('!')) {
      negated = true;
      text = text.slice(1);
    }
    if (text.length === 0) return { includes, excludes, error: `invalid glob ${entry}` };
    const normalized = text.startsWith('./') ? text.slice(2) : text;
    const pattern = normalized.includes('/') ? normalized : `**/${normalized}`;
    let matcher;
    try {
      matcher = compileGlobMatcher(pattern);
    } catch {
      return { includes, excludes, error: `invalid glob ${entry}` };
    }
    (negated ? excludes : includes).push(matcher);
  }
  return { includes, excludes };
}

/** Whether a repository-relative path passes the `glob` include/exclude filters. */
function globAllowsPath(globs, rel) {
  if (globs.includes.length > 0 && !globs.includes.some(matcher => matcher.test(rel))) return false;
  if (globs.excludes.some(matcher => matcher.test(rel))) return false;
  return true;
}

/** The inline Rust-regex flags at the head of a pattern that JS `RegExp` also understands. */
const GREP_INLINE_FLAGS = /^\(\?([ims]+)\)/;

/**
 * Compile `pattern` for per-line matching, lifting a leading `(?i)` / `(?m)` / `(?s)` /
 * `(?ims)` group into the JS `RegExp` flags (JS has no inline flag syntax).
 *
 * @param {string} pattern
 * @returns {{ regex?: RegExp, error?: string }}
 */
function compileGrepPattern(pattern) {
  let flags = '';
  let source = pattern;
  // A Rust pattern may chain several leading flag groups — `(?i)(?m)^modified` — so every
  // group at the head is lifted, not just the first one.
  let inline = GREP_INLINE_FLAGS.exec(source);
  while (inline !== null) {
    for (const flag of inline[1] ?? '') if (!flags.includes(flag)) flags += flag;
    source = source.slice(inline[0].length);
    inline = GREP_INLINE_FLAGS.exec(source);
  }
  try {
    return { regex: new RegExp(source, flags) };
  } catch (error) {
    return { error: `invalid regular expression: ${pattern}: ${error.message}` };
  }
}

/**
 * Regex line matching inside a `worker_threads` worker (`grep-worker.js`).
 *
 * A pattern such as `(a+)+$` makes a single `RegExp.test` run for seconds or longer, and a
 * synchronous test on the workspace thread freezes the host's event loop for that whole time
 * — no render, no abort, no other tool call. Matching in a worker keeps the loop free, and
 * both the caller's `AbortSignal` and the search deadline ({@link GREP_SEARCH_TIMEOUT_MS})
 * terminate the thread immediately, which kills the regex in flight.
 *
 * One matcher (and one worker, spawned lazily on the first batch so a search with no
 * candidates pays nothing) belongs to one `grep` call, and {@link dispose} always runs in the
 * caller's `finally`: no worker thread and no event-loop reference outlives the search.
 */
class GrepLineMatcher {
  /**
   * @param {string} source `RegExp.source` of the compiled grep pattern.
   * @param {string} flags `RegExp.flags` of the compiled grep pattern.
   * @param {{ signal?: AbortSignal, timeoutMs?: number }} [options]
   */
  constructor(source, flags, options = {}) {
    this.source = source;
    this.flags = flags;
    this.signal = options.signal;
    this.timeoutMs = Number.isFinite(options.timeoutMs)
      ? Math.max(1, Math.trunc(options.timeoutMs))
      : GREP_SEARCH_TIMEOUT_MS;
    this.nextId = 1;
    /** @type {Map<number, (outcome: { matches?: number[], cancelled?: boolean, timedOut?: boolean, error?: string }) => void>} */
    this.pending = new Map();
    /** `'cancelled'`, `'timeout'` or `'error'` once the matcher stopped; undefined while healthy. */
    this.stopReason = undefined;
    this.stopDetail = undefined;
    this.worker = undefined;
    this.disposed = false;
    this.onAbort = () => this.stop('cancelled');
    this.timer = setTimeout(() => this.stop('timeout'), this.timeoutMs);
    if (this.signal !== undefined && typeof this.signal.addEventListener === 'function') {
      if (this.signal.aborted) this.stop('cancelled');
      else this.signal.addEventListener('abort', this.onAbort, { once: true });
    }
  }

  /** The outcome every caller sees once the matcher stopped. */
  stoppedOutcome() {
    if (this.stopReason === 'cancelled') return { cancelled: true };
    if (this.stopReason === 'timeout') return { timedOut: true };
    return { error: this.stopDetail ?? 'grep worker stopped' };
  }

  /** Spawn the worker on first use: a search with no candidate files never pays for a thread. */
  ensureWorker() {
    if (this.worker !== undefined) return this.worker;
    // `execArgv: []`: the worker is a plain module URL, so none of the host process's flags
    // apply to it. Inheriting them (the default) broke startup under a host launched with
    // `--input-type=module` or an `--import` preload meant for the parent's entry point.
    const worker = new Worker(new URL('./grep-worker.js', import.meta.url), { execArgv: [] });
    worker.on('message', (message) => {
      const settle = this.pending.get(message?.id);
      if (settle === undefined) return;
      this.pending.delete(message.id);
      if (typeof message?.error === 'string') settle({ error: message.error });
      else settle({ matches: Array.isArray(message?.matches) ? message.matches : [] });
    });
    worker.on('error', (error) => this.stop('error', error instanceof Error ? error.message : String(error)));
    worker.on('exit', () => {
      // An exit this matcher did not ask for (a crash inside the worker) settles whoever was
      // waiting rather than hanging the search until the deadline.
      if (this.worker === worker) {
        this.worker = undefined;
        grepWorkersAlive -= 1;
      }
      if (this.pending.size > 0) this.stop('error', 'grep worker exited before answering');
    });
    grepWorkersSpawned += 1;
    grepWorkersAlive += 1;
    this.worker = worker;
    return worker;
  }

  /**
   * Stop matching: terminate the worker thread at once and settle every pending batch with the
   * reason. Idempotent, so `dispose` after a stop is a no-op.
   */
  stop(reason, detail = undefined) {
    if (this.stopReason !== undefined) return;
    this.stopReason = reason;
    this.stopDetail = detail;
    const worker = this.worker;
    this.worker = undefined;
    if (worker !== undefined) {
      grepWorkersAlive -= 1;
      try {
        worker.removeAllListeners();
        const done = worker.terminate();
        if (done !== undefined && typeof done.catch === 'function') done.catch(() => {});
      } catch {
        /* an already-dead worker has nothing to terminate */
      }
    }
    const outcome = this.stoppedOutcome();
    for (const settle of [...this.pending.values()]) settle(outcome);
    this.pending.clear();
  }

  /**
   * Test `lines` against the pattern in the worker.
   *
   * @param {string[]} lines
   * @returns {Promise<{ matches?: number[], cancelled?: boolean, timedOut?: boolean, error?: string }>}
   */
  async matchLines(lines) {
    if (this.stopReason !== undefined) return this.stoppedOutcome();
    const worker = this.ensureWorker();
    const id = this.nextId;
    this.nextId += 1;
    const batch = new Promise((resolve) => {
      this.pending.set(id, resolve);
    });
    try {
      worker.postMessage({ id, source: this.source, flags: this.flags, lines });
    } catch (error) {
      this.pending.delete(id);
      return { error: error instanceof Error ? error.message : String(error) };
    }
    return batch;
  }

  /** Kill the worker and release the deadline timer: always called in the caller's `finally`. */
  async dispose() {
    if (this.disposed) return;
    this.disposed = true;
    clearTimeout(this.timer);
    if (this.signal !== undefined && typeof this.signal.removeEventListener === 'function') {
      this.signal.removeEventListener('abort', this.onAbort);
    }
    this.pending.clear();
    const worker = this.worker;
    this.worker = undefined;
    if (worker === undefined) return;
    grepWorkersAlive -= 1;
    try {
      worker.removeAllListeners();
      await worker.terminate();
    } catch {
      /* terminate races with an already-exited worker */
    }
  }
}

/**
 * Parse one `.ignore` file into ordered rules anchored at `base` (the repository-relative
 * directory holding it). Implements the gitignore syntax: `#` comments, `!` negation,
 * a trailing `/` for directories only, a leading (or interior) `/` anchoring the pattern,
 * and the `*` / `**` / `?` / `[...]` glob atoms.
 *
 * @param {string} text
 * @param {string} base
 * @returns {Array<{ base: string, negated: boolean, dirOnly: boolean, matcher: { test: (subject: string) => boolean } }>}
 */
function parseIgnoreRules(text, base) {
  const rules = [];
  for (const rawLine of String(text ?? '').split('\n')) {
    let line = rawLine.replace(/\r$/, '');
    if (line.length === 0 || line.startsWith('#')) continue;
    // An oversized line (a corrupt or hostile ignore file) is skipped instead of compiled —
    // the line cap keeps one rule from building a giant matcher for every walk.
    if (line.length > GLOB_MAX_PATTERN_CHARS) continue;
    line = line.replace(/(?<!\\)[ \t]+$/, '');
    if (line.length === 0) continue;
    let negated = false;
    if (line.startsWith('!')) {
      negated = true;
      line = line.slice(1);
    }
    let dirOnly = false;
    if (line.endsWith('/')) {
      dirOnly = true;
      line = line.slice(0, -1);
    }
    if (line.length === 0) continue;
    let anchored = false;
    if (line.startsWith('/')) {
      anchored = true;
      line = line.slice(1);
    } else if (line.includes('/')) {
      anchored = true;
    }
    if (line.length === 0) continue;
    let matcher;
    try {
      matcher = compileGlobMatcher(anchored ? line : `**/${line}`);
    } catch {
      continue;
    }
    rules.push({ base, negated, dirOnly, matcher });
  }
  return rules;
}

/** Whether the active ignore rules (deepest file last) exclude `rel`. */
function isIgnoredByRules(rules, rel, isDir) {
  let ignored = false;
  for (const rule of rules) {
    if (rule.dirOnly && !isDir) continue;
    let subject = rel;
    if (rule.base.length > 0) {
      if (!rel.startsWith(`${rule.base}/`)) continue;
      subject = rel.slice(rule.base.length + 1);
    }
    if (rule.matcher.test(subject)) ignored = !rule.negated;
  }
  return ignored;
}

/**
 * Whether any of `rules` (the `!` negations of an overlay-written `.gitignore`) un-ignores
 * the file `rel`.
 *
 * `git check-ignore` only reads the repository's own ignore files, so a negation the
 * overlay added to the upper layer is invisible to it: a file the overlay explicitly
 * un-ignored is kept out of the ignore query instead of being hidden again by the
 * repository's own rule.
 */
function matchesNegatedRule(rules, rel) {
  for (const rule of rules) {
    if (rule.dirOnly) continue;
    let subject = rel;
    if (rule.base.length > 0) {
      if (!rel.startsWith(`${rule.base}/`)) continue;
      subject = rel.slice(rule.base.length + 1);
    }
    if (rule.matcher.test(subject)) return true;
  }
  return false;
}

/** Read `name` from an overlay directory view: the upper copy shadows the repository's. */
async function readOverlayTextFile(upperDir, lowerDir, name) {
  const upperPath = path.join(upperDir, name);
  const upperStat = await lstatOrUndefined(upperPath);
  if (upperStat !== undefined) {
    if (!upperStat.isFile()) return undefined;
    return fsp.readFile(upperPath, 'utf8').catch(() => undefined);
  }
  const lowerPath = path.join(lowerDir, name);
  const lowerStat = await lstatOrUndefined(lowerPath);
  if (lowerStat?.isFile() !== true) return undefined;
  return fsp.readFile(lowerPath, 'utf8').catch(() => undefined);
}

/** What a directory entry is, from its `lstat`: a symlink is never a file or a directory. */
function entryKindOf(stat) {
  if (stat.isSymbolicLink()) return 'symlink';
  if (stat.isDirectory()) return 'dir';
  if (stat.isFile()) return 'file';
  return 'other';
}

/**
 * The kind of entry a path names right now: {@link entryKindOf}'s vocabulary plus `absent`
 * for a path that does not exist. What ancestor snapshots record and revalidate (re-audit
 * H07).
 * @param {string} target
 * @returns {Promise<'absent' | 'dir' | 'file' | 'symlink' | 'other'>}
 */
async function entryKindAt(target) {
  const stat = await lstatOrUndefined(target);
  return stat === undefined ? 'absent' : entryKindOf(stat);
}

/** How an entry kind reads in a conflict reason. */
const ENTRY_KIND_LABEL = {
  absent: 'absent',
  dir: 'a directory',
  file: 'a regular file',
  symlink: 'a symlink',
  other: 'a special file',
};

/**
 * The directory entries the overlay's live view shows for `relative`, and whether the
 * directory is opaque — the upper layer shows no lower entry beneath it.
 *
 * The entries are the repository's with the upper layer's creations/modifications shadowing
 * them, minus whiteouts (char devices and `.wh.<name>` markers), minus the whole lower
 * layer under an opaque upper directory. Symlinks are reported as `symlink` so a walk never
 * follows one.
 *
 * `inheritedOpaque` carries an opaque ancestor down the walk: once an upper directory is
 * opaque, no lower entry beneath it is visible at *any* depth, so a nested ordinary upper
 * directory (`rm -rf d && mkdir -p d/sub && touch d/sub/new`) must not merge the lower
 * `d/sub` back in — `read('d/sub/old')` used to return a file the shell and the change set
 * both reported deleted (re-audit M08).
 *
 * @param {{ repoRoot: string, upper: string }} workspace workspace or `{ repoRoot, upper }` pair
 * @param {string} relative repository-relative directory ('' for the repository root)
 * @param {boolean} [inheritedOpaque] an ancestor in the upper layer is opaque
 * @returns {Promise<{ entries: Map<string, { kind: string, absolute: string }>, opaque: boolean }>}
 */
async function readEffectiveDirectoryView(workspace, relative, inheritedOpaque = false) {
  const entries = new Map();
  const lowerDir = relative.length === 0 ? workspace.repoRoot : path.join(workspace.repoRoot, relative);
  const upperDir = relative.length === 0 ? workspace.upper : path.join(workspace.upper, relative);
  const deleted = new Set();
  let opaque = inheritedOpaque;
  const upperStat = await lstatOrUndefined(upperDir);
  if (upperStat?.isDirectory() === true) {
    const names = await fsp.readdir(upperDir).catch(() => []);
    for (const name of names) {
      const upperPath = path.join(upperDir, name);
      const stat = await lstatOrUndefined(upperPath);
      if (stat === undefined) continue;
      if (stat.isCharacterDevice()) {
        deleted.add(name);
        continue;
      }
      if (name === '.wh..wh..opq') {
        opaque = true;
        continue;
      }
      if (name.startsWith('.wh.')) {
        deleted.add(name.slice(4));
        continue;
      }
      entries.set(name, { kind: entryKindOf(stat), absolute: upperPath });
    }
    if (!opaque) opaque = await isOverlayOpaqueDirectory(upperDir);
  }
  const lowerStat = await lstatOrUndefined(lowerDir);
  if (lowerStat?.isDirectory() === true && !opaque) {
    const names = await fsp.readdir(lowerDir).catch(() => []);
    for (const name of names) {
      if (entries.has(name) || deleted.has(name)) continue;
      const lowerPath = path.join(lowerDir, name);
      const stat = await lstatOrUndefined(lowerPath);
      if (stat === undefined) continue;
      entries.set(name, { kind: entryKindOf(stat), absolute: lowerPath });
    }
  }
  return { entries, opaque };
}

/**
 * The overlay's live view of one repository-relative path — the single merged-view
 * resolver every reader goes through (`read`, `grep`, image pins, `view_image`).
 *
 * Each segment is looked up in {@link readEffectiveDirectoryView}, so an upper entry
 * shadows the repository's copy, a char-device whiteout or a `.wh.<name>` marker deletes the
 * lower entry (even a whole directory the overlay recreated empty, which marks itself
 * opaque), and an opaque upper directory drops every lower entry beneath it — at every
 * depth, however deep the upper copy reaches (re-audit M08). A non-final segment that is not
 * a directory in the merged view ends the walk: an upper file or symlink named `X` shadows
 * the repository's `X/`, so nothing exists beneath it.
 *
 * Symlinks are reported as `kind: 'symlink'` and never followed here — callers canonicalize
 * the path first, so a link that leaves the repository was already refused or authorized.
 *
 * @param {{ repoRoot: string, upper: string }} workspace workspace or `{ repoRoot, upper }` pair
 * @param {string} relative repository-relative path (`''` is the repository root)
 * @returns {Promise<{ kind: string, absolute: string } | undefined>} `undefined` when the
 *   merged view does not show the path at all
 */
export async function resolveEffectiveEntry(workspace, relative) {
  const trimmed = String(relative ?? '').replace(/^\.\/+/, '').replace(/\/+$/, '');
  if (trimmed.length === 0) return { kind: 'dir', absolute: workspace.repoRoot };
  const segments = trimmed.split('/').filter(segment => segment.length > 0);
  let walked = '';
  let entry = { kind: 'dir', absolute: workspace.repoRoot };
  /** Whether an ancestor of this level is opaque: no lower entry is visible any more. */
  let opaque = false;
  for (let index = 0; index < segments.length; index += 1) {
    const segment = segments[index] ?? '';
    const view = await readEffectiveDirectoryView(workspace, walked, opaque);
    opaque = view.opaque;
    const found = view.entries.get(segment);
    if (found === undefined) return undefined;
    if (index < segments.length - 1 && found.kind !== 'dir') return undefined;
    entry = found;
    walked = walked.length === 0 ? segment : `${walked}/${segment}`;
  }
  return entry;
}

/** How an obstructing ancestor reads in a tool error. */
const ANCESTOR_KIND_LABEL = {
  file: 'a regular file',
  symlink: 'a symlink',
  other: 'a special file',
};

/**
 * The first proper ancestor of `relative` that the overlay's merged view shows as something
 * other than a directory — a regular file, a symlink or a special file — or `undefined` when
 * every ancestor is a directory or absent.
 *
 * Creating the upper directories for a nested path (`write('f/child')`) would otherwise
 * convert a merged-view file `f` into a directory: the upper `f/` shadows the repository's
 * file `f`, and `applyToRepo` deletes that file to make room for the directory, so its bytes
 * are gone from the overlay and the repository alike (review F01). Converting is only allowed
 * after the file was removed explicitly, which the merged view then shows as absent (or as an
 * upper directory the worker itself created).
 *
 * @param {{ repoRoot: string, upper: string }} workspace workspace or `{ repoRoot, upper }` pair
 * @param {string} relative repository-relative path
 * @returns {Promise<{ relative: string, kind: string } | undefined>}
 */
export async function ancestorObstruction(workspace, relative) {
  const trimmed = String(relative ?? '').replace(/^\.\/+/, '').replace(/\/+$/, '');
  const segments = trimmed.split('/').filter(segment => segment.length > 0);
  if (segments.length <= 1) return undefined;
  let walked = '';
  /** Whether an ancestor of this level is opaque: no lower entry is visible any more. */
  let opaque = false;
  for (let index = 0; index < segments.length - 1; index += 1) {
    const segment = segments[index] ?? '';
    const view = await readEffectiveDirectoryView(workspace, walked, opaque);
    opaque = view.opaque;
    walked = walked.length === 0 ? segment : `${walked}/${segment}`;
    const entry = view.entries.get(segment);
    // Absent, or a directory: nothing on disk would be replaced by creating beneath it.
    if (entry === undefined || entry.kind === 'dir') continue;
    return { relative: walked, kind: entry.kind };
  }
  return undefined;
}

/**
 * Whether a proper ancestor of `relative` is an opaque upper directory, i.e. whether the
 * lower layer is already hidden at the level `relative` sits on (re-audit M08).
 *
 * A walk that starts part-way down the repository (`grep` rooted at `d/sub`) cannot learn
 * this from the level it starts at: the opacity lives on `d`, and without carrying it in the
 * lower `d/sub` would be merged back in and a deleted file would be reported again.
 *
 * @param {{ repoRoot: string, upper: string }} workspace workspace or `{ repoRoot, upper }` pair
 * @param {string} relative repository-relative path
 * @returns {Promise<boolean>}
 */
export async function upperAncestorOpaque(workspace, relative) {
  const segments = String(relative ?? '').split('/').filter(segment => segment.length > 0);
  let walked = '';
  let opaque = false;
  for (let index = 0; index < segments.length - 1; index += 1) {
    const segment = segments[index] ?? '';
    walked = walked.length === 0 ? segment : `${walked}/${segment}`;
    const view = await readEffectiveDirectoryView(workspace, walked, opaque);
    opaque = view.opaque;
  }
  return opaque;
}

/**
 * Which of `relPaths` git ignores, from one batched `git check-ignore`.
 *
 * Default (index-aware) mode: a tracked file stays in the change set even when a
 * `.gitignore` pattern matches it. The user's global excludes file is disabled
 * (`core.excludesFile=/dev/null`), so only the repository's own rules apply —
 * `.gitignore` files and `.git/info/exclude` — mirroring flare-code's
 * `load_repo_gitignores` (`.git_ignore(true)`, `.git_exclude(true)`,
 * `.git_global(false)`).
 *
 * Resolves `undefined` when git cannot answer (not a git repository, git missing,
 * timed out) so the caller can fall back to the always-ignored directory names.
 *
 * `noIndex` asks `check-ignore` about the patterns only (`--no-index`), so a
 * tracked-but-ignored file is still reported ignored — what `grep` wants, since a content
 * search follows the ignore rules rather than the index. The change set keeps the default
 * index-aware answer, where a tracked file stays in the diff.
 */
function gitIgnoredRelPaths(repoRoot, relPaths, { noIndex = false } = {}) {
  if (relPaths.length === 0) return Promise.resolve(new Set());
  return new Promise((resolve) => {
    // A path handed to git as a pathspec that STARTS with `:` is pathspec magic, not a
    // filename: `:!x/a.txt` reads as an exclude pathspec (fatal for `check-ignore`) and
    // `:/y` as "y from the repository root", so a real file of that name would get an error
    // or a wrong ignore verdict. Prefixing every path with `./` makes it a plain pathspec
    // again; git echoes the paths it was handed, so each one maps back to the
    // repository-relative path it came from.
    const requested = relPaths.map(rel => ({ sent: `./${rel}`, rel }));
    const bySpec = new Map(requested.map(entry => [entry.sent, entry.rel]));
    let child;
    try {
      // Ignore any repository the host process may have pinned through the environment
      // (a dsh spawned from a git hook, say) so the answer describes `repoRoot`.
      // `GIT_CONFIG*` is stripped as well: `GIT_CONFIG_PARAMETERS` and friends could
      // re-enable the repository's `core.fsmonitor` (or point git at another config file)
      // behind the `-c` overrides below, and a `core.fsmonitor` command runs code from
      // the repository being inspected. The scrub is inline (this file must not import
      // from `src/`: the plugin is shipped standalone).
      const env = { ...process.env };
      for (const key of Object.keys(env)) {
        if (key === 'GIT_DIR' || key === 'GIT_WORK_TREE' || key === 'GIT_INDEX_FILE'
          || key === 'GIT_COMMON_DIR' || key === 'GIT_OBJECT_DIRECTORY' || key.startsWith('GIT_CONFIG')) {
          delete env[key];
        }
      }
      // A `refs/replace/*` ref rewrites object lookups, so a replace ref on a tree or blob
      // would answer about a different object than the one named here.
      env.GIT_NO_REPLACE_OBJECTS = '1';
      child = spawn('git', [
        '-c', 'core.excludesFile=/dev/null',
        // `check-ignore` reads the index, and reading the index runs `core.fsmonitor`,
        // which is a command taken from the repository's own config: a `.git/config`
        // written by an agent or an external tool could therefore execute arbitrary code
        // on the first diff, not just one that arrives fully formed from a clone.
        // `core.hooksPath=/dev/null` is belt-and-braces for the same class of
        // repository-configured commands (`core.fsmonitor` need not come from a hook).
        '-c', 'core.fsmonitor=false',
        '-c', 'core.hooksPath=/dev/null',
        'check-ignore', ...(noIndex ? ['--no-index'] : []), '-z', '--stdin',
      ], {
        cwd: repoRoot,
        env,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch {
      resolve(undefined);
      return;
    }
    let settled = false;
    let timer;
    const settle = (value) => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      resolve(value);
    };
    timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch { /* already gone */ }
      settle(undefined);
    }, CHECK_IGNORE_TIMEOUT_MS);
    const chunks = [];
    child.stdout.on('data', chunk => chunks.push(chunk));
    child.stderr.on('data', () => {});
    child.on('error', () => settle(undefined));
    child.on('close', (code) => {
      // check-ignore exits 0 when something matched, 1 when nothing did, 128 on error.
      if (code !== 0 && code !== 1) {
        settle(undefined);
        return;
      }
      const ignored = new Set();
      for (const entry of Buffer.concat(chunks).toString('utf8').split('\0')) {
        if (entry.length === 0) continue;
        // The verbatim echo maps back to the path that went in; a git that normalises the
        // echo (or drops the prefix it echoed) still resolves by stripping a leading `./`.
        ignored.add(bySpec.get(entry) ?? (entry.startsWith('./') ? entry.slice('./'.length) : entry));
      }
      settle(ignored);
    });
    child.stdin.on('error', () => { /* child exited before reading stdin */ });
    child.stdin.end(`${requested.map(entry => entry.sent).join('\0')}\0`);
  });
}

function normalizeRel(rel, repoRoot) {
  const raw = String(rel ?? '').trim();
  if (raw.length === 0) throw new Error('path must not be empty');
  const absolute = path.isAbsolute(raw) ? raw : path.resolve(repoRoot, raw);
  const relative = path.relative(repoRoot, absolute);
  if (relative === '' || relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new Error(`path escapes repository: ${raw}`);
  }
  const normalized = relative.replace(/\\/g, '/');
  if (hasGitComponent(normalized)) throw new Error(`refusing to touch files inside .git/ internals: ${raw}`);
  return { absolute, relative: normalized };
}

async function lstatOrUndefined(target) {
  try {
    return await fsp.lstat(target);
  } catch {
    return undefined;
  }
}

/** SHA-256 hex digest of a buffer (the digest a base record and a deletion scope store). */
function sha256Hex(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

async function isOverlayOpaqueDirectory(dir) {
  // overlayfs on recent kernels may use trusted.overlay.opaque or user.overlay.opaque.
  // Reading extended attributes without a dependency: parse `getfattr` when present.
  try {
    const { execFile } = await import('node:child_process');
    const out = await new Promise((resolve) => {
      execFile('getfattr', ['-n', 'trusted.overlay.opaque', '--only-values', dir], (error, stdout) => {
        if (!error && stdout.trim() === 'y') return resolve(true);
        execFile('getfattr', ['-n', 'user.overlay.opaque', '--only-values', dir], (error2, stdout2) => {
          resolve(!error2 && stdout2.trim() === 'y');
        });
      });
    });
    return out;
  } catch {
    return false;
  }
}

/**
 * Whether an upper-layer directory is opaque: the overlay shows no lower entry beneath it.
 *
 * Overlayfs records that state as an xattr (`trusted.overlay.opaque` / `user.overlay.opaque`),
 * and an overlay materialised by hand names the same state with a `.wh..wh..opq` marker
 * inside the upper directory. `rm -rf d && mkdir d` is what produces it in a worker.
 */
async function isOpaqueUpperDirectory(dir) {
  const names = await fsp.readdir(dir).catch(() => []);
  if (names.includes('.wh..wh..opq')) return true;
  return isOverlayOpaqueDirectory(dir);
}

/**
 * Mark an upper-layer directory opaque: the overlay shows no lower entry beneath it.
 *
 * `rm -rf d` leaves a whiteout standing for `d`; when the worker then writes `d/fresh`, the
 * whiteout is cleared and `d` is created straight in the upper layer. The whiteout that used
 * to hide the lower tree is gone with it, so the lower `d/old` would reappear beneath the
 * recreated `d` — the kernel's own answer is an opaque directory (re-audit M07/M08).
 * Overlayfs reads that state from the attribute (`user.overlay.opaque=y`, the one a
 * `userxattr` mount sets itself); a hand-made overlay names the same state with a
 * `.wh..wh..opq` marker inside the directory, which every merged-view reader here reads.
 */
async function markUpperDirectoryOpaque(dir) {
  try {
    const { execFile } = await import('node:child_process');
    await new Promise((resolve) => {
      execFile('setfattr', ['-n', 'user.overlay.opaque', '-v', 'y', dir], () => resolve(undefined));
    });
  } catch {
    /* a host without setfattr still gets the marker the readers here understand */
  }
  await fsp.writeFile(path.join(dir, '.wh..wh..opq'), '').catch(() => {});
}

/**
 * The deletion marker standing at `upperParent/name` in the upper layer, if any.
 *
 * A removed path is recorded either as an overlayfs whiteout — a `0/0` character device at
 * the path itself — or as a `.wh.<name>` marker beside it, the form a hand-made overlay uses
 * (re-audit M07).
 *
 * @param {string} upperParent upper-layer directory that would hold the entry
 * @param {string} name entry name inside it
 * @returns {Promise<{ markerPath: string, kind: 'device' | 'marker' } | undefined>}
 */
async function upperDeletionMarker(upperParent, name) {
  const entryPath = path.join(upperParent, name);
  const stat = await lstatOrUndefined(entryPath);
  if (stat?.isCharacterDevice() === true) return { markerPath: entryPath, kind: 'device' };
  const markerPath = path.join(upperParent, `.wh.${name}`);
  const marker = await lstatOrUndefined(markerPath);
  if (marker !== undefined && marker.isDirectory() !== true) return { markerPath, kind: 'marker' };
  return undefined;
}

/**
 * Visit every lower-layer entry hidden beneath an opaque upper directory.
 *
 * An opaque upper directory shows no lower entry beneath it, so a lower entry the upper
 * layer does not re-create is hidden — and when the upper layer re-created a *directory* of
 * the same name, the opaque ancestor still hides that lower tree, so the walk continues
 * inside it. Both readers of this state go through here: `changedFiles()` reports the hidden
 * entries as deletions of the change set (what the sibling merge applies), and
 * `applyToRepo()` removes them from the repository (including the ignored paths the change
 * set leaves out), so the two paths cannot drift apart (review F05).
 *
 * @param {string} upperDir upper-layer directory that is opaque
 * @param {string} lowerDir repository directory it shadows
 * @param {string} relDir repository-relative path of both directories
 * @param {(entry: { rel: string, lowerPath: string, lowerStat: import('node:fs').Stats }) => Promise<void>} visit
 * @returns {Promise<void>}
 */
async function forEachOpaqueHiddenEntry(upperDir, lowerDir, relDir, visit) {
  const present = new Set(
    (await fsp.readdir(upperDir).catch(() => [])).filter(name => !name.startsWith('.wh.')),
  );
  for (const name of await fsp.readdir(lowerDir).catch(() => [])) {
    const rel = relDir.length > 0 ? `${relDir}/${name}` : name;
    const lowerPath = path.join(lowerDir, name);
    const lowerStat = await lstatOrUndefined(lowerPath);
    if (lowerStat === undefined) continue;
    if (present.has(name)) {
      const upperPath = path.join(upperDir, name);
      const upperStat = await lstatOrUndefined(upperPath);
      if (upperStat?.isDirectory() === true && lowerStat.isDirectory()) {
        await forEachOpaqueHiddenEntry(upperPath, lowerPath, rel, visit);
      }
      continue;
    }
    await visit({ rel, lowerPath, lowerStat });
  }
}

/**
 * What a deletion scope records for one repository entry: its kind, a digest of its
 * content (the sha256 of a regular file's bytes, a symlink's target text, nothing for
 * anything else), and — for an always-ignored directory tree — that it was recorded whole
 * (Round-3 R14).
 *
 * @param {string} absPath
 * @param {import('node:fs').Stats} stat
 * @returns {Promise<string | undefined>}
 */
async function deletionEntryDigest(absPath, stat) {
  if (stat.isFile()) {
    const bytes = await fsp.readFile(absPath).catch(() => undefined);
    return bytes === undefined ? undefined : createHash('sha256').update(bytes).digest('hex');
  }
  if (stat.isSymbolicLink()) return fsp.readlink(absPath).catch(() => undefined);
  return '';
}

/**
 * The deletion scope of the repository tree at `rel`: every entry beneath, and including,
 * it — `rel → { kind, digest, ignoredTree? }` (Round-3 R14).
 *
 * An always-ignored directory tree (`node_modules`, `target`, `.git`, …) is recorded as
 * one coarse entry instead of being hashed: those trees never take part in the change set,
 * and hashing a dependency tree on every `rm -rf` would cost more than the removal it
 * guards.
 *
 * Every entry also carries the content a later edit is diffed against (v0.6.4 H10): a
 * regular file's bytes and permission bits, a symlink's target text and a directory's mode.
 * A base sampled from a covering scope then never comes from a live repository an editor
 * has since changed.
 *
 * @param {string} repoRoot
 * @param {string} rel repository-relative path the overlay removed or re-created
 * @returns {Promise<Map<string, { kind: string, digest: string | undefined, mode?: number, bytes?: Buffer, linkTarget?: string, ignoredTree?: boolean, unreadable?: boolean }>>}
 */
/**
 * Per-directory budgets for snapshotting a non-`.git` always-ignored tree (v0.6.5 N07/N20).
 *
 * A small `target/` or `node_modules/` is enumerated exactly, so every file inside it gets a
 * real pre-command digest: an existing ignored build output the worker rebuilds keeps its
 * base and lands with no false conflict (v0.6.5 N20), while an editor edit under the tree is
 * still caught accurately. A tree past the budget falls back to one coarse marker, keeping a
 * giant dependency tree cheap (Round-5 U23) — and a coarse subtree's descendants are then
 * `kind: 'unknown'` rather than assumed absent (v0.6.5 N07).
 */
const IGNORED_DIR_SNAPSHOT_MAX_ENTRIES = 256
const IGNORED_DIR_SNAPSHOT_MAX_BYTES = 16 * 1024 * 1024

/**
 * Enumerate one always-ignored directory's descendants under a bounded budget.
 *
 * Entries use the shape {@link collectDeletionScope} produces (kind, digest, mode, link
 * target; file bytes only when `keepBytes`). The result is `'complete'` only when every
 * descendant was read within the entry and byte budgets and no directory failed to list; an
 * `'over-budget'` or `'unreadable'` result tells the caller to discard the partial map and
 * record the directory itself coarse instead.
 *
 * @param {string} relRoot repository-relative path of the ignored directory
 * @param {string} absRoot its absolute path
 * @param {() => boolean} stopped cancellation check (abort signal / snapshot deadline)
 * @param {boolean} keepBytes whether regular files keep their bytes
 * @returns {Promise<{ entries: Map<string, { kind: string, digest: string | undefined, mode: number | undefined, bytes?: Buffer, linkTarget?: string }>, status: 'complete' | 'over-budget' | 'unreadable' }>}
 */
async function snapshotIgnoredDirectoryChildren(relRoot, absRoot, stopped, keepBytes) {
  const entries = new Map()
  let count = 0
  let hashedBytes = 0
  let overBudget = false
  let unreadable = false
  const walk = async (relPath, absPath) => {
    if (stopped() || overBudget || unreadable) return
    let children
    try {
      children = await fsp.readdir(absPath)
    } catch {
      unreadable = true
      return
    }
    for (const child of children) {
      if (stopped() || overBudget || unreadable) return
      count += 1
      if (count > IGNORED_DIR_SNAPSHOT_MAX_ENTRIES) {
        overBudget = true
        return
      }
      const childRel = `${relPath}/${child}`
      const childAbs = path.join(absPath, child)
      const stat = await lstatOrUndefined(childAbs)
      if (stat === undefined) {
        unreadable = true
        return
      }
      const kind = entryKindOf(stat)
      const mode = stat.mode & 0o777
      if (kind === 'dir') {
        entries.set(childRel, { kind: 'dir', digest: '', mode })
        await walk(childRel, childAbs)
        continue
      }
      if (kind === 'symlink') {
        const linkTarget = await fsp.readlink(childAbs).catch(() => undefined)
        entries.set(childRel, { kind: 'symlink', digest: linkTarget, mode, ...(linkTarget === undefined ? {} : { linkTarget }) })
        continue
      }
      if (kind === 'file') {
        if (hashedBytes + stat.size > IGNORED_DIR_SNAPSHOT_MAX_BYTES) {
          // One oversized file (a 17 MiB `target/big` beside ordinary build outputs) must
          // not discard the whole directory's snapshot (v0.6.6 A08): its content is left
          // unhashed (digest undefined, so any edit to it is still fail-closed), while its
          // mode is kept and its normal siblings keep their full digests. Only the entry
          // count pushes a directory coarse.
          entries.set(childRel, { kind: 'file', digest: undefined, mode })
          continue
        }
        const read = await readFileForSnapshot(childAbs, stat.size, stopped, keepBytes)
        if (read === undefined) return
        if (read.digest === undefined) {
          unreadable = true
          return
        }
        hashedBytes += stat.size
        entries.set(childRel, { kind: 'file', digest: read.digest, mode, ...(read.bytes === undefined ? {} : { bytes: read.bytes }) })
        continue
      }
      entries.set(childRel, { kind, digest: '', mode })
    }
  }
  await walk(relRoot, absRoot)
  return { entries, status: unreadable ? 'unreadable' : overBudget ? 'over-budget' : 'complete' }
}

async function collectDeletionScope(repoRoot, rel) {
  const scope = new Map();
  const walk = async (relPath, absPath) => {
    const stat = await lstatOrUndefined(absPath);
    if (stat === undefined) return;
    const kind = entryKindOf(stat);
    const mode = stat.mode & 0o777;
    if (kind !== 'dir') {
      const bytes = kind === 'file' ? await fsp.readFile(absPath).catch(() => undefined) : undefined;
      const linkTarget = kind === 'symlink' ? await fsp.readlink(absPath).catch(() => undefined) : undefined;
      const digest = bytes !== undefined
        ? createHash('sha256').update(bytes).digest('hex')
        : await deletionEntryDigest(absPath, stat);
      scope.set(relPath, { kind, digest, mode, ...(bytes === undefined ? {} : { bytes }), ...(linkTarget === undefined ? {} : { linkTarget }) });
      return;
    }
    const name = relPath.split('/').pop() ?? '';
    if (ALWAYS_IGNORED_DIRS.has(name)) {
      // `.git` stays coarse: its metadata has its own baseline snapshot (v0.6.5 N28). Every
      // other always-ignored tree is enumerated within the per-directory budget so its files
      // keep a real digest (v0.6.5 N07/N20); a tree past the budget stays one coarse marker.
      if (name === '.git') {
        scope.set(relPath, { kind: 'dir', digest: '', mode, ignoredTree: true });
        return;
      }
      const bounded = await snapshotIgnoredDirectoryChildren(relPath, absPath, () => false, false);
      if (bounded.status === 'complete') {
        scope.set(relPath, { kind: 'dir', digest: '', mode });
        for (const [childRel, entry] of bounded.entries) scope.set(childRel, entry);
      } else {
        scope.set(relPath, {
          kind: 'dir', digest: '', mode,
          ...(bounded.status === 'unreadable' ? { unreadable: true } : { ignoredTree: true }),
        });
      }
      return;
    }
    scope.set(relPath, { kind: 'dir', digest: '', mode });
    let children;
    try {
      children = await fsp.readdir(absPath);
    } catch {
      // An unreadable directory has no verified descendant list (v0.6.4 H11): mark it
      // rather than treating it as empty.
      scope.set(relPath, { kind: 'dir', digest: '', mode, unreadable: true });
      return;
    }
    for (const child of children) {
      await walk(`${relPath}/${child}`, path.join(absPath, child));
    }
  };
  await walk(rel, path.join(repoRoot, rel));
  return scope;
}

/**
 * Split the live repository tree at `rel` into what a captured deletion may remove and what
 * it has to keep (Round-3 R14).
 *
 * The overlay recorded the entries the repository held when it removed or re-created the
 * tree: `scope`. The editor may have added files under the re-created directory — or edited
 * one the worker deleted — since then, and those are not part of the deletion:
 *
 * - an entry the scope does not name (`added`) or whose kind or digest differs from the
 *   recorded one (`modified`) is preserved;
 * - a directory the scope names is descended into rather than listed for removal, so one
 *   late addition does not save the rest of the deleted tree, and the directory itself is
 *   pruned only once it is empty (`dirs`, deepest last);
 * - a coarse always-ignored tree is removed whole, as its content was never hashed.
 *
 * @param {Map<string, { kind: string, digest: string | undefined, mode?: number, ignoredTree?: boolean, unreadable?: boolean, unverified?: boolean }>} scope
 * @param {string} rel repository-relative path to classify
 * @param {string} absPath its absolute path in the repository
 * @returns {Promise<{
 *   removals: Array<{ rel: string, lowerPath: string, lowerStat: import('node:fs').Stats }>,
 *   dirs: Array<{ rel: string, lowerPath: string, lowerStat: import('node:fs').Stats }>,
 *   preserved: Array<{ rel: string, lowerPath: string, lowerStat: import('node:fs').Stats, reason: 'added' | 'modified' }>,
 * }>}
 */
async function classifyScopedDeletion(scope, rel, absPath) {
  const removals = [];
  const dirs = [];
  const preserved = [];
  const walk = async (relPath, path_) => {
    const stat = await lstatOrUndefined(path_);
    if (stat === undefined) return;
    const recorded = scope.get(relPath);
    if (recorded === undefined) {
      preserved.push({ rel: relPath, lowerPath: path_, lowerStat: stat, reason: 'added' });
      return;
    }
    // An entry reconciled to an earlier coarse ancestor (`unverified: true`) was never
    // enumerated by the first-seen snapshot: nothing proves the live entry is the one the
    // worker removed, so it is preserved whether it is a directory or a leaf (v0.6.5 review).
    if (recorded.unverified === true) {
      preserved.push({ rel: relPath, lowerPath: path_, lowerStat: stat, reason: 'modified' });
      return;
    }
    if (stat.isDirectory()) {
      if (recorded.kind !== 'dir') {
        preserved.push({ rel: relPath, lowerPath: path_, lowerStat: stat, reason: 'modified' });
        return;
      }
      // A coarse entry (an always-ignored tree or an unreadable directory) has no verified
      // descendant list: nothing proves the live subtree is the one the worker removed, so it
      // is preserved and reported instead of being `rm -rf`'d (v0.6.4 H11).
      if (recorded.ignoredTree === true || recorded.unreadable === true) {
        preserved.push({ rel: relPath, lowerPath: path_, lowerStat: stat, reason: 'modified' });
        return;
      }
      if (recorded.mode !== undefined && (stat.mode & 0o777) !== recorded.mode) {
        preserved.push({ rel: relPath, lowerPath: path_, lowerStat: stat, reason: 'modified' });
        return;
      }
      let children;
      try {
        children = await fsp.readdir(path_);
      } catch {
        // An unreadable live directory cannot be proven unchanged: keep it whole.
        preserved.push({ rel: relPath, lowerPath: path_, lowerStat: stat, reason: 'modified' });
        return;
      }
      dirs.push({ rel: relPath, lowerPath: path_, lowerStat: stat });
      for (const child of children) {
        await walk(`${relPath}/${child}`, path.join(path_, child));
      }
      return;
    }
    if (recorded.kind !== entryKindOf(stat) || recorded.digest === undefined
      || recorded.digest !== await deletionEntryDigest(path_, stat)
      || (recorded.mode !== undefined && (stat.mode & 0o777) !== recorded.mode)) {
      preserved.push({ rel: relPath, lowerPath: path_, lowerStat: stat, reason: 'modified' });
      return;
    }
    removals.push({ rel: relPath, lowerPath: path_, lowerStat: stat });
  };
  await walk(rel, absPath);
  return { removals, dirs, preserved };
}

/** How much of one file a snapshot reads per chunk, so an abort lands between them. */
const SNAPSHOT_CHUNK_BYTES = 1024 * 1024;

/**
 * Read one file for a repository snapshot, checking `stopped` before the read and between
 * chunks, so a huge file never keeps loading after the shell was cancelled (Round-5 U23).
 *
 * Files no larger than one chunk take the plain read; a larger one is streamed through a
 * handle, which also lets `keepBytes` be false: an ignored file contributes only its digest
 * to a deletion scope (its bytes are never used as a base, since ignored paths never enter
 * the change set), so a 128 MiB ignored binary is hashed without ever being held in RAM.
 *
 * @param {string} absPath
 * @param {number | undefined} size `lstat().size` of the entry
 * @param {() => boolean} stopped whether the snapshot has been cancelled
 * @param {boolean} keepBytes whether the caller needs the bytes, not just the digest
 * @returns {Promise<{ bytes: Buffer | undefined, digest: string | undefined } | undefined>}
 *   `undefined` when the snapshot was cancelled while reading
 */
async function readFileForSnapshot(absPath, size, stopped, keepBytes) {
  if (stopped()) return undefined;
  if (size !== undefined && size <= SNAPSHOT_CHUNK_BYTES) {
    const bytes = await fsp.readFile(absPath).catch(() => undefined);
    if (bytes === undefined) return { bytes: undefined, digest: undefined };
    const digest = createHash('sha256').update(bytes).digest('hex');
    return { bytes: keepBytes ? bytes : undefined, digest };
  }
  let handle;
  try {
    handle = await fsp.open(absPath, 'r');
  } catch {
    return { bytes: undefined, digest: undefined };
  }
  const hash = createHash('sha256');
  const chunks = [];
  let total = 0;
  try {
    const buffer = Buffer.allocUnsafe(SNAPSHOT_CHUNK_BYTES);
    for (;;) {
      if (stopped()) return undefined;
      const { bytesRead } = await handle.read(buffer, 0, SNAPSHOT_CHUNK_BYTES, null);
      if (bytesRead === 0) break;
      const chunk = buffer.subarray(0, bytesRead);
      hash.update(chunk);
      if (keepBytes) {
        chunks.push(Buffer.from(chunk));
        total += bytesRead;
      }
    }
  } catch {
    return { bytes: undefined, digest: undefined };
  } finally {
    await handle.close().catch(() => {});
  }
  return { bytes: keepBytes ? Buffer.concat(chunks, total) : undefined, digest: hash.digest('hex') };
}

/**
 * A snapshot of the repository tree as it stood before an overlay mutation ran: every
 * non-ignored entry beneath (and including) `root` keyed by its repository-relative path,
 * with the kind, permission bits, file bytes, symlink target and content digest it had
 * (Round-4 T09).
 *
 * `rm -rf d && mkdir d`, `mkdir f && echo A > f/child` and any other overlay mutation write
 * into the upper layer while an editor may be saving to the live repository. Sampling the
 * live repository after the command exits then reads the editor's save and calls it the
 * pre-mutation base, so the apply sees nothing to conflict with and overwrites it. Taking
 * this snapshot before the command starts — and never re-sampling afterwards — keeps the
 * base the worker actually worked from.
 *
 * Always-ignored trees (`node_modules`, `.git`, …) are recorded as one coarse entry instead
 * of being read: they never take part in the change set. The walk honours the caller's
 * `AbortSignal` and deadline at every entry and between read chunks (Round-5 U23): once the
 * shell is cancelled the snapshot stops and returns `undefined`, instead of hashing the rest
 * of the repository first. Gitignored files keep their digest (a deletion scope still tells
 * whether one changed) but not their bytes, which is what keeps a huge ignored binary out of
 * RAM.
 *
 * @param {string} repoRoot canonical repository root
 * @param {string} root repository-relative path to snapshot (`''` for the whole repository)
 * @param {{ signal?: AbortSignal, deadlineAt?: number }} [options] cancellation for the walk
 * @returns {Promise<Map<string, { kind: string, mode: number | undefined, bytes: Buffer | undefined, linkTarget: string | undefined, digest: string | undefined, ignoredTree?: boolean, unreadable?: boolean }> | undefined>}
 *   `undefined` when the snapshot was cancelled before it finished
 */
async function snapshotRepositoryTree(repoRoot, root = '', options = {}) {
  const { signal, deadlineAt } = options;
  const stopped = () => signal?.aborted === true || (deadlineAt !== undefined && Date.now() >= deadlineAt);
  const snapshot = new Map();
  /** Files whose bytes are read in the second pass, once the ignore rules are known. */
  const files = [];
  const walk = async (relPath, absPath) => {
    if (stopped()) return;
    const stat = await lstatOrUndefined(absPath);
    if (stat === undefined) return;
    const kind = entryKindOf(stat);
    const mode = stat.mode & 0o777;
    if (kind === 'dir') {
      const name = relPath.split('/').pop() ?? '';
      if (relPath.length > 0 && ALWAYS_IGNORED_DIRS.has(name)) {
        // `.git` is always coarse; every other always-ignored tree is enumerated within the
        // per-directory budget (v0.6.5 N07/N20), so an existing ignored build output keeps
        // its pre-command digest and a rebuild lands without a false conflict. A tree past
        // the budget stays one coarse marker (Round-5 U23), and a coarse subtree's
        // descendants are recorded `kind: 'unknown'` rather than assumed absent (N07).
        if (name === '.git') {
          snapshot.set(relPath, { kind: 'dir', mode, bytes: undefined, linkTarget: undefined, digest: '', ignoredTree: true });
          return;
        }
        const bounded = await snapshotIgnoredDirectoryChildren(relPath, absPath, stopped, false);
        if (stopped()) return;
        if (bounded.status === 'complete') {
          snapshot.set(relPath, { kind: 'dir', mode, bytes: undefined, linkTarget: undefined, digest: '' });
          for (const [childRel, entry] of bounded.entries) {
            snapshot.set(childRel, {
              kind: entry.kind,
              mode: entry.mode,
              bytes: undefined,
              linkTarget: entry.linkTarget,
              digest: entry.digest,
            });
          }
        } else {
          snapshot.set(relPath, {
            kind: 'dir', mode, bytes: undefined, linkTarget: undefined, digest: '',
            ...(bounded.status === 'unreadable' ? { unreadable: true } : { ignoredTree: true }),
          });
        }
        return;
      }
      snapshot.set(relPath, { kind: 'dir', mode, bytes: undefined, linkTarget: undefined, digest: '' });
      let children;
      try {
        children = await fsp.readdir(absPath);
      } catch {
        // An unreadable directory has no verified descendant list: mark it so a later
        // scoped deletion preserves it instead of treating it as empty (v0.6.4 H11).
        snapshot.set(relPath, { kind: 'dir', mode, bytes: undefined, linkTarget: undefined, digest: '', unreadable: true });
        return;
      }
      for (const child of children) {
        if (stopped()) return;
        await walk(relPath.length > 0 ? `${relPath}/${child}` : child, path.join(absPath, child));
      }
      return;
    }
    if (kind === 'symlink') {
      const linkTarget = await fsp.readlink(absPath).catch(() => undefined);
      snapshot.set(relPath, { kind: 'symlink', mode, bytes: undefined, linkTarget, digest: linkTarget });
      return;
    }
    if (kind === 'file') {
      // Recorded by kind now, filled with its digest (and its bytes, unless gitignored) once
      // the whole listing is known and one batched `check-ignore` has answered.
      snapshot.set(relPath, { kind: 'file', mode, bytes: undefined, linkTarget: undefined, digest: undefined });
      files.push({ rel: relPath, absPath, size: stat.size });
      return;
    }
    snapshot.set(relPath, { kind, mode, bytes: undefined, linkTarget: undefined, digest: '' });
  };
  await walk(root, root.length === 0 ? repoRoot : path.join(repoRoot, root));
  if (stopped()) return undefined;
  // Ignored paths never enter the change set, so their bytes are never a base: hashing them
  // without keeping the bytes keeps a repository full of ignored binaries cheap (Round-5 U23).
  const ignored = files.length === 0
    ? new Set()
    : (await gitIgnoredRelPaths(repoRoot, files.map(file => file.rel))) ?? new Set();
  for (const file of files) {
    const read = await readFileForSnapshot(file.absPath, file.size, stopped, !ignored.has(file.rel));
    if (read === undefined) return undefined;
    snapshot.set(file.rel, {
      kind: 'file',
      mode: snapshot.get(file.rel)?.mode,
      bytes: read.bytes,
      linkTarget: undefined,
      digest: read.digest,
    });
  }
  return stopped() ? undefined : snapshot;
}

/**
 * The deletion scope of `rel` derived from a repository snapshot (`rel → { kind, digest,
 * ignoredTree? }`), in the shape {@link collectDeletionScope} produces, so a mutation that
 * happened while an editor was saving still records what the repository held before the
 * command ran (Round-4 T09).
 *
 * @param {Map<string, { kind: string, digest: string | undefined, mode?: number, bytes?: Buffer, linkTarget?: string, ignoredTree?: boolean, unreadable?: boolean }>} snapshot
 * @param {string} rel repository-relative path the overlay removed or re-created
 * @returns {Map<string, { kind: string, digest: string | undefined, mode?: number, bytes?: Buffer, linkTarget?: string, ignoredTree?: boolean, unreadable?: boolean }>}
 */
function deletionScopeFromSnapshot(snapshot, rel) {
  const scope = new Map();
  const prefix = `${rel}/`;
  for (const [relPath, entry] of snapshot) {
    if (relPath !== rel && !relPath.startsWith(prefix)) continue;
    scope.set(relPath, {
      kind: entry.kind,
      digest: entry.kind === 'dir' ? '' : entry.digest,
      ...(entry.mode === undefined ? {} : { mode: entry.mode }),
      ...(entry.bytes === undefined ? {} : { bytes: entry.bytes }),
      ...(entry.linkTarget === undefined ? {} : { linkTarget: entry.linkTarget }),
      ...(entry.ignoredTree === true ? { ignoredTree: true } : {}),
      ...(entry.unreadable === true ? { unreadable: true } : {}),
    });
  }
  return scope;
}

/**
 * Whether an entry inside a deletion scope sits beneath a coarse entry of that same scope
 * (an always-ignored tree or an unreadable directory, `root` included) — a subtree the scope
 * never enumerated, so its descendants were not verified absent (v0.6.5 N06).
 *
 * @param {Map<string, { kind: string, ignoredTree?: boolean, unreadable?: boolean }>} scope
 * @param {string} root the scope's own root (its entries are keyed by full repository paths)
 * @param {string} relPath an entry path at or beneath `root`
 * @returns {boolean}
 */
function hasCoarseAncestorInScope(scope, root, relPath) {
  const parts = relPath.split('/');
  const rootDepth = root.split('/').length;
  for (let length = rootDepth; length < parts.length; length += 1) {
    const ancestor = parts.slice(0, length).join('/');
    const recorded = scope.get(ancestor);
    if (recorded !== undefined && (recorded.ignoredTree === true || recorded.unreadable === true)) return true;
  }
  return false;
}

/**
 * Whether a repository snapshot maps `relative` itself to a coarse (unverified-subtree)
 * entry, or leaves it beneath one (v0.6.5 N07).
 *
 * A coarse always-ignored tree (over the snapshot budget) or an unreadable directory never
 * enumerated its descendants, so a path the snapshot does not name under one was not proven
 * absent — its recorded base kind is `'unknown'`, never `'absent'` and never a live sample.
 *
 * @param {Map<string, { ignoredTree?: boolean, unreadable?: boolean }>} records snapshot or scope map
 * @param {string} relative repository-relative path
 * @returns {boolean}
 */
function coarseRecordCovers(records, relative) {
  const parts = relative.split('/');
  for (let length = 1; length <= parts.length; length += 1) {
    const entry = records.get(parts.slice(0, length).join('/'));
    if (entry !== undefined && (entry.ignoredTree === true || entry.unreadable === true)) return true;
  }
  return false;
}

/**
 * Express one recorded per-path base in the deletion-scope entry shape (v0.6.5 N06), so an
 * earlier base can be overlaid onto a later removal's scope without losing its content truth.
 *
 * @param {{ bytes: Buffer | undefined, mode: number | undefined, kind: string, linkTarget?: string | undefined, digest?: string | undefined }} record
 * @returns {{ kind: string, digest: string | undefined, mode?: number, bytes?: Buffer, linkTarget?: string }}
 */
function baseSnapshotScopeEntry(record) {
  if (record.kind === 'file') {
    const digest = record.digest
      ?? (record.bytes === undefined ? undefined : createHash('sha256').update(record.bytes).digest('hex'));
    return {
      kind: 'file',
      digest,
      ...(record.mode === undefined ? {} : { mode: record.mode }),
      ...(record.bytes === undefined ? {} : { bytes: record.bytes }),
    };
  }
  if (record.kind === 'symlink') {
    return {
      kind: 'symlink',
      digest: record.linkTarget,
      ...(record.linkTarget === undefined ? {} : { linkTarget: record.linkTarget }),
    };
  }
  return { kind: record.kind, digest: '' };
}

function runCommand(command, args, { cwd, env, signal, timeoutMs, onOutput }) {
  return new Promise((resolve) => {
    // An already-aborted signal must not start the child at all: the abort event has
    // already fired, so the listener installed below would never run (review F11).
    if (signal?.aborted === true) {
      resolve({ code: 1, signal: null, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), timedOut: false, aborted: true });
      return;
    }
    let child;
    try {
      child = spawn(command, args, { cwd, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (error) {
      resolve({ code: 1, signal: null, stdout: Buffer.alloc(0), stderr: Buffer.from(String(error)), timedOut: false, aborted: false });
      return;
    }
    const chunks = [];
    let timedOut = false;
    let aborted = false;
    const kill = () => {
      try { process.kill(-child.pid, 'SIGKILL'); } catch {
        try { child.kill('SIGKILL'); } catch { /* already gone */ }
      }
    };
    const timer = setTimeout(() => {
      timedOut = true;
      kill();
    }, timeoutMs);
    const onAbort = () => {
      aborted = true;
      kill();
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    // Re-check once the listener is in place: an abort that landed between the spawn and
    // this line already fired its event, so the listener alone would miss it.
    if (signal?.aborted === true) onAbort();
    const emit = (chunk) => {
      chunks.push(chunk);
      if (typeof onOutput === 'function') {
        try { onOutput(stripAnsi(chunk.toString('utf8'))); } catch { /* consumer failure must not break the shell */ }
      }
    };
    child.stdout?.on('data', emit);
    child.stderr?.on('data', emit);
    child.on('error', (error) => {
      chunks.push(Buffer.from(String(error)));
    });
    child.on('close', (code, sig) => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      const combined = Buffer.concat(chunks);
      const limit = SHELL_LIVE_HEAD_BUDGET + SHELL_SPILL_TAIL_BYTES;
      let stdout = combined;
      if (combined.length > limit) {
        const head = combined.subarray(0, SHELL_LIVE_HEAD_BUDGET);
        const tail = combined.subarray(combined.length - SHELL_SPILL_TAIL_BYTES);
        const omitted = combined.length - head.length - tail.length;
        stdout = Buffer.concat([
          head,
          Buffer.from(`\n... [${omitted} bytes omitted from shell output] ...\n`),
          tail,
        ]);
      }
      resolve({
        code: typeof code === 'number' ? code : (sig ? 128 : 1),
        signal: sig,
        stdout,
        stderr: Buffer.alloc(0),
        timedOut,
        aborted,
      });
    });
  });
}

function stripAnsi(text) {
  return text.replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, '');
}

function unifiedDiff(rel, before, after) {
  // Simple line-level unified diff adequate for worker tool results.
  const a = before.split('\n');
  const b = after.split('\n');
  let prefix = 0;
  while (prefix < a.length && prefix < b.length && a[prefix] === b[prefix]) prefix += 1;
  let suffix = 0;
  while (suffix < a.length - prefix && suffix < b.length - prefix
    && a[a.length - 1 - suffix] === b[b.length - 1 - suffix]) suffix += 1;
  const oldChunk = a.slice(prefix, a.length - suffix);
  const newChunk = b.slice(prefix, b.length - suffix);
  const oldStart = prefix + 1;
  const newStart = prefix + 1;
  const lines = [
    `--- a/${rel}`,
    `+++ b/${rel}`,
    `@@ -${oldStart},${oldChunk.length} +${newStart},${newChunk.length} @@`,
  ];
  for (const line of oldChunk) lines.push(`-${line}`);
  for (const line of newChunk) lines.push(`+${line}`);
  return `${lines.join('\n')}\n`;
}

/**
 * The absolute path of the repository's own git index: `<root>/.git/index`, or the index of
 * the git directory a linked worktree's `.git` file names (Round-5 U12).
 *
 * @param {string} repoRoot canonical repository root
 * @returns {string}
 */
function resolveGitIndexPath(repoRoot) {
  const dotGit = path.join(repoRoot, '.git');
  try {
    const stat = fs.lstatSync(dotGit);
    if (stat.isFile()) {
      const match = /^gitdir:\s*(.+)$/m.exec(fs.readFileSync(dotGit, 'utf8'));
      if (match?.[1] !== undefined) {
        return path.join(path.resolve(repoRoot, match[1].trim()), 'index');
      }
    }
  } catch {
    /* not a git checkout: nothing to protect */
  }
  return path.join(dotGit, 'index');
}

/**
 * The Git metadata directories of a linked worktree that live OUTSIDE `repoRoot`.
 *
 * A linked worktree's `.git` is a file naming its own gitdir (usually
 * `<main>/.git/worktrees/<name>`), and that gitdir's `commondir` names the shared git
 * directory (`<main>/.git`). Both live outside the worktree root, so the overlay shell's
 * read-only bind mount of `repoRoot` alone left them writable: `git add` inside a worker
 * wrote the live linked worktree index, persisting after disposal (v0.6.4 H06).
 *
 * Only directories that lie outside `repoRoot` are returned, deduplicated so a gitdir
 * nested inside its commondir is represented by the outer ancestor alone.
 * @param {string} repoRoot canonical repository root
 * @returns {string[]} canonical external Git metadata directories, outermost first
 */
function resolveLinkedGitDirs(repoRoot) {
  const dotGit = path.join(repoRoot, '.git');
  const candidates = [];
  try {
    const stat = fs.lstatSync(dotGit);
    if (!stat.isFile()) return candidates;
    const match = /^gitdir:\s*(.+)$/m.exec(fs.readFileSync(dotGit, 'utf8'));
    if (match?.[1] === undefined) return candidates;
    const rawGitDir = path.resolve(repoRoot, match[1].trim());
    const gitDir = canonicalizeExisting(rawGitDir) ?? rawGitDir;
    if (!isInsideRoot(repoRoot, gitDir)) candidates.push(gitDir);
    try {
      const commonRaw = fs.readFileSync(path.join(gitDir, 'commondir'), 'utf8').trim();
      if (commonRaw.length > 0) {
        const resolvedCommon = path.resolve(gitDir, commonRaw);
        const commonDir = canonicalizeExisting(resolvedCommon) ?? resolvedCommon;
        if (!isInsideRoot(repoRoot, commonDir)) candidates.push(commonDir);
      }
    } catch {
      /* a worktree gitdir without `commondir` names no shared directory */
    }
  } catch {
    /* not a git checkout: nothing external to protect */
  }
  const unique = [];
  for (const dir of candidates) if (!unique.includes(dir)) unique.push(dir);
  return unique.filter(dir => !unique.some(other => other !== dir && isInsideRoot(other, dir)));
}

/**
 * The bytes of a git index file, or `undefined` when it does not exist.
 * @param {string} indexPath
 * @returns {Buffer | undefined}
 */
function readGitIndexBytes(indexPath) {
  try {
    return fs.readFileSync(indexPath);
  } catch {
    return undefined;
  }
}

/** A SHA-1 or SHA-256 object id: 40 or 64 lowercase hex characters. */
const GIT_OID_PATTERN = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i;

/**
 * A trimmed object id, or `undefined` when the text is not one.
 * @param {unknown} raw
 * @returns {string | undefined}
 */
function normalizeGitOid(raw) {
  const value = String(raw ?? '').trim().toLowerCase();
  return GIT_OID_PATTERN.test(value) ? value : undefined;
}

/** The zero object id matching one object id's hash length (for `git update-ref` creation). */
function zeroGitOid(oid) {
  return '0'.repeat(oid.length);
}

/**
 * Parse a `packed-refs` file into `refs/...` → OID entries.
 * @param {string} text
 * @returns {Array<[string, string]>}
 */
function parsePackedRefs(text) {
  const entries = [];
  for (const rawLine of String(text ?? '').split('\n')) {
    const line = rawLine.trim();
    if (line.length === 0 || line.startsWith('#') || line.startsWith('^')) continue;
    const match = /^([0-9a-fA-F]{40,64})\s+(\S+)$/.exec(line);
    if (match === null) continue;
    const oid = normalizeGitOid(match[1]);
    if (oid !== undefined) entries.push([match[2], oid]);
  }
  return entries;
}

/**
 * The repository's baseline Git state at workspace open (v0.7.0 Pass 4A): the raw `.git/HEAD`
 * text, every ref tip as `git for-each-ref` resolves it (loose over packed), and the entries
 * of `.git/packed-refs`.
 *
 * Only a normal checkout (`.git` is a directory inside the repository) keeps its refs inside
 * the overlay's upper layer; a linked worktree's refs live in an external gitdir whose
 * mutations never enter the upper layer.
 *
 * @param {string} repoRoot canonical repository root
 * @returns {{ snapshot: boolean, head: string | undefined, refs: Map<string, string>, packedRefsMap: Map<string, string> }}
 */
function readGitRefBase(repoRoot) {
  const dotGit = path.join(repoRoot, '.git');
  const packedRefsMap = new Map();
  const refs = new Map();
  const empty = { snapshot: false, head: undefined, refs, packedRefsMap };
  let head;
  try {
    if (!fs.lstatSync(dotGit).isDirectory()) return empty;
  } catch {
    return empty;
  }
  try {
    head = fs.readFileSync(path.join(dotGit, 'HEAD'), 'utf8').trim();
  } catch {
    head = undefined;
  }
  try {
    for (const [name, oid] of parsePackedRefs(fs.readFileSync(path.join(dotGit, 'packed-refs'), 'utf8'))) {
      packedRefsMap.set(name, oid);
    }
  } catch {
    /* no packed-refs file */
  }
  // `for-each-ref` resolves loose over packed exactly as git does and walks any ref depth, so
  // the baseline needs neither a recursive `.git/refs` walker nor a depth cap.
  const listed = spawnSync('git', ['-C', repoRoot, 'for-each-ref', '--format=%(refname) %(objectname)'], {
    env: gitChildEnv(), encoding: 'utf8', timeout: CHECK_IGNORE_TIMEOUT_MS,
  });
  if (listed.status === 0) {
    for (const line of String(listed.stdout ?? '').split('\n')) {
      const space = line.lastIndexOf(' ');
      if (space <= 0) continue;
      const oid = normalizeGitOid(line.slice(space + 1));
      if (oid !== undefined) refs.set(line.slice(0, space), oid);
    }
  } else {
    for (const [name, oid] of packedRefsMap) refs.set(name, oid);
  }
  return { snapshot: true, head, refs, packedRefsMap };
}

/**
 * Every ref tip in the live repository as `git for-each-ref` reports it, or `undefined` when
 * the command failed (callers fail closed).
 * @param {string} repoRoot
 * @returns {Promise<Map<string, string> | undefined>}
 */
async function readLiveRefs(repoRoot) {
  const listed = await runGitCommand(repoRoot, ['for-each-ref', '--format=%(refname) %(objectname)']);
  if (listed.code !== 0) return undefined;
  const refs = new Map();
  for (const line of listed.stdout.split('\n')) {
    const space = line.lastIndexOf(' ');
    if (space <= 0) continue;
    const oid = normalizeGitOid(line.slice(space + 1));
    if (oid !== undefined) refs.set(line.slice(0, space), oid);
  }
  return refs;
}

/**
 * The live `.git/HEAD` text (trimmed), or `undefined` when it cannot be read.
 * @param {string} repoRoot
 * @returns {string | undefined}
 */
function readLiveHeadText(repoRoot) {
  try {
    return fs.readFileSync(path.join(repoRoot, '.git', 'HEAD'), 'utf8').trim();
  } catch {
    return undefined;
  }
}

/**
 * Whether any file exists beneath `dir` (used to detect loose Git objects in the upper layer).
 * @param {string} dir
 * @returns {Promise<boolean>}
 */
async function directoryHasAnyFile(dir) {
  const entries = await fsp.readdir(dir, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    if (entry.isFile()) return true;
    if (entry.isDirectory() && await directoryHasAnyFile(path.join(dir, entry.name))) return true;
  }
  return false;
}

/**
 * Rebuild the effective ref state a worker left and derive its logical delta against the
 * baseline (v0.7.0 Pass 4A) — loose-over-packed, as git resolves refs.
 *
 * Git resolves a ref loose-over-packed, so a rewritten `.git/packed-refs` (a tag deletion,
 * `git pack-refs`) may carry a stale packed tip for a branch a loose file superseded. The
 * effective state is rebuilt in git's own precedence order:
 *
 * 1. the effective packed layer — emptied when the worker deleted `packed-refs`, the upper
 *    file when it rewrote one, otherwise the baseline `packed-refs`;
 * 2. the baseline refs the packed layer does not describe exactly (a loose ref git's
 *    `for-each-ref` reported ahead of a stale packed entry), minus any the worker deleted by
 *    loose-file whiteout;
 * 3. the worker's own loose refs under `.git/refs/` (which always win).
 *
 * `deletedLooseRefs` whiteouts are loose-file removals only: `git pack-refs --all` deletes
 * `.git/refs/heads/*` while writing those same refs to `.git/packed-refs`, so an upper
 * packed layer is never filtered by them. A real `git branch -d` / `git tag -d` rewrites
 * `packed-refs` without the ref, so the packed layer already omits it.
 *
 * @param {{ looseRefs?: Map<string, string>, deletedLooseRefs?: Set<string>, hasUpperPacked?: boolean, packedDeleted?: boolean, packedRefs?: Map<string, string> }} collected
 * @param {Map<string, string>} baseRefs baseline effective refs
 * @param {Map<string, string>} basePackedRefsMap baseline `.git/packed-refs` entries
 * @returns {{ effectiveWorkerRefs: Map<string, string>, updates: Map<string, string>, deletions: string[] }}
 */
function resolveWorkerGitRefDelta(collected, baseRefs, basePackedRefsMap) {
  const deleted = collected.deletedLooseRefs ?? new Set();
  /** A ref deleted by whiteout directly, or beneath a whiteout/opaque ref directory. */
  const isDeleted = (name) => {
    if (deleted.has(name)) return true;
    for (const entry of deleted) {
      if (entry.length > 0 && name.startsWith(`${entry}/`)) return true;
    }
    return false;
  };
  const fromUpperPacked = collected.hasUpperPacked === true;
  // Baseline refs a loose file superseded (or that only ever lived loose): restoring them
  // explicitly keeps a rewritten packed-refs carrying a stale packed tip from reading as a
  // worker change, while a packed-only ref missing from the upper packed layer still reads
  // as the deletion it is.
  const baseLoose = new Map();
  for (const [name, oid] of baseRefs) {
    if (basePackedRefsMap.get(name) !== oid) baseLoose.set(name, oid);
  }
  const effectiveWorkerRefs = new Map();
  const packedLayer = collected.packedDeleted === true
    ? new Map()
    : fromUpperPacked
      ? (collected.packedRefs ?? new Map())
      : (basePackedRefsMap ?? new Map());
  for (const [name, oid] of packedLayer) {
    // The baseline packed layer describes a stale tip for a branch whose loose ref the worker
    // whiteouted: without an upper `packed-refs` rewrite that ref is gone, not reverted.
    if (!fromUpperPacked && collected.packedDeleted !== true && isDeleted(name) && baseRefs.get(name) !== oid) continue;
    effectiveWorkerRefs.set(name, oid);
  }
  for (const [name, oid] of baseLoose) {
    if (isDeleted(name)) continue;
    effectiveWorkerRefs.set(name, oid);
  }
  for (const [name, oid] of collected.looseRefs ?? new Map()) {
    effectiveWorkerRefs.set(name, oid);
  }
  const updates = new Map();
  for (const [name, oid] of effectiveWorkerRefs) {
    if (baseRefs.get(name) !== oid) updates.set(name, oid);
  }
  const deletions = [];
  for (const name of baseRefs.keys()) {
    if (!effectiveWorkerRefs.has(name)) deletions.push(name);
  }
  return { effectiveWorkerRefs, updates, deletions };
}

/**
 * Whether a symbolic `HEAD` target is a safe ref name to write into `.git/HEAD`
 * (v0.6.5 N05, v0.6.6 L01).
 *
 * The ref must live under `refs/`, carry none of the sequences Git itself refuses (`..`,
 * `//`, a trailing `/`, `.` or `.lock`, an empty or `.`-prefixed component, a backslash or
 * control character), stay inside the repository, and pass `git check-ref-format` itself —
 * which is what lets a valid UTF-8 branch name like `refs/heads/revisión` through while
 * still refusing every malformed or hostile expression.
 * @param {string} repoRoot canonical repository root
 * @param {unknown} raw
 * @returns {Promise<string | undefined>} the trimmed ref name, or `undefined` when unsafe
 */
async function validateSymbolicHeadRef(repoRoot, raw) {
  const value = String(raw ?? '').trim();
  if (!value.startsWith('refs/')) return undefined;
  // eslint-disable-next-line no-control-regex
  if (/[\x00-\x1f\x7f]/.test(value)) return undefined;
  if (value.includes('\\') || value.includes('..') || value.includes('//')) return undefined;
  if (value.endsWith('/') || value.endsWith('.') || value.endsWith('.lock')) return undefined;
  if (value.split('/').some(part => part.length === 0 || part.startsWith('.'))) return undefined;
  if (writeEscapesRepo(repoRoot, `.git/${value}`, false)) return undefined;
  const check = await runGitCommand(repoRoot, ['check-ref-format', value]);
  if (check.code !== 0) return undefined;
  return value;
}

/**
 * The environment a Git child gets: any repository the host process pinned is scrubbed
 * (`GIT_DIR`, `GIT_CONFIG*`, …) and replace refs are disabled, matching the `check-ignore`
 * neutraliser above.
 * @returns {NodeJS.ProcessEnv}
 */
function gitChildEnv() {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key === 'GIT_DIR' || key === 'GIT_WORK_TREE' || key === 'GIT_INDEX_FILE'
      || key === 'GIT_COMMON_DIR' || key === 'GIT_OBJECT_DIRECTORY' || key.startsWith('GIT_CONFIG')) {
      delete env[key];
    }
  }
  env.GIT_NO_REPLACE_OBJECTS = '1';
  return env;
}

/**
 * Run one fail-closed Git command in the repository and report its exit status.
 *
 * `envOverrides` are merged on top of the scrubbed child environment (after the scrubbing,
 * so an override such as `GIT_INDEX_FILE` for the upper-layer index wins).
 * `input` is written to the child's stdin and the pipe closed (used by `git update-ref
 * --stdin`, which applies a whole ref transaction atomically).
 * @param {string} repoRoot
 * @param {string[]} args
 * @param {Record<string, string>} [envOverrides]
 * @param {string} [input]
 * @returns {Promise<{ code: number | null, stdout: string, stderr: string }>}
 */
function runGitCommand(repoRoot, args, envOverrides = undefined, input = undefined) {
  return new Promise((resolve) => {
    let child;
    const env = envOverrides === undefined ? gitChildEnv() : { ...gitChildEnv(), ...envOverrides };
    try {
      child = spawn('git', [
        '-c', 'core.excludesFile=/dev/null',
        '-c', 'core.fsmonitor=false',
        '-c', 'core.hooksPath=/dev/null',
        ...args,
      ], { cwd: repoRoot, env, stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'] });
    } catch (error) {
      resolve({ code: null, stdout: '', stderr: String(error?.message ?? error) });
      return;
    }
    let settled = false;
    const settle = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    const stdout = [];
    const stderr = [];
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch { /* already gone */ }
      settle({ code: null, stdout: '', stderr: 'git command timed out' });
    }, CHECK_IGNORE_TIMEOUT_MS);
    child.stdout.on('data', chunk => stdout.push(chunk));
    child.stderr.on('data', chunk => stderr.push(chunk));
    child.on('error', error => settle({ code: null, stdout: '', stderr: String(error?.message ?? error) }));
    child.on('close', code => settle({
      code,
      stdout: Buffer.concat(stdout).toString('utf8'),
      stderr: Buffer.concat(stderr).toString('utf8'),
    }));
    if (input !== undefined) {
      child.stdin.on('error', () => { /* the child closed stdin early: its exit code reports the failure */ });
      child.stdin.end(input);
    }
  });
}

/**
 * Whether another Git worktree has `refName` checked out (v0.6.6 G08).
 *
 * Moving, deleting or attaching `HEAD` to a branch another worktree holds leaves that
 * worktree's `HEAD`, index and working tree describing a commit its ref no longer names,
 * and attaching a second worktree to the same branch breaks Git's own invariant. The probe
 * fails closed: an unreadable `git worktree list --porcelain` means occupancy could not be
 * verified, and every caller treats that exactly like an occupied branch.
 *
 * @param {string} repoRoot canonical repository root
 * @param {string} refName full ref name (`refs/heads/...`)
 * @returns {Promise<{ ok: true, occupiedBy?: string } | { ok: false, error: string }>}
 */
async function branchOccupiedByOtherWorktree(repoRoot, refName) {
  const listed = await runGitCommand(repoRoot, ['worktree', 'list', '--porcelain']);
  if (listed.code !== 0) {
    const detail = listed.stderr.trim().length > 0 ? listed.stderr.trim() : `exit ${listed.code ?? 'null'}`;
    return { ok: false, error: detail };
  }
  const self = canonicalizeExisting(repoRoot) ?? path.resolve(repoRoot);
  let worktree;
  for (const rawLine of listed.stdout.split('\n')) {
    const line = rawLine.trim();
    if (line.startsWith('worktree ')) {
      worktree = line.slice('worktree '.length).trim();
      continue;
    }
    if (!line.startsWith('branch ') || worktree === undefined || worktree.length === 0) continue;
    if (line.slice('branch '.length).trim() !== refName) continue;
    const other = canonicalizeExisting(worktree) ?? path.resolve(worktree);
    if (other !== self) return { ok: true, occupiedBy: worktree };
  }
  return { ok: true };
}

/**
 * Copy one upper-layer file into the repository.
 *
 * Loose git objects are content-addressed: an object already in the repository has
 * exactly these bytes, and git writes them 0444 (read-only), so `copyFile` over one
 * raises EACCES — which aborted every accepted modify that had committed inside its
 * workspace. Existing objects are left alone, and any other `.git` internal that
 * cannot be written is tolerated rather than failing the whole apply.
 */
/**
 * @param {string} upperPath
 * @param {string} dest
 * @param {string} rel
 * @param {import('node:fs').Stats} stat upper-layer lstat (its mode is the fallback)
 * @param {number | undefined} [targetMode] the merged mode a live-file update must leave
 *   behind (v0.6.5 N21): the worker's mode only when it actually changed from the base,
 *   otherwise the live repository's own mode, so an ignored-file copy never reverses a live
 *   `chmod`. Omitted for new destinations and `.git` internals, where the upper mode is used.
 */
async function copyAppliedFile(upperPath, dest, rel, stat, targetMode = undefined) {
  const existing = await lstatOrUndefined(dest);
  if (isGitObject(rel) && existing !== undefined) return;
  const mode = (targetMode ?? stat.mode) & 0o777;
  try {
    if (existing?.isFile() === true && (existing.nlink ?? 1) > 1) {
      // A copy in place would rewrite every hard link that shares `dest`'s inode (v0.6.4
      // H14): replace through a fresh sibling temp so only this name takes the new bytes.
      const content = await fsp.readFile(upperPath);
      await atomicReplaceFile(dest, content, mode);
      return;
    }
    if (existing?.isFile() === true && ((existing.mode & 0o777) & ~mode & 0o777) !== 0) {
      // Tightening an existing file (`0644` → `0600`): copying in place would expose the new
      // (potentially private) bytes at the looser mode until the `chmod` lands, or for good
      // when it fails (v0.6.5 Piece 6 review). The private temp is born `0600` and `chmod`ed
      // before the rename, so the live file is untouched if the `chmod` fails.
      const content = await fsp.readFile(upperPath);
      await atomicReplaceFile(dest, content, mode);
      return;
    }
    if (existing?.isFile() === true && (((stat.mode & 0o777) & ~mode & 0o777) !== 0)) {
      // The upper source file itself is looser than the mode this write must leave behind
      // (for example an editor tightened the live `0600` file while the worker's staged copy
      // is `0644`, v0.6.6 A07): `copyFile` would carry the source's `0644` onto `dest` before
      // the `chmod`, transiently exposing the private bytes and leaving them exposed for good
      // when the `chmod` fails. Replacing through the private temp publishes the final mode
      // atomically.
      const content = await fsp.readFile(upperPath);
      await atomicReplaceFile(dest, content, mode);
      return;
    }
    // A brand-new private file (`0600` and tighter, e.g. an ignored key or credential) is
    // created through the private `0600` temp-and-rename path: a plain `copyFile` would be
    // born `0644` under the usual umask before the `chmod` (v0.6.5 N22). Ordinary copies
    // keep `copyFile` so its failure modes stay exactly as tested.
    if (existing === undefined && (mode & 0o077) === 0) {
      const content = await fsp.readFile(upperPath);
      await atomicReplaceFile(dest, content, mode);
      return;
    }
    await fsp.copyFile(upperPath, dest);
    // The staged mode is mandatory on a working-tree file: a silently swallowed `chmod`
    // failure would publish wrong permissions (v0.6.5 N22). Only `.git` internals tolerate
    // an unwritable destination.
    await fsp.chmod(dest, mode);
  } catch (error) {
    if (!isGitInternal(rel) || !isTolerableGitCopyError(error)) throw error;
  }
}

/**
 * Whether `bytes` survive a decode/re-encode round trip unchanged.
 *
 * A text edit is read → decode → splice → encode, and decoding a buffer that is not valid
 * UTF-8 replaces each invalid sequence with U+FFFD: re-encoding then rewrites every such
 * byte in the file (`ff 20 68 69` becomes `ef bf bd 20 68 69`). Comparing the bytes the
 * text encodes back to is the exact test for "a text edit is lossless here" (review F07).
 * @param {Buffer} bytes
 * @returns {boolean}
 */
function isUtf8RoundTrippable(bytes) {
  return Buffer.from(bytes.toString('utf8'), 'utf8').equals(bytes);
}

/**
 * Give an upper-layer copy of an existing repository file the repository's own permission
 * bits. Writing the copy would otherwise create it 0644, silently clearing an executable
 * bit — and the change set (which compares modes) would then report a `chmod` nobody
 * asked for.
 *
 * Only the copy-up that creates the upper file calls this: an upper file that already
 * exists carries the mode this worker gave it, and re-applying the repository's bits would
 * silently undo a `chmod +x` made earlier in the same workspace (review F08).
 */
async function preserveLowerMode(repoRoot, relative, upperPath) {
  if (path.isAbsolute(relative)) return;
  const lower = await lstatOrUndefined(path.join(repoRoot, relative));
  if (lower === undefined || !lower.isFile()) return;
  await fsp.chmod(upperPath, lower.mode & 0o777).catch(() => {});
}

/**
 * The bytes a change carries for a conflict candidate: a regular file's content, or a
 * symlink's target. A directory or a deletion carries nothing to preserve here.
 * @param {string} after upper-layer path of the change
 * @returns {Promise<Buffer | undefined>}
 */
async function upperCandidateBytes(after) {
  const stat = await lstatOrUndefined(after);
  if (stat?.isFile() === true) return fsp.readFile(after).catch(() => undefined);
  if (stat?.isSymbolicLink() === true) return Buffer.from(await fsp.readlink(after), 'utf8');
  return undefined;
}

/**
 * Three-way merge of `base`, `ours` (what the repository holds now) and `theirs` (what this
 * workspace staged) through `git merge-file -p`.
 *
 * The single-workspace apply has no sibling merge to notice that the editor changed the file
 * after the worker copied it up: comparing the live bytes with the recorded base is what
 * detects it, and this turns the two edits into a merged file the way the sibling merge
 * does — `{ content, conflicts: 0 }` for a clean merge, markers with a non-zero count when
 * both sides touched the same lines. `undefined` when git cannot be used at all (missing
 * binary, a killed child), so the caller keeps the live bytes and preserves the incoming
 * ones as a candidate instead of destroying either (Round-3 R12).
 *
 * @param {Buffer} base the bytes the repository held when this workspace wrote the path
 * @param {Buffer} ours the bytes the repository holds now
 * @param {Buffer} theirs the bytes this workspace staged
 * @returns {Promise<{ content: Buffer, conflicts: number } | undefined>}
 */
async function gitMergeText(base, ours, theirs) {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'dsh-flare-apply-merge-'));
  const oursPath = path.join(dir, 'ours');
  const basePath = path.join(dir, 'base');
  const theirsPath = path.join(dir, 'theirs');
  try {
    await fsp.writeFile(oursPath, ours);
    await fsp.writeFile(basePath, base);
    await fsp.writeFile(theirsPath, theirs);
    return await new Promise((resolve) => {
      const child = spawn('git', ['merge-file', '-p', '-L', 'ours', '-L', 'base', '-L', 'theirs', oursPath, basePath, theirsPath], {
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      const chunks = [];
      child.stdout.on('data', chunk => chunks.push(chunk));
      child.on('error', () => resolve(undefined));
      child.on('close', (code) => {
        if (code !== null && code >= 0 && code < 128) {
          resolve({ content: Buffer.concat(chunks), conflicts: code });
        } else {
          resolve(undefined);
        }
      });
    });
  } finally {
    await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

/**
 * Bounded random-suffix retries a conflict candidate gets once every numbered slot
 * (`.conflict`, `.conflict.1` … `.conflict.<CANDIDATE_SUFFIX_LIMIT>`) is taken (v0.6.4 L03).
 */
const CANDIDATE_RANDOM_SUFFIX_LIMIT = 16;

/**
 * Preserve incoming bytes at `candidateRel` inside the repository — `wx` and `0600`, so
 * nothing already there is overwritten and a private file's copy is never born
 * world-readable, with a numbered suffix on collision, never through a symlink that leaves
 * the repository. A change that could not land is never lost.
 *
 * Names are bounded to `NAME_MAX` and flattened to the repository root when the nested
 * parent is obstructed by a live non-directory or unwritable (v0.6.4 L03, v0.6.5 N29): a
 * 250-character ignored basename plus `.conflict` would otherwise fail with `ENAMETOOLONG`,
 * and a `0555` parent would drop the copy instead of falling back to `<rel-with-~>.conflict`.
 *
 * @param {string} repoRoot
 * @param {string} candidateRel repository-relative candidate name
 * @param {Buffer | undefined} bytes
 * @param {ReadonlySet<string>} [blocked] repository-relative names a pending upper path
 *   (or an already-allocated candidate) claims: the candidate skips any name in it instead
 *   of landing where the walk would immediately copy over it (v0.6.4 H12)
 * @returns {Promise<string | undefined>} the name actually written
 */
export async function writeRepoConflictCandidate(repoRoot, candidateRel, bytes, blocked = undefined) {
  if (bytes === undefined) return undefined;
  const freeName = rel => !(blocked?.has?.(rel) === true) && !writeEscapesRepo(repoRoot, rel, true);
  /**
   * Attempt one bounded candidate name under `baseRel` with `trailing` appended.
   * `true` only when the file landed: a name this process may not use (taken, obstructed, a
   * `0555` parent answering EACCES/EPERM, or still too long) is simply not this attempt's
   * name, so the caller moves on to the next suffix or the flattened root-level form.
   */
  const tryWrite = async (baseRel, trailing) => {
    const rel = boundedCandidateName(baseRel, trailing);
    if (rel.length === 0 || !freeName(rel)) return undefined;
    const dest = path.join(repoRoot, rel);
    if (!(await createCandidateDirs(repoRoot, path.dirname(dest)))) return undefined;
    try {
      await fsp.writeFile(dest, bytes, { flag: 'wx', mode: 0o600 });
      return rel;
    } catch (error) {
      const code = error?.code;
      if (code === 'EEXIST' || code === 'EISDIR' || code === 'ENOTDIR' || code === 'ENAMETOOLONG'
        || code === 'EACCES' || code === 'EPERM') return undefined;
      throw error;
    }
  };
  /** One base name's whole suffix family: plain, `.1`…`.100`, then bounded random suffixes. */
  const writeUnderBase = async (baseRel) => {
    for (let attempt = 0; attempt <= CANDIDATE_SUFFIX_LIMIT; attempt += 1) {
      const written = await tryWrite(baseRel, attempt === 0 ? '' : `.${attempt}`);
      if (written !== undefined) return written;
    }
    // Every numbered slot was already taken: fall back to bounded unique random suffixes so
    // the bytes are still preserved instead of being dropped (v0.6.4 L03).
    for (let attempt = 0; attempt < CANDIDATE_RANDOM_SUFFIX_LIMIT; attempt += 1) {
      const written = await tryWrite(baseRel, `.${randomBytes(6).toString('hex')}`);
      if (written !== undefined) return written;
    }
    return undefined;
  };
  // The candidate's own (bounded) path first, then the flattened root-level name — the
  // repository root only has to exist, so it can always be attempted where a nested
  // candidate's parent directories are obstructed or unwritable (v0.6.5 N29).
  const flat = flattenedCandidateName(candidateRel);
  const bases = flat === candidateRel ? [candidateRel] : [candidateRel, flat];
  for (const baseRel of bases) {
    if (await candidateParentObstructed(repoRoot, path.dirname(baseRel))) continue;
    const written = await writeUnderBase(baseRel);
    if (written !== undefined) return written;
  }
  // A family whose random slots were all taken as well still gets the merge engine's bounded
  // `.u<hex>` unique form, flattened if the nested path is unavailable.
  for (const baseRel of bases) {
    if (await candidateParentObstructed(repoRoot, path.dirname(baseRel))) continue;
    for (let attempt = 0; attempt < CANDIDATE_UNIQUE_ATTEMPTS; attempt += 1) {
      const written = await tryWrite(baseRel, `.u${randomBytes(3).toString('hex')}`);
      if (written !== undefined) return written;
    }
  }
  return undefined;
}

export class OverlayWorkspace {
  constructor(repoRoot, { readOnly = false } = {}) {
    // Canonical from the start: every containment check compares against real paths, and a
    // checkout reached through a symlinked parent (`/tmp` -> `/private/tmp`, a linked home)
    // would otherwise make the repository's own files look like they escape it.
    let canonical = path.resolve(repoRoot);
    try {
      canonical = fs.realpathSync(canonical);
    } catch {
      /* a path that does not exist yet stays as given */
    }
    this.repoRoot = canonical;
    this.readOnly = readOnly;
    this.root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-flare-ws-'));
    this.upper = path.join(this.root, 'upper');
    this.merged = path.join(this.root, 'merged');
    fs.mkdirSync(this.upper, { recursive: true });
    fs.mkdirSync(this.merged, { recursive: true });
    this.shellSeq = 0;
    this.authorizer = undefined;
    /**
     * The repository's own git index — the path and the bytes it held when this workspace
     * opened (Round-5 U12).
     *
     * A worker that stages inside its overlay (`git add a`) writes a copy of the index into
     * the upper layer, and the apply used to copy it over the live `.git/index` blindly: a
     * `git add b` the user ran in the meantime was reverted, `git show :b` returning the old
     * blob again. The index is validated state like any other destination: the live index is
     * compared with the bytes recorded here, and one that changed independently is kept
     * intact and reported as a staging conflict instead of being overwritten.
     */
    this.gitIndexPath = resolveGitIndexPath(this.repoRoot);
    /** @type {Buffer | undefined} */
    this.gitIndexBase = readGitIndexBytes(this.gitIndexPath);
    /**
     * The repository's Git state when this workspace opened (v0.7.0 Pass 4A): the raw
     * `.git/HEAD` text, every ref tip as `git for-each-ref` resolved it, and the baseline
     * `.git/packed-refs` entries.
     *
     * A worker's upper `.git/` tree is never raw-copied: `collectUpperGitMutations` derives
     * the loose-over-packed delta, a pre-flight verifies this baseline still holds, and the
     * apply lands it through one atomic `git update-ref --stdin` transaction.
     */
    const gitRefBase = readGitRefBase(this.repoRoot);
    /** @type {string | undefined} */
    this.gitHeadBase = gitRefBase.head;
    /** @type {Map<string, string>} */
    this.gitRefsBase = gitRefBase.refs;
    /** @type {Map<string, string>} */
    this.gitPackedRefsMap = gitRefBase.packedRefsMap;
    /** @type {boolean} */
    this.gitRefBaseSnapshot = gitRefBase.snapshot;
    /**
     * The lower-layer state each path had when this workspace first copied it up
     * (`rel → { bytes, mode, kind }`), recorded before the copy-up overwrites anything — the
     * entry kind included, so an absent path is distinguishable from a directory
     * (Round-3 R12). A straggler that starts after an earlier sibling has already landed
     * edits from the post-batch file, so its own recorded base — not the batch's pre-batch
     * one — is what its three-way merge has to compare against, and the recorded kind is
     * what tells an editor's later directory at this path from one this workspace replaced.
     * `linkTarget` records a symlink's own target text, so a link base can be compared as
     * content and preserved as a candidate (Round-4 T11). The records come from the
     * pre-mutation snapshot — for a shell command, the repository as it stood BEFORE the
     * command ran (Round-4 T09) — and are never re-sampled from the live repository
     * afterwards, so an editor save made while the worker ran is a change to conflict with
     * rather than the base (Round-4 T15).
     * `digest` is the SHA-256 of the file bytes (v0.6.4 H12): a gitignored file's base is
     * hashed by the pre-command snapshot without keeping its bytes, and the apply's ignored
     * output checks still compare the live bytes against that digest.
     * @type {Map<string, { bytes: Buffer | undefined, mode: number | undefined, kind: string, linkTarget?: string | undefined, digest?: string | undefined }>}
     */
    this.baseSnapshots = new Map();
    /**
     * The entry kind each ancestor of a written path had in the repository when this
     * workspace first wrote beneath it (`ancestorRel → 'absent' | 'dir' | 'file' | 'symlink'
     * | 'other'`). Recorded on the first write, and for the whole upper layer after a shell
     * command, then revalidated at apply time, so a file the user saved where the overlay
     * staged a directory is kept instead of being deleted (re-audit H07, Round-3 R11).
     * @type {Map<string, string>}
     */
    this.ancestorSnapshots = new Map();
    /**
     * The deletion scope of every path the overlay removed or re-created
     * (`rel → Map<rel, { kind, digest, ignoredTree? }>`): the repository entries that stood
     * beneath (and including) `rel` at the moment the overlay deleted the tree, captured
     * before the editor could add or change anything under it (Round-3 R14).
     *
     * `rm -rf d && mkdir d` leaves `d` opaque, and the apply — like the sibling merge —
     * reads the live repository to find the entries the opaque directory hid. A file the
     * editor saved under `d` after the removal is not one of them, so the deletion is
     * bounded by this scope: what was there then and is unchanged since is removed, what
     * appeared or changed afterwards is kept and reported as a structural conflict.
     * Every entry also carries the bytes, permission bits and symlink target the repository
     * held then (v0.6.4 H10), so a base sampled for a path beneath a removed tree comes from
     * that first removal rather than a live repository an editor may have since changed.
     * Each scope is reconciled against chronologically earlier scopes and per-path bases
     * when captured (v0.6.5 N06), so an entry that a later removal observed beneath an
     * earlier coarse subtree carries `unverified: true` instead of passing as first-seen truth.
     * @type {Map<string, Map<string, { kind: string, digest: string | undefined, mode?: number, bytes?: Buffer, linkTarget?: string, ignoredTree?: boolean, unreadable?: boolean, unverified?: boolean }>>}
     */
    this.deletionScopes = new Map();
    /**
     * Repository entries a deletion scope preserves, reported by the last
     * {@link changedFiles} call (`{ rel, root, reason }`): the paths the editor added or
     * changed in the tree a sibling removed, which the merge surfaces as structural
     * conflicts (Round-3 R14).
     * @type {Array<{ rel: string, root: string, reason: 'added' | 'modified' }>}
     */
    this.deletionPreserved = [];
  }

  /**
   * Record the repository entry kind of every proper ancestor of `relative`, first write
   * wins.
   *
   * Creating the upper directories for a nested path converts whatever the repository holds
   * there, and the apply-time revalidation needs to know what it was when this workspace
   * committed to that shape (re-audit H07). First record wins: an ancestor kind recorded
   * earlier is the pre-mutation one.
   *
   * @param {string} relative repository-relative path (must be inside the repository)
   * @returns {Promise<void>}
   */
  /**
   * Every repository-relative path the upper layer currently holds (v0.6.4 H12).
   *
   * Whiteout markers (`.wh.<name>`, character devices) and `.git/` internals are left out:
   * what remains are the pending staged paths — the ignored outputs the raw walk will copy —
   * which conflict-candidate allocation must reserve so a candidate never lands at a name a
   * pending upper path is about to overwrite.
   *
   * @returns {Promise<string[]>} pending upper-layer paths, sorted
   */
  async listPendingUpperPaths() {
    const out = [];
    const walk = async (dir, relDir) => {
      const entries = await fsp.readdir(dir, { withFileTypes: true }).catch(() => []);
      for (const entry of entries) {
        if (entry.name === '.wh..wh..opq' || entry.name.startsWith('.wh.')) continue;
        const rel = relDir.length > 0 ? `${relDir}/${entry.name}` : entry.name;
        if (rel === '.git' || rel.startsWith('.git/')) continue;
        const full = path.join(dir, entry.name);
        const stat = await lstatOrUndefined(full);
        if (stat === undefined || stat.isCharacterDevice()) continue;
        out.push(rel);
        if (stat.isDirectory()) await walk(full, rel);
      }
    };
    await walk(this.upper, '');
    return out.sort();
  }

  /**
   * The pre-mutation base of `relative` derived from the first covering deletion scope
   * (v0.6.4 H10).
   *
   * A removal (`rm -rf f`) captures `f`'s tree once; a write beneath it afterwards
   * (`f/old`, `f/new`) has no base of its own, and sampling the live repository would read
   * an editor save made in the meantime as "what the worker started from". The covering
   * scope is the tree as it stood at the first removal: a path it names keeps that entry's
   * bytes, mode, kind and link target; a path it does not name under a fully enumerated
   * scope was absent then. Returns `undefined` when no scope covers the path; when an
   * ancestor inside the scope was recorded coarse (an over-budget always-ignored tree or an
   * unreadable directory) the path's base is `kind: 'unknown'` — never `undefined`, so the
   * caller never falls through to sampling the live repository (v0.6.5 N07).
   *
   * @param {string} relative repository-relative path
   * @returns {{ bytes: Buffer | undefined, mode: number | undefined, kind: string, linkTarget: string | undefined, digest: string | undefined } | undefined}
   */
  baseFromCoveringDeletionScope(relative) {
    const trimmed = String(relative ?? '').replace(/^\/+/, '').replace(/\/+$/, '');
    if (trimmed.length === 0) return undefined;
    /**
     * The chronologically earliest scope covering the path (v0.6.5 N06). Insertion order is
     * capture order, and a later scope was reconciled against the earlier one, so the first
     * covering entry is always the first-seen truth regardless of which root is shorter.
     */
    let covering;
    for (const [root, scope] of this.deletionScopes) {
      if (root !== trimmed && !trimmed.startsWith(`${root}/`)) continue;
      covering = { root, scope };
      break;
    }
    if (covering === undefined) return undefined;
    const entry = covering.scope.get(trimmed);
    // An unverified entry (kept from a later live sample beneath an earlier coarse ancestor)
    // is not first-seen truth: its base is `unknown`, never a known record (v0.6.5 review).
    if (entry !== undefined && entry.unverified !== true) {
      return {
        bytes: entry.kind === 'file' ? entry.bytes : undefined,
        mode: entry.kind === 'file' ? entry.mode : undefined,
        kind: entry.kind,
        linkTarget: entry.linkTarget,
        digest: entry.kind === 'file' ? entry.digest : undefined,
      };
    }
    // Not in the scope's listing (or not verified): absent at the removal, unless an ancestor
    // inside the scope was recorded coarse (an over-budget always-ignored tree or an
    // unreadable directory) or unverified — then the subtree was never enumerated, so the
    // base is `unknown`, never a fall-through to sampling the live repository (v0.6.5 N07),
    // and never assumed absent.
    const parts = trimmed.split('/');
    for (let length = 1; length <= parts.length; length += 1) {
      const ancestor = parts.slice(0, length).join('/');
      if (ancestor.length < covering.root.length) continue;
      const recorded = covering.scope.get(ancestor);
      if (recorded !== undefined
        && (recorded.ignoredTree === true || recorded.unreadable === true || recorded.unverified === true)) {
        return { bytes: undefined, mode: undefined, kind: 'unknown', linkTarget: undefined, digest: undefined };
      }
    }
    return { bytes: undefined, mode: undefined, kind: 'absent', linkTarget: undefined, digest: undefined };
  }

  async recordAncestorKinds(relative, preCommand = undefined) {
    if (path.isAbsolute(relative)) return;
    const parts = String(relative ?? '').split('/').filter(part => part.length > 0);
    for (let length = 1; length < parts.length; length += 1) {
      const prefix = parts.slice(0, length).join('/');
      if (this.ancestorSnapshots.has(prefix)) continue;
      // A covering deletion scope is the repository as it stood when this overlay first
      // removed the path: a later editor save is not the ancestor the worker wrote beneath
      // (v0.6.4 H10).
      const fromScope = this.baseFromCoveringDeletionScope(prefix);
      if (fromScope !== undefined) {
        this.ancestorSnapshots.set(prefix, fromScope.kind);
        continue;
      }
      // A pre-command snapshot is the repository as it stood when the command started: a save
      // an editor made while the command ran is not the ancestor this worker wrote beneath
      // (Round-4 T09).
      const kind = preCommand === undefined
        ? await entryKindAt(path.join(this.repoRoot, prefix))
        : (preCommand.get(prefix)?.kind
          ?? (coarseRecordCovers(preCommand, prefix) ? 'unknown' : 'absent'));
      this.ancestorSnapshots.set(prefix, kind);
    }
  }

  /**
   * Record the ancestor entry kinds and destination bases of every path the upper layer
   * holds.
   *
   * A shell command (`mkdir f && echo A > f/child`) writes into the overlay without going
   * through the file tools, so it recorded neither an ancestor kind nor a destination base:
   * the apply-time revalidation then found no record for `f` and `rm -rf`'d the regular file
   * a user had saved there (Round-3 R11), and a staged shell leaf had no recorded entry kind
   * to compare a live directory against (Round-3 R12). The overlay never writes the
   * repository itself — the shell
   * mounts it read-only beneath the overlay — so the repository's entry kinds are still the
   * pre-mutation state when the command finishes, and walking the upper layer afterwards
   * records exactly what the file-tool writes record before their copy-up. First record
   * wins, so a kind a write or an earlier command recorded stays.
   *
   * @returns {Promise<void>}
   */
  async recordUpperAncestors(preCommand = undefined) {
    const walk = async (dir, relDir) => {
      const entries = await fsp.readdir(dir, { withFileTypes: true }).catch(() => []);
      for (const entry of entries) {
        // The opacity marker names the directory it sits in, not a path of its own.
        if (entry.name === '.wh..wh..opq') continue;
        if (entry.name.startsWith('.wh.')) {
          // A `.wh.<name>` marker deletes that path: its deletion scope is the repository
          // tree it stood for when the command removed it (Round-3 R14).
          const target = relDir.length > 0 ? `${relDir}/${entry.name.slice(4)}` : entry.name.slice(4);
          await this.captureDeletionScope(target, preCommand);
          // The deleted path's own pre-deletion snapshot is retained (Round-4 T15): a worker
          // that removes `f` and later recreates it (`write('f', 'A')`) edited from the file
          // that stood there at the removal, not from whatever an editor saved in between.
          await this.recordBaseSnapshot(target, preCommand);
          continue;
        }
        const rel = relDir.length > 0 ? `${relDir}/${entry.name}` : entry.name;
        const upperPath = path.join(dir, entry.name);
        const stat = await lstatOrUndefined(upperPath);
        if (stat === undefined) continue;
        if (stat.isCharacterDevice()) {
          // The overlayfs whiteout for `rel`: the command removed the repository entry here.
          await this.captureDeletionScope(rel, preCommand);
          await this.recordBaseSnapshot(rel, preCommand);
          continue;
        }
        // Both the ancestors and the entry's own base are recorded for a shell-created path,
        // so a command's leaves take part in the same destination checks a file-tool write
        // does (Round-3 R11, R12). The base is the pre-command snapshot, never the live
        // repository after the command: an editor save made while the command ran is a
        // change to conflict with, not the base the worker wrote from (Round-4 T09).
        await this.recordBaseSnapshot(rel, preCommand);
        if (stat.isDirectory()) {
          // `rm -rf d && mkdir d` leaves `d` opaque: the repository tree that stood beneath
          // it at the start of the command is the deletion's whole scope (Round-3 R14).
          if (await isOpaqueUpperDirectory(upperPath)) await this.captureDeletionScope(rel, preCommand);
          await walk(upperPath, rel);
        }
      }
    };
    await walk(this.upper, '');
  }

  /**
   * Capture the deletion scope of `rel` — every repository entry beneath, and including,
   * it — the first time the overlay removes or re-creates that path (Round-3 R14).
   *
   * The repository is unchanged while the overlay works on it (the shell mounts it read-only
   * beneath the overlay, and the file tools write into the upper layer), so reading the
   * repository here is exactly what the worker deleted. First record wins: an earlier scope
   * is the true pre-mutation one.
   *
   * @param {string} rel repository-relative path the overlay removed or re-created
   * @returns {Promise<void>}
   */
  async captureDeletionScope(rel, preCommand = undefined) {
    const trimmed = String(rel ?? '').replace(/^\/+/, '').replace(/\/+$/, '');
    if (trimmed.length === 0 || this.deletionScopes.has(trimmed)) return;
    // Derived from the pre-command snapshot when there is one: an editor save made while the
    // command ran is not part of the tree the worker deleted (Round-4 T09).
    const scope = preCommand === undefined
      ? await collectDeletionScope(this.repoRoot, trimmed)
      : deletionScopeFromSnapshot(preCommand, trimmed);
    // A later removal (of an ancestor, a descendant, or this path again under another root)
    // samples a live repository in which an editor may already have saved. Earlier evidence
    // is the first-seen truth and must win over that later observation (v0.6.5 N06).
    this.reconcileDeletionScopeEvidence(trimmed, scope);
    this.deletionScopes.set(trimmed, scope);
  }

  /**
   * Reconcile a freshly captured deletion scope with chronologically earlier evidence
   * (v0.6.5 N06).
   *
   * Two removals can overlap in either direction: an ancestor removed first and a descendant
   * re-created later (`rm -rf f` then `rm -rf f/sub`), or a descendant removed first and the
   * ancestor re-created later (`rm -rf f/sub` then `rm -rf f && mkdir f`). The later removal
   * samples the live repository, where the editor may already have saved something — so any
   * entry an earlier scope (or an earlier per-path base) already recorded as it stood then
   * overrides that later sample, and a path the earlier scope verified absent is not
   * re-introduced by the later observation. A path beneath a coarse ancestor (always-ignored
   * tree or unreadable directory) was never enumerated, so the later entry is kept but marked
   * unverified rather than treated as earlier truth.
   *
   * @param {string} trimmed repository-relative root of the new scope
   * @param {Map<string, { kind: string, digest: string | undefined, mode?: number, bytes?: Buffer, linkTarget?: string, ignoredTree?: boolean, unreadable?: boolean, unverified?: boolean }>} scope the freshly captured scope, mutated in place
   */
  reconcileDeletionScopeEvidence(trimmed, scope) {
    /**
     * Paths inside `scope` already settled by a chronologically earlier scope — whether it
     * supplied the entry, verified the path absent, or left it beneath a coarse ancestor
     * (`unverified`). Every later pass skips them, so the earliest truth strictly wins.
     */
    const reconciledByEarlierScope = new Set();
    for (const [earlierRoot, earlierScope] of this.deletionScopes) {
      // The region of the new scope the earlier scope speaks for: the new root when the
      // earlier scope covers it, the earlier root when it lies inside the new root.
      let subRoot;
      if (earlierRoot === trimmed || trimmed.startsWith(`${earlierRoot}/`)) subRoot = trimmed;
      else if (earlierRoot.startsWith(`${trimmed}/`)) subRoot = earlierRoot;
      else continue;
      const prefix = `${subRoot}/`;
      const inRegion = relPath => relPath === subRoot || relPath.startsWith(prefix);
      for (const relPath of [...scope.keys()]) {
        if (!inRegion(relPath)) continue;
        if (reconciledByEarlierScope.has(relPath)) continue;
        if (earlierScope.has(relPath)) continue;
        if (hasCoarseAncestorInScope(earlierScope, earlierRoot, relPath)) {
          // The earlier scope never enumerated this subtree, so it cannot claim the path was
          // absent: keep the later entry, marked unverified.
          const entry = scope.get(relPath);
          if (entry !== undefined) scope.set(relPath, { ...entry, unverified: true });
          reconciledByEarlierScope.add(relPath);
          continue;
        }
        // The earlier scope verified this path absent; a later live sample does not undo that.
        scope.delete(relPath);
        reconciledByEarlierScope.add(relPath);
      }
      for (const [relPath, entry] of earlierScope) {
        if (!inRegion(relPath)) continue;
        if (reconciledByEarlierScope.has(relPath)) continue;
        scope.set(relPath, { ...entry });
        reconciledByEarlierScope.add(relPath);
      }
    }
    /** Drop later-observed descendants of a path the earlier base says held no children. */
    const purgeStaleDescendants = (baseRel) => {
      const prefix = `${baseRel}/`;
      for (const relPath of [...scope.keys()]) {
        if (!relPath.startsWith(prefix)) continue;
        if (reconciledByEarlierScope.has(relPath)) continue;
        scope.delete(relPath);
      }
    };
    // Individual per-path bases recorded before this removal are the same first-seen truth:
    // overlay them onto paths no earlier scope already reconciled.
    for (const [baseRel, baseRec] of this.baseSnapshots) {
      if (baseRel !== trimmed && !baseRel.startsWith(`${trimmed}/`)) continue;
      if (baseRec.kind === 'unknown' || reconciledByEarlierScope.has(baseRel)) continue;
      if (baseRec.kind === 'absent') {
        scope.delete(baseRel);
        // The path was absent then: any descendants the later sample observed under it
        // appeared afterwards and are not part of the tree the worker removed.
        purgeStaleDescendants(baseRel);
        continue;
      }
      const converted = baseSnapshotScopeEntry(baseRec);
      const existing = scope.get(baseRel);
      // A per-path base knows content, not the tree classification: never drop a coarse flag
      // or a directory's mode the later sample recorded for the same path.
      scope.set(baseRel, {
        ...converted,
        ...(existing?.ignoredTree === true ? { ignoredTree: true } : {}),
        ...(existing?.unreadable === true ? { unreadable: true } : {}),
        ...(converted.mode === undefined && existing?.mode !== undefined ? { mode: existing.mode } : {}),
      });
      // A non-directory base replaced the earlier tree: descendants the later sample saw
      // under it were created after this base and are not first-seen truth.
      if (baseRec.kind !== 'dir') purgeStaleDescendants(baseRel);
    }
  }

  /**
   * Remember the lower-layer state of `relative` the first time it is copied up into the
   * overlay: the bytes, permission bits and entry kind the repository had when this
   * workspace first wrote the path. Never recorded twice — the first copy-up is the base
   * every later edit in this workspace was made against.
   *
   * The kind of every proper ancestor is recorded here too, first write wins (re-audit H07):
   * creating the upper directories for a nested path converts whatever the repository holds
   * there, and a `revalidate` at apply time needs to know what it was when this workspace
   * committed to that shape.
   *
   * The path's own kind is recorded for the same reason (Round-3 R12): a directory the
   * editor created at this path after the write and a directory this workspace replaced
   * (`rm -r d && touch d`) both leave a directory in the repository, and only the recorded
   * kind tells the apply which of the two it is looking at — a directory that appeared
   * externally is kept instead of being removed for the staged file, while the workspace's
   * own replacement still lands.
   *
   * @param {string} relative repository-relative path (must be inside the repository)
   * @returns {Promise<void>}
   */
  async recordBaseSnapshot(relative, preCommand = undefined) {
    await this.recordAncestorKinds(relative, preCommand);
    if (path.isAbsolute(relative)) return;
    if (this.baseSnapshots.has(relative)) {
      // A directory base recorded by an earlier write (`echo x > f/tmp` records `f` as a
      // directory) that this command has since replaced with a leaf or deleted
      // (`rm -rf f && echo A > f`) still owes the apply its deletion scope: the has-check
      // below returned before capturing one, so a live `f/new` the editor added afterwards
      // would be removed with no conflict (v0.6.4 H09). Capture it here, first record wins.
      if (this.baseSnapshots.get(relative)?.kind === 'dir' && !this.deletionScopes.has(relative)) {
        const upperStat = await lstatOrUndefined(path.join(this.upper, relative));
        if (upperStat?.isDirectory() !== true) await this.captureDeletionScope(relative, preCommand);
      }
      return;
    }
    // A path beneath a tree this overlay already removed (`rm -rf f` then `write('f/old')` or
    // `write('f/new')`) takes its base from that removal's scope: the live repository may
    // already hold an editor's save, and sampling it would call the editor's bytes the base
    // the worker edited from (v0.6.4 H10).
    const fromScope = this.baseFromCoveringDeletionScope(relative);
    if (fromScope !== undefined) {
      this.baseSnapshots.set(relative, fromScope);
      return;
    }
    // A path whose repository entry was a directory and which this overlay now holds as a
    // leaf (`rm -rf f && echo A > f`, `ln -s target f`, Round-4 T12) replaced that whole
    // subtree: capture it at mutation time, so the apply can tell the worker's own removal
    // from entries the editor added or changed under the tree afterwards. First record wins,
    // and the pre-command snapshot is the tree as it stood before the mutation (T09).
    const recordedKind = preCommand === undefined
      ? await entryKindAt(path.join(this.repoRoot, relative))
      : (preCommand.get(relative)?.kind
        ?? (coarseRecordCovers(preCommand, relative) ? 'unknown' : 'absent'));
    if (recordedKind === 'dir') {
      // Only a path the overlay now holds as something other than a directory replaces the
      // tree: a staged directory over an existing one (`rm -rf d && mkdir d`) is handled by
      // the opaque/re-created-directory scope, and merely writing through an untouched
      // directory (`d/new`) deletes nothing at `d`.
      const upperStat = await lstatOrUndefined(path.join(this.upper, relative));
      if (upperStat?.isDirectory() !== true) await this.captureDeletionScope(relative, preCommand);
    }
    if (preCommand !== undefined) {
      // The repository as the command found it: an editor save made while the command ran is
      // a change to conflict with, not the base (Round-4 T09). `linkTarget` records a
      // symlink's own target text, so a symlink base can be compared as content too
      // (Round-4 T11).
      const entry = preCommand.get(relative);
      if (entry === undefined && coarseRecordCovers(preCommand, relative)) {
        // Beneath a coarse subtree the pre-command snapshot never enumerated (an over-budget
        // always-ignored tree or an unreadable directory): `unknown`, never a false `absent`
        // that would let a rebuild overwrite an editor's save (v0.6.5 N07/N20).
        this.baseSnapshots.set(relative, { bytes: undefined, mode: undefined, kind: 'unknown', linkTarget: undefined, digest: undefined });
        return;
      }
      this.baseSnapshots.set(relative, {
        bytes: entry?.bytes,
        // Only a regular file's permission bits are a base this workspace could have edited:
        // a directory's or link's own mode is not what a staged file's mode deltas from.
        mode: entry?.kind === 'file' ? entry.mode : undefined,
        kind: entry?.kind ?? 'absent',
        linkTarget: entry?.linkTarget,
        // The content digest is recorded alongside the bytes (v0.6.4 H12): a gitignored file
        // is hashed by the pre-command snapshot without keeping its bytes, and a base check
        // still has to notice an editor save that changed it.
        digest: entry?.kind === 'file' ? entry.digest : undefined,
      });
      return;
    }
    const lowerPath = path.join(this.repoRoot, relative);
    const stat = await lstatOrUndefined(lowerPath);
    const kind = stat === undefined ? 'absent' : entryKindOf(stat);
    if (stat === undefined || !stat.isFile()) {
      const linkTarget = stat?.isSymbolicLink() === true ? await fsp.readlink(lowerPath).catch(() => undefined) : undefined;
      this.baseSnapshots.set(relative, { bytes: undefined, mode: undefined, kind, linkTarget, digest: undefined });
      return;
    }
    const bytes = await fsp.readFile(lowerPath).catch(() => undefined);
    const digest = bytes === undefined ? undefined : sha256Hex(bytes);
    this.baseSnapshots.set(relative, { bytes, mode: stat.mode & 0o777, kind, linkTarget: undefined, digest });
  }

  /**
   * Clear the upper-layer deletion markers standing between the overlay's root and
   * `relative`, so a path the worker removed can be written again (re-audit M07).
   *
   * `rm f` inside the overlay leaves a whiteout at `f` — a `0/0` character device, or a
   * `.wh.f` marker in a hand-made overlay — and the file tools write straight into the upper
   * layer: `write('f/child')` hit EEXIST on the whiteout and `write('f')` hit EACCES, so the
   * deletion applied and the new content never did. Each marker is parked outside the upper
   * layer (not destroyed yet) and put back if the write fails, so a failed recreation keeps
   * the deletion exactly as it was.
   *
   * A cleared ancestor becomes a directory this workspace created where the lower tree was
   * deleted; the caller marks it opaque, because the whiteout that hid the lower tree is gone
   * and `d/old` would otherwise reappear beneath the recreated `d` (re-audit M07/M08).
   *
   * The parent directories a write creates are tracked as well (Round-3 R18): a write that
   * fails after `mkdir -p` — `rm f` then `write('f/sub/<260-char-name>')`, where the last
   * component is too long for the filesystem — used to leave the empty `f/sub` behind in the
   * upper layer, so the failed write still landed as a directory change with no modified
   * paths. `restore` now removes every directory this attempt created, deepest first, before
   * it puts the parked markers back: the deletion stays in force exactly as it was.
   *
   * @param {string} relative repository-relative path about to be created
   * @returns {Promise<{
   *   clearedAncestors: string[],
   *   ensureParentDirectory: (dir: string) => Promise<void>,
   *   markOpaque: () => Promise<void>,
   *   restore: () => Promise<void>,
   *   commit: () => Promise<void>,
   * }>}
   */
  async clearUpperDeletions(relative) {
    const segments = String(relative ?? '').split('/').filter(segment => segment.length > 0);
    const scratch = path.join(this.root, 'cleared-deletions');
    /** Each marker moved out of the upper layer: `from` is where it went back to. */
    const aside = [];
    const clearedAncestors = [];
    let parent = this.upper;
    for (let index = 0; index < segments.length; index += 1) {
      const name = segments[index] ?? '';
      const marker = await upperDeletionMarker(parent, name);
      if (marker !== undefined) {
        try {
          await fsp.mkdir(scratch, { recursive: true });
          const parked = path.join(scratch, `${aside.length}-${path.basename(marker.markerPath)}`);
          await fsp.rename(marker.markerPath, parked);
          aside.push({ from: marker.markerPath, to: parked });
          if (index < segments.length - 1) clearedAncestors.push(path.join(parent, name));
        } catch {
          /* a marker that cannot be moved stays and the write below reports the failure */
        }
      }
      parent = path.join(parent, name);
    }
    /** Opaque markers this write added, so a rollback can take exactly those out again. */
    const markedOpaque = [];
    /** Deletion scopes this write captured, dropped again if the write fails (Round-3 R14). */
    const capturedScopes = [];
    /** Parent directories this write created beneath the overlay root, shallowest first (Round-3 R18). */
    const createdParents = [];
    return {
      clearedAncestors,
      /**
       * Create the parent directories of the entry about to be written, recording the ones
       * that did not exist yet so a failed write can take exactly those out again
       * (Round-3 R18).
       *
       * A component that exists as something other than a directory is handed to `mkdir -p`
       * so the failure carries Node's own `ENOTDIR`/`EEXIST` rather than a guess here.
       */
      ensureParentDirectory: async (dir) => {
        const rel = path.relative(this.upper, dir);
        if (rel.length === 0 || rel.startsWith('..') || path.isAbsolute(rel)) {
          await fsp.mkdir(dir, { recursive: true });
          return;
        }
        let current = this.upper;
        for (const part of rel.split(path.sep)) {
          if (part.length === 0 || part === '.') continue;
          current = path.join(current, part);
          const stat = await lstatOrUndefined(current);
          if (stat === undefined) {
            await fsp.mkdir(current);
            createdParents.push(current);
            continue;
          }
          if (stat.isDirectory()) continue;
          // A non-directory stands where a parent directory goes: let mkdir report it.
          await fsp.mkdir(dir, { recursive: true });
          return;
        }
      },
      /**
       * Mark each recreated ancestor opaque: the whiteout that hid the lower tree was cleared,
       * and without the opaque state the deleted entries would reappear beneath it. Called
       * after the directories exist and before the entry itself is written.
       *
       * The repository is still untouched at this point, so the tree each recreated
       * directory shadows is captured as the deletion scope of that recreate: an entry the
       * editor adds under it afterwards is not part of the deletion (Round-3 R14).
       */
      markOpaque: async () => {
        for (const dir of clearedAncestors) {
          const markerPath = path.join(dir, '.wh..wh..opq');
          const preexisting = (await lstatOrUndefined(markerPath)) !== undefined;
          await markUpperDirectoryOpaque(dir);
          if (!preexisting) markedOpaque.push(markerPath);
          const relDir = path.relative(this.upper, dir).split(path.sep).join('/');
          if (relDir.length > 0 && !this.deletionScopes.has(relDir)) {
            const scope = await collectDeletionScope(this.repoRoot, relDir);
            // A recreate captured here samples the live repository, where an editor may have
            // saved since an earlier removal of this path or a descendant: reconcile against
            // that first-seen evidence before storing the scope (v0.6.5 review).
            this.reconcileDeletionScopeEvidence(relDir, scope);
            this.deletionScopes.set(relDir, scope);
            capturedScopes.push(relDir);
          }
        }
      },
      // Put every marker back: a recreation that failed leaves the deletion in force.
      restore: async () => {
        // A scope captured by a recreate that did not happen is stale: the path is still
        // deleted, so the next attempt has to capture the tree the repository holds then.
        for (const relDir of capturedScopes) this.deletionScopes.delete(relDir);
        for (const markerPath of [...markedOpaque].reverse()) {
          await fsp.rm(markerPath, { force: true }).catch(() => {});
        }
        // A directory this write created — where a cleared marker stood, or a parent the
        // failed entry never arrived in — goes first, deepest first and only while empty:
        // never a directory holding new content. Removing `f/sub` is what lets the parent `f`
        // go again, so the parked whiteout can be put back where it was (Round-3 R18).
        const created = [...new Set([...clearedAncestors, ...createdParents])];
        created.sort((left, right) => right.split(path.sep).length - left.split(path.sep).length);
        for (const dir of created) {
          await fsp.rmdir(dir).catch(() => {});
        }
        for (const entry of [...aside].reverse()) {
          await fsp.rename(entry.to, entry.from).catch(() => {});
        }
      },
      // The path is recreated: the deletion the markers recorded is superseded.
      commit: async () => {
        if (aside.length > 0) {
          await fsp.rm(scratch, { recursive: true, force: true }).catch(() => {});
        }
      },
    };
  }

  setAuthorizer(authorizer) {
    this.authorizer = authorizer;
  }

  async dispose() {
    // Restore unreadable directory bits first: an overlayfs `userxattr` mount leaves its
    // `run-N/work/work` at mode `000`, and a plain `rm -r` cannot descend into it — which
    // is how workspace trees used to leak in `/tmp`.
    await removeTree(this.root);
  }

  resolveRead(rel) {
    const { absolute, relative } = normalizeRel(rel, this.repoRoot);
    return { absolute, relative };
  }

  /**
   * The real path a repository-relative path names, following symlinks from the workspace's
   * upper layer or from the repository itself. A component that exists in `upper` shadows
   * the repository's copy — a link the worker just created is the one that decides where
   * the path goes. Components are walked one at a time so a symlinked *ancestor* is caught
   * (`link/secret.txt`, not just `link`), and the result is canonicalized for links further
   * along the target.
   *
   * `undefined` when the link chain loops: there is no real path to place the operation at.
   */
  canonicalInside(absolute, relative) {
    const parts = relative.split('/').filter(part => part.length > 0);
    for (let index = 0; index < parts.length; index += 1) {
      const prefix = parts.slice(0, index + 1);
      const logical = path.join(this.repoRoot, ...prefix);
      const upperPath = path.join(this.upper, ...prefix);
      const upperStat = lstatSyncOrUndefined(upperPath);
      if (upperStat !== undefined) {
        if (upperStat.isSymbolicLink()) return followLogicalLink(logical, upperPath, parts.slice(index + 1));
        // A real entry in the upper layer shadows the repository's copy: no symlink here.
        continue;
      }
      const stat = lstatSyncOrUndefined(logical);
      if (stat === undefined) break;
      if (stat.isSymbolicLink()) return followLogicalLink(logical, logical, parts.slice(index + 1));
    }
    return canonicalizeExisting(absolute);
  }

  /**
   * What `rel` names: `{ raw, absolute, relative, inside }`. A path that stays inside the
   * repository is returned with its canonical absolute and relative forms, so a symlink
   * (`ext -> /outside`, `hooks -> .git/hooks`) can never make an outside target look local
   * or smuggle a write into `.git/`. A path that leaves the repository — lexically or
   * through a symlink — is reported `inside: false` with the real path it names, so
   * `read`/`edit`/`write` must pass it through the authorizer as an external file op.
   * A path that runs through a symlink **loop** (`a -> b -> a`) has no real path at all:
   * `resolveTarget` throws `symlink loop: <raw>` instead of guessing one inside the
   * repository (the write would otherwise land in the overlay and vanish at apply time).
   */
  resolveTarget(rel) {
    const raw = String(rel ?? '').trim();
    if (raw.length === 0) throw new Error('path must not be empty');
    let lexical = path.isAbsolute(raw) ? path.normalize(raw) : path.resolve(this.repoRoot, raw);
    if (!isInsideRoot(this.repoRoot, lexical)) {
      // A path that reaches the repository through a symlinked parent — a `cwd` given as
      // `/link/repo` for a repository at `/real/repo` — is lexically outside the repository
      // but canonically inside it. Retry with the canonical path, so the operation stays in
      // the overlay instead of being misclassified as an external file op (which would
      // bypass the overlay and read or write the real repository directly).
      const canonical = path.isAbsolute(raw) ? canonicalizeExisting(lexical) : lexical;
      if (canonical === undefined) throw new Error(`symlink loop: ${raw}`);
      if (!isInsideRoot(this.repoRoot, canonical)) {
        return { raw, absolute: lexical, relative: raw, inside: false };
      }
      lexical = canonical;
    }
    const lexicalRelative = path.relative(this.repoRoot, lexical).replace(/\\/g, '/');
    if (hasGitComponent(lexicalRelative)) {
      throw new Error(`refusing to touch files inside .git/ internals: ${raw}`);
    }
    // Lexically inside, but the path may run through a symlink — one the repository already
    // had, or one this workspace created in its upper layer — that leaves the repository.
    // A loop (`a -> b -> a`) has no real path to write at: refuse it outright instead of
    // letting the write land in the overlay and vanish when the change is applied.
    const canonical = this.canonicalInside(lexical, lexicalRelative);
    if (canonical === undefined) throw new Error(`symlink loop: ${raw}`);
    if (!isInsideRoot(this.repoRoot, canonical)) {
      return { raw, absolute: canonical, relative: raw, inside: false };
    }
    const canonicalRelative = path.relative(this.repoRoot, canonical).replace(/\\/g, '/');
    if (hasGitComponent(canonicalRelative)) {
      throw new Error(`refusing to touch files inside .git/ internals: ${raw}`);
    }
    return { raw, absolute: canonical, relative: canonicalRelative, inside: true };
  }

  /**
   * Whether writing `rel` in the repository would land outside it: an existing symlink on
   * the way (or, with `includeDestination`, the destination itself) redirects the write.
   * A change's own symlink is created after its destination is removed, so replacing a link
   * only needs its parent checked.
   */
  writeEscapesRepo(rel, includeDestination = true) {
    return writeEscapesRepo(this.repoRoot, rel, includeDestination);
  }

  async authorizeExternal(op, absolute, raw) {
    if (typeof this.authorizer !== 'function') return { ok: true };
    return this.authorizer({
      kind: 'external_file_op',
      op,
      path: absolute,
      repo_root: this.repoRoot,
    }, raw);
  }

  /**
   * The upper- and lower-layer paths for a repository-relative path — the one
   * `resolveTarget` already proved is inside the repository. The raw argument is never
   * re-parsed: a path that reached the repository through a symlinked parent (or through a
   * symlink inside it) has a raw form `normalizeRel` would reject, and its relative path is
   * what names the entry in both layers.
   */
  effectivePaths(relative) {
    return {
      lowerPath: path.join(this.repoRoot, relative),
      upperPath: path.join(this.upper, relative),
      relative,
    };
  }

  /**
   * What the overlay's view of `relative` is right now: the upper entry when there is one
   * (a whiteout char-device means the path was deleted, so it is absent), otherwise the
   * repository's own entry. Lets a write refuse a destination that is a directory up front,
   * instead of failing later at apply time with `EISDIR`.
   * @param {string} relative repository-relative path
   * @returns {Promise<'absent' | 'file' | 'dir' | 'other'>}
   */
  async effectiveEntryKind(relative) {
    const { lowerPath, upperPath } = this.effectivePaths(relative);
    const upperStat = await lstatOrUndefined(upperPath);
    if (upperStat !== undefined) {
      if (upperStat.isCharacterDevice()) return 'absent';
      if (upperStat.isDirectory()) return 'dir';
      return upperStat.isFile() ? 'file' : 'other';
    }
    const lowerStat = await lstatOrUndefined(lowerPath);
    if (lowerStat === undefined) return 'absent';
    if (lowerStat.isDirectory()) return 'dir';
    return lowerStat.isFile() ? 'file' : 'other';
  }

  /**
   * The bytes `rel` names in the overlay's live view.
   *
   * The path resolves through {@link resolveEffectiveEntry}, the same merged-view walk
   * `grep` uses: an upper edit shadows the repository's copy, a `.wh.<name>` marker or a
   * char-device whiteout deletes it, and an opaque upper directory (the shape `rm -rf d &&
   * mkdir d` leaves) drops everything the repository still holds beneath it. The bytes then
   * come from one descriptor ({@link readFileBounded}), so the file's type and size are
   * checked on the handle actually read.
   */
  async readEffective(rel) {
    const target = this.resolveTarget(rel);
    if (!target.inside) {
      const decision = await this.authorizeExternal('read', target.absolute, target.raw);
      if (!decision.ok) throw new Error(decision.reason ?? 'unsafe action denied');
      const bounded = await readFileBounded(target.absolute, MAX_EFFECTIVE_READ_BYTES);
      if (bounded.ok === false) throw new Error(readEffectiveFailure(target.raw, bounded));
      return { bytes: bounded.bytes, relative: target.raw, path: target.absolute, external: true };
    }
    // The relative path comes from `resolveTarget`, which already canonicalized symlinks and
    // proved the path is inside the repository: the raw argument itself may be a
    // symlinked-cwd absolute path `normalizeRel` would reject.
    const { relative } = this.effectivePaths(target.relative);
    const entry = await resolveEffectiveEntry(this, relative);
    if (entry === undefined) throw new Error(`file not found: ${rel}`);
    if (entry.kind === 'dir') throw new Error(`${rel} is a directory`);
    if (entry.kind !== 'file') throw new Error(`${rel} is not a regular file`);
    const bounded = await readFileBounded(entry.absolute, MAX_EFFECTIVE_READ_BYTES);
    if (bounded.ok === false) throw new Error(readEffectiveFailure(rel, bounded));
    return {
      bytes: bounded.bytes,
      relative,
      path: entry.absolute,
      // An entry that only the upper layer holds is the worker's own creation.
      external: entry.absolute.startsWith(`${this.upper}${path.sep}`) ? undefined : false,
    };
  }

  async read(rel, startLine, endLine) {
    const trimmed = String(rel ?? '').trim();
    let readResult;
    try {
      readResult = await this.readEffective(trimmed);
    } catch (error) {
      return { content: `Error: Read ${trimmed}: ${error.message}`, summary: `Read ${trimmed}`, isError: true };
    }
    const { bytes, relative } = readResult;
    const start = startLine === undefined || startLine === null ? 1 : Number(startLine);
    if (!Number.isSafeInteger(start) || start < 1) {
      return { content: `Error: start_line must be >= 1, got ${startLine}`, summary: `Read ${trimmed}`, isError: true };
    }
    let requestedEnd;
    if (endLine === undefined || endLine === null) requestedEnd = start + DEFAULT_READ_MAX_LINES - 1;
    else requestedEnd = Number(endLine);
    if (!Number.isSafeInteger(requestedEnd) || requestedEnd < 1) {
      return { content: `Error: end_line must be >= 1, got ${endLine}`, summary: `Read ${trimmed}`, isError: true };
    }
    if (requestedEnd < start) {
      return { content: `Error: end_line (${requestedEnd}) must be >= start_line (${start})`, summary: `Read ${trimmed}`, isError: true };
    }
    if (bytes.subarray(0, Math.min(bytes.length, BINARY_PROBE_BYTES)).includes(0)) {
      const size = formatSize(bytes.length);
      return { content: `Error: binary file '${trimmed}' (${size}) cannot be read as text`, summary: `Read ${trimmed} (binary, ${size})`, isError: true };
    }
    if (bytes.length === 0) {
      return { content: `[${trimmed}: empty file (0 B)]`, summary: `${trimmed} (empty)`, isError: false };
    }
    const text = bytes.toString('utf8');
    const lines = text.split(/\r?\n/);
    if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
    const totalLines = lines.length;
    if (start > totalLines) {
      return { content: `Error: start_line ${start} exceeds file length (${totalLines} lines)`, summary: `Read ${trimmed}`, isError: true };
    }
    const cappedEnd = Math.min(requestedEnd, start + DEFAULT_READ_MAX_LINES - 1, totalLines);
    let body = '';
    let actualEnd = start - 1;
    for (let lineNo = start; lineNo <= cappedEnd; lineNo += 1) {
      const formatted = `L${lineNo}: ${lines[lineNo - 1]}\n`;
      if (body.length > 0 && body.length + formatted.length > DEFAULT_READ_MAX_BYTES) break;
      if (body.length === 0 && formatted.length > DEFAULT_READ_MAX_BYTES) {
        body += `${formatted.slice(0, DEFAULT_READ_MAX_BYTES - 32)}... [line truncated]\n`;
        actualEnd = lineNo;
        break;
      }
      body += formatted;
      actualEnd = lineNo;
    }
    const truncated = start > 1 || actualEnd < totalLines;
    const lineCount = actualEnd - start + 1;
    const content = truncated
      ? `[${trimmed}: lines ${start}-${actualEnd} of ${totalLines}]\n${body}`
      : body;
    return {
      content,
      summary: `${relative}:${start}-${actualEnd} (${lineCount} lines)`,
      isError: false,
    };
  }

  /**
   * Search repository file contents for lines matching a regular expression, returning
   * `path:line:text` matches in repository-path order. Read-only, so it is callable in
   * every workspace kind (scout/audit and modify) with no safety screening.
   *
   * The search sees the overlay's live view: an edit or new file in `upper` shadows the
   * repository's copy, and a whiteout hides it. It never follows a symlink (directories are
   * walked with `lstat`, and an explicit `path` that is a link is canonicalized and refused
   * when it leaves the repository or enters `.git/`), skips hidden and binary files, and
   * honours `.gitignore` / `.git/info/exclude` (through the neutralised `check-ignore`
   * above, so a repository's `core.fsmonitor` can never run) plus `.ignore` files.
   *
   * Line matching runs in a `worker_threads` worker ({@link GrepLineMatcher}) so a catastrophic
   * pattern (`(a+)+$`) cannot freeze the host event loop: `options.signal` and
   * `options.timeoutMs` (default {@link GREP_SEARCH_TIMEOUT_MS}) both terminate the worker and
   * end the search with an error instead of a hang.
   *
   * @param {Record<string, unknown>} args
   * @param {{ signal?: AbortSignal, timeoutMs?: number }} [options]
   * @returns {Promise<{ content: string, summary: string, isError: boolean }>}
   */
  async grep(args, { signal, timeoutMs } = {}) {
    const pattern = typeof args?.pattern === 'string' ? args.pattern : '';
    if (pattern.length === 0) {
      return { content: 'Error: grep: pattern must not be empty', summary: 'grep', isError: true };
    }
    const clippedPattern = clipSummary(pattern, GREP_PATTERN_SUMMARY_CHARS);
    const fail = (message) => ({
      content: `Error: grep: ${message}`,
      summary: `${clippedPattern} (error)`,
      isError: true,
    });
    const cancelled = {
      content: 'Error: grep search cancelled',
      summary: `${clippedPattern} (cancelled)`,
      isError: true,
    };
    if (signal?.aborted) return cancelled;

    const compiled = compileGrepPattern(pattern);
    if (compiled.error !== undefined) return fail(compiled.error);
    const regex = compiled.regex;

    const globs = compileGrepGlobs(args?.glob);
    if (globs.error !== undefined) return fail(globs.error);

    let maxMatches = GREP_DEFAULT_MAX_MATCHES;
    if (args?.max_matches !== undefined && args?.max_matches !== null) {
      const requested = Number(args.max_matches);
      if (!Number.isSafeInteger(requested) || requested < 1) {
        return fail(`max_matches must be >= 1, got ${String(args.max_matches)}`);
      }
      maxMatches = Math.min(requested, GREP_MAX_MATCHES);
    }
    let offset = 0;
    if (args?.offset !== undefined && args?.offset !== null) {
      const requested = Number(args.offset);
      if (!Number.isSafeInteger(requested) || requested < 0) {
        return fail(`offset must be >= 0, got ${String(args.offset)}`);
      }
      offset = requested;
    }

    const rawPath = String(args?.path ?? '').trim() || '.';
    let lexical = path.isAbsolute(rawPath) ? path.normalize(rawPath) : path.resolve(this.repoRoot, rawPath);
    if (!isInsideRoot(this.repoRoot, lexical, true) && path.isAbsolute(rawPath)) {
      // A path that reaches the repository through a symlinked parent is lexically outside
      // but canonically inside: retry with the canonical path, as `resolveTarget` does.
      const canonicalRaw = canonicalizeExisting(lexical);
      if (canonicalRaw !== undefined && isInsideRoot(this.repoRoot, canonicalRaw, true)) lexical = canonicalRaw;
    }
    const scopeReason = `path ${rawPath} is outside the repository workspace or inside .git/; ${GREP_PATH_SCOPE_REASON}`;
    if (!isInsideRoot(this.repoRoot, lexical, true)) return fail(scopeReason);
    const relative = path.relative(this.repoRoot, lexical).replace(/\\/g, '/');
    if (relative.length > 0 && hasGitComponent(relative)) return fail(scopeReason);

    // What the overlay's live view of the target is. Every segment is resolved through the
    // merged view — upper entries shadow the repository's, a char-device whiteout or a
    // `.wh.<name>` marker deletes the lower entry, and an opaque upper directory drops the
    // whole lower layer beneath it — so a path the overlay deleted is missing here even
    // though the repository itself still holds it.
    const missingPath = () => fail(`path ${rawPath} does not exist inside the repository workspace`);
    // The same merged-view resolver `read` and image pins use: every segment is resolved
    // through the overlay, so a path the overlay deleted — or an upper file/symlink that
    // shadows a repository directory — is missing here.
    const chosen = await resolveEffectiveEntry(this, relative);
    if (chosen === undefined) return missingPath();
    const chosenPath = chosen.absolute;
    const chosenStat = await lstatOrUndefined(chosenPath);
    if (chosenStat === undefined) return missingPath();
    // An explicit `path` that is itself a symlink is resolved once, so a link pointing
    // outside the repository (or into `.git/`) is refused instead of searched.
    let resolvedPath = chosenPath;
    let resolvedStat = chosenStat;
    if (entryKindOf(chosenStat) === 'symlink') {
      try {
        resolvedPath = fs.realpathSync(chosenPath);
        resolvedStat = fs.statSync(resolvedPath);
      } catch {
        resolvedPath = chosenPath;
        resolvedStat = undefined;
      }
    }
    let canonicalRelative;
    if (relative.length > 0) {
      let canonical;
      try {
        canonical = fs.realpathSync(resolvedPath);
      } catch {
        canonical = undefined;
      }
      if (canonical !== undefined && isInsideRoot(this.repoRoot, canonical, true)) {
        canonicalRelative = path.relative(this.repoRoot, canonical).replace(/\\/g, '/');
      } else if (canonical !== undefined && isInsideRoot(this.upper, canonical, true)) {
        canonicalRelative = path.relative(this.upper, canonical).replace(/\\/g, '/');
      }
      const insideGit = canonicalRelative !== undefined && canonicalRelative.length > 0
        && hasGitComponent(canonicalRelative);
      if (canonicalRelative === undefined || insideGit) {
        if (resolvedStat?.isDirectory() === true) {
          return fail(`path ${rawPath} cannot be searched: resolved symlink escapes repository workspace or enters .git/`);
        }
        return fail(`path ${relative} resolves outside the repository workspace`);
      }
      // A symlink's canonical target is what the search descends into, so it has to be
      // visible in the merged overlay view too: an overlay that deleted the target (a
      // `.wh.src` marker, a char-device whiteout, an opaque parent) while the link stays
      // intact would otherwise leak the deleted tree through `srclink`. The canonical path
      // is resolved segment by segment exactly as the requested path was above.
      if (canonicalRelative.length > 0 && canonicalRelative !== relative) {
        const canonicalSegments = canonicalRelative.split('/');
        let walkedCanonical = '';
        let canonicalOpaque = false;
        for (let index = 0; index < canonicalSegments.length; index += 1) {
          const segment = canonicalSegments[index] ?? '';
          const view = await readEffectiveDirectoryView(this, walkedCanonical, canonicalOpaque);
          canonicalOpaque = view.opaque;
          const entry = view.entries.get(segment);
          if (entry === undefined) return missingPath();
          const isLeaf = index === canonicalSegments.length - 1;
          // Every segment on the way is a directory in the merged view, and a directory
          // target has to still be a directory there (a whiteout of `src` leaves nothing
          // to walk).
          if (!isLeaf && entry.kind !== 'dir') return missingPath();
          if (isLeaf && resolvedStat?.isDirectory() === true && entry.kind !== 'dir') return missingPath();
          walkedCanonical = walkedCanonical.length === 0 ? segment : `${walkedCanonical}/${segment}`;
        }
      }
    }
    // A target that is not a regular file or a directory — a FIFO, a socket, a device node —
    // would block or misbehave on `readFile` (a FIFO with no writer never returns EOF), so it
    // is refused here, before anything is opened.
    if (resolvedStat === undefined) return missingPath();
    if (resolvedStat.isDirectory() !== true && resolvedStat.isFile() !== true) {
      return fail(`path ${rawPath} is not a regular file or directory`);
    }

    const candidates = [];
    let explicitFile = false;
    if (resolvedStat.isDirectory() !== true) {
      explicitFile = true;
      if (globAllowsPath(globs, relative)) candidates.push({ rel: relative, absolute: resolvedPath });
    } else {
      // Directory walk: the active ignore rules grow per directory (a deeper `.ignore` or
      // `.gitignore` overrides an ancestor's) and are unwound on the way out.
      const activeRules = [];
      /**
       * The `!` negations an overlay-written `.gitignore` contributed. The repository's
       * own copy of that file is what `git check-ignore` reads (the overlay is invisible
       * to git), so these rules are remembered to keep their un-ignored files out of the
       * later ignore query.
       */
      const overlayNegations = [];
      const walk = async (relativeDir, inheritedOpaque = false) => {
        const depth = activeRules.length;
        const upperDir = relativeDir.length === 0 ? this.upper : path.join(this.upper, relativeDir);
        const lowerDir = relativeDir.length === 0 ? this.repoRoot : path.join(this.repoRoot, relativeDir);
        const ignoreText = await readOverlayTextFile(upperDir, lowerDir, '.ignore');
        if (ignoreText !== undefined) activeRules.push(...parseIgnoreRules(ignoreText, relativeDir));
        // `.gitignore` is read through the merged view, so a directory rule in the
        // repository's own file (`node_modules/`, `dist/`, `target/`) prunes the subtree
        // before descending, an upper file shadows the lower one in the same directory
        // (including its `!` negations), and a directory that is not a git work tree — or
        // a host without git — still honours the ignore files it carries.
        const upperGitignore = (await lstatOrUndefined(path.join(upperDir, '.gitignore')))?.isFile() === true;
        const gitignoreText = await readOverlayTextFile(upperDir, lowerDir, '.gitignore');
        if (gitignoreText !== undefined) {
          const gitignoreRules = parseIgnoreRules(gitignoreText, relativeDir);
          activeRules.push(...gitignoreRules);
          if (upperGitignore) {
            for (const rule of gitignoreRules) if (rule.negated) overlayNegations.push(rule);
          }
        }
        // An opaque ancestor hides every lower entry at any depth, so the listing of this
        // level (and of every level below it) drops the lower layer too (re-audit M08).
        const view = await readEffectiveDirectoryView(this, relativeDir, inheritedOpaque);
        const entries = view.entries;
        for (const name of [...entries.keys()].sort()) {
          // Hidden files and directories (`.git` among them) are never searched, so a
          // positive glob can never pull a git object or a dotfile into the results.
          if (name.startsWith('.')) continue;
          const entry = entries.get(name);
          if (entry === undefined) continue;
          if (entry.kind !== 'file' && entry.kind !== 'dir') continue;
          const rel = relativeDir.length === 0 ? name : `${relativeDir}/${name}`;
          if (entry.kind === 'dir') {
            // An always-ignored directory name (`node_modules`, `target`, …) is pruned like
            // `.git`: it is build or dependency output, never part of a search, and no
            // ignore file is needed to say so.
            if (hasGitComponent(rel) || ALWAYS_IGNORED_DIRS.has(name)) continue;
            if (!isIgnoredByRules(activeRules, rel, true)) await walk(rel, view.opaque);
            continue;
          }
          if (!globAllowsPath(globs, rel)) continue;
          if (isIgnoredByRules(activeRules, rel, false)) continue;
          candidates.push({ rel, absolute: entry.absolute });
        }
        activeRules.length = depth;
      };
      // An explicit `path` that is a symlink to a directory inside the repository
      // (`srclink -> src`) is walked at its canonical repository-relative path: the link name
      // is not a directory in either layer, so a walk rooted at it would find nothing.
      const walkRoot = canonicalRelative ?? relative;
      await walk(walkRoot, await upperAncestorOpaque(this, walkRoot));
      if (candidates.length > 0) {
        // A candidate an overlay-written `.gitignore` explicitly un-ignored is left out of
        // the query: git cannot see the overlay's file and would hide it again.
        const query = candidates.filter(candidate => !matchesNegatedRule(overlayNegations, candidate.rel));
        const ignored = query.length === 0
          ? new Set()
          : await gitIgnoredRelPaths(
            this.repoRoot,
            query.map(candidate => candidate.rel),
            { noIndex: true },
          );
        if (ignored !== undefined) {
          for (let index = candidates.length - 1; index >= 0; index -= 1) {
            if (ignored.has(candidates[index].rel)) candidates.splice(index, 1);
          }
        }
      }
      candidates.sort((left, right) => (left.rel < right.rel ? -1 : left.rel > right.rel ? 1 : 0));
    }

    const matchesFooter = `\n… stopped at ${maxMatches} matches; narrow path/glob, raise max_matches, or set offset`;
    const bytesFooter = `\n… stopped at ${GREP_MAX_OUTPUT_BYTES} bytes of output; narrow path/glob or set offset`;
    // Reserve the larger footer up front, so appending it can never push the result past
    // the byte cap.
    const reserveBytes = Math.max(
      Buffer.byteLength(matchesFooter, 'utf8'),
      Buffer.byteLength(bytesFooter, 'utf8'),
    );
    const lines = [];
    const matchedFiles = new Set();
    let bodyBytes = 0;
    let emitted = 0;
    let skipped = 0;
    let truncated;
    // Line matching runs in a worker thread (`grep-worker.js`): a catastrophic pattern such as
    // `(a+)+$` would otherwise block the host's event loop for seconds, with no render and no
    // abort. The matcher owns the caller's `AbortSignal` and the search deadline, and is
    // disposed in the `finally` below so no worker thread outlives the search.
    const matcher = new GrepLineMatcher(regex.source, regex.flags, { signal, timeoutMs });
    try {
      for (const candidate of candidates) {
        if (signal?.aborted) return cancelled;
        // One bounded descriptor read: the file's type and size are checked on the handle
        // actually read, so a 500 MB file is never pulled into memory and a path swapped for
        // a FIFO or a symlink between a stat and a read can neither hang nor redirect it.
        // Oversized or unreadable files inside a walk are skipped silently; an explicitly
        // named one is what the worker asked for, so its failure is reported.
        const bounded = await readFileBounded(candidate.absolute, GREP_MAX_FILE_BYTES);
        if (bounded.ok === false) {
          if (!explicitFile) continue;
          if (bounded.code === 'not-regular') return fail(`path ${candidate.rel} is not a regular file or directory`);
          if (bounded.code === 'too-large') {
            return fail(`${candidate.rel} is too large to search (${bounded.size ?? 'unknown'} bytes; max ${GREP_MAX_FILE_BYTES})`);
          }
          return fail(`failed to read ${candidate.rel}: ${bounded.error}`);
        }
        const bytes = bounded.bytes;
        // A NUL byte makes the file binary: quit it at once, without failing the search.
        if (bytes.includes(0)) continue;
        // Decoding is guarded too: one pathological file must never reject the whole search.
        let text;
        let fileLines;
        try {
          text = bytes.toString('utf8');
          fileLines = text.split('\n');
        } catch (error) {
          if (explicitFile) return fail(`failed to read ${candidate.rel}: ${error.message}`);
          continue;
        }
        // A trailing newline terminates the last line rather than starting an empty one:
        // dropping the phantom element keeps `^$` from matching past the end of the file.
        if (text.endsWith('\n')) fileLines.pop();
        // The trailing-whitespace trim happens before matching, so a pattern anchored on the
        // line end (`$`, `x$`) sees the line exactly as the results print it. `trimEnd()` is
        // a linear scan from the end: a `/\s+$/` regex retries at every offset of a long
        // whitespace run and goes quadratic on a 100,000-space line.
        const values = fileLines.map(line => (line ?? '').trimEnd());
        const outcome = await matcher.matchLines(values);
        if (outcome.cancelled === true) return cancelled;
        if (outcome.timedOut === true) return fail(`search timed out after ${matcher.timeoutMs} ms`);
        if (outcome.error !== undefined) return fail(outcome.error);
        for (const index of outcome.matches ?? []) {
          if (signal?.aborted) return cancelled;
          const value = values[index] ?? '';
          if (skipped < offset) {
            skipped += 1;
            continue;
          }
          if (emitted >= maxMatches) {
            truncated = 'matches';
            break;
          }
          const formatted = `${candidate.rel}:${index + 1}:${clipCodePoints(value, GREP_MAX_LINE_CHARS)}`;
          const cost = (lines.length > 0 ? 1 : 0) + Buffer.byteLength(formatted, 'utf8');
          if (bodyBytes + cost + reserveBytes > GREP_MAX_OUTPUT_BYTES) {
            truncated = 'bytes';
            break;
          }
          lines.push(formatted);
          bodyBytes += cost;
          emitted += 1;
          matchedFiles.add(candidate.rel);
        }
        if (truncated !== undefined) break;
      }
    } finally {
      await matcher.dispose();
    }

    if (emitted === 0) {
      if (offset > 0 && skipped > 0) {
        return {
          content: `no matches at offset ${offset}: the search found ${skipped} match(es) before it`,
          summary: `${clippedPattern} (no matches at offset ${offset})`,
          isError: false,
        };
      }
      return { content: 'no matches', summary: `${clippedPattern} (no matches)`, isError: false };
    }
    const footer = truncated === 'matches' ? matchesFooter : truncated === 'bytes' ? bytesFooter : '';
    return {
      content: `${lines.join('\n')}${footer}`,
      summary: `${clippedPattern} (${emitted}${truncated === undefined ? '' : '+'} matches in ${matchedFiles.size} file(s))`,
      isError: false,
    };
  }

  async edit(rel, target, replacement) {
    const trimmed = String(rel ?? '').trim();
    // Defence in depth: the worker catalog already refuses `edit` in a read-only workspace,
    // and a read-only workspace must not mutate a file even through an external path.
    if (this.readOnly) {
      return { content: `Error: Edit ${trimmed}: workspace is read-only`, summary: `Edit ${trimmed}`, isError: true };
    }
    // Runtime argument validation (review F09): a missing `target` matched the empty string
    // and a missing `replacement` was interpolated as the literal text `undefined`. An
    // explicitly supplied empty replacement is still valid — it deletes the target span.
    if (typeof target !== 'string' || target.length === 0) {
      return { content: `Error: Edit ${trimmed}: target text must not be empty`, summary: `Edit ${trimmed}`, isError: true };
    }
    if (typeof replacement !== 'string') {
      return {
        content: `Error: Edit ${trimmed}: replacement must be a string (use an empty string to delete the target)`,
        summary: `Edit ${trimmed}`,
        isError: true,
      };
    }
    let targetPath;
    let upperPath;
    let relative;
    try {
      targetPath = this.resolveTarget(trimmed);
      if (!targetPath.inside) {
        const decision = await this.authorizeExternal('edit', targetPath.absolute, targetPath.raw);
        if (!decision.ok) {
          return { content: `Error: Edit ${trimmed}: ${decision.reason ?? 'unsafe action denied'}`, summary: `Edit ${trimmed}`, isError: true };
        }
        relative = targetPath.raw;
        upperPath = targetPath.absolute;
      } else {
        const paths = this.effectivePaths(targetPath.relative);
        upperPath = paths.upperPath;
        relative = paths.relative;
      }
    } catch (error) {
      return { content: `Error: Edit ${trimmed}: ${error.message}`, summary: `Edit ${trimmed}`, isError: true };
    }
    // Every proper ancestor has to be a directory in the merged view: creating the upper
    // directories for a nested path would convert a file (or symlink) standing there into a
    // directory and destroy its bytes (review F01).
    if (targetPath.inside === true) {
      const obstruction = await ancestorObstruction(this, relative);
      if (obstruction !== undefined) {
        return {
          content: `Error: Edit ${trimmed}: ${obstruction.relative} is ${ANCESTOR_KIND_LABEL[obstruction.kind] ?? 'not a directory'}, not a directory — remove it before writing beneath it`,
          summary: `Edit ${trimmed}`,
          isError: true,
        };
      }
    }
    let before;
    try {
      const bytes = (await this.readEffective(trimmed)).bytes;
      // A file that is not valid UTF-8 cannot be text-edited without rewriting its invalid
      // bytes as U+FFFD, i.e. corrupting content no edit ever touched (review F07).
      if (!isUtf8RoundTrippable(bytes)) {
        return {
          content: `Error: Edit ${trimmed}: file is not valid UTF-8 — a text edit would replace its non-UTF-8 bytes`,
          summary: `Edit ${trimmed} (not UTF-8)`,
          isError: true,
        };
      }
      before = bytes.toString('utf8');
    } catch (error) {
      return { content: `Error: Edit ${trimmed}: ${error.message}`, summary: `Edit ${trimmed}`, isError: true };
    }
    const matches = [];
    let index = before.indexOf(target);
    while (index !== -1) {
      matches.push(index);
      index = before.indexOf(target, index + 1);
    }
    if (matches.length === 0) {
      return { content: `Error: target not found in ${trimmed}.`, summary: `Edit ${trimmed} (0 matches)`, isError: true };
    }
    if (matches.length >= 2) {
      const lineNums = matches.map(offset => before.slice(0, offset).split('\n').length);
      return {
        content: `Error: target matched ${matches.length} times in ${trimmed} at lines ${lineNums.join(', ')}; include more surrounding context`,
        summary: `Edit ${trimmed} (${matches.length} matches)`,
        isError: true,
      };
    }
    const offset = matches[0];
    const after = before.slice(0, offset) + replacement + before.slice(offset + target.length);
    // First copy-up of an inside-repo path: record what the repository held before this
    // workspace wrote it, so a merge knows the base this edit was made against.
    if (targetPath.inside === true) await this.recordBaseSnapshot(relative);
    // A deletion marker standing at the path or at one of its ancestors is cleared first, so
    // the edit lands where a previous `rm` left a whiteout (re-audit M07).
    const deletions = targetPath.inside === true
      ? await this.clearUpperDeletions(relative)
      : {
        clearedAncestors: [],
        ensureParentDirectory: async (dir) => { await fsp.mkdir(dir, { recursive: true }) },
        markOpaque: async () => {},
        restore: async () => {},
        commit: async () => {},
      };
    // Only the write that creates the upper copy inherits the repository's permission
    // bits; an upper file that already exists keeps the mode this workspace gave it, so a
    // `chmod +x` made in the overlay survives the next edit (review F08).
    const copyingUp = (await lstatOrUndefined(upperPath)) === undefined;
    try {
      await deletions.ensureParentDirectory(path.dirname(upperPath));
      // A directory recreated where a deleted one stood hides the lower tree itself, now that
      // the whiteout that used to hide it is gone (re-audit M07/M08).
      await deletions.markOpaque();
      await fsp.writeFile(upperPath, after, 'utf8');
    } catch (error) {
      await deletions.restore();
      return { content: `Error: Edit ${trimmed}: ${error.message}`, summary: `Edit ${trimmed}`, isError: true };
    }
    await deletions.commit();
    if (copyingUp) await preserveLowerMode(this.repoRoot, relative, upperPath);
    const diff = unifiedDiff(relative, before, after);
    const changed = after.split('\n').length - before.split('\n').length;
    const added = diff.split('\n').filter(line => line.startsWith('+') && !line.startsWith('+++')).length;
    const removed = diff.split('\n').filter(line => line.startsWith('-') && !line.startsWith('---')).length;
    return {
      content: `[${trimmed}: updated (+${added} -${removed})]\n${diff}`,
      summary: `${trimmed} (+${added} -${removed})`,
      isError: false,
      diff,
    };
  }

  async write(rel, content) {
    const trimmed = String(rel ?? '').trim();
    if (this.readOnly) {
      return { content: `Error: Write ${trimmed}: workspace is read-only`, summary: `Write ${trimmed}`, isError: true };
    }
    // Runtime argument validation (review F09): a missing `content` used to be coerced to
    // `''`, silently truncating the file. An explicitly supplied empty string still writes
    // an empty file; anything that is not a string is a tool error.
    if (typeof content !== 'string') {
      return {
        content: `Error: Write ${trimmed}: content must be a string (got ${content === undefined ? 'nothing' : typeof content})`,
        summary: `Write ${trimmed}`,
        isError: true,
      };
    }
    let upperPath;
    let relative;
    let inside = false;
    try {
      const target = this.resolveTarget(trimmed);
      if (!target.inside) {
        const decision = await this.authorizeExternal('write', target.absolute, target.raw);
        if (!decision.ok) {
          return { content: `Error: Write ${trimmed}: ${decision.reason ?? 'unsafe action denied'}`, summary: `Write ${trimmed}`, isError: true };
        }
        upperPath = target.absolute;
        relative = target.raw;
      } else {
        const paths = this.effectivePaths(target.relative);
        upperPath = paths.upperPath;
        relative = paths.relative;
        inside = true;
      }
    } catch (error) {
      return { content: `Error: Write ${trimmed}: ${error.message}`, summary: `Write ${trimmed}`, isError: true };
    }
    // A destination that is a directory cannot become a file: say so here, where the worker
    // can read it, instead of letting `writeFile` hit `EISDIR` (or leaving a change that
    // only fails later, when it is applied to the repository).
    const kind = inside
      ? await this.effectiveEntryKind(relative)
      : ((await lstatOrUndefined(upperPath))?.isDirectory() === true ? 'dir' : 'absent');
    if (kind === 'dir') {
      return { content: `Error: Write ${trimmed}: ${inside ? relative : trimmed} is a directory`, summary: `Write ${trimmed}`, isError: true };
    }
    // Every proper ancestor has to be a directory in the merged view (review F01). A lower
    // file `f` is invisible to `mkdir -p upper/f`, so `write('f/child')` used to create an
    // upper directory `f/` that shadowed — and on apply deleted — the repository's file.
    if (inside) {
      const obstruction = await ancestorObstruction(this, relative);
      if (obstruction !== undefined) {
        return {
          content: `Error: Write ${trimmed}: ${obstruction.relative} is ${ANCESTOR_KIND_LABEL[obstruction.kind] ?? 'not a directory'}, not a directory — remove it before writing beneath it`,
          summary: `Write ${trimmed}`,
          isError: true,
        };
      }
    }
    // First copy-up of an inside-repo path: record what the repository held before this
    // workspace wrote it, so a merge knows the base this write was made against.
    if (inside) await this.recordBaseSnapshot(relative);
    // A path the worker removed (`rm f`) stands in the upper layer as a deletion marker — an
    // overlayfs whiteout or a `.wh.<name>` marker — exactly where this write has to create
    // the entry, so the marker is cleared first instead of failing the write (re-audit M07).
    const deletions = inside
      ? await this.clearUpperDeletions(relative)
      : {
        clearedAncestors: [],
        ensureParentDirectory: async (dir) => { await fsp.mkdir(dir, { recursive: true }) },
        markOpaque: async () => {},
        restore: async () => {},
        commit: async () => {},
      };
    // Only the write that creates the upper copy inherits the repository's permission
    // bits: rewriting an existing upper file keeps the mode this workspace gave it, so a
    // `chmod +x` made in the overlay survives the next write (review F08).
    const copyingUp = (await lstatOrUndefined(upperPath)) === undefined;
    try {
      await deletions.ensureParentDirectory(path.dirname(upperPath));
      // A directory recreated where a deleted one stood has to hide the lower tree itself
      // now that the whiteout that used to hide it is gone (re-audit M07/M08).
      await deletions.markOpaque();
      await fsp.writeFile(upperPath, content, 'utf8');
    } catch (error) {
      // A parent component that is a file (`write('f.txt/inner', ...)`) fails with ENOTDIR:
      // report it as a tool error rather than throwing out of the tool call. A deletion marker
      // cleared for this write goes back where it was, so a failed recreation keeps the
      // deletion instead of resurrecting the lower entry.
      await deletions.restore();
      return { content: `Error: Write ${trimmed}: ${error.message}`, summary: `Write ${trimmed}`, isError: true };
    }
    await deletions.commit();
    if (copyingUp) await preserveLowerMode(this.repoRoot, relative, upperPath);
    const lines = content.split('\n').length;
    const size = formatSize(Buffer.byteLength(content, 'utf8'));
    return {
      content: `wrote ${trimmed} (${lines} lines, ${size})`,
      summary: `${relative} (${lines} lines, ${size})`,
      isError: false,
    };
  }

  async shell(command, cwd, timeoutSeconds, signal, onOutput) {
    const commandText = String(command ?? '').trim();
    if (commandText.length === 0) {
      return { content: 'Error: Run: command must not be empty', summary: 'Run', isError: true };
    }
    const cwdRelRaw = String(cwd ?? '.').trim() || '.';
    let cwdAbsolute = path.resolve(this.repoRoot, cwdRelRaw);
    const cwdSummary = `Run ${clampChars(commandText, 60)}`;
    // A cancelled call never starts a command: refuse here, and again after the approval
    // await, because an abort that lands while the authorizer is pending would otherwise
    // reach `runCommand` already fired (review F11).
    const cancelled = {
      content: `Error: Run ${clampChars(commandText, 60)}: cancelled`,
      summary: `${clampChars(commandText, 60)} (cancelled)`,
      isError: true,
    };
    if (signal?.aborted === true) return cancelled;
    const escapeError = {
      content: `Error: Run: working directory escapes repository: ${cwdRelRaw}`,
      summary: cwdSummary,
      isError: true,
    };
    // A working directory given through a symlinked parent (`/link/repo` for a `/real/repo`
    // checkout) is lexically outside the repository but canonically inside it: canonicalize
    // it before deciding it escapes, so the shell still runs in the overlay mount instead of
    // being refused for a path that names the repository itself.
    if (!isInsideRoot(this.repoRoot, cwdAbsolute, true) && path.isAbsolute(cwdRelRaw)) {
      // `undefined` (a symlink loop) leaves the lexical path in place: it is outside the
      // repository, so the containment check below refuses it.
      const canonicalCwd = canonicalizeExisting(cwdAbsolute);
      if (canonicalCwd !== undefined && isInsideRoot(this.repoRoot, canonicalCwd, true)) cwdAbsolute = canonicalCwd;
    }
    // Lexical containment first, then the same symlink-aware check the file tools use: a
    // directory that is a link — in the repository or created by this workspace — points the
    // child's `cd` outside the read-only bind mount, where its write root would let even a
    // read-only worker delete files the repository does not own.
    if (!isInsideRoot(this.repoRoot, cwdAbsolute, true)) return escapeError;
    const cwdRel = path.relative(this.repoRoot, cwdAbsolute).replace(/\\/g, '/') || '.';
    if (cwdRel !== '.') {
      if (hasGitComponent(cwdRel)) return escapeError;
      const canonical = this.canonicalInside(cwdAbsolute, cwdRel);
      // A symlink loop has no real directory to `cd` into: refuse it like an escape.
      if (canonical === undefined) {
        return {
          content: `Error: Run: symlink loop in working directory: ${cwdRelRaw}`,
          summary: cwdSummary,
          isError: true,
        };
      }
      const canonicalRel = path.relative(this.repoRoot, canonical).replace(/\\/g, '/');
      if (!isInsideRoot(this.repoRoot, canonical, true)) return escapeError;
      if (canonicalRel !== '.' && hasGitComponent(canonicalRel)) return escapeError;
    }
    if (typeof this.authorizer === 'function') {
      const decision = await this.authorizer({
        kind: 'shell_command',
        command: commandText,
        cwd: cwdRel,
        repo_root: this.repoRoot,
      });
      if (!decision.ok) {
        return {
          content: `Error: Run ${clampChars(commandText, 60)}: ${decision.reason ?? 'unsafe action denied'}`,
          summary: `Run ${clampChars(commandText, 60)} (denied)`,
          isError: true,
        };
      }
    }
    // An abort during the approval await: the approval said yes, the turn is over.
    if (signal?.aborted === true) return cancelled;
    const timeout = Math.min(
      Math.max(Number(timeoutSeconds ?? DEFAULT_SHELL_TIMEOUT_SECS) || DEFAULT_SHELL_TIMEOUT_SECS, 1),
      MAX_SHELL_TIMEOUT_SECS,
    );
    const runRoot = path.join(this.root, `run-${++this.shellSeq}`);
    const workDir = path.join(runRoot, 'work');
    const mergedDir = path.join(runRoot, 'merged');
    fs.mkdirSync(workDir, { recursive: true });
    fs.mkdirSync(mergedDir, { recursive: true });
    // A linked worktree's gitdir and shared commondir live outside `repoRoot`: the read-only
    // bind mount of the worktree alone left them writable inside the overlay shell, so a
    // staged file wrote the live linked worktree index (v0.6.4 H06). They travel to the
    // wrapper as positional arguments (never interpolated into the script) and are each
    // bind-mounted read-only before the command runs.
    const externalGitDirs = resolveLinkedGitDirs(this.repoRoot);
    const wrapper = [
      'set -e',
      'mount --bind "$1" "$1"',
      'mount -o remount,bind,ro "$1"',
      'mkdir -p "$4"',
      // `userxattr` first: inside a user namespace the overlay's own metadata must live in
      // the `user.` xattr namespace, and without it `rm -rf` of a directory that exists in
      // `lowerdir` fails with EIO when overlayfs tries to mark the upper copy opaque. Kernels
      // that predate the option fall back to the plain mount.
      'mount -t overlay overlay -o "lowerdir=$1,upperdir=$2,workdir=$3,userxattr" "$4" 2>/dev/null || mount -t overlay overlay -o "lowerdir=$1,upperdir=$2,workdir=$3" "$4"',
      'cd "$4/$5"',
      'cmd="$6"',
      'shift 6',
      'for d in "$@"; do mount --bind "$d" "$d"; mount -o remount,bind,ro "$d"; done',
      'exec bash -c "$cmd"',
    ].join('\n');
    // The repository as it stands BEFORE the command runs (Round-4 T09): everything the
    // command writes goes into the upper layer, so any change an editor makes to the live
    // repository while the command runs — a file saved above a directory the command created,
    // a same-path edit — would otherwise be sampled afterwards and mistaken for the base the
    // worker worked from. Never re-sampled after the command exits.
    //
    // A read-only workspace (`scout`, `audit`, `/btw`) never applies back to the repository,
    // so the base it would record is never consulted: it skips the snapshot and the base
    // recording entirely instead of hashing every file in the checkout before `true` runs
    // (Round-5 U23). A writable one stops the walk at the caller's abort or at the command's
    // own deadline, and a cancelled snapshot (`undefined`) falls back to the live repository
    // as before rather than recording a half-walked tree as the base.
    const deadlineAt = Date.now() + timeout * 1000;
    const preCommand = this.readOnly
      ? undefined
      : await snapshotRepositoryTree(this.repoRoot, '', { signal, deadlineAt });
    const result = await runCommand(
      'unshare',
      ['-Ur', '-m', 'sh', '-c', wrapper, 'sh', this.repoRoot, this.upper, workDir, mergedDir, cwdRel, commandText, ...externalGitDirs],
      { cwd: this.repoRoot, env: process.env, signal, timeoutMs: timeout * 1000, onOutput },
    );
    // The mount's `work/work` directory is left at mode `000` by `userxattr`, so a plain
    // removal would fail and keep the run tree alive until the workspace is disposed.
    await removeTree(runRoot);
    // Whatever the command wrote is in the upper layer now: record the entry kind of every
    // ancestor, the deletion scopes and each path's own base from the pre-command snapshot,
    // the way a file-tool write records its base before the copy-up (Round-3 R11, Round-4
    // T09/T15). A read-only workspace records nothing — it never applies (Round-5 U23).
    if (!this.readOnly) await this.recordUpperAncestors(preCommand);
    const text = stripAnsi(result.stdout.toString('utf8'));
    let trailer;
    if (result.timedOut) trailer = `\n[timed out after ${timeout}s; exit code: 124]`;
    else if (result.aborted) trailer = `\n[cancelled; exit code: 130]`;
    else trailer = `\n[exit code: ${result.code}]`;
    const isError = result.code !== 0 || result.timedOut || result.aborted;
    // The numeric exit status travels beside the prose summary, so a lane can show
    // `(exit N)` and the worker log can record the code without parsing text.
    const exitCode = result.timedOut ? 124 : result.aborted ? 130 : result.code;
    return {
      content: `${text}${trailer}`,
      summary: `${clampChars(commandText, 60)} (${result.timedOut ? `timed out after ${timeout}s` : result.aborted ? 'cancelled' : `exit ${result.code}`})`,
      isError,
      exitCode,
    };
  }

  /**
   * Whether a deleted path is part of an always-ignored *directory* tree: either one
   * of its ancestor directories is an ignored name, or it is itself an ignored name
   * that the repository had as a directory. A tracked *file* called `target` is a
   * real deletion and keeps its change.
   */
  async isAlwaysIgnoredDeletion(rel) {
    if (hasAlwaysIgnoredAncestor(rel)) return true;
    const name = rel.split('/').pop() ?? '';
    if (!ALWAYS_IGNORED_DIRS.has(name)) return false;
    const lower = await lstatOrUndefined(path.join(this.repoRoot, rel));
    return lower?.isDirectory() === true;
  }

  /**
   * Report the repository entries hidden by an opaque upper directory as deletions of the
   * change set.
   *
   * `rm -rf d && mkdir d && touch d/fresh` leaves `d` opaque: the merged view shows no
   * repository entry beneath it any more. The repository apply removed those entries in its
   * own walk of the raw upper layer, but the change set — the source the sibling merge and
   * `diff()` read — never named them, so a parallel merge left every deleted file of `d`
   * behind (review F05). Walking the repository tree here gives both paths one list.
   *
   * A lower entry the upper layer re-created is not deleted; when both sides are directories
   * the walk continues inside them, because the opaque ancestor hides the lower tree however
   * deep the upper copy goes — the same walk `applyToRepo` removes entries with
   * ({@link forEachOpaqueHiddenEntry}).
   *
   * @param {string} upperDir upper-layer directory that is opaque
   * @param {string} lowerDir repository directory the opaque entry shadows
   * @param {string} relDir repository-relative path of both directories
   * @param {(change: { rel: string, kind: string }) => void} report collects the change
   */
  async reportOpaqueDeletions(upperDir, lowerDir, relDir, report) {
    const scoped = this.deletionScopes.has(relDir);
    await forEachOpaqueHiddenEntry(upperDir, lowerDir, relDir, async ({ rel, lowerStat }) => {
      if (scoped) {
        // The deletion is bounded by the scope captured when the overlay re-created `relDir`:
        // entries the editor added or changed under it afterwards stay and are reported
        // (Round-3 R14).
        await this.reportScopedDeletion(relDir, rel, report);
        return;
      }
      // An always-ignored directory tree (node_modules, target, …) is not part of the
      // change set whether it was created or deleted.
      if (lowerStat.isDirectory() && ALWAYS_IGNORED_DIRS.has(rel.split('/').pop() ?? '')) return;
      if (await this.isAlwaysIgnoredDeletion(rel)) return;
      report({ rel, kind: 'deleted' });
    });
  }

  /**
   * Report the deletion(s) of one path the overlay removed — a whiteout's target, an entry
   * hidden by an opaque directory, or the re-created directory's hidden subtree — into a
   * change set, bounded by the deletion scope captured for `scopeRel` (Round-3 R14).
   *
   * Without a captured scope (a hand-made whiteout or opacity marker) the path is deleted
   * whole, as before. With one, only what stood there when the overlay removed it and is
   * unchanged since is reported; a path the editor added or changed afterwards is left out
   * of the change set — so the sibling merge does not delete it — and recorded in
   * {@link deletionPreserved} for the merge to report as a conflict.
   *
   * @param {string} scopeRel repository-relative path the overlay removed or re-created
   * @param {string} rel repository-relative path the deletion would remove
   * @param {(change: { rel: string, kind: string }) => void} report collects the change
   * @returns {Promise<void>}
   */
  async reportScopedDeletion(scopeRel, rel, report) {
    const scope = this.deletionScopes.get(scopeRel);
    if (scope === undefined) {
      if (!(await this.isAlwaysIgnoredDeletion(rel))) report({ rel, kind: 'deleted' });
      return;
    }
    const absPath = path.join(this.repoRoot, rel);
    if ((await lstatOrUndefined(absPath)) === undefined) return;
    const classified = await classifyScopedDeletion(scope, rel, absPath);
    for (const entry of classified.preserved) {
      // One record per path: a `.wh.<name>` marker inside an opaque directory names the same
      // deletion the opaque walk does.
      if (this.deletionPreserved.some(seen => seen.rel === entry.rel && seen.root === scopeRel)) continue;
      this.deletionPreserved.push({ rel: entry.rel, root: scopeRel, reason: entry.reason });
    }
    if (classified.preserved.length === 0) {
      // Everything under `rel` was there when the overlay removed it and is unchanged: the
      // whole entry is one deletion, as it always was.
      const stat = await lstatOrUndefined(absPath);
      if (stat?.isDirectory() === true && ALWAYS_IGNORED_DIRS.has(rel.split('/').pop() ?? '')) return;
      if (await this.isAlwaysIgnoredDeletion(rel)) return;
      report({ rel, kind: 'deleted' });
      return;
    }
    // Only part of the subtree is still deletable: name each entry that is, so the merge
    // removes exactly those and leaves the preserved ones (Round-3 R14).
    for (const entry of classified.removals) {
      if (entry.lowerStat.isDirectory() && ALWAYS_IGNORED_DIRS.has(entry.rel.split('/').pop() ?? '')) continue;
      if (await this.isAlwaysIgnoredDeletion(entry.rel)) continue;
      report({ rel: entry.rel, kind: 'deleted' });
    }
  }

  /**
   * Remove the repository entry at `rel` for a deletion of `scopeRel`, the path the overlay
   * actually removed or re-created (Round-3 R14).
   *
   * Without a captured scope (a hand-made whiteout or opacity marker) the entry is removed
   * whole, exactly as before. With one, only what stood there when the overlay deleted it
   * and is unchanged since goes: an entry the editor added or changed afterwards is kept and
   * reported as a structural conflict, and an in-scope directory is pruned only once it is
   * empty — so a late addition under a re-created directory does not leave the rest of the
   * deleted tree behind, and does not save it either.
   *
   * @param {string} scopeRel repository-relative path the overlay removed or re-created
   * @param {string} rel repository-relative path to remove from the repository
   * @param {Array<{ rel: string, kind: string, reason: string, candidates: string[] }>} conflicts
   * @returns {Promise<void>}
   */
  async removeScopedEntry(scopeRel, rel, conflicts, options = {}) {
    const scope = this.deletionScopes.get(scopeRel);
    const absPath = path.join(this.repoRoot, rel);
    if (scope === undefined) {
      await fsp.rm(absPath, { recursive: true, force: true }).catch(() => {});
      return;
    }
    if ((await lstatOrUndefined(absPath)) === undefined) return;
    const classified = await classifyScopedDeletion(scope, rel, absPath);
    for (const entry of classified.removals) {
      await fsp.rm(entry.lowerPath, { recursive: entry.lowerStat.isDirectory(), force: true }).catch(() => {});
    }
    // In-scope directories go only once nothing is left inside them, deepest first.
    for (const entry of [...classified.dirs].reverse()) {
      await fsp.rmdir(entry.lowerPath).catch(() => {});
    }
    for (const entry of classified.preserved) {
      if (options.reportConflicts === false) continue;
      conflicts.push({
        rel: entry.rel,
        kind: 'structural',
        reason: `structural conflict — the repository entry ${entry.rel} was ${entry.reason === 'added' ? 'added' : 'changed'} after this worker removed ${scopeRel}; kept it`,
        candidates: [],
      });
    }
  }

  /**
   * How the live repository directory at `rel` stands against the deletion scope captured
   * when this overlay replaced that tree with a leaf or a link (Round-4 T12).
   *
   * `rm -rf f && echo A > f` and `rm -rf f && ln -s target f` replace a directory with a
   * leaf. The change set then names `f` alone — the directory's own entries were never
   * reported as deletions — so an apply that simply `rm -rf`s `f` deletes a file the editor
   * added or edited under it afterwards. Comparing the live subtree with the scope captured
   * at mutation time splits the subtree the way a scoped deletion does: `removals` are the
   * entries the worker itself deleted, `preserved` are the ones the editor added or changed
   * since and that no replacement may remove.
   *
   * `undefined` when this workspace captured no scope for `rel`, or when the repository no
   * longer holds a directory there — the caller then falls back to its kind-only rule.
   *
   * @param {string} rel repository-relative path the overlay staged a leaf at
   * @returns {Promise<{ scope: Map<string, { kind: string, digest: string | undefined, ignoredTree?: boolean }>, removals: Array<{ rel: string, lowerPath: string, lowerStat: import('node:fs').Stats }>, dirs: Array<{ rel: string, lowerPath: string, lowerStat: import('node:fs').Stats }>, preserved: Array<{ rel: string, lowerPath: string, lowerStat: import('node:fs').Stats, reason: 'added' | 'modified' }> } | undefined>}
   */
  async replacedDirectoryState(rel) {
    const trimmed = String(rel ?? '').replace(/^\/+/, '').replace(/\/+$/, '');
    if (trimmed.length === 0) return undefined;
    // A subdirectory the engine removes with its own deletion change borrows the nearest
    // enclosing scope the overlay captured (v0.6.4 H09): the scope names every entry by its
    // full repository path, so classifying the subtree against it answers the same question
    // without demanding a second, descendant-keyed scope that was never captured.
    let scope = this.deletionScopes.get(trimmed);
    if (scope === undefined) {
      let ancestor = trimmed;
      for (;;) {
        const cut = ancestor.lastIndexOf('/');
        if (cut <= 0) break;
        ancestor = ancestor.slice(0, cut);
        const enclosing = this.deletionScopes.get(ancestor);
        if (enclosing !== undefined) {
          scope = enclosing;
          break;
        }
      }
    }
    if (scope === undefined) return undefined;
    const absPath = path.join(this.repoRoot, trimmed);
    const stat = await lstatOrUndefined(absPath);
    if (stat?.isDirectory() !== true) return undefined;
    const classified = await classifyScopedDeletion(scope, trimmed, absPath);
    return { scope, ...classified };
  }

  /**
   * File creations, modifications and deletions in the upper layer that are part of
   * the repository's change set: always-ignored directories and gitignored paths
   * (`.gitignore`, `.git/info/exclude`, minus tracked-but-ignored files) are left
   * out, so build caches and dependency churn do not pollute the diff or the merge.
   */
  async changedFiles() {
    const changes = [];
    // Entries the deletion scopes preserve are recorded fresh by this walk: what the editor
    // added or changed under a tree a worker removed is not a deletion of this change set,
    // and the merge reports it as a conflict instead (Round-3 R14).
    this.deletionPreserved = [];
    // A path can be named twice by the two collectors below — a `.wh.<name>` marker inside an
    // opaque directory reports the same deletion the opaque walk does — so one id per
    // (kind, rel) keeps the list one change per path.
    const reported = new Set();
    const report = (change) => {
      const key = `${change.kind}\u0000${change.rel}`;
      if (reported.has(key)) return;
      reported.add(key);
      changes.push(change);
    };
    const walk = async (dir, relDir) => {
      let entries;
      try {
        entries = await fsp.readdir(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        const rel = relDir.length > 0 ? `${relDir}/${entry.name}` : entry.name;
        const upperPath = path.join(dir, entry.name);
        const stat = await lstatOrUndefined(upperPath);
        if (stat === undefined) continue;
        if (stat.isCharacterDevice()) {
          // A whiteout deletes `rel`: bounded by the scope captured when the overlay removed
          // it, so a file the editor changed afterwards is kept (Round-3 R14).
          await this.reportScopedDeletion(rel, rel, report);
          continue;
        }
        if (stat.isDirectory()) {
          // Always-ignored directory names (node_modules, target, .venv,
          // __pycache__) hold for the whole tree — but only for directories, so a
          // regular file (or link) that happens to share the name still counts.
          if (ALWAYS_IGNORED_DIRS.has(entry.name)) continue;
          // A staged directory that replaces a tracked leaf — `rm f && mkdir f` over a
          // regular file or a symlink the workspace recorded in its base (Round-5 U22) — is
          // a structural change of its own, and it is named even when the new directory
          // holds no children: the walk only ever descended into such a directory, so the
          // sibling merge never saw the transition and left the old regular file in place
          // while the single apply created the directory. Reporting the directory here puts
          // the replacement through the one shared apply engine, so both paths validate and
          // conflict it identically. A directory merely staged over empty space is not this
          // transition (an editor file that appears there later is the ancestor check's
          // conflict, for the paths beneath it).
          const replacedKind = this.baseSnapshots.get(rel)?.kind;
          if (replacedKind === 'file' || replacedKind === 'symlink') {
            const lower = await lstatOrUndefined(path.join(this.repoRoot, rel));
            if (lower === undefined || !lower.isDirectory()) {
              report({ rel, kind: 'modified', after: upperPath });
            }
          }
          // An opaque upper directory (`rm -rf d && mkdir d`) hides the whole lower tree
          // beneath it: every repository entry it does not re-create is a deletion of this
          // change set, the same one the repository apply performs.
          if (await isOpaqueUpperDirectory(upperPath)) {
            await this.reportOpaqueDeletions(upperPath, path.join(this.repoRoot, rel), rel, report);
          }
          await walk(upperPath, rel);
          continue;
        }
        if (entry.name === '.wh..wh..opq') continue;
        if (entry.name.startsWith('.wh.')) {
          const target = relDir.length > 0 ? `${relDir}/${entry.name.slice(4)}` : entry.name.slice(4);
          await this.reportScopedDeletion(target, target, report);
          continue;
        }
        const lowerPath = path.join(this.repoRoot, rel);
        const lowerStat = await lstatOrUndefined(lowerPath);
        if (lowerStat === undefined) {
          report({ rel, kind: 'created', after: upperPath });
          continue;
        }
        if (stat.isSymbolicLink() || lowerStat.isSymbolicLink()) {
          const a = stat.isSymbolicLink() ? await fsp.readlink(upperPath) : undefined;
          const b = lowerStat.isSymbolicLink() ? await fsp.readlink(lowerPath) : undefined;
          if (a !== b) report({ rel, kind: 'modified', after: upperPath });
          continue;
        }
        if (stat.isFile() && lowerStat.isDirectory()) {
          // `rm -rf zdir && echo z > zdir`: the overlay holds a regular file where the
          // repository holds a directory. Neither branch below matched, so the change used
          // to be invisible to `diff()` and to the sibling merge — the file never landed.
          report({ rel, kind: 'modified', after: upperPath });
          continue;
        }
        if (stat.isFile() && lowerStat.isFile()) {
          const [upperBytes, lowerBytes] = await Promise.all([fsp.readFile(upperPath), fsp.readFile(lowerPath)]);
          // A `chmod` is a real change of its own: an executable bit the worker set (or
          // cleared) has to reach the repository and survive a sibling's text merge, even
          // when the bytes are identical.
          const modeChanged = (stat.mode & 0o777) !== (lowerStat.mode & 0o777);
          if (!upperBytes.equals(lowerBytes) || modeChanged) {
            report({ rel, kind: 'modified', before: lowerBytes, after: upperPath });
          }
        }
      }
    };
    await walk(this.upper, '');
    // Always-ignored directory names (node_modules, target, .venv, __pycache__) hold
    // for the whole tree; anything else the repository ignores is asked of git once,
    // in a single batch. Only *ancestor* directories count, so a tracked file named
    // `target` keeps its change.
    const candidates = changes.filter(change => !hasAlwaysIgnoredAncestor(change.rel));
    const ignored = await gitIgnoredRelPaths(this.repoRoot, candidates.map(change => change.rel));
    const kept = ignored === undefined ? candidates : candidates.filter(change => !ignored.has(change.rel));
    kept.sort((a, b) => a.rel.localeCompare(b.rel));
    return kept;
  }

  async diff() {
    const changes = await this.changedFiles();
    const files = [];
    let totalAdded = 0;
    let totalRemoved = 0;
    for (const change of changes) {
      let before = '';
      let after = '';
      try {
        if (change.kind !== 'created') {
          const lower = path.join(this.repoRoot, change.rel);
          const stat = await lstatOrUndefined(lower);
          if (stat?.isFile()) before = await fsp.readFile(lower, 'utf8');
        }
        if (change.kind !== 'deleted') {
          const stat = await lstatOrUndefined(change.after);
          if (stat?.isFile()) after = await fsp.readFile(change.after, 'utf8');
        }
      } catch {
        /* binary or unreadable changes still appear in the file list */
      }
      const diffText = change.kind === 'created'
        ? unifiedDiff(change.rel, '', after)
        : change.kind === 'deleted'
          ? unifiedDiff(change.rel, before, '')
          : unifiedDiff(change.rel, before, after);
      const added = diffText.split('\n').filter(line => line.startsWith('+') && !line.startsWith('+++')).length;
      const removed = diffText.split('\n').filter(line => line.startsWith('-') && !line.startsWith('---')).length;
      files.push({
        rel_path: change.rel,
        kind: change.kind,
        diff: diffText,
        added_lines: added,
        removed_lines: removed,
      });
      totalAdded += added;
      totalRemoved += removed;
    }
    const combined = files.map(file => file.diff).join('');
    return {
      files,
      combined_diff: combined,
      total_added: totalAdded,
      total_removed: totalRemoved,
    };
  }

  /**
   * Apply the accepted upper layer to the repository: every change of the change set goes
   * through the ONE shared engine the parallel merge uses (`mergeModifyWorkspaces`, with
   * this workspace as its single sibling, Round-4 structural unification), and a walk of
   * the raw upper layer then copies what the change set leaves out — gitignored outputs,
   * build caches, `.git/` internals and always-ignored trees, matching flare-code's
   * `apply_accepted_overlay`. The reported `modified_paths` stay filtered to the
   * non-ignored change set, so touched-file tracking never lists caches.
   *
   * Routing the single apply through the shared engine means a destination's entry kind,
   * symlink target text and content are compared against the recorded base the same way
   * in both paths (Round-4 T10/T11/T14/T18/T19): a live symlink is never written through,
   * an editor's deletion is a conflict instead of a silent resurrection, a content-only
   * edit keeps the live permission bits, a binary conflict never gets text markers, and
   * every conflict candidate comes from the shared reserved, bounded allocator
   * (Round-4 T16/T20/T21).
   *
   * A change that would land outside the repository (through a symlink the repository
   * already had, or one a worker created) is never followed: it touches no disk, is
   * reported in `conflicts` as a `symlink` conflict with the engine's
   * `blocked write outside repository through symlink` reason, and stays out of
   * `modified_paths`.
   */
  /**
   * Land — or refuse to land — the worker's copy of the repository's git index (Round-5 U12).
   *
   * A worker that staged inside its overlay (`git add a`) leaves a copy of the index in the
   * upper layer, and the raw apply walk used to copy it over the live `.git/index` blindly:
   * a staging the user made in the repository meanwhile (`git add b`) was reverted, the
   * index going back to what this workspace started from. The index is validated like any
   * other destination — the live bytes are compared with the bytes the repository held when
   * this workspace opened:
   * - unchanged (or both absent): the worker's staging lands, as it always did;
   * - changed independently: the live index is kept intact, the worker's own index is
   *   preserved beside it as a candidate, and a staging conflict is reported.
   *
   * The comparison and the replacement happen under `.git/index.lock` (v0.6.4 H08): the lock
   * is acquired exclusively (`wx`) before the live index is even read, the worker's bytes are
   * written into that lock file and renamed over the index, and a lock already held by
   * another Git process is respected — the live index and the foreign lock are left
   * untouched and the worker's index is preserved as a conflict candidate.
   *
   * @param {string} dest absolute path of the live index
   * @param {string} upperPath absolute path of the upper-layer index
   * @param {Array<{ rel: string, kind: string, reason: string, candidates: string[] }>} conflicts
   * @returns {Promise<boolean>} true when a conflicted worker index could not be preserved
   */
  /**
   * Collect every Git mutation the overlay's upper layer carries (v0.7.0 Pass 4A).
   *
   * Walks `upper/.git` once: loose refs written under `.git/refs/`, refs removed by a
   * whiteout or an opaque ref directory, a rewritten or deleted `.git/packed-refs`, the raw
   * `.git/HEAD` text, a staged `.git/index`, and loose objects. The effective ref state and
   * delta are resolved loose-over-packed from the baseline.
   *
   * @returns {Promise<{
   *   hasObjects: boolean,
   *   hasIndex: boolean,
   *   headRaw: string | undefined,
   *   updates: Map<string, string>,
   *   deletions: string[],
   *   effectiveWorkerRefs: Map<string, string>,
   *   hasMutations: boolean,
   * }>}
   */
  async collectUpperGitMutations() {
    const looseRefs = new Map();
    const deletedLooseRefs = new Set();
    const packedRefs = new Map();
    let hasUpperPacked = false;
    let packedDeleted = false;
    let headRaw;
    let hasIndex = false;
    let hasObjects = false;
    /** Record a ref deleted by a whiteout/opaque dir under `.git/refs/` (expanding dir names). */
    const recordDeletedRef = (refName) => {
      if (refName.length === 0) return;
      if (refName === 'refs') {
        for (const name of this.gitRefsBase.keys()) deletedLooseRefs.add(name);
        return;
      }
      let expanded = false;
      for (const name of this.gitRefsBase.keys()) {
        if (name === refName || name.startsWith(`${refName}/`)) {
          deletedLooseRefs.add(name);
          expanded = true;
        }
      }
      if (!expanded && refName.startsWith('refs/')) deletedLooseRefs.add(refName);
    };
    const visit = async (dir, relDir) => {
      const entries = await fsp.readdir(dir, { withFileTypes: true }).catch(() => []);
      for (const entry of entries) {
        const rel = relDir.length > 0 ? `${relDir}/${entry.name}` : entry.name;
        const full = path.join(dir, entry.name);
        const stat = await lstatOrUndefined(full);
        if (stat === undefined) continue;
        if (rel === '.git/objects' && stat.isDirectory()) {
          hasObjects = await directoryHasAnyFile(full);
          continue;
        }
        if (entry.name === '.wh..wh..opq') {
          if (relDir === '.git/refs' || relDir.startsWith('.git/refs/')) {
            recordDeletedRef(relDir.slice('.git/'.length));
          }
          continue;
        }
        if (entry.name.startsWith('.wh.')) {
          const targetRel = relDir.length > 0 ? `${relDir}/${entry.name.slice(4)}` : entry.name.slice(4);
          if (targetRel === '.git/packed-refs') packedDeleted = true;
          else if (targetRel === '.git/refs' || targetRel.startsWith('.git/refs/')) {
            recordDeletedRef(targetRel.slice('.git/'.length));
          }
          continue;
        }
        if (stat.isCharacterDevice()) {
          if (rel === '.git/packed-refs') packedDeleted = true;
          else if (rel === '.git/refs' || rel.startsWith('.git/refs/')) {
            recordDeletedRef(rel.slice('.git/'.length));
          }
          continue;
        }
        if (stat.isDirectory()) {
          await visit(full, rel);
          continue;
        }
        if (rel === '.git/HEAD') {
          const raw = (await fsp.readFile(full, 'utf8').catch(() => '')).trim();
          if (raw.length > 0) headRaw = raw;
          continue;
        }
        if (rel === '.git/packed-refs') {
          hasUpperPacked = true;
          const packed = await fsp.readFile(full, 'utf8').catch(() => '');
          for (const [name, oid] of parsePackedRefs(packed)) packedRefs.set(name, oid);
          continue;
        }
        if (rel.startsWith('.git/refs/')) {
          if (rel.endsWith('.lock') || !stat.isFile()) continue;
          const oid = normalizeGitOid(await fsp.readFile(full, 'utf8').catch(() => ''));
          if (oid !== undefined) looseRefs.set(rel.slice('.git/'.length), oid);
          continue;
        }
        if (rel === '.git/index' && stat.isFile()) hasIndex = true;
      }
    };
    const upperGit = path.join(this.upper, '.git');
    const gitStat = await lstatOrUndefined(upperGit);
    if (gitStat?.isDirectory() === true) await visit(upperGit, '.git');
    const delta = resolveWorkerGitRefDelta(
      { looseRefs, deletedLooseRefs, hasUpperPacked, packedDeleted, packedRefs },
      this.gitRefsBase ?? new Map(),
      this.gitPackedRefsMap ?? new Map(),
    );
    const headChanged = headRaw !== undefined && headRaw !== this.gitHeadBase;
    return {
      hasObjects,
      hasIndex,
      headRaw,
      updates: delta.updates,
      deletions: delta.deletions,
      effectiveWorkerRefs: delta.effectiveWorkerRefs,
      hasMutations: delta.updates.size > 0 || delta.deletions.length > 0 || headChanged || hasIndex,
    };
  }

  /**
   * Copy the overlay's loose Git objects into the live repository (v0.7.0 Pass 4A).
   *
   * Objects are content-addressed and immutable, so copying them touches no ref, `HEAD`,
   * index or worktree file. Existing objects are never rewritten.
   * @returns {Promise<void>}
   */
  async copyUpperGitObjects() {
    const walk = async (dir, relDir) => {
      const entries = await fsp.readdir(dir, { withFileTypes: true }).catch(() => []);
      for (const entry of entries) {
        const full = path.join(dir, entry.name);
        const sub = relDir.length > 0 ? `${relDir}/${entry.name}` : entry.name;
        const stat = await lstatOrUndefined(full);
        if (stat === undefined) continue;
        if (stat.isDirectory()) {
          await walk(full, sub);
          continue;
        }
        if (!stat.isFile()) continue;
        const rel = `.git/objects/${sub}`;
        if (this.writeEscapesRepo(rel)) continue;
        const dest = path.join(this.repoRoot, rel);
        await fsp.mkdir(path.dirname(dest), { recursive: true }).catch(() => {});
        await copyAppliedFile(full, dest, rel, stat);
      }
    };
    await walk(path.join(this.upper, '.git', 'objects'), '');
  }

  /**
   * Verify every Git assumption under `.git/index.lock`, before ANY live write (v0.7.0 Pass
   * 4A). Returns a conflict `{ rel, reason }` when the live repository no longer matches the
   * baseline this workspace opened on: the checkout moved, a touched ref advanced (including
   * an empty commit on the baseline branch), a touched branch is checked out in another
   * worktree, the worker's HEAD target is invalid or missing, or the live index was staged.
   * @param {{ updates: Map<string, string>, deletions: string[], effectiveWorkerRefs: Map<string, string>, headRaw: string | undefined, hasIndex: boolean }} upperGit
   * @returns {Promise<{ rel: string, reason: string } | undefined>}
   */
  async preflightGitApply(upperGit) {
    const liveHead = readLiveHeadText(this.repoRoot);
    if (liveHead !== this.gitHeadBase) {
      return {
        rel: '.git/HEAD',
        reason: `checkout conflict — HEAD moved after this worker opened (from ${this.gitHeadBase} to ${liveHead ?? 'unreadable'}); kept the live checkout untouched`,
      };
    }
    const liveRefs = await readLiveRefs(this.repoRoot);
    if (liveRefs === undefined) {
      return {
        rel: '.git/HEAD',
        reason: 'ref conflict — could not list the live refs (git for-each-ref failed); kept the live checkout untouched',
      };
    }
    const baseSymbolic = /^ref:\s*(\S+)$/.exec(this.gitHeadBase ?? '');
    const touched = new Set([...upperGit.updates.keys(), ...upperGit.deletions]);
    if (baseSymbolic !== null) touched.add(baseSymbolic[1]);
    for (const name of touched) {
      const baseOid = this.gitRefsBase.get(name);
      if (liveRefs.get(name) !== baseOid) {
        return {
          rel: `.git/${name}`,
          reason: `ref conflict — ${name} moved after this worker opened (was ${baseOid ?? 'absent'}, now ${liveRefs.get(name) ?? 'absent'}); kept the live checkout untouched`,
        };
      }
    }
    const occupiedBranches = new Set();
    for (const name of upperGit.updates.keys()) if (name.startsWith('refs/heads/')) occupiedBranches.add(name);
    for (const name of upperGit.deletions) if (name.startsWith('refs/heads/')) occupiedBranches.add(name);
    const headChanged = upperGit.headRaw !== undefined && upperGit.headRaw !== this.gitHeadBase;
    if (headChanged) {
      const symbolic = /^ref:\s*(.+)$/.exec(upperGit.headRaw);
      if (symbolic !== null) {
        const safeRef = await validateSymbolicHeadRef(this.repoRoot, symbolic[1]);
        if (safeRef === undefined) {
          return {
            rel: '.git/HEAD',
            reason: `ref conflict — this worker wrote an invalid symbolic HEAD (${upperGit.headRaw}); kept the live checkout untouched`,
          };
        }
        if (safeRef.startsWith('refs/heads/')) occupiedBranches.add(safeRef);
        const expectedTip = upperGit.effectiveWorkerRefs.get(safeRef);
        const updatedByWorker = upperGit.updates.has(safeRef);
        // A branch the worker created/advanced is written by the atomic ref transaction below
        // (its baseline tip was already verified above); a branch the worker only switched to
        // must still be live at the tip the worker's effective state names (v0.6.6 A05).
        if (expectedTip === undefined || (!updatedByWorker && liveRefs.get(safeRef) !== expectedTip)) {
          return {
            rel: `.git/${safeRef}`,
            reason: `ref conflict — the branch ${safeRef} this worker switched HEAD to is ${liveRefs.get(safeRef) ?? 'missing'} instead of the worker's expected ${expectedTip ?? 'unborn'}; kept the live checkout untouched`,
          };
        }
      } else if (normalizeGitOid(upperGit.headRaw) === undefined) {
        return {
          rel: '.git/HEAD',
          reason: `ref conflict — this worker wrote a malformed HEAD (${upperGit.headRaw}); kept the live checkout untouched`,
        };
      }
    }
    for (const name of occupiedBranches) {
      const occupied = await branchOccupiedByOtherWorktree(this.repoRoot, name);
      if (!occupied.ok) {
        return {
          rel: `.git/${name}`,
          reason: `ref conflict — worktree occupancy for ${name} could not be verified (${'error' in occupied ? occupied.error : 'unknown'}); kept the live checkout untouched`,
        };
      }
      if (occupied.occupiedBy !== undefined) {
        return {
          rel: `.git/${name}`,
          reason: `ref conflict — ${name} is checked out in another worktree (${occupied.occupiedBy}); kept the live checkout untouched`,
        };
      }
    }
    if (upperGit.hasIndex) {
      const liveStat = await lstatOrUndefined(this.gitIndexPath);
      const liveBytes = liveStat?.isFile() === true ? await fsp.readFile(this.gitIndexPath).catch(() => undefined) : undefined;
      const unchanged = this.gitIndexBase === undefined
        ? liveBytes === undefined
        : liveBytes !== undefined && this.gitIndexBase.equals(liveBytes);
      if (!unchanged) {
        return {
          rel: '.git/index',
          reason: 'staging conflict — the repository git index changed while this worker ran; kept the live checkout untouched',
        };
      }
    }
    return undefined;
  }

  /**
   * Apply the worker's ref and `HEAD` changes in one fail-fast Git-native step (v0.7.0 Pass
   * 4A).
   *
   * Ref updates and deletions land in ONE atomic `git update-ref --stdin` transaction that
   * compares every touched ref against the baseline OID it carried when the workspace opened.
   * `HEAD` is then switched with `git symbolic-ref` (symbolic target) or
   * `git update-ref --no-deref` (detached OID), so Git itself owns `.git/HEAD.lock` and the
   * reflogs. Any failure reports a structural conflict and flags the settlement `unpreserved`,
   * and the caller then skips index publication.
   *
   * @param {{ updates: Map<string, string>, deletions: string[], effectiveWorkerRefs: Map<string, string>, headRaw: string | undefined }} upperGit
   * @param {Array<{ rel: string, kind: string, reason: string, candidates: string[] }>} conflicts
   * @returns {Promise<{ unpreserved: boolean, headConflicted: boolean, appliedHead: string | undefined }>}
   */
  async applyGitRefs(upperGit, conflicts) {
    const failHead = (reason) => {
      conflicts.push({ rel: '.git/HEAD', kind: 'structural', reason, candidates: [] });
    };
    const lines = ['start'];
    for (const [name, rawOid] of upperGit.updates ?? new Map()) {
      const newOid = normalizeGitOid(rawOid);
      if (newOid === undefined) continue;
      const baseOid = this.gitRefsBase.get(name);
      if (baseOid === newOid) continue;
      lines.push(`update ${name} ${newOid} ${baseOid ?? zeroGitOid(newOid)}`);
    }
    for (const name of upperGit.deletions ?? []) {
      if (upperGit.effectiveWorkerRefs?.has(name) === true) continue;
      const baseOid = this.gitRefsBase.get(name);
      if (baseOid === undefined) continue;
      lines.push(`delete ${name} ${baseOid}`);
    }
    if (lines.length > 1) {
      lines.push('commit');
      const result = await runGitCommand(
        this.repoRoot,
        ['update-ref', '-m', 'flare worker apply', '--stdin'],
        undefined,
        `${lines.join('\n')}\n`,
      );
      if (result.code !== 0) {
        const detail = result.stderr.trim().split('\n')[0] ?? `exit ${result.code ?? 'null'}`;
        failHead(`ref conflict — the live refs moved while this worker ran (${detail}); kept the live refs untouched`);
        return { unpreserved: true, headConflicted: true, appliedHead: readLiveHeadText(this.repoRoot) };
      }
    }
    const headChanged = upperGit.headRaw !== undefined && upperGit.headRaw !== this.gitHeadBase;
    if (headChanged) {
      const symbolic = /^ref:\s*(.+)$/.exec(upperGit.headRaw);
      let result;
      if (symbolic !== null) {
        const safeRef = await validateSymbolicHeadRef(this.repoRoot, symbolic[1]);
        result = safeRef === undefined
          ? { code: 1, stderr: `invalid symbolic HEAD (${upperGit.headRaw})` }
          : await runGitCommand(this.repoRoot, ['symbolic-ref', '-m', 'flare worker apply', 'HEAD', safeRef]);
      } else {
        const oid = normalizeGitOid(upperGit.headRaw);
        result = oid === undefined
          ? { code: 1, stderr: `invalid HEAD (${upperGit.headRaw})` }
          : await runGitCommand(this.repoRoot, ['update-ref', '--no-deref', '-m', 'flare worker apply', 'HEAD', oid]);
      }
      if (result.code !== 0) {
        const detail = result.stderr.trim().split('\n')[0] ?? `exit ${result.code ?? 'null'}`;
        failHead(`ref conflict — HEAD could not be updated (${detail}); kept the live HEAD`);
        return { unpreserved: true, headConflicted: true, appliedHead: readLiveHeadText(this.repoRoot) };
      }
    }
    return {
      unpreserved: false,
      headConflicted: false,
      appliedHead: headChanged ? upperGit.headRaw : this.gitHeadBase,
    };
  }


  async applyToRepo() {
    const changes = await this.changedFiles();
    const upperGit = await this.collectUpperGitMutations();
    const gitManaged = upperGit.hasMutations
      && this.gitRefBaseSnapshot === true && this.gitHeadBase !== undefined;
    if (upperGit.hasMutations && !gitManaged) {
      return {
        changes,
        modified_paths: [],
        conflicts: [{
          rel: '.git/HEAD',
          kind: 'structural',
          reason: 'git conflict — this workspace has Git changes that cannot be applied to a non-standard checkout; kept the live checkout untouched',
          candidates: [],
        }],
        unpreserved: true,
      };
    }
    const applyIndexLockPath = path.join(this.repoRoot, '.git', 'index.lock');
    let applyLockHandle;
    let applyLockOwned = false;
    /** Release the apply's `.git/index.lock` (close, then unlink at most once). */
    const releaseApplyIndexLock = async () => {
      if (applyLockHandle !== undefined) {
        const handle = applyLockHandle;
        applyLockHandle = undefined;
        await handle.close().catch(() => {});
      }
      if (applyLockOwned) {
        applyLockOwned = false;
        await fsp.rm(applyIndexLockPath, { force: true }).catch(() => {});
      }
    };
    try {
      if (gitManaged) {
        // ---- checkout ownership + pre-flight (v0.7.0 Pass 4A) ------------------------------ //
        // A Git-mutating apply holds `.git/index.lock` from before the merge engine runs until
        // after refs, HEAD and the staged index have landed: the lock natively blocks any
        // concurrent `git checkout`, `git add` or `git commit`, while `git update-ref` and
        // `git worktree list` still succeed. Every assumption is verified under the lock, so
        // ANY conflict fails fast before a single live worktree/ref/HEAD/index byte changes.
        const failFast = async (rel, reason) => {
          await releaseApplyIndexLock();
          return {
            changes,
            modified_paths: [],
            conflicts: [{ rel, kind: 'structural', reason, candidates: [] }],
            unpreserved: true,
          };
        };
        if (this.writeEscapesRepo('.git/index') || this.writeEscapesRepo('.git/index.lock')) {
          return await failFast('.git/index', BLOCKED_WRITE_REASON);
        }
        try {
          applyLockHandle = await fsp.open(applyIndexLockPath, 'wx', 0o600);
          applyLockOwned = true;
        } catch (error) {
          if (error?.code !== 'EEXIST') throw error;
          return await failFast('.git/index', 'staging conflict — .git/index.lock is held by another git process; kept the live checkout untouched');
        }
        const problem = await this.preflightGitApply(upperGit);
        if (problem !== undefined) return await failFast(problem.rel, problem.reason);
        // Objects are immutable and content-addressed: copy them before anything names them.
        if (upperGit.hasObjects) await this.copyUpperGitObjects();
      } else if (upperGit.hasObjects) {
        await this.copyUpperGitObjects();
      }
    /**
     * Every path this workspace's upper layer still holds (v0.6.4 H13): the raw walk copies
     * these after the merge engine returns, so they are reserved before the engine allocates
     * any conflict candidate, and every candidate the engine wrote is verified after the walk.
     */
    const pendingUpperPaths = await this.listPendingUpperPaths();
    /** The bytes each conflict candidate the merge engine wrote carries, by candidate name. */
    const settledCandidateBytes = new Map();
    // The change set is applied by the shared engine — the same code path the parallel
    // merge runs — so single and parallel apply can no longer drift apart.
    const settled = await mergeModifyWorkspaces(this.repoRoot, [this], {
      changes,
      onCandidateBytes: (written) => {
        for (const [rel, bytes] of written) settledCandidateBytes.set(rel, bytes);
      },
    });
    const conflicts = [...settled.conflicts];
    /** The paths of this apply's change set: the engine owns them, the walk skips them. */
    const changeRels = new Set(changes.map(change => change.rel));
    /** Proper ancestors of change-set paths: the walk descends into them for ignored content. */
    const changeAncestors = new Set();
    for (const rel of changeRels) {
      let index = rel.indexOf('/');
      while (index !== -1) {
        changeAncestors.add(rel.slice(0, index));
        index = rel.indexOf('/', index + 1);
      }
    }
    /** True when a conflicted worker index, ref or commit could not be preserved anywhere. */
    let walkUnpreserved = false;
    /**
     * Newly created upper directories whose staged mode is not owner-writable (v0.6.6 A06):
     * they are born `0700` so their children can land, then tightened after the walk.
     * @type {Array<{ path: string, rel: string, mode: number }>}
     */
    const pendingWalkDirModes = [];
    /**
     * Repository-relative names conflict candidates written by the walk must not take: every
     * pending upper path is about to be copied by the walk, so a candidate landing on one of
     * those names would be overwritten in the same pass (v0.6.4 H12). Grows as candidates
     * are allocated so two candidates never share a name either.
     */
    const reservedWalkNames = new Set([...pendingUpperPaths, ...settledCandidateBytes.keys()]);
    /** The bytes each conflict candidate the raw walk wrote carries, by candidate name. */
    const walkCandidateBytes = new Map();
    /**
     * Whether a conflict candidate was already written at `rel` by the merge engine or the
     * walk: a later step of this pass must never overwrite, remove or turn it into a
     * directory (v0.6.4 H13).
     * @param {string} rel repository-relative path
     * @returns {boolean}
     */
    const candidateOwnsLeaf = (rel) => settledCandidateBytes.has(rel) || walkCandidateBytes.has(rel);
    /**
     * Preserve the worker's version of a walk-handled path beside the live entry it could
     * not replace (v0.6.4 H12), returning the candidate's name (or `undefined` on failure).
     * @param {string} rel repository-relative path
     * @param {Buffer | undefined} bytes the worker's content, or its symlink target text
     * @returns {Promise<string | undefined>}
     */
    const preserveWalkCandidate = async (rel, bytes) => {
      if (bytes === undefined) return undefined;
      let written;
      try {
        written = await writeRepoConflictCandidate(this.repoRoot, `${rel}.conflict`, bytes, reservedWalkNames);
      } catch {
        written = undefined;
      }
      if (written === undefined) return undefined;
      reservedWalkNames.add(written);
      walkCandidateBytes.set(written, bytes);
      return written;
    };
    /**
     * Keep the live entry, preserve the worker's bytes/link target as a candidate and push a
     * structural conflict naming it. A failed preservation flags the workspace unpreserved so
     * the caller retains the overlay (v0.6.4 L03).
     * @param {string} rel repository-relative path
     * @param {string} upperPath upper-layer path to read the worker's version from
     * @param {import('node:fs').Stats} stat upper-layer lstat
     * @param {string} reason conflict reason without the candidate suffix
     * @returns {Promise<void>}
     */
    const keepWalkConflict = async (rel, upperPath, stat, reason) => {
      let bytes;
      if (stat.isSymbolicLink()) {
        const target = await fsp.readlink(upperPath).catch(() => undefined);
        bytes = target === undefined ? undefined : Buffer.from(target, 'utf8');
      } else {
        bytes = await fsp.readFile(upperPath).catch(() => undefined);
      }
      const candidate = await preserveWalkCandidate(rel, bytes);
      if (candidate === undefined) walkUnpreserved = true;
      conflicts.push({
        rel,
        kind: 'structural',
        reason: candidate === undefined
          ? `${reason} (the worker's version could not be preserved)`
          : `${reason} and preserved the worker's version as ${candidate}`,
        candidates: candidate === undefined ? [] : [candidate],
      });
    };
    /**
     * Apply one non-`.git/` regular file or symlink from the upper layer to the repository
     * with the destination checks the merge engine applies to change-set paths (v0.6.4
     * H12). An ignored output is not in the change set, so the walk owns its destination:
     * the live entry may only be replaced when it is unchanged from the base this workspace
     * recorded (or the worker's content already matches it); otherwise the live entry stays
     * and the worker's version is preserved as a conflict candidate.
     * @param {string} rel repository-relative path
     * @param {string} upperPath upper-layer path
     * @param {import('node:fs').Stats} stat upper-layer lstat
     * @param {string} dest absolute destination path
     * @returns {Promise<void>}
     */
    const applyWalkLeaf = async (rel, upperPath, stat, dest) => {
      const isLink = stat.isSymbolicLink();
      const record = this.baseSnapshots.get(rel);
      const destStat = await lstatOrUndefined(dest);
      const workerBytes = isLink ? undefined : await fsp.readFile(upperPath).catch(() => undefined);
      const workerLink = isLink ? await fsp.readlink(upperPath).catch(() => undefined) : undefined;
      /** Whether the live bytes are exactly the base this workspace recorded. */
      const liveIsBase = (liveBytes) => {
        if (liveBytes === undefined || record?.kind !== 'file') return false;
        if (record.bytes !== undefined) return liveBytes.equals(record.bytes);
        if (record.digest !== undefined) return sha256Hex(liveBytes) === record.digest;
        return false;
      };
      /**
       * Land the worker's symlink at `dest`, verifying the link really exists afterwards
       * (v0.6.5 N23).
       *
       * `rm` and `symlink` failures used to be swallowed with `.catch(() => {})`, so a link
       * that could not be written (a `0555` parent answered EACCES) reported a clean apply
       * while the live entry stayed. Nothing is swallowed here: an unreadable worker target,
       * a failed `mkdir`/`rm`/`symlink`, or a link that does not read back with the worker's
       * target keeps the live entry and goes through {@link keepWalkConflict}, which
       * preserves the target as a `0600` conflict candidate (root-flattened when the parent
       * refuses writes) and flags the workspace unpreserved when even that fails.
       * @param {string} rel repository-relative path
       * @param {string} upperPath upper-layer path
       * @param {import('node:fs').Stats} stat upper-layer lstat
       * @param {string} dest absolute destination path
       * @param {string | undefined} workerLink the worker's symlink target
       * @returns {Promise<boolean>} true when the symlink landed and verified
       */
      const writeWalkSymlink = async (rel, upperPath, stat, dest, workerLink) => {
        if (workerLink === undefined) {
          await keepWalkConflict(rel, upperPath, stat, `structural conflict — this worker's symlink at ${rel} has no readable target; kept the repository's entry`);
          return false;
        }
        try {
          // `atomicReplaceSymlink` creates the replacement link beside `dest` before touching
          // it: a refused or out-of-space `symlink` (ENOSPC/EACCES) leaves the live file or
          // directory intact, a non-directory destination is replaced with one `rename`, and
          // a live directory is parked and restored if the install fails (v0.6.6 G11). The
          // helper verifies the link reads back with the worker target.
          await atomicReplaceSymlink(dest, workerLink);
          return true;
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          await keepWalkConflict(
            rel, upperPath, stat,
            `structural conflict — the worker's symlink at ${rel} could not be written (${message}); kept the repository's entry`,
          );
          return false;
        }
      };
      /** Land the worker's file or symlink at `dest`. */
      const writeWorker = async () => {
        if (isLink) {
          await writeWalkSymlink(rel, upperPath, stat, dest, workerLink);
          return;
        }
        await fsp.mkdir(path.dirname(dest), { recursive: true }).catch(() => {});
        await copyAppliedFile(upperPath, dest, rel, stat);
      };
      if (record?.kind === 'unknown' && destStat !== undefined) {
        // The base sits beneath a subtree the snapshot never enumerated (v0.6.5 N07): nothing
        // proves the live entry is the one the worker started from, so the live entry is
        // kept and the worker's output preserved beside it. Identical content converges, and
        // an absent destination still lands below (a brand-new ignored build output).
        const liveBytesAtDest = destStat.isFile() === true ? await fsp.readFile(dest).catch(() => undefined) : undefined;
        const sameFile = !isLink && workerBytes !== undefined && liveBytesAtDest !== undefined && liveBytesAtDest.equals(workerBytes);
        const sameLink = destStat.isSymbolicLink() === true && isLink && workerLink !== undefined
          && (await fsp.readlink(dest).catch(() => undefined)) === workerLink;
        if (!sameFile && !sameLink) {
          await keepWalkConflict(
            rel, upperPath, stat,
            `structural conflict — the repository entry ${rel} cannot be verified against the base this worker started from; kept the repository's entry`,
          );
          return;
        }
        if (sameFile && (destStat.mode & 0o777) !== (stat.mode & 0o777)) {
          // Identical bytes but a mode the worker changed: with no verified base there is no
          // way to tell the worker's `chmod` from an editor's, so the conflict is reported
          // instead of silently dropping the mode change with zero conflicts (v0.6.6 A08).
          await keepWalkConflict(
            rel, upperPath, stat,
            `structural conflict — the mode change on ${rel} cannot be reconciled without a verified base; kept the repository's mode`,
          );
          return;
        }
      }
      if (destStat?.isDirectory() === true) {
        // A live directory can only be replaced when the worker replaced that directory AND
        // its deletion scope is captured and verified untouched since (v0.6.4 H09/H12).
        let replaceable = record?.kind === 'dir';
        if (replaceable) {
          const state = await this.replacedDirectoryState(rel);
          replaceable = state !== undefined && (state.preserved ?? []).length === 0;
        }
        if (!replaceable) {
          await keepWalkConflict(rel, upperPath, stat, `structural conflict — the repository holds a directory at ${rel} that this worker's change cannot replace; kept the repository's directory`);
          return;
        }
        if (isLink) {
          // `atomicReplaceSymlink` prepares the link before parking the directory and
          // restores it when the install fails (v0.6.6 G11); a refusal is a conflict.
          await writeWalkSymlink(rel, upperPath, stat, dest, workerLink);
          return;
        }
        try {
          // Create the replacement file before parking the directory and restore the
          // directory if the install fails (v0.6.6 G11): a late `ENOSPC` never deletes it.
          if (workerBytes === undefined) throw new Error('the worker file could not be read');
          await atomicReplaceDirectoryWithFile(dest, workerBytes, stat.mode & 0o777);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          await keepWalkConflict(
            rel, upperPath, stat,
            `structural conflict — the worker's file at ${rel} could not replace the repository's directory (${message}); kept the repository's directory`,
          );
        }
        return;
      }
      if (destStat?.isFile() === true) {
        // The mode a live-file update leaves behind (v0.6.5 N21): the worker's `chmod` only
        // when it actually changed the mode from the recorded base, otherwise the live
        // repository's own mode — an ignored-file copy must never reverse a `chmod` the
        // editor made while the worker ran.
        const finalMode = mergedMode(stat, destStat.mode & 0o777, record?.kind === 'file' ? record.mode : undefined);
        const liveBytes = await fsp.readFile(dest).catch(() => undefined);
        if (!isLink) {
          if (liveBytes !== undefined && workerBytes !== undefined && liveBytes.equals(workerBytes)) {
            // Identical content: no bytes are owed, so re-copying would be both redundant and
            // fatal on an unwritable live file (a `0444` ignored output answered EACCES).
            // Only a mode that actually differs from the live entry is applied, through the
            // hardlink-safe mode path (v0.6.5 review).
            if (finalMode !== undefined && (destStat.mode & 0o777) !== finalMode) {
              await applyRepoFileMode(this.repoRoot, dest, finalMode);
            }
            return;
          }
          if (liveIsBase(liveBytes)) {
            await fsp.mkdir(path.dirname(dest), { recursive: true }).catch(() => {});
            await copyAppliedFile(upperPath, dest, rel, stat, finalMode);
            return;
          }
          await keepWalkConflict(
            rel, upperPath, stat,
            record?.kind === 'file'
              ? `structural conflict — the repository file ${rel} changed after this worker staged its ignored output; kept the repository's file`
              : `structural conflict — the repository holds a regular file at ${rel} that this worker's change cannot replace; kept the repository's file`,
          );
          return;
        }
        // The worker staged a symlink over a live regular file.
        if (liveIsBase(liveBytes)) {
          await writeWalkSymlink(rel, upperPath, stat, dest, workerLink);
          return;
        }
        await keepWalkConflict(rel, upperPath, stat, `structural conflict — the repository holds a regular file at ${rel} that this worker's symlink cannot replace; kept the repository's file`);
        return;
      }
      if (destStat?.isSymbolicLink() === true) {
        const liveLink = await fsp.readlink(dest).catch(() => undefined);
        if (isLink && workerLink !== undefined && liveLink === workerLink) return;
        if (record?.kind === 'symlink' && record.linkTarget !== undefined && liveLink === record.linkTarget) {
          if (isLink) {
            await writeWalkSymlink(rel, upperPath, stat, dest, workerLink);
            return;
          }
          // A matching live symlink replaced by the worker's regular file: replace it
          // atomically through a private temp (v0.6.6 Piece 5 review, matching `merge.js`'s
          // `writeRepoFile`). Unlinking first left the live entry deleted when the copy then
          // ran out of space (`ENOSPC`), and writing in place would follow the link into its
          // target (v0.6.5 N23); the rename replaces the link itself only after the
          // replacement file exists and carries its final mode.
          try {
            if (workerBytes === undefined) throw new Error('the worker file could not be read');
            await fsp.mkdir(path.dirname(dest), { recursive: true });
            await atomicReplaceFile(dest, workerBytes, stat.mode & 0o777);
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            await keepWalkConflict(
              rel, upperPath, stat,
              `structural conflict — the repository's symlink at ${rel} could not be replaced by this worker's file (${message}); kept the repository's entry`,
            );
          }
          return;
        }
        await keepWalkConflict(rel, upperPath, stat, `structural conflict — the repository holds the symlink ${rel} that this worker's change cannot replace; kept the repository's symlink`);
        return;
      }
      if (destStat !== undefined) {
        await keepWalkConflict(rel, upperPath, stat, `structural conflict — the repository holds a special file at ${rel} that this worker's change cannot replace; kept it`);
        return;
      }
      // The live destination is absent.
      if (record?.kind === 'file' || record?.kind === 'symlink') {
        // The editor deleted a path the worker staged an ignored output over.
        let workerUnchanged;
        if (record.kind === 'file') {
          workerUnchanged = !isLink && workerBytes !== undefined && (
            record.bytes !== undefined
              ? workerBytes.equals(record.bytes)
              : (record.digest !== undefined && sha256Hex(workerBytes) === record.digest)
          );
        } else {
          workerUnchanged = isLink && workerLink !== undefined && workerLink === record.linkTarget;
        }
        if (workerUnchanged) return;
        await keepWalkConflict(rel, upperPath, stat, `delete-vs-edit conflict — the repository no longer holds ${rel} (deleted after this worker staged the change); kept it deleted`);
        return;
      }
      if (record === undefined || record.kind === 'absent' || record.kind === 'unknown') {
        // Nothing exists on disk to overwrite: a brand-new ignored build output lands even
        // when its base could not be verified (v0.6.5 N07).
        await writeWorker();
        return;
      }
      await keepWalkConflict(rel, upperPath, stat, `structural conflict — the repository entry ${rel} changed kind after this worker staged the change; kept the repository's entry`);
    };
    const block = (rel) => {
      conflicts.push({ rel, kind: 'symlink', reason: BLOCKED_WRITE_REASON, candidates: [] });
    };
    /**
     * Walk the raw upper layer for what the change set leaves out: ignored outputs and build
     * caches. `.git/` is skipped whole — Git changes land through {@link applyGitRefs} and
     * immutable objects were already copied by {@link copyUpperGitObjects}. Entries the
     * engine owns are skipped; a directory the editor replaced with a non-directory is kept
     * (never `rm`'d) when change-set paths live beneath it, because the engine already
     * decided them.
     */
    const walkUpper = async (dir, relDir) => {
      const entries = await fsp.readdir(dir, { withFileTypes: true }).catch(() => []);
      for (const entry of entries) {
        const rel = relDir.length > 0 ? `${relDir}/${entry.name}` : entry.name;
        const upperPath = path.join(dir, entry.name);
        const dest = path.join(this.repoRoot, rel);
        const stat = await lstatOrUndefined(upperPath);
        if (stat === undefined) continue;
        if (rel === '.git') continue;
        if (stat.isCharacterDevice()) {
          // A whiteout deletes `rel`: the engine owns it when it is a change of the set,
          // otherwise the removal is bounded by the scope captured when the overlay removed
          // it, so a file the editor changed afterwards is kept (Round-3 R14).
          if (changeRels.has(rel)) continue;
          if (candidateOwnsLeaf(rel)) {
            conflicts.push({
              rel,
              kind: 'structural',
              reason: `structural conflict — the whiteout for ${rel} cannot remove the conflict candidate already written there; kept the candidate`,
              candidates: [],
            });
            continue;
          }
          if (this.writeEscapesRepo(rel, false)) { block(rel); continue; }
          await this.removeScopedEntry(rel, rel, conflicts, { reportConflicts: false });
          continue;
        }
        if (entry.name.startsWith('.wh.')) {
          const targetRel = relDir.length > 0 ? `${relDir}/${entry.name.slice(4)}` : entry.name.slice(4);
          if (targetRel.length === 0) continue;
          if (targetRel === '.git' || targetRel.startsWith('.git/')) continue;
          if (changeRels.has(targetRel)) continue;
          if (candidateOwnsLeaf(targetRel)) {
            conflicts.push({
              rel: targetRel,
              kind: 'structural',
              reason: `structural conflict — the whiteout for ${targetRel} cannot remove the conflict candidate already written there; kept the candidate`,
              candidates: [],
            });
            continue;
          }
          if (this.writeEscapesRepo(targetRel, false)) { block(targetRel); continue; }
          await this.removeScopedEntry(targetRel, targetRel, conflicts, { reportConflicts: false });
          continue;
        }
        if (entry.name === '.wh..wh..opq') continue;
        if (stat.isDirectory()) {
          if (this.writeEscapesRepo(rel)) { block(rel); continue; }
          if (candidateOwnsLeaf(rel)) {
            // A conflict candidate already stands at this name as a file: the staged
            // directory cannot replace it, so the worker's proposed subtree never lands
            // (v0.6.4 H13). The overlay's upper layer is then the only copy of that
            // subtree: retain the workspace for recovery rather than disposing it
            // (v0.6.5 N24).
            walkUnpreserved = true;
            conflicts.push({
              rel,
              kind: 'structural',
              reason: `structural conflict — the repository holds a conflict candidate at ${rel} that this worker's directory cannot replace; kept the candidate and retained the workspace for recovery`,
              candidates: [],
            });
            continue;
          }
          const destStat = await lstatOrUndefined(dest);
          /**
           * Whether this walk created `dest` (so its staged mode is applied here, v0.6.6 A06).
           * A brand-new directory is born private (`0700`) while its children land, then given
           * the worker's own mode; an existing live directory keeps its mode unless the worker
           * actually changed it from the recorded base directory mode.
           */
          let createdDir = destStat === undefined;
          if (destStat === undefined) {
            await fsp.mkdir(dest, { recursive: true, mode: 0o700 }).catch(() => {});
          } else if (destStat.isDirectory()) {
            const dirRecord = this.baseSnapshots.get(rel);
            const dirFinalMode = mergedMode(
              stat,
              destStat.mode & 0o777,
              dirRecord?.kind === 'dir' ? dirRecord.mode : undefined,
            );
            if (dirFinalMode !== undefined && (destStat.mode & 0o777) !== dirFinalMode) {
              try {
                await fsp.chmod(dest, dirFinalMode);
              } catch (error) {
                if (!isGitInternal(rel)) {
                  const message = error instanceof Error ? error.message : String(error);
                  conflicts.push({
                    rel,
                    kind: 'structural',
                    reason: `structural conflict — the directory mode on ${rel} could not be applied (${message}); kept the repository's directory mode`,
                    candidates: [],
                  });
                }
              }
            }
          } else if (!destStat.isDirectory()) {
            // A non-directory the editor saved where the upper layer holds a directory:
            // when the change set owns paths beneath it the engine kept that entry and
            // reported them (re-audit H07); the walk keeps it too, never `rm`ing it.
            // Any ignored (non-change-set) entries the worker staged beneath this directory
            // have no other landing path — the engine does not see them — so the overlay is
            // the only copy of them: retain the workspace for recovery instead of letting
            // disposal destroy them (v0.6.5 Piece 6 review).
            if (changeAncestors.has(rel) || changeRels.has(rel)) {
              const prefix = `${rel}/`;
              // A tracked intermediate directory (`box/sub` for a tracked
              // `box/sub/tracked.txt`) is in both `pendingUpperPaths` and
              // `changeAncestors`; it is not an ignored child, so it must not flag the
              // overlay as unpreserved (v0.6.5 Piece 6 review).
              const unapplied = pendingUpperPaths.filter(entry =>
                entry.startsWith(prefix) && !changeRels.has(entry) && !changeAncestors.has(entry));
              if (unapplied.length > 0) {
                walkUnpreserved = true;
                const shown = unapplied.slice(0, 3).join(', ');
                const more = unapplied.length > 3 ? `, +${unapplied.length - 3} more` : '';
                conflicts.push({
                  rel,
                  kind: 'structural',
                  reason: `structural conflict — the repository entry ${rel} is not a directory, so this worker's unapplied entries under ${rel} (${shown}${more}) could not land; kept the repository's entry and retained the workspace for recovery`,
                  candidates: [],
                });
              }
              continue;
            }
            // The staged directory may replace the live entry only when that entry is still
            // what this worker started from (`rm f && mkdir f`, recorded as that same file)
            // — Round-4 T13: a file the editor saved or edited at that path since (an empty
            // `mkdir f` over a freshly saved regular `f`) is kept and reported instead of
            // being `rm`'d for an empty directory.
            const record = this.baseSnapshots.get(rel);
            if (record !== undefined) {
              const live = destStat.isSymbolicLink()
                ? { kind: 'symlink', link: await fsp.readlink(dest).catch(() => undefined) }
                : destStat.isFile()
                  ? { kind: 'file', bytes: await fsp.readFile(dest).catch(() => undefined) }
                  : { kind: 'other' };
              if (liveEntryChangedFromBase(record, live)) {
                const label = (kind) => kind === 'file' ? 'a regular file'
                  : kind === 'symlink' ? 'a symlink'
                    : kind === 'dir' ? 'a directory'
                      : kind === 'other' ? 'a special file' : 'absent';
                // The staged directory is skipped, so the worker's proposed subtree never
                // lands: keep the workspace so its upper layer remains for recovery
                // (v0.6.5 N24).
                walkUnpreserved = true;
                conflicts.push({
                  rel,
                  kind: 'structural',
                  reason: record.kind === live.kind
                    ? `structural conflict — the repository entry ${rel} changed after this worker staged a directory there; kept the repository's entry and retained the workspace for recovery`
                    : `structural conflict — the repository entry ${rel} is ${label(live.kind)} now but was ${label(record.kind)} when this worker staged a directory there; kept the repository's entry and retained the workspace for recovery`,
                  candidates: [],
                });
                continue;
              }
            }
            await fsp.rm(dest, { recursive: true, force: true }).catch(() => {});
            // Born private (`0700`) while the children land; the staged mode is applied after
            // the descent (v0.6.6 A06).
            await fsp.mkdir(dest, { recursive: true, mode: 0o700 }).catch(() => {});
            createdDir = true;
          }
          if (await isOpaqueUpperDirectory(upperPath)) {
            const scoped = this.deletionScopes.has(rel);
            await forEachOpaqueHiddenEntry(upperPath, dest, rel, async ({ rel: hiddenRel }) => {
              // The engine already removed (or kept) every hidden entry of the change set.
              if (changeRels.has(hiddenRel)) return;
              if (this.writeEscapesRepo(hiddenRel, false)) { block(hiddenRel); return; }
              if (scoped) {
                await this.removeScopedEntry(rel, hiddenRel, conflicts, { reportConflicts: false });
                return;
              }
              // Without a verified deletion scope the hidden live entry cannot be proven to
              // be the one the worker removed: keep it and report a structural conflict
              // instead of `rm -rf`-ing it blind (v0.6.4 H12).
              conflicts.push({
                rel: hiddenRel,
                kind: 'structural',
                reason: `structural conflict — the repository entry ${hiddenRel} was hidden by an opaque directory with no verified deletion scope; kept the repository's entry`,
                candidates: [],
              });
            });
          }
          await walkUpper(upperPath, rel);
          if (createdDir) {
            // Apply the staged directory's own mode now that its children have landed
            // (v0.6.6 A06). A read-only staged mode (`0500`) is deferred until the whole
            // walk finishes, so tightening a parent never blocks a nested child's chmod.
            const stagedMode = stat.mode & 0o777;
            if ((stagedMode & 0o200) !== 0) {
              try {
                await fsp.chmod(dest, stagedMode);
              } catch (error) {
                if (!isGitInternal(rel)) {
                  const message = error instanceof Error ? error.message : String(error);
                  conflicts.push({
                    rel,
                    kind: 'structural',
                    reason: `structural conflict — the directory mode on ${rel} could not be applied (${message}); kept 0700`,
                    candidates: [],
                  });
                }
              }
            } else {
              pendingWalkDirModes.push({ path: dest, rel, mode: stagedMode });
            }
          }
          continue;
        }
        if (changeRels.has(rel)) continue;
        if (stat.isSymbolicLink()) {
          // The link replaces its destination, so only the destination's parent matters.
          if (this.writeEscapesRepo(rel, false)) { block(rel); continue; }
        } else if (this.writeEscapesRepo(rel)) {
          // A copy follows an existing symlink at the destination, so it must not escape.
          block(rel);
          continue;
        }
        if (candidateOwnsLeaf(rel)) {
          // A conflict candidate was already written at this name (v0.6.4 H13): the staged
          // output never overwrites it — it is preserved beside it instead.
          await keepWalkConflict(rel, upperPath, stat, `structural conflict — a conflict candidate was already written at ${rel} and this worker's output cannot overwrite it; kept the candidate`);
          continue;
        }
        // A non-`.git/` leaf the change set leaves out (an ignored output) still gets the
        // merge engine's destination checks: live entries are only replaced when unchanged
        // from the recorded base, otherwise they are kept and the worker's version is
        // preserved as a conflict candidate (v0.6.4 H12).
        await applyWalkLeaf(rel, upperPath, stat, dest);
      }
    };
    await walkUpper(this.upper, '');
    // Directories created `0700` whose staged mode was read-only (`0500`): tighten them now
    // that every child has landed, deepest first (v0.6.6 A06).
    for (const entry of [...pendingWalkDirModes].sort((left, right) => right.rel.length - left.rel.length)) {
      await fsp.chmod(entry.path, entry.mode).catch(() => {});
    }
    /** Outcome of the ref/HEAD step: whether `HEAD` conflicted and what it now names. */
    let refsResult = { unpreserved: false, headConflicted: false, appliedHead: this.gitHeadBase };
    if (gitManaged) {
      // Apply the ref/HEAD delta AFTER the walk so the raw ignored outputs and conflict
      // candidates have landed; the atomic `git update-ref --stdin` transaction still aborts
      // the whole ref delta when any touched ref moved concurrently.
      const refsOutcome = /** @type {any} */ (await this.applyGitRefs(upperGit, conflicts));
      if (refsOutcome === true || refsOutcome?.unpreserved === true) walkUnpreserved = true;
      refsResult = refsOutcome !== null && typeof refsOutcome === 'object'
        ? refsOutcome
        : { unpreserved: refsOutcome === true, headConflicted: false, appliedHead: this.gitHeadBase };
    }
    // Publish the worker's staged index through the lock this apply holds, only while the
    // checkout is still the one this apply landed on and the live index is still the
    // baseline. Any mismatch keeps the live index and preserves the worker's beside it.
    if (gitManaged && upperGit.hasIndex && applyLockHandle !== undefined) {
      const expectedHead = refsResult.appliedHead ?? this.gitHeadBase;
      const liveHeadAfter = readLiveHeadText(this.repoRoot);
      const headOk = refsResult.headConflicted !== true && liveHeadAfter === expectedHead;
      const upperIndexPath = path.join(this.upper, '.git', 'index');
      const upperIndexStat = await lstatOrUndefined(upperIndexPath);
      const workerIndexBytes = upperIndexStat?.isFile() === true
        ? await fsp.readFile(upperIndexPath).catch(() => undefined)
        : undefined;
      const liveIndexStat = await lstatOrUndefined(this.gitIndexPath);
      const liveIndexBytes = liveIndexStat?.isFile() === true
        ? await fsp.readFile(this.gitIndexPath).catch(() => undefined)
        : undefined;
      const indexUnchanged = this.gitIndexBase === undefined
        ? liveIndexBytes === undefined
        : liveIndexBytes !== undefined && this.gitIndexBase.equals(liveIndexBytes);
      if (headOk && indexUnchanged && workerIndexBytes !== undefined) {
        await applyLockHandle.writeFile(workerIndexBytes);
        await applyLockHandle.chmod(upperIndexStat.mode & 0o777).catch(() => {});
        await applyLockHandle.close();
        applyLockHandle = undefined;
        await fsp.rename(applyIndexLockPath, this.gitIndexPath);
        // The rename moved our lock file onto the index: it is no longer ours to unlink.
        applyLockOwned = false;
      } else if (headOk && indexUnchanged) {
        // A non-regular upper index (a symlink or special entry): nothing to publish.
        await releaseApplyIndexLock();
      } else {
        await releaseApplyIndexLock();
        let candidate;
        if (workerIndexBytes !== undefined) {
          try {
            candidate = await writeRepoConflictCandidate(this.repoRoot, '.git/index.conflict', workerIndexBytes);
          } catch {
            candidate = undefined;
          }
          if (candidate === undefined) walkUnpreserved = true;
        }
        const reason = headOk
          ? "the repository's git index changed while this worker ran"
          : "the checkout HEAD moved before this worker's index could be published";
        const preserved = workerIndexBytes === undefined || candidate !== undefined;
        conflicts.push({
          rel: '.git/index',
          kind: 'structural',
          reason: preserved
            ? `staging conflict — ${reason}; kept the repository's index${candidate === undefined ? '' : ` and preserved this worker's index as ${candidate}`}`
            : `staging conflict — ${reason}; kept the repository's index and could not preserve this worker's index`,
          candidates: candidate === undefined ? [] : [candidate],
        });
      }
    }
    /**
     * Every conflict candidate this apply wrote — from the merge engine or the raw walk —
     * must still exist on disk with exactly the bytes it was written for (v0.6.4 H13). A
     * candidate that was overwritten or removed leaves the overlay's upper layer as the only
     * copy of that content, so the settlement is flagged unpreserved and the batch keeps this
     * workspace alive for recovery.
     * @param {Map<string, Buffer>} expected candidate name → bytes it was written with
     * @returns {Promise<void>}
     */
    const verifyCandidateBytes = async (expected) => {
      for (const [rel, bytes] of expected) {
        if (writeEscapesRepo(this.repoRoot, rel, true)) {
          walkUnpreserved = true;
          continue;
        }
        const candidatePath = path.join(this.repoRoot, rel);
        const candidateStat = await lstatOrUndefined(candidatePath);
        if (candidateStat?.isFile() !== true) {
          walkUnpreserved = true;
          continue;
        }
        const liveBytes = await fsp.readFile(candidatePath).catch(() => undefined);
        if (liveBytes === undefined || !liveBytes.equals(bytes)) walkUnpreserved = true;
      }
    };
    await verifyCandidateBytes(settledCandidateBytes);
    await verifyCandidateBytes(walkCandidateBytes);
    if (gitManaged) {
      // Re-anchor the baseline to the Git state just landed so a later apply of this same
      // workspace sees its Git changes as already applied instead of a stale conflict.
      const base = readGitRefBase(this.repoRoot);
      this.gitHeadBase = base.head;
      this.gitRefsBase = base.refs;
      this.gitPackedRefsMap = base.packedRefsMap;
      this.gitIndexBase = readGitIndexBytes(this.gitIndexPath);
    }
    const seen = new Set();
    const uniqueConflicts = [];
    for (const conflict of conflicts) {
      const key = `${conflict.rel}\u0000${conflict.kind}\u0000${conflict.reason}`;
      if (seen.has(key)) continue;
      seen.add(key);
      uniqueConflicts.push(conflict);
    }
    uniqueConflicts.sort((left, right) => left.rel.localeCompare(right.rel));
    return {
      changes,
      modified_paths: [...settled.modified_paths],
      conflicts: uniqueConflicts,
      // A conflict whose content could not be preserved leaves this workspace's upper layer
      // as the only copy of it: flagged so the caller keeps the workspace for recovery
      // (Round-4 T16/T20).
      ...(settled.unpreserved === true || walkUnpreserved ? { unpreserved: true } : {}),
    };
    } finally {
      // Always hand `.git/index.lock` back if this apply took it (v0.6.6 G10).
      await releaseApplyIndexLock();
    }
  }
}

export async function createWorkspace(repoRoot, options) {
  return new OverlayWorkspace(repoRoot, options);
}
