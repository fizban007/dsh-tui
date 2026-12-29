/** Three-way merge of sibling modify worker workspaces into the repository. */
import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { writeEscapesRepo } from './containment.js';
import { flattenedConflictCandidate } from './conflicts.js';

/** How many numbered suffixes a conflict candidate tries before giving up. */
const CANDIDATE_LIMIT = 20;

async function lstatOrUndefined(target) {
  try {
    return await fs.lstat(target);
  } catch {
    return undefined;
  }
}

/** Error codes that mean "this candidate name is unusable, try the next one". */
function candidateRetryable(error) {
  const code = error?.code;
  return code === 'EEXIST' || code === 'EISDIR' || code === 'ENOTDIR' || code === 'ENAMETOOLONG'
    || code === 'EACCES' || code === 'EPERM';
}

/**
 * Write a conflict candidate beside the path it preserves: `<candidateRel>`, then
 * `<candidateRel>.1` … `<candidateRel>.20`, each `wx` `0600` so nothing existing is
 * overwritten and private content is never world-readable. Returns the name written, or
 * `undefined` when no name could be allocated (the caller reports `unpreserved`).
 *
 * Shared by the parallel merge engine and the single workspace's ignored-output walk.
 *
 * @param {string} repoRoot canonical repository root
 * @param {string} candidateRel first candidate name, repository-relative
 * @param {Buffer | string | undefined} bytes content to preserve
 * @param {Set<string> | ((rel: string) => boolean) | undefined} [isBlocked] names not to take
 * @returns {Promise<string | undefined>}
 */
export async function writeConflictCandidate(repoRoot, candidateRel, bytes, isBlocked = undefined) {
  if (bytes === undefined) return undefined;
  const blocked = typeof isBlocked === 'function'
    ? isBlocked
    : (rel) => isBlocked instanceof Set && isBlocked.has(rel);
  for (let attempt = 0; attempt <= CANDIDATE_LIMIT; attempt += 1) {
    const rel = attempt === 0 ? candidateRel : `${candidateRel}.${attempt}`;
    if (blocked(rel)) continue;
    // A candidate never lands outside the repository: an occupying symlink that points out
    // is skipped rather than followed.
    if (writeEscapesRepo(repoRoot, rel, true)) continue;
    const dest = path.join(repoRoot, rel);
    try {
      await fs.mkdir(path.dirname(dest), { recursive: true });
      await fs.writeFile(dest, bytes, { flag: 'wx', mode: 0o600 });
      return rel;
    } catch (error) {
      if (candidateRetryable(error)) continue;
      throw error;
    }
  }
  return undefined;
}

/**
 * The kind of entry a path names right now: `absent`, `dir`, `file`, `symlink` or `other`.
 * What ancestor snapshots record and revalidate (re-audit H07).
 * @param {string} target
 * @returns {Promise<'absent' | 'dir' | 'file' | 'symlink' | 'other'>}
 */
