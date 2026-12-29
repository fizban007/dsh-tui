import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createModifyBatcher } from '../src/batch.js';
import { conflictNotice, ownerLabel, partitionConflicts } from '../src/conflicts.js';
import { makeWorkspace, requireOverlayShell } from './support/workspaces.mjs';
import { captureBaseSnapshot, mergeModifyWorkspaces } from '../src/merge.js';

/** A canonical scratch repository directory (never created through a symlinked tempdir). */
async function makeRepo(prefix) {
  return await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), prefix)));
}

test('ownerLabel names the sibling by its task, then by call id', () => {
  assert.equal(ownerLabel({ callId: 'call-1', task: 'Fix the parser' }), 'modify(Fix the parser)');
  // Whitespace collapses so a multi-line task stays on one line.
  assert.equal(ownerLabel({ callId: 'call-2', task: '  Fix\n  the parser  ' }), 'modify(Fix the parser)');
  // A long task is clipped.
  const long = ownerLabel({ callId: 'call-3', task: 'a'.repeat(80) });
  assert.equal(long.length, 'modify('.length + 40 + ')'.length);
  assert.match(long, /…\)$/);
  // No task: fall back to the call id, then to a generic label.
  assert.equal(ownerLabel({ callId: 'call_9f34' }), 'modify call_9f34');
  assert.equal(ownerLabel({ callId: '', task: '   ' }), 'modify worker');
  assert.equal(ownerLabel(undefined), 'modify worker');
});

test('partitionConflicts separates this worker\'s conflicts from its siblings\'', () => {
  const mine = { rel: 'a.txt', kind: 'text', reason: 'r', candidates: [], owner: { callId: 'call-2', task: 'Second' } };
  const theirs = { rel: 'b.txt', kind: 'text', reason: 'r', candidates: [], owner: { callId: 'call-1', task: 'First' } };
  const unattributed = { rel: 'c.txt', kind: 'text', reason: 'r', candidates: [] };

  const split = partitionConflicts([mine, theirs, unattributed], 'call-2');
  assert.deepEqual(split.own, [mine, unattributed], 'own conflicts and unattributed ones belong to the caller');
  assert.deepEqual(split.siblings, [theirs]);

  // Without an owner on any conflict (a direct merge call, older bridge data) every
  // conflict stays the caller's, which is the pre-attribution behaviour.
  assert.deepEqual(partitionConflicts([unattributed], 'call-2').siblings, []);
  // Without a call id nothing can be attributed to a sibling either.
  assert.deepEqual(partitionConflicts([mine, theirs], undefined).siblings, []);
  assert.deepEqual(partitionConflicts(undefined, 'call-2'), { own: [], siblings: [] });
});

test('conflictNotice reports only the conflicts no awaiting worker will report', () => {
  const first = { callId: 'call-1', task: 'First' };
  const second = { callId: 'call-2', task: 'Second' };
  const theirs = { rel: 'b.txt', kind: 'text', reason: '2 merge conflict(s) — conflict markers written', candidates: [], owner: first };
  const mine = { rel: 'a.txt', kind: 'binary', reason: 'binary conflict — kept ours in place, no markers written', candidates: ['a.txt.base'], owner: second };

  // The last joiner (call-2) awaits: its own conflict is reported in its result, so
  // only call-1's conflict needs the notice — and it names the owner.
  const notice = conflictNotice([mine, theirs], second);
  assert.equal(notice.level, 'warn');
  assert.match(notice.message, /^modify batch: 1 merge conflict\(s\) — b\.txt — 2 merge conflict\(s\) — conflict markers written \(owner: modify\(First\)\)$/);
  assert.equal(notice.message.includes('a.txt'), false, 'the awaiting joiner\'s own conflict is not repeated');

  // A late flush has nobody awaiting: every conflict is reported.
  const late = conflictNotice([mine, theirs], undefined);
  assert.match(late.message, /^modify batch: 2 merge conflict\(s\) — /);
  assert.match(late.message, /a\.txt .*\(owner: modify\(Second\)\)/);
  assert.match(late.message, /b\.txt .*\(owner: modify\(First\)\)/);

  // Clean merge, or only the awaiting joiner's own conflict: no notice at all.
  assert.equal(conflictNotice([], second), undefined);
  assert.equal(conflictNotice([mine], second), undefined);
  // An unattributed conflict is the awaiting joiner's own, so it does not notify.
  assert.equal(conflictNotice([{ rel: 'c.txt', reason: 'r' }], second), undefined);
  assert.notEqual(conflictNotice([{ rel: 'c.txt', reason: 'r' }], undefined), undefined);
});

test('parallel writes to `f` and `f/child` are a structural conflict in both merge orders (F02)', async () => {
  // From an empty base, one sibling writes the regular file `f` while another writes
  // `f/child`: the two paths cannot both land, because one needs `f` to be a file and the
  // other needs it to be a directory. Whichever order they merge in, neither result may be
  // silently converted away — the directory form owns the path, the file's bytes survive as
  // a candidate, and both sides carry their owner.
  const owners = [
    { callId: 'call-a', task: 'Write file f' },
    { callId: 'call-b', task: 'Write f/child' },
  ];
  const orders = [
    { label: 'file first', indexes: [0, 1], repoFileBase: false },
    { label: 'child first', indexes: [1, 0], repoFileBase: false },
    { label: 'file first, base file present', indexes: [0, 1], repoFileBase: true },
    { label: 'child first, base file present', indexes: [1, 0], repoFileBase: true },
  ];
  for (const order of orders) {
    const repo = await makeRepo('flare-merge-structural-');
    try {
      if (order.repoFileBase) await fs.writeFile(path.join(repo, 'f'), 'base bytes\n');
      const fileWorkspace = makeWorkspace(repo);
      const childWorkspace = makeWorkspace(repo);
      if (order.repoFileBase) {
        // The repository holds a regular file `f`, so the child write goes straight into the
        // overlay (a merged-view guard refuses `write('f/child')` over a regular file).
        await fs.writeFile(path.join(fileWorkspace.upper, 'f'), 'from the file sibling\n');
        await fs.mkdir(path.join(childWorkspace.upper, 'f'), { recursive: true });
        await fs.writeFile(path.join(childWorkspace.upper, 'f', 'child'), 'from the child sibling\n');
      } else {
        const written = await fileWorkspace.write('f', 'from the file sibling\n');
        assert.equal(written.isError, false, `${order.label}: ${written.content}`);
        const nested = await childWorkspace.write('f/child', 'from the child sibling\n');
        assert.equal(nested.isError, false, `${order.label}: ${nested.content}`);
      }
      const workspaces = order.indexes.map(index => (index === 0 ? fileWorkspace : childWorkspace));
      const orderOwners = order.indexes.map(index => owners[index]);
      const merged = await mergeModifyWorkspaces(repo, workspaces, { owners: orderOwners });

      const structural = merged.conflicts.filter(conflict => conflict.kind === 'structural');
      const ancestorConflict = structural.find(conflict => conflict.rel === 'f');
      const descendantConflict = structural.find(conflict => conflict.rel === 'f/child');
      assert.ok(ancestorConflict !== undefined, `${order.label}: expected an "f" conflict, got ${JSON.stringify(merged.conflicts)}`);
      assert.ok(descendantConflict !== undefined, `${order.label}: expected an "f/child" conflict, got ${JSON.stringify(merged.conflicts)}`);
      // Each side names the sibling it collides with and its own owner.
      assert.match(ancestorConflict.reason, /f\/child needs f to be a directory/);
      assert.match(descendantConflict.reason, /sibling file f cannot share this path/);
      assert.equal(ancestorConflict.owner.callId, 'call-a');
      assert.equal(descendantConflict.owner.callId, 'call-b');
      assert.deepEqual(descendantConflict.candidates, ancestorConflict.candidates);

      // The directory form landed with the child's exact bytes…
      assert.equal((await fs.stat(path.join(repo, 'f'))).isDirectory(), true);
      assert.equal(await fs.readFile(path.join(repo, 'f', 'child'), 'utf8'), 'from the child sibling\n');
      // …and the file sibling's output was preserved as a candidate, never dropped.
      assert.deepEqual(ancestorConflict.candidates, order.repoFileBase ? ['f.conflict', 'f.base'] : ['f.conflict']);
      assert.equal(await fs.readFile(path.join(repo, 'f.conflict'), 'utf8'), 'from the file sibling\n');
      if (order.repoFileBase) {
        assert.equal(await fs.readFile(path.join(repo, 'f.base'), 'utf8'), 'base bytes\n');
      }
      // `f` did not land as a regular file: the path is a directory, so it is not reported as
      // a modified file of its own — the candidate is.
      assert.ok(!merged.modified_paths.includes('f'), JSON.stringify(merged.modified_paths));
      assert.ok(merged.modified_paths.includes('f/child'));
      assert.ok(merged.modified_paths.includes('f.conflict'));
    } finally {
      await fs.rm(repo, { recursive: true, force: true });
    }
  }
});

test('an opaque directory deletion reaches the parallel merge the way the single apply performs it (F05)', async () => {
  // `rm -rf d && mkdir d && touch d/fresh` leaves the re-created `d` opaque: every repository
  // entry beneath it that the upper layer does not re-create is gone. The change set named
  // the re-created file but never those deletions, so the single repository apply removed
  // them while the sibling merge — which reads the change set — left them all on disk.
  const exists = async (target) => fs.lstat(target).then(() => true, () => false);
  const seed = async (repo) => {
    for (const [rel, content] of [
      ['d/old.txt', 'repository copy that is deleted\n'],
      ['d/keep.txt', 'kept byte for byte\n'],
      ['d/sub/deep.txt', 'under a re-created subdirectory\n'],
      ['d/gone/deeper.txt', 'under a directory the overlay dropped\n'],
      ['other.txt', 'untouched\n'],
    ]) {
      await fs.mkdir(path.dirname(path.join(repo, rel)), { recursive: true });
      await fs.writeFile(path.join(repo, rel), content);
    }
  };
  /** A workspace whose upper layer re-created `d` opaquely, as the overlayfs shell does. */
  const opaqueWorkspace = async (repo) => {
    const workspace = makeWorkspace(repo);
    await fs.mkdir(path.join(workspace.upper, 'd', 'sub'), { recursive: true });
    await fs.writeFile(path.join(workspace.upper, 'd', '.wh..wh..opq'), '');
    await fs.writeFile(path.join(workspace.upper, 'd', 'fresh.txt'), 'recreated\n');
    // A lower name the worker re-created with identical bytes is not a deletion.
    await fs.writeFile(path.join(workspace.upper, 'd', 'keep.txt'), 'kept byte for byte\n');
    await fs.writeFile(path.join(workspace.upper, 'd', 'sub', 'new.txt'), 'new under a re-created subdirectory\n');
    // A real overlay captures the tree it dropped when it re-creates the directory
    // (`recordUpperAncestors`); the hand-built upper records the same scope, so the engine
    // can verify the live subtree before removing it (v0.6.4 H09).
    await workspace.captureDeletionScope('d');
    return workspace;
  };
  const expectApplied = async (repo, label) => {
    assert.equal(await fs.readFile(path.join(repo, 'd/fresh.txt'), 'utf8'), 'recreated\n', label);
    assert.equal(await fs.readFile(path.join(repo, 'd/keep.txt'), 'utf8'), 'kept byte for byte\n', label);
    assert.equal(
      await fs.readFile(path.join(repo, 'd/sub/new.txt'), 'utf8'),
      'new under a re-created subdirectory\n',
      label,
    );
    for (const gone of ['d/old.txt', 'd/sub/deep.txt', 'd/gone', 'd/gone/deeper.txt']) {
      assert.equal(await exists(path.join(repo, gone)), false, `${label}: ${gone} is gone`);
    }
  };

  // The change set names the deletions the merge has to perform.
  {
    const repo = await makeRepo('flare-opaque-single-');
    try {
      await seed(repo);
      const workspace = await opaqueWorkspace(repo);
      const changes = (await workspace.changedFiles())
        .map(change => `${change.kind} ${change.rel}`)
        .sort();
      assert.deepEqual(changes, [
        'created d/fresh.txt',
        'created d/sub/new.txt',
        'deleted d/gone',
        'deleted d/old.txt',
        'deleted d/sub/deep.txt',
      ]);
      const applied = await workspace.applyToRepo();
      await expectApplied(repo, 'single apply');
      assert.ok(applied.modified_paths.includes('d/old.txt'), JSON.stringify(applied.modified_paths));
    } finally {
      await fs.rm(repo, { recursive: true, force: true });
    }
  }

  // A parallel merge reaches the same repository state in either order of its siblings.
  for (const opaqueFirst of [true, false]) {
    const label = opaqueFirst ? 'merge, opaque sibling first' : 'merge, opaque sibling last';
    const repo = await makeRepo('flare-opaque-merge-');
    try {
      await seed(repo);
      const opaque = await opaqueWorkspace(repo);
      const sibling = makeWorkspace(repo);
      const written = await sibling.write('other.txt', 'edited by a sibling\n');
      assert.equal(written.isError, false, `${label}: ${written.content}`);
      const merged = await mergeModifyWorkspaces(repo, opaqueFirst ? [opaque, sibling] : [sibling, opaque]);
      await expectApplied(repo, label);
      assert.equal(await fs.readFile(path.join(repo, 'other.txt'), 'utf8'), 'edited by a sibling\n', label);
      assert.deepEqual(merged.conflicts, [], label);
      assert.ok(merged.modified_paths.includes('d/old.txt'), `${label}: ${JSON.stringify(merged.modified_paths)}`);
    } finally {
      await fs.rm(repo, { recursive: true, force: true });
    }
  }
});

test('a NUL byte past the first 8 KiB keeps a binary conflict and writes no text markers (F06)', async () => {
  // `looksBinary` used to probe only the first 8,192 bytes, so a NUL after that point let
  // `git merge-file` write text conflict markers into binary content.
  const repo = await makeRepo('flare-merge-late-nul-');
  try {
    const filler = Buffer.from('a'.repeat(8200), 'ascii');
    const nul = Buffer.from([0]);
    const base = Buffer.concat([filler, nul, Buffer.from('base\n', 'ascii')]);
    const ours = Buffer.concat([filler, nul, Buffer.from('ours\n', 'ascii')]);
    const theirs = Buffer.concat([filler, nul, Buffer.from('theirs\n', 'ascii')]);
    await fs.writeFile(path.join(repo, 'late.bin'), base);
    const first = makeWorkspace(repo);
    const second = makeWorkspace(repo);
    await fs.writeFile(path.join(first.upper, 'late.bin'), ours);
    await fs.writeFile(path.join(second.upper, 'late.bin'), theirs);

    const merged = await mergeModifyWorkspaces(repo, [first, second], {
      owners: [{ callId: 'call-a', task: 'Ours' }, { callId: 'call-b', task: 'Theirs' }],
    });

    assert.equal(merged.conflicts.length, 1, JSON.stringify(merged.conflicts));
    const conflict = merged.conflicts[0];
    assert.equal(conflict.rel, 'late.bin');
    assert.equal(conflict.kind, 'binary');
    assert.equal(conflict.owner.callId, 'call-b');
    assert.deepEqual(conflict.candidates, ['late.bin.base', 'late.bin.theirs']);

    // The file kept in place is ours, byte for byte, with no conflict markers in it.
    const stayed = await fs.readFile(path.join(repo, 'late.bin'));
    assert.equal(stayed.equals(ours), true);
    assert.equal(stayed.includes(Buffer.from('<<<<<<<', 'ascii')), false);
    // Both candidates were preserved verbatim.
    assert.equal((await fs.readFile(path.join(repo, 'late.bin.base'))).equals(base), true);
    assert.equal((await fs.readFile(path.join(repo, 'late.bin.theirs'))).equals(theirs), true);
    assert.deepEqual(
      merged.modified_paths,
      ['late.bin', 'late.bin.base', 'late.bin.theirs'],
    );
  } finally {
    await fs.rm(repo, { recursive: true, force: true });
  }
});

