/** Three-way merge of sibling modify worker workspaces into the repository. */
import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { writeEscapesRepo } from './containment.js';
import { CANDIDATE_SUFFIX_LIMIT, flattenedConflictCandidate } from './conflicts.js';

/** Longest file name one repository path component may have (bytes, POSIX `NAME_MAX`). */
const MAX_CANDIDATE_LEAF_BYTES = 255;
/**
 * How many bounded unique names a candidate tries once its suffixed family is exhausted
 * (Round-3 R17): a directory with 100 pre-existing `<rel>.conflict.<n>` files must still
 * preserve the content instead of giving up.
 */
export const CANDIDATE_UNIQUE_ATTEMPTS = 8;

async function lstatOrUndefined(target) {
  try {
    return await fs.lstat(target);
  } catch {
    return undefined;
  }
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
 * reported as the link it is rather than as whatever it points at (Round-4 T10/T11).
 *
 * Every side of the unified apply compares this against the recorded base the worker wrote
 * from, so an entry the editor created, replaced or deleted after the worker staged its
 * change is a conflict instead of something the apply silently overwrites.
 *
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
 * Whether the live repository entry differs from the recorded base a worker wrote from
 * (Round-4 T13).
 *
 * The recorded base of a path is what the workspace saw at its first mutation: its entry
 * kind, and — for a regular file or a symlink — its bytes or target text. A worker that
 * wrote beneath `f` (`rm f && mkdir f && echo A > f/child`) started from the file `f` held
 * then; if the editor has since saved different bytes there, `f` is a change to conflict
 * with, not an obstruction the apply may remove because its *kind* still matches.
 *
 * A record with no content for its kind (a kind-only record) cannot be compared and counts
 * as unchanged, so the kind rule alone decides those.
 *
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
 * The first proper ancestor of `rel` whose live repository entry would be destroyed by
 * applying this change: an ancestor that is not a directory on disk any more — a regular
 * file, a symlink or a special file — and that is not what this workspace saw when it
 * wrote beneath it (re-audit H07).
 *
 * `apply` replaces such an ancestor with the directory it needs (`ensureRepoDir`), so a
 * user file saved between the write and the merge would simply disappear. A directory the
 * repository now holds, or an entry untouched since the write, is replaced by design and is
 * not a conflict.
 *
 * "Untouched" covers the entry's own content, not only its kind (Round-4 T13): the worker
 * that staged `rm f && mkdir f && echo A > f/child` saw the regular file `f` and replaced
 * it, so the directory shape is its own doing — but if the editor saved different bytes at
 * `f` meanwhile (`f=old` → `f=user`), the live file is a change to conflict with. The
 * recorded base's bytes (or link target) decide that; a record that carries no content can
 * only compare kinds.
 *
 * @param {string} canonicalRoot
 * @param {string} rel repository-relative path of the change
 * @param {Map<string, string> | undefined} recorded the workspace's own first-write record
 * @param {Map<string, string>} fallback batch-wide pre-batch record
 * @param {((prefix: string) => { kind?: string, bytes?: Buffer, linkTarget?: string } | undefined)} [baseRecordFor]
 *   the recorded base content of an ancestor, when the workspace recorded one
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
 * Record the pre-batch bytes and mode of every file the given workspaces changed, into
 * `snapshot` (`{ bytes: Map<rel, Buffer|undefined>, modes: Map<rel, number|undefined>,
 * ancestors: Map<ancestorRel, string> }`) — plus the entry kind of every ancestor of a
 * changed path, so the merge can later tell an entry the batch replaces by design from one
 * the user changed type beneath it (re-audit H07).
 *
 * A parallel batch can flush with only one accepted sibling, which then applies straight
 * to the repository. Once it has, the live repository no longer holds the state the
 * remaining sibling edited *from* — so the base is captured before that apply, and a
 * straggler that merges later reads it instead of the already-edited file (which would
 * make `base === ours` and let it overwrite the sibling with no conflict).
 *
 * Entries already in the snapshot are kept: they were captured earlier and are the true
 * pre-batch state.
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
  const { dirModeResolver, pendingDirModes } = dirOptions;
  /**
   * Create one missing component `0700` and give it its intended final mode.
   *
   * A directory is born private (`0700`), never the umask-derived `0755`, so a worker that
   * created it `0700` (`mkdir -m 0700 d`) has no window in which its children are visible
   * under a looser mode (v0.6.6 A06). The intended mode comes from the originating
   * workspace's staged upper directory (falling back to `0755`). A staged mode that is not
   * owner-writable (`0500`) is applied after the children land, so populating it never
   * fails with `EACCES`.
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
    if ((finalMode & 0o200) !== 0) {
      await fs.chmod(target, finalMode);
      return;
    }
    pendingDirModes?.push({ path: target, rel: relDir, mode: finalMode });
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
 * A conflict-candidate file name whose leaf fits one path component (`NAME_MAX`, 255 bytes).
 *
 * A 250-character leaf plus `.conflict` is 259 bytes, and `writeFile` then threw
 * `ENAMETOOLONG` — which is not `EEXIST`, so it aborted the whole merge instead of
 * preserving the conflict copy (Round-3 R17). A name that is too long keeps its extension
 * and a short content hash (taken over the full original name and the trailing suffix, so
 * two long names sharing a prefix still differ), with the stem truncated to fit.
 *
 * @param {string} leaf the candidate's final path component
 * @param {string} trailing an extra suffix appended after the leaf (`.3`, `.u<hex>`)
 * @returns {string}
 */
function boundedCandidateLeaf(leaf, trailing) {
  const budget = MAX_CANDIDATE_LEAF_BYTES - Buffer.byteLength(trailing);
  if (Buffer.byteLength(leaf) <= budget) return `${leaf}${trailing}`;
  const dot = leaf.lastIndexOf('.');
  const ext = dot > 0 ? leaf.slice(dot) : '';
  const keepExt = ext.length > 0 && Buffer.byteLength(ext) <= 24;
  const stem = keepExt ? leaf.slice(0, dot) : leaf;
  const hash = createHash('sha256').update(`${leaf}${trailing}`).digest('hex').slice(0, 8);
  const marker = `.${hash}${keepExt ? ext : ''}`;
  const stemBudget = Math.max(0, budget - Buffer.byteLength(marker));
  let head = '';
  let used = 0;
  for (const char of stem) {
    const size = Buffer.byteLength(char);
    if (used + size > stemBudget) break;
    head += char;
    used += size;
  }
  return `${head}${marker}${trailing}`;
}

/**
 * {@link boundedCandidateLeaf} for a repository-relative candidate name: the directory part
 * is untouched, only the leaf is bounded.
 * @param {string} candidateRel
 * @param {string} [trailing]
 */
export function boundedCandidateName(candidateRel, trailing = '') {
  const slash = candidateRel.lastIndexOf('/');
  const dir = slash === -1 ? '' : candidateRel.slice(0, slash + 1);
  const leaf = slash === -1 ? candidateRel : candidateRel.slice(slash + 1);
  return `${dir}${boundedCandidateLeaf(leaf, trailing)}`;
}

/**
 * A candidate name with every `/` turned into `~`, for the repository root.
 *
 * The root only has to exist, so this form can always be attempted where a nested candidate
 * cannot: its parent directories would take a directory that some change (or a live user
 * file) stands in the way of.
 * @param {string} rel
 */
export function flattenedCandidateName(rel) {
  return String(rel ?? '').split('/').join('~');
}

/**
 * How a conflict reason says what became of a piece of content that could not land at its
 * own path: `preserved <subject> as <candidates>`, or — when no candidate name could be
 * allocated at all (Round-3 R17) — an explicit failure instead of a vague "a candidate".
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
 * Whether any ancestor of `dirRel` in the live repository is a non-directory — a regular
 * file, a symlink that is not a directory, a special file — that creating the candidate's
 * directories would have to replace.
 *
 * A conflict candidate is only a preserved copy: it may never destroy a live entry (Round-3
 * R10). When the parent is obstructed the caller falls back to a flattened root-level name
 * instead, so a user file `f` saved before a merge that stages `f/g` survives untouched
 * while the candidate lands at `f~g.conflict`.
 * @param {string} canonicalRoot
 * @param {string} dirRel repository-relative directory (`.` or `''` for the root)
 * @returns {Promise<boolean>}
 */
export async function candidateParentObstructed(canonicalRoot, dirRel) {
  const rel = String(dirRel ?? '');
  if (rel.length === 0 || rel === '.') return false;
  let current = canonicalRoot;
  for (const part of rel.split('/')) {
    if (part.length === 0 || part === '.') continue;
    current = path.join(current, part);
    const stat = await lstatOrUndefined(current);
    if (stat === undefined) return false;
    if (stat.isDirectory()) continue;
    if (stat.isSymbolicLink()) {
      const target = await fs.stat(current).catch(() => undefined);
      if (target?.isDirectory() === true) continue;
    }
    return true;
  }
  return false;
}

/**
 * Create the parent directories of a conflict candidate without replacing anything.
 *
 * `ensureRepoDir` swaps a non-directory component for a directory — right for an accepted
 * change, wrong for a candidate: allocating `f/g.conflict` removed a live `f` (Round-3
 * R10). Every component is validated first and only the missing ones are created, so a
 * failure leaves the repository exactly as it was. Returns false when some component is a
 * non-directory (or could not be created), and the caller tries another name.
 * @param {string} canonicalRoot
 * @param {string} dir absolute directory the candidate goes in
 * @returns {Promise<boolean>}
 */
export async function createCandidateDirs(canonicalRoot, dir) {
  const rel = path.relative(canonicalRoot, dir);
  if (rel === '' || rel.startsWith('..') || path.isAbsolute(rel)) {
    await fs.mkdir(dir, { recursive: true });
    return true;
  }
  const missing = [];
  let current = canonicalRoot;
  for (const part of rel.split(path.sep)) {
    if (part.length === 0 || part === '.') continue;
    current = path.join(current, part);
    const stat = await lstatOrUndefined(current);
    if (stat === undefined) {
      missing.push(current);
      continue;
    }
    if (stat.isDirectory()) continue;
    if (stat.isSymbolicLink()) {
      const target = await fs.stat(current).catch(() => undefined);
      if (target?.isDirectory() === true) continue;
    }
    return false;
  }
  for (const target of missing) {
    await fs.mkdir(target).catch(() => {});
    if ((await lstatOrUndefined(target))?.isDirectory() !== true) return false;
  }
  return true;
}

/**
 * Write a merged file into the repository. A directory standing where the file goes (`rm -r
 * d && touch d` by a sibling) is removed first — `writeFile` would hit EISDIR — and a file
 * standing where a parent directory goes is replaced by `ensureRepoDir`. The caller has
 * already proved the path stays inside the repository.
 *
 * A symlink standing at `dest` is removed first too (Round-3 R13): `writeFile` follows it,
 * so a regular-file proposal would land in the link's target — which may be another
 * repository file or, through a sibling's link, a path the change never named — while `dest`
 * kept pointing at it. A regular file replaces the link; it is never written through it.
 *
 * A live file with more than one hard link shares its inode with another name — a backup
 * (`backup=old`) the change never mentions (Round-5 U14). Writing in place would rewrite
 * every link, so the content goes to a sibling temp file with the intended mode and is
 * atomically renamed over `dest`: only the named path takes the new bytes, and the other
 * link keeps the bytes it had.
 *
 * Every removal and write is allowed to throw (Round-5 U21): the callers report the refusal
 * as a conflict instead of claiming the change landed.
 */
/**
 * Atomically replace `dest` with `content` through a short randomized sibling temp file.
 *
 * The temp name is `.dsh-apply-<16 hex>`: 27 bytes, independent of the destination's
 * basename, so a legal 255-byte leaf name still has room for the sibling (v0.6.4 L02) —
 * prefixing the destination name produced a temp file past `NAME_MAX` (`ENAMETOOLONG`).
 * The temp is created exclusively (`wx`, retrying bounded on collision), gets `mode` when
 * given, and is renamed over `dest`: only the named path takes the new bytes, and any
 * other hard link to the old inode keeps its own bytes and permissions.
 *
 * @param {string} dest absolute path inside the repository
 * @param {Buffer | string} content bytes to write
 * @param {number | undefined} mode permission bits for the new inode
 * @returns {Promise<void>}
 */
export async function atomicReplaceFile(dest, content, mode) {
  const tmp = await createApplyTempFile(path.dirname(dest), content, mode);
  try {
    await fs.rename(tmp, dest);
  } catch (error) {
    await fs.rm(tmp, { force: true }).catch(() => {});
    throw error;
  }
}

/**
 * Create the short randomized replacement temp file beside a destination (v0.6.6 G11).
 *
 * The temp name is `.dsh-apply-<16 hex>` — 27 bytes, independent of the destination — born
 * private `0600` (v0.6.5 N22) and `chmod`ed to `mode` when one is given, with the `chmod`
 * failure cleaning the temp up and rejecting rather than publishing a wrong-mode entry.
 * A failure to create or prepare the temp throws before `dest` is touched at all, so a
 * late `ENOSPC` can never delete what the replacement was meant to supersede.
 *
 * @param {string} dir absolute directory the temp is created in
 * @param {Buffer | string} content bytes to write
 * @param {number | undefined} mode permission bits on the temp (null/undefined leaves 0600)
 * @returns {Promise<string>} the temp path
 */
async function createApplyTempFile(dir, content, mode) {
  let lastError;
  for (let attempt = 0; attempt < 16; attempt += 1) {
    const tmp = path.join(dir, `.dsh-apply-${randomBytes(8).toString('hex')}`);
    try {
      await fs.writeFile(tmp, content, { flag: 'wx', mode: 0o600 });
    } catch (error) {
      if (error?.code === 'EEXIST') {
        lastError = error;
        continue;
      }
      await fs.rm(tmp, { force: true }).catch(() => {});
      throw error;
    }
    try {
      if (mode !== undefined) await fs.chmod(tmp, mode);
      return tmp;
    } catch (error) {
      await fs.rm(tmp, { force: true }).catch(() => {});
      throw error;
    }
  }
  throw lastError ?? new Error(`could not allocate a temporary file in ${dir}`);
}

/**
 * Park the directory at `dest` beside it, install the already-prepared replacement, and
 * remove the parked copy on success — restoring the original directory intact when the
 * install fails (v0.6.6 G11).
 *
 * POSIX `rename` cannot replace a directory with a symlink or a regular file, and removing
 * the directory first would lose the editor's files if the following install failed (a late
 * `ENOSPC`). The backup name is `.dsh-backup-<16 hex>` beside `dest`; the restore rename is
 * same-filesystem so it succeeds even when the disk is full (directory entries only).
 *
 * @param {string} dest absolute destination path currently holding a directory
 * @param {() => Promise<void>} install moves the prepared replacement into `dest`
 * @returns {Promise<void>}
 */
async function replaceDirectoryReversibly(dest, install) {
  const dir = path.dirname(dest);
  let backup;
  for (let attempt = 0; attempt < 16; attempt += 1) {
    const candidate = path.join(dir, `.dsh-backup-${randomBytes(8).toString('hex')}`);
    if ((await lstatOrUndefined(candidate)) === undefined) {
      backup = candidate;
      break;
    }
  }
  if (backup === undefined) throw new Error(`could not allocate a backup name beside ${dest}`);
  await fs.rename(dest, backup);
  try {
    await install();
  } catch (error) {
    try {
      await fs.rename(backup, dest);
    } catch (restoreError) {
      const reason = restoreError instanceof Error ? restoreError.message : String(restoreError);
      throw new Error(`replacing the directory at ${dest} failed (${describeFsError(error)}) and restoring it failed (${reason}); the original is kept at ${backup}`);
    }
    throw error;
  }
  await fs.rm(backup, { recursive: true, force: true }).catch(() => {});
}

/**
 * Atomically replace `dest` with a symlink to `target` (v0.6.6 G11).
 *
 * The replacement link is created first as a short randomized sibling temp
 * (`.dsh-apply-<16 hex>`), so a refused or out-of-space `symlink` (ENOSPC/EACCES) throws
 * before `dest` is touched: the live file or directory survives intact. A non-directory
 * `dest` is then replaced with one atomic `rename`; a live directory is parked beside it
 * and restored if the rename fails, since POSIX `rename` cannot replace a directory with a
 * link. The result is verified (`lstat` + `readlink`) before returning.
 *
 * Shared by the merge engine and the overlay walk so neither ever does `rm(dest)` followed
 * by `symlink(target, dest)`.
 *
 * @param {string} dest absolute destination path inside the repository
 * @param {string} target the symlink's target text
 * @returns {Promise<void>}
 */
export async function atomicReplaceSymlink(dest, target) {
  const dir = path.dirname(dest);
  // Non-destructive parent creation: a non-directory ancestor throws and the caller reports
  // the refusal instead of destroying it.
  await fs.mkdir(dir, { recursive: true });
  let tmp;
  let lastError;
  for (let attempt = 0; attempt < 16; attempt += 1) {
    const candidate = path.join(dir, `.dsh-apply-${randomBytes(8).toString('hex')}`);
    try {
      await fs.symlink(target, candidate);
      tmp = candidate;
      break;
    } catch (error) {
      if (error?.code === 'EEXIST') {
        lastError = error;
        continue;
      }
      // Nothing was created: `dest` is untouched (v0.6.6 G11).
      throw error;
    }
  }
  if (tmp === undefined) throw lastError ?? new Error(`could not allocate a temporary symlink beside ${dest}`);
  try {
    const existing = await lstatOrUndefined(dest);
    if (existing?.isDirectory() === true) {
      await replaceDirectoryReversibly(dest, async () => { await fs.rename(tmp, dest); });
    } else {
      await fs.rename(tmp, dest);
    }
    tmp = undefined;
  } catch (error) {
    if (tmp !== undefined) await fs.rm(tmp, { force: true }).catch(() => {});
    throw error;
  }
  const after = await lstatOrUndefined(dest);
  const liveTarget = after?.isSymbolicLink() === true ? await fs.readlink(dest).catch(() => undefined) : undefined;
  if (after?.isSymbolicLink() !== true || liveTarget !== target) {
    throw new Error(`the symlink at ${dest} did not read back with the expected target`);
  }
}

/**
 * Atomically replace the live directory at `dest` with a regular file (v0.6.6 G11).
 *
 * The replacement file is created and `chmod`ed as a sibling temp BEFORE the directory is
 * parked, so a failure while preparing it (ENOSPC/EACCES) leaves the directory and every
 * file under it untouched; the parked directory is restored when the install rename fails.
 *
 * @param {string} dest absolute destination path currently holding a directory
 * @param {Buffer | string} content bytes to write
 * @param {number | undefined} mode permission bits for the new file
 * @returns {Promise<void>}
 */
export async function atomicReplaceDirectoryWithFile(dest, content, mode) {
  const dir = path.dirname(dest);
  await fs.mkdir(dir, { recursive: true });
  let tmp = await createApplyTempFile(dir, content, mode);
  try {
    await replaceDirectoryReversibly(dest, async () => { await fs.rename(tmp, dest); });
    tmp = undefined;
  } catch (error) {
    if (tmp !== undefined) await fs.rm(tmp, { force: true }).catch(() => {});
    throw error;
  }
}

/**
 * Apply a permission-only change to one repository file without touching any hard link
 * that shares its inode (v0.6.4 M08).
 *
 * A plain `chmod` mutates the inode, so an unrelated backup linked to `dest` would lose
 * its permissions too. A multiply linked destination is detached through
 * {@link atomicReplaceFile} — the live bytes move to a private inode that gets `mode` —
 * while a single-link file takes the cheaper in-place `chmod`.
 *
 * @param {string} canonicalRoot canonical repository root (unused by the write itself)
 * @param {string} dest absolute path inside the repository
 * @param {number} mode permission bits to set
 * @returns {Promise<void>}
 */
export async function applyRepoFileMode(canonicalRoot, dest, mode) {
  void canonicalRoot;
  const existing = await lstatOrUndefined(dest);
  if (existing?.isFile() === true && (existing.nlink ?? 1) > 1) {
    const liveBytes = await fs.readFile(dest);
    await atomicReplaceFile(dest, liveBytes, mode);
    return;
  }
  await fs.chmod(dest, mode);
}

async function writeRepoFile(canonicalRoot, dest, content, mode, dirOptions = {}) {
  await ensureRepoDir(canonicalRoot, path.dirname(dest), dirOptions);
  const existing = await lstatOrUndefined(dest);
  if (existing?.isDirectory() === true) {
    // Prepare and chmod the replacement file BEFORE parking the directory, and restore the
    // directory if the install fails (v0.6.6 G11): a late `ENOSPC` must never delete it.
    await atomicReplaceDirectoryWithFile(dest, content, mode);
    return;
  }
  if (existing?.isSymbolicLink() === true) {
    // `rename` replaces the link itself (never writing through it into its target), and the
    // original link survives a failed replacement write (v0.6.6 G11).
    await atomicReplaceFile(dest, content, mode);
    return;
  }
  if (existing?.isFile() === true && (existing.nlink ?? 1) > 1) {
    // `rename` keeps the mode of the temp file and replaces only `dest`'s directory entry:
    // the other names for the old inode keep their bytes (Round-5 U14).
    await atomicReplaceFile(dest, content, mode);
    return;
  }
  if (existing?.isFile() === true && mode !== undefined
    && ((existing.mode & 0o777) & ~mode & 0o777) !== 0) {
    // The new mode clears a permission bit of the existing file (`0644` → `0600`): writing in
    // place would expose the new (potentially private) bytes at the looser mode until the
    // `chmod` lands, or for good when it fails (v0.6.5 Piece 6 review). The private temp is
    // `0600` from creation and `chmod`ed before the rename, so nothing is ever exposed.
    await atomicReplaceFile(dest, content, mode);
    return;
  }
  // A brand-new file with an explicit mode is born private `0600`, so a tight mode never has
  // a world-readable window before `chmod` (v0.6.5 N22).
  const fresh = existing === undefined;
  if (fresh && mode !== undefined) await fs.writeFile(dest, content, { mode: 0o600 });
  else await fs.writeFile(dest, content);
  // The final mode is mandatory on every path: a silently swallowed `chmod` failure would
  // publish a wrong-mode file (the caller's `mutateOrConflict` turns a throw into a conflict).
  if (mode !== undefined) await fs.chmod(dest, mode);
}

/**
 * Structural conflicts among the batch's proposed paths: incompatible entry kinds that
 * cannot all land on disk.
 *
 * A sibling that writes the file `f` and another that writes `f/child` cannot both land at
 * their own paths: one of them needs `f` to be a regular file and the other needs it to be a
 * directory. Applied in either order one silently converts (and so destroys) the other's
 * result — `ensureRepoDir` removes the file, `writeRepoFile` removes the directory — so the
 * conflict is decided before any layer is applied.
 *
 * Every non-deleted change a workspace proposes is a path it wants on disk. One workspace's
 * proposed path is an *ancestor conflict* when another workspace proposes a path strictly
 * beneath it; that is returned keyed by the ancestor path: the workspace index that
 * proposed it and the descendants (with the index of the workspace that proposed each).
 *
 * A proposed entry is a regular file **or a symlink**: both need `rel` to be an entry of
 * its own, so a sibling's descendant needs it to be a directory (re-audit H09). Symlinks
 * used to be skipped here, so a sibling's link silently `rm -rf`'d the subtree another
 * sibling had just written there. The link's target — or the file's bytes — is preserved as
 * a candidate, and the directory form owns the path.
 *
 * Two siblings proposing the **same path** as different entry kinds — one a regular file,
 * the other a symlink — clash too (Round-3 R13): the prefix walk below only sees strict
 * ancestors, so the identical-path pairs are returned separately as `typeClashes` (`rel →
 * { files, symlinks }`, the workspace indexes proposing each kind). Neither branch can
 * apply over the other: the symlink branch `rm -rf`s the sibling's file, and the file
 * branch writes *through* the sibling's link into its target.
 *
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
 * Merge several successful modify workspaces in call order. The first sibling
 * applies cleanly; later siblings three-way merge against the pre-batch base.
 *
 * Returns `{ modified_paths, conflicts, modified_path_owners? }`. `conflicts` entries are
 * `{ rel, kind: 'text' | 'binary' | 'symlink', reason, candidates }` plus `owner` when the
 * caller supplied owners — see {@link mergeModifyWorkspaces}. `modified_path_owners` (present
 * when the caller supplied owners) is a plain `rel → owner` object naming, per landed path,
 * the sibling its change (or preservation candidate) belongs to: a batch carries it into its
 * `landed` record so a late sibling's conflict names the real owner of an already-merged
 * file instead of one sibling for every path (Round-3 R16). A change whose path runs
 * through a symlink that leaves the repository is never written (or read): it becomes a
 * `symlink` conflict and stays out of `modified_paths`. Text conflicts keep
 * the merged file with `<<<<<<< ours` / `=======` / `>>>>>>> theirs` markers; binary
 * conflicts never touch the bytes in the repository — `ours` stays in place and
 * the base plus the incoming candidate are written beside it as `<rel>.base` and
 * `<rel>.theirs`, listed in `candidates` and in `modified_paths`. Candidate names
 * never overwrite an existing file: a taken name gets a numbered suffix
 * (`<rel>.base.1`), and `candidates` carries the names actually written.
 *
 * A candidate also never takes a name a sibling in the same merge proposes, nor one a
 * sibling needs as a directory (re-audit H11): every proposed path and every directory
 * prefix it needs is reserved before any candidate is allocated, so a sibling writing
 * `f.conflict/nested` cannot turn the structural conflict's `f.conflict` candidate into a
 * directory. A candidate that overlaps a proposal takes the next free suffixed name, or the
 * flattened root-level name when a sibling's leaf claims the whole suffixed family. After
 * apply, every candidate a conflict reports is verified to exist; one a change still
 * displaced is rewritten and renamed in its record.
 *
 * Allocating a candidate never destroys anything (Round-3 R10): its parent directories are
 * created non-destructively, and when a live non-directory stands where a directory would
 * have to go (`f` saved while the batch staged `f/g`) the copy falls back to the flat
 * `f~g.conflict` name at the repository root instead of replacing `f`. Candidate names are
 * bounded to one path component — a leaf longer than 255 bytes keeps its extension and a
 * short hash of the full name — and once `.conflict.1`…`.conflict.100` are all taken a
 * bounded unique name (`<name>.conflict.u<hex>`) is allocated (Round-3 R17). A conflict
 * whose content could not be preserved at all says so in its reason instead of naming
 * "a candidate".
 *
 * Two siblings proposing the same path as incompatible entry kinds — one a regular file, one
 * a symlink — are a `structural` conflict in either merge order (Round-3 R13): the regular
 * file owns the path, the symlink proposal never lands at it (so the file is never written
 * *through* a sibling's link into its target), both proposals are preserved as candidates
 * (the file's bytes and the link's target text), and both owners are reported. The same rule
 * applies to a late sibling meeting a landed leaf of the other kind (`options.landed`), and
 * a regular-file write replaces a symlink standing at its destination instead of following it.
 *
 * `options.owners` attributes every conflict to the sibling whose change could not
 * be applied cleanly (the incoming side of the merge, i.e. `workspaces[index]`):
 * a `Map` keyed by workspace, or an array parallel to `workspaces`. Without it no
 * conflict carries an owner, which reads as "the reporting worker's own".
 *
 * `options.baseBytes` / `options.baseModes` are the **pre-batch** base for each path
 * (`Map<rel, Buffer|undefined>` and `Map<rel, number|undefined>`), captured before the
 * batch's first sibling landed. Entries already present are reused as-is; missing ones
 * are read from the live repository and recorded back into the maps, so a straggler
 * merging after its siblings applied still sees the base they all started from.
 *
 * `options.baseAncestors` (`Map<ancestorRel, string>`) is the pre-batch entry kind of every
 * ancestor of a changed path, recorded the same way. A change whose ancestor is no longer a
 * directory in the repository — a file the user saved between the write and the merge —
 * cannot be applied without destroying that entry, so it is reported as a `structural`
 * conflict, kept out of `modified_paths`, and its bytes preserved at a root-level
 * `<rel with / → ~>.conflict` candidate (re-audit H07). The workspace's own first-write
 * record (`ancestorSnapshots`) takes precedence over this shared base, as its recorded bytes do.
 *
 * `options.landed` (`Map<rel, owner>` or an iterable of paths) is what earlier settlements of
 * this batch already put in the repository: a sibling that reports after the batch flushed
 * merges alone, so without this record its structural check would only see its own changes
 * and could replace a landed file with a directory (or a landed subtree with a file) with no
 * conflict at all (re-audit H08). A landed leaf takes part in the same leaf-vs-descendant rule
 * as a sibling's proposal: the directory form owns the path, the landed leaf's bytes (or link
 * target) are preserved as `<rel>.conflict` (and `<rel>.base` when the pre-batch base is
 * known) beside it, and both sides are reported.
 *
 * A deletion of a subtree (`kind: 'deleted'` on a directory — an opaque re-created directory
 * or a whiteout of one) is compared against every sibling path that lives beneath it, in this
 * call or landed by an earlier settlement. Its apply is a recursive `rm`, so it would take a
 * sibling's addition or edit with it; when a sibling still lives beneath it the deletion is
 * kept out of the apply, the subtree stays in the repository and both sides are reported
 * (re-audit H10).
 *
 * The destination's own entry kind is revalidated too (Round-3 R12): a workspace's recorded
 * base says whether the repository held a file, a symlink, a directory or nothing at that
 * path, and a directory the editor created there after the staging (`f` vs `f/saved`) is not
 * the directory the workspace replaced (`rm -r d && touch d`). When the live destination is
 * a directory the recorded base does not show as one, the directory is kept, the incoming
 * change is reported as a `structural` conflict and its bytes (or link target) are preserved
 * as `<rel>.conflict`; the recorded directory case still lands.
 *
 * A workspace's own `baseSnapshots` (what it recorded when it first copied a path up,
 * `rel → { bytes, mode, kind }`) takes precedence over that shared base: siblings of one batch
 * recorded the same pre-batch bytes, but a worker started after an earlier sibling landed
 * recorded the post-batch file it actually edited — merging it against the older base
 * would report a conflict where its edit applies cleanly.
 *
 * Permissions are merged alongside bytes: a sibling's `chmod` (a mode that differs from
 * the base) is applied even when its bytes are unchanged, and a later sibling's
 * text-only edit keeps the mode already in the repository.
 */
export async function mergeModifyWorkspaces(repoRoot, workspaces, options = {}) {
  const canonicalRoot = await fs.realpath(repoRoot).catch(() => path.resolve(repoRoot));
  const base = new Map();
  const baseModes = new Map();
  /**
   * Directory modes deferred until every child has landed (v0.6.6 A06): a staged directory
   * the worker made read-only (`0500`) is created `0700`, populated, and tightened after the
   * merge finishes so writing inside it never fails with `EACCES`.
   * @type {Array<{ path: string, rel: string, mode: number }>}
   */
  const pendingDirModes = [];
  /**
   * How `ensureRepoDir` resolves a newly created directory's final mode (v0.6.6 A06): the
   * originating workspace's staged upper directory when it holds one (so `mkdir -m 0700 d`
   * lands `0700`, never `0755`), else `undefined` (the helper's `0755` fallback).
   * @param {any} workspace
   */
  const dirOptionsFor = (workspace) => ({
    pendingDirModes,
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
   * The names no conflict candidate may take (re-audit H11).
   *
   * A candidate is a path a sibling can propose too. With siblings writing `f`, `f/child`
   * and `f.conflict/nested`, the structural conflict for `f` preserved its bytes at
   * `f.conflict`, and the third sibling's `ensureRepoDir` then turned that name into a
   * directory — the conflict record named a copy that no longer existed. Every path a
   * sibling still proposes, and every directory a proposal needs to be, is therefore
   * reserved before any candidate is allocated; a candidate takes the next free suffixed
   * name (or a flattened root-level one) that overlaps none of them.
   */
  const proposedEntries = new Set();
  const proposedDirs = new Set();
  const reserveProposal = (rel) => {
    if (typeof rel !== 'string' || rel.length === 0) return;
    proposedEntries.add(rel);
    const parts = rel.split('/');
    for (let length = 1; length < parts.length; length += 1) proposedDirs.add(parts.slice(0, length).join('/'));
  };
  for (const changes of changedByWorkspace) {
    for (const change of changes) {
      if (change.kind !== 'deleted') reserveProposal(change.rel);
    }
  }
  for (const rel of landedLeaves.keys()) reserveProposal(rel);
  // Every path a workspace's upper layer still holds is about to be copied by the single
  // workspace's raw walk (v0.6.4 H13): reserving those paths and their ancestor prefixes
  // keeps a conflict candidate from landing at a name the walk then overwrites, and from
  // claiming a directory a pending upper path needs.
  if (options?.reservedPaths !== undefined && options?.reservedPaths !== null) {
    for (const rel of options.reservedPaths) reserveProposal(rel);
  }
  /**
   * Reserve one pending upper-layer path. A staged directory owns its name as a directory
   * (the walk creates or keeps a directory there), so it is reserved as a directory — not as
   * a leaf, which would make every candidate beneath it fall back to the flattened root-level
   * name. A staged leaf claims its name as an entry (v0.6.4 H13).
   * @param {any} workspace
   * @param {string} rel repository-relative path
   */
  const reserveUpperPath = async (workspace, rel) => {
    if (typeof rel !== 'string' || rel.length === 0) return;
    let isDir = false;
    if (typeof workspace?.upper === 'string') {
      const stat = await lstatOrUndefined(path.join(workspace.upper, rel));
      isDir = stat?.isDirectory() === true;
    }
    if (!isDir) {
      reserveProposal(rel);
      return;
    }
    proposedDirs.add(rel);
    const parts = rel.split('/');
    for (let length = 1; length < parts.length; length += 1) proposedDirs.add(parts.slice(0, length).join('/'));
  };
  for (const workspace of workspaces) {
    if (typeof workspace?.listPendingUpperPaths !== 'function') continue;
    const pending = await workspace.listPendingUpperPaths();
    if (!Array.isArray(pending)) continue;
    for (const rel of pending) await reserveUpperPath(workspace, rel);
  }
  /** Whether a sibling's own proposal already claims `rel` as an entry, a needed dir, or an ancestor leaf. */
  const candidateNameReserved = (rel) => {
    if (proposedEntries.has(rel) || proposedDirs.has(rel)) return true;
    const parts = rel.split('/');
    for (let length = 1; length < parts.length; length += 1) {
      // An ancestor a sibling proposes as a leaf stands where this candidate needs a directory.
      if (proposedEntries.has(parts.slice(0, length).join('/'))) return true;
    }
    return false;
  };
  /** The bytes each candidate this merge wrote carries, by candidate name — for the post-apply check. */
  const candidateBytes = new Map();
  /**
   * Try to write `bytes` at one candidate name. `true` only when the file is on disk.
   *
   * A candidate is a copy, never a change: it may not destroy anything (Round-3 R10), so
   * its parent directories are created non-destructively, and a name that is taken, a
   * directory, or too long for one path component is simply not this attempt's name.
   */
  const tryCandidate = async (candidateRel, bytes) => {
    if (candidateNameReserved(candidateRel)) return false;
    // A candidate never lands outside the repository: an occupying symlink that points
    // out is skipped rather than followed.
    if (writeEscapesRepo(canonicalRoot, candidateRel, true)) return false;
    const dest = path.join(canonicalRoot, candidateRel);
    if (!(await createCandidateDirs(canonicalRoot, path.dirname(dest)))) return false;
    try {
      // Conflict candidates may carry private file content: created `0600`, never the
      // umask-derived default (v0.6.5 N22).
      await fs.writeFile(dest, bytes, { flag: 'wx', mode: 0o600 });
    } catch (error) {
      const code = error?.code;
      // A name this process may not write (a `0555` parent answering EACCES/EPERM) is not
      // this attempt's name either: skipping it lets the allocator try the writable
      // root-level fallback instead of throwing the only staged copy away (Round-5 U15).
      if (code === 'EEXIST' || code === 'EISDIR' || code === 'ENOTDIR' || code === 'ENAMETOOLONG'
        || code === 'EACCES' || code === 'EPERM') {
        return false;
      }
      throw error;
    }
    candidateBytes.set(candidateRel, bytes);
    return true;
  };
  /**
   * Write a conflict candidate that no sibling's proposal claims (re-audit H11) and that
   * destroys nothing already in the repository (Round-3 R10, R17).
   *
   * The first form is `firstRel`, then `<firstRel>.1`, `.2`, … (`wx`, so nothing already on
   * disk is overwritten). A name a sibling proposes — or needs as a directory — is skipped.
   * When the whole suffixed family is claimed by one (a sibling's leaf stands above this
   * path), or its parent directories are obstructed by a live non-directory, the candidate
   * falls back to the flattened root-level name, which needs no directory along the blocked
   * path at all. A leaf too long for one path component is bounded, and once `.1`..`.100`
   * are all taken a bounded unique name is used, so exhaustion preserves the content
   * instead of returning `undefined`. Returns the name actually written.
   */
  const allocateCandidate = async (firstRel, bytes) => {
    if (bytes === undefined) return undefined;
    const flat = flattenedCandidateName(firstRel);
    const bases = flat === firstRel ? [firstRel] : [firstRel, flat];
    for (const baseRel of bases) {
      if (await candidateParentObstructed(canonicalRoot, path.dirname(baseRel))) continue;
      for (let attempt = 0; attempt <= CANDIDATE_SUFFIX_LIMIT; attempt += 1) {
        const candidateRel = boundedCandidateName(baseRel, attempt === 0 ? '' : `.${attempt}`);
        if (await tryCandidate(candidateRel, bytes)) return candidateRel;
      }
      for (let attempt = 0; attempt < CANDIDATE_UNIQUE_ATTEMPTS; attempt += 1) {
        const candidateRel = boundedCandidateName(baseRel, `.u${randomBytes(3).toString('hex')}`);
        if (await tryCandidate(candidateRel, bytes)) return candidateRel;
      }
    }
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
      for (const [suffix, bytes] of [['conflict', incoming], ['base', base.get(change.rel)]]) {
        const written = await allocateCandidate(`${change.rel}.${suffix}`, bytes);
        if (written !== undefined && !candidates.includes(written)) candidates.push(written);
      }
      const known = ancestorCandidates.get(change.rel);
      if (known === undefined) ancestorCandidates.set(change.rel, [...candidates]);
      else for (const candidate of candidates) if (!known.includes(candidate)) known.push(candidate);
      ancestorLabels.set(change.rel, symlinkProposal ? 'symlink' : 'file');
      const descendants = record.descendants.map(entry => entry.rel).join(', ');
      const proposalLabel = symlinkProposal ? 'this symlink' : 'this file';
      conflicts.push({
        rel: change.rel,
        kind: 'structural',
        reason: `structural conflict — ${descendants} need${record.descendants.length === 1 ? 's' : ''} ${change.rel} to be a directory; kept the directory and ${preservedLabel(candidates, proposalLabel)}`,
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
    const preserve = async (bytes, sourceOwner) => {
      const written = await allocateCandidate(`${rel}.conflict`, bytes);
      if (written === undefined) return;
      if (!candidates.includes(written)) candidates.push(written);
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
    const targetLabel = targetTexts.map(text => `-> ${text}`).join(', ');
    for (const entry of symlinkChanges) {
      const owner = ownerAt(entry.index);
      conflicts.push({
        rel,
        kind: 'structural',
        reason: `structural conflict — sibling file ${rel} cannot share this path with this symlink (${targetLabel}); kept the file and ${preservedLabel(candidates, 'both proposals')}`,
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
        reason: `structural conflict — sibling symlink ${rel} (${targetLabel}) cannot share this path with sibling file ${rel}; kept the file at ${rel} and ${preservedLabel(candidates, 'both proposals')}`,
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
    for (const loser of entries.slice(1)) {
      const owner = ownerAt(loser.index);
      const owned = owner === undefined || owner === null ? {} : { owner };
      const written = await allocateCandidate(`${rel}.conflict`, Buffer.from(loser.target, 'utf8'));
      if (written !== undefined && !candidates.includes(written)) candidates.push(written);
      blockedTypeClashes.add(`${loser.index}\u0000${rel}`);
      conflicts.push({
        rel,
        kind: 'structural',
        reason: `structural conflict — sibling symlink ${rel} -> ${winner.target} already claims this path; kept that symlink and ${preservedLabel(candidates, `this symlink (-> ${loser.target})`)}`,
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
        reason: `structural conflict — sibling symlink ${rel} -> ${winner.target} and another symlink target cannot share this path; kept this symlink and ${preservedLabel(candidates, 'the other target')}`,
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
      for (const [suffix, content] of [['conflict', bytes], ['base', base.get(ancestor) ?? providedBytes?.get(ancestor)]]) {
        const written = await allocateCandidate(`${ancestor}.${suffix}`, content);
        if (written !== undefined && !candidates.includes(written)) candidates.push(written);
      }
      if (candidates.length === 0) return undefined;
      await fs.rm(path.join(canonicalRoot, ancestor), { force: true }).catch(() => {});
      conflicts.push({
        rel: ancestor,
        kind: 'structural',
        reason: `structural conflict — ${why}; kept ${kept} and preserved this ${leaf.kind} as ${candidates.join(', ')}`,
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
          const written = await allocateCandidate(`${change.rel}.conflict`, lateTarget);
          if (written !== undefined) candidates.push(written);
          const landedOwner = landedHere.owner;
          conflicts.push({
            rel: change.rel,
            kind: 'structural',
            reason: `structural conflict — sibling symlink ${change.rel} -> ${landedTarget?.toString('utf8') ?? '?'} already landed at this path; kept it and ${preservedLabel(candidates, 'this symlink')}`,
            candidates: [...candidates],
            ...owned,
          });
          conflicts.push({
            rel: change.rel,
            kind: 'structural',
            reason: `structural conflict — sibling symlink ${change.rel} -> ${lateTarget?.toString('utf8') ?? '?'} cannot share this path with the landed symlink; kept the landed symlink and ${preservedLabel(candidates, 'the late symlink target')}`,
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
          const written = await allocateCandidate(`${change.rel}.conflict`, await incomingCandidateBytes(change));
          if (written !== undefined) candidates.push(written);
          conflicts.push({
            rel: change.rel,
            kind: 'structural',
            reason: `structural conflict — sibling file ${change.rel} already landed at this path; kept the file and ${preservedLabel(candidates, 'this symlink')}`,
            candidates: [...candidates],
            ...owned,
          });
          conflicts.push({
            rel: change.rel,
            kind: 'structural',
            reason: `structural conflict — sibling symlink ${change.rel} cannot share this path; kept the landed file and ${preservedLabel(candidates, 'the symlink target')}`,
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
          const candidates = [];
          for (const [suffix, bytes] of [['conflict', await incomingCandidateBytes(change)], ['base', base.get(change.rel)]]) {
            const written = await allocateCandidate(`${change.rel}.${suffix}`, bytes);
            if (written !== undefined && !candidates.includes(written)) candidates.push(written);
          }
          conflicts.push({
            rel: change.rel,
            kind: 'structural',
            reason: `structural conflict — ${landedDescendants.join(', ')} already landed and need${landedDescendants.length === 1 ? 's' : ''} ${change.rel} to be a directory; kept the landed directory and ${preservedLabel(candidates, `this ${leafLabel}`)}`,
            candidates,
            ...owned,
          });
          // Each landed descendant is told which sibling's leaf could not share its path —
          // the same report a one-shot merge gives the descendant's owner.
          for (const descendant of landedDescendants) {
            const landedOwner = landedLeaves.get(descendant).owner;
            conflicts.push({
              rel: descendant,
              kind: 'structural',
              reason: `structural conflict — sibling ${leafLabel} ${change.rel} cannot share this path and ${candidates.length === 0 ? 'could not be preserved (no conflict candidate could be written)' : `was preserved as ${candidates.join(', ')}`}; kept the directory form`,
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
      if (change.kind !== 'deleted') {
        const ancestorPaths = descendantAncestors.get(`${index}\u0000${change.rel}`);
        if (ancestorPaths !== undefined) {
          const candidates = ancestorPaths.flatMap(ancestor => ancestorCandidates.get(ancestor) ?? []);
          const labels = [...new Set(ancestorPaths.map(ancestor => ancestorLabels.get(ancestor) ?? 'file'))];
          conflicts.push({
            rel: change.rel,
            kind: 'structural',
            reason: `structural conflict — sibling ${labels.join(' and ')} ${ancestorPaths.join(', ')} cannot share this path and ${candidates.length === 0 ? 'could not be preserved (no conflict candidate could be written)' : `was preserved as ${candidates.join(', ')}`}; kept the directory form`,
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
        const written = await allocateCandidate(
          flattenedConflictCandidate(change.rel),
          await incomingCandidateBytes(change),
        );
        if (written !== undefined) candidates.push(written);
        const label = (kind) => ENTRY_KIND_LABEL[kind] ?? kind;
        conflicts.push({
          rel: change.rel,
          kind: 'structural',
          reason: ancestorChange.contentChanged === true
            ? `structural conflict — the repository entry ${ancestorChange.prefix} is ${label(ancestorChange.current)} whose content changed after this worker wrote ${change.rel}; kept the repository's entry and ${preservedLabel(candidates, 'this change')}`
            : `structural conflict — the repository entry ${ancestorChange.prefix} is ${label(ancestorChange.current)} now but was ${label(ancestorChange.recorded)} when this worker wrote ${change.rel}; kept the repository's entry and ${preservedLabel(candidates, 'this change')}`,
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
       * @param {(candidates: string[]) => string} describe builds the conflict reason
       * @param {'structural' | 'text' | 'binary'} [kind]
       */
      const keepLive = async (describe, kind = 'structural') => {
        const candidates = [];
        const written = await allocateCandidate(`${change.rel}.conflict`, theirsBytes);
        if (written !== undefined) candidates.push(written);
        // A symlink the editor changed, on top of which the worker proposed something else:
        // keep the base's target text beside the candidates too, as binary conflicts do.
        if (recordedLink !== undefined && live.kind === 'symlink' && live.link !== recordedLink) {
          const writtenBase = await allocateCandidate(`${change.rel}.base`, Buffer.from(recordedLink, 'utf8'));
          if (writtenBase !== undefined && !candidates.includes(writtenBase)) candidates.push(writtenBase);
        }
        conflicts.push({ rel: change.rel, kind, reason: describe(candidates), candidates, ...owned });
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
          if (theirsBytes !== undefined) {
            const written = await allocateCandidate(`${change.rel}.conflict`, theirsBytes);
            if (written !== undefined) candidates.push(written);
          }
          const subject = theirsLink !== undefined ? 'this symlink' : 'this file';
          conflicts.push({
            rel: change.rel,
            kind: 'structural',
            reason: theirsBytes === undefined
              ? `structural conflict — could not ${action} ${change.rel} (${detail}); kept the repository's entry`
              : `structural conflict — could not ${action} ${change.rel} (${detail}); kept the repository's entry and ${preservedLabel(candidates, subject)}`,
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
        return await workspace.replacedDirectoryState(change.rel);
      };
      /**
       * Keep a live directory the editor changed under, preserve the incoming leaf (bytes
       * or link target) beside it, and report every entry that survived the deletion
       * (Round-4 T12).
       * @param {any} state the deletion-scope classification of the live directory
       * @param {(candidates: string[]) => string} describe builds the conflict reason
       */
      const keepLiveDirectory = async (state, describe, kind = /** @type {'structural' | 'text' | 'binary'} */ ('structural')) => {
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
        await keepLive(candidates => `structural conflict — the repository entry ${change.rel} cannot be verified against the base this worker started from; kept the repository's entry and ${preservedLabel(candidates, 'this change')}`);
        continue;
      }

      // (a) A directory the editor created at a path the worker staged a leaf at (`f` vs
      // `f/saved`) is not the directory the worker replaced (`rm -r d && touch d`, recorded
      // as `dir`), so the apply would `rm -rf` the editor's files (Round-3 R12).
      if (live.kind === 'dir' && recordedKind !== undefined && recordedKind !== 'dir') {
        const state = await liveDirectoryScope();
        await keepLiveDirectory(state, candidates => `structural conflict — the repository holds a directory at ${change.rel} that appeared after this worker staged the change; kept the directory and ${preservedLabel(candidates, 'this change')}`);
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
          await keepLive(candidates => `structural conflict — the repository holds the symlink ${change.rel} -> ${live.link ?? '?'} that a sibling symlink (-> ${theirsLink}) cannot replace; kept the repository's symlink and ${preservedLabel(candidates, 'this symlink')}`);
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
          await keepLiveDirectory(state, candidates => recordedKind === 'dir'
            ? `structural conflict — the repository directory ${change.rel} gained entries after this worker replaced it with a symlink (-> ${theirsLink}); kept the directory and ${preservedLabel(candidates, 'this symlink')}`
            : `structural conflict — the repository entry ${change.rel} changed to a directory after this worker staged this symlink; kept it and ${preservedLabel(candidates, 'this symlink')}`);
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
          await keepLive(candidates => `structural conflict — the repository holds a regular file at ${change.rel} that this symlink (-> ${theirsLink}) cannot replace; kept the file and ${preservedLabel(candidates, 'this symlink')}`);
          continue;
        }
        if (live.kind === 'absent' && recordedKind === 'symlink' && recordedLink === theirsLink) {
          // The worker kept the base target and the editor deleted the link.
          continue;
        }
        if (live.kind !== 'absent') {
          await keepLive(candidates => `structural conflict — the repository entry ${change.rel} changed to ${ENTRY_KIND_LABEL[live.kind] ?? live.kind} after this worker staged this symlink; kept it and ${preservedLabel(candidates, 'this symlink')}`);
          continue;
        }
        if (recordedKind === 'file' || recordedKind === 'symlink') {
          // The editor deleted a path the worker re-staged as a link (Round-4 T19).
          await keepLive(candidates => `delete-vs-edit conflict — the repository no longer holds ${change.rel} (deleted after this worker staged this symlink); kept it deleted and ${preservedLabel(candidates, 'this symlink')}`);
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
            await keepLive(candidates => `structural conflict — the repository holds a directory at ${change.rel} that appeared after this worker removed it; kept the directory`, 'text');
            continue;
          }
          // The directory the worker removed: remove it only when its live subtree is what
          // the captured deletion scope holds — an entry the editor added or changed since
          // keeps the directory and is reported (Round-4 T12). With no captured scope at
          // all nothing proves the live subtree is the one the worker removed, so the
          // directory is kept and reported instead of `rm -rf`'d (v0.6.4 H09).
          const state = await liveDirectoryScope();
          if (state === undefined) {
            await keepLiveDirectory(state, candidates => `structural conflict — the repository directory ${change.rel} cannot be verified against the tree this worker removed; kept the directory and ${preservedLabel(candidates, 'this deletion')}`, 'text');
            continue;
          }
          if ((state.preserved ?? []).length > 0) {
            await keepLiveDirectory(state, candidates => `structural conflict — the repository directory ${change.rel} gained entries after this worker removed it; kept the directory`, 'text');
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
          await keepLive(candidates => `structural conflict — the repository holds the symlink ${change.rel} -> ${live.link ?? '?'} that changed after this worker removed it; kept the symlink`, 'text');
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
          await keepLive(candidates => `delete-vs-edit conflict — the repository changed ${change.rel} after this worker removed it; kept the repository's file`, 'text');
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
              await ensureRepoDir(canonicalRoot, path.dirname(dest), dirOptionsFor(workspace));
              await atomicReplaceDirectoryWithFile(dest, theirs, mergedMode(theirsStat, undefined, baseMode));
            }, 'replace the directory with a file');
            if (landed) addModified(change.rel, owner);
            continue;
          }
          await keepLiveDirectory(state, candidates => `structural conflict — the repository directory ${change.rel} gained entries after this worker replaced it with a file; kept the directory and ${preservedLabel(candidates, 'this file')}`);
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
          await keepLive(candidates => `structural conflict — the repository holds the symlink ${change.rel} -> ${live.link ?? '?'} that this regular file cannot replace; kept the symlink and ${preservedLabel(candidates, 'this file')}`);
          continue;
        }
        if (live.kind === 'absent' && (recordedKind === 'file' || recordedKind === 'symlink')) {
          // Round-4 T19: the editor deleted or renamed a file the worker edited.
          // Resurrecting it silently would undo the delete; keep it deleted and save the
          // worker's proposal as its own candidate.
          const unchanged = recordedKind === 'file' && baseBytes !== undefined && theirs.equals(baseBytes)
            && !modeChanged(theirsStat?.mode, baseMode);
          if (unchanged) continue;
          await keepLive(candidates => `delete-vs-edit conflict — the repository no longer holds ${change.rel} (deleted after this worker edited it); kept it deleted and ${preservedLabel(candidates, 'this file')}`, 'text');
          continue;
        }
        if (live.kind === 'other') {
          await keepLive(candidates => `structural conflict — the repository entry ${change.rel} is a special file that this change cannot replace; kept it and ${preservedLabel(candidates, 'this file')}`);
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
          await keepLive(candidates => `structural conflict — the repository entry ${change.rel} is a special file that this change cannot replace; kept it and ${preservedLabel(candidates, 'this change')}`);
          continue;
        }
        // The worker's own replacement: the live leaf (unchanged since the base, or absent)
        // becomes the staged empty directory. Children the staged directory holds are their
        // own changes of the set and land on their own.
        const landed = await mutateOrConflict(async () => {
          await fs.rm(dest, { recursive: true, force: true });
          await ensureRepoDir(canonicalRoot, path.dirname(dest), dirOptionsFor(workspace));
          // Born private (`0700`) and given the staged directory's own mode (v0.6.6 A06): a
          // worker that created `d` `0700` must not land it `0755` under `umask 022`. A
          // read-only staged mode is applied after the children have landed.
          const stagedDirMode = theirsStat.mode & 0o777;
          await fs.mkdir(dest, { mode: 0o700 });
          if ((stagedDirMode & 0o200) !== 0) await fs.chmod(dest, stagedDirMode);
          else pendingDirModes.push({ path: dest, rel: change.rel, mode: stagedDirMode });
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
            () => applyRepoFileMode(canonicalRoot, dest, permissionBits(theirsStat.mode)),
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
            () => applyRepoFileMode(canonicalRoot, dest, permissionBits(theirsStat.mode)),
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
        for (const [suffix, bytes] of [['base', baseBytes], ['theirs', theirs]]) {
          const written = await allocateCandidate(`${change.rel}.${suffix}`, bytes);
          if (written !== undefined) candidates.push(written);
        }
        // A `chmod` this sibling made still belongs to the file, even when its bytes
        // conflict: the modes are independent of the content merge.
        if (theirsStat?.isFile() === true && modeChanged(theirsStat.mode, baseMode)) {
          await applyRepoFileMode(canonicalRoot, dest, permissionBits(theirsStat.mode)).catch(() => {});
        }
        conflicts.push({
          rel: change.rel,
          kind: 'binary',
          reason: candidates.length === 0 && (baseBytes !== undefined || theirs !== undefined)
            ? 'binary conflict — kept ours in place, no markers written; could not preserve the conflicting bytes (no conflict candidate could be written)'
            : 'binary conflict — kept ours in place, no markers written',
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
        const written = await allocateCandidate(`${change.rel}.conflict`, theirs);
        if (written !== undefined) candidates.push(written);
        conflicts.push({
          rel: change.rel,
          kind: 'text',
          reason: `merge tool unavailable — kept the repository's file and ${preservedLabel(candidates, 'this change')}`,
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
            ...owned,
          });
        }
        addModified(change.rel, owner);
      }
    }
  }
  // Directories created `0700` that the worker had staged read-only (`0500`, `0555`): apply
  // their staged mode now that every child has landed, deepest first so tightening a parent
  // never blocks a child's own `chmod` (v0.6.6 A06).
  for (const entry of [...pendingDirModes].sort((left, right) => right.rel.length - left.rel.length)) {
    await fs.chmod(entry.path, entry.mode).catch(() => {});
  }
  // Every candidate a conflict reports has to be on disk, byte-for-byte, when the merge
  // returns (re-audit H11, v0.6.5 N25): the reservation above keeps the siblings' own
  // proposals off a candidate name, and this pass checks the bytes that actually landed
  // anyway — a change this call could not reserve (a landed entry, an earlier merge's
  // write) may still have taken the name or altered the file. A missing, unreadable or
  // altered candidate is written again at a fresh name (`wx` skips the taken/altered name),
  // and every record naming it — the `candidates` list and the reason text — is updated to
  // the name that survives. When no fresh name can hold the expected bytes the candidate is
  // dropped from the conflict and the settlement is flagged `unpreserved` so the batch keeps
  // the workspace's overlay instead of trusting a false claim.
  const displacedCandidates = new Map();
  /** Candidates whose expected bytes could not be restored at any fresh name. */
  const failedCandidates = new Set();
  let verificationUnpreserved = false;
  for (const conflict of conflicts) {
    if (!Array.isArray(conflict.candidates)) continue;
    for (const candidate of conflict.candidates) {
      if (displacedCandidates.has(candidate) || failedCandidates.has(candidate)) continue;
      const expected = candidateBytes.get(candidate);
      if (expected === undefined) continue;
      const candidatePath = path.join(canonicalRoot, candidate);
      const stat = await lstatOrUndefined(candidatePath);
      const liveBytes = stat?.isFile() === true ? await fs.readFile(candidatePath).catch(() => undefined) : undefined;
      // Only the exact expected bytes prove the candidate still carries this merge's content.
      if (liveBytes !== undefined && liveBytes.equals(expected)) continue;
      const replacement = await allocateCandidate(candidate, expected);
      if (replacement === undefined) {
        // Nothing fresh could hold the bytes: never claim they are at `candidate`.
        failedCandidates.add(candidate);
        verificationUnpreserved = true;
        candidateBytes.delete(candidate);
        continue;
      }
      // Rewritten at the exact same name (`wx` succeeded because the file was missing or
      // removed): the candidate is intact on disk with its expected bytes again, so it stays
      // in the conflict exactly as reported — no displacement and no failure (v0.6.5 Piece 6
      // review).
      if (replacement === candidate) continue;
      displacedCandidates.set(candidate, replacement);
      // The displaced name no longer holds this candidate: the map handed to the single
      // workspace's apply names only candidates that are expected on disk (v0.6.4 H13).
      candidateBytes.delete(candidate);
      // The replacement preserves the same content, so it keeps the candidate's owner.
      addModified(replacement, modifiedOwners.get(candidate));
    }
  }
  if (displacedCandidates.size > 0 || failedCandidates.size > 0) {
    for (const from of [...displacedCandidates.keys(), ...failedCandidates]) {
      // A name a sibling itself proposed is reported as that sibling's change, whatever
      // became of this merge's candidate there.
      if (!proposedEntries.has(from)) {
        modifiedPaths.delete(from);
        modifiedOwners.delete(from);
      }
    }
    for (const conflict of conflicts) {
      if (!Array.isArray(conflict.candidates)) continue;
      conflict.candidates = conflict.candidates
        .filter(candidate => !failedCandidates.has(candidate))
        .map(candidate => displacedCandidates.get(candidate) ?? candidate);
      if (typeof conflict.reason !== 'string') continue;
      for (const [from, to] of displacedCandidates) {
        const escaped = from.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        conflict.reason = conflict.reason.replace(new RegExp(`${escaped}(?![A-Za-z0-9._-])`, 'g'), to);
      }
      for (const failed of failedCandidates) {
        const escaped = failed.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        conflict.reason = conflict.reason.replace(
          new RegExp(`${escaped}(?![A-Za-z0-9._-])`, 'g'),
          `${failed} (missing or altered after apply)`,
        );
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
  // A conflict that could not preserve its content at all leaves the workspace's overlay
  // upper layer as the only copy of it: the settlement is flagged so the batch keeps that
  // workspace alive for recovery instead of disposing it (Round-4 T16/T20).
  const unpreserved = verificationUnpreserved || conflicts.some(conflict =>
    Array.isArray(conflict.candidates) && conflict.candidates.length === 0
    && typeof conflict.reason === 'string' && conflict.reason.includes('could not preserve'));
  // The single workspace's apply keeps walking its raw upper layer after this merge returns
  // and verifies every candidate it wrote still holds the expected bytes (v0.6.4 H13). The
  // map is handed out through an opt-in observer so the public return shape is unchanged.
  if (typeof options?.onCandidateBytes === 'function') {
    try {
      options.onCandidateBytes(candidateBytes);
    } catch {
      /* an observer never breaks the merge */
    }
  }
  return {
    modified_paths: landedPaths,
    conflicts,
    ...(hasOwner ? { modified_path_owners: ownerMap } : {}),
    ...(unpreserved ? { unpreserved: true } : {}),
  };
}
