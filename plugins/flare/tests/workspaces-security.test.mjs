import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { makeWorkspace, requireOverlayShell } from './support/workspaces.mjs';
import { makeRemovable } from '../src/workspaces.js';
import { mergeModifyWorkspaces } from '../src/merge.js';
import { canonicalizeExisting, writeEscapesRepo } from '../src/containment.js';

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
    const workspace = makeWorkspace(repo);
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
    const workspace = makeWorkspace(repo);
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
    const workspace = makeWorkspace(repo);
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
    const workspace = makeWorkspace(repo);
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

test('shell refuses a working directory that escapes the repository through a symlink', async (t) => {
  const { repo, outside, cleanup } = await makeFixture();
  try {
    await fs.symlink(outside, path.join(repo, 'ext'));
    const workspace = makeWorkspace(repo);
    if (!(await requireOverlayShell(t, workspace))) return;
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

test('shell refuses a working directory inside .git/', async (t) => {
  const { repo, cleanup } = await makeFixture();
  try {
    const workspace = makeWorkspace(repo);
    if (!(await requireOverlayShell(t, workspace))) return;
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
    const workspace = makeWorkspace(repo, { readOnly: true });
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

    const workspace = makeWorkspace(repo);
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
    const workspace = makeWorkspace(repo);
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

test('applyToRepo reports a blocked symlink escape as a conflict and omits it from modified_paths', async () => {
  const { repo, outside, cleanup } = await makeFixture();
  const workspace = makeWorkspace(repo);
  try {
    await fs.symlink(outside, path.join(repo, 'ext'));
    // The overlay holds a change at `ext/secret.txt`, reached through the repository's
    // escaping link: applying it must not follow the link, and must not pretend it landed.
    await fs.mkdir(path.join(workspace.upper, 'ext'), { recursive: true });
    await fs.writeFile(path.join(workspace.upper, 'ext', 'secret.txt'), 'from overlay\n');
    const applied = await workspace.applyToRepo();
    assert.equal(await fs.readFile(path.join(outside, 'secret.txt'), 'utf8'), 'top secret\n');
    // The escaping directory is the blocked path: nothing under it is walked or written.
    const blocked = applied.conflicts.find(conflict => conflict.rel === 'ext');
    assert.ok(blocked !== undefined, `expected a conflict, got ${JSON.stringify(applied.conflicts)}`);
    assert.equal(blocked.kind, 'symlink');
    assert.equal(blocked.reason, 'blocked write outside repository through symlink');
    assert.deepEqual(blocked.candidates, []);
    assert.ok(
      !applied.modified_paths.includes('ext/secret.txt'),
      `the blocked path is still reported as modified: ${JSON.stringify(applied.modified_paths)}`,
    );
    assert.ok(
      !applied.modified_paths.includes('ext'),
      `the blocked directory is still reported as modified: ${JSON.stringify(applied.modified_paths)}`,
    );
  } finally {
    await workspace.dispose();
    await cleanup();
  }
});

test('a symlinked cwd keeps absolute paths inside the overlay', async () => {
  const { repo, cleanup } = await makeFixture();
  const linkRoot = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'flare-ws-link-')));
  const link = path.join(linkRoot, 'repo');
  const workspace = makeWorkspace(repo);
  try {
    // The repository at `repo` is reached through a symlinked parent (`/link -> /real`), so
    // an absolute path built from that cwd is lexically outside `repoRoot` but names a file
    // of the repository. It must stay an overlay operation — not an external file op that
    // bypasses the overlay and writes the real repository directly.
    await fs.symlink(repo, link);
    const absolute = path.join(link, 'a.txt');
    const target = workspace.resolveTarget(absolute);
    assert.equal(target.inside, true);
    assert.equal(target.relative, 'a.txt');
    assert.equal(target.absolute, path.join(repo, 'a.txt'));

    // Reading the repository's own file through the link is an inside read too.
    const read = await workspace.read(path.join(link, 'inside.txt'));
    assert.equal(read.isError, false, read.content);
    assert.match(read.content, /inside/);

    const wrote = await workspace.write(absolute, 'via link\n');
    assert.equal(wrote.isError, false, wrote.content);
    // The write landed in the overlay: the repository has no `a.txt` until it is applied.
    await assert.rejects(fs.stat(path.join(repo, 'a.txt')), { code: 'ENOENT' });
    assert.equal(await fs.readFile(path.join(workspace.upper, 'a.txt'), 'utf8'), 'via link\n');
    const diff = await workspace.diff();
    assert.deepEqual(diff.files.map(file => [file.rel_path, file.kind]), [['a.txt', 'created']]);

    // Applying it writes the repository's own file, not a copy beside the link.
    await workspace.applyToRepo();
    assert.equal(await fs.readFile(path.join(repo, 'a.txt'), 'utf8'), 'via link\n');
  } finally {
    await workspace.dispose();
    await fs.rm(linkRoot, { recursive: true, force: true });
    await cleanup();
  }
});

test('a sibling write through another sibling\'s escaping symlink never leaves the repository', async () => {
  const { repo, outside, cleanup } = await makeFixture();
  const first = makeWorkspace(repo);
  const second = makeWorkspace(repo);
  try {
    // Sibling A drops an escaping symlink into its overlay; sibling B writes "through" it.
    await fs.symlink(outside, path.join(first.upper, 'hook'));
    const wrote = await second.write('hook/pwned.txt', 'pwned\n');
    assert.notEqual(wrote?.isError, true, JSON.stringify(wrote));

    const merged = await mergeModifyWorkspaces(repo, [first, second]);
    // Nothing was written outside the repository: the link never becomes the repository's
    // `hook`, so the descendant write lands inside the repository.
    assert.equal(await fs.stat(path.join(outside, 'pwned.txt')).then(() => true, () => false), false);
    assert.equal((await fs.stat(path.join(repo, 'hook'))).isDirectory(), true);
    assert.equal(await fs.readFile(path.join(repo, 'hook', 'pwned.txt'), 'utf8'), 'pwned\n');
    // A symlink proposal and a descendant proposal are a structural conflict (re-audit H09):
    // both sides are reported, the directory form owns the path, and the escaping link's
    // target is preserved as a candidate instead of being lost.
    const link = merged.conflicts.find(conflict => conflict.rel === 'hook');
    const descendant = merged.conflicts.find(conflict => conflict.rel === 'hook/pwned.txt');
    assert.ok(link !== undefined, `expected a "hook" conflict, got ${JSON.stringify(merged.conflicts)}`);
    assert.equal(link.kind, 'structural');
    assert.match(link.reason, /hook\/pwned\.txt needs hook to be a directory; kept the directory and preserved this symlink/);
    assert.deepEqual(link.candidates, ['hook.conflict']);
    assert.equal(await fs.readFile(path.join(repo, 'hook.conflict'), 'utf8'), outside);
    assert.ok(descendant !== undefined, `expected a "hook/pwned.txt" conflict, got ${JSON.stringify(merged.conflicts)}`);
    assert.equal(descendant.kind, 'structural');
    assert.match(descendant.reason, /sibling symlink hook cannot share this path/);
    assert.deepEqual(descendant.candidates, link.candidates);
    assert.ok(merged.modified_paths.includes('hook/pwned.txt'), JSON.stringify(merged.modified_paths));
    assert.ok(merged.modified_paths.includes('hook.conflict'), JSON.stringify(merged.modified_paths));
  } finally {
    await first.dispose();
    await second.dispose();
    await cleanup();
  }
});

test('dispose removes a workspace whose mount left a mode-000 work directory', async () => {
  const { repo, cleanup } = await makeFixture();
  try {
    const workspace = makeWorkspace(repo);
    // An overlayfs mount with `userxattr` leaves the mount's work directory at mode 000.
    // `rm -r` cannot descend into a directory it may not search, so the removal failed and
    // the workspace tree leaked in /tmp: restore the bits, then the removal succeeds.
    const workDir = path.join(workspace.root, 'run-1', 'work');
    const workWork = path.join(workDir, 'work');
    await fs.mkdir(path.join(workWork, 'sub'), { recursive: true });
    await fs.writeFile(path.join(workWork, 'sub', 'leftover'), 'x\n');
    await fs.chmod(workWork, 0o000);

    // The helper gives the unreadable directory its bits back, and every other directory
    // in the tree keeps owner read/write/search so the removal can traverse it.
    await makeRemovable(workspace.root);
    assert.equal((await fs.stat(workWork)).mode & 0o700, 0o700);
    assert.equal((await fs.stat(path.join(workWork, 'sub'))).mode & 0o700, 0o700);

    // And `dispose()` removes the tree even when a mode-000 directory is back inside it.
    await fs.chmod(workWork, 0o000);
    await workspace.dispose();
    assert.equal(await fs.stat(workspace.root).then(() => true, () => false), false);
  } finally {
    await cleanup();
  }
});

test('a write whose destination is a directory is refused up front', async () => {
  const { repo, cleanup } = await makeFixture();
  try {
    await fs.mkdir(path.join(repo, 'notes'), { recursive: true });
    const workspace = makeWorkspace(repo);

    // The repository's own directory is the effective entry: the write is refused here,
    // where the worker can read it, instead of failing later with EISDIR at apply time.
    const overRepoDir = await workspace.write('notes', 'not a directory\n');
    assert.equal(overRepoDir.isError, true);
    assert.match(overRepoDir.content, /notes is a directory/);
    // Nothing was copied up for the refused write, and the repository's directory is intact.
    assert.equal(await fs.stat(path.join(workspace.upper, 'notes')).then(() => true, () => false), false);
    assert.equal((await fs.stat(path.join(repo, 'notes'))).isDirectory(), true);

    // A directory that exists only in the overlay (created by the worker) is refused too.
    await fs.mkdir(path.join(workspace.upper, 'built', 'inner'), { recursive: true });
    const overOverlayDir = await workspace.write('built', 'x\n');
    assert.equal(overOverlayDir.isError, true);
    assert.match(overOverlayDir.content, /built is a directory/);

    // A plain file — including one inside that directory — still writes.
    const inner = await workspace.write('built/inner/ok.txt', 'fine\n');
    assert.equal(inner.isError, false, inner.content);
    const fresh = await workspace.write('fresh.txt', 'hello\n');
    assert.equal(fresh.isError, false, fresh.content);
    await workspace.dispose();
  } finally {
    await cleanup();
  }
});

test('a file replaced by a directory applies and merges without EEXIST', async () => {
  const { repo, cleanup } = await makeFixture();
  try {
    await fs.writeFile(path.join(repo, 'f2'), 'a file\n');
    // `rm f2 && mkdir f2`: the worker's overlay holds a directory where the repository has a
    // file. Applying must replace the file, not fail with EEXIST.
    const applying = makeWorkspace(repo);
    await fs.mkdir(path.join(applying.upper, 'f2'), { recursive: true });
    await fs.writeFile(path.join(applying.upper, 'f2', 'inner.txt'), 'inner\n');
    const applied = await applying.applyToRepo();
    assert.deepEqual(applied.conflicts, []);
    assert.equal((await fs.stat(path.join(repo, 'f2'))).isDirectory(), true);
    assert.equal(await fs.readFile(path.join(repo, 'f2', 'inner.txt'), 'utf8'), 'inner\n');

    // The same shape through the sibling merge.
    await fs.writeFile(path.join(repo, 'g2'), 'another file\n');
    const merging = makeWorkspace(repo);
    await fs.mkdir(path.join(merging.upper, 'g2'), { recursive: true });
    await fs.writeFile(path.join(merging.upper, 'g2', 'inner.txt'), 'merged\n');
    const merged = await mergeModifyWorkspaces(repo, [merging]);
    assert.deepEqual(merged.conflicts, []);
    assert.equal((await fs.stat(path.join(repo, 'g2'))).isDirectory(), true);
    assert.equal(await fs.readFile(path.join(repo, 'g2', 'inner.txt'), 'utf8'), 'merged\n');

    // And the reverse: a file replacing a directory (`rm -r d2 && touch d2`).
    await fs.mkdir(path.join(repo, 'd2'), { recursive: true });
    await fs.writeFile(path.join(repo, 'd2', 'old.txt'), 'old\n');
    const replacing = makeWorkspace(repo);
    await fs.writeFile(path.join(replacing.upper, 'd2'), 'now a file\n');
    // A real overlay records the directory's base and the tree it replaced when the upper
    // layer holds a leaf there (`recordUpperAncestors`); the hand-built upper records the
    // same base so the engine can verify the live subtree before replacing it (v0.6.4 H09).
    await replacing.recordBaseSnapshot('d2');
    const replaced = await replacing.applyToRepo();
    assert.deepEqual(replaced.conflicts, []);
    assert.equal((await fs.stat(path.join(repo, 'd2'))).isFile(), true);
    assert.equal(await fs.readFile(path.join(repo, 'd2'), 'utf8'), 'now a file\n');

    await applying.dispose();
    await merging.dispose();
    await replacing.dispose();
  } finally {
    await cleanup();
  }
});

test('a symlink loop has no real path: writes refuse it and apply/merge block it', async () => {
  const { repo, cleanup } = await makeFixture();
  try {
    // `a -> b -> a` in the repository: an internal loop, so the lexical path looks inside the
    // repository while no real path exists for it.
    await fs.symlink('b', path.join(repo, 'a'));
    await fs.symlink('a', path.join(repo, 'b'));

    // `canonicalizeExisting` reports that it cannot name a path for the loop (instead of
    // returning the lexical path, which would look like an inside path).
    assert.equal(canonicalizeExisting(path.join(repo, 'a')), undefined);
    assert.equal(canonicalizeExisting(path.join(repo, 'a', 'x')), undefined);
    // A self-link is a loop too; an ordinary path still resolves.
    await fs.symlink('self', path.join(repo, 'self'));
    assert.equal(canonicalizeExisting(path.join(repo, 'self')), undefined);
    assert.equal(canonicalizeExisting(path.join(repo, 'inside.txt')), path.join(repo, 'inside.txt'));

    // `writeEscapesRepo` treats an unresolvable path as escaping, so both apply paths block it.
    assert.equal(writeEscapesRepo(repo, 'a/x', true), true);
    assert.equal(writeEscapesRepo(repo, 'a/x', false), true);
    assert.equal(writeEscapesRepo(repo, 'inside.txt', true), false);

    const workspace = makeWorkspace(repo);
    // A write through the loop is refused with an actionable error instead of landing in
    // the overlay and vanishing at apply time.
    assert.throws(() => workspace.resolveTarget('a/x'), /symlink loop: a\/x/);
    const wrote = await workspace.write('a/x', 'through the loop\n');
    assert.equal(wrote.isError, true);
    assert.match(wrote.content, /symlink loop: a\/x/);
    // Nothing was created for it in the overlay or the repository.
    assert.equal(await fs.stat(path.join(workspace.upper, 'a')).then(() => true, () => false), false);
    assert.deepEqual((await workspace.changedFiles()).map(change => change.rel), []);

    // A change that reaches the apply gate anyway (as a sibling's overlay would) is blocked
    // there: no disk is touched and a symlink conflict is reported.
    const sibling = makeWorkspace(repo);
    await fs.writeFile(path.join(sibling.upper, 'a'), 'not a link\n');
    const applied = await sibling.applyToRepo();
    assert.deepEqual(applied.modified_paths, []);
    assert.equal(applied.conflicts.length, 1);
    assert.equal(applied.conflicts[0].rel, 'a');
    assert.equal(applied.conflicts[0].kind, 'symlink');
    assert.equal(await fs.readlink(path.join(repo, 'a')), 'b');

    // The sibling merge blocks a path *through* the loop the same way: a change at `a/x`
    // whose parent walks the loop is never written and is reported as a symlink conflict.
    const throughLoop = makeWorkspace(repo);
    await fs.mkdir(path.join(throughLoop.upper, 'a'), { recursive: true });
    await fs.writeFile(path.join(throughLoop.upper, 'a', 'x'), 'through the loop\n');
    const merged = await mergeModifyWorkspaces(repo, [throughLoop]);
    assert.deepEqual(merged.modified_paths, []);
    assert.equal(merged.conflicts.length, 1);
    assert.equal(merged.conflicts[0].rel, 'a/x');
    assert.equal(merged.conflicts[0].kind, 'symlink');
    assert.equal(merged.conflicts[0].reason, 'blocked write outside repository through symlink');
    assert.equal(await fs.readlink(path.join(repo, 'a')), 'b');
    await throughLoop.dispose();

    await workspace.dispose();
    await sibling.dispose();
  } finally {
    await cleanup();
  }
});

test('a file replacing a repository directory is a change and merges into a file', async () => {
  const { repo, cleanup } = await makeFixture();
  try {
    // `rm -rf zdir && echo z > zdir`: the repository holds a directory where the worker's
    // overlay now holds a plain file.
    await fs.mkdir(path.join(repo, 'zdir'), { recursive: true });
    await fs.writeFile(path.join(repo, 'zdir', 'old.txt'), 'old\n');

    const workspace = makeWorkspace(repo);
    await fs.writeFile(path.join(workspace.upper, 'zdir'), 'z\n');
    await workspace.recordBaseSnapshot('zdir');

    // Previously neither changedFiles branch matched (a file over a directory is not a
    // file-over-file edit), so the replacement was invisible to diff() and to the merge.
    const changes = await workspace.changedFiles();
    assert.deepEqual(
      changes.map(change => [change.rel, change.kind]),
      [['zdir', 'modified']],
    );
    const diff = await workspace.diff();
    assert.deepEqual(diff.files.map(file => [file.rel_path, file.kind]), [['zdir', 'modified']]);
    assert.match(diff.files[0].diff, /\+z/);

    const merged = await mergeModifyWorkspaces(repo, [workspace]);
    assert.deepEqual(merged.conflicts, []);
    assert.deepEqual(merged.modified_paths, ['zdir']);
    assert.equal((await fs.stat(path.join(repo, 'zdir'))).isFile(), true);
    assert.equal(await fs.readFile(path.join(repo, 'zdir'), 'utf8'), 'z\n');
    await workspace.dispose();

    // The same replacement through a direct apply, from a fresh repository.
    await fs.rm(path.join(repo, 'zdir'), { recursive: true, force: true });
    await fs.mkdir(path.join(repo, 'zdir'), { recursive: true });
    await fs.writeFile(path.join(repo, 'zdir', 'old.txt'), 'old\n');
    const applying = makeWorkspace(repo);
    await fs.writeFile(path.join(applying.upper, 'zdir'), 'applied\n');
    await applying.recordBaseSnapshot('zdir');
    const applied = await applying.applyToRepo();
    assert.deepEqual(applied.conflicts, []);
    assert.deepEqual(applied.modified_paths, ['zdir']);
    assert.equal((await fs.stat(path.join(repo, 'zdir'))).isFile(), true);
    assert.equal(await fs.readFile(path.join(repo, 'zdir'), 'utf8'), 'applied\n');
    await applying.dispose();
  } finally {
    await cleanup();
  }
});

test('changedFiles never runs a repository-configured core.fsmonitor command', async () => {
  // A repository's `.git/config` can name any command in `core.fsmonitor`, and git runs it
  // whenever it reads the index — including the `git check-ignore` that `changedFiles()`
  // uses to filter ignored overlay files. A `.git/config` written by an agent or an external
  // tool would therefore execute its code on the very first diff, whether or not the
  // repository was cloned whole.
  const repo = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'flare-ws-fsmonitor-')));
  const bin = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'flare-ws-fsmonitor-bin-')));
  try {
    execFileSync('git', ['init', '-q'], { cwd: repo });
    await fs.writeFile(path.join(repo, '.gitignore'), 'ignored.txt\n');
    await fs.writeFile(path.join(repo, 'tracked.txt'), 'tracked\n');
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'add', '-A'], { cwd: repo });
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'init'], { cwd: repo });

    const marker = path.join(bin, 'ran');
    const hook = path.join(bin, 'fsmonitor.sh');
    const quotedMarker = `'${marker.replace(/'/g, "'\\''")}'`;
    await fs.writeFile(hook, `#!/bin/sh\necho ran >> ${quotedMarker}\necho "version 2"\n`);
    await fs.chmod(hook, 0o755);
    execFileSync('git', ['config', 'core.fsmonitor', hook], { cwd: repo });

    // Control: an ordinary `git check-ignore` in this repository does run the hook, so the
    // assertion below is about the neutralisation and not about a hook git never calls.
    execFileSync('git', ['check-ignore', '--stdin'], { cwd: repo, input: 'ignored.txt\n' });
    assert.equal(await fs.readFile(marker, 'utf8').then(text => text.includes('ran'), () => false), true);
    await fs.rm(marker, { force: true });

    const workspace = makeWorkspace(repo);
    await fs.writeFile(path.join(workspace.upper, 'added.txt'), 'new\n');
    // An ignored file in the overlay makes `changedFiles()` ask git about it, which is
    // exactly the call that used to run the repository's fsmonitor command.
    await fs.writeFile(path.join(workspace.upper, 'ignored.txt'), 'ignored\n');
    const changes = await workspace.changedFiles();
    assert.deepEqual(changes.map(change => change.rel), ['added.txt']);
    assert.equal(await fs.stat(marker).then(() => true, () => false), false, 'the fsmonitor hook ran');

    // The same holds when the host process carries `GIT_CONFIG_PARAMETERS` pointing at the
    // hook: `GIT_CONFIG*` is scrubbed from the child's environment as well.
    const previous = process.env.GIT_CONFIG_PARAMETERS;
    process.env.GIT_CONFIG_PARAMETERS = `'core.fsmonitor=${hook}'`;
    try {
      const again = await workspace.changedFiles();
      assert.deepEqual(again.map(change => change.rel), ['added.txt']);
      assert.equal(await fs.stat(marker).then(() => true, () => false), false, 'the fsmonitor hook ran via GIT_CONFIG_PARAMETERS');
    } finally {
      if (previous === undefined) delete process.env.GIT_CONFIG_PARAMETERS;
      else process.env.GIT_CONFIG_PARAMETERS = previous;
    }
    await workspace.dispose();
  } finally {
    await fs.rm(repo, { recursive: true, force: true });
    await fs.rm(bin, { recursive: true, force: true });
  }
});