test('a repository file saved above a staged path survives the merge (H07)', async () => {
  // From an empty base, a sibling stages `f/child` while the repository has no `f`. A user
  // file named `f` appears before the merge runs: the merge must not `ensureRepoDir` over it.
  for (const nestedFirst of [true, false]) {
    const label = nestedFirst ? 'nested sibling first' : 'other sibling first';
    const repo = await makeRepo('flare-merge-ancestor-');
    try {
      const sibling = makeWorkspace(repo);
      const other = makeWorkspace(repo);
      const nested = await sibling.write('f/child', 'staged beneath an absent f\n');
      assert.equal(nested.isError, false, `${label}: ${nested.content}`);
      const siblingOther = await other.write('keep.txt', 'sibling edit\n');
      assert.equal(siblingOther.isError, false, `${label}: ${siblingOther.content}`);
      assert.deepEqual([...sibling.ancestorSnapshots], [['f', 'absent']], label);

      const userBytes = 'the user saved this file\n';
      await fs.writeFile(path.join(repo, 'f'), userBytes);

      const merged = await mergeModifyWorkspaces(repo, nestedFirst ? [sibling, other] : [other, sibling]);
      // The repository's file is untouched and still a file.
      const stat = await fs.lstat(path.join(repo, 'f'));
      assert.equal(stat.isFile(), true, `${label}: f must still be a regular file`);
      assert.equal(await fs.readFile(path.join(repo, 'f'), 'utf8'), userBytes, label);
      // The change is a structural conflict that names the ancestor and preserves the bytes.
      const conflict = merged.conflicts.find(entry => entry.rel === 'f/child');
      assert.ok(conflict !== undefined, `${label}: ${JSON.stringify(merged.conflicts)}`);
      assert.equal(conflict.kind, 'structural');
      assert.match(conflict.reason, /the repository entry f is a regular file now but was absent when this worker wrote f\/child; kept the repository's entry and preserved this change as f~child\.conflict/);
      assert.deepEqual(conflict.candidates, ['f~child.conflict']);
      assert.equal(await fs.readFile(path.join(repo, 'f~child.conflict'), 'utf8'), 'staged beneath an absent f\n');
      assert.ok(!merged.modified_paths.includes('f/child'), `${label}: ${JSON.stringify(merged.modified_paths)}`);
      assert.ok(merged.modified_paths.includes('f~child.conflict'), label);
      assert.equal(await fs.readFile(path.join(repo, 'keep.txt'), 'utf8'), 'sibling edit\n', label);
      assert.equal(merged.conflicts.length, 1, `${label}: ${JSON.stringify(merged.conflicts)}`);
    } finally {
      await fs.rm(repo, { recursive: true, force: true });
    }
  }
});

test('a pre-batch ancestor snapshot protects a straggler merge too (H07)', async () => {
  // The batch captures the pre-batch ancestor kinds before its first sibling applies; a
  // straggler that merges afterwards is compared against that record, not the live tree.
  const repo = await makeRepo('flare-merge-ancestor-batch-');
  try {
    const straggler = makeWorkspace(repo);
    // Written straight into the overlay, so the workspace recorded no ancestor snapshot of
    // its own: only the batch-wide snapshot knows `f` was absent when it wrote.
    await fs.mkdir(path.join(straggler.upper, 'f'), { recursive: true });
    await fs.writeFile(path.join(straggler.upper, 'f', 'child'), 'straggler bytes\n');
    assert.equal(straggler.ancestorSnapshots.size, 0);

    const snapshot = { bytes: new Map(), modes: new Map() };
    await captureBaseSnapshot(repo, [straggler], snapshot);
    assert.deepEqual([...snapshot.ancestors], [['f', 'absent']]);

    // The user saves `f` after the capture, and an earlier sibling has already landed a file.
    await fs.writeFile(path.join(repo, 'f'), 'saved after the batch started\n');
    await fs.writeFile(path.join(repo, 'other.txt'), 'landed by a sibling\n');

    const merged = await mergeModifyWorkspaces(repo, [straggler], {
      baseBytes: snapshot.bytes,
      baseModes: snapshot.modes,
      baseAncestors: snapshot.ancestors,
    });
    assert.equal(await fs.readFile(path.join(repo, 'f'), 'utf8'), 'saved after the batch started\n');
    assert.equal((await fs.lstat(path.join(repo, 'f'))).isFile(), true);
    const conflict = merged.conflicts.find(entry => entry.rel === 'f/child');
    assert.ok(conflict !== undefined, JSON.stringify(merged.conflicts));
    assert.equal(conflict.kind, 'structural');
    assert.match(conflict.reason, /the repository entry f is a regular file now but was absent when this worker wrote f\/child/);
    assert.deepEqual(conflict.candidates, ['f~child.conflict']);
    assert.equal(await fs.readFile(path.join(repo, 'f~child.conflict'), 'utf8'), 'straggler bytes\n');
    assert.ok(!merged.modified_paths.includes('f/child'), JSON.stringify(merged.modified_paths));
  } finally {
    await fs.rm(repo, { recursive: true, force: true });
  }
});

test('a shell-created directory above a saved repository file survives the merge (R11)', async (t) => {
  // From an empty base, a sibling creates `f/child` with a shell command (`mkdir f && echo A >
  // f/child`) while another sibling edits an unrelated `g.txt`. The shell bypasses the file
  // tools' write-time ancestor record, so the merge used to record the repository's live kind
  // (the user's file) as the pre-batch one and `ensureRepoDir`'d over it. The command's own
  // upper layer is now recorded, so the merge refuses in both orders and keeps the file.
  for (const shellFirst of [true, false]) {
    const label = shellFirst ? 'shell sibling first' : 'other sibling first';
    const repo = await makeRepo('flare-merge-ancestor-shell-');
    try {
      const shelled = makeWorkspace(repo);
      const other = makeWorkspace(repo);
      if (!(await requireOverlayShell(t, shelled))) return;
      const ran = await shelled.shell('mkdir f && echo A > f/child', '.', 30);
      assert.equal(ran.isError, false, `${label}: ${ran.content}`);
      assert.deepEqual([...shelled.ancestorSnapshots], [['f', 'absent']], label);
      const edited = await other.write('g.txt', 'sibling edit\n');
      assert.equal(edited.isError, false, `${label}: ${edited.content}`);

      const userBytes = 'the user saved this file\n';
      await fs.writeFile(path.join(repo, 'f'), userBytes);

      const merged = await mergeModifyWorkspaces(repo, shellFirst ? [shelled, other] : [other, shelled]);
      // The repository's file is untouched and still a file.
      const stat = await fs.lstat(path.join(repo, 'f'));
      assert.equal(stat.isFile(), true, `${label}: f must still be a regular file`);
      assert.equal(await fs.readFile(path.join(repo, 'f'), 'utf8'), userBytes, label);
      // The change is a structural conflict that preserves the shell's bytes.
      const conflict = merged.conflicts.find(entry => entry.rel === 'f/child');
      assert.ok(conflict !== undefined, `${label}: ${JSON.stringify(merged.conflicts)}`);
      assert.equal(conflict.kind, 'structural');
      assert.match(conflict.reason, /the repository entry f is a regular file now but was absent when this worker wrote f\/child; kept the repository's entry and preserved this change as f~child\.conflict/);
      assert.deepEqual(conflict.candidates, ['f~child.conflict']);
      assert.equal(await fs.readFile(path.join(repo, 'f~child.conflict'), 'utf8'), 'A\n', label);
      assert.ok(!merged.modified_paths.includes('f/child'), `${label}: ${JSON.stringify(merged.modified_paths)}`);
      assert.ok(merged.modified_paths.includes('f~child.conflict'), label);
      // The unrelated sibling file landed and nothing else conflicted.
      assert.equal(await fs.readFile(path.join(repo, 'g.txt'), 'utf8'), 'sibling edit\n', label);
      assert.equal(merged.conflicts.length, 1, `${label}: ${JSON.stringify(merged.conflicts)}`);
    } finally {
      await fs.rm(repo, { recursive: true, force: true });
    }
  }
});

test('a symlink proposal and a descendant proposal are a structural conflict in both merge orders (H09)', async () => {
  // One sibling proposes `f` as a symlink while another writes `f/child`. The link needs `f`
  // to be a link, the descendant needs it to be a directory: applied in either order one
  // silently `rm -rf`'d the other. The directory form owns the path, the link target
  // survives as a candidate, and both sides are reported with their owners.
  const owners = [
    { callId: 'call-link', task: 'Link f' },
    { callId: 'call-child', task: 'Write f/child' },
  ];
  for (const linkFirst of [true, false]) {
    const label = linkFirst ? 'link first' : 'child first';
    const repo = await makeRepo('flare-merge-symlink-');
    try {
      const linkWorkspace = makeWorkspace(repo);
      const childWorkspace = makeWorkspace(repo);
      await fs.symlink('target.txt', path.join(linkWorkspace.upper, 'f'));
      const nested = await childWorkspace.write('f/child', 'child bytes\n');
      assert.equal(nested.isError, false, `${label}: ${nested.content}`);

      const workspaces = linkFirst ? [linkWorkspace, childWorkspace] : [childWorkspace, linkWorkspace];
      const orderOwners = linkFirst ? [owners[0], owners[1]] : [owners[1], owners[0]];
      const merged = await mergeModifyWorkspaces(repo, workspaces, { owners: orderOwners });

      const linkConflict = merged.conflicts.find(conflict => conflict.rel === 'f');
      const childConflict = merged.conflicts.find(conflict => conflict.rel === 'f/child');
      assert.ok(linkConflict !== undefined, `${label}: ${JSON.stringify(merged.conflicts)}`);
      assert.ok(childConflict !== undefined, `${label}: ${JSON.stringify(merged.conflicts)}`);
      assert.equal(linkConflict.kind, 'structural');
      assert.equal(childConflict.kind, 'structural');
      assert.match(linkConflict.reason, /f\/child needs f to be a directory; kept the directory and preserved this symlink as f\.conflict/);
      assert.match(childConflict.reason, /sibling symlink f cannot share this path/);
      assert.deepEqual(linkConflict.candidates, ['f.conflict']);
      assert.deepEqual(childConflict.candidates, ['f.conflict']);
      assert.equal(linkConflict.owner.callId, 'call-link');
      assert.equal(childConflict.owner.callId, 'call-child');

      // The directory form landed with the child's bytes, and the link target was preserved
      // as the candidate instead of being applied (or dropped).
      assert.equal((await fs.lstat(path.join(repo, 'f'))).isDirectory(), true, label);
      assert.equal(await fs.readFile(path.join(repo, 'f', 'child'), 'utf8'), 'child bytes\n', label);
      assert.equal(await fs.readFile(path.join(repo, 'f.conflict'), 'utf8'), 'target.txt', label);
      assert.ok(!merged.modified_paths.includes('f'), `${label}: ${JSON.stringify(merged.modified_paths)}`);
      assert.ok(merged.modified_paths.includes('f/child'), label);
      assert.ok(merged.modified_paths.includes('f.conflict'), label);
    } finally {
      await fs.rm(repo, { recursive: true, force: true });
    }
  }
});

test('a sibling landed before the flush still meets a late sibling as a structural conflict (H08)', async () => {
  // A batch that flushes settles the siblings that reported; a straggler then merges alone.
  // The landed paths an earlier settlement already put in the repository have to take part
  // in its structural check, or `f` and `f/child` replace one another with no conflict at
  // all — in either order, and with the same result a one-shot merge produces.
  const owners = [
    { callId: 'call-a', task: 'Landed sibling' },
    { callId: 'call-b', task: 'Late sibling' },
  ];
  for (const fileLanded of [true, false]) {
    const label = fileLanded ? 'file landed first' : 'subtree landed first';
    const repo = await makeRepo('flare-merge-landed-');
    try {
      const landedWorkspace = makeWorkspace(repo);
      const lateWorkspace = makeWorkspace(repo);
      if (fileLanded) {
        // Both worktrees are written while the repository is still empty, exactly as two
        // siblings of one turn see it.
        assert.equal((await landedWorkspace.write('f', 'landed file bytes\n')).isError, false, label);
        assert.equal((await lateWorkspace.write('f/child', 'late child bytes\n')).isError, false, label);
        const applied = await landedWorkspace.applyToRepo();
        assert.deepEqual(applied.modified_paths, ['f'], label);
        assert.equal((await fs.lstat(path.join(repo, 'f'))).isFile(), true, label);
      } else {
        assert.equal((await landedWorkspace.write('f/child', 'landed child bytes\n')).isError, false, label);
        assert.equal((await lateWorkspace.write('f', 'late file bytes\n')).isError, false, label);
        const applied = await landedWorkspace.applyToRepo();
        assert.deepEqual(applied.modified_paths, ['f/child'], label);
      }

      const merged = await mergeModifyWorkspaces(repo, [lateWorkspace], {
        owners: [owners[1]],
        landed: new Map([[fileLanded ? 'f' : 'f/child', owners[0]]]),
      });

      const structural = merged.conflicts.filter(conflict => conflict.kind === 'structural');
      const lateConflict = structural.find(conflict => conflict.owner?.callId === 'call-b');
      const landedConflict = structural.find(conflict => conflict.owner?.callId === 'call-a');
      assert.ok(lateConflict !== undefined, `${label}: ${JSON.stringify(merged.conflicts)}`);
      assert.ok(landedConflict !== undefined, `${label}: ${JSON.stringify(merged.conflicts)}`);

      // The directory form owns `f`, whichever sibling landed first…
      assert.equal((await fs.lstat(path.join(repo, 'f'))).isDirectory(), true, label);
      assert.equal(
        await fs.readFile(path.join(repo, 'f', 'child'), 'utf8'),
        fileLanded ? 'late child bytes\n' : 'landed child bytes\n',
        label,
      );
      // …and the leaf that could not keep its path survived as a candidate.
      assert.deepEqual(lateConflict.candidates, ['f.conflict'], label);
      assert.deepEqual(landedConflict.candidates, ['f.conflict'], label);
      assert.equal(
        await fs.readFile(path.join(repo, 'f.conflict'), 'utf8'),
        fileLanded ? 'landed file bytes\n' : 'late file bytes\n',
        label,
      );
      // The leaf that lost the path reports which landed path needed `f` to be a directory;
      // the landed side reports the sibling leaf that could not share its path.
      assert.match(
        landedConflict.reason,
        fileLanded
          ? /f\/child needs f to be a directory; kept the directory and preserved this file as f\.conflict/
          : /sibling file f cannot share this path and was preserved as f\.conflict; kept the directory form/,
        label,
      );
      assert.match(
        lateConflict.reason,
        fileLanded
          ? /sibling file f already landed and cannot share this path; preserved it as f\.conflict and kept the directory form/
          : /f\/child already landed and needs f to be a directory; kept the landed directory and preserved this file as f\.conflict/,
        label,
      );
      // `f` did not land as a regular file: the directory form is `f/child` (landed by this
      // merge only when the late sibling is the one that wrote it), and the candidate is.
      assert.ok(!merged.modified_paths.includes('f'), `${label}: ${JSON.stringify(merged.modified_paths)}`);
      assert.equal(merged.modified_paths.includes('f/child'), fileLanded, `${label}: ${JSON.stringify(merged.modified_paths)}`);
      assert.ok(merged.modified_paths.includes('f.conflict'), label);
    } finally {
      await fs.rm(repo, { recursive: true, force: true });
    }
  }
});

test('a late sibling writing the same path an earlier settlement landed still merges its bytes (H08)', async () => {
  // The landed check is structural only: a late edit of the very file a sibling landed is an
  // ordinary three-way merge against the pre-batch base, not a conflict over the path.
  const repo = await makeRepo('flare-merge-landed-same-');
  try {
    await fs.writeFile(path.join(repo, 'lines.txt'), 'one\ntwo\nthree\n');
    const landedWorkspace = makeWorkspace(repo);
    const lateWorkspace = makeWorkspace(repo);
    await landedWorkspace.edit('lines.txt', 'two', 'TWO landed');
    await lateWorkspace.edit('lines.txt', 'two', 'TWO late');
    const snapshot = { bytes: new Map(), modes: new Map(), ancestors: new Map() };
    await captureBaseSnapshot(repo, [landedWorkspace], snapshot);
    await landedWorkspace.applyToRepo();

    const merged = await mergeModifyWorkspaces(repo, [lateWorkspace], {
      baseBytes: snapshot.bytes,
      baseModes: snapshot.modes,
      baseAncestors: snapshot.ancestors,
      landed: new Map([['lines.txt', { callId: 'call-a', task: 'Landed sibling' }]]),
    });
    assert.deepEqual(merged.conflicts.map(conflict => conflict.kind), ['text']);
    const mergedText = await fs.readFile(path.join(repo, 'lines.txt'), 'utf8');
    assert.match(mergedText, /<<<<<<< ours\nTWO landed\n=======\nTWO late\n>>>>>>> theirs/m);
  } finally {
    await fs.rm(repo, { recursive: true, force: true });
  }
});

test('a recreated directory does not wipe a sibling addition beneath it (H10)', async () => {
  // `rm -rf d && mkdir d && touch d/fresh` leaves `d` opaque: the change set names the whole
  // repository directory `d/gone` as deleted. The merge applied that deletion as a recursive
  // `rm`, so a sibling that had just added `d/gone/new` reported it modified and then lost it
  // with the directory. The deletion is now compared against every sibling path beneath it
  // before anything is written: the subtree and both versions survive and both are reported.
  const owners = [
    { callId: 'call-a', task: 'Add d/gone/new' },
    { callId: 'call-b', task: 'Recreate d' },
  ];
  /** A workspace whose upper layer re-created `d` opaquely, as the overlayfs shell does. */
  const recreatedD = async (repo) => {
    const workspace = makeWorkspace(repo);
    await fs.mkdir(path.join(workspace.upper, 'd'), { recursive: true });
    await fs.writeFile(path.join(workspace.upper, 'd', '.wh..wh..opq'), '');
    await fs.writeFile(path.join(workspace.upper, 'd', 'fresh'), 'recreated\n');
    return workspace;
  };
  const seed = async (repo) => {
    await fs.mkdir(path.join(repo, 'd', 'gone'), { recursive: true });
    await fs.writeFile(path.join(repo, 'd', 'gone', 'old'), 'repository old\n');
  };
  const expectKept = async (repo, label) => {
    // The sibling's addition landed…
    assert.equal(await fs.readFile(path.join(repo, 'd', 'gone', 'new'), 'utf8'), 'sibling addition\n', label);
    // …the re-created directory's own file landed…
    assert.equal(await fs.readFile(path.join(repo, 'd', 'fresh'), 'utf8'), 'recreated\n', label);
    // …and the deleted subtree's entry is still there: neither version was destroyed.
    assert.equal(await fs.readFile(path.join(repo, 'd', 'gone', 'old'), 'utf8'), 'repository old\n', label);
  };
  const expectConflicts = (merged, label, siblingModifiedHere) => {
    const structural = merged.conflicts.filter(conflict => conflict.kind === 'structural');
    const deletion = structural.find(conflict => conflict.rel === 'd/gone');
    const sibling = structural.find(conflict => conflict.rel === 'd/gone/new');
    assert.ok(deletion !== undefined, `${label}: ${JSON.stringify(merged.conflicts)}`);
    assert.ok(sibling !== undefined, `${label}: ${JSON.stringify(merged.conflicts)}`);
    assert.match(deletion.reason, /sibling d\/gone\/new lives beneath d\/gone and would have been removed with it; kept d\/gone and both versions/);
    assert.match(sibling.reason, /sibling deletion of d\/gone would have removed this path; kept it/);
    assert.equal(deletion.owner.callId, 'call-b', label);
    assert.equal(sibling.owner.callId, 'call-a', label);
    assert.deepEqual(deletion.candidates, [], label);
    assert.deepEqual(sibling.candidates, [], label);
    // The blocked deletion touched nothing: it is not reported as a changed path.
    assert.ok(!merged.modified_paths.includes('d/gone'), `${label}: ${JSON.stringify(merged.modified_paths)}`);
    // A landed path was already in the repository, so the straggler merge does not claim it.
    assert.equal(
      merged.modified_paths.includes('d/gone/new'),
      siblingModifiedHere,
      `${label}: ${JSON.stringify(merged.modified_paths)}`,
    );
    assert.ok(merged.modified_paths.includes('d/fresh'), `${label}: ${JSON.stringify(merged.modified_paths)}`);
  };

  for (const additionFirst of [true, false]) {
    const label = additionFirst ? 'merge, addition first' : 'merge, deletion first';
    const repo = await makeRepo('flare-merge-subtree-');
    try {
      await seed(repo);
      const addition = makeWorkspace(repo);
      const written = await addition.write('d/gone/new', 'sibling addition\n');
      assert.equal(written.isError, false, `${label}: ${written.content}`);
      const recreated = await recreatedD(repo);
      const changes = (await recreated.changedFiles()).map(change => `${change.kind} ${change.rel}`).sort();
      assert.deepEqual(changes, ['created d/fresh', 'deleted d/gone'], label);
      const workspaces = additionFirst ? [addition, recreated] : [recreated, addition];
      const orderOwners = additionFirst ? [owners[0], owners[1]] : [owners[1], owners[0]];
      const merged = await mergeModifyWorkspaces(repo, workspaces, { owners: orderOwners });
      await expectKept(repo, label);
      expectConflicts(merged, label, true);
    } finally {
      await fs.rm(repo, { recursive: true, force: true });
    }
  }

  // The straggler shape: the addition landed in an earlier settlement of the batch, and the
  // deleting sibling merges alone afterwards. Its landed path is protected the same way.
  {
    const repo = await makeRepo('flare-merge-subtree-landed-');
    try {
      await seed(repo);
      const addition = makeWorkspace(repo);
      const written = await addition.write('d/gone/new', 'sibling addition\n');
      assert.equal(written.isError, false, written.content);
      const applied = await addition.applyToRepo();
      assert.deepEqual(applied.modified_paths, ['d/gone/new']);
      const recreated = await recreatedD(repo);
      const merged = await mergeModifyWorkspaces(repo, [recreated], {
        owners: [owners[1]],
        landed: new Map([['d/gone/new', owners[0]]]),
      });
      await expectKept(repo, 'straggler merge');
      expectConflicts(merged, 'straggler merge', false);
    } finally {
      await fs.rm(repo, { recursive: true, force: true });
    }
  }
});

test('a file and a symlink proposed at the same path are a structural conflict in both merge orders (R13)', async () => {
  // Sibling A writes the regular file `f`; sibling B proposes `f` as a symlink to
  // `target.txt`. Applied one after the other the second silently destroyed the first: the
  // symlink branch `rm -rf`d A's file, and in the other order A's bytes were written
  // *through* B's link into `target.txt` with no conflict reported at all. The regular file
  // owns the path in both orders, both proposals survive as candidates (the file's bytes and
  // the link's target text), `target.txt` is never written through, and both owners are told.
  const owners = [
    { callId: 'call-file', task: 'Write file f' },
    { callId: 'call-link', task: 'Link f' },
  ];
  for (const fileFirst of [true, false]) {
    const label = fileFirst ? 'file first' : 'symlink first';
    const repo = await makeRepo('flare-merge-same-path-');
    try {
      await fs.writeFile(path.join(repo, 'target.txt'), 'target sentinel\n');
      const fileWorkspace = makeWorkspace(repo);
      const linkWorkspace = makeWorkspace(repo);
      const written = await fileWorkspace.write('f', 'file sibling bytes\n');
      assert.equal(written.isError, false, `${label}: ${written.content}`);
      await fs.symlink('target.txt', path.join(linkWorkspace.upper, 'f'));

      const workspaces = fileFirst ? [fileWorkspace, linkWorkspace] : [linkWorkspace, fileWorkspace];
      const orderOwners = fileFirst ? [owners[0], owners[1]] : [owners[1], owners[0]];
      const merged = await mergeModifyWorkspaces(repo, workspaces, { owners: orderOwners });

      const atPath = merged.conflicts.filter(entry => entry.rel === 'f');
      const fileConflict = atPath.find(entry => entry.owner?.callId === 'call-file');
      const linkConflict = atPath.find(entry => entry.owner?.callId === 'call-link');
      assert.ok(fileConflict !== undefined, `${label}: ${JSON.stringify(merged.conflicts)}`);
      assert.ok(linkConflict !== undefined, `${label}: ${JSON.stringify(merged.conflicts)}`);
      assert.equal(fileConflict.kind, 'structural', label);
      assert.equal(linkConflict.kind, 'structural', label);
      assert.match(
        fileConflict.reason,
        /sibling symlink f \(-> target\.txt\) cannot share this path with sibling file f; kept the file at f and preserved both proposals as f\.conflict, f\.conflict\.1$/,
        label,
      );
      assert.match(
        linkConflict.reason,
        /sibling file f cannot share this path with this symlink \(-> target\.txt\); kept the file and preserved both proposals as f\.conflict, f\.conflict\.1$/,
        label,
      );
      assert.deepEqual(fileConflict.candidates, ['f.conflict', 'f.conflict.1'], label);
      assert.deepEqual(linkConflict.candidates, ['f.conflict', 'f.conflict.1'], label);

      // The regular file owns the path in either order…
      assert.equal((await fs.lstat(path.join(repo, 'f'))).isFile(), true, `${label}: expected the regular file to own f`);
      assert.equal(await fs.readFile(path.join(repo, 'f'), 'utf8'), 'file sibling bytes\n', label);
      // …the sibling's link target was never written through…
      assert.equal(await fs.readFile(path.join(repo, 'target.txt'), 'utf8'), 'target sentinel\n', label);
      // …and both proposals were preserved: the file's bytes and the link's target text.
      assert.equal(await fs.readFile(path.join(repo, 'f.conflict'), 'utf8'), 'file sibling bytes\n', label);
      assert.equal(await fs.readFile(path.join(repo, 'f.conflict.1'), 'utf8'), 'target.txt', label);
      assert.ok(merged.modified_paths.includes('f'), label);
      assert.ok(merged.modified_paths.includes('f.conflict'), label);
      assert.ok(merged.modified_paths.includes('f.conflict.1'), label);
    } finally {
      await fs.rm(repo, { recursive: true, force: true });
    }
  }
});

test('a late symlink meeting a landed regular file at the same path keeps the file (R13)', async () => {
  // A sibling that reports after the batch flushed merges alone: its symlink proposal at a
  // path an earlier settlement landed as a regular file used to `rm -rf` that file with no
  // conflict. The landed file owns the path; the link target survives as a candidate.
  const repo = await makeRepo('flare-merge-landed-type-link-');
  try {
    await fs.writeFile(path.join(repo, 'f'), 'landed file bytes\n');
    const late = makeWorkspace(repo);
    await fs.symlink('target.txt', path.join(late.upper, 'f'));
    const merged = await mergeModifyWorkspaces(repo, [late], {
      owners: [{ callId: 'call-late', task: 'Link f' }],
      landed: new Map([['f', { callId: 'call-landed', task: 'Wrote f' }]]),
    });

    const lateConflict = merged.conflicts.find(entry => entry.owner?.callId === 'call-late');
    const landedConflict = merged.conflicts.find(entry => entry.owner?.callId === 'call-landed');
    assert.ok(lateConflict !== undefined, JSON.stringify(merged.conflicts));
    assert.ok(landedConflict !== undefined, JSON.stringify(merged.conflicts));
    assert.equal(lateConflict.kind, 'structural');
    assert.match(lateConflict.reason, /sibling file f already landed at this path; kept the file and preserved this symlink as f\.conflict$/);
    assert.deepEqual(lateConflict.candidates, ['f.conflict']);
    assert.match(landedConflict.reason, /sibling symlink f cannot share this path; kept the landed file and preserved the symlink target as f\.conflict$/);

    assert.equal((await fs.lstat(path.join(repo, 'f'))).isFile(), true, JSON.stringify(merged.conflicts));
    assert.equal(await fs.readFile(path.join(repo, 'f'), 'utf8'), 'landed file bytes\n');
    assert.equal(await fs.readFile(path.join(repo, 'f.conflict'), 'utf8'), 'target.txt');
    assert.ok(!merged.modified_paths.includes('f'));
    assert.ok(merged.modified_paths.includes('f.conflict'));
  } finally {
    await fs.rm(repo, { recursive: true, force: true });
  }
});

test('a late regular file meeting a landed symlink owns the path and preserves the link target (R13)', async () => {
  // The other direction: the landed entry is the symlink and the late sibling writes a
  // regular file at the same path. Writing it through the link would have landed the bytes
  // in `target.txt` (a file the change never named); the link target is preserved as a
  // candidate, the link is replaced, and the regular file lands at its own path.
  const repo = await makeRepo('flare-merge-landed-type-file-');
  try {
    await fs.writeFile(path.join(repo, 'target.txt'), 'target sentinel\n');
    await fs.symlink('target.txt', path.join(repo, 'f'));
    const late = makeWorkspace(repo);
    // Straight into the overlay: the repository's symlink would shadow the path in the
    // merged view, so the proposal is written as an upper regular file.
    await fs.writeFile(path.join(late.upper, 'f'), 'late file bytes\n');
    const merged = await mergeModifyWorkspaces(repo, [late], {
      owners: [{ callId: 'call-late', task: 'Write file f' }],
      landed: new Map([['f', { callId: 'call-landed', task: 'Linked f' }]]),
    });

    const lateConflict = merged.conflicts.find(entry => entry.owner?.callId === 'call-late');
    const landedConflict = merged.conflicts.find(entry => entry.owner?.callId === 'call-landed');
    assert.ok(lateConflict !== undefined, JSON.stringify(merged.conflicts));
    assert.ok(landedConflict !== undefined, JSON.stringify(merged.conflicts));
    assert.equal(lateConflict.kind, 'structural');
    assert.match(lateConflict.reason, /sibling symlink f already landed at this path; kept the regular file and preserved the landed symlink as f\.conflict$/);
    assert.match(landedConflict.reason, /sibling file f cannot share this path with the landed symlink; kept the regular file and preserved this symlink as f\.conflict$/);
    assert.deepEqual(lateConflict.candidates, ['f.conflict']);

    assert.equal((await fs.lstat(path.join(repo, 'f'))).isFile(), true, JSON.stringify(merged.conflicts));
    assert.equal(await fs.readFile(path.join(repo, 'f'), 'utf8'), 'late file bytes\n');
    assert.equal(await fs.readFile(path.join(repo, 'f.conflict'), 'utf8'), 'target.txt');
    assert.equal(await fs.readFile(path.join(repo, 'target.txt'), 'utf8'), 'target sentinel\n');
    assert.ok(merged.modified_paths.includes('f'));
    assert.ok(merged.modified_paths.includes('f.conflict'));
  } finally {
    await fs.rm(repo, { recursive: true, force: true });
  }
});

test('a regular-file write replaces a live symlink at its path instead of writing through it (R13)', async () => {
  // A sibling's regular-file proposal at a path the repository holds as a symlink: `writeFile`
  // followed the link and landed the bytes in `target.txt` while `f` still pointed at it.
  // The regular file replaces the link and the target keeps its own bytes.
  const repo = await makeRepo('flare-merge-write-through-link-');
  try {
    await fs.writeFile(path.join(repo, 'target.txt'), 'target sentinel\n');
    await fs.symlink('target.txt', path.join(repo, 'f'));
    const workspace = makeWorkspace(repo);
    await fs.writeFile(path.join(workspace.upper, 'f'), 'proposed file bytes\n');

    const merged = await mergeModifyWorkspaces(repo, [workspace]);

    assert.equal((await fs.lstat(path.join(repo, 'f'))).isFile(), true, JSON.stringify(merged.conflicts));
    assert.equal(await fs.readFile(path.join(repo, 'f'), 'utf8'), 'proposed file bytes\n');
    assert.equal(await fs.readFile(path.join(repo, 'target.txt'), 'utf8'), 'target sentinel\n');
    assert.ok(merged.modified_paths.includes('f'));
  } finally {
    await fs.rm(repo, { recursive: true, force: true });
  }
});

test('a directory the editor created at a staged path survives the merge in both orders (R12)', async () => {
  // Empty base: sibling A stages the regular file `f` and sibling B writes an unrelated
  // `g.txt`. Before the merge the editor creates the directory `f` holding `f/saved.txt` at
  // A's path. The merge used to `rm -rf` that directory for A's file; it now keeps the
  // editor's directory, preserves A's bytes beside it as a candidate, reports the conflict
  // with A's owner, and still lands the unrelated sibling.
  const owners = [
    { callId: 'call-file', task: 'Write f' },
    { callId: 'call-other', task: 'Write g.txt' },
  ];
  for (const fileFirst of [true, false]) {
    const label = fileFirst ? 'file sibling first' : 'other sibling first';
    const repo = await makeRepo('flare-merge-dest-dir-');
    try {
      await fs.writeFile(path.join(repo, 'keep.txt'), 'keep\n');
      const fileWorkspace = makeWorkspace(repo);
      const otherWorkspace = makeWorkspace(repo);
      const staged = await fileWorkspace.write('f', 'the worker bytes\n');
      assert.equal(staged.isError, false, `${label}: ${staged.content}`);
      assert.equal(fileWorkspace.baseSnapshots.get('f')?.kind, 'absent', label);
      const other = await otherWorkspace.write('g.txt', 'sibling g\n');
      assert.equal(other.isError, false, `${label}: ${other.content}`);

      // The editor creates a directory at A's path and saves a file inside it.
      await fs.mkdir(path.join(repo, 'f'), { recursive: true });
      await fs.writeFile(path.join(repo, 'f', 'saved.txt'), 'the editor saved this\n');

      const workspaces = fileFirst ? [fileWorkspace, otherWorkspace] : [otherWorkspace, fileWorkspace];
      const orderOwners = fileFirst ? [owners[0], owners[1]] : [owners[1], owners[0]];
      const merged = await mergeModifyWorkspaces(repo, workspaces, { owners: orderOwners });

      // The editor's directory and its file are untouched…
      assert.equal((await fs.lstat(path.join(repo, 'f'))).isDirectory(), true, label);
      assert.equal(await fs.readFile(path.join(repo, 'f', 'saved.txt'), 'utf8'), 'the editor saved this\n', label);
      // …the conflict names A and preserves A's bytes beside the directory…
      const conflict = merged.conflicts.find(entry => entry.rel === 'f');
      assert.ok(conflict !== undefined, `${label}: ${JSON.stringify(merged.conflicts)}`);
      assert.equal(conflict.kind, 'structural', label);
      assert.match(
        conflict.reason,
        /the repository holds a directory at f that appeared after this worker staged the change; kept the directory and preserved this change as f\.conflict/,
        label,
      );
      assert.deepEqual(conflict.candidates, ['f.conflict'], label);
      assert.equal(conflict.owner.callId, 'call-file', label);
      assert.equal(await fs.readFile(path.join(repo, 'f.conflict'), 'utf8'), 'the worker bytes\n', label);
      // …`f` did not land, and the unrelated siblings did.
      assert.ok(!merged.modified_paths.includes('f'), `${label}: ${JSON.stringify(merged.modified_paths)}`);
      assert.ok(merged.modified_paths.includes('f.conflict'), label);
      assert.equal(await fs.readFile(path.join(repo, 'g.txt'), 'utf8'), 'sibling g\n', label);
      assert.equal(await fs.readFile(path.join(repo, 'keep.txt'), 'utf8'), 'keep\n', label);
    } finally {
      await fs.rm(repo, { recursive: true, force: true });
    }
  }
});

test('a re-created directory keeps the files the editor saved under it in the merge too (R14)', async (t) => {
  // `rm -rf d && mkdir d && touch d/fresh` deletes the repository's `d`; the editor then saves
  // `d/new.txt` (and edits `d/old.txt`) before the batch merges. The overlay recorded the tree
  // it removed, so the merge deletes only what stood there then and keeps the editor's files,
  // reporting them as conflicts of the sibling whose removal they survived.
  const owners = [
    { callId: 'call-a', task: 'Edit g.txt' },
    { callId: 'call-b', task: 'Recreate d' },
  ];
  const seed = async (repo) => {
    await fs.mkdir(path.join(repo, 'd', 'gone'), { recursive: true });
    await fs.writeFile(path.join(repo, 'd', 'old.txt'), 'repository old\n');
    await fs.writeFile(path.join(repo, 'd', 'gone', 'old.txt'), 'deleted with the subtree\n');
    await fs.writeFile(path.join(repo, 'g.txt'), 'unrelated repository file\n');
  };
  for (const deletedFirst of [true, false]) {
    const label = deletedFirst ? 'merge, deleting sibling first' : 'merge, deleting sibling last';
    const repo = await makeRepo('flare-merge-editor-added-');
    try {
      await seed(repo);
      const deleting = makeWorkspace(repo);
      if (!(await requireOverlayShell(t, deleting))) return;
      const removed = await deleting.shell('rm -rf d && mkdir d && touch d/fresh', '.', 30);
      assert.equal(removed.isError, false, `${label}: ${removed.content}`);
      assert.equal(deleting.deletionScopes.has('d'), true, `${label}: scope captured`);
      // The editor saves a file under the re-created directory and changes one the worker
      // deleted, after the removal and before the merge.
      await fs.writeFile(path.join(repo, 'd', 'new.txt'), 'editor added after the removal\n');
      await fs.writeFile(path.join(repo, 'd', 'old.txt'), 'editor changed this after the removal\n');
      const sibling = makeWorkspace(repo);
      const written = await sibling.write('g.txt', 'edited by a sibling\n');
      assert.equal(written.isError, false, `${label}: ${written.content}`);

      const workspaces = deletedFirst ? [deleting, sibling] : [sibling, deleting];
      const orderOwners = deletedFirst ? [owners[1], owners[0]] : [owners[0], owners[1]];
      const merged = await mergeModifyWorkspaces(repo, workspaces, { owners: orderOwners });

      // The editor's files survive…
      assert.equal(await fs.readFile(path.join(repo, 'd', 'new.txt'), 'utf8'), 'editor added after the removal\n', label);
      assert.equal(await fs.readFile(path.join(repo, 'd', 'old.txt'), 'utf8'), 'editor changed this after the removal\n', label);
      // …the entries that stood there when the tree was removed (and are unchanged) are gone…
      assert.equal(await fs.readFile(path.join(repo, 'd', 'gone', 'old.txt')).catch(() => undefined), undefined, label);
      // …the re-created directory's own file and the sibling's edit landed.
      assert.equal(await fs.readFile(path.join(repo, 'd', 'fresh'), 'utf8'), '', label);
      assert.equal(await fs.readFile(path.join(repo, 'g.txt'), 'utf8'), 'edited by a sibling\n', label);

      // Both preserved entries are reported against the sibling that removed the tree.
      const structural = merged.conflicts.filter(conflict => conflict.kind === 'structural');
      assert.deepEqual(structural.map(conflict => conflict.rel).sort(), ['d/new.txt', 'd/old.txt'], label);
      for (const conflict of structural) {
        assert.equal(conflict.owner.callId, 'call-b', label);
        assert.deepEqual(conflict.candidates, [], label);
      }
      const added = structural.find(conflict => conflict.rel === 'd/new.txt');
      assert.match(added.reason, /the repository entry d\/new\.txt was added after this worker removed d; kept it/, label);
      const modified = structural.find(conflict => conflict.rel === 'd/old.txt');
      assert.match(modified.reason, /the repository entry d\/old\.txt was changed after this worker removed d; kept it/, label);
      // The preserved entries are not claimed as changes of this merge.
      assert.ok(!merged.modified_paths.includes('d/new.txt'), `${label}: ${JSON.stringify(merged.modified_paths)}`);
      assert.ok(!merged.modified_paths.includes('d/old.txt'), `${label}: ${JSON.stringify(merged.modified_paths)}`);
      assert.ok(merged.modified_paths.includes('d/fresh'), `${label}: ${JSON.stringify(merged.modified_paths)}`);
      assert.ok(merged.modified_paths.includes('d/gone'), `${label}: ${JSON.stringify(merged.modified_paths)}`);
    } finally {
      await fs.rm(repo, { recursive: true, force: true });
    }
  }
});

/**
 * Run one scenario through BOTH apply paths — the single-workspace `applyToRepo()` and the
 * parallel `mergeModifyWorkspaces([workspace])` — each on its own fresh repository, so a
 * finding that only reproduced in one of them is asserted in both (Round-4 structural
 * unification: one engine serves both).
 *
 * A scenario whose `arrange` runs an overlay shell needs unprivileged user namespaces, which
 * some CI runners refuse (`unshare: write failed /proc/self/uid_map`): pass the test context
 * as `t` to probe that availability once in a throwaway workspace and skip the test when the
 * overlay mount cannot start, leaving the scenario untouched where `unshare` works.
 *
 * @param {string} prefix scratch-repo prefix
 * @param {(repo: string, workspace: any, mode: 'single' | 'parallel') => Promise<void>} arrange
 * @param {(repo: string, applied: any, mode: 'single' | 'parallel') => Promise<void>} assertApplied
 * @param {import('node:test').TestContext} [t] test context for the overlay-shell probe
 */
async function onBothApplyPaths(prefix, arrange, assertApplied, t = undefined) {
  if (t !== undefined) {
    const probeRepo = await makeRepo(`${prefix}probe-`);
    let available = true;
    try {
      const probe = makeWorkspace(probeRepo);
      available = await requireOverlayShell(t, probe);
      if (available) await probe.dispose().catch(() => {});
    } finally {
      await fs.rm(probeRepo, { recursive: true, force: true });
    }
    if (!available) return;
  }
  for (const mode of ['single', 'parallel']) {
    const repo = await makeRepo(prefix);
    try {
      const workspace = makeWorkspace(repo);
      await arrange(repo, workspace, mode);
      const applied = mode === 'single'
        ? await workspace.applyToRepo()
        : await mergeModifyWorkspaces(repo, [workspace]);
      await assertApplied(repo, applied, mode);
    } finally {
      await fs.rm(repo, { recursive: true, force: true });
    }
  }
}

test('a staged file never replaces a live symlink or writes through it (T10)', async () => {
  // The worker stages `f` at a path the repository does not hold; the editor creates
  // `target` and a link `f -> target` before the apply. `writeFile` followed the link and
  // landed the worker's bytes in `target`, destroying the editor's file with no conflict.
  await onBothApplyPaths(
    'flare-t10-',
    async (repo, workspace) => {
      const wrote = await workspace.write('f', 'worker bytes\n');
      assert.equal(wrote.isError, false, wrote.content);
      await fs.writeFile(path.join(repo, 'target'), 'user data\n');
      await fs.symlink('target', path.join(repo, 'f'));
    },
    async (repo, applied, mode) => {
      // The link is intact and its target still holds the editor's bytes.
      assert.equal((await fs.lstat(path.join(repo, 'f'))).isSymbolicLink(), true, mode);
      assert.equal(await fs.readlink(path.join(repo, 'f')), 'target', mode);
      assert.equal(await fs.readFile(path.join(repo, 'target'), 'utf8'), 'user data\n', mode);
      // The conflict is structural and the worker's bytes are preserved as a candidate.
      const conflict = applied.conflicts.find(entry => entry.rel === 'f');
      assert.ok(conflict !== undefined, `${mode}: ${JSON.stringify(applied.conflicts)}`);
      assert.equal(conflict.kind, 'structural', mode);
      assert.match(conflict.reason, /the repository holds the symlink f -> target/, mode);
      assert.deepEqual(conflict.candidates, ['f.conflict'], mode);
      assert.equal(await fs.readFile(path.join(repo, 'f.conflict'), 'utf8'), 'worker bytes\n', mode);
      assert.equal(applied.modified_paths.includes('f'), false, `${mode}: ${JSON.stringify(applied.modified_paths)}`);
      assert.equal(applied.modified_paths.includes('f.conflict'), true, mode);
    },
  );
});

test('a staged symlink keeps a regular file the editor saved at its path (T11)', async () => {
  // The worker stages `f -> target.txt` where the repository holds nothing; the editor
  // saves a regular file `f` before the apply. The link used to `rm` the file silently.
  await onBothApplyPaths(
    'flare-t11-link-over-file-',
    async (repo, workspace) => {
      await fs.writeFile(path.join(repo, 'target.txt'), 'target sentinel\n');
      await fs.symlink('target.txt', path.join(workspace.upper, 'f'));
      await workspace.recordBaseSnapshot('f');
      assert.equal(workspace.baseSnapshots.get('f')?.kind, 'absent');
      await fs.writeFile(path.join(repo, 'f'), 'user file\n');
    },
    async (repo, applied, mode) => {
      assert.equal((await fs.lstat(path.join(repo, 'f'))).isFile(), true, mode);
      assert.equal(await fs.readFile(path.join(repo, 'f'), 'utf8'), 'user file\n', mode);
      assert.equal(await fs.readFile(path.join(repo, 'target.txt'), 'utf8'), 'target sentinel\n', mode);
      const conflict = applied.conflicts.find(entry => entry.rel === 'f');
      assert.ok(conflict !== undefined, `${mode}: ${JSON.stringify(applied.conflicts)}`);
      assert.equal(conflict.kind, 'structural', mode);
      assert.deepEqual(conflict.candidates, ['f.conflict'], mode);
      assert.equal(await fs.readFile(path.join(repo, 'f.conflict'), 'utf8'), 'target.txt', mode);
      assert.equal(applied.modified_paths.includes('f'), false, mode);
      assert.equal(applied.modified_paths.includes('f.conflict'), true, mode);
    },
  );
});

test('a staged symlink does not displace a link the editor retargeted (T11)', async () => {
  // The repository held `f -> old.txt`; the worker staged `f -> new.txt`; the editor moved
  // the link to `user.txt` meanwhile. The editor's link stays and both targets survive.
  await onBothApplyPaths(
    'flare-t11-link-retarget-',
    async (repo, workspace) => {
      for (const name of ['old.txt', 'new.txt', 'user.txt']) {
        await fs.writeFile(path.join(repo, name), `${name}\n`);
      }
      await fs.symlink('old.txt', path.join(repo, 'f'));
      await fs.symlink('new.txt', path.join(workspace.upper, 'f'));
      await workspace.recordBaseSnapshot('f');
      assert.equal(workspace.baseSnapshots.get('f')?.linkTarget, 'old.txt');
      await fs.rm(path.join(repo, 'f'));
      await fs.symlink('user.txt', path.join(repo, 'f'));
    },
    async (repo, applied, mode) => {
      assert.equal(await fs.readlink(path.join(repo, 'f')), 'user.txt', mode);
      const conflict = applied.conflicts.find(entry => entry.rel === 'f');
      assert.ok(conflict !== undefined, `${mode}: ${JSON.stringify(applied.conflicts)}`);
      assert.equal(conflict.kind, 'structural', mode);
      // The worker's target and the editor's old base target are both preserved.
      assert.equal(conflict.candidates.includes('f.conflict'), true, mode);
      assert.equal(await fs.readFile(path.join(repo, 'f.conflict'), 'utf8'), 'new.txt', mode);
      assert.equal(conflict.candidates.includes('f.base'), true, mode);
      assert.equal(await fs.readFile(path.join(repo, 'f.base'), 'utf8'), 'old.txt', mode);
    },
  );
});

test('divergent sibling symlinks are a conflict and every target survives (T11)', async () => {
  // Two siblings stage `f -> a.txt` and `f -> b.txt`: the second link used to win silently.
  for (const order of [{ label: 'a first', indexes: [0, 1] }, { label: 'b first', indexes: [1, 0] }]) {
    const repo = await makeRepo('flare-t11-two-links-');
    try {
      for (const name of ['a.txt', 'b.txt']) await fs.writeFile(path.join(repo, name), `${name}\n`);
      const workspaces = [];
      const targets = ['a.txt', 'b.txt'];
      for (const target of targets) {
        const workspace = makeWorkspace(repo);
        await fs.symlink(target, path.join(workspace.upper, 'f'));
        await workspace.recordBaseSnapshot('f');
        workspaces.push(workspace);
      }
      const owners = [
        { callId: 'call-a', task: 'Link to a.txt' },
        { callId: 'call-b', task: 'Link to b.txt' },
      ];
      const merged = await mergeModifyWorkspaces(
        repo,
        order.indexes.map(index => workspaces[index]),
        { owners: order.indexes.map(index => owners[index]) },
      );
      const winnerTarget = order.indexes[0] === 0 ? 'a.txt' : 'b.txt';
      const loserTarget = order.indexes[0] === 0 ? 'b.txt' : 'a.txt';
      assert.equal(await fs.readlink(path.join(repo, 'f')), winnerTarget, order.label);
      const conflict = merged.conflicts.find(entry => entry.rel === 'f');
      assert.ok(conflict !== undefined, `${order.label}: ${JSON.stringify(merged.conflicts)}`);
      assert.equal(conflict.kind, 'structural', order.label);
      assert.deepEqual(conflict.candidates, ['f.conflict'], order.label);
      assert.equal(await fs.readFile(path.join(repo, 'f.conflict'), 'utf8'), loserTarget, order.label);
      assert.equal(conflict.owner.callId, order.indexes[0] === 0 ? 'call-b' : 'call-a', order.label);
      // Twice: the loser's report and the winner's, so both siblings are told.
      assert.equal(merged.conflicts.filter(entry => entry.rel === 'f').length, 2, order.label);
    } finally {
      await fs.rm(repo, { recursive: true, force: true });
    }
  }

  // Identical targets converge: one link lands and no conflict is raised.
  const repo = await makeRepo('flare-t11-same-link-');
  try {
    await fs.writeFile(path.join(repo, 'a.txt'), 'a\n');
    const first = makeWorkspace(repo);
    const second = makeWorkspace(repo);
    for (const workspace of [first, second]) {
      await fs.symlink('a.txt', path.join(workspace.upper, 'f'));
      await workspace.recordBaseSnapshot('f');
    }
    const merged = await mergeModifyWorkspaces(repo, [first, second]);
    assert.deepEqual(merged.conflicts, []);
    assert.equal(await fs.readlink(path.join(repo, 'f')), 'a.txt');
    assert.equal(merged.modified_paths.includes('f'), true);
  } finally {
    await fs.rm(repo, { recursive: true, force: true });
  }
});

test('two late regular-file siblings over a landed symlink both report and keep their bytes (T11)', async () => {
  // An earlier settlement landed `f -> target.txt`. Two late siblings each propose a regular
  // file `f`: the second used to convert the landed entry again and overwrite the first.
  const repo = await makeRepo('flare-t11-landed-link-two-files-');
  try {
    await fs.writeFile(path.join(repo, 'target.txt'), 'landed target\n');
    await fs.symlink('target.txt', path.join(repo, 'f'));
    const landedOwner = { callId: 'call-landed', task: 'Land the symlink' };
    const ownerA = { callId: 'call-a', task: 'Write file A' };
    const ownerB = { callId: 'call-b', task: 'Write file B' };
    const lateA = makeWorkspace(repo);
    const lateB = makeWorkspace(repo);
    await fs.writeFile(path.join(lateA.upper, 'f'), 'file A\n');
    await lateA.recordBaseSnapshot('f');
    await fs.writeFile(path.join(lateB.upper, 'f'), 'file B\n');
    await lateB.recordBaseSnapshot('f');

    const merged = await mergeModifyWorkspaces(repo, [lateA, lateB], {
      owners: [ownerA, ownerB],
      landed: new Map([['f', landedOwner]]),
    });

    // The landed symlink's target was preserved when the path became a regular file.
    const conversion = merged.conflicts.find(entry => entry.owner?.callId === 'call-a');
    assert.ok(conversion !== undefined, JSON.stringify(merged.conflicts));
    assert.equal(conversion.kind, 'structural');
    assert.equal(await fs.readFile(path.join(repo, 'f.conflict'), 'utf8'), 'target.txt');
    assert.equal(await fs.readFile(path.join(repo, 'target.txt'), 'utf8'), 'landed target\n');

    // The second late sibling's proposal was not dropped either: it met the first file and
    // both proposals survive in the merged result.
    const second = merged.conflicts.find(entry => entry.owner?.callId === 'call-b');
    assert.ok(second !== undefined, JSON.stringify(merged.conflicts));
    assert.equal(second.kind, 'text');
    const content = await fs.readFile(path.join(repo, 'f'), 'utf8');
    assert.match(content, /file A\n/);
    assert.match(content, /file B\n/);
  } finally {
    await fs.rm(repo, { recursive: true, force: true });
  }
});

test('single and parallel apply both keep a binary conflict binary past 8 KiB (T14)', async () => {
  // Base, live and worker all carry a NUL past the 8 KiB mark: the single apply ran the text
  // merge and wrote conflict markers into the binary, while the merge reported it binary.
  const filler = Buffer.from('a'.repeat(8200), 'ascii');
  const nul = Buffer.from([0]);
  const base = Buffer.concat([filler, nul, Buffer.from('base\n', 'ascii')]);
  const worker = Buffer.concat([filler, nul, Buffer.from('worker\n', 'ascii')]);
  const live = Buffer.concat([filler, nul, Buffer.from('live\n', 'ascii')]);
  await onBothApplyPaths(
    'flare-t14-',
    async (repo, workspace) => {
      await fs.writeFile(path.join(repo, 'late.bin'), base);
      await fs.writeFile(path.join(workspace.upper, 'late.bin'), worker);
      await workspace.recordBaseSnapshot('late.bin');
      await fs.writeFile(path.join(repo, 'late.bin'), live);
    },
    async (repo, applied, mode) => {
      const conflict = applied.conflicts.find(entry => entry.rel === 'late.bin');
      assert.ok(conflict !== undefined, `${mode}: ${JSON.stringify(applied.conflicts)}`);
      assert.equal(conflict.kind, 'binary', mode);
      assert.deepEqual(conflict.candidates, ['late.bin.base', 'late.bin.theirs'], mode);
      const stayed = await fs.readFile(path.join(repo, 'late.bin'));
      assert.equal(stayed.equals(live), true, mode);
      assert.equal(stayed.includes(Buffer.from('<<<<<<<', 'ascii')), false, mode);
      assert.equal((await fs.readFile(path.join(repo, 'late.bin.base'))).equals(base), true, mode);
      assert.equal((await fs.readFile(path.join(repo, 'late.bin.theirs'))).equals(worker), true, mode);
    },
  );
});

test('a content-only edit keeps a permission change the editor made (T18)', async () => {
  await onBothApplyPaths(
    'flare-t18-',
    async (repo, workspace) => {
      await fs.writeFile(path.join(repo, 'f'), 'one\ntwo\n');
      const edited = await workspace.edit('f', 'one', 'ONE');
      assert.equal(edited.isError, false, edited.content);
      await fs.chmod(path.join(repo, 'f'), 0o600);
    },
    async (repo, _applied, mode) => {
      assert.equal(await fs.readFile(path.join(repo, 'f'), 'utf8'), 'ONE\ntwo\n', mode);
      assert.equal((await fs.stat(path.join(repo, 'f'))).mode & 0o777, 0o600, mode);
    },
  );
});

test('an edit over a file the editor deleted is a conflict, not a resurrection (T19)', async () => {
  await onBothApplyPaths(
    'flare-t19-',
    async (repo, workspace) => {
      await fs.writeFile(path.join(repo, 'f'), 'old\n');
      const edited = await workspace.edit('f', 'old', 'worker');
      assert.equal(edited.isError, false, edited.content);
      await fs.rm(path.join(repo, 'f'));
    },
    async (repo, applied, mode) => {
      // The editor's delete stands: `f` is not recreated.
      assert.equal(await fs.lstat(path.join(repo, 'f')).then(() => true, () => false), false, mode);
      const conflict = applied.conflicts.find(entry => entry.rel === 'f');
      assert.ok(conflict !== undefined, `${mode}: ${JSON.stringify(applied.conflicts)}`);
      assert.equal(conflict.kind, 'text', mode);
      assert.match(conflict.reason, /delete-vs-edit conflict — the repository no longer holds f/, mode);
      assert.deepEqual(conflict.candidates, ['f.conflict'], mode);
      assert.equal(await fs.readFile(path.join(repo, 'f.conflict'), 'utf8'), 'worker\n', mode);
      assert.equal(applied.modified_paths.includes('f'), false, mode);
    },
  );
});

test('a saved symlink candidate is attributed to the worker whose target it holds (T21)', async () => {
  // Sibling A writes the regular file `f`; sibling B proposes the symlink `f -> target.txt`.
  // Both proposals are preserved as candidates, and each candidate belongs to the worker
  // whose bytes (or link target) it holds — not all of them to the file's sibling.
  const repo = await makeRepo('flare-t21-');
  try {
    await fs.writeFile(path.join(repo, 'target.txt'), 'target\n');
    const fileWorkspace = makeWorkspace(repo);
    const linkWorkspace = makeWorkspace(repo);
    const fileOwner = { callId: 'call-a', task: 'Write file f' };
    const linkOwner = { callId: 'call-b', task: 'Link f to target.txt' };
    const wrote = await fileWorkspace.write('f', 'file bytes\n');
    assert.equal(wrote.isError, false, wrote.content);
    await fs.symlink('target.txt', path.join(linkWorkspace.upper, 'f'));
    await linkWorkspace.recordBaseSnapshot('f');

    const merged = await mergeModifyWorkspaces(repo, [fileWorkspace, linkWorkspace], {
      owners: [fileOwner, linkOwner],
    });

    const fileCandidate = merged.conflicts
      .flatMap(conflict => conflict.candidates)
      .find(candidate => candidate.startsWith('f.conflict'));
    assert.ok(fileCandidate !== undefined, JSON.stringify(merged.conflicts));
    const owners = merged.modified_path_owners;
    assert.equal(owners.f, fileOwner, JSON.stringify(owners));
    assert.equal(owners['f.conflict'], fileOwner, JSON.stringify(owners));
    assert.equal(owners['f.conflict.1'], linkOwner, JSON.stringify(owners));
    assert.equal(await fs.readFile(path.join(repo, 'f.conflict'), 'utf8'), 'file bytes\n');
    assert.equal(await fs.readFile(path.join(repo, 'f.conflict.1'), 'utf8'), 'target.txt');
  } finally {
    await fs.rm(repo, { recursive: true, force: true });
  }
});

test('replacing a directory with a file keeps entries the editor added or changed under it (T12)', async (t) => {
  // Seed `f/old`; the worker runs `rm -rf f && echo A > f`; the editor adds `f/new` (or edits
  // `f/old`) before the apply. The recursive removal used to delete it with no conflict.
  for (const change of ['added', 'modified']) {
    await onBothApplyPaths(
      `flare-t12-${change}-`,
      async (repo, workspace) => {
        await fs.mkdir(path.join(repo, 'f'), { recursive: true });
        await fs.writeFile(path.join(repo, 'f', 'old'), 'old\n');
        const shelled = await workspace.shell('rm -rf f && echo A > f');
        assert.equal(shelled.isError, false, shelled.content);
        assert.equal(workspace.deletionScopes.has('f'), true, 'the replaced subtree was captured');
        if (change === 'added') await fs.writeFile(path.join(repo, 'f', 'new'), 'editor new\n');
        else await fs.writeFile(path.join(repo, 'f', 'old'), 'editor edited\n');
      },
      async (repo, applied, mode) => {
        const label = `${change}/${mode}`;
        // The directory stays, with both the worker's removed entry and the editor's work.
        assert.equal((await fs.lstat(path.join(repo, 'f'))).isDirectory(), true, label);
        const kept = change === 'added'
          ? await fs.readFile(path.join(repo, 'f', 'new'), 'utf8')
          : await fs.readFile(path.join(repo, 'f', 'old'), 'utf8');
        assert.equal(kept, change === 'added' ? 'editor new\n' : 'editor edited\n', label);
        // The incoming file is preserved beside the directory and reported.
        const conflict = applied.conflicts.find(entry => entry.rel === 'f');
        assert.ok(conflict !== undefined, `${label}: ${JSON.stringify(applied.conflicts)}`);
        assert.equal(conflict.kind, 'structural', label);
        assert.match(conflict.reason, /the repository directory f gained entries after this worker replaced it with a file/, label);
        assert.deepEqual(conflict.candidates, ['f.conflict'], label);
        assert.equal(await fs.readFile(path.join(repo, 'f.conflict'), 'utf8'), 'A\n', label);
        const survivor = applied.conflicts.find(entry => entry.rel === `f/${change === 'added' ? 'new' : 'old'}`);
        assert.ok(survivor !== undefined, `${label}: ${JSON.stringify(applied.conflicts)}`);
        assert.match(survivor.reason, change === 'added'
          ? /the repository entry f\/new was added after this worker replaced f; kept it/
          : /the repository entry f\/old was changed after this worker replaced f; kept it/, label);
        assert.equal(applied.modified_paths.includes('f'), false, label);
        assert.deepEqual(applied.modified_paths, ['f.conflict'], label);
      },
      t,
    );
  }

  // Control: a directory the worker itself replaced with nothing changed under it still lands.
  await onBothApplyPaths(
    'flare-t12-control-',
    async (repo, workspace) => {
      await fs.mkdir(path.join(repo, 'f'), { recursive: true });
      await fs.writeFile(path.join(repo, 'f', 'old'), 'old\n');
      const shelled = await workspace.shell('rm -rf f && echo A > f');
      assert.equal(shelled.isError, false, shelled.content);
    },
    async (repo, applied, mode) => {
      assert.equal((await fs.lstat(path.join(repo, 'f'))).isFile(), true, mode);
      assert.equal(await fs.readFile(path.join(repo, 'f'), 'utf8'), 'A\n', mode);
      assert.deepEqual(applied.conflicts, [], mode);
    },
    t,
  );
});

test('replacing a directory with a symlink keeps entries the editor added under it (T12)', async (t) => {
  await onBothApplyPaths(
    'flare-t12-link-',
    async (repo, workspace) => {
      await fs.writeFile(path.join(repo, 'target.txt'), 'target\n');
      await fs.mkdir(path.join(repo, 'd'), { recursive: true });
      await fs.writeFile(path.join(repo, 'd', 'old'), 'old\n');
      const shelled = await workspace.shell('rm -rf d && ln -s target.txt d');
      assert.equal(shelled.isError, false, shelled.content);
      await fs.writeFile(path.join(repo, 'd', 'new'), 'editor new\n');
    },
    async (repo, applied, mode) => {
      assert.equal((await fs.lstat(path.join(repo, 'd'))).isDirectory(), true, mode);
      assert.equal(await fs.readFile(path.join(repo, 'd', 'new'), 'utf8'), 'editor new\n', mode);
      const conflict = applied.conflicts.find(entry => entry.rel === 'd');
      assert.ok(conflict !== undefined, `${mode}: ${JSON.stringify(applied.conflicts)}`);
      assert.match(conflict.reason, /the repository directory d gained entries after this worker replaced it with a symlink \(-> target\.txt\)/, mode);
      assert.deepEqual(conflict.candidates, ['d.conflict'], mode);
      assert.equal(await fs.readFile(path.join(repo, 'd.conflict'), 'utf8'), 'target.txt', mode);
      assert.ok(applied.conflicts.some(entry => entry.rel === 'd/new'), `${mode}: ${JSON.stringify(applied.conflicts)}`);
    },
    t,
  );

  // Control: the worker's own `rm -rf d && ln -s target d` with nothing added since lands.
  await onBothApplyPaths(
    'flare-t12-link-control-',
    async (repo, workspace) => {
      await fs.writeFile(path.join(repo, 'target.txt'), 'target\n');
      await fs.mkdir(path.join(repo, 'd'), { recursive: true });
      await fs.writeFile(path.join(repo, 'd', 'old'), 'old\n');
      const shelled = await workspace.shell('rm -rf d && ln -s target.txt d');
      assert.equal(shelled.isError, false, shelled.content);
    },
    async (repo, applied, mode) => {
      assert.equal((await fs.lstat(path.join(repo, 'd'))).isSymbolicLink(), true, mode);
      assert.equal(await fs.readlink(path.join(repo, 'd')), 'target.txt', mode);
      assert.deepEqual(applied.conflicts, [], mode);
    },
    t,
  );
});

test('a directory staged over a file the editor saved keeps the file (T13)', async (t) => {
  // Repro A: the worker stages `mkdir f` while the repository has no `f`; the editor saves
  // a regular file `f` before the apply. The single apply used to delete it for an empty dir.
  await onBothApplyPaths(
    'flare-t13-mkdir-over-file-',
    async (repo, workspace, mode) => {
      const shelled = await workspace.shell('mkdir f');
      assert.equal(shelled.isError, false, `${mode}: ${shelled.content}`);
      await fs.writeFile(path.join(repo, 'f'), 'editor file\n');
    },
    async (repo, applied, mode) => {
      assert.equal((await fs.lstat(path.join(repo, 'f'))).isFile(), true, mode);
      assert.equal(await fs.readFile(path.join(repo, 'f'), 'utf8'), 'editor file\n', mode);
      if (mode === 'single') {
        const conflict = applied.conflicts.find(entry => entry.rel === 'f');
        assert.ok(conflict !== undefined, JSON.stringify(applied.conflicts));
        assert.equal(conflict.kind, 'structural', mode);
        assert.match(conflict.reason, /the repository entry f is a regular file now but was absent when this worker staged a directory there; kept the repository's entry/, mode);
        assert.deepEqual(applied.modified_paths, [], mode);
      }
    },
    t,
  );
});

test('a directory staged over an edited file keeps the edit and preserves the child (T13)', async (t) => {
  // Repro B: the repository held `f=old`; the worker staged `rm f && mkdir f && echo A > f/child`;
  // the editor saved `f=user` meanwhile. Comparing kinds alone saw file-vs-file and removed
  // the edit for the directory.
  await onBothApplyPaths(
    'flare-t13-edited-obstruction-',
    async (repo, workspace) => {
      await fs.writeFile(path.join(repo, 'f'), 'old\n');
      const shelled = await workspace.shell('rm f && mkdir f && echo A > f/child');
      assert.equal(shelled.isError, false, shelled.content);
      await fs.writeFile(path.join(repo, 'f'), 'user\n');
    },
    async (repo, applied, mode) => {
      assert.equal((await fs.lstat(path.join(repo, 'f'))).isFile(), true, mode);
      assert.equal(await fs.readFile(path.join(repo, 'f'), 'utf8'), 'user\n', mode);
      const conflict = applied.conflicts.find(entry => entry.rel === 'f/child');
      assert.ok(conflict !== undefined, `${mode}: ${JSON.stringify(applied.conflicts)}`);
      assert.equal(conflict.kind, 'structural', mode);
      assert.match(conflict.reason, /the repository entry f is a regular file whose content changed after this worker wrote f\/child; kept the repository's entry and preserved this change as f~child\.conflict/, mode);
      assert.deepEqual(conflict.candidates, ['f~child.conflict'], mode);
      assert.equal(await fs.readFile(path.join(repo, 'f~child.conflict'), 'utf8'), 'A\n', mode);
      assert.deepEqual(applied.modified_paths, ['f~child.conflict'], mode);
    },
    t,
  );

  // Control: the same command with `f` untouched still converts the directory.
  await onBothApplyPaths(
    'flare-t13-edited-control-',
    async (repo, workspace) => {
      await fs.writeFile(path.join(repo, 'f'), 'old\n');
      const shelled = await workspace.shell('rm f && mkdir f && echo A > f/child');
      assert.equal(shelled.isError, false, shelled.content);
    },
    async (repo, applied, mode) => {
      assert.equal((await fs.lstat(path.join(repo, 'f'))).isDirectory(), true, mode);
      assert.equal(await fs.readFile(path.join(repo, 'f', 'child'), 'utf8'), 'A\n', mode);
      assert.deepEqual(applied.conflicts, [], mode);
    },
    t,
  );
});

test('a staged edit never rewrites a hardlinked backup through the shared inode (U14)', async () => {
  // The editor saved `f` (`old`), backed it up as a hard link and put that link back at `f`:
  // `backup` and `f` now share one inode. Writing the edit in place rewrote the backup too,
  // even though no change ever named it.
  await onBothApplyPaths(
    'flare-u14-',
    async (repo, workspace) => {
      await fs.writeFile(path.join(repo, 'f'), 'old\n');
      const edited = await workspace.edit('f', 'old', 'worker');
      assert.equal(edited.isError, false, edited.content);
      await fs.writeFile(path.join(repo, 'backup'), 'old\n');
      await fs.rm(path.join(repo, 'f'));
      await fs.link(path.join(repo, 'backup'), path.join(repo, 'f'));
      assert.equal((await fs.lstat(path.join(repo, 'f'))).nlink, 2);
    },
    async (repo, applied, mode) => {
      assert.equal(await fs.readFile(path.join(repo, 'f'), 'utf8'), 'worker\n', mode);
      // The unreported backup kept its bytes: the write landed on a fresh inode.
      assert.equal(await fs.readFile(path.join(repo, 'backup'), 'utf8'), 'old\n', mode);
      assert.equal((await fs.lstat(path.join(repo, 'f'))).nlink, 1, mode);
      assert.equal(applied.modified_paths.includes('f'), true, mode);
      assert.equal(applied.conflicts.some(conflict => conflict.rel === 'f'), false, mode);
    },
  );
});

test('non-UTF-8 live bytes stay untouched and are never given text markers (U16)', async () => {
  // The editor saved bytes that are not valid UTF-8 (`[210, 255, 245]`). Decoding them for
  // a text merge replaces them with U+FFFD; the apply keeps the bytes as they are and
  // preserves the worker's edit as a candidate instead.
  await onBothApplyPaths(
    'flare-u16-utf8-',
    async (repo, workspace) => {
      await fs.writeFile(path.join(repo, 'f'), 'old\n');
      const edited = await workspace.edit('f', 'old', 'worker');
      assert.equal(edited.isError, false, edited.content);
      await fs.writeFile(path.join(repo, 'f'), Buffer.from([210, 255, 245]));
    },
    async (repo, applied, mode) => {
      const stayed = await fs.readFile(path.join(repo, 'f'));
      assert.deepEqual([...stayed], [210, 255, 245], mode);
      assert.equal(stayed.includes(Buffer.from('<<<<<<<', 'ascii')), false, mode);
      const conflict = applied.conflicts.find(entry => entry.rel === 'f');
      assert.ok(conflict !== undefined, `${mode}: ${JSON.stringify(applied.conflicts)}`);
      assert.equal(conflict.kind, 'binary', mode);
      assert.equal(conflict.candidates.includes('f.theirs'), true, mode);
      assert.equal(await fs.readFile(path.join(repo, 'f.theirs'), 'utf8'), 'worker\n', mode);
    },
  );
});

test('without a git merge tool the live text file is kept and the incoming bytes preserved (U16)', async () => {
  const originalPath = process.env.PATH;
  const emptyDir = await fs.mkdtemp(path.join(os.tmpdir(), 'flare-u16-empty-path-'));
  try {
    await onBothApplyPaths(
      'flare-u16-nogit-',
      async (repo, workspace) => {
        await fs.writeFile(path.join(repo, 'f'), 'old\n');
        const edited = await workspace.edit('f', 'old', 'worker');
        assert.equal(edited.isError, false, edited.content);
        await fs.writeFile(path.join(repo, 'f'), 'user\n');
        // Nothing executable on PATH: `git merge-file` cannot be spawned at all.
        process.env.PATH = emptyDir;
      },
      async (repo, applied, mode) => {
        process.env.PATH = originalPath;
        // The live file keeps the editor's bytes: no UTF-8 round trip, no markers written.
        assert.equal(await fs.readFile(path.join(repo, 'f'), 'utf8'), 'user\n', mode);
        const conflict = applied.conflicts.find(entry => entry.rel === 'f');
        assert.ok(conflict !== undefined, `${mode}: ${JSON.stringify(applied.conflicts)}`);
        assert.equal(conflict.kind, 'text', mode);
        assert.match(conflict.reason, /merge tool unavailable — kept the repository's file and preserved this change as f\.conflict/, mode);
        assert.deepEqual(conflict.candidates, ['f.conflict'], mode);
        assert.equal(await fs.readFile(path.join(repo, 'f.conflict'), 'utf8'), 'worker\n', mode);
        assert.equal(applied.modified_paths.includes('f'), false, mode);
        assert.equal(applied.modified_paths.includes('f.conflict'), true, mode);
      },
    );
  } finally {
    process.env.PATH = originalPath;
    await fs.rm(emptyDir, { recursive: true, force: true });
  }
});

test('a refused link creation or removal is a conflict, not a modification (U21)', async (t) => {
  // Link creation refused inside `f` (as a 0555 directory would answer): the change is
  // reported as a conflict and never added to `modified_paths`.
  const originalSymlink = fs.symlink;
  const originalRm = fs.rm;
  try {
    await onBothApplyPaths(
      'flare-u21-link-',
      async (repo, workspace) => {
        await fs.mkdir(path.join(repo, 'f'));
        await fs.writeFile(path.join(repo, 'target.txt'), 'target\n');
        await fs.mkdir(path.join(workspace.upper, 'f'), { recursive: true });
        await fs.symlink('target.txt', path.join(workspace.upper, 'f', 'link'));
        await workspace.recordBaseSnapshot('f/link');
        const blocked = path.join(repo, 'f', 'link');
        // The replacement link is created as a `.dsh-apply-*` sibling inside `f` before
        // touching `f/link` (v0.6.6 G11): a `0555` directory refuses that temp creation.
        fs.symlink = async function refusingSymlink(target, dest, ...rest) {
          if (String(dest) === blocked || String(dest).startsWith(`${path.join(repo, 'f')}${path.sep}`)) {
            throw Object.assign(new Error(`EACCES: permission denied, symlink '${blocked}'`), { code: 'EACCES' });
          }
          return await originalSymlink.call(this, target, dest, ...rest);
        };
      },
      async (repo, applied, mode) => {
        fs.symlink = originalSymlink;
        assert.equal(await fs.lstat(path.join(repo, 'f', 'link')).then(() => true, () => false), false, mode);
        const conflict = applied.conflicts.find(entry => entry.rel === 'f/link');
        assert.ok(conflict !== undefined, `${mode}: ${JSON.stringify(applied.conflicts)}`);
        assert.equal(conflict.kind, 'structural', mode);
        assert.match(conflict.reason, /could not create the symlink f\/link \(EACCES/, mode);
        assert.deepEqual(conflict.candidates, ['f/link.conflict'], mode);
        assert.equal(await fs.readFile(path.join(repo, 'f', 'link.conflict'), 'utf8'), 'target.txt', mode);
        assert.equal(applied.modified_paths.includes('f/link'), false, mode);
        assert.equal(applied.modified_paths.includes('f/link.conflict'), true, mode);
      },
      t,
    );
    // Removal refused: the old file is still there and the deletion is not claimed.
    await onBothApplyPaths(
      'flare-u21-remove-',
      async (repo, workspace) => {
        await fs.mkdir(path.join(repo, 'f'));
        await fs.writeFile(path.join(repo, 'f', 'old'), 'old\n');
        const shelled = await workspace.shell('rm f/old');
        assert.equal(shelled.isError, false, shelled.content);
        const doomed = path.join(repo, 'f', 'old');
        fs.rm = async function refusingRm(target, ...rest) {
          if (String(target) === doomed) {
            throw Object.assign(new Error(`EACCES: permission denied, unlink '${doomed}'`), { code: 'EACCES' });
          }
          return await originalRm.call(this, target, ...rest);
        };
      },
      async (repo, applied, mode) => {
        fs.rm = originalRm;
        assert.equal(await fs.readFile(path.join(repo, 'f', 'old'), 'utf8'), 'old\n', mode);
        const conflict = applied.conflicts.find(entry => entry.rel === 'f/old');
        assert.ok(conflict !== undefined, `${mode}: ${JSON.stringify(applied.conflicts)}`);
        assert.equal(conflict.kind, 'structural', mode);
        assert.match(conflict.reason, /could not remove the file f\/old \(EACCES/, mode);
        assert.equal(applied.modified_paths.includes('f/old'), false, mode);
      },
      t,
    );
  } finally {
    fs.symlink = originalSymlink;
    fs.rm = originalRm;
  }
});

test('a file replaced by an empty directory is a structural change in both apply paths (U22)', async (t) => {
  // `rm f && mkdir f` over a regular `f`: the single apply created the directory, while the
  // sibling merge never saw the transition at all — the change walk only descended into the
  // empty upper directory and emitted nothing — and left the old regular file in place.
  await onBothApplyPaths(
    'flare-u22-empty-dir-',
    async (repo, workspace) => {
      await fs.writeFile(path.join(repo, 'f'), 'old\n');
      await fs.writeFile(path.join(repo, 'g.txt'), 'g\n');
      const shelled = await workspace.shell('rm f && mkdir f');
      assert.equal(shelled.isError, false, shelled.content);
      const changes = await workspace.changedFiles();
      assert.deepEqual(changes.map(change => change.rel), ['f'], JSON.stringify(changes));
    },
    async (repo, applied, mode) => {
      assert.equal((await fs.lstat(path.join(repo, 'f'))).isDirectory(), true, mode);
      assert.deepEqual(await fs.readdir(path.join(repo, 'f')), [], mode);
      assert.deepEqual(applied.conflicts, [], mode);
      assert.deepEqual(applied.modified_paths, ['f'], mode);
      assert.equal(await fs.readFile(path.join(repo, 'g.txt'), 'utf8'), 'g\n', mode);
    },
    t,
  );

  // An editor save at that path after the staging is kept and reported in both paths.
  await onBothApplyPaths(
    'flare-u22-editor-save-',
    async (repo, workspace) => {
      await fs.writeFile(path.join(repo, 'f'), 'old\n');
      const shelled = await workspace.shell('rm f && mkdir f');
      assert.equal(shelled.isError, false, shelled.content);
      await fs.writeFile(path.join(repo, 'f'), 'user\n');
    },
    async (repo, applied, mode) => {
      assert.equal((await fs.lstat(path.join(repo, 'f'))).isFile(), true, mode);
      assert.equal(await fs.readFile(path.join(repo, 'f'), 'utf8'), 'user\n', mode);
      const conflict = applied.conflicts.find(entry => entry.rel === 'f');
      assert.ok(conflict !== undefined, `${mode}: ${JSON.stringify(applied.conflicts)}`);
      assert.equal(conflict.kind, 'structural', mode);
      assert.match(
        conflict.reason,
        /the repository entry f changed after this worker staged a directory there; kept the repository's entry/,
        mode,
      );
      assert.deepEqual(applied.modified_paths, [], mode);
    },
    t,
  );

  // The sibling merge with an unrelated worker writing `g.txt` behaves the same as the
  // single apply: the replacement lands (and the sibling's file with it) when nothing
  // changed at `f`, and the editor's file is kept and reported when it did.
  for (const editorSaves of [false, true]) {
    const label = editorSaves ? 'editor saved' : 'nothing changed';
    const repo = await makeRepo('flare-u22-sibling-');
    try {
      await fs.writeFile(path.join(repo, 'f'), 'old\n');
      const shelled = makeWorkspace(repo);
      const other = makeWorkspace(repo);
      if (!(await requireOverlayShell(t, shelled))) return;
      const ran = await shelled.shell('rm f && mkdir f', '.', 30);
      assert.equal(ran.isError, false, `${label}: ${ran.content}`);
      const edited = await other.write('g.txt', 'sibling edit\n');
      assert.equal(edited.isError, false, `${label}: ${edited.content}`);
      if (editorSaves) await fs.writeFile(path.join(repo, 'f'), 'user\n');

      const merged = await mergeModifyWorkspaces(repo, [shelled, other]);
      assert.equal(await fs.readFile(path.join(repo, 'g.txt'), 'utf8'), 'sibling edit\n', label);
      if (editorSaves) {
        assert.equal((await fs.lstat(path.join(repo, 'f'))).isFile(), true, label);
        assert.equal(await fs.readFile(path.join(repo, 'f'), 'utf8'), 'user\n', label);
        const conflict = merged.conflicts.find(entry => entry.rel === 'f');
        assert.ok(conflict !== undefined, `${label}: ${JSON.stringify(merged.conflicts)}`);
        assert.match(conflict.reason, /changed after this worker staged a directory there/, label);
        assert.equal(merged.conflicts.length, 1, `${label}: ${JSON.stringify(merged.conflicts)}`);
        assert.deepEqual(merged.modified_paths, ['g.txt'], label);
      } else {
        assert.equal((await fs.lstat(path.join(repo, 'f'))).isDirectory(), true, label);
        assert.deepEqual(merged.conflicts, [], label);
        assert.deepEqual(merged.modified_paths, ['f', 'g.txt'], label);
      }
    } finally {
      await fs.rm(repo, { recursive: true, force: true });
    }
  }
});

test('a directory recorded earlier still captures its scope when a later command replaces it with a leaf (v0.6.4 H09)', async (t) => {
  // The Codex H09 repro, on both apply paths: seed `f/old`; the worker writes `f/tmp` (which
  // records `f` as a directory base with no scope), then separately replaces the tree with a
  // leaf (`rm -rf f && echo A > f`); the editor adds `f/new` before the apply. The missing
  // scope used to let the recursive removal delete the editor's file with no conflict.
  await onBothApplyPaths(
    'flare-h09-',
    async (repo, workspace) => {
      await fs.mkdir(path.join(repo, 'f'), { recursive: true });
      await fs.writeFile(path.join(repo, 'f', 'old'), 'old\n');
      const wrote = await workspace.shell('echo x > f/tmp');
      assert.equal(wrote.isError, false, wrote.content);
      assert.equal(workspace.deletionScopes.has('f'), false, 'no scope while f is still a directory');
      const shelled = await workspace.shell('rm -rf f && echo A > f');
      assert.equal(shelled.isError, false, shelled.content);
      assert.equal(workspace.deletionScopes.has('f'), true, 'the replaced subtree was captured');
      await fs.writeFile(path.join(repo, 'f', 'new'), 'editor new\n');
    },
    async (repo, applied, mode) => {
      assert.equal((await fs.lstat(path.join(repo, 'f'))).isDirectory(), true, mode);
      assert.equal(await fs.readFile(path.join(repo, 'f', 'new'), 'utf8'), 'editor new\n', mode);
      const conflict = applied.conflicts.find(entry => entry.rel === 'f');
      assert.ok(conflict !== undefined, `${mode}: ${JSON.stringify(applied.conflicts)}`);
      assert.equal(conflict.kind, 'structural', mode);
      assert.match(conflict.reason, /the repository directory f gained entries after this worker replaced it with a file/, mode);
      assert.deepEqual(conflict.candidates, ['f.conflict'], mode);
      assert.equal(await fs.readFile(path.join(repo, 'f.conflict'), 'utf8'), 'A\n', mode);
      const survivor = applied.conflicts.find(entry => entry.rel === 'f/new');
      assert.ok(survivor !== undefined, `${mode}: ${JSON.stringify(applied.conflicts)}`);
      assert.match(survivor.reason, /the repository entry f\/new was added after this worker replaced f; kept it/, mode);
      assert.equal(applied.modified_paths.includes('f'), false, mode);
    },
    t,
  );
});

test('a leaf replacing a live directory fails closed when no deletion scope was captured (v0.6.4 H09)', async (t) => {
  // No scope means nothing proves the live subtree is the one the worker removed: the engine
  // must keep the directory and report a structural conflict instead of `rm -rf`-ing it.
  await onBothApplyPaths(
    'flare-h09-noscope-leaf-',
    async (repo, workspace) => {
      await fs.mkdir(path.join(repo, 'f'), { recursive: true });
      await fs.writeFile(path.join(repo, 'f', 'old'), 'old\n');
      const shelled = await workspace.shell('rm -rf f && echo A > f');
      assert.equal(shelled.isError, false, shelled.content);
      assert.equal(workspace.deletionScopes.has('f'), true, 'the scope was captured at mutation time');
      workspace.deletionScopes.delete('f');
      await fs.writeFile(path.join(repo, 'f', 'new'), 'editor new\n');
    },
    async (repo, applied, mode) => {
      assert.equal((await fs.lstat(path.join(repo, 'f'))).isDirectory(), true, mode);
      assert.equal(await fs.readFile(path.join(repo, 'f', 'new'), 'utf8'), 'editor new\n', mode);
      assert.equal(await fs.readFile(path.join(repo, 'f', 'old'), 'utf8'), 'old\n', mode);
      const conflict = applied.conflicts.find(entry => entry.rel === 'f');
      assert.ok(conflict !== undefined, `${mode}: ${JSON.stringify(applied.conflicts)}`);
      assert.equal(conflict.kind, 'structural', mode);
      assert.match(conflict.reason, /the repository directory f gained entries after this worker replaced it with a file/, mode);
      assert.deepEqual(conflict.candidates, ['f.conflict'], mode);
      assert.equal(await fs.readFile(path.join(repo, 'f.conflict'), 'utf8'), 'A\n', mode);
      assert.equal(applied.modified_paths.includes('f'), false, mode);
    },
    t,
  );
});

test('deleting a live directory fails closed when no deletion scope was captured (v0.6.4 H09)', async (t) => {
  // A directory deletion without a scope used to `rm -rf` whatever the live directory held.
  await onBothApplyPaths(
    'flare-h09-noscope-delete-',
    async (repo, workspace) => {
      await fs.mkdir(path.join(repo, 'f'), { recursive: true });
      await fs.writeFile(path.join(repo, 'f', 'old'), 'old\n');
      const shelled = await workspace.shell('rm -rf f');
      assert.equal(shelled.isError, false, shelled.content);
      assert.equal(workspace.baseSnapshots.get('f')?.kind, 'dir', 'f was recorded as a directory');
      workspace.deletionScopes.delete('f');
      await fs.writeFile(path.join(repo, 'f', 'new'), 'editor new\n');
    },
    async (repo, applied, mode) => {
      assert.equal((await fs.lstat(path.join(repo, 'f'))).isDirectory(), true, mode);
      assert.equal(await fs.readFile(path.join(repo, 'f', 'new'), 'utf8'), 'editor new\n', mode);
      assert.equal(await fs.readFile(path.join(repo, 'f', 'old'), 'utf8'), 'old\n', mode);
      const conflict = applied.conflicts.find(entry => entry.rel === 'f');
      assert.ok(conflict !== undefined, `${mode}: ${JSON.stringify(applied.conflicts)}`);
      assert.equal(conflict.kind, 'text', mode);
      assert.match(conflict.reason, /the repository directory f cannot be verified against the tree this worker removed; kept the directory/, mode);
      assert.deepEqual(conflict.candidates, [], mode);
      assert.equal(applied.modified_paths.includes('f'), false, mode);
    },
    t,
  );
});

test('a re-created directory keeps entries inside an always-ignored subdirectory (v0.6.4 H11)', async (t) => {
  // The Codex H11 repro #1: seed `f/old` and an empty `f/target/` (an always-ignored directory
  // name). The worker runs `rm -rf f && echo A > f`; the editor adds `f/target/new`. Marking
  // `f/target` coarse (`ignoredTree: true`) used to classify the whole directory as removable,
  // silently deleting the editor's file with no conflict.
  await onBothApplyPaths(
    'flare-h11-ignored-',
    async (repo, workspace) => {
      await fs.mkdir(path.join(repo, 'f', 'target'), { recursive: true });
      await fs.writeFile(path.join(repo, 'f', 'old'), 'old\n');
      const shelled = await workspace.shell('rm -rf f && echo A > f');
      assert.equal(shelled.isError, false, shelled.content);
      await fs.writeFile(path.join(repo, 'f', 'target', 'new'), 'user\n');
    },
    async (repo, applied, mode) => {
      assert.equal((await fs.lstat(path.join(repo, 'f'))).isDirectory(), true, mode);
      assert.equal(await fs.readFile(path.join(repo, 'f', 'target', 'new'), 'utf8'), 'user\n', mode);
      // A small ignored directory is now enumerated exactly (v0.6.5 N07/N20), so the editor's
      // added file is the reported entry (the whole directory used to be one coarse marker).
      const conflict = applied.conflicts.find(entry => entry.rel === 'f/target' || entry.rel === 'f/target/new');
      assert.ok(conflict !== undefined, `${mode}: ${JSON.stringify(applied.conflicts)}`);
      assert.equal(conflict.kind, 'structural', mode);
      assert.match(conflict.reason, /the repository entry f\/target(\/new)? was (added|changed) after this worker replaced f; kept it/, mode);
      const leaf = applied.conflicts.find(entry => entry.rel === 'f');
      assert.ok(leaf !== undefined, `${mode}: ${JSON.stringify(applied.conflicts)}`);
      assert.equal(leaf.kind, 'structural', mode);
      assert.deepEqual(leaf.candidates, ['f.conflict'], mode);
      assert.equal(await fs.readFile(path.join(repo, 'f.conflict'), 'utf8'), 'A\n', mode);
      assert.equal(applied.modified_paths.includes('f'), false, mode);
    },
    t,
  );
});

test('a permission-only change under a replaced directory keeps the entry (v0.6.4 H11)', async (t) => {
  // The Codex H11 repro #2: seed `f/old` at 0644; the worker runs `rm -rf f && echo A > f`;
  // the editor only changes its mode to 0600. The digest is unchanged, so hashing bytes alone
  // used to delete the editor's entry with no conflict.
  await onBothApplyPaths(
    'flare-h11-mode-',
    async (repo, workspace) => {
      await fs.mkdir(path.join(repo, 'f'), { recursive: true });
      await fs.writeFile(path.join(repo, 'f', 'old'), 'old\n');
      await fs.chmod(path.join(repo, 'f', 'old'), 0o644);
      const shelled = await workspace.shell('rm -rf f && echo A > f');
      assert.equal(shelled.isError, false, shelled.content);
      await fs.chmod(path.join(repo, 'f', 'old'), 0o600);
    },
    async (repo, applied, mode) => {
      assert.equal((await fs.lstat(path.join(repo, 'f'))).isDirectory(), true, mode);
      const stat = await fs.lstat(path.join(repo, 'f', 'old'));
      assert.equal(stat.mode & 0o777, 0o600, mode);
      assert.equal(await fs.readFile(path.join(repo, 'f', 'old'), 'utf8'), 'old\n', mode);
      const conflict = applied.conflicts.find(entry => entry.rel === 'f/old');
      assert.ok(conflict !== undefined, `${mode}: ${JSON.stringify(applied.conflicts)}`);
      assert.equal(conflict.kind, 'structural', mode);
      assert.match(conflict.reason, /the repository entry f\/old was changed after this worker replaced f; kept it/, mode);
      await fs.chmod(path.join(repo, 'f', 'old'), 0o644);
    },
    t,
  );
});

test('an unreadable live subdirectory under a replaced tree is preserved, not deleted (v0.6.4 H11)', async (t) => {
  // The Codex H11 repro #3: the live `f/sub` cannot be listed during the apply. Swallowing
  // the `readdir` error as an empty directory let the removal delete its children silently.
  const probeRepo = await makeRepo('flare-h11-unreadable-probe-');
  let available = true;
  try {
    const probe = makeWorkspace(probeRepo);
    available = await requireOverlayShell(t, probe);
    if (available) await probe.dispose().catch(() => {});
  } finally {
    await fs.rm(probeRepo, { recursive: true, force: true });
  }
  if (!available) return;
  for (const mode of ['single', 'parallel']) {
    const repo = await makeRepo(`flare-h11-unreadable-${mode}-`);
    const locked = path.join(repo, 'f', 'sub');
    try {
      await fs.mkdir(locked, { recursive: true });
      await fs.writeFile(path.join(repo, 'f', 'sub', 'keep'), 'keep\n');
      const workspace = makeWorkspace(repo);
      const shelled = await workspace.shell('rm -rf f && echo A > f');
      assert.equal(shelled.isError, false, `${mode}: ${shelled.content}`);
      await fs.chmod(locked, 0o000);
      const applied = mode === 'single'
        ? await workspace.applyToRepo()
        : await mergeModifyWorkspaces(repo, [workspace]);
      await fs.chmod(locked, 0o755);
      assert.equal(applied.conflicts.some(entry => entry.rel === 'f/sub'), true, `${mode}: ${JSON.stringify(applied.conflicts)}`);
      assert.equal(await fs.readFile(path.join(repo, 'f', 'sub', 'keep'), 'utf8'), 'keep\n', mode);
      assert.equal(applied.modified_paths.includes('f/sub'), false, mode);
    } finally {
      await fs.chmod(locked, 0o755).catch(() => {});
      await fs.rm(repo, { recursive: true, force: true });
    }
  }
});

test('a 250-character leaf with a hardlinked backup lands through a short sibling temp (v0.6.4 L02)', async () => {
  // The old temp name prefixed the destination basename, so a legal 250-byte leaf made the
  // sibling temp exceed NAME_MAX and the apply failed with ENAMETOOLONG instead of landing.
  const long = 'a'.repeat(250);
  await onBothApplyPaths(
    'flare-l02-',
    async (repo, workspace) => {
      await fs.writeFile(path.join(repo, long), 'old\n');
      const wrote = await workspace.write(long, 'worker\n');
      assert.equal(wrote.isError, false, wrote.content);
      // The editor saved `f` and linked it as a backup: both names share one inode.
      await fs.writeFile(path.join(repo, 'backup'), 'old\n');
      await fs.rm(path.join(repo, long));
      await fs.link(path.join(repo, 'backup'), path.join(repo, long));
      assert.equal((await fs.lstat(path.join(repo, long))).nlink, 2);
    },
    async (repo, applied, mode) => {
      assert.equal(await fs.readFile(path.join(repo, long), 'utf8'), 'worker\n', mode);
      assert.equal(await fs.readFile(path.join(repo, 'backup'), 'utf8'), 'old\n', mode);
      assert.equal((await fs.lstat(path.join(repo, long))).nlink, 1, mode);
      assert.equal(applied.conflicts.some(conflict => conflict.rel === long), false, mode);
    },
  );
});

test('an ignored output over a live edited file overwrites it raw on single apply and is discarded on parallel merge (v0.6.4 H12)', async () => {
  // Single apply copies ignored outputs raw like upstream `apply_accepted_overlay`, so the
  // worker output overwrites the editor's file with no conflict; the parallel merge drops
  // ignored outputs and leaves the editor's bytes untouched.
  for (const mode of ['single', 'parallel']) {
    const repo = await makeRepo('flare-h12-edit-');
    try {
      execFileSync('git', ['init', '-q'], { cwd: repo });
      await fs.writeFile(path.join(repo, '.gitignore'), 'f\n');
      await fs.writeFile(path.join(repo, 'f'), 'old\n');
      const workspace = makeWorkspace(repo);
      assert.equal((await workspace.write('f', 'worker\n')).isError, false);
      await fs.writeFile(path.join(repo, 'f'), 'user\n');
      const applied = mode === 'single'
        ? await workspace.applyToRepo()
        : await mergeModifyWorkspaces(repo, [workspace]);
      if (mode === 'single') {
        assert.equal(await fs.readFile(path.join(repo, 'f'), 'utf8'), 'worker\n', 'raw apply overwrites the editor file');
        assert.deepEqual(applied.conflicts, [], JSON.stringify(applied.conflicts));
        await assert.rejects(fs.stat(path.join(repo, 'f.conflict')), { code: 'ENOENT' });
        assert.equal(applied.modified_paths.includes('f'), false, 'ignored outputs stay out of the change list');
      } else {
        assert.equal(await fs.readFile(path.join(repo, 'f'), 'utf8'), 'user\n', 'parallel merge keeps the editor file');
        assert.equal(applied.modified_paths.includes('f'), false);
      }
    } finally {
      await fs.rm(repo, { recursive: true, force: true });
    }
  }
});

test('an ignored output replaces a live directory raw on single apply and is discarded on parallel merge (v0.6.4 H12)', async () => {
  // The worker staged ignored `f` over an absent path; the editor created a directory
  // `f/new` meanwhile. Single apply replaces the live directory with the worker's file raw
  // like upstream `apply_accepted_overlay`; the parallel merge discards it and keeps `f/new`.
  for (const mode of ['single', 'parallel']) {
    const repo = await makeRepo('flare-h12-absent-');
    try {
      execFileSync('git', ['init', '-q'], { cwd: repo });
      await fs.writeFile(path.join(repo, '.gitignore'), 'f\n');
      const workspace = makeWorkspace(repo);
      assert.equal((await workspace.write('f', 'worker\n')).isError, false);
      await fs.mkdir(path.join(repo, 'f'), { recursive: true });
      await fs.writeFile(path.join(repo, 'f', 'new'), 'user\n');
      const applied = mode === 'single'
        ? await workspace.applyToRepo()
        : await mergeModifyWorkspaces(repo, [workspace]);
      if (mode === 'single') {
        assert.equal((await fs.lstat(path.join(repo, 'f'))).isFile(), true, 'the worker file replaces the live directory');
        assert.equal(await fs.readFile(path.join(repo, 'f'), 'utf8'), 'worker\n');
        await assert.rejects(fs.stat(path.join(repo, 'f', 'new')),
          error => error.code === 'ENOENT' || error.code === 'ENOTDIR');
        assert.deepEqual(applied.conflicts, [], JSON.stringify(applied.conflicts));
        await assert.rejects(fs.stat(path.join(repo, 'f.conflict')), { code: 'ENOENT' });
        assert.equal(applied.modified_paths.includes('f'), false);
      } else {
        assert.equal((await fs.lstat(path.join(repo, 'f'))).isDirectory(), true, 'parallel merge keeps the editor directory');
        assert.equal(await fs.readFile(path.join(repo, 'f', 'new'), 'utf8'), 'user\n');
      }
    } finally {
      await fs.rm(repo, { recursive: true, force: true });
    }
  }
});

test('an ignored output is applied raw even when its base record carries only a digest (v0.6.4 H12)', async () => {
  const repo = await makeRepo('flare-h12-digest-');
  try {
    execFileSync('git', ['init', '-q'], { cwd: repo });
    await fs.writeFile(path.join(repo, '.gitignore'), 'f\n');
    await fs.writeFile(path.join(repo, 'f'), 'old\n');
    const workspace = makeWorkspace(repo);
    assert.equal((await workspace.write('f', 'worker\n')).isError, false);
    const record = workspace.baseSnapshots.get('f');
    assert.equal(typeof record?.digest, 'string', 'the base records the content digest');
    // Simulate a base recorded from a pre-command snapshot of an ignored file: digest only.
    workspace.baseSnapshots.set('f', { bytes: undefined, mode: record.mode, kind: 'file', digest: record.digest });
    await fs.writeFile(path.join(repo, 'f'), 'user\n');
    const applied = await workspace.applyToRepo();
    assert.equal(await fs.readFile(path.join(repo, 'f'), 'utf8'), 'worker\n',
      'raw ignored apply does not consult the base digest');
    assert.deepEqual(applied.conflicts, [], JSON.stringify(applied.conflicts));
    assert.equal(applied.modified_paths.includes('f'), false);
  } finally {
    await fs.rm(repo, { recursive: true, force: true });
  }
});

test('a merge file write rejects a failed final chmod and keeps the candidate private (v0.6.5 N22)', async () => {
  // `writeRepoFile` used to swallow a `chmod` failure, so the merged file landed `0644` with
  // no conflict. The failure now reaches `mutateOrConflict`, and the preserved candidate is
  // born `0600`.
  const repo = await makeRepo('flare-n22-chmod-strict-');
  const previousUmask = process.umask(0o022);
  try {
    const workspace = makeWorkspace(repo);
    await fs.writeFile(path.join(workspace.upper, 'fresh.txt'), 'staged\n');
    const dest = path.join(repo, 'fresh.txt');
    const originalChmod = fs.chmod;
    fs.chmod = async (target, mode) => {
      if (String(target) === dest) {
        const error = new Error('permission denied');
        error.code = 'EACCES';
        throw error;
      }
      return originalChmod.call(fs, target, mode);
    };
    try {
      const merged = await mergeModifyWorkspaces(repo, [workspace]);
      const conflict = merged.conflicts.find(entry => entry.rel === 'fresh.txt');
      assert.ok(conflict !== undefined, `a failed chmod must conflict: ${JSON.stringify(merged)}`);
      assert.equal(conflict.kind, 'structural');
      assert.match(conflict.reason, /could not write fresh\.txt/);
      assert.deepEqual(conflict.candidates, ['fresh.txt.conflict']);
      const candidate = path.join(repo, 'fresh.txt.conflict');
      assert.equal(await fs.readFile(candidate, 'utf8'), 'staged\n');
      assert.equal((await fs.lstat(candidate)).mode & 0o777, 0o600, 'the candidate is born private');
      assert.equal(merged.modified_paths.includes('fresh.txt'), false, 'the failed write is not reported as landed');
    } finally {
      fs.chmod = originalChmod;
    }
  } finally {
    process.umask(previousUmask);
    await fs.rm(repo, { recursive: true, force: true });
  }
});

test('tightening an existing file through the merge engine never exposes the new bytes at the looser mode (v0.6.5 Piece 6 review)', async () => {
  // `writeRepoFile` wrote the new bytes into the existing 0644 inode before `chmod`, so a
  // failed chmod left private bytes in a world-readable file. A tightening write now goes
  // through the private temp-and-rename: the live file keeps its old bytes and mode.
  const repo = await makeRepo('flare-p6-tighten-merge-');
  try {
    execFileSync('git', ['init', '-q'], { cwd: repo });
    const dest = path.join(repo, 'a.txt');
    await fs.writeFile(dest, 'old\n');
    await fs.chmod(dest, 0o644);
    const workspace = makeWorkspace(repo);
    assert.equal((await workspace.write('a.txt', 'secret\n')).isError, false);
    await fs.chmod(path.join(workspace.upper, 'a.txt'), 0o600);
    const originalChmod = fs.chmod;
    fs.chmod = async (target, mode) => {
      const name = String(target);
      if (name === dest || path.basename(name).startsWith('.dsh-apply-')) {
        const error = new Error('permission denied');
        error.code = 'EACCES';
        throw error;
      }
      return originalChmod.call(fs, target, mode);
    };
    try {
      const merged = await mergeModifyWorkspaces(repo, [workspace]);
      const conflict = merged.conflicts.find(entry => entry.rel === 'a.txt');
      assert.ok(conflict !== undefined, JSON.stringify(merged));
      assert.equal(conflict.kind, 'structural');
      assert.match(conflict.reason, /could not write a\.txt/);
      assert.equal(await fs.readFile(dest, 'utf8'), 'old\n',
        'the live file never receives the private bytes at the looser mode');
      assert.equal((await fs.lstat(dest)).mode & 0o777, 0o644, 'the live mode is untouched');
      const leftovers = (await fs.readdir(repo)).filter(name => name.startsWith('.dsh-apply-'));
      assert.deepEqual(leftovers, [], 'the private temp is cleaned up');
    } finally {
      fs.chmod = originalChmod;
    }
  } finally {
    await fs.rm(repo, { recursive: true, force: true });
  }
});

test('a private directory created by a sibling lands 0700 through the parallel merge (v0.6.6 A06)', async (t) => {
  // The merge engine created missing directories with the umask default (`0755`), so a
  // worker's `mkdir -m 0700 d && echo private > d/x` lost its mode in a parallel batch too.
  const repo = await makeRepo('flare-a06-');
  const previousUmask = process.umask(0o022);
  try {
    execFileSync('git', ['init', '-q'], { cwd: repo });
    await fs.writeFile(path.join(repo, 'other.txt'), 'base\n');
    const workspace = makeWorkspace(repo);
    if (!(await requireOverlayShell(t, workspace))) return;
    const sibling = makeWorkspace(repo);
    const staged = await workspace.shell('mkdir -m 0700 d && echo private > d/x', '.', 30);
    assert.equal(staged.isError, false, staged.content);
    assert.equal((await sibling.write('other.txt', 'sibling\n')).isError, false);

    const applied = await mergeModifyWorkspaces(repo, [workspace, sibling]);
    assert.deepEqual(applied.conflicts, []);
    assert.equal((await fs.lstat(path.join(repo, 'd'))).mode & 0o777, 0o700,
      'the staged private directory keeps 0700 in the parallel merge');
    assert.equal(await fs.readFile(path.join(repo, 'd', 'x'), 'utf8'), 'private\n');
    assert.equal(await fs.readFile(path.join(repo, 'other.txt'), 'utf8'), 'sibling\n');
  } finally {
    process.umask(previousUmask);
    await fs.rm(repo, { recursive: true, force: true });
  }
});

test('a conflict whose candidates cannot be written reports unpreserved and claims none (v0.7.0 Pass 4B)', async () => {
  // Candidate preservation is the only copy of the incoming bytes when the live file has to
  // be kept: when every candidate write is refused the merge must say so with
  // `unpreserved: true` and report no candidate name it never wrote.
  const repo = await makeRepo('flare-candidate-refused-');
  const originalWriteFile = fs.writeFile;
  try {
    const base = Buffer.from([0, 1, 2, 3]);
    const ours = Buffer.from([0, 1, 2, 4]);
    const theirs = Buffer.from([0, 1, 2, 5]);
    await fs.writeFile(path.join(repo, 'blob.bin'), base);
    const first = makeWorkspace(repo);
    const second = makeWorkspace(repo);
    await fs.writeFile(path.join(first.upper, 'blob.bin'), ours);
    await fs.writeFile(path.join(second.upper, 'blob.bin'), theirs);

    fs.writeFile = async function refusingCandidates(target, data, options) {
      if (String(target).includes('blob.bin.')) {
        throw Object.assign(new Error(`EACCES: permission denied, open '${target}'`), { code: 'EACCES' });
      }
      return await originalWriteFile.call(this, target, data, options);
    };
    const merged = await mergeModifyWorkspaces(repo, [first, second]);
    fs.writeFile = originalWriteFile;

    assert.equal(merged.conflicts.length, 1, JSON.stringify(merged.conflicts));
    const conflict = merged.conflicts[0];
    assert.equal(conflict.kind, 'binary');
    assert.deepEqual(conflict.candidates, [], 'no candidate name is reported when none was written');
    assert.match(conflict.reason, /could not preserve/);
    assert.equal(merged.unpreserved, true, 'the settlement flags that the conflict content is unpreserved');
    assert.equal((await fs.readFile(path.join(repo, 'blob.bin'))).equals(ours), true, 'the live file stays ours');
    assert.deepEqual(merged.modified_paths, ['blob.bin']);
  } finally {
    fs.writeFile = originalWriteFile;
    await fs.rm(repo, { recursive: true, force: true });
  }
});

test('a written f.base candidate never masks a lost incoming f.theirs payload', async () => {
  // The binary conflict path preserves `.base` then `.theirs`. When every `.theirs` name is
  // already taken, `.base` still writes cleanly: the settlement must flag `unpreserved` and
  // the reason must name the lost incoming bytes instead of claiming everything survived.
  const repo = await makeRepo('flare-candidate-partial-');
  try {
    const base = Buffer.from([0, 1, 2, 3]);
    const ours = Buffer.from([0, 1, 2, 4]);
    const theirs = Buffer.from([0, 1, 2, 5]);
    await fs.writeFile(path.join(repo, 'f'), base);
    for (let attempt = 0; attempt <= 20; attempt += 1) {
      await fs.writeFile(path.join(repo, attempt === 0 ? 'f.theirs' : `f.theirs.${attempt}`), 'taken\n');
    }
    const first = makeWorkspace(repo);
    const second = makeWorkspace(repo);
    await fs.writeFile(path.join(first.upper, 'f'), ours);
    await fs.writeFile(path.join(second.upper, 'f'), theirs);

    const merged = await mergeModifyWorkspaces(repo, [first, second]);

    assert.equal(merged.conflicts.length, 1, JSON.stringify(merged.conflicts));
    const conflict = merged.conflicts[0];
    assert.equal(conflict.kind, 'binary');
    assert.deepEqual(conflict.candidates, ['f.base'], 'the base candidate was written');
    assert.equal(merged.unpreserved, true, 'the lost incoming payload flags the settlement');
    assert.match(conflict.reason, /could not preserve the incoming bytes/);
    assert.equal((await fs.readFile(path.join(repo, 'f'))).equals(ours), true, 'the live file stays ours');
    assert.equal((await fs.readFile(path.join(repo, 'f.base'))).equals(base), true);
    assert.deepEqual(merged.modified_paths, ['f', 'f.base']);
  } finally {
    await fs.rm(repo, { recursive: true, force: true });
  }
});

test('a late sibling blocked by a landed file reports unpreserved when its candidates cannot be written (H08)', async () => {
  // An earlier settlement landed the file `f`; a late sibling adds `f/child`. Preserving
  // the landed file as `f.conflict`/`f.base` fails (EACCES), so the late subtree exists
  // only in its overlay. The conflict wording is "could not be preserved", which the old
  // prose substring match missed: the settlement must still flag `unpreserved` and the
  // batch must retain the overlay for recovery.
  const repo = await makeRepo('flare-landed-candidate-refused-');
  const originalWriteFile = fs.writeFile;
  const disposed = [];
  try {
    const landedWorkspace = makeWorkspace(repo);
    const lateWorkspace = makeWorkspace(repo);
    const realDispose = lateWorkspace.dispose.bind(lateWorkspace);
    lateWorkspace.dispose = async () => { disposed.push(lateWorkspace.root); return await realDispose(); };
    assert.equal((await landedWorkspace.write('f', 'landed file bytes\n')).isError, false);
    assert.equal((await lateWorkspace.write('f/child', 'late child bytes\n')).isError, false);

    const batcher = createModifyBatcher({
      apply: async (workspace) => await workspace.applyToRepo(),
      merge: async (workspaces, _context, meta) => await mergeModifyWorkspaces(repo, workspaces, meta),
    });
    const context = { repoRoot: repo, sessionId: 's-landed-unpreserved' };
    const key = 's-landed-unpreserved:c';
    // A two-sibling parallel batch: the accepted workspace lands `f` when the failed
    // sibling completes the batch, and the batch records `f` as already landed.
    assert.equal(await batcher.join({
      key, expected: 2, workspace: landedWorkspace, context,
      owner: { callId: 'call-landed', task: 'Land f' },
    }), undefined);
    const landed = await batcher.join({
      key, expected: 2, workspace: undefined, success: false, callId: 'call-failed', context,
    });
    assert.deepEqual(landed.modified_paths, ['f']);
    assert.equal(await fs.readFile(path.join(repo, 'f'), 'utf8'), 'landed file bytes\n');

    fs.writeFile = async (target, data, options) => {
      const name = String(target);
      if (path.dirname(name) === repo && /^f\.(?:conflict|base)/.test(path.basename(name))) {
        throw Object.assign(new Error(`EACCES: permission denied, open '${name}'`), { code: 'EACCES' });
      }
      return await originalWriteFile.call(fs, target, data, options);
    };
    const applied = await batcher.join({
      key, expected: 1, workspace: lateWorkspace, callId: 'call-late', context,
      owner: { callId: 'call-late', task: 'Add f/child' },
    });
    fs.writeFile = originalWriteFile;

    assert.equal(applied.unpreserved, true, 'the unpreserved late change is flagged explicitly');
    assert.deepEqual(applied.retained_overlays, [lateWorkspace.root], 'the batch keeps the overlay');
    assert.deepEqual(disposed, [], 'the retained overlay is not disposed');
    const conflict = applied.conflicts.find(entry => entry.rel === 'f/child');
    assert.ok(conflict !== undefined, JSON.stringify(applied.conflicts));
    assert.equal(conflict.kind, 'structural');
    assert.match(conflict.reason, /could not be preserved/);
    assert.deepEqual(conflict.candidates, []);
    assert.equal(await fs.readFile(path.join(repo, 'f'), 'utf8'), 'landed file bytes\n');
    assert.equal(await fs.readFile(path.join(lateWorkspace.upper, 'f', 'child'), 'utf8'), 'late child bytes\n',
      'the late subtree survives in the retained overlay');
  } finally {
    fs.writeFile = originalWriteFile;
    await fs.rm(repo, { recursive: true, force: true });
  }
});

test('a staged empty directory over a special file keeps the live entry without flagging unpreserved', async () => {
  // A staged directory has no file bytes to preserve: keeping the live FIFO and reporting
  // `could not preserve this change (no conflict candidate could be written)` must not
  // flag the settlement unpreserved and retain the overlay for nothing (merge.js:1740).
  const repo = await makeRepo('flare-special-dir-');
  try {
    execFileSync('mkfifo', [path.join(repo, 'f')]);
    const workspace = makeWorkspace(repo);
    const stagedDir = path.join(workspace.upper, 'f');
    await fs.mkdir(stagedDir, { recursive: true });

    const merged = await mergeModifyWorkspaces(repo, [workspace], {
      changes: [{ rel: 'f', kind: 'modified', after: stagedDir }],
    });
    const conflict = merged.conflicts.find(entry => entry.rel === 'f');
    assert.ok(conflict !== undefined, JSON.stringify(merged.conflicts));
    assert.equal(conflict.kind, 'structural');
    assert.deepEqual(conflict.candidates, []);
    assert.match(conflict.reason, /could not preserve this change/);
    assert.equal(merged.unpreserved, undefined, 'nothing had file bytes to preserve');
    assert.equal((await fs.lstat(path.join(repo, 'f'))).isFIFO(), true, 'the live special file stays');
  } finally {
    await fs.rm(repo, { recursive: true, force: true });
  }
});

test('a conflict candidate skips a path another sibling claims in the same batch (v0.7.0 Pass 4B review)', async () => {
  // Sibling A edits `a.txt` while the editor deletes it (a delete-vs-edit conflict whose
  // proposal is preserved beside it); sibling B creates `a.txt.conflict` itself. The
  // candidate must not take the name sibling B is about to land, so it moves to
  // `a.txt.conflict.1` and sibling B's file survives intact.
  const repo = await makeRepo('flare-4b-candidate-blocked-');
  try {
    await fs.writeFile(path.join(repo, 'a.txt'), 'old\n');
    const editor = makeWorkspace(repo);
    const claim = makeWorkspace(repo);
    const edited = await editor.write('a.txt', 'worker\n');
    assert.equal(edited.isError, false, edited.content);
    const claimed = await claim.write('a.txt.conflict', 'sibling claims this name\n');
    assert.equal(claimed.isError, false, claimed.content);
    // The editor deletes the file the worker edited.
    await fs.rm(path.join(repo, 'a.txt'));

    const merged = await mergeModifyWorkspaces(repo, [editor, claim]);

    const conflict = merged.conflicts.find(entry => entry.rel === 'a.txt');
    assert.ok(conflict !== undefined, JSON.stringify(merged.conflicts));
    assert.equal(conflict.kind, 'text');
    assert.deepEqual(conflict.candidates, ['a.txt.conflict.1'],
      'the candidate skips the sibling-claimed name');
    assert.equal(await fs.readFile(path.join(repo, 'a.txt.conflict'), 'utf8'), 'sibling claims this name\n');
    assert.equal(await fs.readFile(path.join(repo, 'a.txt.conflict.1'), 'utf8'), 'worker\n');
    assert.ok(merged.modified_paths.includes('a.txt.conflict'), 'the sibling file landed');
    assert.ok(merged.modified_paths.includes('a.txt.conflict.1'), 'the candidate is reported');
  } finally {
    await fs.rm(repo, { recursive: true, force: true });
  }
});
