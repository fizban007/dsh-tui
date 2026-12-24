import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { OverlayWorkspace } from '../src/workspaces.js';

/**
 * A repository plus an outside directory, both canonical (the workspace canonicalizes its
 * own root, and the tests compare real paths, so a `/tmp` -> `/private/tmp` mount cannot
 * make an assertion flaky).
 */
async function makeFixture() {
  const repo = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'flare-ws-repo-')));
  const outside = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'flare-ws-out-')));
  await fs.writeFile(path.join(repo, 'inside.txt'), 'inside\n');
  await fs.mkdir(path.join(repo, '.git', 'hooks'), { recursive: true });
  await fs.writeFile(path.join(repo, '.git', 'hooks', 'pre-commit'), '#!/bin/sh\n');
  await fs.writeFile(path.join(outside, 'secret.txt'), 'top secret\n');
  return {
    repo,
    outside,
    async cleanup() {
      await fs.rm(repo, { recursive: true, force: true });
      await fs.rm(outside, { recursive: true, force: true });
    },
  };
}

test('resolveTarget reports a symlink that leaves the repository as an external path', async () => {
  const { repo, outside, cleanup } = await makeFixture();
  try {
    await fs.symlink(outside, path.join(repo, 'ext'));
    const workspace = new OverlayWorkspace(repo);
    const target = workspace.resolveTarget('ext/secret.txt');
    assert.equal(target.inside, false);
    assert.equal(target.absolute, path.join(outside, 'secret.txt'));
    assert.equal(target.relative, 'ext/secret.txt');
    // A plain path inside the repository is still local, and canonical.
    const local = workspace.resolveTarget('inside.txt');
    assert.equal(local.inside, true);
    assert.equal(local.relative, 'inside.txt');
    assert.equal(local.absolute, path.join(repo, 'inside.txt'));
    await workspace.dispose();
  } finally {
    await cleanup();
  }
});

test('a symlink in the workspace upper layer is followed by resolveTarget too', async () => {
  const { repo, outside, cleanup } = await makeFixture();
  try {
    const workspace = new OverlayWorkspace(repo);
    // A link the worker created in the overlay: the repository itself has no `ext`.
    await fs.symlink(outside, path.join(workspace.upper, 'ext'));
    const target = workspace.resolveTarget('ext/secret.txt');
    assert.equal(target.inside, false);
    assert.equal(target.absolute, path.join(outside, 'secret.txt'));
    await workspace.dispose();
  } finally {
    await cleanup();
  }
});

test('read, write and edit through an escaping symlink all go to the authorizer and deny cleanly', async () => {
  const { repo, outside, cleanup } = await makeFixture();
  try {
    await fs.symlink(outside, path.join(repo, 'ext'));
    const workspace = new OverlayWorkspace(repo);
    const seen = [];
    workspace.setAuthorizer(async (action) => {
      seen.push(action);
      return { ok: false, reason: 'unsafe action denied (test)' };
    });

    const read = await workspace.read('ext/secret.txt');
    assert.equal(read.isError, true);
    assert.match(read.content, /unsafe action denied/);

    const write = await workspace.write('ext/pwn.txt', 'x');
    assert.equal(write.isError, true);
    assert.match(write.content, /unsafe action denied/);
    await assert.rejects(fs.stat(path.join(outside, 'pwn.txt')), { code: 'ENOENT' });

    const edit = await workspace.edit('ext/secret.txt', 'top secret', 'pwned');
    assert.equal(edit.isError, true);
    assert.match(edit.content, /unsafe action denied/);
    assert.equal(await fs.readFile(path.join(outside, 'secret.txt'), 'utf8'), 'top secret\n');

    assert.ok(seen.length >= 3, 'every escaped access reaches the authorizer');
    for (const action of seen) {
      assert.equal(action.kind, 'external_file_op');
      assert.equal(action.path, path.join(outside, action.op === 'write' ? 'pwn.txt' : 'secret.txt'));
    }
    assert.deepEqual(seen.map(action => action.op).slice(0, 2), ['read', 'write']);
    assert.ok(seen.some(action => action.op === 'edit'));
    // Nothing escaped: the repository is unchanged and no file was written outside it.
    assert.equal(await fs.readFile(path.join(repo, 'inside.txt'), 'utf8'), 'inside\n');
    await workspace.dispose();
  } finally {
    await cleanup();
  }
});

test('a symlink into .git/ is refused even though it stays inside the repository', async () => {
  const { repo, cleanup } = await makeFixture();
  try {
    await fs.symlink(path.join(repo, '.git', 'hooks'), path.join(repo, 'hooks'));
    const workspace = new OverlayWorkspace(repo);
    assert.throws(() => workspace.resolveTarget('hooks/pre-commit'), /refusing to touch files inside \.git\/ internals/);
    const read = await workspace.read('hooks/pre-commit');
    assert.equal(read.isError, true);
    assert.match(read.content, /refusing to touch files inside \.git\/ internals/);
    const write = await workspace.write('hooks/pre-commit', '#!/bin/sh\necho pwned\n');
    assert.equal(write.isError, true);
    assert.match(write.content, /refusing to touch files inside \.git\/ internals/);
    await workspace.dispose();
  } finally {
    await cleanup();
  }
});