test('a linked worktree gitdir is bind-mounted read-only inside the overlay shell (v0.6.4 H06)', async (t) => {
  const main = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'flare-ws-wt-main-')));
  const linkedParent = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'flare-ws-wt-linked-')));
  const linked = path.join(linkedParent, 'wt');
  const git = (cwd, args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd, encoding: 'utf8' });
  try {
    await fs.writeFile(path.join(main, 'a'), 'old\n');
    git(main, ['init', '-q']);
    git(main, ['add', '-A']);
    git(main, ['commit', '-qm', 'init']);
    git(main, ['worktree', 'add', '--detach', '-q', linked, 'HEAD']);

    // The linked worktree's own gitdir (with its index) lives outside the checkout root.
    const gitDirFile = await fs.readFile(path.join(linked, '.git'), 'utf8');
    const gitDir = path.resolve(linked, /^gitdir:\s*(.+)$/m.exec(gitDirFile)[1].trim());
    const indexPath = path.join(gitDir, 'index');
    const indexBefore = await fs.readFile(indexPath);

    for (const readOnly of [false, true]) {
      const workspace = makeWorkspace(linked, { readOnly });
      if (!(await requireOverlayShell(t, workspace))) return;

      // Read-only git commands still work against the read-only metadata.
      const status = await workspace.shell('git rev-parse --abbrev-ref HEAD && git show :a', '.', 30);
      assert.equal(status.isError, false, `readOnly=${readOnly}: read-only git commands must work: ${status.content}`);
      assert.match(status.content, /old/);

      // Staging writes the linked worktree index: it must fail on the read-only metadata.
      const staged = await workspace.shell('echo A > a && git add a', '.', 30);
      assert.equal(staged.isError, true, `readOnly=${readOnly}: staging must fail (${staged.content})`);
      assert.deepEqual(await fs.readFile(indexPath), indexBefore,
        `readOnly=${readOnly}: the live linked worktree index is untouched`);
      await workspace.dispose();
    }

    assert.deepEqual(await fs.readFile(indexPath), indexBefore, 'the live linked worktree index stays untouched after disposal');
    assert.equal(git(linked, ['show', ':a']), 'old\n', 'the staged blob in the linked worktree is still the committed one');
    assert.equal(await fs.readFile(path.join(linked, 'a'), 'utf8'), 'old\n', 'the linked worktree file is untouched');
  } finally {
    await fs.rm(main, { recursive: true, force: true });
    await fs.rm(linkedParent, { recursive: true, force: true });
  }
});

