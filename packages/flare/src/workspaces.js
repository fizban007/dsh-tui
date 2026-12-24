/** Isolated copy-on-write workspaces over an overlayfs upper/lower pair. */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const DEFAULT_READ_MAX_LINES = 2000;
const DEFAULT_READ_MAX_BYTES = 64 * 1024;
const DEFAULT_SHELL_TIMEOUT_SECS = 120;
const MAX_SHELL_TIMEOUT_SECS = 600;
const SHELL_LIVE_HEAD_BUDGET = 24 * 1024;
const SHELL_SPILL_TAIL_BYTES = 8 * 1024;
const BINARY_PROBE_BYTES = 8 * 1024;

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
      const env = { ...process.env };
      for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR', 'GIT_OBJECT_DIRECTORY']) {
        delete env[key];
      }
      child = spawn('git', ['-c', 'core.excludesFile=/dev/null', 'check-ignore', '-z', '--stdin'], {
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

export class OverlayWorkspace {
  constructor(repoRoot, { readOnly = false } = {}) {
    this.repoRoot = path.resolve(repoRoot);
    this.readOnly = readOnly;
    this.root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-flare-ws-'));
    this.upper = path.join(this.root, 'upper');
    this.merged = path.join(this.root, 'merged');
    fs.mkdirSync(this.upper, { recursive: true });
    fs.mkdirSync(this.merged, { recursive: true });
    this.shellSeq = 0;
    this.authorizer = undefined;
  }

  setAuthorizer(authorizer) {
    this.authorizer = authorizer;
  }

  async dispose() {
    await fsp.rm(this.root, { recursive: true, force: true }).catch(() => {});
  }

  resolveRead(rel) {
    const { absolute, relative } = normalizeRel(rel, this.repoRoot);
    return { absolute, relative };
  }

  resolveTarget(rel) {
    const raw = String(rel ?? '').trim();
    if (raw.length === 0) throw new Error('path must not be empty');
    const absolute = path.isAbsolute(raw) ? path.normalize(raw) : path.resolve(this.repoRoot, raw);
    const relativeNative = path.relative(this.repoRoot, absolute);
    const inside = relativeNative !== '' && !relativeNative.startsWith('..') && !path.isAbsolute(relativeNative);
    const relative = (inside ? relativeNative : raw).replace(/\\/g, '/');
    if (inside && hasGitComponent(relative)) {
      throw new Error(`refusing to touch files inside .git/ internals: ${raw}`);
    }
    return { raw, absolute, relative, inside };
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

  effectivePath(rel) {
    const { absolute, relative } = normalizeRel(rel, this.repoRoot);
    const upperPath = path.join(this.upper, relative);
    return { lowerPath: absolute, upperPath, relative };
  }

  async isWhiteout(upperPath) {
    const stat = await lstatOrUndefined(upperPath);
    return stat !== undefined && stat.isCharacterDevice();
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
    const { lowerPath, upperPath, relative } = this.effectivePath(rel);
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
        const paths = this.effectivePath(trimmed);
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
    await fsp.mkdir(path.dirname(upperPath), { recursive: true });
    await fsp.writeFile(upperPath, after, 'utf8');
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
    let upperPath;
    let relative;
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
        const paths = this.effectivePath(trimmed);
        upperPath = paths.upperPath;
        relative = paths.relative;
      }
    } catch (error) {
      return { content: `Error: Write ${trimmed}: ${error.message}`, summary: `Write ${trimmed}`, isError: true };
    }
    await fsp.mkdir(path.dirname(upperPath), { recursive: true });
    await fsp.writeFile(upperPath, String(content ?? ''), 'utf8');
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
    const cwdRel = path.relative(this.repoRoot, path.resolve(this.repoRoot, cwdRelRaw)).replace(/\\/g, '/') || '.';
    if (cwdRel.startsWith('..') || path.isAbsolute(cwdRel)) {
      return { content: `Error: Run: working directory escapes repository: ${cwdRelRaw}`, summary: `Run ${clampChars(commandText, 60)}`, isError: true };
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
      'mount -t overlay overlay -o "lowerdir=$1,upperdir=$2,workdir=$3" "$4"',
      'cd "$4/$5"',
      'exec bash -c "$6"',
    ].join('\n');
    const result = await runCommand(
      'unshare',
      ['-Ur', '-m', 'sh', '-c', wrapper, 'sh', this.repoRoot, this.upper, workDir, mergedDir, cwdRel, commandText],
      { cwd: this.repoRoot, env: process.env, signal, timeoutMs: timeout * 1000, onOutput },
    );
    await fsp.rm(runRoot, { recursive: true, force: true }).catch(() => {});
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
        if (stat.isFile() && lowerStat.isFile()) {
          const [upperBytes, lowerBytes] = await Promise.all([fsp.readFile(upperPath), fsp.readFile(lowerPath)]);
          if (!upperBytes.equals(lowerBytes)) {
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
   */
  async applyToRepo() {
    const changes = await this.changedFiles();
    const walkUpper = async (dir, relDir) => {
      const entries = await fsp.readdir(dir, { withFileTypes: true }).catch(() => []);
      for (const entry of entries) {
        const rel = relDir.length > 0 ? `${relDir}/${entry.name}` : entry.name;
        const upperPath = path.join(dir, entry.name);
        const dest = path.join(this.repoRoot, rel);
        const stat = await lstatOrUndefined(upperPath);
        if (stat === undefined) continue;
        if (stat.isCharacterDevice()) {
          await fsp.rm(dest, { recursive: true, force: true }).catch(() => {});
          continue;
        }
        if (entry.name.startsWith('.wh.')) {
          const targetRel = relDir.length > 0 ? `${relDir}/${entry.name.slice(4)}` : entry.name.slice(4);
          await fsp.rm(path.join(this.repoRoot, targetRel), { recursive: true, force: true }).catch(() => {});
          continue;
        }
        if (stat.isDirectory()) {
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
        await fsp.mkdir(path.dirname(dest), { recursive: true });
        if (stat.isSymbolicLink()) {
          const link = await fsp.readlink(upperPath);
          await fsp.rm(dest, { recursive: true, force: true }).catch(() => {});
          await fsp.symlink(link, dest).catch(() => {});
        } else {
          await copyAppliedFile(upperPath, dest, rel, stat);
        }
      }
    };
    await walkUpper(this.upper, '');
    return { changes, modified_paths: [...new Set(changes.map(change => change.rel))].sort() };
  }
}

export async function createWorkspace(repoRoot, options) {
  return new OverlayWorkspace(repoRoot, options);
}
