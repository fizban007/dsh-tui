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