test('a diverged branch keeps the user commit and saves the worker commit to a recovery ref (v0.6.4 H07)', async (t) => {
  const repo = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'flare-ws-refs-')));
  const git = (cwd, args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd, encoding: 'utf8' });
  try {
    await fs.writeFile(path.join(repo, 'a'), 'a=old\n');
    await fs.writeFile(path.join(repo, 'b'), 'b=old\n');
    git(repo, ['init', '-q']);
    git(repo, ['add', '-A']);
    git(repo, ['commit', '-qm', 'init']);
    const branch = git(repo, ['rev-parse', '--abbrev-ref', 'HEAD']).trim();
    const workspace = makeWorkspace(repo);
    if (!(await requireOverlayShell(t, workspace))) return;

    const worker = await workspace.shell(
      'echo a-new > a && git add a && git -c user.name=w -c user.email=w@w commit -qm worker && echo "OID:$(git rev-parse HEAD)"',
      '.', 30,
    );
    assert.equal(worker.isError, false, worker.content);
    const workerOid = /OID:([0-9a-f]{40})/.exec(worker.content)?.[1];
    assert.ok(workerOid !== undefined, `worker commit id captured: ${worker.content}`);

    // The user commits on the same branch while the worker ran, and leaves an unstaged draft.
    await fs.writeFile(path.join(repo, 'b'), 'b=user\n');
    git(repo, ['commit', '-qam', 'user work']);
    const userTip = git(repo, ['rev-parse', 'HEAD']).trim();
    await fs.writeFile(path.join(repo, 'draft.txt'), 'draft\n');

    const applied = await workspace.applyToRepo();
    assert.equal(git(repo, ['rev-parse', 'HEAD']).trim(), userTip, 'the user commit tip is never overwritten');
    assert.match(git(repo, ['reflog']), /user work/, 'the user reflog is kept');
    const conflict = applied.conflicts.find(entry => entry.rel === `.git/refs/heads/${branch}`);
    assert.ok(conflict !== undefined, `a structural conflict names the diverged ref: ${JSON.stringify(applied.conflicts)}`);
    assert.equal(conflict.kind, 'structural');
    const recovery = conflict.candidates.find(candidate => candidate.startsWith('refs/flare-conflicts/'))
      ?? /refs\/flare-conflicts\/\S+/.exec(conflict.reason)?.[0];
    assert.ok(recovery !== undefined, `the recovery ref is reported: ${conflict.reason}`);
    assert.match(conflict.reason, new RegExp(`${branch}`), 'the conflict names the diverged ref');
    assert.equal(git(repo, ['rev-parse', recovery]).trim(), workerOid, 'the worker commit is reachable via the recovery ref');
  } finally {
    await fs.rm(repo, { recursive: true, force: true });
  }
});

test('a worker commit advances the branch and appends to the reflog when the branch did not move (v0.6.4 H07)', async (t) => {
  const repo = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'flare-ws-refs-ok-')));
  const git = (cwd, args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd, encoding: 'utf8' });
  try {
    await fs.writeFile(path.join(repo, 'a'), 'a=old\n');
    git(repo, ['init', '-q']);
    git(repo, ['add', '-A']);
    git(repo, ['commit', '-qm', 'init']);
    const workspace = makeWorkspace(repo);
    if (!(await requireOverlayShell(t, workspace))) return;

    const worker = await workspace.shell(
      'echo a-new > a && git add a && git -c user.name=w -c user.email=w@w commit -qm worker && echo "OID:$(git rev-parse HEAD)"',
      '.', 30,
    );
    assert.equal(worker.isError, false, worker.content);
    const workerOid = /OID:([0-9a-f]{40})/.exec(worker.content)?.[1];
    assert.ok(workerOid !== undefined, `worker commit id captured: ${worker.content}`);

    const applied = await workspace.applyToRepo();
    assert.deepEqual(
      applied.conflicts.filter(entry => entry.rel.startsWith('.git/refs/')),
      [],
      'a non-diverged branch advances with no ref conflict',
    );
    assert.equal(git(repo, ['rev-parse', 'HEAD']).trim(), workerOid, 'the branch tip is the worker commit');
    const reflog = git(repo, ['reflog']);
    assert.match(reflog, /init/, 'the prior reflog entry is preserved');
    assert.match(reflog, /flare worker apply/, 'Git appends the new reflog entry');
    assert.equal(await fs.readFile(path.join(repo, 'a'), 'utf8'), 'a-new\n', 'the committed file content lands');
  } finally {
    await fs.rm(repo, { recursive: true, force: true });
  }
});

/**
 * A repository with `a` and `b` committed, plus the `git` runner the git-index tests use.
 * @param {string} repo
 */
async function initIndexRepo(repo) {
  const git = (cwd, args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd, encoding: 'utf8' });
  await fs.writeFile(path.join(repo, 'a'), 'old a\n');
  await fs.writeFile(path.join(repo, 'b'), 'old b\n');
  git(repo, ['init', '-q']);
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-qm', 'init']);
  return git;
}

/**
 * Stage the worker's `a` into the workspace's own copy of the git index, the way a worker's
 * `git add a` inside its overlay leaves it in the upper layer.
 * @param {string} repo
 * @param {any} workspace
 */
async function stageOverlayIndex(repo, workspace) {
  const workerIndex = path.join(workspace.upper, '.git', 'index');
  await fs.mkdir(path.dirname(workerIndex), { recursive: true });
  await fs.copyFile(path.join(repo, '.git', 'index'), workerIndex);
  await fs.writeFile(path.join(workspace.upper, 'a'), 'worker a\n');
  execFileSync('git', ['--git-dir', path.join(repo, '.git'), '--work-tree', workspace.upper, 'add', 'a'], {
    cwd: repo,
    env: { ...process.env, GIT_INDEX_FILE: workerIndex },
  });
  return workerIndex;
}

/** Whether a path exists (lstat, so a dangling symlink still counts). */
async function pathExists(target) {
  try {
    await fs.lstat(target);
    return true;
  } catch {
    return false;
  }
}

test('applyToRepo respects a .git/index.lock held by another git process (v0.6.4 H08)', async () => {
  const repo = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'flare-ws-idx-lock-')));
  try {
    await initIndexRepo(repo);
    const workspace = makeWorkspace(repo);
    const workerIndex = await stageOverlayIndex(repo, workspace);
    const indexDest = path.join(repo, '.git', 'index');
    const lockPath = path.join(repo, '.git', 'index.lock');
    const liveBefore = await fs.readFile(indexDest);
    await fs.writeFile(lockPath, 'foreign-lock');

    const applied = await workspace.applyToRepo();

    assert.deepEqual(await fs.readFile(indexDest), liveBefore, 'the live index is untouched while the lock is held');
    assert.equal(await fs.readFile(lockPath, 'utf8'), 'foreign-lock', 'the foreign lock is never removed or rewritten');
    const conflict = applied.conflicts.find(entry => entry.rel === '.git/index');
    assert.ok(conflict !== undefined, `a staging conflict is reported: ${JSON.stringify(applied.conflicts)}`);
    assert.equal(conflict.kind, 'structural');
    assert.match(conflict.reason, /\.git\/index\.lock is held by another git process/);
    assert.deepEqual(conflict.candidates, ['.git/index.conflict']);
    assert.deepEqual(
      await fs.readFile(path.join(repo, '.git', 'index.conflict')),
      await fs.readFile(workerIndex),
      "the worker's staged index is preserved as the conflict candidate",
    );
  } finally {
    await fs.rm(repo, { recursive: true, force: true });
  }
});

test('a clean staged index lands through .git/index.lock and leaves no lock behind (v0.6.4 H08)', async () => {
  const repo = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'flare-ws-idx-clean-')));
  try {
    const git = await initIndexRepo(repo);
    const workspace = makeWorkspace(repo);
    await stageOverlayIndex(repo, workspace);

    const applied = await workspace.applyToRepo();

    assert.equal(git(repo, ['show', ':a']), 'worker a\n', 'the staged blob lands through the lock rename');
    assert.equal(applied.conflicts.some(entry => entry.rel === '.git/index'), false);
    assert.equal(await pathExists(path.join(repo, '.git', 'index.lock')), false, 'no stray lock file is left behind');
    assert.equal(await pathExists(path.join(repo, '.git', 'index.conflict')), false, 'no candidate is written on a clean apply');
  } finally {
    await fs.rm(repo, { recursive: true, force: true });
  }
});

test('a concurrent staging is detected under the lock and the live index stays intact (v0.6.4 H08)', async () => {
  const repo = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'flare-ws-idx-race-')));
  try {
    const git = await initIndexRepo(repo);
    const workspace = makeWorkspace(repo);
    const workerIndex = await stageOverlayIndex(repo, workspace);

    // The user stages `b` in the live repository while the worker is still running, then
    // keeps editing `b` unstaged.
    await fs.writeFile(path.join(repo, 'b'), 'staged only\n');
    git(repo, ['add', 'b']);
    await fs.writeFile(path.join(repo, 'b'), 'later draft\n');
    const liveBefore = await fs.readFile(path.join(repo, '.git', 'index'));

    const applied = await workspace.applyToRepo();

    assert.deepEqual(await fs.readFile(path.join(repo, '.git', 'index')), liveBefore, 'the live index is preserved byte for byte');
    assert.equal(git(repo, ['show', ':b']), 'staged only\n', 'the user staging survives');
    assert.equal(await pathExists(path.join(repo, '.git', 'index.lock')), false, 'no stray lock file is left behind');
    const conflict = applied.conflicts.find(entry => entry.rel === '.git/index');
    assert.ok(conflict !== undefined, JSON.stringify(applied.conflicts));
    assert.deepEqual(conflict.candidates, ['.git/index.conflict']);
    assert.deepEqual(
      await fs.readFile(path.join(repo, '.git', 'index.conflict')),
      await fs.readFile(workerIndex),
      "the worker's index is preserved as the candidate",
    );
  } finally {
    await fs.rm(repo, { recursive: true, force: true });
  }
});

test('an exhausted .git/index.conflict.1..100 falls back to a unique random candidate (v0.6.4 L03)', async () => {
  const repo = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'flare-ws-idx-suffix-')));
  try {
    const git = await initIndexRepo(repo);
    const workspace = makeWorkspace(repo);
    const workerIndex = await stageOverlayIndex(repo, workspace);
    await fs.writeFile(path.join(repo, 'b'), 'staged only\n');
    git(repo, ['add', 'b']);
    await fs.writeFile(path.join(repo, '.git', 'index.conflict'), 'taken\n');
    for (let attempt = 1; attempt <= 100; attempt += 1) {
      await fs.writeFile(path.join(repo, '.git', `index.conflict.${attempt}`), 'taken\n');
    }

    const applied = await workspace.applyToRepo();

    const conflict = applied.conflicts.find(entry => entry.rel === '.git/index');
    assert.ok(conflict !== undefined, JSON.stringify(applied.conflicts));
    assert.equal(conflict.candidates.length, 1, 'the worker index is preserved under a unique candidate');
    assert.match(conflict.candidates[0], /^\.git\/index\.conflict\.[0-9a-f]{12}$/);
    assert.deepEqual(
      await fs.readFile(path.join(repo, conflict.candidates[0])),
      await fs.readFile(workerIndex),
      'the unique candidate carries the worker index bytes',
    );
    assert.equal(await fs.readFile(path.join(repo, '.git', 'index.conflict'), 'utf8'), 'taken\n', 'numbered slots stay untouched');
  } finally {
    await fs.rm(repo, { recursive: true, force: true });
  }
});

test('applyToRepo reports unpreserved when a conflicted index cannot be preserved (v0.6.4 L03)', async () => {
  const repo = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'flare-ws-idx-unpreserved-')));
  const realWriteFile = fs.writeFile;
  try {
    const git = await initIndexRepo(repo);
    const workspace = makeWorkspace(repo);
    await stageOverlayIndex(repo, workspace);
    await fs.writeFile(path.join(repo, 'b'), 'staged only\n');
    git(repo, ['add', 'b']);
    const liveBefore = await fs.readFile(path.join(repo, '.git', 'index'));

    // Every candidate write fails (as a full disk would): nothing can preserve the worker index.
    fs.writeFile = async (target, data, options) => {
      if (String(target).includes('index.conflict')) {
        throw Object.assign(new Error('no space left on device'), { code: 'ENOSPC' });
      }
      return realWriteFile.call(fs, target, data, options);
    };
    let applied;
    try {
      applied = await workspace.applyToRepo();
    } finally {
      fs.writeFile = realWriteFile;
    }

    assert.equal(applied.unpreserved, true, 'unpreserved is propagated so the overlay is retained');
    assert.deepEqual(await fs.readFile(path.join(repo, '.git', 'index')), liveBefore, 'the live index is untouched');
    const conflict = applied.conflicts.find(entry => entry.rel === '.git/index');
    assert.ok(conflict !== undefined, JSON.stringify(applied.conflicts));
    assert.deepEqual(conflict.candidates, [], 'no candidate could be written');
    assert.equal(await pathExists(path.join(repo, '.git', 'index.lock')), false, 'no stray lock file is left behind');
  } finally {
    fs.writeFile = realWriteFile;
    await fs.rm(repo, { recursive: true, force: true });
  }
});

