/** Three-way merge of sibling modify worker workspaces into the repository. */
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { writeEscapesRepo } from './containment.js';

async function lstatOrUndefined(target) {
  try {
    return await fs.lstat(target);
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
 * `snapshot` (`{ bytes: Map<rel, Buffer|undefined>, modes: Map<rel, number|undefined> }`).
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
  const canonicalRoot = await fs.realpath(repoRoot).catch(() => path.resolve(repoRoot));
  for (const workspace of workspaces) {
    if (typeof workspace?.changedFiles !== 'function') continue;
    const changes = await workspace.changedFiles();
    for (const change of changes) {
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

/** How many numbered suffixes to try before giving up on a candidate name. */
const CANDIDATE_SUFFIX_LIMIT = 100;

/**
 * Write one merge candidate beside the conflicted path (`<rel>.base`, `<rel>.theirs`)
 * so binary bytes survive the merge untouched.
 *
 * A candidate never overwrites a file that is already there — an earlier merge's
 * `logo.png.base`, or a real repository file of that name. The first free name wins
 * (`<rel>.<suffix>`, then `<rel>.<suffix>.1`, `.2`, …); `wx` makes the creation
 * exclusive, so a concurrent writer cannot be clobbered either. Returns the
 * candidate's relative path, or `undefined` when nothing was written.
 */
async function writeCandidate(repoRoot, rel, suffix, bytes) {
  if (bytes === undefined) return undefined;
  const first = `${rel}.${suffix}`;
  await ensureRepoDir(repoRoot, path.dirname(path.join(repoRoot, first)));
  for (let attempt = 0; attempt <= CANDIDATE_SUFFIX_LIMIT; attempt += 1) {
    const candidateRel = attempt === 0 ? first : `${first}.${attempt}`;
    // A candidate never lands outside the repository: an occupying symlink that points out
    // is skipped rather than followed.
    if (writeEscapesRepo(repoRoot, candidateRel, true)) continue;
    const dest = path.join(repoRoot, candidateRel);
    try {
      await fs.writeFile(dest, bytes, { flag: 'wx' });
      return candidateRel;
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error;
    }
  }
  return undefined;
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
 * Write a merged file into the repository. A directory standing where the file goes (`rm -r
 * d && touch d` by a sibling) is removed first — `writeFile` would hit EISDIR — and a file
 * standing where a parent directory goes is replaced by `ensureRepoDir`. The caller has
 * already proved the path stays inside the repository.
 */
async function writeRepoFile(canonicalRoot, dest, content, mode) {
  await ensureRepoDir(canonicalRoot, path.dirname(dest));
  if ((await lstatOrUndefined(dest))?.isDirectory() === true) {
    await fs.rm(dest, { recursive: true, force: true }).catch(() => {});
  }
  await fs.writeFile(dest, content);
  if (mode !== undefined) await fs.chmod(dest, mode).catch(() => {});
}

/**
 * Structural (file-vs-directory) conflicts among the batch's proposed paths.
 *
 * A sibling that writes the file `f` and another that writes `f/child` cannot both land at
 * their own paths: one of them needs `f` to be a regular file and the other needs it to be a
 * directory. Applied in either order one silently converts (and so destroys) the other's
 * result — `ensureRepoDir` removes the file, `writeRepoFile` removes the directory — so the
 * conflict is decided before any layer is applied.
 *
 * Every non-deleted change a workspace proposes is a path it wants on disk. One workspace's
 * proposed path is an *ancestor conflict* when another workspace proposes a path strictly
 * beneath it. Returns a map keyed by the ancestor path: the workspace index that proposed
 * it and the descendants (with the index of the workspace that proposed each).
 *
 * @param {Array<Array<{ rel: string, kind?: string, after?: string }>>} changedByWorkspace
 * @returns {Promise<Map<string, { index: number, descendants: Array<{ rel: string, index: number }> }>>}
 */
async function structuralConflicts(changedByWorkspace) {
  /**
   * Proposed regular-file path → the workspace indexes that propose it.
   *
   * Only a regular file blocks a directory. A symlink component may already resolve to a
   * directory inside the repository (`ensureRepoDir` honours that), and an escaping link is
   * caught by the containment check below — treating either as a structural conflict would
   * steal its own `symlink` verdict.
   */
  const proposed = new Map();
  for (let index = 0; index < changedByWorkspace.length; index += 1) {
    for (const change of changedByWorkspace[index]) {
      if (change.kind === 'deleted') continue;
      const stat = await lstatOrUndefined(change.after);
      if (stat?.isFile() !== true) continue;
      const owners = proposed.get(change.rel);
      if (owners === undefined) proposed.set(change.rel, new Set([index]));
      else owners.add(index);
    }
  }
  const ancestors = new Map();
  for (const [rel, owners] of proposed) {
    const parts = rel.split('/');
    for (let length = 1; length < parts.length; length += 1) {
      const prefix = parts.slice(0, length).join('/');
      const prefixOwners = proposed.get(prefix);
      if (prefixOwners === undefined) continue;
      for (const ancestorIndex of prefixOwners) {
        for (const index of owners) {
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
  return ancestors;
}

/**
 * Merge several successful modify workspaces in call order. The first sibling
 * applies cleanly; later siblings three-way merge against the pre-batch base.
 *
 * Returns `{ modified_paths, conflicts }`. `conflicts` entries are
 * `{ rel, kind: 'text' | 'binary' | 'symlink', reason, candidates }` plus `owner` when the
 * caller supplied owners — see {@link mergeModifyWorkspaces}. A change whose path runs
 * through a symlink that leaves the repository is never written (or read): it becomes a
 * `symlink` conflict and stays out of `modified_paths`. Text conflicts keep
 * the merged file with `<<<<<<< ours` / `=======` / `>>>>>>> theirs` markers; binary
 * conflicts never touch the bytes in the repository — `ours` stays in place and
 * the base plus the incoming candidate are written beside it as `<rel>.base` and
 * `<rel>.theirs`, listed in `candidates` and in `modified_paths`. Candidate names
 * never overwrite an existing file: a taken name gets a numbered suffix
 * (`<rel>.base.1`), and `candidates` carries the names actually written.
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
 * A workspace's own `baseSnapshots` (what it recorded when it first copied a path up,
 * `rel → { bytes, mode }`) takes precedence over that shared base: siblings of one batch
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
  const changedByWorkspace = [];
  const ownerAt = (index) => {
    const owners = options?.owners;
    if (owners === undefined || owners === null) return undefined;
    if (owners instanceof Map) return owners.get(workspaces[index]);
    if (Array.isArray(owners)) return owners[index];
    return undefined;
  };
  for (const workspace of workspaces) {
    const changes = await workspace.changedFiles();
    changedByWorkspace.push(changes);
    for (const change of changes) {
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
  const conflicts = [];
  // A file-vs-directory conflict across siblings is resolved before any layer is applied:
  // applying `f` and `f/child` one after the other silently converts (and destroys) the
  // first result. The ancestor file's bytes (and the pre-batch bytes) are kept as
  // candidates beside it, the directory form owns the path, and both sides are reported.
  const structural = await structuralConflicts(changedByWorkspace);
  /** The ancestor paths whose files were preserved as candidates, by candidate name. */
  const ancestorCandidates = new Map();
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
      // This workspace wrote a regular file (or a symlink) where a sibling needs a
      // directory: it cannot land at `change.rel`. Keep its bytes — and the pre-batch
      // bytes — beside it as candidates so neither result is lost.
      const incomingStat = await lstatOrUndefined(change.after);
      let incoming;
      if (incomingStat?.isFile() === true) incoming = await fs.readFile(change.after);
      else if (incomingStat?.isSymbolicLink() === true) incoming = Buffer.from(await fs.readlink(change.after), 'utf8');
      const candidates = [];
      for (const [suffix, bytes] of [['conflict', incoming], ['base', base.get(change.rel)]]) {
        const written = await writeCandidate(canonicalRoot, change.rel, suffix, bytes);
        if (written !== undefined && !candidates.includes(written)) candidates.push(written);
      }
      const known = ancestorCandidates.get(change.rel);
      if (known === undefined) ancestorCandidates.set(change.rel, [...candidates]);
      else for (const candidate of candidates) if (!known.includes(candidate)) known.push(candidate);
      const descendants = record.descendants.map(entry => entry.rel).join(', ');
      conflicts.push({
        rel: change.rel,
        kind: 'structural',
        reason: `structural conflict — ${descendants} need${record.descendants.length === 1 ? 's' : ''} ${change.rel} to be a directory; kept the directory and preserved this file as ${candidates.join(', ') || 'a candidate'}`,
        candidates,
        ...owned,
      });
      for (const candidate of candidates) modifiedPaths.add(candidate);
    }
  }
  for (let index = 0; index < workspaces.length; index += 1) {
    const workspace = workspaces[index];
    // The incoming sibling owns any conflict its change causes: the first sibling
    // applies cleanly, later ones merge against the accumulated state.
    const owner = ownerAt(index);
    const owned = owner === undefined || owner === null ? {} : { owner };
    for (const change of changedByWorkspace[index]) {
      // An ancestor file that a sibling needs to be a directory: handled above (kept as
      // candidates, nothing written at its own path).
      if (change.kind !== 'deleted' && structural.has(change.rel)) continue;
      if (change.kind !== 'deleted') {
        const ancestorPaths = descendantAncestors.get(`${index}\u0000${change.rel}`);
        if (ancestorPaths !== undefined) {
          const candidates = ancestorPaths.flatMap(ancestor => ancestorCandidates.get(ancestor) ?? []);
          conflicts.push({
            rel: change.rel,
            kind: 'structural',
            reason: `structural conflict — sibling file ${ancestorPaths.join(', ')} cannot share this path and was preserved as ${candidates.join(', ') || 'a candidate'}; kept the directory form`,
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
      // A workspace that copied this path up recorded what the repository held at that
      // moment — the base its own edit was made against. That wins over the batch-wide
      // pre-batch base: siblings of one batch all recorded the same pre-batch bytes, while
      // a straggler started after an earlier sibling landed recorded the post-batch file it
      // actually edited, so merging against the older base would invent a conflict.
      const recorded = workspace.baseSnapshots?.get?.(change.rel);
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
          modifiedPaths.add(change.rel);
          continue;
        }
        theirs = theirsStat?.isFile() ? await fs.readFile(change.after) : undefined;
      }
      if (theirs === undefined && change.kind !== 'deleted') {
        // Non-file entry with no supported merge semantics: copy it directly.
        await fs.rm(dest, { recursive: true, force: true }).catch(() => {});
        await ensureRepoDir(canonicalRoot, path.dirname(dest));
        if (theirsStat?.isDirectory()) await fs.cp(change.after, dest, { recursive: true });
        modifiedPaths.add(change.rel);
        continue;
      }
      if (bytesEqual(ours, baseBytes)) {
        if (theirs === undefined) await fs.rm(dest, { recursive: true, force: true }).catch(() => {});
        else await writeRepoFile(canonicalRoot, dest, theirs, mergedMode(theirsStat, oursMode, baseMode));
        modifiedPaths.add(change.rel);
        continue;
      }
      if (bytesEqual(theirs, baseBytes)) {
        // An earlier sibling already applied the same result or this worker kept the current
        // state — but a `chmod` this worker made is a real change of its own and must land.
        if (theirsStat?.isFile() === true && modeChanged(theirsStat.mode, baseMode)) {
          await fs.chmod(dest, permissionBits(theirsStat.mode)).catch(() => {});
          modifiedPaths.add(change.rel);
        }
        continue;
      }
      if (bytesEqual(ours, theirs)) {
        // Two siblings reached identical bytes (a text or binary edit both made the
        // same way): the first already wrote them, so this is not a conflict — but the
        // mode still has to follow the incoming sibling's `chmod`.
        if (theirsStat?.isFile() === true && modeChanged(theirsStat.mode, baseMode)) {
          await fs.chmod(dest, permissionBits(theirsStat.mode)).catch(() => {});
          modifiedPaths.add(change.rel);
        }
        continue;
      }
      if (looksBinary(ours) || looksBinary(baseBytes) || looksBinary(theirs)) {
        // Never write UTF-8 markers into a binary file. Keep the sibling that is
        // already in place (ours) and preserve the original bytes and the incoming
        // candidate beside it, so nothing is destroyed.
        const candidates = [];
        for (const [suffix, bytes] of [['base', baseBytes], ['theirs', theirs]]) {
          const written = await writeCandidate(canonicalRoot, change.rel, suffix, bytes);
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
          reason: 'binary conflict — kept ours in place, no markers written',
          candidates,
          ...owned,
        });
        for (const candidate of candidates) modifiedPaths.add(candidate);
        modifiedPaths.add(change.rel);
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
      modifiedPaths.add(change.rel);
    }
  }
  return {
    modified_paths: [...modifiedPaths].sort(),
    conflicts,
  };
}
