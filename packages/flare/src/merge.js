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

function conflictMarkers(base, ours, theirs) {
  const baseText = base?.toString('utf8') ?? '';
  const oursText = ours?.toString('utf8') ?? '';
  const theirsText = theirs?.toString('utf8') ?? '';
  return `<<<<<<< ours\n${oursText}=======\n${baseText}>>>>>>> base\n${theirsText}>>>>>>> theirs\n`;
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
 */
export async function mergeModifyWorkspaces(repoRoot, workspaces) {
  const canonicalRoot = await fs.realpath(repoRoot).catch(() => path.resolve(repoRoot));
  const base = new Map();
  const changedByWorkspace = [];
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
      if (looksBinary(ours ?? Buffer.alloc(0)) || looksBinary(baseBytes ?? Buffer.alloc(0)) || looksBinary(theirs ?? Buffer.alloc(0))) {
        const merged = conflictMarkers(baseBytes, ours, theirs);
        await writeRepoFile(dest, Buffer.from(merged), theirsStat?.mode);
        conflicts.push({ rel: change.rel, reason: 'binary conflict' });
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
        conflicts.push({ rel: change.rel, reason: 'merge tool unavailable' });
      } else {
        await writeRepoFile(dest, result.content, theirsStat?.mode);
        if (result.conflicts > 0) conflicts.push({ rel: change.rel, reason: `${result.conflicts} merge conflict(s)` });
      }
      modifiedPaths.add(change.rel);
    }
  }
  return {
    modified_paths: [...modifiedPaths].sort(),
    conflicts,
  };
}