test('index conflict cleanup never unlinks a foreign lock acquired during candidate preservation (v0.6.5 N04)', async () => {
  const repo = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'flare-ws-idx-n04-')));
  try {
    const git = await initIndexRepo(repo);
    const workspace = makeWorkspace(repo);
    const workerIndex = await stageOverlayIndex(repo, workspace);
    const lockPath = path.join(repo, '.git', 'index.lock');
    // The user stages `b` while the worker runs: the apply takes the conflict branch.
    await fs.writeFile(path.join(repo, 'b'), 'staged only\n');
    git(repo, ['add', 'b']);
    const liveBefore = await fs.readFile(path.join(repo, '.git', 'index'));

    // Between the conflict's own lock release and the candidate write, another Git writer
    // acquires `.git/index.lock`: the `finally` cleanup must not unlink it.
    const original = workspace.preserveIndexCandidate.bind(workspace);
    let foreignLockWritten = false;
    workspace.preserveIndexCandidate = async (workerBytes) => {
      await fs.writeFile(lockPath, 'foreign-lock', { flag: 'wx', mode: 0o600 });
      foreignLockWritten = true;
      return original(workerBytes);
    };

    const applied = await workspace.applyToRepo();

    assert.equal(foreignLockWritten, true, 'the foreign lock was planted during candidate preservation');
    assert.equal(await fs.readFile(lockPath, 'utf8'), 'foreign-lock',
      'the later writer\'s lock is still there with its exact bytes');
    assert.deepEqual(await fs.readFile(path.join(repo, '.git', 'index')), liveBefore,
      'the live index is untouched');
    const conflict = applied.conflicts.find(entry => entry.rel === '.git/index');
    assert.ok(conflict !== undefined, JSON.stringify(applied.conflicts));
    assert.deepEqual(
      await fs.readFile(path.join(repo, '.git', 'index.conflict')),
      await fs.readFile(workerIndex),
      'the worker index is still preserved as the candidate',
    );
  } finally {
    await fs.rm(repo, { recursive: true, force: true });
  }
});

test('a detached worker HEAD commit is pinned to a recovery ref on a HEAD conflict (v0.6.5 N17)', async (t) => {
  const repo = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'flare-ws-head-n17-')));
  const git = (cwd, args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd, encoding: 'utf8' });
  try {
    await fs.writeFile(path.join(repo, 'a'), 'a=old\n');
    await fs.writeFile(path.join(repo, 'b'), 'b=old\n');
    git(repo, ['init', '-q']);
    git(repo, ['add', '-A']);
    git(repo, ['commit', '-qm', 'init']);
    git(repo, ['checkout', '--detach', '-q']);
    const baseOid = git(repo, ['rev-parse', 'HEAD']).trim();

    const workspace = makeWorkspace(repo);
    if (!(await requireOverlayShell(t, workspace))) return;

    const worker = await workspace.shell(
      'echo a-new > a && git add a && git -c user.name=w -c user.email=w@w commit -qm worker && echo "OID:$(git rev-parse HEAD)"',
      '.', 30,
    );
    assert.equal(worker.isError, false, worker.content);
    const workerOid = /OID:([0-9a-f]{40})/.exec(worker.content)?.[1];
    assert.ok(workerOid !== undefined, `worker commit id captured: ${worker.content}`);
    assert.notEqual(workerOid, baseOid);

    // The user independently commits while detached: the live HEAD moves off the base.
    await fs.writeFile(path.join(repo, 'b'), 'b=user\n');
    git(repo, ['commit', '-qam', 'user work']);
    const userTip = git(repo, ['rev-parse', 'HEAD']).trim();

    const applied = await workspace.applyToRepo();
    assert.equal(git(repo, ['rev-parse', 'HEAD']).trim(), userTip, 'the live user commit HEAD is kept');
    const conflict = applied.conflicts.find(entry => entry.rel === '.git/HEAD');
    assert.ok(conflict !== undefined, `a structural conflict names .git/HEAD: ${JSON.stringify(applied.conflicts)}`);
    assert.equal(conflict.kind, 'structural');
    const recovery = conflict.candidates.find(candidate => candidate.startsWith('refs/flare-conflicts/'))
      ?? /refs\/flare-conflicts\/\S+/.exec(conflict.reason)?.[0];
    assert.ok(recovery !== undefined, `the recovery ref is reported: ${conflict.reason}`);
    assert.equal(git(repo, ['rev-parse', recovery]).trim(), workerOid,
      'the worker detached commit is reachable through the recovery ref');

    await workspace.dispose();
    const fsck = execFileSync('git', ['fsck', '--unreachable', '--no-reflogs'], { cwd: repo, encoding: 'utf8' });
    assert.equal(fsck.includes(workerOid), false, `the worker commit must not be unreachable after disposal: ${fsck}`);
  } finally {
    await fs.rm(repo, { recursive: true, force: true });
  }
});

test('a worker branch switch never displaces a concurrent user checkout (v0.6.5 N05)', async (t) => {
  const repo = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'flare-ws-head-switch-')));
  const git = (cwd, args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd, encoding: 'utf8' });
  try {
    await fs.writeFile(path.join(repo, 'a'), 'a=old\n');
    git(repo, ['init', '-q']);
    git(repo, ['add', '-A']);
    git(repo, ['commit', '-qm', 'init']);
    const baseBranch = git(repo, ['rev-parse', '--abbrev-ref', 'HEAD']).trim();

    const workspace = makeWorkspace(repo);
    if (!(await requireOverlayShell(t, workspace))) return;

    // The worker switches to its own branch and commits there; its upper layer carries
    // `.git/HEAD` = `ref: refs/heads/work` and the new branch ref.
    const worker = await workspace.shell(
      'git checkout -q -b work && echo a-new > a && git add a && git -c user.name=w -c user.email=w@w commit -qm worker && echo "OID:$(git rev-parse HEAD)"',
      '.', 30,
    );
    assert.equal(worker.isError, false, worker.content);

    // The user checks out another branch at the same base: the live HEAD text differs from
    // the baseline, so applying the worker's HEAD must conflict instead of switching.
    git(repo, ['checkout', '-q', '-b', 'user']);
    const userTip = git(repo, ['rev-parse', 'HEAD']).trim();

    const applied = await workspace.applyToRepo();
    assert.equal(git(repo, ['symbolic-ref', '--short', 'HEAD']).trim(), 'user', 'the live HEAD stays on the user branch');
    assert.equal(git(repo, ['rev-parse', 'HEAD']).trim(), userTip, 'the live commit is unchanged');
    const conflict = applied.conflicts.find(entry => entry.rel === '.git/HEAD');
    assert.ok(conflict !== undefined, `a structural conflict names .git/HEAD: ${JSON.stringify(applied.conflicts)}`);
    assert.equal(conflict.kind, 'structural');
    assert.match(conflict.reason, /HEAD moved after this worker opened/);
    assert.notEqual(baseBranch, 'user');
  } finally {
    await fs.rm(repo, { recursive: true, force: true });
  }
});

test('a concurrent empty commit on the baseline branch conflicts with a worker HEAD change (v0.6.5 N05)', async (t) => {
  const repo = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'flare-ws-head-branchmove-')));
  const git = (cwd, args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd, encoding: 'utf8' });
  try {
    await fs.writeFile(path.join(repo, 'a'), 'a=old\n');
    git(repo, ['init', '-q']);
    git(repo, ['add', '-A']);
    git(repo, ['commit', '-qm', 'init']);
    const branch = git(repo, ['rev-parse', '--abbrev-ref', 'HEAD']).trim();
    const baseOid = git(repo, ['rev-parse', 'HEAD']).trim();

    const workspace = makeWorkspace(repo);
    if (!(await requireOverlayShell(t, workspace))) return;

    // Worker detaches HEAD and commits `a`: `.git/HEAD` becomes a raw OID and no branch ref
    // moves, so the collected ref set carries no signal about the user's own branch.
    const worker = await workspace.shell(
      'git checkout -q --detach && echo a-new > a && git add a && git -c user.name=w -c user.email=w@w commit -qm worker && echo "OID:$(git rev-parse HEAD)"',
      '.', 30,
    );
    assert.equal(worker.isError, false, worker.content);
    const workerOid = /OID:([0-9a-f]{40})/.exec(worker.content)?.[1];
    assert.ok(workerOid !== undefined, `worker commit id captured: ${worker.content}`);
    assert.notEqual(workerOid, baseOid);

    // The user makes an EMPTY commit on the same branch: `.git/HEAD` text is still
    // `ref: <branch>`, so only the baseline branch-tip comparison can see the move.
    git(repo, ['commit', '--allow-empty', '-qm', 'user empty']);
    const userTip = git(repo, ['rev-parse', 'HEAD']).trim();
    assert.notEqual(userTip, baseOid);

    const applied = await workspace.applyToRepo();
    assert.equal(git(repo, ['symbolic-ref', '--short', 'HEAD']).trim(), branch, 'HEAD stays on the user branch');
    assert.equal(git(repo, ['rev-parse', 'HEAD']).trim(), userTip, 'the user empty commit is kept');
    const conflict = applied.conflicts.find(entry => entry.rel === '.git/HEAD');
    assert.ok(conflict !== undefined, `a structural conflict names .git/HEAD: ${JSON.stringify(applied.conflicts)}`);
    assert.equal(conflict.kind, 'structural');
    assert.match(conflict.reason, new RegExp(`refs/heads/${branch} moved after this worker opened`));
    const recovery = conflict.candidates.find(candidate => candidate.startsWith('refs/flare-conflicts/'));
    assert.ok(recovery !== undefined, `the detached worker commit is pinned: ${JSON.stringify(conflict)}`);
    assert.equal(git(repo, ['rev-parse', recovery]).trim(), workerOid, 'the recovery ref names the worker commit');
    assert.equal(applied.unpreserved, undefined, 'a successful pin leaves nothing unpreserved');
  } finally {
    await fs.rm(repo, { recursive: true, force: true });
  }
});

test('a held .git/HEAD.lock keeps the live HEAD untouched and pins the worker commit (v0.6.5 N05)', async (t) => {
  const repo = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'flare-ws-head-lock-')));
  const git = (cwd, args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd, encoding: 'utf8' });
  try {
    await fs.writeFile(path.join(repo, 'a'), 'a=old\n');
    git(repo, ['init', '-q']);
    git(repo, ['add', '-A']);
    git(repo, ['commit', '-qm', 'init']);
    git(repo, ['checkout', '-q', '--detach']);
    const baseOid = git(repo, ['rev-parse', 'HEAD']).trim();
    const headBefore = (await fs.readFile(path.join(repo, '.git', 'HEAD'), 'utf8')).trim();

    const workspace = makeWorkspace(repo);
    if (!(await requireOverlayShell(t, workspace))) return;

    const worker = await workspace.shell(
      'echo a-new > a && git add a && git -c user.name=w -c user.email=w@w commit -qm worker && echo "OID:$(git rev-parse HEAD)"',
      '.', 30,
    );
    assert.equal(worker.isError, false, worker.content);
    const workerOid = /OID:([0-9a-f]{40})/.exec(worker.content)?.[1];
    assert.ok(workerOid !== undefined, `worker commit id captured: ${worker.content}`);
    assert.notEqual(workerOid, baseOid);

    // Another Git process holds `.git/HEAD.lock`: neither HEAD nor the foreign lock may be
    // touched, and the worker's detached commit must still be pinned.
    const headLockPath = path.join(repo, '.git', 'HEAD.lock');
    await fs.writeFile(headLockPath, 'foreign-lock', { flag: 'wx', mode: 0o600 });

    const applied = await workspace.applyToRepo();
    assert.equal(await fs.readFile(headLockPath, 'utf8'), 'foreign-lock', 'the foreign HEAD lock is untouched');
    assert.equal((await fs.readFile(path.join(repo, '.git', 'HEAD'), 'utf8')).trim(), headBefore, 'the live HEAD is untouched');
    assert.equal(git(repo, ['rev-parse', 'HEAD']).trim(), baseOid, 'the live commit stays at the base');
    const conflict = applied.conflicts.find(entry => entry.rel === '.git/HEAD');
    assert.ok(conflict !== undefined, `a structural conflict names .git/HEAD: ${JSON.stringify(applied.conflicts)}`);
    assert.match(conflict.reason, /\.git\/HEAD\.lock is held by another git process/);
    const recovery = conflict.candidates.find(candidate => candidate.startsWith('refs/flare-conflicts/'));
    assert.ok(recovery !== undefined, `the detached worker commit is pinned: ${JSON.stringify(conflict)}`);
    assert.equal(git(repo, ['rev-parse', recovery]).trim(), workerOid, 'the recovery ref names the worker commit');
  } finally {
    await fs.rm(repo, { recursive: true, force: true });
  }
});