async function entryKindAt(target) {
  const stat = await lstatOrUndefined(target);
  if (stat === undefined) return 'absent';
  if (stat.isSymbolicLink()) return 'symlink';
  if (stat.isDirectory()) return 'dir';
  if (stat.isFile()) return 'file';
  return 'other';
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
 * What the live repository currently holds at `rel`, read with `lstat` so a symlink is
 * reported as the link it is rather than what it points at.
 * @param {string} canonicalRoot
 * @param {string} rel repository-relative path
 * @returns {Promise<{ kind: 'absent' | 'file' | 'symlink' | 'dir' | 'other', stat?: any, bytes?: Buffer, mode?: number, link?: string }>}
 */
async function liveEntryInfo(canonicalRoot, rel) {
  const dest = path.join(canonicalRoot, rel);
  const stat = await lstatOrUndefined(dest);
  if (stat === undefined) return { kind: 'absent' };
  if (stat.isSymbolicLink()) {
    return { kind: 'symlink', stat, link: await fs.readlink(dest).catch(() => undefined) };
  }
  if (stat.isDirectory()) return { kind: 'dir', stat };
  if (stat.isFile()) {
    return {
      kind: 'file',
      stat,
      bytes: await fs.readFile(dest).catch(() => undefined),
      mode: permissionBits(stat.mode),
    };
  }
  return { kind: 'other', stat };
}

/**
 * Whether the live repository entry differs from the recorded base a worker wrote from:
 * entry kind, and for a file or symlink its bytes (or digest) or target text. A kind-only
 * record cannot be compared and counts as unchanged.
 * @param {{ kind?: string, bytes?: Buffer, linkTarget?: string, digest?: string } | undefined} record recorded base
 * @param {{ kind: string, bytes?: Buffer, link?: string }} live current repository entry
 * @returns {boolean}
 */
export function liveEntryChangedFromBase(record, live) {
  if (record === undefined || record === null) return false;
  const kind = record.kind;
  if (kind === undefined) return false;
  if (live.kind !== kind) return true;
  if (kind === 'file') {
    if (record.bytes !== undefined && live.bytes !== undefined) return !record.bytes.equals(live.bytes);
    // A base recorded from a pre-command snapshot may carry only the content digest (an
    // ignored file's bytes are hashed without being kept, v0.6.4 H12): the live bytes are
    // hashed and compared instead.
    if (record.bytes === undefined && record.digest !== undefined && live.bytes !== undefined) {
      return createHash('sha256').update(live.bytes).digest('hex') !== record.digest;
    }
  }
  if (kind === 'symlink' && record.linkTarget !== undefined && live.link !== undefined) {
    return record.linkTarget !== live.link;
  }
  return false;
}

/**
 * Record the entry kind of every proper ancestor of `rel` into `ancestors`.
 *
 * First record wins: it is the earliest state seen, i.e. the pre-batch one for a running
 * batch, so a straggler merging after a sibling landed compares against what the batch
 * started from.
 * @param {string} canonicalRoot
 * @param {Map<string, string>} ancestors
 * @param {string} rel
 * @returns {Promise<void>}
 */
async function recordAncestorKinds(canonicalRoot, ancestors, rel) {
  const parts = String(rel ?? '').split('/').filter(part => part.length > 0);
  for (let length = 1; length < parts.length; length += 1) {
    const prefix = parts.slice(0, length).join('/');
    if (ancestors.has(prefix)) continue;
    ancestors.set(prefix, await entryKindAt(path.join(canonicalRoot, prefix)));
  }
}

/**
 * The first proper ancestor of `rel` that is no longer a directory on disk and is not what
 * this workspace saw when it wrote beneath it: applying the change would replace it with a
 * directory (`ensureRepoDir`) and destroy whatever the editor saved there. A same-kind
 * entry whose recorded content changed is reported with `contentChanged` too.
 * @param {string} canonicalRoot
 * @param {string} rel repository-relative path of the change
 * @param {Map<string, string> | undefined} recorded the workspace's own first-write record
 * @param {Map<string, string>} fallback batch-wide pre-batch record
 * @param {((prefix: string) => { kind?: string, bytes?: Buffer, linkTarget?: string } | undefined)} [baseRecordFor]
 * @returns {Promise<{ prefix: string, recorded: string, current: string, contentChanged?: boolean } | undefined>}
 */
async function ancestorTypeChange(canonicalRoot, rel, recorded, fallback, baseRecordFor = undefined) {
  const parts = String(rel ?? '').split('/').filter(part => part.length > 0);
  for (let length = 1; length < parts.length; length += 1) {
    const prefix = parts.slice(0, length).join('/');
    const before = recorded?.get?.(prefix) ?? fallback.get(prefix);
    if (before === undefined) continue;
    const live = await liveEntryInfo(canonicalRoot, prefix);
    const current = live.kind;
    if (current === 'dir' || current === 'absent') continue;
    if (current === before) {
      // Same kind: the entry's own content may still be a change the worker never saw
      // (Round-4 T13) — a regular file whose bytes differ from the recorded base, or a
      // symlink retargeted since.
      const record = baseRecordFor?.(prefix);
      if (liveEntryChangedFromBase(record === undefined ? { kind: before } : record, live)) {
        return { prefix, recorded: before, current, contentChanged: true };
      }
      continue;
    }
    return { prefix, recorded: before, current };
  }
  return undefined;
}

/** The bytes a change carries for a candidate: its file content, or a symlink's target. */
async function incomingCandidateBytes(change) {
  if (change?.kind === 'deleted') return undefined;
  const stat = await lstatOrUndefined(change.after);
  if (stat?.isFile() === true) return fs.readFile(change.after);
  if (stat?.isSymbolicLink() === true) return Buffer.from(await fs.readlink(change.after), 'utf8');
  return undefined;
}

/**
 * The entries an earlier settlement of the same batch already put in the repository, as
 * proposed leaves: every landed path that is still a regular file or a symlink, with the
 * kind it was landed as and the owner it belongs to. A landed directory (or a path that is
 * gone again) proposes no leaf — a late sibling may write beneath it (re-audit H08).
 *
 * @param {string} canonicalRoot
 * @param {Map<string, any> | Iterable<string> | undefined} landed
 * @returns {Promise<Map<string, { kind: 'file' | 'symlink', owner: any }>>}
 */
async function landedLeafEntries(canonicalRoot, landed) {
  /** @type {Array<[string, any]>} */
  let entries;
  if (landed instanceof Map) entries = [...landed.entries()];
  else if (landed !== undefined && landed !== null && typeof (/** @type {any} */ (landed)[Symbol.iterator]) === 'function') {
    entries = [.../** @type {Iterable<string>} */ (landed)].map(rel => [rel, undefined]);
  } else entries = [];
  const leaves = new Map();
  for (const [rel, owner] of entries) {
    if (typeof rel !== 'string' || rel.length === 0) continue;
    if (rel.startsWith('/') || rel.split('/').includes('..')) continue;
    const stat = await lstatOrUndefined(path.join(canonicalRoot, rel));
    if (stat === undefined || (!stat.isFile() && !stat.isSymbolicLink())) continue;
    leaves.set(rel, { kind: stat.isSymbolicLink() ? 'symlink' : 'file', owner });
  }
  return leaves;
}

/**
 * The bytes a landed leaf carries for its candidate: a regular file's content, or a
 * symlink's target (read without following it). `undefined` when the entry is unreadable.
 * @param {string} canonicalRoot
 * @param {string} rel
 * @param {'file' | 'symlink'} kind
 * @returns {Promise<Buffer | undefined>}
 */
async function landedLeafBytes(canonicalRoot, rel, kind) {
  const abs = path.join(canonicalRoot, rel);
  try {
    return kind === 'symlink' ? Buffer.from(await fs.readlink(abs), 'utf8') : await fs.readFile(abs);
  } catch {
    return undefined;
  }
}

function bytesEqual(a, b) {
  if (a === undefined || b === undefined) return a === b;
  return a.equals(b);
}

/** Permission bits only: `lstat().mode` carries the file type in its high bits. */
function permissionBits(mode) {
  if (mode === undefined || mode === null) return undefined;
  const value = Number(mode);
  return Number.isFinite(value) ? value & 0o777 : undefined;
}

/**
 * Whether two permission-bit values differ. Absent on either side is *not* a change:
 * a file that did not exist at the base has no mode to compare against.
 */
function modeChanged(a, b) {
  const left = permissionBits(a);
  const right = permissionBits(b);
  return left !== undefined && right !== undefined && left !== right;
}

/**
 * The mode a merged write should leave behind: the incoming sibling's `chmod` when it
 * actually changed the mode from the pre-batch base, otherwise the mode already in the
 * repository — so a text-only edit by a later sibling never undoes an earlier sibling's
 * `chmod +x`.
 */
export function mergedMode(theirsStat, oursMode, baseMode) {
  if (modeChanged(theirsStat?.mode, baseMode)) return permissionBits(theirsStat?.mode);
  return oursMode ?? permissionBits(theirsStat?.mode);
}

/**
 * Record the pre-batch bytes, modes, entry kinds and ancestor kinds of every path the given
 * workspaces changed into `snapshot` (first capture wins). A batch can flush with only one
 * accepted sibling, so the base must be captured before that apply; a straggler merging
 * later then reads the true pre-batch state instead of the already-edited file.
 */
export async function captureBaseSnapshot(repoRoot, workspaces, snapshot) {
  if (snapshot === undefined || snapshot === null) return snapshot;
  const bytes = snapshot.bytes instanceof Map ? snapshot.bytes : (snapshot.bytes = new Map());
  const modes = snapshot.modes instanceof Map ? snapshot.modes : (snapshot.modes = new Map());
  // The entry kind of each changed path before the batch's first sibling lands (Round-4
  // T10/T11/T12/T13): a straggler that merges after an earlier sibling applied has to know
  // whether the repository held a file, a symlink, a directory or nothing there.
  const kinds = snapshot.kinds instanceof Map ? snapshot.kinds : (snapshot.kinds = new Map());
  // The entry kind of every ancestor of a changed path, before the batch's first sibling
  // lands: a straggler that merges after it has to know whether the repository entry above
  // its path is the one it wrote beneath or one the user changed meantime (re-audit H07).
  const ancestors = snapshot.ancestors instanceof Map ? snapshot.ancestors : (snapshot.ancestors = new Map());
  const canonicalRoot = await fs.realpath(repoRoot).catch(() => path.resolve(repoRoot));
  for (const workspace of workspaces) {
    if (typeof workspace?.changedFiles !== 'function') continue;
    const changes = await workspace.changedFiles();
    for (const change of changes) {
      await recordAncestorKinds(canonicalRoot, ancestors, change.rel);
      if (bytes.has(change.rel)) continue;
      // Never read the base through a symlink that leaves the repository: a change whose
      // path escapes is recorded with no base bytes (and gets no read).
      if (writeEscapesRepo(canonicalRoot, change.rel, true)) {
        bytes.set(change.rel, undefined);
        modes.set(change.rel, undefined);
        continue;
      }
      const dest = path.join(canonicalRoot, change.rel);
      const stat = await lstatOrUndefined(dest);
      const file = stat !== undefined && stat.isFile();
      bytes.set(change.rel, file ? await fs.readFile(dest) : undefined);
      modes.set(change.rel, file ? permissionBits(stat.mode) : undefined);
      if (!kinds.has(change.rel)) kinds.set(change.rel, await entryKindAt(dest));
    }
  }
  return snapshot;
}

/**
 * Whether a side of the merge is binary: any NUL byte anywhere in the buffer.
 *
 * The whole buffer is already in memory here, so there is no reason to stop at a prefix —
 * a probe limited to the first 8 KiB missed a NUL past it and let `git merge-file` write
 * text conflict markers into a binary file.
 */
function looksBinary(buffer) {
  if (buffer === undefined) return false;
  return buffer.includes(0);
}

/**
 * Whether a buffer survives a UTF-8 decode/re-encode round trip unchanged.
 *
 * A text merge decodes all three sides; bytes that are not valid UTF-8 come back as U+FFFD,
 * so writing the merge result would rewrite content no side ever touched (`[210, 255, 245]`
 * becomes three replacement characters). A side that cannot be decoded is treated as binary
 * (Round-5 U16).
 * @param {Buffer | undefined} buffer
 * @returns {boolean}
 */
function decodesAsUtf8(buffer) {
  if (buffer === undefined) return true;
  return Buffer.from(buffer.toString('utf8'), 'utf8').equals(buffer);
}

/**
 * Scans merged text for standard `<<<<<<<` .. `>>>>>>>` conflict blocks and returns
 * their 1-indexed inclusive line ranges, matching upstream flare-code's
 * `extract_conflict_spans`. An unclosed `<<<<<<<` block closes at the final line.
 *
 * @param {string} text merged file text
 * @returns {Array<{ startLine: number, endLine: number }>}
 */
export function extractConflictSpans(text) {
  const spans = [];
  if (typeof text !== 'string' || text.length === 0) return spans;
  const lines = text.split(/\r?\n/);
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  let openStart;
  for (let index = 0; index < lines.length; index += 1) {
    const lineNo = index + 1;
    if (lines[index].startsWith('<<<<<<<') && openStart === undefined) {
      openStart = lineNo;
    } else if (lines[index].startsWith('>>>>>>>') && openStart !== undefined) {
      spans.push({ startLine: openStart, endLine: lineNo });
      openStart = undefined;
    }
  }
  if (openStart !== undefined) {
    spans.push({ startLine: openStart, endLine: Math.max(lines.length, openStart) });
  }
  return spans;
}

/**
 * How a filesystem failure reads in a conflict reason: its errno code with the message
 * (`EACCES: permission denied, unlink 'f'`), or the message alone when there is no code
 * (Round-5 U21).
 * @param {any} error
 * @returns {string}
 */
function describeFsError(error) {
  const code = typeof error?.code === 'string' && error.code.length > 0 ? error.code : undefined;
  const message = error instanceof Error ? error.message : String(error);
  if (code === undefined) return message;
  return message.startsWith(`${code}:`) ? message : `${code}: ${message}`;
}

async function gitMergeFile(base, ours, theirs) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-flare-merge-'));
  const oursPath = path.join(dir, 'ours');
  const basePath = path.join(dir, 'base');
  const theirsPath = path.join(dir, 'theirs');
  try {
    await fs.writeFile(oursPath, ours);
    await fs.writeFile(basePath, base);
    await fs.writeFile(theirsPath, theirs);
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
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

/**
 * Create `dir` inside the repository, replacing any non-directory entry that stands where a
 * directory component goes. A sibling that did `rm f2 && mkdir f2` turns the repository's
 * file `f2` into a directory, and a plain `mkdir -p` fails on the file with EEXIST / ENOTDIR.
 * Every component is inside `canonicalRoot`, which the caller has already proved.
 */
async function ensureRepoDir(canonicalRoot, dir, dirOptions = {}) {
  const { dirModeResolver } = dirOptions;
  /**
   * Create one missing component `0700` and give it its intended mode.
   *
   * A directory is born private (`0700`), never the umask-derived `0755`, so a worker that
   * created it `0700` has no window in which its children are visible under a looser mode.
   * The intended mode comes from the originating workspace's staged upper directory
   * (falling back to `0755`); a staged read-only mode is left at `0700` so populating the
   * directory never fails with `EACCES`.
   */
  const createComponent = async (target, relDir) => {
    try {
      await fs.mkdir(target, { mode: 0o700 });
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error;
      return;
    }
    const intended = await dirModeResolver?.(relDir);
    const finalMode = intended === undefined ? 0o755 : intended;
    if ((finalMode & 0o200) !== 0) await fs.chmod(target, finalMode);
  };
  const rel = path.relative(canonicalRoot, dir);
  if (rel === '' || rel.startsWith('..') || path.isAbsolute(rel)) {
    await fs.mkdir(dir, { recursive: true, mode: 0o700 });
    return;
  }
  let current = canonicalRoot;
  const parts = rel.split(path.sep);
  for (let index = 0; index < parts.length; index += 1) {
    const part = parts[index];
    if (part.length === 0 || part === '.') continue;
    current = path.join(current, part);
    const relDir = parts.slice(0, index + 1).join('/');
    const stat = await lstatOrUndefined(current);
    if (stat === undefined) {
      await createComponent(current, relDir);
      continue;
    }
    if (stat.isDirectory()) continue;
    if (stat.isSymbolicLink()) {
      // A link to a directory inside the repository still works as that directory.
      const target = await fs.stat(current).catch(() => undefined);
      if (target?.isDirectory() === true) continue;
    }
    await fs.rm(current, { recursive: true, force: true }).catch(() => {});
    await createComponent(current, relDir);
  }
}

/**
 * How a conflict reason says what became of a piece of content that could not land at its
 * own path: `preserved <subject> as <candidates>`, or an explicit failure when no candidate
 * name could be allocated.
 *
 * @param {readonly string[]} candidates candidate names actually written
 * @param {string} subject what was preserved (`this file`, `this symlink`)
 * @returns {string}
 */
function preservedLabel(candidates, subject) {
  if (candidates.length === 0) return `could not preserve ${subject} (no conflict candidate could be written)`;
  return `preserved ${subject} as ${candidates.join(', ')}`;
}

/**
 * How a conflict reason describes preservation of one payload (the incoming proposal):
 * `preserved <subject> as <written>` when that payload reached a candidate, otherwise an
 * explicit failure even when another candidate (a `.base` or sibling copy) was written.
 * Existing empty-candidate wording is kept for the complete-failure case.
 */
function preservedContentLabel(candidates, written, subject) {
  if (written !== undefined || candidates.length === 0) return preservedLabel(candidates, subject);
  return `could not preserve ${subject} (no conflict candidate could be written for it; kept ${candidates.join(', ')})`;
}

/**
 * Atomically replace `dest` with `content` through a short randomized sibling temp file.
 *
 * The temp name is `.dsh-apply-<16 hex>`: 27 bytes, independent of the destination's
 * basename, so a legal 255-byte leaf name still has room for the sibling. The temp is born
 * private `0600`, gets `mode` when given, and is renamed over `dest`: only the named path
 * takes the new bytes, and any other hard link to the old inode keeps its own bytes and
 * permissions. A failed write or `chmod` cleans the temp up and throws before `dest` is
 * touched.
 *
 * @param {string} dest absolute path inside the repository
 * @param {Buffer | string} content bytes to write
 * @param {number | undefined} mode permission bits for the new inode
 * @returns {Promise<void>}
 */
export async function atomicReplaceFile(dest, content, mode) {
  const dir = path.dirname(dest);
  let tmp;
  try {
    for (let attempt = 0; attempt < 16 && tmp === undefined; attempt += 1) {
      const candidate = path.join(dir, `.dsh-apply-${randomBytes(8).toString('hex')}`);
      try {
        await fs.writeFile(candidate, content, { flag: 'wx', mode: 0o600 });
        tmp = candidate;
      } catch (error) {
        if (error?.code !== 'EEXIST') throw error;
      }
    }
    if (tmp === undefined) throw new Error(`could not allocate a temporary file in ${dir}`);
    if (mode !== undefined) await fs.chmod(tmp, mode);
    await fs.rename(tmp, dest);
    tmp = undefined;
  } finally {
    if (tmp !== undefined) await fs.rm(tmp, { force: true }).catch(() => {});
  }
}

/**
 * Atomically replace `dest` with a symlink to `target`.
 *
 * The replacement link is created first as a short randomized sibling temp
 * (`.dsh-apply-<16 hex>`), so a refused `symlink` throws before `dest` is touched; a live
 * directory at `dest` is removed first, since POSIX `rename` cannot replace a directory
 * with a link. The result is verified (`lstat` + `readlink`) before returning.
 *
 * Shared by the merge engine and the overlay walk.
 *
 * @param {string} dest absolute destination path inside the repository
 * @param {string} target the symlink's target text
 * @returns {Promise<void>}
 */
export async function atomicReplaceSymlink(dest, target) {
  const dir = path.dirname(dest);
  await fs.mkdir(dir, { recursive: true });
  const existing = await lstatOrUndefined(dest);
  if (existing?.isDirectory() === true) await fs.rm(dest, { recursive: true, force: true });
  let tmp;
  try {
    for (let attempt = 0; attempt < 16 && tmp === undefined; attempt += 1) {
      const candidate = path.join(dir, `.dsh-apply-${randomBytes(8).toString('hex')}`);
      try {
        await fs.symlink(target, candidate);
        tmp = candidate;
      } catch (error) {
        if (error?.code !== 'EEXIST') throw error;
      }
    }
    if (tmp === undefined) throw new Error(`could not allocate a temporary symlink beside ${dest}`);
    await fs.rename(tmp, dest);
    tmp = undefined;
  } finally {
    if (tmp !== undefined) await fs.rm(tmp, { force: true }).catch(() => {});
  }
  const after = await lstatOrUndefined(dest);
  const liveTarget = after?.isSymbolicLink() === true ? await fs.readlink(dest).catch(() => undefined) : undefined;
  if (after?.isSymbolicLink() !== true || liveTarget !== target) {
    throw new Error(`the symlink at ${dest} did not read back with the expected target`);
  }
}

/**
 * Write a merged file into the repository (v0.6.6 G11).
 *
 * A file standing where a parent directory goes is replaced by `ensureRepoDir`; a directory
 * at `dest` is removed first. A symlink at `dest` is replaced through `atomicReplaceFile`,
 * so the rename replaces the link itself and never writes through it into its target. A
 * multiply linked destination or a mode that tightens the existing file's permissions also
 * goes through `atomicReplaceFile`, so other hard links keep their bytes and private bytes
 * never appear at a looser mode. Every write is allowed to throw: the caller reports the
 * refusal as a conflict instead of claiming the change landed.
 */
async function writeRepoFile(canonicalRoot, dest, content, mode, dirOptions = {}) {
  await ensureRepoDir(canonicalRoot, path.dirname(dest), dirOptions);
  const existing = await lstatOrUndefined(dest);
  if (existing?.isDirectory() === true) await fs.rm(dest, { recursive: true, force: true });
  const tighten = existing?.isFile() === true && mode !== undefined
    && ((existing.mode & 0o777) & ~mode & 0o777) !== 0;
  if (existing?.isSymbolicLink() === true
    || (existing?.isFile() === true && ((existing.nlink ?? 1) > 1 || tighten))) {
    await atomicReplaceFile(dest, content, mode);
    return;
  }
  const fresh = existing === undefined || existing.isDirectory() === true;
  if (fresh && mode !== undefined) await fs.writeFile(dest, content, { mode: 0o600 });
  else await fs.writeFile(dest, content);
  if (mode !== undefined) await fs.chmod(dest, mode);
}

/**
 * Incompatible entry-kind proposals across siblings, decided before any layer is applied:
 * a leaf proposal (regular file or symlink) versus another sibling's descendant
 * (`ancestors`), a regular file versus a symlink at the same path (`typeClashes`), and
 * divergent symlink targets at the same path (`symlinkTargets`).
 * @param {Array<Array<{ rel: string, kind?: string, after?: string }>>} changedByWorkspace
 * @returns {Promise<{ ancestors: Map<string, { index: number, descendants: Array<{ rel: string, index: number }> }>, typeClashes: Map<string, { files: number[], symlinks: number[] }>, symlinkTargets: Map<string, Array<{ index: number, target: string }>> }>}
 */
async function structuralConflicts(changedByWorkspace) {
  /** Proposed leaf (regular file or symlink) path → workspace index → proposed kind. */
  const proposed = new Map();
  for (let index = 0; index < changedByWorkspace.length; index += 1) {
    for (const change of changedByWorkspace[index]) {
      if (change.kind === 'deleted') continue;
      const stat = await lstatOrUndefined(change.after);
      if (stat === undefined || (!stat.isFile() && !stat.isSymbolicLink())) continue;
      const kinds = proposed.get(change.rel);
      const kind = stat.isSymbolicLink() ? 'symlink' : 'file';
      if (kinds === undefined) proposed.set(change.rel, new Map([[index, kind]]));
      else if (!kinds.has(index)) kinds.set(index, kind);
    }
  }
  const ancestors = new Map();
  for (const [rel, kinds] of proposed) {
    const parts = rel.split('/');
    for (let length = 1; length < parts.length; length += 1) {
      const prefix = parts.slice(0, length).join('/');
      const prefixKinds = proposed.get(prefix);
      if (prefixKinds === undefined) continue;
      for (const ancestorIndex of prefixKinds.keys()) {
        for (const index of kinds.keys()) {
          if (ancestorIndex === index) continue;
          const record = ancestors.get(prefix) ?? { index: ancestorIndex, descendants: [] };
          if (!record.descendants.some(entry => entry.rel === rel && entry.index === index)) {
            record.descendants.push({ rel, index });
          }
          ancestors.set(prefix, record);
        }
      }
    }
  }
  /** Same-path incompatible entry kinds: a regular file and a symlink proposed at one path. */
  const typeClashes = new Map();
  for (const [rel, kinds] of proposed) {
    const files = [];
    const symlinks = [];
    for (const [index, kind] of kinds) {
      if (kind === 'symlink') symlinks.push(index);
      else files.push(index);
    }
    if (files.length === 0 || symlinks.length === 0) continue;
    typeClashes.set(rel, { files, symlinks });
  }
  /**
   * Symlink proposals by path, in workspace order: `rel → [{ index, target }]`.
   *
   * Two siblings proposing the same path as symlinks are only compatible when their
   * targets are identical (Round-4 T11): divergent links cannot both land, and letting the
   * last one win silently dropped the first sibling's target.
   */
  const symlinkTargets = new Map();
  for (let index = 0; index < changedByWorkspace.length; index += 1) {
    for (const change of changedByWorkspace[index]) {
      if (change.kind === 'deleted') continue;
      const stat = await lstatOrUndefined(change.after);
      if (stat?.isSymbolicLink() !== true) continue;
      const target = await fs.readlink(change.after).catch(() => undefined);
      if (target === undefined) continue;
      const list = symlinkTargets.get(change.rel) ?? [];
      list.push({ index, target });
      symlinkTargets.set(change.rel, list);
    }
  }
  return { ancestors, typeClashes, symlinkTargets };
}

/**
 * Merge several successful modify workspaces in call order. The first sibling applies
 * cleanly; later siblings three-way merge against the pre-batch base.
 *
 * Returns `{ modified_paths, conflicts, modified_path_owners?, unpreserved? }` (compatible
 * with `batch.js` and `workspaces.js`):
 *
 * - `conflicts` entries are `{ rel, kind: 'text' | 'binary' | 'structural' | 'symlink',
 *   reason, candidates }`, plus `owner` when the caller supplied `options.owners`;
 * - text conflicts keep a `git merge-file` three-way merge with conflict markers; binary
 *   conflicts keep the live file and preserve `<rel>.base` / `<rel>.theirs` candidates;
 * - conflicting content is preserved through {@link writeConflictCandidate}
 *   (`<rel>.conflict`, `.1` … `.20`, `wx` `0600`), and a conflict whose bytes could not be
 *   preserved sets `unpreserved: true`;
 * - a path that runs through a symlink leaving the repository is never written or read
 *   (`symlink` conflict, kept out of `modified_paths`);
 * - incompatible entry kinds across siblings (file-vs-dir, dir-vs-file, file-vs-symlink,
 *   divergent symlink targets) are `structural` conflicts: the directory form owns an
 *   ancestor path, a regular file owns a same-path clash, and both proposals are preserved;
 * - a deleted subtree that a sibling (or `options.landed`) still lives beneath is kept;
 * - `options.baseBytes`/`baseModes`/`baseKinds`/`baseAncestors` carry the pre-batch base so
 *   a straggler merging after an earlier sibling landed still merges against what the batch
 *   started from; a workspace's own `baseSnapshots` / `ancestorSnapshots` take precedence;
 * - `options.landed` is what earlier settlements of the same batch already landed;
 * - permissions merge alongside bytes (`mergedMode`): a sibling's real `chmod` lands, and a
 *   later text-only edit keeps the mode already in the repository.
 */
export async function mergeModifyWorkspaces(repoRoot, workspaces, options = {}) {
  const canonicalRoot = await fs.realpath(repoRoot).catch(() => path.resolve(repoRoot));
  const base = new Map();
  const baseModes = new Map();
  /**
   * How `ensureRepoDir` resolves a newly created directory's final mode: the originating
   * workspace's staged upper directory when it holds one (so `mkdir -m 0700 d` lands `0700`,
   * never `0755`), else `undefined` (the helper's `0755` fallback).
   * @param {any} workspace
   */
  const dirOptionsFor = (workspace) => ({
    dirModeResolver: async (relDir) => {
      const upper = workspace?.upper;
      if (typeof upper !== 'string' || upper.length === 0) return undefined;
      const staged = await lstatOrUndefined(path.join(upper, relDir));
      return staged?.isDirectory() === true ? staged.mode & 0o777 : undefined;
    },
  });
  // A pre-batch base handed in by the batch coordinator wins over the live repository: by
  // the time a straggler merges, an earlier sibling's edit is already on disk, so reading
  // the live file would make `base === ours` and let the straggler overwrite it silently.
  const providedBytes = options?.baseBytes instanceof Map ? options.baseBytes : undefined;
  const providedModes = options?.baseModes instanceof Map ? options.baseModes : undefined;
  // Pre-batch ancestor entry kinds, for the same reason as the bytes: a merge that runs
  // after a sibling landed has to compare the repository's live ancestors against what they
  // were when this batch's workers wrote beneath them (re-audit H07).
  const providedAncestors = options?.baseAncestors instanceof Map ? options.baseAncestors : undefined;
  const baseAncestors = providedAncestors ?? new Map();
  // Pre-batch destination entry kinds (`rel → absent|file|symlink|dir|other`), for the
  // destination-kind revalidation every side of the apply runs (Round-4 T10/T11/T12/T13).
  const providedKinds = options?.baseKinds instanceof Map ? options.baseKinds : undefined;
  // `options.changes` lets the single-workspace apply (`OverlayWorkspace.applyToRepo`) hand
  // over the change list it already walked, so both apply paths run on one engine without
  // walking the overlay twice.
  const providedChanges = Array.isArray(options?.changes) ? options.changes : undefined;
  /**
   * Entry kinds read from the live repository when this merge took its base — the fallback
   * for a change whose workspace recorded no base of its own (Round-4 T10/T11).
   */
  const inferredKinds = new Map();
  const changedByWorkspace = [];
  const ownerAt = (index) => {
    const owners = options?.owners;
    if (owners === undefined || owners === null) return undefined;
    if (owners instanceof Map) return owners.get(workspaces[index]);
    if (Array.isArray(owners)) return owners[index];
    return undefined;
  };
  /**
   * Repository entries the editor added or changed under a tree a sibling removed, by
   * workspace index (`{ rel, root, reason }`): the workspace's own deletion scope left them
   * out of its change set, so the merge reports each one as a structural conflict instead
   * of deleting it (Round-3 R14).
   */
  const preservedDeletions = [];
  for (let index = 0; index < workspaces.length; index += 1) {
    const workspace = workspaces[index];
    const changes = index === 0 && providedChanges !== undefined
      ? providedChanges
      : await workspace.changedFiles();
    changedByWorkspace.push(changes);
    const preserved = Array.isArray(workspace?.deletionPreserved) ? workspace.deletionPreserved : [];
    for (const entry of preserved) preservedDeletions.push({ ...entry, index });
    for (const change of changes) {
      // Recorded for every change, not only the ones still missing a base: an ancestor kind
      // recorded by an earlier sibling's flush is the pre-batch one and stays.
      await recordAncestorKinds(canonicalRoot, baseAncestors, change.rel);
      if (base.has(change.rel)) continue;
      if (providedBytes !== undefined && providedBytes.has(change.rel)) {
        base.set(change.rel, providedBytes.get(change.rel));
        baseModes.set(change.rel, providedModes?.get(change.rel));
        continue;
      }
      const dest = path.join(canonicalRoot, change.rel);
      if (writeEscapesRepo(canonicalRoot, change.rel, true)) {
        // A path that runs through an escaping symlink is never read; it has no base here.
        base.set(change.rel, undefined);
        baseModes.set(change.rel, undefined);
        continue;
      }
      const stat = await lstatOrUndefined(dest);
      // The entry kind the repository held when this merge took its base reading, for a
      // change whose workspace recorded none (a hand-written upper file, a sibling test):
      // it is what a destination-kind comparison falls back to (Round-4 T10/T11).
      if (!inferredKinds.has(change.rel)) inferredKinds.set(change.rel, await entryKindAt(dest));
      const file = stat !== undefined && stat.isFile();
      const bytes = file ? await fs.readFile(dest) : undefined;
      const mode = file ? permissionBits(stat.mode) : undefined;
      base.set(change.rel, bytes);
      baseModes.set(change.rel, mode);
      // Remember the base for a straggler merge that runs after this batch has landed.
      if (providedBytes !== undefined && !providedBytes.has(change.rel)) providedBytes.set(change.rel, bytes);
      if (providedModes !== undefined && !providedModes.has(change.rel)) providedModes.set(change.rel, mode);
    }
  }
  // Paths beneath a preserved deletion entry are host entries a sibling's deletion scope
  // kept; a deletion change for the same path (for example a git-tracked file inside an
  // ignored directory, reported by `trackedIgnored`) must not remove the live host entry.
  const preservedDeletionRels = new Set(preservedDeletions.map(entry => entry.rel));
  /**
   * Whether `rel` is a preserved deletion entry or lies beneath one.
   * @param {string} rel
   * @returns {boolean}
   */
  const isPreservedDeletionPath = (rel) => {
    if (preservedDeletionRels.has(rel)) return true;
    let cut = rel.lastIndexOf('/');
    while (cut > 0) {
      if (preservedDeletionRels.has(rel.slice(0, cut))) return true;
      cut = rel.lastIndexOf('/', cut - 1);
    }
    return false;
  };
  const modifiedPaths = new Set();
  /**
   * The sibling each landed path belongs to (`rel → owner`, Round-3 R16).
   *
   * A batch records what a settlement landed under the owner of the *sibling* that wrote it,
   * so a late sibling's structural conflict names the sibling whose file it would replace
   * (`A(f)` + `B(g)` merged, then a late `C(g/child)` reports `g` owned by `B`). One owner
   * for every `modified_paths` entry — the last joiner or the batch's single owner — used to
   * leave a multi-worker settlement unable to attribute any path but the joiner's own.
   */
  const modifiedOwners = new Map();
  /**
   * Add a path to the settlement's result: recorded as modified and attributed to `owner`
   * (when one is known; the last owner recorded for a path wins, so the sibling whose
   * change produced the final content is the one named).
   * @param {string} rel
   * @param {any} [owner]
   */
  const addModified = (rel, owner = undefined) => {
    modifiedPaths.add(rel);
    if (owner === undefined || owner === null) return;
    modifiedOwners.set(rel, owner);
  };
  const conflicts = [];
  /**
   * Set explicitly whenever conflict content existed but no candidate file could be
   * written for it: the workspace's overlay upper layer is then the only copy left, so
   * the batch must retain it for recovery. Never inferred from the conflict reason text.
   */
  let hasUnpreserved = false;
  // A path the editor added or changed under a tree a sibling removed or re-created is not
  // part of that deletion: the workspace's deletion scope left it out of its change set, so
  // the merge never removes it — and says so, attributed to the sibling whose removal it
  // survived (Round-3 R14).
  for (const entry of preservedDeletions) {
    const owner = ownerAt(entry.index);
    conflicts.push({
      rel: entry.rel,
      kind: 'structural',
      reason: `structural conflict — the repository entry ${entry.rel} was ${entry.reason === 'added' ? 'added' : 'changed'} after this worker removed ${entry.root}; kept it`,
      candidates: [],
      ...(owner === undefined || owner === null ? {} : { owner }),
    });
  }
  // What an earlier settlement of this batch already landed (`options.landed`, re-audit
  // H08): the structural check below only sees the changes of the workspaces in THIS call,
  // so a sibling that reports after the batch flushed merges alone and could replace a
  // landed file with a directory (or a landed subtree with a file) with no conflict at all.
  // Landed leaves take part in the same rule as a sibling's proposal: the directory form
  // owns the path, the leaf's bytes (or link target) are preserved as candidates, and both
  // sides are reported.
  const landedLeaves = await landedLeafEntries(canonicalRoot, options?.landed);
  /**
   * Every path a sibling in this merge proposes: a conflict candidate never takes one of
   * these names, because a sibling's change still has to land there (v0.7.0 Pass 4B review).
   * Each candidate written is added too, so two conflicts never pick the same free name.
   */
  const blockedCandidateNames = new Set();
  /** Proper ancestor directories of every name in {@link blockedCandidateNames}. */
  const blockedCandidateAncestors = new Set();
  /**
   * Reserve a path a sibling's change or conflict candidate owns, and every ancestor it
   * lives beneath, so an ignored raw removal inside a deleted directory never takes it.
   * @param {string} rel
   */
  const blockCandidateName = (rel) => {
    blockedCandidateNames.add(rel);
    let cut = rel.lastIndexOf('/');
    while (cut > 0) {
      blockedCandidateAncestors.add(rel.slice(0, cut));
      cut = rel.lastIndexOf('/', cut - 1);
    }
  };
  for (const changes of changedByWorkspace) {
    for (const change of changes) blockCandidateName(change.rel);
  }
  for (const rel of landedLeaves.keys()) blockCandidateName(rel);
  /**
   * Write a conflict candidate that no sibling's proposal claims and that destroys nothing
   * already in the repository: `firstRel`, then `.1` … `.20`, each `wx` `0600`. Returns the
   * name actually written, or `undefined` when no name could be allocated — including when
   * the write itself fails (a full disk or read-only mount leaves the content unpreserved
   * instead of aborting the whole merge mid-way).
   */
  const allocateCandidate = async (firstRel, bytes) => {
    try {
      const written = await writeConflictCandidate(canonicalRoot, firstRel, bytes, blockedCandidateNames);
      if (written !== undefined) blockCandidateName(written);
      return written;
    } catch {
      return undefined;
    }
  };
  /**
   * Preserve one piece of content at a candidate name and record it in `candidates` when
   * written. Whenever real bytes (non-undefined) fail to write, flag `hasUnpreserved`
   * immediately: a cleanly written `.base` or sibling candidate must never mask a lost
   * incoming file or symlink payload.
   */
  const preserveCandidate = async (firstRel, bytes, candidates) => {
    const written = await allocateCandidate(firstRel, bytes);
    if (written !== undefined) {
      if (!candidates.includes(written)) candidates.push(written);
      return written;
    }
    if (bytes !== undefined) hasUnpreserved = true;
    return undefined;
  };
  // A leaf-vs-directory conflict across siblings — a regular file or a symlink against a
  // path beneath it (re-audit H09) — is resolved before any layer is applied: applying `f`
  // and `f/child` one after the other silently converts (and destroys) the first result.
  // The ancestor entry's bytes (or link target) — and the pre-batch bytes — are kept as
  // candidates beside it, the directory form owns the path, and both sides are reported.
  const { ancestors: structural, typeClashes, symlinkTargets } = await structuralConflicts(changedByWorkspace);
  /** The ancestor paths whose entries were preserved as candidates, by candidate name. */
  const ancestorCandidates = new Map();
  /** Whether each structural ancestor's own proposal reached a candidate. */
  const ancestorPreserved = new Map();
  /** Each structural ancestor path → what kind of entry it proposed: `file` or `symlink`. */
  const ancestorLabels = new Map();
  /** `${index}\u0000${rel}` of a descendant → the ancestor paths it collides with. */
  const descendantAncestors = new Map();
  for (const [ancestor, record] of structural) {
    for (const descendant of record.descendants) {
      const key = `${descendant.index}\u0000${descendant.rel}`;
      const list = descendantAncestors.get(key) ?? [];
      if (!list.includes(ancestor)) list.push(ancestor);
      descendantAncestors.set(key, list);
    }
  }
  for (let index = 0; index < changedByWorkspace.length; index += 1) {
    const owner = ownerAt(index);
    const owned = owner === undefined || owner === null ? {} : { owner };
    for (const change of changedByWorkspace[index]) {
      if (change.kind === 'deleted') continue;
      const record = structural.get(change.rel);
      if (record === undefined) continue;
      // This workspace wrote a regular file (or a symlink, re-audit H09) where a sibling
      // needs a directory: it cannot land at `change.rel`. Keep its bytes (or its link
      // target) — and the pre-batch bytes — beside it as candidates so neither result is
      // lost.
      const incomingStat = await lstatOrUndefined(change.after);
      const symlinkProposal = incomingStat?.isSymbolicLink() === true;
      const incoming = await incomingCandidateBytes(change);
      const candidates = [];
      const incomingWritten = await preserveCandidate(`${change.rel}.conflict`, incoming, candidates);
      await preserveCandidate(`${change.rel}.base`, base.get(change.rel), candidates);
      const known = ancestorCandidates.get(change.rel);
      if (known === undefined) ancestorCandidates.set(change.rel, [...candidates]);
      else for (const candidate of candidates) if (!known.includes(candidate)) known.push(candidate);
      ancestorPreserved.set(change.rel, incomingWritten !== undefined);
      ancestorLabels.set(change.rel, symlinkProposal ? 'symlink' : 'file');
      const descendants = record.descendants.map(entry => entry.rel).join(', ');
      const proposalLabel = symlinkProposal ? 'this symlink' : 'this file';
      conflicts.push({
        rel: change.rel,
        kind: 'structural',
        reason: `structural conflict — ${descendants} need${record.descendants.length === 1 ? 's' : ''} ${change.rel} to be a directory; kept the directory and ${preservedContentLabel(candidates, incomingWritten, proposalLabel)}`,
        candidates,
        ...owned,
      });
      // The candidates preserve this sibling's proposal, so they belong to it (Round-3 R16).
      for (const candidate of candidates) addModified(candidate, owner);
    }
  }
  // Two siblings proposing the SAME path as different entry kinds — one a regular file, the
  // other a symlink (Round-3 R13). Neither branch can apply over the other: the symlink
  // branch `rm -rf`s the sibling's file, and the file branch wrote *through* the sibling's
  // link into its target with no conflict reported. The rules are the same in both merge
  // orders: the regular file owns the path, both proposals are preserved as candidates (the
  // file's bytes and the link's target text), the symlink proposal never lands at the path,
  // and every participant's owner is told what happened.
  /** `${index}\u0000${rel}` of a symlink proposal whose path a sibling's file owns. */
  const blockedTypeClashes = new Set();
  for (const [rel, clash] of typeClashes) {
    // A path that already lost to the directory form (file or link vs a descendant) is
    // reported, and its proposal preserved, by the ancestor rule above; nothing lands there.
    if (structural.has(rel)) continue;
    const candidates = [];
    /**
     * Preserve one proposal's bytes (or link target) at a candidate and register that
     * candidate under the owner of the sibling whose proposal it holds (Round-4 T21): with
     * two proposals the `.conflict` copy and `.conflict.1` copy belong to different
     * siblings, so attributing both to the file's owner lost the link's attribution.
     */
    let lostProposal = false;
    const preserve = async (bytes, sourceOwner) => {
      const written = await preserveCandidate(`${rel}.conflict`, bytes, candidates);
      if (written === undefined) {
        if (bytes !== undefined) lostProposal = true;
        return;
      }
      if (sourceOwner !== undefined && sourceOwner !== null) addModified(written, sourceOwner);
    };
    const fileChanges = clash.files.map(index => ({ index, change: changedByWorkspace[index].find(entry => entry.rel === rel) }));
    const symlinkChanges = clash.symlinks.map(index => ({ index, change: changedByWorkspace[index].find(entry => entry.rel === rel) }));
    for (const entry of fileChanges) await preserve(await incomingCandidateBytes(entry.change), ownerAt(entry.index));
    const targetTexts = [];
    for (const entry of symlinkChanges) {
      const bytes = await incomingCandidateBytes(entry.change);
      if (bytes !== undefined) targetTexts.push(bytes.toString('utf8'));
      await preserve(bytes, ownerAt(entry.index));
    }
    const bothLabel = lostProposal
      ? preservedContentLabel(candidates, undefined, 'both proposals')
      : preservedLabel(candidates, 'both proposals');
    const targetLabel = targetTexts.map(text => `-> ${text}`).join(', ');
    for (const entry of symlinkChanges) {
      const owner = ownerAt(entry.index);
      conflicts.push({
        rel,
        kind: 'structural',
        reason: `structural conflict — sibling file ${rel} cannot share this path with this symlink (${targetLabel}); kept the file and ${bothLabel}`,
        candidates: [...candidates],
        ...(owner === undefined || owner === null ? {} : { owner }),
      });
      blockedTypeClashes.add(`${entry.index}\u0000${rel}`);
    }
    for (const entry of fileChanges) {
      const owner = ownerAt(entry.index);
      conflicts.push({
        rel,
        kind: 'structural',
        reason: `structural conflict — sibling symlink ${rel} (${targetLabel}) cannot share this path with sibling file ${rel}; kept the file at ${rel} and ${bothLabel}`,
        candidates: [...candidates],
        ...(owner === undefined || owner === null ? {} : { owner }),
      });
    }
    // Each candidate was attributed to the sibling whose proposal it holds above; one that
    // nobody claimed (no owners supplied) falls back to the file's sibling, else the link's.
    const clashOwner = clash.files.length > 0 ? ownerAt(clash.files[0]) : ownerAt(clash.symlinks[0]);
    for (const candidate of candidates) {
      if (!modifiedOwners.has(candidate)) addModified(candidate, clashOwner);
    }
  }
  /**
   * Sibling symlinks proposed at the SAME path with different targets (Round-4 T11).
   *
   * Two links cannot both land at one path: the second `rm`s the first and the last link
   * silently wins. The first link keeps the path, every other proposal's target is preserved
   * as a candidate, and both siblings are told what happened. Identical targets converge and
   * land normally.
   */
  /** `${index}\u0000${rel}` of a symlink proposal a sibling's link already claimed. */
  for (const [rel, entries] of symlinkTargets) {
    if (entries.length < 2) continue;
    const distinct = [...new Set(entries.map(entry => entry.target))];
    if (distinct.length < 2) continue;
    // A path already decided by the ancestor or file-vs-link rule was reported there.
    if (structural.has(rel) || typeClashes.has(rel)) continue;
    const winner = entries[0];
    const candidates = [];
    let lostTarget = false;
    for (const loser of entries.slice(1)) {
      const owner = ownerAt(loser.index);
      const owned = owner === undefined || owner === null ? {} : { owner };
      const written = await preserveCandidate(`${rel}.conflict`, Buffer.from(loser.target, 'utf8'), candidates);
      if (written === undefined) lostTarget = true;
      blockedTypeClashes.add(`${loser.index}\u0000${rel}`);
      conflicts.push({
        rel,
        kind: 'structural',
        reason: `structural conflict — sibling symlink ${rel} -> ${winner.target} already claims this path; kept that symlink and ${preservedContentLabel(candidates, written, `this symlink (-> ${loser.target})`)}`,
        candidates: [...candidates],
        ...owned,
      });
      if (written !== undefined) addModified(written, owner);
    }
    if (candidates.length > 0) {
      const winnerOwner = ownerAt(winner.index);
      conflicts.push({
        rel,
        kind: 'structural',
        reason: `structural conflict — sibling symlink ${rel} -> ${winner.target} and another symlink target cannot share this path; kept this symlink and ${lostTarget ? preservedContentLabel(candidates, undefined, 'the other target') : preservedLabel(candidates, 'the other target')}`,
        candidates: [...candidates],
        ...(winnerOwner === undefined || winnerOwner === null ? {} : { owner: winnerOwner }),
      });
    }
  }
  /** A landed leaf already converted into a directory → the candidates that preserved it. */
  const preservedLanded = new Map();
  /** `${index}\u0000${rel}` of a late change blocked by a landed subtree. */
  const blockedByLanded = new Set();
  if (landedLeaves.size > 0) {
    const landedPaths = [...landedLeaves.keys()];
    /**
     * Preserve one landed leaf as candidates and free its path for the late change that
     * needs it — a change beneath it needs a directory, or a sibling's regular file needs
     * the path itself (Round-3 R13) — reporting the conflict for the sibling whose landed
     * entry lost the path. Runs once per leaf, so a second late change reuses the
     * candidates. Returns `undefined` when nothing could preserve the entry — the landed
     * leaf then stays untouched and the late change is blocked instead.
     *
     * @param {string} ancestor landed path
     * @param {string} why what the late change needs that path for (conflict wording)
     * @param {string} [kept] what keeps the path, for the conflict wording
     */
    const convertLandedLeaf = async (ancestor, why, kept = 'the directory') => {
      const leaf = landedLeaves.get(ancestor);
      const bytes = await landedLeafBytes(canonicalRoot, ancestor, leaf.kind);
      if (bytes === undefined) return undefined;
      const candidates = [];
      const landedWritten = await preserveCandidate(`${ancestor}.conflict`, bytes, candidates);
      const baseContent = base.get(ancestor) ?? providedBytes?.get(ancestor);
      const baseWritten = await preserveCandidate(`${ancestor}.base`, baseContent, candidates);
      // The landed leaf's own bytes must reach a candidate before its path is freed: a
      // cleanly written `.base` candidate cannot stand in for the bytes about to be removed.
      if (landedWritten === undefined) return undefined;
      await fs.rm(path.join(canonicalRoot, ancestor), { force: true }).catch(() => {});
      const baseNote = baseContent !== undefined && baseWritten === undefined
        ? ' (could not preserve the base bytes)'
        : '';
      conflicts.push({
        rel: ancestor,
        kind: 'structural',
        reason: `structural conflict — ${why}; kept ${kept} and preserved this ${leaf.kind} as ${candidates.join(', ')}${baseNote}`,
        candidates,
        ...(leaf.owner === undefined || leaf.owner === null ? {} : { owner: leaf.owner }),
      });
      // The candidate preserves the landed leaf, so it keeps that sibling's owner (Round-3 R16).
      for (const candidate of candidates) addModified(candidate, leaf.owner);
      return candidates;
    };
    for (let index = 0; index < changedByWorkspace.length; index += 1) {
      const owner = ownerAt(index);
      const owned = owner === undefined || owner === null ? {} : { owner };
      for (const change of changedByWorkspace[index]) {
        if (change.kind === 'deleted') continue;
        // An in-batch ancestor is already skipped and preserved by the loop above.
        if (structural.has(change.rel)) continue;
        // A symlink proposal whose path a sibling's regular file owns (Round-3 R13) was
        // preserved and reported by the type-clash rule above; it never lands.
        if (blockedTypeClashes.has(`${index}\u0000${change.rel}`)) continue;
        const stat = await lstatOrUndefined(change.after);
        const leafLabel = stat?.isSymbolicLink() === true ? 'symlink' : 'file';
        const isLeaf = stat !== undefined && (stat.isFile() || stat.isSymbolicLink());
        // The SAME path proposed here as one kind while an earlier settlement landed it as
        // the other kind (Round-3 R13): the regular file owns the path in both directions.
        const landedHere = landedLeaves.get(change.rel);
        // Two siblings, one landed symlink: when the landed link and this proposal are both
        // symlinks the targets decide (Round-4 T11). Identical targets converge; a different
        // target cannot share the path, so the landed link keeps it and the late target is
        // preserved and reported for both owners.
        if (isLeaf && leafLabel === 'symlink' && landedHere?.kind === 'symlink') {
          const landedTarget = await landedLeafBytes(canonicalRoot, change.rel, 'symlink');
          const lateTarget = await incomingCandidateBytes(change);
          if (landedTarget !== undefined && lateTarget !== undefined && landedTarget.equals(lateTarget)) continue;
          const candidates = [];
          const written = await preserveCandidate(`${change.rel}.conflict`, lateTarget, candidates);
          const landedOwner = landedHere.owner;
          conflicts.push({
            rel: change.rel,
            kind: 'structural',
            reason: `structural conflict — sibling symlink ${change.rel} -> ${landedTarget?.toString('utf8') ?? '?'} already landed at this path; kept it and ${preservedContentLabel(candidates, written, 'this symlink')}`,
            candidates: [...candidates],
            ...owned,
          });
          conflicts.push({
            rel: change.rel,
            kind: 'structural',
            reason: `structural conflict — sibling symlink ${change.rel} -> ${lateTarget?.toString('utf8') ?? '?'} cannot share this path with the landed symlink; kept the landed symlink and ${preservedContentLabel(candidates, written, 'the late symlink target')}`,
            candidates: [...candidates],
            ...(landedOwner === undefined || landedOwner === null ? {} : { owner: landedOwner }),
          });
          for (const candidate of candidates) addModified(candidate, owner);
          blockedByLanded.add(`${index}\u0000${change.rel}`);
          continue;
        }
        // A landed symlink already converted into a regular file (Round-4 T11 / seanettle):
        // a second late regular-file sibling over the SAME landed symlink must not convert
        // it again — `convertLandedLeaf` re-read the landed entry (now the earlier sibling's
        // file) and let the later sibling overwrite it. The converted path belongs to the
        // earlier late sibling's file, so this one merges against it as a normal same-path
        // edit, which preserves both proposals (markers or conflict candidates).
        if (isLeaf && leafLabel === 'file' && landedHere?.kind === 'symlink'
          && preservedLanded.has(change.rel)) {
          // Fall through to the normal apply loop: `rel` is no longer the landed leaf.
        } else if (isLeaf && landedHere !== undefined && landedHere.kind !== leafLabel) {
          if (leafLabel === 'file') {
            // A landed symlink where this sibling proposes a regular file: preserve the
            // link target, free the path, and write the file — never write *through* it.
            const preserved = await convertLandedLeaf(
              change.rel,
              `sibling file ${change.rel} cannot share this path with the landed symlink`,
              'the regular file',
            );
            if (preserved === undefined) {
              hasUnpreserved = true;
              conflicts.push({
                rel: change.rel,
                kind: 'structural',
                reason: `structural conflict — sibling file ${change.rel} cannot share this path with the landed symlink, which could not be preserved; kept the landed symlink`,
                candidates: [],
                ...owned,
              });
              blockedByLanded.add(`${index}\u0000${change.rel}`);
              continue;
            }
            preservedLanded.set(change.rel, preserved);
            conflicts.push({
              rel: change.rel,
              kind: 'structural',
              reason: `structural conflict — sibling symlink ${change.rel} already landed at this path; kept the regular file and ${preservedLabel(preserved, 'the landed symlink')}`,
              candidates: [...preserved],
              ...owned,
            });
            // The landed entry is gone: write this sibling's file at the freed path, with no
            // base merge against an entry it never was.
            await writeRepoFile(canonicalRoot, path.join(canonicalRoot, change.rel), await fs.readFile(change.after), permissionBits(stat.mode), dirOptionsFor(workspaces[index]));
            addModified(change.rel, owner);
            continue;
          }
          // A landed regular file owns the path: keep it and preserve the link's target.
          const candidates = [];
          const linkBytes = await incomingCandidateBytes(change);
          const written = await preserveCandidate(`${change.rel}.conflict`, linkBytes, candidates);
          conflicts.push({
            rel: change.rel,
            kind: 'structural',
            reason: `structural conflict — sibling file ${change.rel} already landed at this path; kept the file and ${preservedContentLabel(candidates, written, 'this symlink')}`,
            candidates: [...candidates],
            ...owned,
          });
          conflicts.push({
            rel: change.rel,
            kind: 'structural',
            reason: `structural conflict — sibling symlink ${change.rel} cannot share this path; kept the landed file and ${preservedContentLabel(candidates, written, 'the symlink target')}`,
            candidates: [...candidates],
            ...(landedHere.owner === undefined || landedHere.owner === null ? {} : { owner: landedHere.owner }),
          });
          for (const candidate of candidates) addModified(candidate, owner);
          blockedByLanded.add(`${index}\u0000${change.rel}`);
          continue;
        }
        const landedDescendants = landedPaths.filter(rel => rel.startsWith(`${change.rel}/`));
        if (isLeaf && landedDescendants.length > 0) {
          // This change wants to be a leaf where an earlier settlement already landed a
          // path beneath it: the landed directory form owns the path, and this change can
          // never land at its own path — keep its bytes as candidates.
          const incoming = await incomingCandidateBytes(change);
          const candidates = [];
          const incomingWritten = await preserveCandidate(`${change.rel}.conflict`, incoming, candidates);
          await preserveCandidate(`${change.rel}.base`, base.get(change.rel), candidates);
          conflicts.push({
            rel: change.rel,
            kind: 'structural',
            reason: `structural conflict — ${landedDescendants.join(', ')} already landed and need${landedDescendants.length === 1 ? 's' : ''} ${change.rel} to be a directory; kept the landed directory and ${preservedContentLabel(candidates, incomingWritten, `this ${leafLabel}`)}`,
            candidates,
            ...owned,
          });
          // Each landed descendant is told which sibling's leaf could not share its path —
          // the same report a one-shot merge gives the descendant's owner.
          const preservedClause = incomingWritten !== undefined
            ? `was preserved as ${candidates.join(', ')}`
            : candidates.length === 0
              ? 'could not be preserved (no conflict candidate could be written)'
              : `could not be preserved (no conflict candidate could be written for it; kept ${candidates.join(', ')})`;
          for (const descendant of landedDescendants) {
            const landedOwner = landedLeaves.get(descendant).owner;
            conflicts.push({
              rel: descendant,
              kind: 'structural',
              reason: `structural conflict — sibling ${leafLabel} ${change.rel} cannot share this path and ${preservedClause}; kept the directory form`,
              candidates: [...candidates],
              ...(landedOwner === undefined || landedOwner === null ? {} : { owner: landedOwner }),
            });
          }
          for (const candidate of candidates) addModified(candidate, owner);
          blockedByLanded.add(`${index}\u0000${change.rel}`);
          continue;
        }
        // A landed leaf this change needs to be a directory. A landed path that escapes the
        // repository is left alone: the containment check in the apply loop reports it.
        const landedAncestors = landedPaths.filter(rel => change.rel.startsWith(`${rel}/`)
          && !writeEscapesRepo(canonicalRoot, rel, true));
        if (landedAncestors.length === 0) continue;
        const candidates = [];
        let blocked = false;
        for (const ancestor of landedAncestors) {
          let preserved = preservedLanded.get(ancestor);
          if (preserved === undefined) {
            preserved = await convertLandedLeaf(ancestor, `${change.rel} needs ${ancestor} to be a directory`);
            if (preserved === undefined) {
              // Nothing preserved the landed entry, so it is not replaced: the change stops.
              hasUnpreserved = true;
              conflicts.push({
                rel: change.rel,
                kind: 'structural',
                reason: `structural conflict — sibling ${landedLeaves.get(ancestor).kind} ${ancestor} already landed where this path needs a directory and could not be preserved; kept the landed entry`,
                candidates: [],
                ...owned,
              });
              blockedByLanded.add(`${index}\u0000${change.rel}`);
              blocked = true;
              break;
            }
            preservedLanded.set(ancestor, preserved);
          }
          for (const candidate of preserved) if (!candidates.includes(candidate)) candidates.push(candidate);
        }
        if (blocked) continue;
        const landedLabels = landedAncestors.map(rel => `${landedLeaves.get(rel).kind} ${rel}`);
        conflicts.push({
          rel: change.rel,
          kind: 'structural',
          reason: `structural conflict — sibling ${landedLabels.join(' and ')} already landed and cannot share this path; ${preservedLabel(candidates, 'it')} and kept the directory form`,
          candidates,
          ...owned,
        });
      }
    }
  }
  // A deleted subtree — an opaque re-created directory (`rm -rf d && mkdir d`) or a whiteout of
  // one — is applied as a recursive `rm`, so a sibling that added or edited a path beneath it
  // would lose that work: the merge reported the sibling's change as modified and then removed
  // it with the directory (re-audit H10). Every sibling path that still lives beneath the
  // deleted path — proposed in this call, or landed by an earlier settlement of this batch —
  // blocks the deletion before anything is written: the subtree stays in the repository, the
  // sibling's version lands at its own path, and both participants are reported.
  /** `${index}\u0000${rel}` of a blocked deletion → the sibling paths that keep it alive. */
  const blockedDeletions = new Map();
  {
    /** Every path a sibling still proposes: this call's changes plus what already landed. */
    const proposals = [];
    for (let index = 0; index < changedByWorkspace.length; index += 1) {
      const owner = ownerAt(index);
      for (const change of changedByWorkspace[index]) {
        if (change.kind === 'deleted') continue;
        proposals.push({ rel: change.rel, index, owner });
      }
    }
    for (const [rel, leaf] of landedLeaves) proposals.push({ rel, index: -1, owner: leaf.owner });
    if (proposals.length > 0) {
      for (let index = 0; index < changedByWorkspace.length; index += 1) {
        const owner = ownerAt(index);
        const owned = owner === undefined || owner === null ? {} : { owner };
        for (const change of changedByWorkspace[index]) {
          if (change.kind !== 'deleted') continue;
          const prefix = `${change.rel}/`;
          // A workspace's own addition beneath its own deletion is not a sibling collision.
          const under = proposals.filter(proposal => proposal.index !== index && proposal.rel.startsWith(prefix));
          if (under.length === 0) continue;
          const kept = under.map(entry => entry.rel);
          blockedDeletions.set(`${index}\u0000${change.rel}`, kept);
          conflicts.push({
            rel: change.rel,
            kind: 'structural',
            reason: `structural conflict — sibling ${kept.join(', ')} ${kept.length === 1 ? 'lives' : 'live'} beneath ${change.rel} and would have been removed with it; kept ${change.rel} and both versions`,
            candidates: [],
            ...owned,
          });
          for (const entry of under) {
            conflicts.push({
              rel: entry.rel,
              kind: 'structural',
              reason: `structural conflict — sibling deletion of ${change.rel} would have removed this path; kept it`,
              candidates: [],
              ...(entry.owner === undefined || entry.owner === null ? {} : { owner: entry.owner }),
            });
          }
        }
      }
    }
  }
  for (let index = 0; index < workspaces.length; index += 1) {
    const workspace = workspaces[index];
    // The incoming sibling owns any conflict its change causes: the first sibling
    // applies cleanly, later ones merge against the accumulated state.
    const owner = ownerAt(index);
    const owned = owner === undefined || owner === null ? {} : { owner };
    for (const change of changedByWorkspace[index]) {
      // An ancestor entry (file or symlink) that a sibling needs to be a directory: handled
      // above (kept as candidates, nothing written at its own path).
      if (change.kind !== 'deleted' && structural.has(change.rel)) continue;
      // A late leaf whose path an earlier settlement already landed beneath: handled above
      // (the landed directory owns the path, this change was preserved as candidates,
      // re-audit H08).
      if (change.kind !== 'deleted' && blockedByLanded.has(`${index}\u0000${change.rel}`)) continue;
      // A symlink proposal whose path a sibling's regular file owns: preserved and reported
      // above, it never lands at the path (Round-3 R13).
      if (change.kind !== 'deleted' && blockedTypeClashes.has(`${index}\u0000${change.rel}`)) continue;
      // A deleted subtree a sibling still lives beneath: the recursive delete would take the
      // sibling's addition or edit with it, so nothing is removed and both versions stay
      // (reported above, re-audit H10).
      if (change.kind === 'deleted' && blockedDeletions.has(`${index}\u0000${change.rel}`)) continue;
      // A host entry the workspace's deletion scope preserved (for example a tracked file
      // inside an ignored directory that the host edited) stays: its deletion change must
      // not remove the live entry the preserved-deletion conflict just protected.
      if (change.kind === 'deleted' && isPreservedDeletionPath(change.rel)) continue;
      if (change.kind !== 'deleted') {
        const ancestorPaths = descendantAncestors.get(`${index}\u0000${change.rel}`);
        if (ancestorPaths !== undefined) {
          const candidates = ancestorPaths.flatMap(ancestor => ancestorCandidates.get(ancestor) ?? []);
          const allPreserved = ancestorPaths.every(ancestor => ancestorPreserved.get(ancestor) === true);
          const preservedClause = allPreserved
            ? `was preserved as ${candidates.join(', ')}`
            : candidates.length === 0
              ? 'could not be preserved (no conflict candidate could be written)'
              : `could not be preserved (no conflict candidate could be written for one; kept ${candidates.join(', ')})`;
          const labels = [...new Set(ancestorPaths.map(ancestor => ancestorLabels.get(ancestor) ?? 'file'))];
          conflicts.push({
            rel: change.rel,
            kind: 'structural',
            reason: `structural conflict — sibling ${labels.join(' and ')} ${ancestorPaths.join(', ')} cannot share this path and ${preservedClause}; kept the directory form`,
            candidates,
            ...owned,
          });
        }
      }
      const dest = path.join(canonicalRoot, change.rel);
      const deleting = change.kind === 'deleted';
      // The incoming entry decides how much of the path has to stay inside the repository:
      // a deletion or an incoming symlink replaces what is at `dest` itself, so only its
      // parent has to be contained; a regular write must also keep the destination inside.
      const theirsStat = deleting ? undefined : await lstatOrUndefined(change.after);
      const includeDestination = !deleting && theirsStat?.isSymbolicLink() !== true;
      if (writeEscapesRepo(canonicalRoot, change.rel, includeDestination)) {
        // Applying this change would land outside the repository (a sibling created
        // `hook -> /outside` and this change writes `hook/pwned.txt`): touch no disk and
        // report it as a conflict instead of claiming the change applied.
        conflicts.push({
          rel: change.rel,
          kind: 'symlink',
          reason: 'blocked write outside repository through symlink',
          candidates: [],
          ...owned,
        });
        continue;
      }
      // An ancestor whose live repository entry is no longer the entry this workspace wrote
      // beneath (a user file saved between the write and the merge where the overlay staged
      // a directory, re-audit H07): applying would replace it with `ensureRepoDir` and delete
      // content this worker never saw. Keep the repository's entry, leave the change out of
      // `modified_paths` and preserve the incoming bytes at a root-level candidate that needs
      // no directory along the blocked path.
      const ancestorChange = await ancestorTypeChange(
        canonicalRoot,
        change.rel,
        workspace.ancestorSnapshots,
        baseAncestors,
        // The recorded base content of an ancestor (Round-4 T13): a file saved at `f` after
        // the worker replaced it is a change to conflict with even though its kind matches.
        (prefix) => workspace.baseSnapshots?.get?.(prefix),
      );
      if (ancestorChange !== undefined) {
        const candidates = [];
        const incoming = await incomingCandidateBytes(change);
        const written = await preserveCandidate(flattenedConflictCandidate(change.rel), incoming, candidates);
        const label = (kind) => ENTRY_KIND_LABEL[kind] ?? kind;
        const preserved = preservedContentLabel(candidates, written, 'this change');
        conflicts.push({
          rel: change.rel,
          kind: 'structural',
          reason: ancestorChange.contentChanged === true
            ? `structural conflict — the repository entry ${ancestorChange.prefix} is ${label(ancestorChange.current)} whose content changed after this worker wrote ${change.rel}; kept the repository's entry and ${preserved}`
            : `structural conflict — the repository entry ${ancestorChange.prefix} is ${label(ancestorChange.current)} now but was ${label(ancestorChange.recorded)} when this worker wrote ${change.rel}; kept the repository's entry and ${preserved}`,
          candidates,
          ...owned,
        });
        for (const candidate of candidates) addModified(candidate, owner);
        continue;
      }
      // Unified destination semantics (Round-4 T10/T11/T14/T18/T19): what the repository
      // holds at this path right now is compared against the base the worker wrote from —
      // entry kind, symlink target and content — before anything replaces or removes it.
      //
      // A workspace that copied this path up recorded what the repository held at that
      // moment — the base its own edit was made against. That wins over the batch-wide
      // pre-batch base: siblings of one batch all recorded the same pre-batch bytes, while
      // a straggler started after an earlier sibling landed recorded the post-batch file it
      // actually edited, so merging against the older base would invent a conflict.
      const destinationRecord = workspace.baseSnapshots?.get?.(change.rel);
      const recordedKind = destinationRecord?.kind ?? providedKinds?.get(change.rel)
        ?? inferredKinds.get(change.rel);
      const baseBytes = destinationRecord === undefined ? base.get(change.rel) : destinationRecord.bytes;
      const baseMode = destinationRecord === undefined ? baseModes.get(change.rel) : destinationRecord.mode;
      const live = await liveEntryInfo(canonicalRoot, change.rel);
      // The link target text of the recorded base: the workspace's own first-write record
      // when it has one, else — for a kind inferred from the live repository at the moment
      // the base was read — the live link itself, which nothing has changed since.
      const recordedLink = destinationRecord?.linkTarget
        ?? (destinationRecord === undefined && providedKinds?.get(change.rel) === undefined
          && inferredKinds.get(change.rel) === 'symlink' ? live.link : undefined);
      const theirsLink = !deleting && theirsStat?.isSymbolicLink() === true
        ? await fs.readlink(change.after).catch(() => undefined)
        : undefined;
      const theirs = !deleting && theirsStat?.isFile() === true ? await fs.readFile(change.after) : undefined;
      const theirsBytes = theirsLink !== undefined ? Buffer.from(theirsLink, 'utf8') : theirs;
      /**
       * Keep the live entry, preserve the incoming proposal (its bytes or its link target)
       * as a candidate beside it, and report the conflict for this sibling.
       * @param {(candidates: string[], written: string | undefined) => string} describe builds
       *   the conflict reason (`written` is where the incoming payload reached a candidate,
       *   or `undefined` when it could not be preserved)
       * @param {'structural' | 'text' | 'binary'} [kind]
       */
      const keepLive = async (describe, kind = 'structural') => {
        const candidates = [];
        const written = await preserveCandidate(`${change.rel}.conflict`, theirsBytes, candidates);
        // A symlink the editor changed, on top of which the worker proposed something else:
        // keep the base's target text beside the candidates too, as binary conflicts do.
        let baseLost = false;
        if (recordedLink !== undefined && live.kind === 'symlink' && live.link !== recordedLink) {
          const baseWritten = await preserveCandidate(`${change.rel}.base`, Buffer.from(recordedLink, 'utf8'), candidates);
          baseLost = baseWritten === undefined;
        }
        let reason = describe(candidates, written);
        if (baseLost) reason += ' (could not preserve the base symlink target)';
        conflicts.push({ rel: change.rel, kind, reason, candidates, ...owned });
        for (const candidate of candidates) addModified(candidate, owner);
      };
      /**
       * Run one destination mutation and, when the filesystem refuses it, report an explicit
       * conflict instead of claiming the change landed (Round-5 U21).
       *
       * A `0555` parent answers `EACCES` on `unlink`, `symlink` or `writeFile`, and the change
       * used to be listed in `modified_paths` as though the link had been created or the file
       * removed. The path is only added to `modified_paths` after the mutation actually
       * succeeds; on failure the incoming proposal (bytes or link target) is preserved as a
       * candidate beside the untouched entry and the errno is named in the reason.
       *
       * @param {() => Promise<void>} mutate the write / link / removal to perform
       * @param {string} action what the mutation was doing, for the reason text
       * @returns {Promise<boolean>} whether the mutation succeeded
       */
      const mutateOrConflict = async (mutate, action) => {
        try {
          await mutate();
          return true;
        } catch (error) {
          const detail = describeFsError(error);
          const candidates = [];
          const written = theirsBytes === undefined
            ? undefined
            : await preserveCandidate(`${change.rel}.conflict`, theirsBytes, candidates);
          const subject = theirsLink !== undefined ? 'this symlink' : 'this file';
          conflicts.push({
            rel: change.rel,
            kind: 'structural',
            reason: theirsBytes === undefined
              ? `structural conflict — could not ${action} ${change.rel} (${detail}); kept the repository's entry`
              : `structural conflict — could not ${action} ${change.rel} (${detail}); kept the repository's entry and ${preservedContentLabel(candidates, written, subject)}`,
            candidates,
            ...owned,
          });
          for (const candidate of candidates) addModified(candidate, owner);
          return false;
        }
      };
      /**
       * How the live directory at `change.rel` stands against the deletion scope the
       * workspace captured when its overlay removed or replaced that tree (Round-3 R14,
       * Round-4 T12): `preserved` names every entry the editor added or changed since —
       * those are not this worker's deletion.
       */
      const liveDirectoryScope = async () => {
        if (typeof workspace?.replacedDirectoryState !== 'function') return undefined;
        return await workspace.replacedDirectoryState(change.rel, {
          // Paths owned by any sibling's change, or reserved for a conflict candidate, are
          // protected from an ignored raw removal inside the deleted/replaced directory.
          isProtected: (rel) => rel !== change.rel
            && (blockedCandidateNames.has(rel) || blockedCandidateAncestors.has(rel)),
          escapes: rel => writeEscapesRepo(canonicalRoot, rel, false),
        });
      };
      /**
       * Keep a live directory the editor changed under, preserve the incoming leaf (bytes
       * or link target) beside it, and report every entry that survived the deletion
       * (Round-4 T12).
       * @param {any} state the deletion-scope classification of the live directory
       * @param {(candidates: string[], written: string | undefined) => string} describe builds
       *   the conflict reason
       */
      const keepLiveDirectory = async (state, describe, kind = /** @type {'structural' | 'text' | 'binary'} */ ('structural')) => {
        // The live directory is kept, but ignored descendants the worker deleted (and that
        // are untracked/unprotected) are still removed raw rather than left behind.
        for (const entry of state?.ignoredRemovals ?? []) {
          if (writeEscapesRepo(canonicalRoot, entry.rel, false)) continue;
          await fs.rm(entry.lowerPath, { recursive: entry.lowerStat?.isDirectory() === true, force: true }).catch(() => {});
        }
        await keepLive(describe, kind);
        for (const entry of state?.preserved ?? []) {
          conflicts.push({
            rel: entry.rel,
            kind: 'structural',
            reason: `structural conflict — the repository entry ${entry.rel} was ${entry.reason === 'added' ? 'added' : 'changed'} after this worker replaced ${change.rel}; kept it`,
            candidates: [],
            ...owned,
          });
        }
      };
      /**
       * Whether a leaf change may replace the live directory at its path: the workspace
       * itself replaced that directory (its recorded base kind is `dir`) and nothing the
       * editor added or changed since sits under it.
       * @param {any} state deletion-scope classification, when a scope was captured
       */
      const mayReplaceLiveDirectory = (state) => {
        if (recordedKind !== 'dir') return false;
        // No deletion scope means the repository tree the worker replaced was never
        // captured: nothing proves the live entries are the ones it removed, so replacing
        // the directory fails closed and keeps it (v0.6.4 H09).
        if (state === undefined) return false;
        return (state.preserved ?? []).length === 0;
      };

      // An unverified base (`kind: 'unknown'`, v0.6.5 N07): the recorded path sat beneath a
      // subtree the snapshot never enumerated (an over-budget always-ignored tree or an
      // unreadable directory), so nothing proves a live entry is the one the worker started
      // from. Keep the live entry and preserve the worker's version as a candidate; an
      // absent destination (a brand-new ignored build output) still lands below.
      if (recordedKind === 'unknown' && live.kind !== 'absent') {
        // Identical content converges with no overwrite (e.g. a Git command that rewrote
        // `.git/config` with the same bytes); anything else keeps the live entry.
        const identicalFile = live.kind === 'file' && !deleting && theirs !== undefined
          && live.bytes !== undefined && live.bytes.equals(theirs);
        const identicalLink = live.kind === 'symlink' && !deleting && theirsLink !== undefined
          && live.link === theirsLink;
        if (identicalFile || identicalLink) continue;
        await keepLive((candidates, written) => `structural conflict — the repository entry ${change.rel} cannot be verified against the base this worker started from; kept the repository's entry and ${preservedContentLabel(candidates, written, 'this change')}`);
        continue;
      }

      // (a) A directory the editor created at a path the worker staged a leaf at (`f` vs
      // `f/saved`) is not the directory the worker replaced (`rm -r d && touch d`, recorded
      // as `dir`), so the apply would `rm -rf` the editor's files (Round-3 R12).
      if (live.kind === 'dir' && recordedKind !== undefined && recordedKind !== 'dir') {
        const state = await liveDirectoryScope();
        await keepLiveDirectory(state, (candidates, written) => `structural conflict — the repository holds a directory at ${change.rel} that appeared after this worker staged the change; kept the directory and ${preservedContentLabel(candidates, written, 'this change')}`);
        continue;
      }

      // (b) An incoming symlink (Round-4 T11): compare the link's target text with the live
      // entry and the recorded base, so an identical target converges, a replacement of an
      // untouched entry lands, and anything else is a conflict that preserves both.
      if (theirsLink !== undefined) {
        if (live.kind === 'symlink') {
          if (live.link === theirsLink) {
            addModified(change.rel, owner);
            continue;
          }
          if (recordedKind === 'symlink' && recordedLink === live.link) {
            // The editor has not touched the link the worker started from: the worker's
            // target replaces it, removing the link itself (never its target).
            const landed = await mutateOrConflict(async () => {
              await ensureRepoDir(canonicalRoot, path.dirname(dest), dirOptionsFor(workspace));
              await atomicReplaceSymlink(dest, theirsLink);
            }, 'replace the symlink');
            if (landed) addModified(change.rel, owner);
            continue;
          }
          if (recordedKind === 'symlink' && recordedLink === theirsLink) {
            // The worker kept the base target; the editor's link wins.
            continue;
          }
          await keepLive((candidates, written) => `structural conflict — the repository holds the symlink ${change.rel} -> ${live.link ?? '?'} that a sibling symlink (-> ${theirsLink}) cannot replace; kept the repository's symlink and ${preservedContentLabel(candidates, written, 'this symlink')}`);
          continue;
        }
        if (live.kind === 'dir') {
          // A directory replaced by this link (`rm -rf f && ln -s target f`, Round-4 T12):
          // the worker's own replacement lands only when the live subtree is exactly what it
          // removed. Anything the editor added or changed under it keeps the directory and
          // preserves this link's target beside it.
          const state = await liveDirectoryScope();
          if (mayReplaceLiveDirectory(state)) {
            const landed = await mutateOrConflict(async () => {
              await ensureRepoDir(canonicalRoot, path.dirname(dest), dirOptionsFor(workspace));
              await atomicReplaceSymlink(dest, theirsLink);
            }, 'replace the directory with the symlink');
            if (landed) addModified(change.rel, owner);
            continue;
          }
          await keepLiveDirectory(state, (candidates, written) => recordedKind === 'dir'
            ? `structural conflict — the repository directory ${change.rel} gained entries after this worker replaced it with a symlink (-> ${theirsLink}); kept the directory and ${preservedContentLabel(candidates, written, 'this symlink')}`
            : `structural conflict — the repository entry ${change.rel} changed to a directory after this worker staged this symlink; kept it and ${preservedContentLabel(candidates, written, 'this symlink')}`);
          continue;
        }
        if (live.kind === 'file') {
          const recordedFileBytes = destinationRecord !== undefined ? destinationRecord.bytes : base.get(change.rel);
          const liveUnchanged = recordedFileBytes !== undefined && live.bytes !== undefined
            && live.bytes.equals(recordedFileBytes);
          if (liveUnchanged && recordedKind === 'file') {
            // The worker replaced an unchanged file with a link: unlink, never write through.
            const landed = await mutateOrConflict(async () => {
              await ensureRepoDir(canonicalRoot, path.dirname(dest), dirOptionsFor(workspace));
              await atomicReplaceSymlink(dest, theirsLink);
            }, 'replace the file with the symlink');
            if (landed) addModified(change.rel, owner);
            continue;
          }
          await keepLive((candidates, written) => `structural conflict — the repository holds a regular file at ${change.rel} that this symlink (-> ${theirsLink}) cannot replace; kept the file and ${preservedContentLabel(candidates, written, 'this symlink')}`);
          continue;
        }
        if (live.kind === 'absent' && recordedKind === 'symlink' && recordedLink === theirsLink) {
          // The worker kept the base target and the editor deleted the link.
          continue;
        }
        if (live.kind !== 'absent') {
          await keepLive((candidates, written) => `structural conflict — the repository entry ${change.rel} changed to ${ENTRY_KIND_LABEL[live.kind] ?? live.kind} after this worker staged this symlink; kept it and ${preservedContentLabel(candidates, written, 'this symlink')}`);
          continue;
        }
        if (recordedKind === 'file' || recordedKind === 'symlink') {
          // The editor deleted a path the worker re-staged as a link (Round-4 T19).
          await keepLive((candidates, written) => `delete-vs-edit conflict — the repository no longer holds ${change.rel} (deleted after this worker staged this symlink); kept it deleted and ${preservedContentLabel(candidates, written, 'this symlink')}`);
          continue;
        }
        const landed = await mutateOrConflict(async () => {
          await ensureRepoDir(canonicalRoot, path.dirname(dest), dirOptionsFor(workspace));
          await atomicReplaceSymlink(dest, theirsLink);
        }, 'create the symlink');
        if (landed) addModified(change.rel, owner);
        continue;
      }

      // (c) A deleted change: removing an entry the editor changed or replaced since the
      // worker removed it is a conflict, not a silent deletion (Round-4 T10/T11).
      if (deleting) {
        if (live.kind === 'absent') continue;
        if (live.kind === 'dir') {
          if (recordedKind !== undefined && recordedKind !== 'dir') {
            await keepLive((candidates, written) => `structural conflict — the repository holds a directory at ${change.rel} that appeared after this worker removed it; kept the directory`, 'text');
            continue;
          }
          // The directory the worker removed: remove it only when its live subtree is what
          // the captured deletion scope holds — an entry the editor added or changed since
          // keeps the directory and is reported (Round-4 T12). With no captured scope at
          // all nothing proves the live subtree is the one the worker removed, so the
          // directory is kept and reported instead of `rm -rf`'d (v0.6.4 H09).
          const state = await liveDirectoryScope();
          if (state === undefined) {
            await keepLiveDirectory(state, (candidates, written) => `structural conflict — the repository directory ${change.rel} cannot be verified against the tree this worker removed; kept the directory and ${preservedContentLabel(candidates, written, 'this deletion')}`, 'text');
            continue;
          }
          if ((state.preserved ?? []).length > 0) {
            await keepLiveDirectory(state, (candidates, written) => `structural conflict — the repository directory ${change.rel} gained entries after this worker removed it; kept the directory`, 'text');
            continue;
          }
          const landed = await mutateOrConflict(() => fs.rm(dest, { recursive: true, force: true }), 'remove the directory');
          if (landed) addModified(change.rel, owner);
          continue;
        }
        if (live.kind === 'symlink') {
          if (recordedKind === undefined
            || (recordedKind === 'symlink' && recordedLink === live.link)) {
            const landed = await mutateOrConflict(() => fs.rm(dest, { force: true }), 'remove the symlink');
            if (landed) addModified(change.rel, owner);
            continue;
          }
          await keepLive((candidates, written) => `structural conflict — the repository holds the symlink ${change.rel} -> ${live.link ?? '?'} that changed after this worker removed it; kept the symlink`, 'text');
          continue;
        }
        if (live.kind === 'file') {
          const unchanged = recordedKind === 'file' && (
            (baseBytes !== undefined && live.bytes !== undefined && live.bytes.equals(baseBytes)
              && !modeChanged(live.mode, baseMode)));
          if (recordedKind === undefined || unchanged) {
            const landed = await mutateOrConflict(() => fs.rm(dest, { force: true }), 'remove the file');
            if (landed) addModified(change.rel, owner);
            continue;
          }
          await keepLive((candidates, written) => `delete-vs-edit conflict — the repository changed ${change.rel} after this worker removed it; kept the repository's file`, 'text');
          continue;
        }
        const landed = await mutateOrConflict(() => fs.rm(dest, { recursive: true, force: true }), 'remove');
        if (landed) addModified(change.rel, owner);
        continue;
      }

      // (d) An incoming regular file: the destination kind decides first, then the content
      // merge (binary check, three-way merge, mode delta).
      if (theirs !== undefined) {
        if (live.kind === 'dir') {
          // A directory this worker replaced with a regular file (`rm -rf f && echo A > f`,
          // Round-4 T12): the replacement lands only when the live subtree is exactly what
          // the captured deletion scope holds. Anything the editor added or changed under it
          // keeps the directory and preserves this file beside it.
          const state = await liveDirectoryScope();
          if (mayReplaceLiveDirectory(state)) {
            const landed = await mutateOrConflict(async () => {
              await fs.rm(dest, { recursive: true, force: true });
              await writeRepoFile(canonicalRoot, dest, theirs, mergedMode(theirsStat, undefined, baseMode), dirOptionsFor(workspace));
            }, 'replace the directory with a file');
            if (landed) addModified(change.rel, owner);
            continue;
          }
          await keepLiveDirectory(state, (candidates, written) => `structural conflict — the repository directory ${change.rel} gained entries after this worker replaced it with a file; kept the directory and ${preservedContentLabel(candidates, written, 'this file')}`);
          continue;
        }
        if (live.kind === 'symlink') {
          if (recordedKind === 'symlink' && recordedLink === live.link) {
            // The worker replaced an unchanged link with a regular file: `writeRepoFile`
            // unlinks the link first, so the file never lands in the link's target.
            const landed = await mutateOrConflict(
              () => writeRepoFile(canonicalRoot, dest, theirs, mergedMode(theirsStat, undefined, baseMode), dirOptionsFor(workspace)),
              'replace the symlink with a file',
            );
            if (landed) addModified(change.rel, owner);
            continue;
          }
          await keepLive((candidates, written) => `structural conflict — the repository holds the symlink ${change.rel} -> ${live.link ?? '?'} that this regular file cannot replace; kept the symlink and ${preservedContentLabel(candidates, written, 'this file')}`);
          continue;
        }
        if (live.kind === 'absent' && (recordedKind === 'file' || recordedKind === 'symlink')) {
          // Round-4 T19: the editor deleted or renamed a file the worker edited.
          // Resurrecting it silently would undo the delete; keep it deleted and save the
          // worker's proposal as its own candidate.
          const unchanged = recordedKind === 'file' && baseBytes !== undefined && theirs.equals(baseBytes)
            && !modeChanged(theirsStat?.mode, baseMode);
          if (unchanged) continue;
          await keepLive((candidates, written) => `delete-vs-edit conflict — the repository no longer holds ${change.rel} (deleted after this worker edited it); kept it deleted and ${preservedContentLabel(candidates, written, 'this file')}`, 'text');
          continue;
        }
        if (live.kind === 'other') {
          await keepLive((candidates, written) => `structural conflict — the repository entry ${change.rel} is a special file that this change cannot replace; kept it and ${preservedContentLabel(candidates, written, 'this file')}`);
          continue;
        }
      }

      // (e) An incoming directory (Round-5 U22): a staged directory that replaces a tracked
      // leaf — `rm f && mkdir f` over a regular file or a symlink. The change set names the
      // directory itself even when it holds no children, so the parallel apply validates and
      // reports the transition exactly as the single apply does: the worker's own
      // replacement lands only while the live entry is still the one it started from, and a
      // file or link the editor saved or changed at that path since is kept and reported.
      if (theirsStat?.isDirectory() === true) {
        const kindLabel = (kind) => ENTRY_KIND_LABEL[kind] ?? (kind === 'absent' ? 'absent' : kind);
        if (live.kind === 'dir') continue;
        if (live.kind === 'file') {
          const unchanged = recordedKind === undefined
            || (recordedKind === 'file' && live.bytes !== undefined && baseBytes !== undefined
              && live.bytes.equals(baseBytes) && !modeChanged(live.mode, baseMode));
          if (!unchanged) {
            await keepLive(() => recordedKind === 'file'
              ? `structural conflict — the repository entry ${change.rel} changed after this worker staged a directory there; kept the repository's entry`
              : `structural conflict — the repository entry ${change.rel} is a regular file now but was ${kindLabel(recordedKind)} when this worker staged a directory there; kept the repository's entry`);
            continue;
          }
        } else if (live.kind === 'symlink') {
          if (!(recordedKind === 'symlink' && recordedLink === live.link)) {
            await keepLive(() => recordedKind === 'symlink'
              ? `structural conflict — the repository entry ${change.rel} changed after this worker staged a directory there; kept the repository's entry`
              : `structural conflict — the repository entry ${change.rel} is a symlink now but was ${kindLabel(recordedKind)} when this worker staged a directory there; kept the repository's entry`);
            continue;
          }
        } else if (live.kind === 'other') {
          await keepLive((candidates, written) => `structural conflict — the repository entry ${change.rel} is a special file that this change cannot replace; kept it and ${preservedContentLabel(candidates, written, 'this change')}`);
          continue;
        }
        // The worker's own replacement: the live leaf (unchanged since the base, or absent)
        // becomes the staged empty directory. Children the staged directory holds are their
        // own changes of the set and land on their own.
        const landed = await mutateOrConflict(async () => {
          await fs.rm(dest, { recursive: true, force: true });
          await ensureRepoDir(canonicalRoot, path.dirname(dest), dirOptionsFor(workspace));
          // Born private (`0700`) and given the staged directory's own mode when it is
          // writable: a worker that created `d` `0700` must not land it `0755` under
          // `umask 022`, and a read-only staged mode stays `0700` so children can land.
          const stagedDirMode = theirsStat.mode & 0o777;
          await fs.mkdir(dest, { mode: 0o700 });
          if ((stagedDirMode & 0o200) !== 0) await fs.chmod(dest, stagedDirMode);
        }, 'replace the entry with a directory');
        if (landed) addModified(change.rel, owner);
        continue;
      }

      const oursStat = live.stat;
      const ours = live.kind === 'file' ? live.bytes : undefined;
      // What the repository holds right now, permissions included: a `chmod` an earlier
      // sibling already made stays unless this sibling changed the mode from the base.
      const oursMode = live.kind === 'file' ? live.mode : undefined;
      if (theirs === undefined) {
        // Non-file entry with no supported merge semantics: copy it directly.
        const landed = await mutateOrConflict(async () => {
          await fs.rm(dest, { recursive: true, force: true });
          await ensureRepoDir(canonicalRoot, path.dirname(dest), dirOptionsFor(workspace));
          if (theirsStat?.isDirectory()) await fs.cp(change.after, dest, { recursive: true });
        }, 'replace with');
        if (landed) addModified(change.rel, owner);
        continue;
      }
      if (bytesEqual(ours, baseBytes)) {
        const landed = await mutateOrConflict(
          () => writeRepoFile(canonicalRoot, dest, theirs, mergedMode(theirsStat, oursMode, baseMode), dirOptionsFor(workspace)),
          'write',
        );
        if (landed) addModified(change.rel, owner);
        continue;
      }
      if (bytesEqual(theirs, baseBytes)) {
        // An earlier sibling already applied the same result or this worker kept the current
        // state — but a `chmod` this worker made is a real change of its own and must land.
        if (theirsStat?.isFile() === true && modeChanged(theirsStat.mode, baseMode)) {
          const landed = await mutateOrConflict(
            () => fs.chmod(dest, permissionBits(theirsStat.mode)),
            'apply the mode to',
          );
          if (landed) addModified(change.rel, owner);
        }
        continue;
      }
      if (bytesEqual(ours, theirs)) {
        // Two siblings reached identical bytes (a text or binary edit both made the
        // same way): the first already wrote them, so this is not a conflict — but the
        // mode still has to follow the incoming sibling's `chmod`.
        if (theirsStat?.isFile() === true && modeChanged(theirsStat.mode, baseMode)) {
          const landed = await mutateOrConflict(
            () => fs.chmod(dest, permissionBits(theirsStat.mode)),
            'apply the mode to',
          );
          if (landed) addModified(change.rel, owner);
        }
        continue;
      }
      if (looksBinary(ours) || looksBinary(baseBytes) || looksBinary(theirs)
        || !decodesAsUtf8(ours) || !decodesAsUtf8(baseBytes) || !decodesAsUtf8(theirs)) {
        // Never write UTF-8 markers into a binary file. Keep the sibling that is
        // already in place (ours) and preserve the original bytes and the incoming
        // candidate beside it, so nothing is destroyed.
        const candidates = [];
        const baseWritten = await preserveCandidate(`${change.rel}.base`, baseBytes, candidates);
        const theirsWritten = await preserveCandidate(`${change.rel}.theirs`, theirs, candidates);
        // A `chmod` this sibling made still belongs to the file, even when its bytes
        // conflict: the modes are independent of the content merge.
        if (theirsStat?.isFile() === true && modeChanged(theirsStat.mode, baseMode)) {
          await fs.chmod(dest, permissionBits(theirsStat.mode)).catch(() => {});
        }
        const missingPayloads = [];
        if (baseBytes !== undefined && baseWritten === undefined) missingPayloads.push('base bytes');
        if (theirs !== undefined && theirsWritten === undefined) missingPayloads.push('incoming bytes');
        conflicts.push({
          rel: change.rel,
          kind: 'binary',
          reason: missingPayloads.length === 0
            ? 'binary conflict — kept ours in place, no markers written'
            : candidates.length === 0
              ? 'binary conflict — kept ours in place, no markers written; could not preserve the conflicting bytes (no conflict candidate could be written)'
              : `binary conflict — kept ours in place, no markers written; kept ${candidates.join(', ')} but could not preserve the ${missingPayloads.join(' and ')} (no conflict candidate could be written for ${missingPayloads.length === 1 ? 'it' : 'them'})`,
          candidates,
          ...owned,
        });
        for (const candidate of candidates) addModified(candidate, owner);
        addModified(change.rel, owner);
        continue;
      }
      const result = await gitMergeFile(
        baseBytes ?? Buffer.alloc(0),
        ours ?? Buffer.alloc(0),
        theirs ?? Buffer.alloc(0),
      );
      if (result === undefined) {
        // Round-5 U16: without a merge tool the live file stays byte-for-byte — never
        // decoded through UTF-8 or stamped over with markers — and the incoming bytes are
        // preserved as a candidate beside it.
        const candidates = [];
        const written = await preserveCandidate(`${change.rel}.conflict`, theirs, candidates);
        conflicts.push({
          rel: change.rel,
          kind: 'text',
          reason: `merge tool unavailable — kept the repository's file and ${preservedContentLabel(candidates, written, 'this change')}`,
          candidates,
          ...owned,
        });
        for (const candidate of candidates) addModified(candidate, owner);
        continue;
      }
      // The merged text keeps the mode already in the repository unless this sibling
      // changed it from the base — a text-only edit must not clear an earlier `chmod +x`.
      const mergedLanded = await mutateOrConflict(
        () => writeRepoFile(canonicalRoot, dest, result.content, mergedMode(theirsStat, oursMode, baseMode), dirOptionsFor(workspace)),
        'write the merged text of',
      );
      if (mergedLanded) {
        if (result.conflicts > 0) {
          conflicts.push({
            rel: change.rel,
            kind: 'text',
            reason: `${result.conflicts} merge conflict(s) — conflict markers written`,
            candidates: [],
            conflictSpans: extractConflictSpans(result.content.toString('utf8')),
            ...owned,
          });
        }
        addModified(change.rel, owner);
      }
    }
  }
  const landedPaths = [...modifiedPaths].sort();
  // Per-path owner attribution (Round-3 R16): a batch copies this into its `landed` record so
  // a late sibling's structural conflict names the sibling that really owns the landed file.
  // A plain object, because the result travels (and may be serialized) as tool output.
  const ownerMap = {};
  let hasOwner = false;
  for (const rel of landedPaths) {
    const owner = modifiedOwners.get(rel);
    if (owner === undefined || owner === null) continue;
    ownerMap[rel] = owner;
    hasOwner = true;
  }
  // A conflict whose real content could not be written to a candidate leaves the
  // workspace's overlay upper layer as the only copy of it: the settlement is flagged so
  // the batch keeps that workspace alive for recovery instead of disposing it
  // (Round-4 T16/T20). Each preservation failure sets `hasUnpreserved` explicitly —
  // never inferred from prose, which missed wording like "could not be preserved".
  return {
    modified_paths: landedPaths,
    conflicts,
    ...(hasOwner ? { modified_path_owners: ownerMap } : {}),
    ...(hasUnpreserved ? { unpreserved: true } : {}),
  };
}