test('shell refuses a working directory that escapes the repository through a symlink', async () => {
  const { repo, outside, cleanup } = await makeFixture();
  try {
    await fs.symlink(outside, path.join(repo, 'ext'));
    const workspace = new OverlayWorkspace(repo);
    const seen = [];
    workspace.setAuthorizer(async (action) => {
      seen.push(action);
      return { ok: true };
    });
    const result = await workspace.shell('rm secret.txt', 'ext');
    assert.equal(result.isError, true);
    assert.match(result.content, /working directory escapes repository: ext/);
    // The refusal happens before the command (or even the authorizer) runs.
    assert.equal(await fs.readFile(path.join(outside, 'secret.txt'), 'utf8'), 'top secret\n');
    assert.equal(seen.length, 0);

    const dotted = await workspace.shell('rm secret.txt', path.join(outside, '..', path.basename(outside)));
    assert.equal(dotted.isError, true);
    assert.match(dotted.content, /working directory escapes repository/);
    assert.equal(await fs.readFile(path.join(outside, 'secret.txt'), 'utf8'), 'top secret\n');
    await workspace.dispose();
  } finally {
    await cleanup();
  }
});

test('shell refuses a working directory inside .git/', async () => {
  const { repo, cleanup } = await makeFixture();
  try {
    const workspace = new OverlayWorkspace(repo);
    const result = await workspace.shell('echo hi', '.git/hooks');
    assert.equal(result.isError, true);
    assert.match(result.content, /working directory escapes repository: \.git\/hooks/);
    await workspace.dispose();
  } finally {
    await cleanup();
  }
});

test('a read-only workspace refuses edit and write even on external paths', async () => {
  const { repo, outside, cleanup } = await makeFixture();
  try {
    const workspace = new OverlayWorkspace(repo, { readOnly: true });
    const seen = [];
    workspace.setAuthorizer(async (action) => {
      seen.push(action);
      return { ok: true };
    });
    const external = path.join(outside, 'secret.txt');
    const write = await workspace.write(external, 'pwned');
    assert.equal(write.isError, true);
    assert.match(write.content, /workspace is read-only/);
    const edit = await workspace.edit(external, 'top secret', 'pwned');
    assert.equal(edit.isError, true);
    assert.match(edit.content, /workspace is read-only/);
    assert.equal(await fs.readFile(external, 'utf8'), 'top secret\n');
    assert.equal(seen.length, 0, 'a refused mutation never reaches the authorizer');
    await workspace.dispose();
  } finally {
    await cleanup();
  }
});

test('shell can rm -rf a tracked directory in the overlay (userxattr mount)', async (t) => {
  const repo = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'flare-ws-rmrf-')));
  try {
    await fs.mkdir(path.join(repo, 'dir'), { recursive: true });
    await fs.writeFile(path.join(repo, 'dir', 'a.txt'), 'a\n');
    await fs.writeFile(path.join(repo, 'dir', 'b.txt'), 'b\n');
    await fs.writeFile(path.join(repo, 'keep.txt'), 'keep\n');
    execFileSync('git', ['init', '-q'], { cwd: repo });
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'add', '-A'], { cwd: repo });
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'init'], { cwd: repo });

    const workspace = new OverlayWorkspace(repo);
    const probe = await workspace.shell('true', '.', 30);
    if (probe.isError && /unshare|overlay|Operation not permitted|Permission denied|Invalid argument/i.test(probe.content)) {
      await workspace.dispose();
      t.skip('user-namespace overlay mounts are unavailable in this environment');
      return;
    }
    assert.equal(probe.isError, false, probe.content);

    // Deleting a directory that exists only in the lower layer makes overlayfs mark the
    // upper copy opaque (`user.overlay.opaque`). Without `userxattr` in the mount options
    // that write fails with EIO inside a user namespace.
    const removed = await workspace.shell('rm -rf dir', '.', 30);
    assert.equal(removed.isError, false, removed.content);
    const diff = await workspace.diff();
    assert.deepEqual(diff.files.map(file => [file.rel_path, file.kind]), [['dir', 'deleted']]);
    await workspace.dispose();
    // The repository itself is untouched by the overlay's removal.
    assert.equal(await fs.readFile(path.join(repo, 'dir', 'a.txt'), 'utf8'), 'a\n');
  } finally {
    await fs.rm(repo, { recursive: true, force: true });
  }
});

test('applyToRepo never writes through a repository symlink that points outside', async () => {
  const { repo, outside, cleanup } = await makeFixture();
  try {
    await fs.symlink(outside, path.join(repo, 'ext'));
    const workspace = new OverlayWorkspace(repo);
    // The overlay holds a change at `ext/secret.txt`, reached through the repository's
    // escaping link: applying it must be skipped rather than following the link outside.
    await fs.mkdir(path.join(workspace.upper, 'ext'), { recursive: true });
    await fs.writeFile(path.join(workspace.upper, 'ext', 'secret.txt'), 'from overlay\n');
    await workspace.applyToRepo();
    assert.equal(await fs.readFile(path.join(outside, 'secret.txt'), 'utf8'), 'top secret\n');
    await workspace.dispose();
  } finally {
    await cleanup();
  }
});