test('an uncontested worker branch switch and detached commit apply through the HEAD lock (v0.6.5 N05)', async (t) => {
  const git = (cwd, args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd, encoding: 'utf8' });
  // Branch switch: HEAD moves to the worker's new branch through the HEAD lock.
  const switched = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'flare-ws-head-ok-branch-')));
  // Detached advance: HEAD advances to the worker's commit through the HEAD lock.
  const detached = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'flare-ws-head-ok-detached-')));
  try {
    for (const repo of [switched, detached]) {
      await fs.writeFile(path.join(repo, 'a'), 'a=old\n');
      git(repo, ['init', '-q']);
      git(repo, ['add', '-A']);
      git(repo, ['commit', '-qm', 'init']);
    }
    git(detached, ['checkout', '-q', '--detach']);
    const baseOid = git(detached, ['rev-parse', 'HEAD']).trim();

    const branchWorkspace = makeWorkspace(switched);
    if (!(await requireOverlayShell(t, branchWorkspace))) return;
    const workerBranch = await branchWorkspace.shell(
      'git checkout -q -b work && echo a-new > a && git add a && git -c user.name=w -c user.email=w@w commit -qm worker && echo "OID:$(git rev-parse HEAD)"',
      '.', 30,
    );
    assert.equal(workerBranch.isError, false, workerBranch.content);
    const branchOid = /OID:([0-9a-f]{40})/.exec(workerBranch.content)?.[1];
    const branchApplied = await branchWorkspace.applyToRepo();
    assert.deepEqual(
      branchApplied.conflicts.filter(entry => entry.rel.startsWith('.git/')),
      [],
      `an uncontested branch switch has no .git conflict: ${JSON.stringify(branchApplied.conflicts)}`,
    );
    assert.equal(git(switched, ['symbolic-ref', '--short', 'HEAD']).trim(), 'work', 'HEAD follows the worker branch');
    assert.equal(git(switched, ['rev-parse', 'HEAD']).trim(), branchOid, 'the worker branch tip is the worker commit');
    assert.equal(git(switched, ['symbolic-ref', 'HEAD']).trim(), 'refs/heads/work', 'HEAD is written in symbolic form');
    assert.equal(await pathExists(path.join(switched, '.git', 'HEAD.lock')), false, 'no stray HEAD lock is left behind');

    const detachedWorkspace = makeWorkspace(detached);
    if (!(await requireOverlayShell(t, detachedWorkspace))) return;
    const workerDetached = await detachedWorkspace.shell(
      'echo a-new > a && git add a && git -c user.name=w -c user.email=w@w commit -qm worker && echo "OID:$(git rev-parse HEAD)"',
      '.', 30,
    );
    assert.equal(workerDetached.isError, false, workerDetached.content);
    const detachedOid = /OID:([0-9a-f]{40})/.exec(workerDetached.content)?.[1];
    assert.ok(detachedOid !== undefined && detachedOid !== baseOid, `worker detached commit captured: ${workerDetached.content}`);
    const detachedApplied = await detachedWorkspace.applyToRepo();
    assert.deepEqual(
      detachedApplied.conflicts.filter(entry => entry.rel.startsWith('.git/')),
      [],
      `an uncontested detached advance has no .git conflict: ${JSON.stringify(detachedApplied.conflicts)}`,
    );
    assert.equal(git(detached, ['rev-parse', 'HEAD']).trim(), detachedOid, 'HEAD advances to the worker commit');
    assert.equal(await pathExists(path.join(detached, '.git', 'HEAD.lock')), false, 'no stray HEAD lock is left behind');
  } finally {
    await fs.rm(switched, { recursive: true, force: true });
    await fs.rm(detached, { recursive: true, force: true });
  }
});

test('a deep loose branch name is tracked in the baseline ref snapshot (v0.6.5 N28)', async (t) => {
  const repo = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'flare-ws-deep-ref-')));
  const git = (cwd, args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd, encoding: 'utf8' });
  try {
    await fs.writeFile(path.join(repo, 'a'), 'a=old\n');
    git(repo, ['init', '-q']);
    git(repo, ['add', '-A']);
    git(repo, ['commit', '-qm', 'init']);
    // Nested deeper than the old `depth > 6` walk cap: refs/heads/org/dev/team/release/0/6/4/topic.
    const deep = 'org/dev/team/release/0/6/4/topic';
    git(repo, ['branch', deep]);
    git(repo, ['checkout', '-q', deep]);
    const baseOid = git(repo, ['rev-parse', 'HEAD']).trim();

    const workspace = makeWorkspace(repo);
    if (!(await requireOverlayShell(t, workspace))) return;
    const worker = await workspace.shell(
      'echo a-new > a && git add a && git -c user.name=w -c user.email=w@w commit -qm worker && echo "OID:$(git rev-parse HEAD)"',
      '.', 30,
    );
    assert.equal(worker.isError, false, worker.content);
    const workerOid = /OID:([0-9a-f]{40})/.exec(worker.content)?.[1];
    assert.ok(workerOid !== undefined && workerOid !== baseOid, `worker commit captured: ${worker.content}`);

    const applied = await workspace.applyToRepo();
    assert.deepEqual(
      applied.conflicts.filter(entry => entry.rel.startsWith('.git/')),
      [],
      `the deep branch advances with no ref conflict: ${JSON.stringify(applied.conflicts)}`,
    );
    assert.equal(git(repo, ['rev-parse', `refs/heads/${deep}`]).trim(), workerOid, 'the deep branch tip is the worker commit');
  } finally {
    await fs.rm(repo, { recursive: true, force: true });
  }
});

test('a branch the worker deleted is removed through git update-ref -d, loose and packed (v0.6.5 N18)', async (t) => {
  const git = (cwd, args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd, encoding: 'utf8' });
  const gitOk = (cwd, args) => {
    try {
      execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t', ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
      return true;
    } catch {
      return false;
    }
  };
  for (const packed of [false, true]) {
    const repo = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), `flare-ws-branch-del-${packed ? 'packed' : 'loose'}-`)));
    try {
      await fs.writeFile(path.join(repo, 'a'), 'a=old\n');
      git(repo, ['init', '-q']);
      git(repo, ['add', '-A']);
      git(repo, ['commit', '-qm', 'init']);
      git(repo, ['branch', 'work']);
      if (packed) git(repo, ['pack-refs', '--all']);
      assert.equal(gitOk(repo, ['rev-parse', '--verify', 'refs/heads/work']), true, 'branch exists before the worker runs');

      const workspace = makeWorkspace(repo);
      if (!(await requireOverlayShell(t, workspace))) return;
      const worker = await workspace.shell('git branch -D work', '.', 30);
      assert.equal(worker.isError, false, worker.content);

      const applied = await workspace.applyToRepo();
      assert.deepEqual(
        applied.conflicts.filter(entry => entry.rel.startsWith('.git/')),
        [],
        `${packed ? 'packed' : 'loose'}: a deleted branch has no ref conflict: ${JSON.stringify(applied.conflicts)}`,
      );
      assert.equal(gitOk(repo, ['rev-parse', '--verify', 'refs/heads/work']), false,
        `${packed ? 'packed' : 'loose'}: the deleted branch is gone from the live repository`);
    } finally {
      await fs.rm(repo, { recursive: true, force: true });
    }
  }
});

test('a tag the worker deleted is removed through git update-ref -d (v0.6.5 N18)', async (t) => {
  const repo = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'flare-ws-tag-del-')));
  const git = (cwd, args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd, encoding: 'utf8' });
  const gitOk = (cwd, args) => {
    try {
      execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t', ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
      return true;
    } catch {
      return false;
    }
  };
  try {
    await fs.writeFile(path.join(repo, 'a'), 'a=old\n');
    git(repo, ['init', '-q']);
    git(repo, ['add', '-A']);
    git(repo, ['commit', '-qm', 'init']);
    git(repo, ['tag', 'v0']);
    assert.equal(gitOk(repo, ['rev-parse', '--verify', 'refs/tags/v0']), true);

    const workspace = makeWorkspace(repo);
    if (!(await requireOverlayShell(t, workspace))) return;
    const worker = await workspace.shell('git tag -d v0', '.', 30);
    assert.equal(worker.isError, false, worker.content);

    const applied = await workspace.applyToRepo();
    assert.deepEqual(
      applied.conflicts.filter(entry => entry.rel.startsWith('.git/')),
      [],
      `a deleted tag has no ref conflict: ${JSON.stringify(applied.conflicts)}`,
    );
    assert.equal(gitOk(repo, ['rev-parse', '--verify', 'refs/tags/v0']), false, 'the deleted tag is gone from the live repository');
  } finally {
    await fs.rm(repo, { recursive: true, force: true });
  }
});

test('a packed tag deletion never rewinds a branch whose loose ref is ahead of packed-refs (v0.6.6 G06)', async (t) => {
  // The worker only deletes the tag, yet git rewrites `.git/packed-refs` — which still
  // holds the branch tip from before the second commit, superseded by the loose branch file.
  // Flat-merging the rewritten packed file read that stale tip as a worker change and
  // rewound (or conflicted) `main`. The effective ref state is rebuilt loose-over-packed, so
  // the only delta is the tag deletion.
  const repo = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'flare-ws-g06-')));
  const git = (cwd, args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd, encoding: 'utf8' }).trim();
  const gitOk = (cwd, args) => {
    try {
      execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
      return true;
    } catch {
      return false;
    }
  };
  try {
    await fs.writeFile(path.join(repo, 'a'), 'a=1\n');
    git(repo, ['init', '-q']);
    git(repo, ['add', '-A']);
    git(repo, ['commit', '-qm', 'base']);
    const baseCommit = git(repo, ['rev-parse', 'HEAD']);
    git(repo, ['tag', 'foo']);
    git(repo, ['pack-refs', '--all']);
    // A second commit lands as a loose ref ahead of the packed entry for main.
    await fs.writeFile(path.join(repo, 'a'), 'a=2\n');
    git(repo, ['add', '-A']);
    git(repo, ['commit', '-qm', 'second']);
    const secondCommit = git(repo, ['rev-parse', 'HEAD']);
    assert.notEqual(baseCommit, secondCommit);
    assert.match(await fs.readFile(path.join(repo, '.git', 'packed-refs'), 'utf8'), new RegExp(baseCommit),
      'packed-refs still names the stale tip of main');
    assert.equal(git(repo, ['rev-parse', 'refs/heads/main']), secondCommit, 'loose main is ahead of packed-refs');
    assert.equal(gitOk(repo, ['rev-parse', '--verify', 'refs/tags/foo']), true);

    const workspace = makeWorkspace(repo);
    if (!(await requireOverlayShell(t, workspace))) return;
    const worker = await workspace.shell('git tag -d foo', '.', 30);
    assert.equal(worker.isError, false, worker.content);

    const applied = await workspace.applyToRepo();
    assert.deepEqual(
      applied.conflicts.filter(entry => entry.rel.startsWith('.git/')),
      [],
      `deleting a packed tag must not conflict with an untouched loose branch: ${JSON.stringify(applied.conflicts)}`,
    );
    assert.equal(gitOk(repo, ['rev-parse', '--verify', 'refs/tags/foo']), false, 'the deleted tag is gone');
    assert.equal(git(repo, ['rev-parse', 'refs/heads/main']), secondCommit,
      'untouched main stays on the second commit (never rewound to the stale packed tip)');
    assert.equal(git(repo, ['rev-parse', 'HEAD']), secondCommit);
    assert.equal(await fs.readFile(path.join(repo, 'a'), 'utf8'), 'a=2\n');
  } finally {
    await fs.rm(repo, { recursive: true, force: true });
  }
});

