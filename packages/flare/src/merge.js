/** Three-way merge of sibling modify worker workspaces into the repository. */
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

async function lstatOrUndefined(target) {
  try {
    return await fs.lstat(target);
  } catch {
    return undefined;
  }
}

async function readMaybe(target) {
  const stat = await lstatOrUndefined(target);
  if (stat === undefined || !stat.isFile()) return undefined;
  return fs.readFile(target);
}

function bytesEqual(a, b) {
  if (a === undefined || b === undefined) return a === b;
  return a.equals(b);
}

function looksBinary(buffer) {
  if (buffer === undefined) return false;
  return buffer.subarray(0, Math.min(buffer.length, 8192)).includes(0);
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
  await fs.mkdir(path.dirname(path.join(repoRoot, first)), { recursive: true });
  for (let attempt = 0; attempt <= CANDIDATE_SUFFIX_LIMIT; attempt += 1) {
    const candidateRel = attempt === 0 ? first : `${first}.${attempt}`;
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

async function writeRepoFile(dest, content, mode) {
  await fs.mkdir(path.dirname(dest), { recursive: true });
  await fs.writeFile(dest, content);
  if (mode !== undefined) await fs.chmod(dest, mode).catch(() => {});
}

/**
 * Merge several successful modify workspaces in call order. The first sibling
 * applies cleanly; later siblings three-way merge against the pre-batch base.
 *
 * Returns `{ modified_paths, conflicts }`. `conflicts` entries are
 * `{ rel, kind: 'text' | 'binary', reason, candidates }` plus `owner` when the
 * caller supplied owners — see {@link mergeModifyWorkspaces}. Text conflicts keep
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
 */
export async function mergeModifyWorkspaces(repoRoot, workspaces, options = {}) {
  const canonicalRoot = await fs.realpath(repoRoot).catch(() => path.resolve(repoRoot));
  const base = new Map();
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
      base.set(change.rel, await readMaybe(path.join(canonicalRoot, change.rel)));
    }
  }
  const modifiedPaths = new Set();
  const conflicts = [];
  for (let index = 0; index < workspaces.length; index += 1) {
    const workspace = workspaces[index];
    // The incoming sibling owns any conflict its change causes: the first sibling
    // applies cleanly, later ones merge against the accumulated state.
    const owner = ownerAt(index);
    const owned = owner === undefined || owner === null ? {} : { owner };
    for (const change of changedByWorkspace[index]) {
      const dest = path.join(canonicalRoot, change.rel);
      const baseBytes = base.get(change.rel);
      const ours = await readMaybe(dest);
      let theirs;
      let theirsStat;
      if (change.kind !== 'deleted') {
        theirsStat = await lstatOrUndefined(change.after);
        if (theirsStat?.isSymbolicLink()) {
          const link = await fs.readlink(change.after);
          await fs.rm(dest, { recursive: true, force: true }).catch(() => {});
          await fs.mkdir(path.dirname(dest), { recursive: true });
          await fs.symlink(link, dest).catch(() => {});
          modifiedPaths.add(change.rel);
          continue;
        }
        theirs = theirsStat?.isFile() ? await fs.readFile(change.after) : undefined;
      }
      if (theirs === undefined && change.kind !== 'deleted') {
        // Non-file entry with no supported merge semantics: copy it directly.
        await fs.rm(dest, { recursive: true, force: true }).catch(() => {});
        await fs.mkdir(path.dirname(dest), { recursive: true });
        if (theirsStat?.isDirectory()) await fs.cp(change.after, dest, { recursive: true });
        modifiedPaths.add(change.rel);
        continue;
      }
      if (bytesEqual(ours, baseBytes)) {
        if (theirs === undefined) await fs.rm(dest, { recursive: true, force: true }).catch(() => {});
        else await writeRepoFile(dest, theirs, theirsStat?.mode);
        modifiedPaths.add(change.rel);
        continue;
      }
      if (bytesEqual(theirs, baseBytes)) {
        // An earlier sibling already applied the same result or this worker kept the current state.
        continue;
      }
      if (bytesEqual(ours, theirs)) {
        // Two siblings reached identical bytes (a text or binary edit both made the
        // same way): the first already wrote them, so this is not a conflict.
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
        await writeRepoFile(dest, Buffer.from(merged), theirsStat?.mode);
        conflicts.push({
          rel: change.rel,
          kind: 'text',
          reason: 'merge tool unavailable — conflict markers written',
          candidates: [],
          ...owned,
        });
      } else {
        await writeRepoFile(dest, result.content, theirsStat?.mode);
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
