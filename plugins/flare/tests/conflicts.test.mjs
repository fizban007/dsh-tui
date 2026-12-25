import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { conflictNotice, ownerLabel, partitionConflicts } from '../src/conflicts.js';
import { makeWorkspace } from './support/workspaces.mjs';
import { mergeModifyWorkspaces } from '../src/merge.js';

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