test('git pack-refs inside the overlay never deletes the packed branches it moved (v0.6.6 Piece 3 review)', async (t) => {
  // `git pack-refs --all` deletes the loose files under `.git/refs/heads/` (whiteouts in the
  // overlay) while writing the same refs into `.git/packed-refs`. The delta used to filter the
  // packed layer by those loose whiteouts too, so every packed branch read as deleted and the
  // apply removed `feature` (and tried to remove `main`).
  const repo = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'flare-ws-packrefs-')));
  const git = (cwd, args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd, encoding: 'utf8' }).trim();
  const gitOk = (cwd, args) => {
    try {
      execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
      return true;
    } catch {
      return false;
    }
  };
  try {
    await fs.writeFile(path.join(repo, 'a'), 'a=1\n');
    git(repo, ['init', '-q']);
    git(repo, ['add', '-A']);
    git(repo, ['commit', '-qm', 'base']);
    const baseCommit = git(repo, ['rev-parse', 'HEAD']);
    git(repo, ['checkout', '-qb', 'feature']);
    await fs.writeFile(path.join(repo, 'f'), 'f=1\n');
    git(repo, ['add', '-A']);
    git(repo, ['commit', '-qm', 'feature work']);
    const featureCommit = git(repo, ['rev-parse', 'HEAD']);
    git(repo, ['checkout', '-q', 'main']);
    assert.notEqual(baseCommit, featureCommit);

    const workspace = makeWorkspace(repo);
    if (!(await requireOverlayShell(t, workspace))) return;
    const worker = await workspace.shell('git pack-refs --all', '.', 30);
    assert.equal(worker.isError, false, worker.content);

    const applied = await workspace.applyToRepo();
    assert.deepEqual(
      applied.conflicts.filter(entry => entry.rel.startsWith('.git/')),
      [],
      `pack-refs must not conflict with any branch: ${JSON.stringify(applied.conflicts)}`,
    );
    assert.equal(git(repo, ['rev-parse', 'refs/heads/main']), baseCommit, 'main stays at its commit');
    assert.equal(gitOk(repo, ['rev-parse', '--verify', 'refs/heads/feature']), true, 'feature still exists');
    assert.equal(git(repo, ['rev-parse', 'refs/heads/feature']), featureCommit, 'feature stays at its commit');
    assert.equal(git(repo, ['rev-parse', 'HEAD']), baseCommit);
  } finally {
    await fs.rm(repo, { recursive: true, force: true });
  }
});

test('a branch rename creates the new ref and deletes the old one (v0.6.5 N18)', async (t) => {
  const repo = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'flare-ws-branch-rename-')));
  const git = (cwd, args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd, encoding: 'utf8' });
  const gitOk = (cwd, args) => {
    try {
      execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t', ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
      return true;
    } catch {
      return false;
    }
  };
  try {
    await fs.writeFile(path.join(repo, 'a'), 'a=old\n');
    git(repo, ['init', '-q']);
    git(repo, ['add', '-A']);
    git(repo, ['commit', '-qm', 'init']);
    git(repo, ['checkout', '-q', '-b', 'old']);
    const baseOid = git(repo, ['rev-parse', 'HEAD']).trim();

    const workspace = makeWorkspace(repo);
    if (!(await requireOverlayShell(t, workspace))) return;
    const worker = await workspace.shell('git branch -m old new', '.', 30);
    assert.equal(worker.isError, false, worker.content);

    const applied = await workspace.applyToRepo();
    assert.deepEqual(
      applied.conflicts.filter(entry => entry.rel.startsWith('.git/')),
      [],
      `a branch rename has no ref conflict: ${JSON.stringify(applied.conflicts)}`,
    );
    assert.equal(git(repo, ['rev-parse', '--verify', 'refs/heads/new']).trim(), baseOid, 'the renamed branch exists at the commit');
    assert.equal(gitOk(repo, ['rev-parse', '--verify', 'refs/heads/old']), false, 'the old branch name is gone');
    assert.equal(git(repo, ['symbolic-ref', 'HEAD']).trim(), 'refs/heads/new', 'HEAD follows the renamed branch');
  } finally {
    await fs.rm(repo, { recursive: true, force: true });
  }
});

test('a diverged branch deletion keeps the moved live ref and conflicts (v0.6.5 N18)', async (t) => {
  const repo = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'flare-ws-branch-del-diverge-')));
  const git = (cwd, args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd, encoding: 'utf8' });
  try {
    await fs.writeFile(path.join(repo, 'a'), 'a=old\n');
    git(repo, ['init', '-q']);
    git(repo, ['add', '-A']);
    git(repo, ['commit', '-qm', 'init']);
    const baseBranch = git(repo, ['rev-parse', '--abbrev-ref', 'HEAD']).trim();
    git(repo, ['branch', 'work']);
    const baseWork = git(repo, ['rev-parse', 'refs/heads/work']).trim();

    const workspace = makeWorkspace(repo);
    if (!(await requireOverlayShell(t, workspace))) return;
    const worker = await workspace.shell('git branch -D work', '.', 30);
    assert.equal(worker.isError, false, worker.content);

    // The user moves `work` to a fresh commit while the worker ran: the conditional delete
    // must not remove the user's ref.
    git(repo, ['checkout', '-q', 'work']);
    git(repo, ['commit', '--allow-empty', '-qm', 'user work']);
    const userWork = git(repo, ['rev-parse', 'refs/heads/work']).trim();
    assert.notEqual(userWork, baseWork);
    git(repo, ['checkout', '-q', baseBranch]);

    const applied = await workspace.applyToRepo();
    assert.equal(git(repo, ['rev-parse', 'refs/heads/work']).trim(), userWork, 'the moved live branch is preserved');
    const conflict = applied.conflicts.find(entry => entry.rel === '.git/refs/heads/work');
    assert.ok(conflict !== undefined, `a structural conflict names the diverged branch: ${JSON.stringify(applied.conflicts)}`);
    assert.equal(conflict.kind, 'structural');
    assert.match(conflict.reason, /refs\/heads\/work moved after this worker opened/);
  } finally {
    await fs.rm(repo, { recursive: true, force: true });
  }
});

test('a live checkout switch keeps the user checkout untouched and pins the worker commit (v0.6.5 N19)', async (t) => {
  const repo = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'flare-ws-checkout-switch-')));
  const git = (cwd, args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd, encoding: 'utf8' });
  try {
    await fs.writeFile(path.join(repo, 'a'), 'a=old\n');
    git(repo, ['init', '-q']);
    git(repo, ['add', '-A']);
    git(repo, ['commit', '-qm', 'init']);
    const mainBranch = git(repo, ['rev-parse', '--abbrev-ref', 'HEAD']).trim();
    const baseOid = git(repo, ['rev-parse', 'HEAD']).trim();

    const workspace = makeWorkspace(repo);
    if (!(await requireOverlayShell(t, workspace))) return;
    const worker = await workspace.shell(
      'echo a-new > a && git add a && git -c user.name=w -c user.email=w@w commit -qm worker && echo "OID:$(git rev-parse HEAD)"',
      '.', 30,
    );
    assert.equal(worker.isError, false, worker.content);
    const workerOid = /OID:([0-9a-f]{40})/.exec(worker.content)?.[1];
    assert.ok(workerOid !== undefined && workerOid !== baseOid, `worker commit captured: ${worker.content}`);

    // The user switches to a new branch at the same base before the apply runs: the worker's
    // worktree file, index, branch ref and HEAD must not touch the user's active checkout.
    git(repo, ['checkout', '-q', '-b', 'other']);
    const applied = await workspace.applyToRepo();
    assert.equal(git(repo, ['rev-parse', '--abbrev-ref', 'HEAD']).trim(), 'other', 'the user branch stays active');
    assert.equal(git(repo, ['status', '--porcelain']), '', 'the user checkout has zero staged or unstaged changes');
    assert.equal(git(repo, ['rev-parse', 'HEAD']).trim(), baseOid, 'the user branch tip is untouched');
    assert.equal(git(repo, ['rev-parse', `refs/heads/${mainBranch}`]).trim(), baseOid, 'the worker branch ref is untouched');
    assert.equal(await fs.readFile(path.join(repo, 'a'), 'utf8'), 'a=old\n', 'the worktree file is untouched');
    assert.deepEqual(applied.modified_paths, [], 'nothing was landed in the moved checkout');
    const conflict = applied.conflicts.find(entry => entry.rel === '.git/HEAD');
    assert.ok(conflict !== undefined, `a structural conflict names .git/HEAD: ${JSON.stringify(applied.conflicts)}`);
    assert.equal(conflict.kind, 'structural');
    assert.match(conflict.reason, /checkout switch — HEAD moved after this worker opened \(from ref: refs\/heads\/\S+ to ref: refs\/heads\/other\)/);
    assert.match(conflict.reason, /kept the live checkout untouched and saved the worker's commit as refs\/flare-conflicts\//);
    const recovery = conflict.candidates.find(candidate => candidate.startsWith('refs/flare-conflicts/'));
    assert.ok(recovery !== undefined, `the worker commit is pinned: ${JSON.stringify(conflict)}`);
    assert.equal(git(repo, ['rev-parse', recovery]).trim(), workerOid, 'the recovery ref names the worker commit');
    assert.equal(applied.unpreserved, undefined, 'a pinned commit leaves nothing unpreserved');
    await workspace.dispose();
  } finally {
    await fs.rm(repo, { recursive: true, force: true });
  }
});

test('a live checkout switch with only staged worker work is unpreserved and names no recovery ref (v0.6.5 N19)', async (t) => {
  const repo = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'flare-ws-checkout-staged-')));
  const git = (cwd, args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd, encoding: 'utf8' });
  try {
    await fs.writeFile(path.join(repo, 'a'), 'a=old\n');
    git(repo, ['init', '-q']);
    git(repo, ['add', '-A']);
    git(repo, ['commit', '-qm', 'init']);
    const baseOid = git(repo, ['rev-parse', 'HEAD']).trim();

    const workspace = makeWorkspace(repo);
    if (!(await requireOverlayShell(t, workspace))) return;
    // Staged only (no commit): the overlay index then holds the only copy of the worker's work.
    const worker = await workspace.shell('echo a-new > a && git add a', '.', 30);
    assert.equal(worker.isError, false, worker.content);

    git(repo, ['checkout', '-q', '-b', 'other']);
    const applied = await workspace.applyToRepo();
    assert.equal(git(repo, ['rev-parse', '--abbrev-ref', 'HEAD']).trim(), 'other', 'the user branch stays active');
    assert.equal(git(repo, ['status', '--porcelain']), '', 'the user checkout has zero staged or unstaged changes');
    assert.equal(git(repo, ['rev-parse', 'HEAD']).trim(), baseOid, 'the user branch tip is untouched');
    const conflict = applied.conflicts.find(entry => entry.rel === '.git/HEAD');
    assert.ok(conflict !== undefined, `a structural conflict names .git/HEAD: ${JSON.stringify(applied.conflicts)}`);
    assert.deepEqual(conflict.candidates, [], 'no commit was made, so nothing is pinned');
    assert.equal(applied.unpreserved, true, 'staged-only work keeps the overlay for recovery');
    await workspace.dispose();
  } finally {
    await fs.rm(repo, { recursive: true, force: true });
  }
});

test('a checkout switch retains the workspace when the worker committed but left an uncommitted file (v0.6.6 G07)', async (t) => {
  const repo = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'flare-ws-g07-edit-')));
  const git = (cwd, args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd, encoding: 'utf8' });
  try {
    await fs.writeFile(path.join(repo, 'a'), 'a=old\n');
    git(repo, ['init', '-q']);
    git(repo, ['add', '-A']);
    git(repo, ['commit', '-qm', 'init']);
    const baseOid = git(repo, ['rev-parse', 'HEAD']).trim();

    const workspace = makeWorkspace(repo);
    if (!(await requireOverlayShell(t, workspace))) return;
    // The worker commits `a` AND creates an untracked `b` the pinned commit does not hold:
    // pinning the commit alone would lose `b` when the overlay is disposed.
    const worker = await workspace.shell(
      'echo a-new > a && git add a && git -c user.name=w -c user.email=w@w commit -qm worker && echo b-new > b && echo "OID:$(git rev-parse HEAD)"',
      '.', 30,
    );
    assert.equal(worker.isError, false, worker.content);
    const workerOid = /OID:([0-9a-f]{40})/.exec(worker.content)?.[1];
    assert.ok(workerOid !== undefined && workerOid !== baseOid, `worker commit captured: ${worker.content}`);

    git(repo, ['checkout', '-q', '-b', 'other']);
    const applied = await workspace.applyToRepo();
    assert.equal(git(repo, ['status', '--porcelain']), '', 'the user checkout has zero staged or unstaged changes');
    const conflict = applied.conflicts.find(entry => entry.rel === '.git/HEAD');
    assert.ok(conflict !== undefined, `a structural conflict names .git/HEAD: ${JSON.stringify(applied.conflicts)}`);
    const recovery = conflict.candidates.find(candidate => candidate.startsWith('refs/flare-conflicts/'));
    assert.ok(recovery !== undefined, `the worker commit is pinned: ${JSON.stringify(conflict)}`);
    assert.equal(git(repo, ['rev-parse', recovery]).trim(), workerOid, 'the recovery ref names the worker commit');
    assert.equal(applied.unpreserved, true, 'uncommitted b keeps the overlay for recovery');
    assert.match(conflict.reason, /retained the workspace for uncommitted work beyond the pinned commit/);
    assert.equal(await fs.stat(path.join(workspace.upper, 'b')).then(() => true, () => false), true, 'b survives in the retained overlay');
    await workspace.dispose();
  } finally {
    await fs.rm(repo, { recursive: true, force: true });
  }
});

