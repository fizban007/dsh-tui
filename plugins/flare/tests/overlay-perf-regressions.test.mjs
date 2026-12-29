import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { makeWorkspace } from './support/workspaces.mjs';
import {
  MAX_COMBINED_DIFF_BYTES,
  MAX_DIFF_FILE_BYTES,
  batchOverlayOpaqueDirectories,
} from '../src/workspaces.js';

/**
 * Performance/OOM regressions uncovered by live benchmarking:
 * - `recordUpperAncestors` walked always-ignored dependency trees (`.venv`, `node_modules`,
 *   `target`, `__pycache__`, `.git`) and spawned two sequential `getfattr` processes per
 *   directory in `upper` on every shell command.
 * - `workspace.diff()` read every changed file as UTF-8 and diffed it line-by-line with no
 *   binary check, no per-file cap and no combined diff cap, exhausting V8 on large build
 *   artifacts.
 */

/** A canonical temporary repository directory, removed by the caller. */
async function makeRepo(prefix) {
  return await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), prefix)));
}

/** Write a file under `root`, creating parent directories. */
async function writeFileUnder(root, rel, content) {
  const target = path.join(root, rel);
  await fs.mkdir(path.dirname(target), { recursive: true });
  await fs.writeFile(target, content);
}

/** Whether `setfattr -n user.overlay.opaque -v y <dir>` works on this host/filesystem. */
function setOpaqueXattr(dir) {
  try {
    execFileSync('setfattr', ['-n', 'user.overlay.opaque', '-v', 'y', dir], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

test('recordUpperAncestors skips always-ignored trees and still records opaque dirs and whiteouts', async () => {
  const repo = await makeRepo('flare-perf-ancestors-');
  try {
    await writeFileUnder(repo, '.venv/old.py', 'old dependency\n');
    await writeFileUnder(repo, 'd/old.txt', 'repository old\n');
    await writeFileUnder(repo, 'd/sub/deep.txt', 'repository deep\n');
    await writeFileUnder(repo, 'gone.txt', 'will be whiteouted\n');
    await writeFileUnder(repo, 'target', 'a tracked file called target\n');
    await writeFileUnder(repo, 'xd/old.txt', 'xattr opaque old\n');

    const workspace = makeWorkspace(repo);
    // Create a large nested dependency tree in the upper layer, the shape `uv run` leaves
    // behind when it touches `.venv` on every command.
    for (let index = 0; index < 220; index += 1) {
      await writeFileUnder(
        workspace.upper,
        `.venv/site-packages/pkg-${index}/mod.py`,
        `value = ${index}\n`,
      );
    }
    await writeFileUnder(workspace.upper, 'node_modules/pkg/index.js', 'dependency\n');
    // A real non-ignored opaque directory recreated by hand.
    await fs.mkdir(path.join(workspace.upper, 'd'), { recursive: true });
    await fs.writeFile(path.join(workspace.upper, 'd', '.wh..wh..opq'), '');
    await fs.writeFile(path.join(workspace.upper, 'd', 'fresh.txt'), 'recreated\n');
    // A hand-made whiteout marker.
    await fs.writeFile(path.join(workspace.upper, '.wh.gone.txt'), '');
    // A top-level entry whose name matches an always-ignored directory must keep its exact
    // semantics: this one is a tracked file called `target`.
    await fs.writeFile(path.join(workspace.upper, 'target'), 'worker edit to target\n');
    // An xattr-opaque directory (skipped gracefully when the filesystem has no user xattr).
    await writeFileUnder(workspace.upper, 'xd/new.txt', 'xattr opaque new\n');
    const xattrSupported = setOpaqueXattr(path.join(workspace.upper, 'xd'));

    const started = performance.now();
    await workspace.recordUpperAncestors();
    const elapsed = performance.now() - started;

    assert.ok(elapsed < 500, `recordUpperAncestors took ${elapsed.toFixed(1)}ms over a 220-dir .venv`);
    // No base snapshots were recorded inside the always-ignored dependency trees: the raw
    // ignored-output apply does not consult bases there either.
    const ignoredSnapshots = [...workspace.baseSnapshots.keys()]
      .filter(rel => rel.startsWith('.venv/') || rel.startsWith('node_modules/'));
    assert.deepEqual(ignoredSnapshots, []);
    // The tracked top-level file named `target` still records its lower-layer base.
    assert.equal(workspace.baseSnapshots.get('target')?.kind, 'file');
    assert.equal(workspace.baseSnapshots.get('target')?.bytes?.toString('utf8'), 'a tracked file called target\n');

    // The marker-opaque non-ignored directory captured the whole lower tree it hides.
    assert.equal(workspace.deletionScopes.has('d'), true);
    const dScope = workspace.deletionScopes.get('d');
    assert.equal(dScope?.get('d')?.kind, 'dir');
    assert.equal(dScope?.get('d/old.txt')?.kind, 'file');
    assert.equal(dScope?.get('d/sub/deep.txt')?.kind, 'file');
    assert.equal(dScope?.has('d/fresh.txt'), false, 'the recreated file was absent before the command');

    // The whiteout captured the deleted repository file as its deletion scope + base.
    assert.equal(workspace.deletionScopes.has('gone.txt'), true);
    assert.equal(workspace.deletionScopes.get('gone.txt')?.get('gone.txt')?.kind, 'file');
    assert.equal(workspace.baseSnapshots.get('gone.txt')?.kind, 'file');

    if (xattrSupported) {
      assert.equal(workspace.deletionScopes.has('xd'), true, 'xattr opacity is detected through getfattr');
      const xdScope = workspace.deletionScopes.get('xd');
      assert.equal(xdScope?.get('xd/old.txt')?.kind, 'file');
      assert.equal(xdScope?.has('xd/new.txt'), false);
    }
  } finally {
    await fs.rm(repo, { recursive: true, force: true });
  }
});

test('batchOverlayOpaqueDirectories decodes escaped getfattr paths and ignores plain directories', async () => {
  const root = await makeRepo('flare-perf-getfattr-');
  try {
    const plain = path.join(root, 'plain');
    const odd = path.join(root, 'odd\\name\nline');
    await fs.mkdir(plain);
    await fs.mkdir(odd);
    if (!setOpaqueXattr(odd)) return; // no user xattrs on this host/filesystem
    const opaque = await batchOverlayOpaqueDirectories([plain, odd]);
    assert.equal(opaque.has(odd), true);
    assert.equal(opaque.has(plain), false);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('workspace.diff() renders binary changes as a placeholder without binary garbage', async () => {
  const repo = await makeRepo('flare-perf-diff-binary-');
  try {
    const workspace = makeWorkspace(repo);
    const before = Buffer.concat([Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x00]), Buffer.from('BASE_BINARY_GARBAGE')]);
    const after = Buffer.concat([Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x00]), Buffer.from('NEW_BINARY_GARBAGE')]);
    await fs.writeFile(path.join(repo, 'blob.bin'), before);
    await fs.mkdir(workspace.upper, { recursive: true });
    await fs.writeFile(path.join(workspace.upper, 'blob.bin'), after);

    const diff = await workspace.diff();
    assert.equal(diff.files.length, 1);
    const entry = diff.files[0];
    assert.equal(entry.rel_path, 'blob.bin');
    assert.equal(entry.kind, 'modified');
    assert.equal(entry.added_lines, 0);
    assert.equal(entry.removed_lines, 0);
    assert.equal(entry.diff, `--- a/blob.bin\n+++ b/blob.bin\nBinary file (${after.length} bytes)\n`);
    assert.equal(diff.combined_diff, entry.diff);
    assert.doesNotMatch(diff.combined_diff, /BINARY_GARBAGE/);
    assert.equal(diff.combined_diff.includes('\u0000'), false);
    assert.equal(diff.total_added, 0);
    assert.equal(diff.total_removed, 0);
  } finally {
    await fs.rm(repo, { recursive: true, force: true });
  }
});

test('workspace.diff() caps large text files before reading and still diffs small ones', async () => {
  const repo = await makeRepo('flare-perf-diff-large-');
  try {
    const workspace = makeWorkspace(repo);
    const largeSize = MAX_DIFF_FILE_BYTES + 4096;
    await workspace.write('large.txt', 'x'.repeat(largeSize));
    await workspace.write('small.txt', 'hello\n');

    const diff = await workspace.diff();
    assert.deepEqual(diff.files.map(file => file.rel_path), ['large.txt', 'small.txt']);
    const large = diff.files[0];
    assert.equal(large.kind, 'created');
    assert.equal(large.diff, `--- a/large.txt\n+++ b/large.txt\nFile too large to diff (${largeSize} bytes)\n`);
    assert.equal(large.added_lines, 0);
    assert.equal(large.removed_lines, 0);
    const small = diff.files[1];
    assert.equal(small.kind, 'created');
    assert.match(small.diff, /\+hello/);
    assert.equal(small.added_lines, 1);
    assert.equal(diff.total_added, 1);
    assert.equal(diff.total_removed, 0);
    assert.ok(Buffer.byteLength(diff.combined_diff, 'utf8') < 2048);
  } finally {
    await fs.rm(repo, { recursive: true, force: true });
  }
});

test('workspace.diff() enforces the combined diff cap while preserving every rel_path', async () => {
  const repo = await makeRepo('flare-perf-diff-combined-');
  try {
    const workspace = makeWorkspace(repo);
    const fileCount = 16;
    const perFile = 200 * 1024;
    const line = 'x'.repeat(perFile);
    for (let index = 0; index < fileCount; index += 1) {
      await workspace.write(`part-${String(index).padStart(2, '0')}.txt`, line);
    }

    const diff = await workspace.diff();
    assert.equal(diff.files.length, fileCount);
    assert.deepEqual(
      diff.files.map(file => file.rel_path),
      Array.from({ length: fileCount }, (_, index) => `part-${String(index).padStart(2, '0')}.txt`),
    );
    assert.ok(diff.files.every(file => file.kind === 'created'));
    assert.ok(
      Buffer.byteLength(diff.combined_diff, 'utf8') <= MAX_COMBINED_DIFF_BYTES,
      'combined_diff stayed within the combined byte cap',
    );
    assert.match(diff.combined_diff, /\[truncated: combined diff size cap reached; remaining diffs omitted\]/);
    assert.match(diff.files[0].diff, /[+]{3} b\/part-00\.txt\n@@ /);
    assert.match(diff.files[0].diff, /\+x{1000}/);
    assert.match(diff.files.at(-1).diff, /\[diff omitted: combined diff size cap reached\]/);
    assert.equal(diff.files.at(-1).added_lines, 0);
    assert.equal(diff.files.at(-1).removed_lines, 0);
    const sumAdded = diff.files.reduce((sum, file) => sum + file.added_lines, 0);
    const sumRemoved = diff.files.reduce((sum, file) => sum + file.removed_lines, 0);
    assert.equal(diff.total_added, sumAdded);
    assert.equal(diff.total_removed, sumRemoved);
    assert.ok(diff.total_added > 0, 'earlier files still produced their diff bodies');
    assert.ok(diff.total_added < fileCount, 'later files were omitted from the diff bodies');
  } finally {
    await fs.rm(repo, { recursive: true, force: true });
  }
});
