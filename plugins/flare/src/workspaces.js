/** Isolated copy-on-write workspaces over an overlayfs upper/lower pair. */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { canonicalizeExisting, followLogicalLink, isInsideRoot, writeEscapesRepo } from './containment.js';

const DEFAULT_READ_MAX_LINES = 2000;
const DEFAULT_READ_MAX_BYTES = 64 * 1024;
const DEFAULT_SHELL_TIMEOUT_SECS = 120;
const MAX_SHELL_TIMEOUT_SECS = 600;
const SHELL_LIVE_HEAD_BUDGET = 24 * 1024;
const SHELL_SPILL_TAIL_BYTES = 8 * 1024;
const BINARY_PROBE_BYTES = 8 * 1024;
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
 */
function gitIgnoredRelPaths(repoRoot, relPaths) {
  if (relPaths.length === 0) return Promise.resolve(new Set());
  return new Promise((resolve) => {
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
        'check-ignore', '-z', '--stdin',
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
        if (entry.length > 0) ignored.add(entry);
      }
      settle(ignored);
    });
    child.stdin.on('error', () => { /* child exited before reading stdin */ });
    child.stdin.end(`${relPaths.join('\0')}\0`);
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

function runCommand(command, args, { cwd, env, signal, timeoutMs, onOutput }) {
  return new Promise((resolve) => {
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
 * Copy one upper-layer file into the repository.
 *
 * Loose git objects are content-addressed: an object already in the repository has
 * exactly these bytes, and git writes them 0444 (read-only), so `copyFile` over one
 * raises EACCES — which aborted every accepted modify that had committed inside its
 * workspace. Existing objects are left alone, and any other `.git` internal that
 * cannot be written is tolerated rather than failing the whole apply.
 */
async function copyAppliedFile(upperPath, dest, rel, stat) {
  if (isGitObject(rel) && (await lstatOrUndefined(dest)) !== undefined) return;
  try {
    await fsp.copyFile(upperPath, dest);
    await fsp.chmod(dest, stat.mode).catch(() => {});
  } catch (error) {
    if (!isGitInternal(rel) || !isTolerableGitCopyError(error)) throw error;
  }
}

/**
 * Give an upper-layer copy of an existing repository file the repository's own permission
 * bits. Writing the copy would otherwise create it 0644, silently clearing an executable
 * bit — and the change set (which compares modes) would then report a `chmod` nobody
 * asked for.
 */
async function preserveLowerMode(repoRoot, relative, upperPath) {
  if (path.isAbsolute(relative)) return;
  const lower = await lstatOrUndefined(path.join(repoRoot, relative));
  if (lower === undefined || !lower.isFile()) return;
  await fsp.chmod(upperPath, lower.mode & 0o777).catch(() => {});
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
     * The lower-layer bytes and permission bits each path had when this workspace first
     * copied it up (`rel → { bytes, mode }`), recorded before the copy-up overwrites
     * anything. A straggler that starts after an earlier sibling has already landed edits
     * from the post-batch file, so its own recorded base — not the batch's pre-batch one —
     * is what its three-way merge has to compare against.
     * @type {Map<string, { bytes: Buffer | undefined, mode: number | undefined }>}
     */
    this.baseSnapshots = new Map();
  }

  /**
   * Remember the lower-layer state of `relative` the first time it is copied up into the
   * overlay: the bytes and permission bits the repository had when this workspace first
   * wrote the path. Never recorded twice — the first copy-up is the base every later edit
   * in this workspace was made against.
   * @param {string} relative repository-relative path (must be inside the repository)
   * @returns {Promise<void>}
   */
  async recordBaseSnapshot(relative) {
    if (path.isAbsolute(relative)) return;
    if (this.baseSnapshots.has(relative)) return;
    const lowerPath = path.join(this.repoRoot, relative);
    const stat = await lstatOrUndefined(lowerPath);
    if (stat === undefined || !stat.isFile()) {
      this.baseSnapshots.set(relative, { bytes: undefined, mode: undefined });
      return;
    }
    const bytes = await fsp.readFile(lowerPath).catch(() => undefined);
    this.baseSnapshots.set(relative, { bytes, mode: stat.mode & 0o777 });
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

  async isWhiteout(upperPath) {
    const stat = await lstatOrUndefined(upperPath);
    return stat !== undefined && stat.isCharacterDevice();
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

  async readEffective(rel) {
    const target = this.resolveTarget(rel);
    if (!target.inside) {
      const decision = await this.authorizeExternal('read', target.absolute, target.raw);
      if (!decision.ok) throw new Error(decision.reason ?? 'unsafe action denied');
      const stat = await lstatOrUndefined(target.absolute);
      if (stat === undefined) throw new Error(`file not found: ${target.raw}`);
      if (stat.isDirectory()) throw new Error(`${target.raw} is a directory`);
      return { bytes: await fsp.readFile(target.absolute), relative: target.raw, path: target.absolute, external: true };
    }
    // Build the layer paths from the target `resolveTarget` just proved is inside the
    // repository — the raw argument may be a symlinked-cwd absolute path `normalizeRel`
    // would reject.
    const { lowerPath, upperPath, relative } = this.effectivePaths(target.relative);
    if (await this.isWhiteout(upperPath)) throw new Error(`file not found: ${rel}`);
    const upperStat = await lstatOrUndefined(upperPath);
    if (upperStat !== undefined) {
      if (upperStat.isDirectory()) throw new Error(`${rel} is a directory`);
      return { bytes: await fsp.readFile(upperPath), relative, path: upperPath };
    }
    const lowerStat = await lstatOrUndefined(lowerPath);
    if (lowerStat === undefined) throw new Error(`file not found: ${rel}`);
    if (lowerStat.isDirectory()) throw new Error(`${rel} is a directory`);
    return { bytes: await fsp.readFile(lowerPath), relative, path: lowerPath, external: false };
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

  async edit(rel, target, replacement) {
    const trimmed = String(rel ?? '').trim();
    // Defence in depth: the worker catalog already refuses `edit` in a read-only workspace,
    // and a read-only workspace must not mutate a file even through an external path.
    if (this.readOnly) {
      return { content: `Error: Edit ${trimmed}: workspace is read-only`, summary: `Edit ${trimmed}`, isError: true };
    }
    if (String(target ?? '').length === 0) {
      return { content: `Error: Edit ${trimmed}: target text must not be empty`, summary: `Edit ${trimmed}`, isError: true };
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
    let before;
    try {
      before = (await this.readEffective(trimmed)).bytes.toString('utf8');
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
    await fsp.mkdir(path.dirname(upperPath), { recursive: true });
    await fsp.writeFile(upperPath, after, 'utf8');
    await preserveLowerMode(this.repoRoot, relative, upperPath);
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
    // First copy-up of an inside-repo path: record what the repository held before this
    // workspace wrote it, so a merge knows the base this write was made against.
    if (inside) await this.recordBaseSnapshot(relative);
    try {
      await fsp.mkdir(path.dirname(upperPath), { recursive: true });
      await fsp.writeFile(upperPath, String(content ?? ''), 'utf8');
    } catch (error) {
      // A parent component that is a file (`write('f.txt/inner', ...)`) fails with ENOTDIR:
      // report it as a tool error rather than throwing out of the tool call.
      return { content: `Error: Write ${trimmed}: ${error.message}`, summary: `Write ${trimmed}`, isError: true };
    }
    await preserveLowerMode(this.repoRoot, relative, upperPath);
    const lines = String(content ?? '').split('\n').length;
    const size = formatSize(Buffer.byteLength(String(content ?? ''), 'utf8'));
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
    const timeout = Math.min(
      Math.max(Number(timeoutSeconds ?? DEFAULT_SHELL_TIMEOUT_SECS) || DEFAULT_SHELL_TIMEOUT_SECS, 1),
      MAX_SHELL_TIMEOUT_SECS,
    );
    const runRoot = path.join(this.root, `run-${++this.shellSeq}`);
    const workDir = path.join(runRoot, 'work');
    const mergedDir = path.join(runRoot, 'merged');
    fs.mkdirSync(workDir, { recursive: true });
    fs.mkdirSync(mergedDir, { recursive: true });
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
      'exec bash -c "$6"',
    ].join('\n');
    const result = await runCommand(
      'unshare',
      ['-Ur', '-m', 'sh', '-c', wrapper, 'sh', this.repoRoot, this.upper, workDir, mergedDir, cwdRel, commandText],
      { cwd: this.repoRoot, env: process.env, signal, timeoutMs: timeout * 1000, onOutput },
    );
    // The mount's `work/work` directory is left at mode `000` by `userxattr`, so a plain
    // removal would fail and keep the run tree alive until the workspace is disposed.
    await removeTree(runRoot);
    const text = stripAnsi(result.stdout.toString('utf8'));
    let trailer;
    if (result.timedOut) trailer = `\n[timed out after ${timeout}s; exit code: 124]`;
    else if (result.aborted) trailer = `\n[cancelled; exit code: 130]`;
    else trailer = `\n[exit code: ${result.code}]`;
    const isError = result.code !== 0 || result.timedOut || result.aborted;
    return {
      content: `${text}${trailer}`,
      summary: `${clampChars(commandText, 60)} (${result.timedOut ? `timed out after ${timeout}s` : result.aborted ? 'cancelled' : `exit ${result.code}`})`,
      isError,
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
   * File creations, modifications and deletions in the upper layer that are part of
   * the repository's change set: always-ignored directories and gitignored paths
   * (`.gitignore`, `.git/info/exclude`, minus tracked-but-ignored files) are left
   * out, so build caches and dependency churn do not pollute the diff or the merge.
   */
  async changedFiles() {
    const changes = [];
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
          if (!(await this.isAlwaysIgnoredDeletion(rel))) changes.push({ rel, kind: 'deleted' });
          continue;
        }
        if (stat.isDirectory()) {
          // Always-ignored directory names (node_modules, target, .venv,
          // __pycache__) hold for the whole tree — but only for directories, so a
          // regular file (or link) that happens to share the name still counts.
          if (ALWAYS_IGNORED_DIRS.has(entry.name)) continue;
          await walk(upperPath, rel);
          continue;
        }
        if (entry.name.startsWith('.wh.')) {
          const target = relDir.length > 0 ? `${relDir}/${entry.name.slice(4)}` : entry.name.slice(4);
          if (!(await this.isAlwaysIgnoredDeletion(target))) changes.push({ rel: target, kind: 'deleted' });
          continue;
        }
        const lowerPath = path.join(this.repoRoot, rel);
        const lowerStat = await lstatOrUndefined(lowerPath);
        if (lowerStat === undefined) {
          changes.push({ rel, kind: 'created', after: upperPath });
          continue;
        }
        if (stat.isSymbolicLink() || lowerStat.isSymbolicLink()) {
          const a = stat.isSymbolicLink() ? await fsp.readlink(upperPath) : undefined;
          const b = lowerStat.isSymbolicLink() ? await fsp.readlink(lowerPath) : undefined;
          if (a !== b) changes.push({ rel, kind: 'modified', after: upperPath });
          continue;
        }
        if (stat.isFile() && lowerStat.isDirectory()) {
          // `rm -rf zdir && echo z > zdir`: the overlay holds a regular file where the
          // repository holds a directory. Neither branch below matched, so the change used
          // to be invisible to `diff()` and to the sibling merge — the file never landed.
          changes.push({ rel, kind: 'modified', after: upperPath });
          continue;
        }
        if (stat.isFile() && lowerStat.isFile()) {
          const [upperBytes, lowerBytes] = await Promise.all([fsp.readFile(upperPath), fsp.readFile(lowerPath)]);
          // A `chmod` is a real change of its own: an executable bit the worker set (or
          // cleared) has to reach the repository and survive a sibling's text merge, even
          // when the bytes are identical.
          const modeChanged = (stat.mode & 0o777) !== (lowerStat.mode & 0o777);
          if (!upperBytes.equals(lowerBytes) || modeChanged) {
            changes.push({ rel, kind: 'modified', before: lowerBytes, after: upperPath });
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
   * Apply the accepted upper layer to the repository as-is — gitignored outputs,
   * build caches, `.git/`, symlinks and permissions included, matching flare-code's
   * `apply_accepted_overlay`. The reported `modified_paths` stay filtered to the
   * non-ignored change set, so touched-file tracking never lists caches.
   *
   * A change that would land outside the repository (through a symlink the repository
   * already had, or one a worker created) is never followed: it touches no disk, is
   * reported in `conflicts` as a `symlink` conflict, and is left out of
   * `modified_paths` so the caller cannot mistake it for an applied change.
   */
  async applyToRepo() {
    const changes = await this.changedFiles();
    const blocked = new Set();
    const conflicts = [];
    const block = (rel) => {
      if (blocked.has(rel)) return;
      blocked.add(rel);
      conflicts.push({ rel, kind: 'symlink', reason: BLOCKED_WRITE_REASON, candidates: [] });
    };
    const walkUpper = async (dir, relDir) => {
      const entries = await fsp.readdir(dir, { withFileTypes: true }).catch(() => []);
      for (const entry of entries) {
        const rel = relDir.length > 0 ? `${relDir}/${entry.name}` : entry.name;
        const upperPath = path.join(dir, entry.name);
        const dest = path.join(this.repoRoot, rel);
        const stat = await lstatOrUndefined(upperPath);
        if (stat === undefined) continue;
        // Applying is the one write that leaves the overlay for the real repository, so a
        // symlink the repository already had (or one the worker created) must not be able to
        // redirect the copy, the symlink or the removal outside it. A destination that
        // escapes is blocked — never touched, never followed — and reported as a conflict.
        if (stat.isCharacterDevice()) {
          if (this.writeEscapesRepo(rel, false)) { block(rel); continue; }
          await fsp.rm(dest, { recursive: true, force: true }).catch(() => {});
          continue;
        }
        if (entry.name.startsWith('.wh.')) {
          const targetRel = relDir.length > 0 ? `${relDir}/${entry.name.slice(4)}` : entry.name.slice(4);
          if (this.writeEscapesRepo(targetRel, false)) { block(targetRel); continue; }
          await fsp.rm(path.join(this.repoRoot, targetRel), { recursive: true, force: true }).catch(() => {});
          continue;
        }
        if (stat.isDirectory()) {
          if (this.writeEscapesRepo(rel)) { block(rel); continue; }
          // A directory landing where something other than a directory is now (`rm f2 &&
          // mkdir f2`): that entry has to go first, or `mkdir` fails with EEXIST.
          const destStat = await lstatOrUndefined(dest);
          if (destStat !== undefined && !destStat.isDirectory()) {
            await fsp.rm(dest, { recursive: true, force: true }).catch(() => {});
          }
          await fsp.mkdir(dest, { recursive: true });
          if (await isOverlayOpaqueDirectory(upperPath)) {
            // Opaque dir: remove repository entries that are absent from this upper dir.
            const present = new Set((await fsp.readdir(upperPath)).filter(name => !name.startsWith('.wh.')));
            for (const name of await fsp.readdir(dest).catch(() => [])) {
              if (!present.has(name)) await fsp.rm(path.join(dest, name), { recursive: true, force: true }).catch(() => {});
            }
          }
          await walkUpper(upperPath, rel);
          continue;
        }
        if (stat.isSymbolicLink()) {
          // The link replaces its destination, so only the destination's parent matters.
          if (this.writeEscapesRepo(rel, false)) { block(rel); continue; }
          await fsp.mkdir(path.dirname(dest), { recursive: true });
          const link = await fsp.readlink(upperPath);
          await fsp.rm(dest, { recursive: true, force: true }).catch(() => {});
          await fsp.symlink(link, dest).catch(() => {});
        } else {
          // A copy follows an existing symlink at the destination, so it must not escape.
          if (this.writeEscapesRepo(rel)) { block(rel); continue; }
          // A file replacing a directory (`rm -r d && touch d`): `copyFile` would hit EISDIR,
          // so the directory goes first.
          if ((await lstatOrUndefined(dest))?.isDirectory() === true) {
            await fsp.rm(dest, { recursive: true, force: true }).catch(() => {});
          }
          await fsp.mkdir(path.dirname(dest), { recursive: true });
          await copyAppliedFile(upperPath, dest, rel, stat);
        }
      }
    };
    await walkUpper(this.upper, '');
    // A blocked directory blocks everything under it as well: none of those changes landed.
    const isBlocked = (rel) => {
      if (blocked.has(rel)) return true;
      for (const blockedRel of blocked) {
        if (rel.startsWith(`${blockedRel}/`)) return true;
      }
      return false;
    };
    const modified = [...new Set(changes.map(change => change.rel))]
      .filter(rel => !isBlocked(rel))
      .sort();
    conflicts.sort((left, right) => left.rel.localeCompare(right.rel));
    return { changes, modified_paths: modified, conflicts };
  }
}

export async function createWorkspace(repoRoot, options) {
  return new OverlayWorkspace(repoRoot, options);
}