test('a checkout switch retains the workspace when the worker staged extra work after committing (v0.6.6 G07)', async (t) => {
  const repo = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'flare-ws-g07-staged-')));
  const git = (cwd, args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd, encoding: 'utf8' });
  try {
    await fs.writeFile(path.join(repo, 'a'), 'a=old\n');
    git(repo, ['init', '-q']);
    git(repo, ['add', '-A']);
    git(repo, ['commit', '-qm', 'init']);
    const baseOid = git(repo, ['rev-parse', 'HEAD']).trim();

    const workspace = makeWorkspace(repo);
    if (!(await requireOverlayShell(t, workspace))) return;
    // Committed `a`, then staged `b` without committing it: the upper index holds `b`.
    const worker = await workspace.shell(
      'echo a-new > a && git add a && git -c user.name=w -c user.email=w@w commit -qm worker && echo b-new > b && git add b && echo "OID:$(git rev-parse HEAD)"',
      '.', 30,
    );
    assert.equal(worker.isError, false, worker.content);
    const workerOid = /OID:([0-9a-f]{40})/.exec(worker.content)?.[1];
    assert.ok(workerOid !== undefined && workerOid !== baseOid, `worker commit captured: ${worker.content}`);

    git(repo, ['checkout', '-q', '-b', 'other']);
    const applied = await workspace.applyToRepo();
    assert.equal(git(repo, ['status', '--porcelain']), '', 'the user checkout has zero staged or unstaged changes');
    const conflict = applied.conflicts.find(entry => entry.rel === '.git/HEAD');
    assert.ok(conflict !== undefined, `a structural conflict names .git/HEAD: ${JSON.stringify(applied.conflicts)}`);
    const recovery = conflict.candidates.find(candidate => candidate.startsWith('refs/flare-conflicts/'));
    assert.ok(recovery !== undefined, `the worker commit is pinned: ${JSON.stringify(conflict)}`);
    assert.equal(git(repo, ['rev-parse', recovery]).trim(), workerOid, 'the recovery ref names the worker commit');
    assert.equal(applied.unpreserved, true, 'staged b beyond the commit keeps the overlay for recovery');
    await workspace.dispose();
  } finally {
    await fs.rm(repo, { recursive: true, force: true });
  }
});

test('a clean committed worker is pinned and disposed without retention (v0.6.6 G07 control)', async (t) => {
  const repo = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'flare-ws-g07-clean-')));
  const git = (cwd, args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd, encoding: 'utf8' });
  try {
    await fs.writeFile(path.join(repo, 'a'), 'a=old\n');
    git(repo, ['init', '-q']);
    git(repo, ['add', '-A']);
    git(repo, ['commit', '-qm', 'init']);
    const baseOid = git(repo, ['rev-parse', 'HEAD']).trim();

    const workspace = makeWorkspace(repo);
    if (!(await requireOverlayShell(t, workspace))) return;
    const worker = await workspace.shell(
      'echo a-new > a && git add a && git -c user.name=w -c user.email=w@w commit -qm worker && echo "OID:$(git rev-parse HEAD)"',
      '.', 30,
    );
    assert.equal(worker.isError, false, worker.content);
    const workerOid = /OID:([0-9a-f]{40})/.exec(worker.content)?.[1];
    assert.ok(workerOid !== undefined && workerOid !== baseOid, `worker commit captured: ${worker.content}`);

    git(repo, ['checkout', '-q', '-b', 'other']);
    const applied = await workspace.applyToRepo();
    const conflict = applied.conflicts.find(entry => entry.rel === '.git/HEAD');
    assert.ok(conflict !== undefined, `a structural conflict names .git/HEAD: ${JSON.stringify(applied.conflicts)}`);
    const recovery = conflict.candidates.find(candidate => candidate.startsWith('refs/flare-conflicts/'));
    assert.ok(recovery !== undefined, `the worker commit is pinned: ${JSON.stringify(conflict)}`);
    assert.equal(git(repo, ['rev-parse', recovery]).trim(), workerOid, 'the recovery ref names the worker commit');
    assert.equal(applied.unpreserved, undefined, 'a fully committed worker needs no overlay retention');
    await workspace.dispose();
  } finally {
    await fs.rm(repo, { recursive: true, force: true });
  }
});

test('a worker commit still lands cleanly when the live checkout stays on the same branch (v0.6.5 N19 control)', async (t) => {
  const repo = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'flare-ws-checkout-same-')));
  const git = (cwd, args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd, encoding: 'utf8' });
  try {
    await fs.writeFile(path.join(repo, 'a'), 'a=old\n');
    git(repo, ['init', '-q']);
    git(repo, ['add', '-A']);
    git(repo, ['commit', '-qm', 'init']);
    const baseBranch = git(repo, ['rev-parse', '--abbrev-ref', 'HEAD']).trim();
    const baseOid = git(repo, ['rev-parse', 'HEAD']).trim();

    const workspace = makeWorkspace(repo);
    if (!(await requireOverlayShell(t, workspace))) return;
    const worker = await workspace.shell(
      'echo a-new > a && git add a && git -c user.name=w -c user.email=w@w commit -qm worker && echo "OID:$(git rev-parse HEAD)"',
      '.', 30,
    );
    assert.equal(worker.isError, false, worker.content);
    const workerOid = /OID:([0-9a-f]{40})/.exec(worker.content)?.[1];
    assert.ok(workerOid !== undefined && workerOid !== baseOid, `worker commit captured: ${worker.content}`);

    const applied = await workspace.applyToRepo();
    assert.deepEqual(
      applied.conflicts.filter(entry => entry.rel.startsWith('.git/')),
      [],
      `an unchanged checkout has no .git conflict: ${JSON.stringify(applied.conflicts)}`,
    );
    assert.equal(git(repo, ['rev-parse', '--abbrev-ref', 'HEAD']).trim(), baseBranch, 'the branch stays active');
    assert.equal(git(repo, ['rev-parse', 'HEAD']).trim(), workerOid, 'the branch tip is the worker commit');
    assert.equal(git(repo, ['status', '--porcelain']), '', 'the checkout is clean after the apply');
    assert.equal(await fs.readFile(path.join(repo, 'a'), 'utf8'), 'a-new\n', 'the worker content landed');
    assert.equal(applied.unpreserved, undefined, 'a clean apply leaves nothing unpreserved');
  } finally {
    await fs.rm(repo, { recursive: true, force: true });
  }
});

test('a worker deletion of a branch checked out in another worktree conflicts and keeps it (v0.6.6 G08)', async (t) => {
  const repo = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'flare-ws-g08-del-')));
  const sibling = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'flare-ws-g08-del-sibling-')));
  const git = (cwd, args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd, encoding: 'utf8' });
  try {
    await fs.rm(sibling, { recursive: true, force: true });
    await fs.writeFile(path.join(repo, 'a'), 'a=old\n');
    git(repo, ['init', '-q']);
    git(repo, ['add', '-A']);
    git(repo, ['commit', '-qm', 'init']);
    git(repo, ['branch', 'other']);
    const otherOid = git(repo, ['rev-parse', 'refs/heads/other']).trim();

    const workspace = makeWorkspace(repo);
    if (!(await requireOverlayShell(t, workspace))) return;
    const worker = await workspace.shell('git branch -D other', '.', 30);
    assert.equal(worker.isError, false, worker.content);

    // The user checks `other` out in a linked worktree while the worker ran.
    git(repo, ['worktree', 'add', '-q', sibling, 'other']);

    const applied = await workspace.applyToRepo();
    const conflict = applied.conflicts.find(entry => entry.rel === '.git/refs/heads/other');
    assert.ok(conflict !== undefined, `an occupied branch deletion conflicts: ${JSON.stringify(applied.conflicts)}`);
    assert.match(conflict.reason, /checked out in another worktree/);
    assert.equal(git(repo, ['rev-parse', 'refs/heads/other']).trim(), otherOid, 'the occupied branch is kept');
    assert.equal(git(sibling, ['rev-parse', 'HEAD']).trim(), otherOid);
    assert.equal(git(sibling, ['status', '--porcelain']).trim(), '', 'the sibling worktree stays clean');
  } finally {
    await fs.rm(sibling, { recursive: true, force: true });
    await fs.rm(repo, { recursive: true, force: true });
  }
});

test('a worker branch switch onto a branch another worktree holds conflicts and pins the commit (v0.6.6 G08)', async (t) => {
  const repo = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'flare-ws-g08-switch-')));
  const sibling = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'flare-ws-g08-switch-sibling-')));
  const git = (cwd, args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd, encoding: 'utf8' });
  try {
    await fs.rm(sibling, { recursive: true, force: true });
    await fs.writeFile(path.join(repo, 'a'), 'a=old\n');
    git(repo, ['init', '-q']);
    git(repo, ['add', '-A']);
    git(repo, ['commit', '-qm', 'init']);
    const mainBranch = git(repo, ['rev-parse', '--abbrev-ref', 'HEAD']).trim();
    git(repo, ['branch', 'other']);
    const baseOther = git(repo, ['rev-parse', 'refs/heads/other']).trim();

    const workspace = makeWorkspace(repo);
    if (!(await requireOverlayShell(t, workspace))) return;
    const worker = await workspace.shell('git checkout -q other && echo w > a && git add a && git commit -qm w && git rev-parse HEAD', '.', 30);
    assert.equal(worker.isError, false, worker.content);
    const workerCommit = /\b[0-9a-f]{40}\b/.exec(worker.content)?.[0] ?? '';
    assert.match(workerCommit, /^[0-9a-f]{40}$/, worker.content);

    // A linked worktree acquires `other` after the worker committed on it.
    git(repo, ['worktree', 'add', '-q', sibling, 'other']);

    const applied = await workspace.applyToRepo();
    const refConflict = applied.conflicts.find(entry => entry.rel === '.git/refs/heads/other');
    assert.ok(refConflict !== undefined, `the branch update conflicts: ${JSON.stringify(applied.conflicts)}`);
    assert.match(refConflict.reason, /checked out in another worktree/);
    assert.ok(refConflict.candidates.length > 0, 'the worker commit is pinned to a recovery ref');
    assert.equal(git(repo, ['rev-parse', refConflict.candidates[0]]).trim(), workerCommit,
      'the recovery ref names the worker commit');
    assert.equal(git(repo, ['rev-parse', 'refs/heads/other']).trim(), baseOther, 'the occupied branch tip is untouched');
    assert.equal(git(repo, ['symbolic-ref', 'HEAD']).trim(), `refs/heads/${mainBranch}`, 'the main checkout never attaches to the occupied branch');
    assert.equal(git(sibling, ['rev-parse', 'HEAD']).trim(), baseOther, 'the sibling worktree still points at its branch tip');
    assert.equal(git(sibling, ['status', '--porcelain']).trim(), '', 'the sibling worktree stays clean');
  } finally {
    await fs.rm(sibling, { recursive: true, force: true });
    await fs.rm(repo, { recursive: true, force: true });
  }
});

