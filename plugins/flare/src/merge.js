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
const CANDIDATE_UNIQUE_ATTEMPTS = 8;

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
 * file, a symlink or a special file — and whose type is not what this workspace saw when it
 * wrote beneath it (re-audit H07).
 *
 * `apply` replaces such an ancestor with the directory it needs (`ensureRepoDir`), so a
 * user file saved between the write and the merge would simply disappear. A directory the
 * repository now holds, or a kind that has not changed (the worker removed a file itself,
 * `rm f && mkdir f`), is replaced by design and is not a conflict.
 *
 * @param {string} canonicalRoot
 * @param {string} rel repository-relative path of the change
 * @param {Map<string, string> | undefined} recorded the workspace's own first-write record
 * @param {Map<string, string>} fallback batch-wide pre-batch record
 * @returns {Promise<{ prefix: string, recorded: string, current: string } | undefined>}
 */
async function ancestorTypeChange(canonicalRoot, rel, recorded, fallback) {
  const parts = String(rel ?? '').split('/').filter(part => part.length > 0);
  for (let length = 1; length < parts.length; length += 1) {
    const prefix = parts.slice(0, length).join('/');
    const before = recorded?.get?.(prefix) ?? fallback.get(prefix);
    if (before === undefined) continue;
    const current = await entryKindAt(path.join(canonicalRoot, prefix));
    if (current === 'dir' || current === 'absent' || current === before) continue;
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
function mergedMode(theirsStat, oursMode, baseMode) {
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

function lineEnding(text) {
  return text.length === 0 || text.endsWith('\n') ? '' : '\n';
}

/** Git's two-sided conflict markers (ours / theirs) for a text file. */
function conflictMarkers(_base, ours, theirs) {
  const oursText = ours?.toString('utf8') ?? '';
  const theirsText = theirs?.toString('utf8') ?? '';
  return `<<<<<<< ours\n${oursText}${lineEnding(oursText)}=======\n${theirsText}${lineEnding(theirsText)}>>>>>>> theirs\n`;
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
async function ensureRepoDir(canonicalRoot, dir) {
  const rel = path.relative(canonicalRoot, dir);
  if (rel === '' || rel.startsWith('..') || path.isAbsolute(rel)) {
    await fs.mkdir(dir, { recursive: true });
    return;
  }
  let current = canonicalRoot;
  for (const part of rel.split(path.sep)) {
    if (part.length === 0 || part === '.') continue;
    current = path.join(current, part);
    const stat = await lstatOrUndefined(current);
    if (stat === undefined) {
      await fs.mkdir(current).catch(() => {});
      continue;
    }
    if (stat.isDirectory()) continue;
    if (stat.isSymbolicLink()) {
      // A link to a directory inside the repository still works as that directory.
      const target = await fs.stat(current).catch(() => undefined);
      if (target?.isDirectory() === true) continue;
    }
    await fs.rm(current, { recursive: true, force: true }).catch(() => {});
    await fs.mkdir(current).catch(() => {});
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
function boundedCandidateName(candidateRel, trailing = '') {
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
function flattenedCandidateName(rel) {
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
async function candidateParentObstructed(canonicalRoot, dirRel) {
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
async function createCandidateDirs(canonicalRoot, dir) {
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
 */
async function writeRepoFile(canonicalRoot, dest, content, mode) {
  await ensureRepoDir(canonicalRoot, path.dirname(dest));
  const existing = await lstatOrUndefined(dest);
  if (existing?.isSymbolicLink() === true) {
    await fs.rm(dest, { force: true }).catch(() => {});
  } else if (existing?.isDirectory() === true) {
    await fs.rm(dest, { recursive: true, force: true }).catch(() => {});
  }
  await fs.writeFile(dest, content);
  if (mode !== undefined) await fs.chmod(dest, mode).catch(() => {});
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
 * @returns {Promise<{ ancestors: Map<string, { index: number, descendants: Array<{ rel: string, index: number }> }>, typeClashes: Map<string, { files: number[], symlinks: number[] }> }>}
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
  return { ancestors, typeClashes };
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
    const changes = await workspace.changedFiles();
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
      await fs.writeFile(dest, bytes, { flag: 'wx' });
    } catch (error) {
      const code = error?.code;
      if (code === 'EEXIST' || code === 'EISDIR' || code === 'ENOTDIR' || code === 'ENAMETOOLONG') return false;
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
  const { ancestors: structural, typeClashes } = await structuralConflicts(changedByWorkspace);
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
    const preserve = async (bytes) => {
      const written = await allocateCandidate(`${rel}.conflict`, bytes);
      if (written !== undefined && !candidates.includes(written)) candidates.push(written);
    };
    const fileChanges = clash.files.map(index => ({ index, change: changedByWorkspace[index].find(entry => entry.rel === rel) }));
    const symlinkChanges = clash.symlinks.map(index => ({ index, change: changedByWorkspace[index].find(entry => entry.rel === rel) }));
    for (const entry of fileChanges) await preserve(await incomingCandidateBytes(entry.change));
    const targetTexts = [];
    for (const entry of symlinkChanges) {
      const bytes = await incomingCandidateBytes(entry.change);
      if (bytes !== undefined) targetTexts.push(bytes.toString('utf8'));
      await preserve(bytes);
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
    // The candidates preserve the losing proposal (the regular file owns the path), so they
    // are attributed to the file's sibling, else to the link's (Round-3 R16).
    const clashOwner = clash.files.length > 0 ? ownerAt(clash.files[0]) : ownerAt(clash.symlinks[0]);
    for (const candidate of candidates) addModified(candidate, clashOwner);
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
        if (isLeaf && landedHere !== undefined && landedHere.kind !== leafLabel) {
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
            await writeRepoFile(canonicalRoot, path.join(canonicalRoot, change.rel), await fs.readFile(change.after), permissionBits(stat.mode));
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
          reason: `structural conflict — the repository entry ${ancestorChange.prefix} is ${label(ancestorChange.current)} now but was ${label(ancestorChange.recorded)} when this worker wrote ${change.rel}; kept the repository's entry and ${preservedLabel(candidates, 'this change')}`,
          candidates,
          ...owned,
        });
        for (const candidate of candidates) addModified(candidate, owner);
        continue;
      }
      // The destination itself changed type since this workspace wrote it (Round-3 R12): a
      // directory the editor created at a path the worker staged a file at (`f` vs `f/saved`)
      // is not the directory the worker replaced (`rm -r d && touch d`, recorded as `dir`), so
      // the apply would `rm -rf` the editor's files. Keep the directory and preserve the
      // incoming change as a candidate beside it instead.
      const destinationRecord = workspace.baseSnapshots?.get?.(change.rel);
      const recordedKind = destinationRecord?.kind;
      if (recordedKind !== undefined && recordedKind !== 'dir' && change.kind !== 'deleted') {
        const liveDestination = await lstatOrUndefined(dest);
        if (liveDestination?.isDirectory() === true) {
          const candidates = [];
          const written = await allocateCandidate(`${change.rel}.conflict`, await incomingCandidateBytes(change));
          if (written !== undefined) candidates.push(written);
          conflicts.push({
            rel: change.rel,
            kind: 'structural',
            reason: `structural conflict — the repository holds a directory at ${change.rel} that appeared after this worker staged the change; kept the directory and ${preservedLabel(candidates, 'this change')}`,
            candidates,
            ...owned,
          });
          for (const candidate of candidates) addModified(candidate, owner);
          continue;
        }
      }
      // A workspace that copied this path up recorded what the repository held at that
      // moment — the base its own edit was made against. That wins over the batch-wide
      // pre-batch base: siblings of one batch all recorded the same pre-batch bytes, while
      // a straggler started after an earlier sibling landed recorded the post-batch file it
      // actually edited, so merging against the older base would invent a conflict.
      const recorded = destinationRecord;
      const baseBytes = recorded === undefined ? base.get(change.rel) : recorded.bytes;
      const baseMode = recorded === undefined ? baseModes.get(change.rel) : recorded.mode;
      const oursStat = await lstatOrUndefined(dest);
      const ours = oursStat !== undefined && oursStat.isFile() ? await fs.readFile(dest) : undefined;
      // What the repository holds right now, permissions included: a `chmod` an earlier
      // sibling already made stays unless this sibling changed the mode from the base.
      const oursMode = oursStat !== undefined && oursStat.isFile() ? permissionBits(oursStat.mode) : undefined;
      let theirs;
      if (change.kind !== 'deleted') {
        if (theirsStat?.isSymbolicLink()) {
          const link = await fs.readlink(change.after);
          await fs.rm(dest, { recursive: true, force: true }).catch(() => {});
          await ensureRepoDir(canonicalRoot, path.dirname(dest));
          await fs.symlink(link, dest).catch(() => {});
          addModified(change.rel, owner);
          continue;
        }
        theirs = theirsStat?.isFile() ? await fs.readFile(change.after) : undefined;
      }
      if (theirs === undefined && change.kind !== 'deleted') {
        // Non-file entry with no supported merge semantics: copy it directly.
        await fs.rm(dest, { recursive: true, force: true }).catch(() => {});
        await ensureRepoDir(canonicalRoot, path.dirname(dest));
        if (theirsStat?.isDirectory()) await fs.cp(change.after, dest, { recursive: true });
        addModified(change.rel, owner);
        continue;
      }
      if (bytesEqual(ours, baseBytes)) {
        if (theirs === undefined) await fs.rm(dest, { recursive: true, force: true }).catch(() => {});
        else await writeRepoFile(canonicalRoot, dest, theirs, mergedMode(theirsStat, oursMode, baseMode));
        addModified(change.rel, owner);
        continue;
      }
      if (bytesEqual(theirs, baseBytes)) {
        // An earlier sibling already applied the same result or this worker kept the current
        // state — but a `chmod` this worker made is a real change of its own and must land.
        if (theirsStat?.isFile() === true && modeChanged(theirsStat.mode, baseMode)) {
          await fs.chmod(dest, permissionBits(theirsStat.mode)).catch(() => {});
          addModified(change.rel, owner);
        }
        continue;
      }
      if (bytesEqual(ours, theirs)) {
        // Two siblings reached identical bytes (a text or binary edit both made the
        // same way): the first already wrote them, so this is not a conflict — but the
        // mode still has to follow the incoming sibling's `chmod`.
        if (theirsStat?.isFile() === true && modeChanged(theirsStat.mode, baseMode)) {
          await fs.chmod(dest, permissionBits(theirsStat.mode)).catch(() => {});
          addModified(change.rel, owner);
        }
        continue;
      }
      if (looksBinary(ours) || looksBinary(baseBytes) || looksBinary(theirs)) {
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
          await fs.chmod(dest, permissionBits(theirsStat.mode)).catch(() => {});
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
        const merged = conflictMarkers(baseBytes, ours, theirs);
        await writeRepoFile(canonicalRoot, dest, Buffer.from(merged), mergedMode(theirsStat, oursMode, baseMode));
        conflicts.push({
          rel: change.rel,
          kind: 'text',
          reason: 'merge tool unavailable — conflict markers written',
          candidates: [],
          ...owned,
        });
      } else {
        // The merged text keeps the mode already in the repository unless this sibling
        // changed it from the base — a text-only edit must not clear an earlier `chmod +x`.
        await writeRepoFile(canonicalRoot, dest, result.content, mergedMode(theirsStat, oursMode, baseMode));
        if (result.conflicts > 0) {
          conflicts.push({
            rel: change.rel,
            kind: 'text',
            reason: `${result.conflicts} merge conflict(s) — conflict markers written`,
            candidates: [],
            ...owned,
          });
        }
      }
      addModified(change.rel, owner);
    }
  }
  // Every candidate a conflict reports has to be on disk when the merge returns (re-audit
  // H11): the reservation above keeps the siblings' own proposals off a candidate name, and
  // this pass checks what was written anyway — a change this call could not reserve (a
  // landed entry, an earlier merge's write) may still have taken the name. A displaced
  // candidate is written again at a free suffixed name, and every record naming it — the
  // `candidates` list and the reason text — is updated to the name that survives.
  const displacedCandidates = new Map();
  for (const conflict of conflicts) {
    if (!Array.isArray(conflict.candidates)) continue;
    for (const candidate of conflict.candidates) {
      if (displacedCandidates.has(candidate)) continue;
      const stat = await lstatOrUndefined(path.join(canonicalRoot, candidate));
      if (stat?.isFile() === true) continue;
      const bytes = candidateBytes.get(candidate);
      if (bytes === undefined) continue;
      const replacement = await allocateCandidate(candidate, bytes);
      if (replacement === undefined || replacement === candidate) continue;
      displacedCandidates.set(candidate, replacement);
      // The replacement preserves the same content, so it keeps the candidate's owner.
      addModified(replacement, modifiedOwners.get(candidate));
    }
  }
  if (displacedCandidates.size > 0) {
    for (const from of displacedCandidates.keys()) {
      // A name a sibling itself proposed is reported as that sibling's change, whatever
      // became of this merge's candidate there.
      if (!proposedEntries.has(from)) {
        modifiedPaths.delete(from);
        modifiedOwners.delete(from);
      }
    }
    for (const conflict of conflicts) {
      if (!Array.isArray(conflict.candidates)) continue;
      conflict.candidates = conflict.candidates.map(candidate => displacedCandidates.get(candidate) ?? candidate);
      if (typeof conflict.reason !== 'string') continue;
      for (const [from, to] of displacedCandidates) {
        const escaped = from.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        conflict.reason = conflict.reason.replace(new RegExp(`${escaped}(?![A-Za-z0-9._-])`, 'g'), to);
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
  return {
    modified_paths: landedPaths,
    conflicts,
    ...(hasOwner ? { modified_path_owners: ownerMap } : {}),
  };
}
