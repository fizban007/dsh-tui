import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { conflictNotice, ownerLabel, partitionConflicts } from '../src/conflicts.js';
import { makeWorkspace } from './support/workspaces.mjs';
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

test('a third sibling can not claim the name a conflict candidate was written at (H11)', async () => {
  // Siblings write `f`, `f/child` and a path under `f.conflict`: the structural conflict for
  // `f` used to preserve its bytes at `f.conflict`, and the third sibling's `ensureRepoDir`
  // then turned that exact name into a directory — the conflict record named a copy that no
  // longer existed. Every proposed path and every directory prefix a sibling needs is
  // reserved before any candidate is allocated, so the copy lands at a name no sibling
  // claims and is still on disk when the merge returns.
  const owners = [
    { callId: 'call-a', task: 'Write file f' },
    { callId: 'call-b', task: 'Write f/child' },
    { callId: 'call-c', task: 'Write f.conflict/nested' },
  ];
  const orders = [
    { label: 'file sibling first', indexes: [0, 1, 2] },
    { label: 'name-claiming sibling first', indexes: [0, 2, 1] },
    { label: 'descendant sibling first', indexes: [1, 0, 2] },
  ];
  for (const order of orders) {
    const repo = await makeRepo('flare-merge-candidate-dir-');
    try {
      const fileWorkspace = makeWorkspace(repo);
      const childWorkspace = makeWorkspace(repo);
      const claimWorkspace = makeWorkspace(repo);
      const built = [fileWorkspace, childWorkspace, claimWorkspace];
      for (const [index, rel, content] of [
        [0, 'f', 'from the file sibling\n'],
        [1, 'f/child', 'from the child sibling\n'],
        [2, 'f.conflict/nested', 'from the name-claiming sibling\n'],
      ]) {
        const written = await built[index].write(rel, content);
        assert.equal(written.isError, false, `${order.label}: ${written.content}`);
      }
      const workspaces = order.indexes.map(index => built[index]);
      const merged = await mergeModifyWorkspaces(repo, workspaces, { owners: order.indexes.map(index => owners[index]) });

      const ancestorConflict = merged.conflicts.find(conflict => conflict.rel === 'f' && conflict.kind === 'structural');
      assert.ok(ancestorConflict !== undefined, `${order.label}: expected an "f" conflict, got ${JSON.stringify(merged.conflicts)}`);
      // `f.conflict` is the directory the third sibling needs, so the file sibling's bytes
      // are preserved under the next free name instead.
      assert.deepEqual(ancestorConflict.candidates, ['f.conflict.1'], order.label);
      assert.match(ancestorConflict.reason, /preserved this file as f\.conflict\.1$/, order.label);
      // Every candidate the record names exists with the file sibling's exact bytes…
      for (const candidate of ancestorConflict.candidates) {
        assert.equal(await fs.readFile(path.join(repo, candidate), 'utf8'), 'from the file sibling\n', order.label);
        assert.ok(merged.modified_paths.includes(candidate), `${order.label}: ${candidate} is reported`);
      }
      // …while the directory form and the third sibling's own path both landed untouched.
      assert.equal((await fs.stat(path.join(repo, 'f'))).isDirectory(), true, order.label);
      assert.equal(await fs.readFile(path.join(repo, 'f', 'child'), 'utf8'), 'from the child sibling\n', order.label);
      assert.equal((await fs.stat(path.join(repo, 'f.conflict'))).isDirectory(), true, order.label);
      assert.equal(
        await fs.readFile(path.join(repo, 'f.conflict', 'nested'), 'utf8'),
        'from the name-claiming sibling\n',
        order.label,
      );
      assert.ok(merged.modified_paths.includes('f/child'), order.label);
      assert.ok(merged.modified_paths.includes('f.conflict/nested'), order.label);
      assert.ok(!merged.modified_paths.includes('f'), order.label);
      // The competing descendant's record names the same surviving candidate.
      const descendantConflict = merged.conflicts.find(conflict => conflict.rel === 'f/child' && conflict.kind === 'structural');
      assert.deepEqual(descendantConflict?.candidates, ['f.conflict.1'], order.label);
    } finally {
      await fs.rm(repo, { recursive: true, force: true });
    }
  }
});

test('a sibling proposing the candidate name as a file cannot overwrite the preserved copy (H11)', async () => {
  const repo = await makeRepo('flare-merge-candidate-file-');
  try {
    const fileWorkspace = makeWorkspace(repo);
    const childWorkspace = makeWorkspace(repo);
    const claimWorkspace = makeWorkspace(repo);
    for (const [workspace, rel, content] of [
      [fileWorkspace, 'f', 'from the file sibling\n'],
      [childWorkspace, 'f/child', 'from the child sibling\n'],
      [claimWorkspace, 'f.conflict', 'written by the third sibling\n'],
    ]) {
      const written = await workspace.write(rel, content);
      assert.equal(written.isError, false, written.content);
    }
    const merged = await mergeModifyWorkspaces(repo, [fileWorkspace, childWorkspace, claimWorkspace], {
      owners: [
        { callId: 'call-a', task: 'Write file f' },
        { callId: 'call-b', task: 'Write f/child' },
        { callId: 'call-c', task: 'Write f.conflict' },
      ],
    });
    const ancestorConflict = merged.conflicts.find(conflict => conflict.rel === 'f' && conflict.kind === 'structural');
    assert.ok(ancestorConflict !== undefined, JSON.stringify(merged.conflicts));
    assert.deepEqual(ancestorConflict.candidates, ['f.conflict.1']);
    // Each sibling's own bytes survive at the name it claimed, and the candidate past it.
    assert.equal(await fs.readFile(path.join(repo, 'f.conflict'), 'utf8'), 'written by the third sibling\n');
    assert.equal(await fs.readFile(path.join(repo, 'f.conflict.1'), 'utf8'), 'from the file sibling\n');
    assert.equal(await fs.readFile(path.join(repo, 'f', 'child'), 'utf8'), 'from the child sibling\n');
    assert.ok(merged.modified_paths.includes('f.conflict'));
    assert.ok(merged.modified_paths.includes('f.conflict.1'));
    assert.ok(merged.modified_paths.includes('f/child'));
  } finally {
    await fs.rm(repo, { recursive: true, force: true });
  }
});