test('a conflicting branch rename keeps the source branch and the live HEAD (v0.6.6 G09)', async (t) => {
  const git = (cwd, args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd, encoding: 'utf8' });
  // HEAD-following rename: `main` -> `fresh` while the live `fresh` appears at another commit.
  {
    const repo = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'flare-ws-g09-head-')));
    try {
      await fs.writeFile(path.join(repo, 'a'), 'a=old\n');
      git(repo, ['init', '-q']);
      git(repo, ['add', '-A']);
      git(repo, ['commit', '-qm', 'init']);
      const mainBranch = git(repo, ['rev-parse', '--abbrev-ref', 'HEAD']).trim();
      const baseOid = git(repo, ['rev-parse', 'HEAD']).trim();

      const workspace = makeWorkspace(repo);
      if (!(await requireOverlayShell(t, workspace))) return;
      const worker = await workspace.shell(`git branch -m ${mainBranch} fresh`, '.', 30);
      assert.equal(worker.isError, false, worker.content);

      // The user creates `fresh` at a different commit while the worker ran.
      git(repo, ['checkout', '-q', '-b', 'fresh']);
      git(repo, ['commit', '--allow-empty', '-qm', 'user fresh']);
      const userFresh = git(repo, ['rev-parse', 'refs/heads/fresh']).trim();
      git(repo, ['checkout', '-q', mainBranch]);

      const applied = await workspace.applyToRepo();
      assert.ok(applied.conflicts.some(entry => entry.rel === '.git/refs/heads/fresh'),
        `the conflicting fresh branch is reported: ${JSON.stringify(applied.conflicts)}`);
      assert.ok(applied.conflicts.some(entry => entry.rel === '.git/HEAD'),
        `HEAD stays where it was: ${JSON.stringify(applied.conflicts)}`);
      assert.equal(git(repo, ['rev-parse', `refs/heads/${mainBranch}`]).trim(), baseOid, 'the source branch is not deleted');
      assert.equal(git(repo, ['symbolic-ref', 'HEAD']).trim(), `refs/heads/${mainBranch}`, 'HEAD stays on the source branch');
      assert.equal(git(repo, ['rev-parse', 'refs/heads/fresh']).trim(), userFresh, 'the live fresh branch is untouched');
    } finally {
      await fs.rm(repo, { recursive: true, force: true });
    }
  }
  // Non-HEAD rename: `old` -> `fresh` while the live `fresh` appears at another commit.
  {
    const repo = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'flare-ws-g09-side-')));
    try {
      await fs.writeFile(path.join(repo, 'a'), 'a=old\n');
      git(repo, ['init', '-q']);
      git(repo, ['add', '-A']);
      git(repo, ['commit', '-qm', 'init']);
      git(repo, ['branch', 'old']);
      const oldOid = git(repo, ['rev-parse', 'refs/heads/old']).trim();

      const workspace = makeWorkspace(repo);
      if (!(await requireOverlayShell(t, workspace))) return;
      const worker = await workspace.shell('git branch -m old fresh', '.', 30);
      assert.equal(worker.isError, false, worker.content);

      git(repo, ['checkout', '-q', '-b', 'fresh']);
      git(repo, ['commit', '--allow-empty', '-qm', 'user fresh']);
      const userFresh = git(repo, ['rev-parse', 'refs/heads/fresh']).trim();
      git(repo, ['checkout', '-q', '-']);

      const applied = await workspace.applyToRepo();
      assert.ok(applied.conflicts.some(entry => entry.rel === '.git/refs/heads/old'),
        `the rename source is kept when its destination conflicted: ${JSON.stringify(applied.conflicts)}`);
      assert.equal(git(repo, ['rev-parse', 'refs/heads/old']).trim(), oldOid, 'old stays at its commit');
      assert.equal(git(repo, ['rev-parse', 'refs/heads/fresh']).trim(), userFresh, 'the live fresh branch is untouched');
    } finally {
      await fs.rm(repo, { recursive: true, force: true });
    }
  }
});

test('HEAD never attaches to a branch that disappeared before apply (v0.6.6 A05)', async (t) => {
  const repo = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'flare-ws-a05-')));
  const git = (cwd, args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd, encoding: 'utf8' });
  const gitOk = (cwd, args) => {
    try {
      execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
      return true;
    } catch {
      return false;
    }
  };
  try {
    await fs.writeFile(path.join(repo, 'a'), 'a=old\n');
    git(repo, ['init', '-q']);
    git(repo, ['add', '-A']);
    git(repo, ['commit', '-qm', 'init']);
    const mainBranch = git(repo, ['rev-parse', '--abbrev-ref', 'HEAD']).trim();
    git(repo, ['branch', 'other']);

    const workspace = makeWorkspace(repo);
    if (!(await requireOverlayShell(t, workspace))) return;
    const worker = await workspace.shell('git checkout -q other', '.', 30);
    assert.equal(worker.isError, false, worker.content);

    // The user deletes `other` while the worker sits on it (no ref change in the overlay).
    git(repo, ['branch', '-D', 'other']);

    const applied = await workspace.applyToRepo();
    const conflict = applied.conflicts.find(entry => entry.rel === '.git/HEAD');
    assert.ok(conflict !== undefined, `HEAD attachment to a vanished branch conflicts: ${JSON.stringify(applied.conflicts)}`);
    assert.match(conflict.reason, /refs\/heads\/other/);
    assert.equal(git(repo, ['symbolic-ref', 'HEAD']).trim(), `refs/heads/${mainBranch}`, 'HEAD stays on the live branch');
    assert.equal(gitOk(repo, ['rev-parse', '--verify', 'refs/heads/other']), false, 'the deleted branch is not resurrected');
  } finally {
    await fs.rm(repo, { recursive: true, force: true });
  }
});

test('a branch with a non-ASCII name is created and attached through check-ref-format (v0.6.6 L01)', async (t) => {
  const repo = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'flare-ws-l01-')));
  const git = (cwd, args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd, encoding: 'utf8' });
  try {
    await fs.writeFile(path.join(repo, 'a'), 'a=old\n');
    git(repo, ['init', '-q']);
    git(repo, ['add', '-A']);
    git(repo, ['commit', '-qm', 'init']);

    const workspace = makeWorkspace(repo);
    if (!(await requireOverlayShell(t, workspace))) return;
    const worker = await workspace.shell('git checkout -q -b revisión && echo w > a && git add a && git commit -qm w', '.', 30);
    assert.equal(worker.isError, false, worker.content);

    const applied = await workspace.applyToRepo();
    assert.deepEqual(
      applied.conflicts.filter(entry => entry.rel.startsWith('.git/')),
      [],
      `a UTF-8 branch name applies cleanly: ${JSON.stringify(applied.conflicts)}`,
    );
    assert.equal(git(repo, ['symbolic-ref', 'HEAD']).trim(), 'refs/heads/revisión');
    assert.equal(await fs.readFile(path.join(repo, 'a'), 'utf8'), 'w\n');
    assert.equal(git(repo, ['status', '--porcelain']).trim(), '', 'the worktree and index are clean');
  } finally {
    await fs.rm(repo, { recursive: true, force: true });
  }
});

test('a checkout switch landing after the early guard is caught under the apply lock (v0.6.6 G10 barrier 1)', async (t) => {
  // The early `checkoutIdentityConflict` guard runs before `.git/index.lock` is taken. A
  // `git checkout other` that lands between that guard and the lock is caught by the
  // re-read under the lock: the whole apply settles as a checkout switch with zero writes.
  const repo = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'flare-ws-g10-barrier1-')));
  const git = (cwd, args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd, encoding: 'utf8' });
  try {
    await fs.writeFile(path.join(repo, 'a'), 'a=old\n');
    git(repo, ['init', '-q']);
    git(repo, ['add', '-A']);
    git(repo, ['commit', '-qm', 'init']);
    const branch = git(repo, ['rev-parse', '--abbrev-ref', 'HEAD']).trim();
    const baseOid = git(repo, ['rev-parse', 'HEAD']).trim();

    const workspace = makeWorkspace(repo);
    if (!(await requireOverlayShell(t, workspace))) return;
    const worker = await workspace.shell(
      'echo a-new > a && git add a && git -c user.name=w -c user.email=w@w commit -qm worker && echo "OID:$(git rev-parse HEAD)"',
      '.', 30,
    );
    assert.equal(worker.isError, false, worker.content);
    const workerOid = /OID:([0-9a-f]{40})/.exec(worker.content)?.[1];
    assert.ok(workerOid !== undefined && workerOid !== baseOid, `worker commit captured: ${worker.content}`);

    const originalGuard = workspace.checkoutIdentityConflict.bind(workspace);
    let switched = false;
    workspace.checkoutIdentityConflict = async (changes) => {
      const result = await originalGuard(changes);
      if (!switched) {
        switched = true;
        git(repo, ['checkout', '-q', '-b', 'other']);
      }
      return result;
    };

    const applied = await workspace.applyToRepo();
    assert.equal(switched, true, 'the concurrent switch ran after the early guard');
    assert.equal(git(repo, ['symbolic-ref', '--short', 'HEAD']).trim(), 'other', 'the user branch stays active');
    assert.equal(git(repo, ['status', '--porcelain']), '', 'the user checkout has zero staged or unstaged changes');
    assert.equal(git(repo, ['rev-parse', 'HEAD']).trim(), baseOid, 'the user branch tip is untouched');
    assert.equal(git(repo, ['rev-parse', `refs/heads/${branch}`]).trim(), baseOid, 'the worker branch ref is never advanced');
    assert.equal(await fs.readFile(path.join(repo, 'a'), 'utf8'), 'a=old\n', 'the worktree file is untouched');
    const conflict = applied.conflicts.find(entry => entry.rel === '.git/HEAD');
    assert.ok(conflict !== undefined, `a structural conflict names .git/HEAD: ${JSON.stringify(applied.conflicts)}`);
    const recovery = conflict.candidates.find(candidate => candidate.startsWith('refs/flare-conflicts/'));
    assert.ok(recovery !== undefined, `the worker commit is pinned: ${JSON.stringify(conflict)}`);
    assert.equal(git(repo, ['rev-parse', recovery]).trim(), workerOid, 'the recovery ref names the worker commit');
    assert.equal(applied.unpreserved, undefined, 'a pinned commit leaves nothing unpreserved');
    assert.equal(await pathExists(path.join(repo, '.git', 'index.lock')), false, 'no stray index lock is left behind');
    await workspace.dispose();
  } finally {
    await fs.rm(repo, { recursive: true, force: true });
  }
});

test('a lockless HEAD switch at the ref barrier never publishes the worker index (v0.6.6 G10 barrier 2)', async (t) => {
  // The apply holds `.git/index.lock` across the walk and the ref step, so a concurrent
  // `git checkout` is blocked; a lockless `git symbolic-ref HEAD` still slips through. The
  // ref step must see the moved HEAD and refuse the ref/HEAD delta, and the deferred index
  // publication must not overwrite the user's index.
  const repo = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'flare-ws-g10-barrier2-')));
  const git = (cwd, args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd, encoding: 'utf8' });
  try {
    await fs.writeFile(path.join(repo, 'a'), 'a=old\n');
    git(repo, ['init', '-q']);
    git(repo, ['add', '-A']);
    git(repo, ['commit', '-qm', 'init']);
    const branch = git(repo, ['rev-parse', '--abbrev-ref', 'HEAD']).trim();
    const baseOid = git(repo, ['rev-parse', 'HEAD']).trim();
    git(repo, ['branch', 'other']);

    const workspace = makeWorkspace(repo);
    if (!(await requireOverlayShell(t, workspace))) return;
    const worker = await workspace.shell(
      'echo a-new > a && git add a && git -c user.name=w -c user.email=w@w commit -qm worker && git checkout -q -b work && echo "OID:$(git rev-parse HEAD)"',
      '.', 30,
    );
    assert.equal(worker.isError, false, worker.content);
    const workerOid = /OID:([0-9a-f]{40})/.exec(worker.content)?.[1];
    assert.ok(workerOid !== undefined && workerOid !== baseOid, `worker commit captured: ${worker.content}`);

    const originalApplyRefs = workspace.applyGitRefs.bind(workspace);
    let switchedAtBarrier = false;
    workspace.applyGitRefs = async (collected, conflictList) => {
      if (!switchedAtBarrier) {
        switchedAtBarrier = true;
        git(repo, ['symbolic-ref', 'HEAD', 'refs/heads/other']);
      }
      return await originalApplyRefs(collected, conflictList);
    };

    const applied = await workspace.applyToRepo();
    assert.equal(switchedAtBarrier, true, 'the user switch ran at the ref barrier');
    assert.equal(git(repo, ['symbolic-ref', 'HEAD']).trim(), 'refs/heads/other', 'live HEAD stays on the user branch');
    assert.equal(git(repo, ['diff', '--cached', '--name-only']), '', 'the user branch has zero staged changes');
    assert.equal(git(repo, ['show', ':a']), 'a=old\n', 'the live index still holds the original blob');
    assert.equal(git(repo, ['rev-parse', `refs/heads/${branch}`]).trim(), baseOid, 'the baseline branch ref is never advanced');
    assert.equal(git(repo, ['rev-parse', 'refs/heads/other']).trim(), baseOid, 'the user branch is untouched');
    const headConflict = applied.conflicts.find(entry => entry.rel === '.git/HEAD');
    assert.ok(headConflict !== undefined, `a structural conflict names .git/HEAD: ${JSON.stringify(applied.conflicts)}`);
    const recovery = headConflict.candidates.find(candidate => candidate.startsWith('refs/flare-conflicts/'));
    assert.ok(recovery !== undefined, `the worker commit is pinned: ${JSON.stringify(headConflict)}`);
    assert.equal(git(repo, ['rev-parse', recovery]).trim(), workerOid, 'the recovery ref names the worker commit');
    const indexConflict = applied.conflicts.find(entry => entry.rel === '.git/index');
    assert.ok(indexConflict !== undefined, `the unpublished worker index is reported: ${JSON.stringify(applied.conflicts)}`);
    assert.match(indexConflict.reason, /HEAD moved before this worker's index could be published/);
    assert.deepEqual(indexConflict.candidates, ['.git/index.conflict'], 'the worker index is preserved beside the live one');
    assert.equal(await pathExists(path.join(repo, '.git', 'index.lock')), false, 'no stray index lock is left behind');
    await workspace.dispose();
  } finally {
    await fs.rm(repo, { recursive: true, force: true });
  }
});
