import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { makeWorkspace, requireOverlayShell } from './support/workspaces.mjs';
import { ancestorObstruction, resolveEffectiveEntry, writeRepoConflictCandidate } from '../src/workspaces.js';
import { atomicReplaceDirectoryWithFile, atomicReplaceFile, atomicReplaceSymlink } from '../src/merge.js';

/**
 * F01, F07, F08, F09 of the v0.5.3 review, H07 of the re-audit, M07/M08 of the second one and
 * R11/R12/R14 of the third one: a nested write (`f/child`) — through the file tools or through
 * a shell command — must not convert an existing file `f` into a directory, nor delete one
 * that appeared after the write; a directory the editor created at the staged path, or an
 * edit it made to a file the worker copied up, must survive the single apply (kept beside a
 * conflict candidate or three-way merged, never overwritten); a text edit must not rewrite
 * non-UTF-8 bytes it was never asked to touch; a permission change made in the overlay must
 * survive later writes; a missing or non-string argument must be refused at runtime instead
 * of truncating a file or inserting the literal `undefined`; a path the worker removed
 * (`rm f`) must still be writable, with a recreated directory hiding the deleted lower tree
 * again; a file the editor saved under a re-created directory after the removal must survive
 * the apply; a recreation that fails after `mkdir -p` must leave no empty parent directory
 * behind (R18); the merged read view must keep an opaque ancestor opaque at every depth
 * beneath it; and an overlay shell command's base, deletion scopes and ancestor kinds must
 * come from a snapshot of the repository taken BEFORE the command runs, so an editor save
 * made while the command ran — or between a `rm` and the worker's recreation — is a conflict
 * rather than the base (Round-4 T09, T15) — and that snapshot is taken for writable
 * workspaces only, stops at the caller's abort between entries and read chunks, and hashes
 * a gitignored binary without holding its bytes (Round-5 U23); and the repository's own
 * `.git/index` is validated against the index the workspace opened with, so the worker's
 * staged copy never reverts a staging the user made in the repository meanwhile (Round-5 U12).
 */

/** A canonical repository directory, removed by the caller. */
async function makeRepo() {
  return await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'flare-write-guard-')));
}

/** Write a map of repo-relative path -> contents under `root`. */
async function writeFiles(root, files) {
  for (const [rel, content] of Object.entries(files)) {
    const target = path.join(root, rel);
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, content);
  }
}

/** Whether `target` exists at all. */
async function exists(target) {
  return await fs.lstat(target).then(() => true, () => false);
}

test('write refuses to convert an existing repository file into a directory (F01)', async () => {
  const repo = await makeRepo();
  const precious = 'the file bytes nothing else holds\n';
  try {
    await writeFiles(repo, { f: precious, 'keep.txt': 'keep\n' });
    const workspace = makeWorkspace(repo);

    // The obstructing ancestor is visible in the merged view before anything is created.
    assert.deepEqual(await ancestorObstruction(workspace, 'f/child'), { relative: 'f', kind: 'file' });

    const nested = await workspace.write('f/child', 'child\n');
    assert.equal(nested.isError, true);
    assert.match(nested.content, /f is a regular file, not a directory/);
    // Nothing was copied up: no upper `f/` directory exists to shadow (and later delete) `f`.
    assert.equal(await exists(path.join(workspace.upper, 'f')), false);
    assert.deepEqual(await workspace.changedFiles(), []);

    // Applying the (empty) overlay leaves the repository byte-for-byte as it was.
    await workspace.applyToRepo();
    const stat = await fs.lstat(path.join(repo, 'f'));
    assert.equal(stat.isFile(), true, 'f must still be a regular file');
    assert.equal(await fs.readFile(path.join(repo, 'f'), 'utf8'), precious);
  } finally {
    await fs.rm(repo, { recursive: true, force: true });
  }
});

test('the ancestor check walks every component and covers upper files and symlinks (F01)', async () => {
  const repo = await makeRepo();
  try {
    await writeFiles(repo, { a: 'file named a\n', 'target.txt': 'real file\n' });
    await fs.symlink('target.txt', path.join(repo, 'lnk'));
    const workspace = makeWorkspace(repo);

    // A deeper path names the same obstructing ancestor.
    const deep = await workspace.write('a/b/c.txt', 'deep\n');
    assert.equal(deep.isError, true);
    assert.match(deep.content, /a is a regular file, not a directory/);

    // A symlink ancestor is an obstruction too. The raw merged view reports the link as
    // `symlink`, and `resolveTarget` canonicalizes `lnk` to the file it points at, so the
    // write is refused whichever spelling it is asked for.
    assert.deepEqual(await ancestorObstruction(workspace, 'lnk/child'), { relative: 'lnk', kind: 'symlink' });
    const viaLink = await workspace.write('lnk/child', 'child\n');
    assert.equal(viaLink.isError, true);
    assert.match(viaLink.content, /(lnk is a symlink|target\.txt is a regular file), not a directory/);
    assert.equal(await exists(path.join(workspace.upper, 'lnk')), false);
    assert.equal(await exists(path.join(workspace.upper, 'target.txt')), false);

    // A file the worker itself created in the overlay obstructs just the same.
    assert.equal((await workspace.write('top', 'created in the overlay\n')).isError, false);
    const underUpperFile = await workspace.write('top/child', 'child\n');
    assert.equal(underUpperFile.isError, true);
    assert.match(underUpperFile.content, /top is a regular file, not a directory/);
    assert.equal((await fs.lstat(path.join(workspace.upper, 'top'))).isFile(), true);

    // An explicitly removed file (`rm f` leaves a `.wh.f` whiteout) may become a directory:
    // the merged view shows it absent, so creating beneath it destroys nothing.
    await fs.writeFile(path.join(workspace.upper, '.wh.a'), '');
    assert.equal(await ancestorObstruction(workspace, 'a/b/c.txt'), undefined);
    const afterRemoval = await workspace.write('a/b/c.txt', 'now allowed\n');
    assert.equal(afterRemoval.isError, false, afterRemoval.content);
    assert.equal(await fs.readFile(path.join(workspace.upper, 'a/b/c.txt'), 'utf8'), 'now allowed\n');
    // The repository's file is still there until the overlay is applied.
    assert.equal(await fs.readFile(path.join(repo, 'a'), 'utf8'), 'file named a\n');
  } finally {
    await fs.rm(repo, { recursive: true, force: true });
  }
});

test('edit refuses a nested path whose ancestor is a file in the merged view (F01)', async () => {
  const repo = await makeRepo();
  try {
    await writeFiles(repo, { f: 'file bytes\n', 'nested/child.txt': 'child\n' });
    const workspace = makeWorkspace(repo);
    const underFile = await workspace.edit('f/child', 'x', 'y');
    assert.equal(underFile.isError, true);
    assert.match(underFile.content, /f is a regular file, not a directory/);
    assert.equal(await exists(path.join(workspace.upper, 'f')), false);

    // A legitimately nested existing file still edits.
    const ok = await workspace.edit('nested/child.txt', 'child', 'CHILD');
    assert.equal(ok.isError, false, ok.content);
  } finally {
    await fs.rm(repo, { recursive: true, force: true });
  }
});

test('write validates its content argument at runtime instead of truncating the file (F09)', async () => {
  const repo = await makeRepo();
  try {
    await writeFiles(repo, { 'notes.txt': 'precious contents\n' });
    const workspace = makeWorkspace(repo);

    // A missing `content` used to be coerced to '' and emptied the existing file.
    const missing = await workspace.write('notes.txt');
    assert.equal(missing.isError, true);
    assert.match(missing.content, /content must be a string \(got nothing\)/);
    assert.equal(await exists(path.join(workspace.upper, 'notes.txt')), false);
    assert.deepEqual(await workspace.changedFiles(), []);
    assert.equal(await fs.readFile(path.join(repo, 'notes.txt'), 'utf8'), 'precious contents\n');

    // Any non-string value is refused the same way.
    for (const [label, value] of [['null', null], ['number', 42], ['object', { text: 'x' }]]) {
      const refused = await workspace.write('notes.txt', value);
      assert.equal(refused.isError, true, label);
      assert.match(refused.content, /content must be a string/, label);
    }
    assert.equal(await exists(path.join(workspace.upper, 'notes.txt')), false);

    // An intentionally supplied empty string is still a valid write of an empty file.
    const emptied = await workspace.write('notes.txt', '');
    assert.equal(emptied.isError, false, emptied.content);
    assert.equal(await fs.readFile(path.join(workspace.upper, 'notes.txt'), 'utf8'), '');
  } finally {
    await fs.rm(repo, { recursive: true, force: true });
  }
});

test('edit validates its target and replacement arguments at runtime (F09)', async () => {
  const repo = await makeRepo();
  try {
    await writeFiles(repo, { 'a.txt': 'one\ntwo\n' });
    const workspace = makeWorkspace(repo);

    // A missing `replacement` used to insert the literal text `undefined`.
    const missingReplacement = await workspace.edit('a.txt', 'two');
    assert.equal(missingReplacement.isError, true);
    assert.match(missingReplacement.content, /replacement must be a string/);
    assert.equal(await exists(path.join(workspace.upper, 'a.txt')), false);
    const upperFiles = await fs.readdir(path.join(workspace.upper));
    assert.deepEqual(upperFiles, [], 'nothing may be written into the overlay');

    for (const [label, value] of [['null', null], ['number', 7], ['object', {}]]) {
      const refused = await workspace.edit('a.txt', 'two', value);
      assert.equal(refused.isError, true, label);
      assert.match(refused.content, /replacement must be a string/, label);
    }
    // A missing (or non-string) target is refused before anything is read or written.
    for (const [label, target] of [['undefined', undefined], ['empty', ''], ['number', 2]]) {
      const refused = await workspace.edit('a.txt', target, 'X');
      assert.equal(refused.isError, true, label);
      assert.match(refused.content, /target text must not be empty/, label);
    }

    // An intentionally supplied empty replacement deletes the target span.
    const deleted = await workspace.edit('a.txt', 'two\n', '');
    assert.equal(deleted.isError, false, deleted.content);
    assert.equal(await fs.readFile(path.join(workspace.upper, 'a.txt'), 'utf8'), 'one\n');
    assert.ok(!(await fs.readFile(path.join(workspace.upper, 'a.txt'), 'utf8')).includes('undefined'));
  } finally {
    await fs.rm(repo, { recursive: true, force: true });
  }
});

test('edit refuses a file whose bytes are not valid UTF-8 instead of rewriting them (F07)', async () => {
  const repo = await makeRepo();
  // "hi \xff ok\n": the 0xff has no UTF-8 decoding, so a decode/re-encode round trip
  // would silently turn it into U+FFFD (ef bf bd) and grow the file.
  const binary = Buffer.from([0x68, 0x69, 0x20, 0xff, 0x20, 0x6f, 0x6b, 0x0a]);
  try {
    await fs.writeFile(path.join(repo, 'latin1.txt'), binary);
    const workspace = makeWorkspace(repo);

    const refused = await workspace.edit('latin1.txt', 'ok', 'fine');
    assert.equal(refused.isError, true, 'a lossy edit is refused');
    assert.match(refused.content, /latin1\.txt: file is not valid UTF-8/);
    assert.equal(await exists(path.join(workspace.upper, 'latin1.txt')), false, 'nothing is copied up');
    assert.deepEqual(await workspace.changedFiles(), []);

    // The repository's bytes are untouched, byte for byte.
    assert.deepEqual(await fs.readFile(path.join(repo, 'latin1.txt')), binary);

    // Valid UTF-8 with multi-byte characters still round-trips losslessly.
    const multilingual = 'héllo wörld 日本語 🚀\n';
    await fs.writeFile(path.join(repo, 'multilingual.txt'), multilingual);
    const edited = await workspace.edit('multilingual.txt', 'wörld', 'WÖRLD');
    assert.equal(edited.isError, false, edited.content);
    assert.equal(
      await fs.readFile(path.join(workspace.upper, 'multilingual.txt'), 'utf8'),
      'héllo WÖRLD 日本語 🚀\n',
    );
    // The repository's own copy is untouched until the overlay is applied.
    assert.equal(await fs.readFile(path.join(repo, 'multilingual.txt'), 'utf8'), multilingual);
  } finally {
    await fs.rm(repo, { recursive: true, force: true });
  }
});

test('a chmod made in the overlay survives later writes and edits of the same path (F08)', async () => {
  const repo = await makeRepo();
  try {
    await writeFiles(repo, { 'run.sh': 'echo hi\n', 'tool.sh': 'echo tool\n' });
    await fs.chmod(path.join(repo, 'run.sh'), 0o644);
    await fs.chmod(path.join(repo, 'tool.sh'), 0o755);
    const workspace = makeWorkspace(repo);
    const upperMode = async (name) => (await fs.lstat(path.join(workspace.upper, name))).mode & 0o777;

    // The first copy-up still inherits the repository's mode, executable bit included.
    const first = await workspace.edit('tool.sh', 'tool', 'TOOL');
    assert.equal(first.isError, false, first.content);
    assert.equal(await upperMode('tool.sh'), 0o755, 'the copy-up keeps the repository mode');

    // The worker marks its copy executable in the overlay …
    const created = await workspace.write('run.sh', 'echo hi\n');
    assert.equal(created.isError, false, created.content);
    assert.equal(await upperMode('run.sh'), 0o644);
    await fs.chmod(path.join(workspace.upper, 'run.sh'), 0o755);

    // … and a later edit or write of the same path must not reset it to the lower 0644.
    const edited = await workspace.edit('run.sh', 'hi', 'there');
    assert.equal(edited.isError, false, edited.content);
    assert.equal(await upperMode('run.sh'), 0o755, 'the edit kept the overlay chmod');
    assert.equal(await fs.readFile(path.join(workspace.upper, 'run.sh'), 'utf8'), 'echo there\n');

    const rewritten = await workspace.write('run.sh', 'echo rewritten\n');
    assert.equal(rewritten.isError, false, rewritten.content);
    assert.equal(await upperMode('run.sh'), 0o755, 'the write kept the overlay chmod');

    // The change set reports the executable mode, and applying it carries it into the repo.
    assert.deepEqual(
      (await workspace.changedFiles()).map(change => change.rel).sort(),
      ['run.sh', 'tool.sh'],
    );
    await workspace.applyToRepo();
    assert.equal((await fs.lstat(path.join(repo, 'run.sh'))).mode & 0o777, 0o755);
    assert.equal(await fs.readFile(path.join(repo, 'run.sh'), 'utf8'), 'echo rewritten\n');
    assert.equal(await fs.readFile(path.join(repo, 'tool.sh'), 'utf8'), 'echo TOOL\n');
  } finally {
    await fs.rm(repo, { recursive: true, force: true });
  }
});

test('apply keeps a repository file saved where the overlay staged a directory (H07)', async () => {
  const repo = await makeRepo();
  try {
    await writeFiles(repo, { 'keep.txt': 'keep\n' });
    const workspace = makeWorkspace(repo);
    // The worker stages `f/child` while the repository has no `f`.
    const wrote = await workspace.write('f/child', 'the worker bytes\n');
    assert.equal(wrote.isError, false, wrote.content);
    assert.deepEqual([...workspace.ancestorSnapshots], [['f', 'absent']]);

    // The user saves a regular file `f` before the batch applies.
    const userBytes = 'saved by the user\n';
    await fs.writeFile(path.join(repo, 'f'), userBytes);

    const applied = await workspace.applyToRepo();
    // The repository's file survived untouched, and no directory replaced it.
    const stat = await fs.lstat(path.join(repo, 'f'));
    assert.equal(stat.isFile(), true, 'f must still be a regular file');
    assert.equal(await fs.readFile(path.join(repo, 'f'), 'utf8'), userBytes);
    // The change is reported as a structural conflict naming both sides…
    assert.equal(applied.conflicts.length, 1, JSON.stringify(applied.conflicts));
    const conflict = applied.conflicts[0];
    assert.equal(conflict.rel, 'f/child');
    assert.equal(conflict.kind, 'structural');
    assert.match(conflict.reason, /the repository entry f is a regular file now but was absent when this worker wrote f\/child; kept the repository's entry and preserved this change as f~child\.conflict/);
    assert.deepEqual(conflict.candidates, ['f~child.conflict']);
    // …the worker's bytes are preserved at a candidate that needed no directory under `f`…
    assert.equal(await fs.readFile(path.join(repo, 'f~child.conflict'), 'utf8'), 'the worker bytes\n');
    // …and `f/child` never landed: the change set reports the candidate instead.
    assert.equal(await exists(path.join(repo, 'f', 'child')), false);
    assert.ok(!applied.modified_paths.includes('f/child'), JSON.stringify(applied.modified_paths));
    assert.deepEqual(applied.modified_paths, ['f~child.conflict']);
  } finally {
    await fs.rm(repo, { recursive: true, force: true });
  }
});

test('apply still replaces an ancestor whose type did not change since the write (H07 control)', async () => {
  const repo = await makeRepo();
  try {
    await writeFiles(repo, { f: 'a file the worker removes\n' });
    const workspace = makeWorkspace(repo);
    // The worker removed `f` and staged a directory there: the repository still shows the
    // regular file it saw at write time, so replacing it is what the worker asked for.
    await fs.writeFile(path.join(repo, 'f'), 'a file the worker removes\n');
    await fs.mkdir(path.join(workspace.upper, 'f'), { recursive: true });
    await fs.writeFile(path.join(workspace.upper, 'f', 'child'), 'staged\n');
    workspace.ancestorSnapshots.set('f', 'file');

    const applied = await workspace.applyToRepo();
    assert.deepEqual(applied.conflicts, []);
    assert.equal((await fs.lstat(path.join(repo, 'f'))).isDirectory(), true);
    assert.equal(await fs.readFile(path.join(repo, 'f', 'child'), 'utf8'), 'staged\n');
    assert.ok(applied.modified_paths.includes('f/child'), JSON.stringify(applied.modified_paths));

    // A directory that appeared in the repository where the overlay staged one is no loss
    // either: the change lands inside it.
    const second = makeWorkspace(repo);
    const wrote = await second.write('d/inner.txt', 'inner\n');
    assert.equal(wrote.isError, false, wrote.content);
    await fs.mkdir(path.join(repo, 'd'), { recursive: true });
    await fs.writeFile(path.join(repo, 'd', 'user.txt'), 'user\n');
    const secondApplied = await second.applyToRepo();
    assert.deepEqual(secondApplied.conflicts, []);
    assert.equal(await fs.readFile(path.join(repo, 'd', 'inner.txt'), 'utf8'), 'inner\n');
    assert.equal(await fs.readFile(path.join(repo, 'd', 'user.txt'), 'utf8'), 'user\n');
  } finally {
    await fs.rm(repo, { recursive: true, force: true });
  }
});

test('apply keeps a repository file saved above a shell-created directory (R11)', async (t) => {
  const repo = await makeRepo();
  try {
    await writeFiles(repo, { 'g.txt': 'an unrelated repository file\n' });
    const workspace = makeWorkspace(repo);
    if (!(await requireOverlayShell(t, workspace))) return;
    // A shell command creates the directory `f` over a path that is absent in the
    // repository; the file tools are not involved, so the ancestor kind has to come from
    // the upper layer the command left behind.
    const ran = await workspace.shell('mkdir f && echo A > f/child', '.', 30);
    assert.equal(ran.isError, false, ran.content);
    assert.deepEqual([...workspace.ancestorSnapshots], [['f', 'absent']]);

    // The user saves a regular file `f` in the live repository before the overlay applies.
    const userBytes = 'saved by the user\n';
    await fs.writeFile(path.join(repo, 'f'), userBytes);

    const applied = await workspace.applyToRepo();
    // The repository's file survived untouched, and no directory replaced it.
    const stat = await fs.lstat(path.join(repo, 'f'));
    assert.equal(stat.isFile(), true, 'f must still be a regular file');
    assert.equal(await fs.readFile(path.join(repo, 'f'), 'utf8'), userBytes);
    // The staged change is a structural conflict that preserves the shell's bytes.
    assert.equal(applied.conflicts.length, 1, JSON.stringify(applied.conflicts));
    const conflict = applied.conflicts[0];
    assert.equal(conflict.rel, 'f/child');
    assert.equal(conflict.kind, 'structural');
    assert.match(conflict.reason, /the repository entry f is a regular file now but was absent when this worker wrote f\/child; kept the repository's entry and preserved this change as f~child\.conflict/);
    assert.deepEqual(conflict.candidates, ['f~child.conflict']);
    assert.equal(await fs.readFile(path.join(repo, 'f~child.conflict'), 'utf8'), 'A\n');
    assert.equal(await exists(path.join(repo, 'f', 'child')), false);
    assert.ok(!applied.modified_paths.includes('f/child'), JSON.stringify(applied.modified_paths));
    assert.deepEqual(applied.modified_paths, ['f~child.conflict']);
    // The unrelated file is untouched.
    assert.equal(await fs.readFile(path.join(repo, 'g.txt'), 'utf8'), 'an unrelated repository file\n');
  } finally {
    await fs.rm(repo, { recursive: true, force: true });
  }
});

/** Wait until `target` exists (a shell command's upper-layer output), with a bounded poll. */
async function waitForPath(target, attempts = 400) {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    if (await exists(target)) return true;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  return false;
}

test('an editor save made while a shell command runs is a conflict, not the base (T09)', async (t) => {
  const repo = await makeRepo();
  try {
    await writeFiles(repo, { 'g.txt': 'an unrelated repository file\n', x: 'old\n' });
    const workspace = makeWorkspace(repo);
    if (!(await requireOverlayShell(t, workspace))) return;
    // The command creates `f/child` and rewrites `x`, then lingers so an editor can save to
    // the live repository while it runs. The pre-command snapshot is the only base the
    // worker may be compared against afterwards (Round-4 T09).
    const shelling = workspace.shell(
      'mkdir f && echo A > f/child && echo worker > x && echo staged > ready && sleep 0.4',
      '.', 30,
    );
    assert.equal(await waitForPath(path.join(workspace.upper, 'ready')), true, 'the command reached its pause');
    const userBytes = 'saved by the user\n';
    await fs.writeFile(path.join(repo, 'f'), userBytes);
    await fs.writeFile(path.join(repo, 'x'), 'user\n');
    const ran = await shelling;
    assert.equal(ran.isError, false, ran.content);

    // The base is the repository as the command found it, not the editor's later save.
    assert.deepEqual([...workspace.ancestorSnapshots], [['f', 'absent']]);
    assert.equal(workspace.baseSnapshots.get('x')?.bytes?.toString('utf8'), 'old\n');
    assert.equal(workspace.baseSnapshots.get('f/child')?.kind, 'absent');

    const applied = await workspace.applyToRepo();
    // The editor's `f` survived and the shell's `f/child` is a structural conflict.
    const stat = await fs.lstat(path.join(repo, 'f'));
    assert.equal(stat.isFile(), true, 'f must still be a regular file');
    assert.equal(await fs.readFile(path.join(repo, 'f'), 'utf8'), userBytes);
    const structural = applied.conflicts.find(conflict => conflict.rel === 'f/child');
    assert.ok(structural !== undefined, JSON.stringify(applied.conflicts));
    assert.equal(structural.kind, 'structural');
    assert.deepEqual(structural.candidates, ['f~child.conflict']);
    assert.equal(await fs.readFile(path.join(repo, 'f~child.conflict'), 'utf8'), 'A\n');
    // The same-path edit conflicts against the pre-command base instead of overwriting the
    // editor's save.
    const textConflict = applied.conflicts.find(conflict => conflict.rel === 'x');
    assert.ok(textConflict !== undefined, JSON.stringify(applied.conflicts));
    assert.equal(textConflict.kind, 'text');
    assert.match(await fs.readFile(path.join(repo, 'x'), 'utf8'), /<<<<<<< ours\nuser\n=======\nworker\n>>>>>>> theirs/s);
    assert.equal(await fs.readFile(path.join(repo, 'g.txt'), 'utf8'), 'an unrelated repository file\n');
  } finally {
    await fs.rm(repo, { recursive: true, force: true });
  }
});

test('a file added under a directory re-created by a shell command survives (T09)', async (t) => {
  const repo = await makeRepo();
  try {
    await writeFiles(repo, { 'd/old.txt': 'old\n', 'g.txt': 'an unrelated repository file\n' });
    const workspace = makeWorkspace(repo);
    if (!(await requireOverlayShell(t, workspace))) return;
    const shelling = workspace.shell(
      'rm -rf d && mkdir d && touch d/fresh && echo staged > ready && sleep 0.4',
      '.', 30,
    );
    assert.equal(await waitForPath(path.join(workspace.upper, 'ready')), true, 'the command reached its pause');
    // The editor adds a file under `d` while the command is still running: it was not there
    // when the deletion happened, so it is not part of the deletion scope.
    await fs.writeFile(path.join(repo, 'd', 'new.txt'), 'added by the editor\n');
    const ran = await shelling;
    assert.equal(ran.isError, false, ran.content);

    const applied = await workspace.applyToRepo();
    assert.equal(await fs.readFile(path.join(repo, 'd', 'new.txt'), 'utf8'), 'added by the editor\n');
    assert.equal(await exists(path.join(repo, 'd', 'old.txt')), false, 'the deletion still applied');
    assert.equal(await fs.readFile(path.join(repo, 'd', 'fresh'), 'utf8'), '');
    const preserved = applied.conflicts.find(conflict => conflict.rel === 'd/new.txt');
    assert.ok(preserved !== undefined, JSON.stringify(applied.conflicts));
    assert.match(preserved.reason, /was added after this worker removed d; kept it/);
    assert.equal(await fs.readFile(path.join(repo, 'g.txt'), 'utf8'), 'an unrelated repository file\n');
  } finally {
    await fs.rm(repo, { recursive: true, force: true });
  }
});

test('recreating a file a shell command removed keeps the pre-removal base (T15)', async (t) => {
  const repo = await makeRepo();
  try {
    await writeFiles(repo, { f: 'old\n' });
    const workspace = makeWorkspace(repo);
    if (!(await requireOverlayShell(t, workspace))) return;
    // `rm f` records the pre-command snapshot of `f` (Round-4 T15).
    const ran = await workspace.shell('rm f', '.', 30);
    assert.equal(ran.isError, false, ran.content);
    assert.equal(workspace.baseSnapshots.get('f')?.kind, 'file');
    assert.equal(workspace.baseSnapshots.get('f')?.bytes?.toString('utf8'), 'old\n');

    // The editor saves `f` before the worker recreates it: the worker's `A` was written over
    // the `old` it saw at the removal, so the save is a conflict, not a silent overwrite.
    await fs.writeFile(path.join(repo, 'f'), 'user\n');
    const wrote = await workspace.write('f', 'A\n');
    assert.equal(wrote.isError, false, wrote.content);
    assert.equal(workspace.baseSnapshots.get('f')?.bytes?.toString('utf8'), 'old\n', 'the base is not re-sampled');

    const applied = await workspace.applyToRepo();
    const conflict = applied.conflicts.find(entry => entry.rel === 'f');
    assert.ok(conflict !== undefined, JSON.stringify(applied.conflicts));
    assert.equal(conflict.kind, 'text');
    assert.match(await fs.readFile(path.join(repo, 'f'), 'utf8'), /<<<<<<< ours\nuser\n=======\nA\n>>>>>>> theirs/s);
  } finally {
    await fs.rm(repo, { recursive: true, force: true });
  }
});

test('a file removed in the overlay can be written again (M07)', async () => {
  const repo = await makeRepo();
  try {
    await writeFiles(repo, { f: 'the file bytes\n', 'gone/child.txt': 'child\n' });
    const workspace = makeWorkspace(repo);

    // `rm f` leaves a whiteout exactly where the write has to create the file: writing
    // straight into the upper layer failed with EACCES and the deletion still applied.
    await fs.writeFile(path.join(workspace.upper, '.wh.f'), '');
    assert.equal((await workspace.read('f')).isError, true);
    const recreated = await workspace.write('f', 'recreated\n');
    assert.equal(recreated.isError, false, recreated.content);
    assert.equal(await fs.readFile(path.join(workspace.upper, 'f'), 'utf8'), 'recreated\n');
    assert.equal(await exists(path.join(workspace.upper, '.wh.f')), false, 'the whiteout marker is gone');
    assert.match((await workspace.read('f')).content, /L1: recreated/);

    // The same whiteout stands where a directory has to go for a nested write (`mkdir` hit
    // EEXIST): the marker is cleared and the file lands beneath the recreated directory.
    await fs.writeFile(path.join(workspace.upper, '.wh.gone'), '');
    const nested = await workspace.write('gone/new.txt', 'nested\n');
    assert.equal(nested.isError, false, nested.content);
    assert.equal(await fs.readFile(path.join(workspace.upper, 'gone', 'new.txt'), 'utf8'), 'nested\n');
    assert.match((await workspace.read('gone/new.txt')).content, /L1: nested/);
  } finally {
    await fs.rm(repo, { recursive: true, force: true });
  }
});

test('an overlayfs char-device whiteout is cleared the same way (M07)', async () => {
  const repo = await makeRepo();
  try {
    await writeFiles(repo, { f: 'the file bytes\n', 'gone/child.txt': 'child\n' });
    const workspace = makeWorkspace(repo);
    // A real overlayfs records a removal as a 0/0 character device (needs mknod privileges).
    try {
      execFileSync('mknod', [path.join(workspace.upper, 'f'), 'c', '0', '0'], { stdio: 'ignore' });
      execFileSync('mknod', [path.join(workspace.upper, 'gone'), 'c', '0', '0'], { stdio: 'ignore' });
    } catch {
      return;
    }
    assert.equal((await workspace.read('f')).isError, true);
    const recreated = await workspace.write('f', 'recreated\n');
    assert.equal(recreated.isError, false, recreated.content);
    assert.equal(await fs.readFile(path.join(workspace.upper, 'f'), 'utf8'), 'recreated\n');
    assert.match((await workspace.read('f')).content, /L1: recreated/);

    const nested = await workspace.write('gone/new.txt', 'nested\n');
    assert.equal(nested.isError, false, nested.content);
    assert.match((await workspace.read('gone/new.txt')).content, /L1: nested/);
  } finally {
    await fs.rm(repo, { recursive: true, force: true });
  }
});

test('a directory recreated after `rm -rf` hides the deleted lower tree again (M07, M08)', async () => {
  const repo = await makeRepo();
  try {
    await writeFiles(repo, { 'd/keep.txt': 'keep\n', 'd/sub/old.txt': 'old\n' });
    const workspace = makeWorkspace(repo);

    // `rm -rf d` leaves a whiteout for the whole directory; the worker then writes `d/fresh.txt`.
    await fs.writeFile(path.join(workspace.upper, '.wh.d'), '');
    const fresh = await workspace.write('d/fresh.txt', 'fresh\n');
    assert.equal(fresh.isError, false, fresh.content);

    // The recreated directory is opaque, so the lower tree the whiteout hid stays hidden: the
    // deleted entries are neither readable nor edited back into existence…
    assert.equal((await workspace.read('d/keep.txt')).isError, true);
    assert.equal((await workspace.read('d/sub/old.txt')).isError, true);
    assert.equal(await resolveEffectiveEntry(workspace, 'd/sub/old.txt'), undefined);
    assert.equal((await workspace.edit('d/sub/old.txt', 'old', 'OLD')).isError, true);
    assert.match((await workspace.read('d/fresh.txt')).content, /L1: fresh/);

    // …and the change set names the hidden entries as deletions beside the new file.
    const changes = await workspace.changedFiles();
    assert.deepEqual(
      changes.map(change => `${change.kind}:${change.rel}`).sort(),
      ['created:d/fresh.txt', 'deleted:d/keep.txt', 'deleted:d/sub'],
    );

    // Applying removes the deleted subtree and lands the recreated file.
    const applied = await workspace.applyToRepo();
    assert.deepEqual(applied.conflicts, []);
    assert.equal(await exists(path.join(repo, 'd', 'keep.txt')), false);
    assert.equal(await exists(path.join(repo, 'd', 'sub')), false);
    assert.equal(await fs.readFile(path.join(repo, 'd', 'fresh.txt'), 'utf8'), 'fresh\n');
  } finally {
    await fs.rm(repo, { recursive: true, force: true });
  }
});

test('a failed recreation puts the deletion marker back (M07)', async () => {
  const repo = await makeRepo();
  try {
    await writeFiles(repo, { 'd/keep.txt': 'keep\n' });
    const workspace = makeWorkspace(repo);
    await fs.writeFile(path.join(workspace.upper, '.wh.d'), '');

    // The write fails after the whiteout was cleared (a name no filesystem accepts): the
    // whiteout goes back, the directory it created is gone, and the path stays deleted.
    const failed = await workspace.write(`d/${'x'.repeat(300)}`, 'too long\n');
    assert.equal(failed.isError, true);
    assert.equal(await exists(path.join(workspace.upper, 'd')), false, 'nothing of the new directory remains');
    assert.equal(await exists(path.join(workspace.upper, '.wh.d')), true, 'the whiteout is back where it was');
    assert.equal((await workspace.read('d/keep.txt')).isError, true, 'the path is still deleted');
    // The change set still names the deletion the worker asked for, and nothing else.
    assert.deepEqual(await workspace.changedFiles(), [{ rel: 'd', kind: 'deleted' }]);
  } finally {
    await fs.rm(repo, { recursive: true, force: true });
  }
});

test('a failed nested recreation removes the parents it created and puts the whiteout back (R18)', async () => {
  const repo = await makeRepo();
  try {
    await writeFiles(repo, { 'f/keep.txt': 'keep\n', 'f/sub/old.txt': 'old\n' });
    const workspace = makeWorkspace(repo);
    // `rm -rf f` leaves a whiteout for the whole directory; the worker then tries to write
    // beneath it with a name no filesystem accepts.
    await fs.writeFile(path.join(workspace.upper, '.wh.f'), '');
    // A real overlay records the dropped tree with the whiteout; the hand-built marker
    // records the same scope so the apply can verify the live directory (v0.6.4 H09).
    await workspace.captureDeletionScope('f');

    const failed = await workspace.write(`f/sub/${'x'.repeat(300)}`, 'too long\n');
    assert.equal(failed.isError, true);

    // The parents `mkdir -p` created (`f` and `f/sub`) are both gone — the old restore only
    // removed `f`, which `f/sub` kept non-empty, leaving an empty `f/sub` in the overlay.
    assert.equal(await exists(path.join(workspace.upper, 'f')), false, 'no recreated parent survives');
    assert.equal(await exists(path.join(workspace.upper, '.wh.f')), true, 'the whiteout is back where it was');

    // The merged view still shows `f` deleted, the change set names the deletion alone, and
    // applying never installs an empty `f/sub` directory.
    assert.equal((await workspace.read('f/keep.txt')).isError, true, 'the path is still deleted');
    assert.deepEqual(await workspace.changedFiles(), [{ rel: 'f', kind: 'deleted' }]);
    const applied = await workspace.applyToRepo();
    assert.deepEqual(applied.modified_paths, ['f']);
    assert.equal(await exists(path.join(repo, 'f')), false, 'no empty recreated directory is installed');
  } finally {
    await fs.rm(repo, { recursive: true, force: true });
  }
});

test('apply keeps a directory the editor created where the overlay staged a file (R12)', async (t) => {
  const repo = await makeRepo();
  try {
    await writeFiles(repo, { 'g.txt': 'an unrelated repository file\n' });
    const workspace = makeWorkspace(repo);
    // The worker stages a new regular file `f`; `f` is absent in the repository.
    const wrote = await workspace.write('f', 'the worker bytes\n');
    assert.equal(wrote.isError, false, wrote.content);
    assert.equal(workspace.baseSnapshots.get('f')?.kind, 'absent');

    // The editor creates a directory `f` holding its own saved file before the apply.
    await fs.mkdir(path.join(repo, 'f'), { recursive: true });
    await fs.writeFile(path.join(repo, 'f', 'saved.txt'), 'the editor saved this\n');

    const applied = await workspace.applyToRepo();
    // `f` is still the editor's directory with its file inside — nothing was `rm -rf`'d.
    assert.equal((await fs.lstat(path.join(repo, 'f'))).isDirectory(), true);
    assert.equal(await fs.readFile(path.join(repo, 'f', 'saved.txt'), 'utf8'), 'the editor saved this\n');
    // The staged file is reported as a structural conflict and preserved beside the directory.
    assert.equal(applied.conflicts.length, 1, JSON.stringify(applied.conflicts));
    const conflict = applied.conflicts[0];
    assert.equal(conflict.rel, 'f');
    assert.equal(conflict.kind, 'structural');
    assert.match(conflict.reason, /the repository holds a directory at f that appeared after this worker staged the change; kept the directory and preserved this change as f\.conflict/);
    assert.deepEqual(conflict.candidates, ['f.conflict']);
    assert.equal(await fs.readFile(path.join(repo, 'f.conflict'), 'utf8'), 'the worker bytes\n');
    assert.ok(!applied.modified_paths.includes('f'), JSON.stringify(applied.modified_paths));
    assert.deepEqual(applied.modified_paths, ['f.conflict']);

    // A directory the workspace itself replaced (`rm -r d && touch d`) is recorded as a
    // directory in the base and still lands, unchanged by the new check.
    const replacing = makeWorkspace(repo);
    if (!(await requireOverlayShell(t, replacing))) return;
    await writeFiles(repo, { 'd/old.txt': 'old\n' });
    const removed = await replacing.shell('rm -r d', '.', 30);
    assert.equal(removed.isError, false, removed.content);
    const replaced = await replacing.write('d', 'now a file\n');
    assert.equal(replaced.isError, false, replaced.content);
    assert.equal(replacing.baseSnapshots.get('d')?.kind, 'dir');
    const replacedApplied = await replacing.applyToRepo();
    assert.deepEqual(replacedApplied.conflicts, []);
    assert.equal((await fs.lstat(path.join(repo, 'd'))).isFile(), true);
    assert.equal(await fs.readFile(path.join(repo, 'd'), 'utf8'), 'now a file\n');
    // The unrelated file is untouched.
    assert.equal(await fs.readFile(path.join(repo, 'g.txt'), 'utf8'), 'an unrelated repository file\n');
  } finally {
    await fs.rm(repo, { recursive: true, force: true });
  }
});

test('a staged symlink keeps an editor directory at its path too (R12)', async () => {
  const repo = await makeRepo();
  try {
    await writeFiles(repo, { 'target.txt': 'target\n' });
    const workspace = makeWorkspace(repo);
    // A shell command creates the link `f -> target.txt` in the overlay.
    await fs.symlink('target.txt', path.join(workspace.upper, 'f'));
    // The base snapshot the shell record takes sees `f` absent in the repository.
    await workspace.recordBaseSnapshot('f');
    await fs.mkdir(path.join(repo, 'f'), { recursive: true });
    await fs.writeFile(path.join(repo, 'f', 'saved.txt'), 'saved\n');

    const applied = await workspace.applyToRepo();
    assert.equal((await fs.lstat(path.join(repo, 'f'))).isDirectory(), true);
    assert.equal(await fs.readFile(path.join(repo, 'f', 'saved.txt'), 'utf8'), 'saved\n');
    assert.equal(applied.conflicts.length, 1, JSON.stringify(applied.conflicts));
    assert.equal(applied.conflicts[0].kind, 'structural');
    assert.deepEqual(applied.conflicts[0].candidates, ['f.conflict']);
    assert.equal(await fs.readFile(path.join(repo, 'f.conflict'), 'utf8'), 'target.txt');
    assert.deepEqual(applied.modified_paths, ['f.conflict']);
  } finally {
    await fs.rm(repo, { recursive: true, force: true });
  }
});

test('apply merges an edit the editor made after the worker copied a file up (R12)', async () => {
  const repo = await makeRepo();
  try {
    await fs.writeFile(path.join(repo, 'notes.txt'), 'line one\nline two\nline three\n');
    const workspace = makeWorkspace(repo);
    // The worker edits the last line; the recorded base is the bytes it read.
    const edited = await workspace.edit('notes.txt', 'line three', 'line three (worker)');
    assert.equal(edited.isError, false, edited.content);
    assert.equal(workspace.baseSnapshots.get('notes.txt')?.kind, 'file');
    assert.match(workspace.baseSnapshots.get('notes.txt')?.bytes?.toString('utf8') ?? '', /line three\n$/);

    // The editor changes a different line before the apply.
    await fs.writeFile(path.join(repo, 'notes.txt'), 'line one (editor)\nline two\nline three\n');

    const applied = await workspace.applyToRepo();
    // Both edits survive the three-way merge instead of the editor's work being overwritten.
    assert.equal(applied.conflicts.length, 0, JSON.stringify(applied.conflicts));
    assert.equal(
      await fs.readFile(path.join(repo, 'notes.txt'), 'utf8'),
      'line one (editor)\nline two\nline three (worker)\n',
    );
    assert.ok(applied.modified_paths.includes('notes.txt'));
  } finally {
    await fs.rm(repo, { recursive: true, force: true });
  }
});

test('apply marks up a conflicting edit the editor made on the same line (R12)', async () => {
  const repo = await makeRepo();
  try {
    await fs.writeFile(path.join(repo, 'notes.txt'), 'one\ntwo\nthree\n');
    const workspace = makeWorkspace(repo);
    const edited = await workspace.edit('notes.txt', 'two', 'two worker');
    assert.equal(edited.isError, false, edited.content);
    // The editor changed the very same line.
    await fs.writeFile(path.join(repo, 'notes.txt'), 'one\ntwo editor\nthree\n');

    const applied = await workspace.applyToRepo();
    const conflict = applied.conflicts.find(entry => entry.rel === 'notes.txt');
    assert.ok(conflict !== undefined, JSON.stringify(applied.conflicts));
    assert.equal(conflict.kind, 'text');
    // The single apply runs the shared merge engine's three-way text merge (Round-4
    // structural unification), so the conflict record carries the engine's wording.
    assert.match(conflict.reason, /^1 merge conflict\(s\) — conflict markers written$/);
    const merged = await fs.readFile(path.join(repo, 'notes.txt'), 'utf8');
    assert.match(merged, /<<<<<<< ours\ntwo editor\n=======\ntwo worker\n>>>>>>> theirs/);
    assert.ok(applied.modified_paths.includes('notes.txt'));
  } finally {
    await fs.rm(repo, { recursive: true, force: true });
  }
});

test('the merged read view keeps an opaque ancestor opaque at every depth (M08)', async () => {
  const repo = await makeRepo();
  try {
    await writeFiles(repo, { 'd/sub/old.txt': 'old needle\n', 'd/top.txt': 'top\n' });
    const workspace = makeWorkspace(repo);
    // `rm -rf d && mkdir -p d/sub && touch d/sub/new.txt`: the opacity lives on `d`, while
    // `d/sub` is an ordinary upper directory whose lower copy still holds `old.txt`.
    await fs.mkdir(path.join(workspace.upper, 'd', 'sub'), { recursive: true });
    await fs.writeFile(path.join(workspace.upper, 'd', '.wh..wh..opq'), '');
    await fs.writeFile(path.join(workspace.upper, 'd', 'sub', 'new.txt'), 'new needle\n');

    // Every reader agrees the deleted file is gone…
    assert.equal(await resolveEffectiveEntry(workspace, 'd/sub/old.txt'), undefined);
    const read = await workspace.read('d/sub/old.txt');
    assert.equal(read.isError, true);
    assert.equal(read.content, 'Error: Read d/sub/old.txt: file not found: d/sub/old.txt');
    assert.match((await workspace.read('d/sub/new.txt')).content, /L1: new needle/);

    // …an edit cannot resurrect it…
    const edited = await workspace.edit('d/sub/old.txt', 'old', 'OLD');
    assert.equal(edited.isError, true);

    // …and a grep of the repository root or of the recreated directory finds only the new file.
    const fromRoot = await workspace.grep({ pattern: 'needle' });
    assert.equal(fromRoot.isError, false, fromRoot.content);
    assert.match(fromRoot.content, /d\/sub\/new\.txt:1:new needle/);
    assert.doesNotMatch(fromRoot.content, /old\.txt/);
    const fromSub = await workspace.grep({ pattern: 'needle', path: 'd/sub' });
    assert.equal(fromSub.isError, false, fromSub.content);
    assert.match(fromSub.content, /new needle/);
    assert.doesNotMatch(fromSub.content, /old\.txt/);
  } finally {
    await fs.rm(repo, { recursive: true, force: true });
  }
});

test('apply keeps the files the editor saved under a re-created directory (R14)', async (t) => {
  const repo = await makeRepo();
  try {
    await writeFiles(repo, {
      'd/old.txt': 'repository old\n',
      'd/sub/deep.txt': 'under a re-created subdirectory\n',
      'd/gone/old.txt': 'the whole subtree was deleted\n',
      'g.txt': 'an unrelated repository file\n',
    });
    const workspace = makeWorkspace(repo);
    if (!(await requireOverlayShell(t, workspace))) return;
    // `rm -rf d && mkdir d && touch d/fresh`: the overlay drops the repository's `d` and
    // records the tree it deleted as the deletion's scope.
    const removed = await workspace.shell('rm -rf d && mkdir d && touch d/fresh', '.', 30);
    assert.equal(removed.isError, false, removed.content);
    assert.equal(workspace.deletionScopes.has('d'), true, 'the removal recorded its deletion scope');

    // The editor then saves a new file under the re-created directory, adds one inside a
    // deleted subdirectory, and changes the content of a file the worker deleted.
    await fs.writeFile(path.join(repo, 'd/new.txt'), 'editor added after the removal\n');
    await fs.writeFile(path.join(repo, 'd/sub/added.txt'), 'editor added under the deleted subdirectory\n');
    await fs.writeFile(path.join(repo, 'd/old.txt'), 'editor changed this after the removal\n');

    // The change set names only what the overlay really deleted (and what it created).
    const changes = (await workspace.changedFiles()).map(change => `${change.kind}:${change.rel}`).sort();
    assert.deepEqual(changes, [
      'created:d/fresh',
      'deleted:d/gone',
      'deleted:d/sub/deep.txt',
    ]);
    assert.deepEqual(
      workspace.deletionPreserved.map(entry => `${entry.root}:${entry.rel}:${entry.reason}`).sort(),
      ['d:d/new.txt:added', 'd:d/old.txt:modified', 'd:d/sub/added.txt:added'],
    );

    const applied = await workspace.applyToRepo();
    // The editor's additions and its edit of the deleted file are all still there…
    assert.equal(await fs.readFile(path.join(repo, 'd/new.txt'), 'utf8'), 'editor added after the removal\n');
    assert.equal(await fs.readFile(path.join(repo, 'd/sub/added.txt'), 'utf8'), 'editor added under the deleted subdirectory\n');
    assert.equal(await fs.readFile(path.join(repo, 'd/old.txt'), 'utf8'), 'editor changed this after the removal\n');
    // …the entries the overlay deleted and nobody touched since are gone…
    assert.equal(await exists(path.join(repo, 'd/sub/deep.txt')), false);
    assert.equal(await exists(path.join(repo, 'd/gone')), false, 'the untouched deleted subtree went whole');
    // …the re-created directory's own file landed, and the unrelated repository file is untouched.
    assert.equal(await fs.readFile(path.join(repo, 'd/fresh'), 'utf8'), '');
    assert.equal(await fs.readFile(path.join(repo, 'g.txt'), 'utf8'), 'an unrelated repository file\n');

    // Every preserved entry is reported as a structural conflict; the deleted ones are not.
    const structural = applied.conflicts.filter(conflict => conflict.kind === 'structural');
    assert.deepEqual(structural.map(conflict => conflict.rel).sort(), ['d/new.txt', 'd/old.txt', 'd/sub/added.txt']);
    const added = structural.find(conflict => conflict.rel === 'd/new.txt');
    assert.match(added.reason, /the repository entry d\/new\.txt was added after this worker removed d; kept it/);
    assert.deepEqual(added.candidates, []);
    const modified = structural.find(conflict => conflict.rel === 'd/old.txt');
    assert.match(modified.reason, /the repository entry d\/old\.txt was changed after this worker removed d; kept it/);
    // The preserved entries are not claimed as changes of this apply.
    assert.deepEqual(applied.modified_paths, ['d/fresh', 'd/gone', 'd/sub/deep.txt']);
  } finally {
    await fs.rm(repo, { recursive: true, force: true });
  }
});

/**
 * A temporary git repository whose `.gitignore` hides `*.bin`, holding `count` ignored
 * files of `size` bytes each and one tracked file (Round-5 U23 fixture).
 * @param {number} count
 * @param {number} size
 */
async function makeIgnoredBinaryRepo(count, size) {
  const repo = await makeRepo();
  execFileSync('git', ['init', '-q'], { cwd: repo });
  await writeFiles(repo, { '.gitignore': '*.bin\n', 'a.txt': 'tracked\n' });
  const payload = Buffer.alloc(size, 0x41);
  for (let index = 0; index < count; index += 1) {
    await fs.writeFile(path.join(repo, `blob-${index}.bin`), payload);
  }
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'add', '.gitignore', 'a.txt'], { cwd: repo });
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'init'], { cwd: repo });
  return repo;
}

test('a read-only shell snapshots nothing and records no base (U23)', async (t) => {
  const repo = await makeIgnoredBinaryRepo(8, 2 * 1024 * 1024);
  const workspace = makeWorkspace(repo, { readOnly: true });
  // Probe userns availability before the read counter is installed: the guard's own shell
  // call must not be counted as a repository read of the test's command.
  if (!(await requireOverlayShell(t, workspace))) {
    await fs.rm(repo, { recursive: true, force: true });
    return;
  }
  const originalReadFile = fs.readFile;
  /** Every repository file the process read while the shell ran. */
  const reads = [];
  fs.readFile = async function countedReadFile(target, ...rest) {
    if (String(target).startsWith(repo)) reads.push(String(target));
    return await originalReadFile.call(this, target, ...rest);
  };
  try {
    const ran = await workspace.shell('mkdir f && echo A > f/child', '.', 30);
    assert.equal(ran.isError, false, ran.content);
    // A read-only worker (scout, audit, /btw) never applies back, so the pre-command base it
    // would record is never consulted: not one file of the checkout was hashed, ignored
    // binaries included (Round-5 U23).
    assert.deepEqual(reads, [], 'the read-only shell read no repository file at all');
    assert.equal(workspace.baseSnapshots.size, 0);
    assert.equal(workspace.ancestorSnapshots.size, 0);
    assert.equal(workspace.deletionScopes.size, 0);
    // The command itself still ran in the overlay.
    assert.equal(await fs.readFile(path.join(workspace.upper, 'f', 'child'), 'utf8'), 'A\n');
  } finally {
    fs.readFile = originalReadFile;
    await fs.rm(repo, { recursive: true, force: true });
  }
});

test('a writable shell stops its base snapshot at an abort (U23)', async (t) => {
  const repo = await makeRepo();
  const tracked = {};
  for (let index = 0; index < 40; index += 1) tracked[`f${index}.txt`] = `${'x'.repeat(1024)}\n`;
  await writeFiles(repo, tracked);
  const workspace = makeWorkspace(repo);
  // Probe userns availability before the aborting read wrapper is installed: the guard's
  // own shell call takes its base snapshot and must not count as the test's reads.
  if (!(await requireOverlayShell(t, workspace))) {
    await fs.rm(repo, { recursive: true, force: true });
    return;
  }
  const controller = new AbortController();
  const originalReadFile = fs.readFile;
  /** Repository files the snapshot read before the walk noticed the abort. */
  const reads = [];
  fs.readFile = async function abortingReadFile(target, ...rest) {
    if (String(target).startsWith(repo)) {
      reads.push(String(target));
      // The signal fires while the very first file is being read: the walk has to stop at
      // the next check instead of loading the other 39 (Round-5 U23).
      controller.abort();
    }
    return await originalReadFile.call(this, target, ...rest);
  };
  try {
    const ran = await workspace.shell('true', '.', 30, controller.signal);
    assert.equal(ran.isError, true, ran.content);
    assert.match(ran.content, /cancelled/);
    assert.equal(reads.length, 1, `the walk stopped after the first file (read ${reads.length})`);
    // The cancelled snapshot is not mistaken for a base: nothing was recorded from it.
    assert.equal(workspace.baseSnapshots.size, 0);
  } finally {
    fs.readFile = originalReadFile;
    await fs.rm(repo, { recursive: true, force: true });
  }
});

test('a huge file stops loading between chunks once the shell is aborted (U23)', async (t) => {
  const repo = await makeRepo();
  await writeFiles(repo, { 'g.txt': 'unrelated\n' });
  const huge = path.join(repo, 'huge.bin');
  await fs.writeFile(huge, Buffer.alloc(3 * 1024 * 1024, 0x42));
  const workspace = makeWorkspace(repo);
  // Probe userns availability before the read wrappers are installed: the guard's own shell
  // call reads the huge file and must not be counted by the test's instrumentation.
  if (!(await requireOverlayShell(t, workspace))) {
    await fs.rm(repo, { recursive: true, force: true });
    return;
  }
  const controller = new AbortController();
  const originalOpen = fs.open;
  const originalReadFile = fs.readFile;
  let chunkReads = 0;
  let wholeFileRead = false;
  fs.open = async function countingOpen(target, ...rest) {
    const handle = await originalOpen.call(this, target, ...rest);
    if (String(target) === huge) {
      const originalRead = handle.read.bind(handle);
      handle.read = async (...args) => {
        chunkReads += 1;
        if (chunkReads === 1) controller.abort();
        return await originalRead(...args);
      };
    }
    return handle;
  };
  fs.readFile = async function watchingReadFile(target, ...rest) {
    if (String(target) === huge) wholeFileRead = true;
    return await originalReadFile.call(this, target, ...rest);
  };
  try {
    const ran = await workspace.shell('true', '.', 30, controller.signal);
    assert.equal(ran.isError, true, ran.content);
    assert.match(ran.content, /cancelled/);
    // A file larger than one chunk is streamed, so the abort lands between chunks instead of
    // after the whole 3 MiB had been read into memory (Round-5 U23).
    assert.equal(wholeFileRead, false, 'the huge file never took the whole-file read path');
    assert.equal(chunkReads, 1, `the huge file stopped after its first chunk (read ${chunkReads})`);
  } finally {
    fs.open = originalOpen;
    fs.readFile = originalReadFile;
    await fs.rm(repo, { recursive: true, force: true });
  }
});

/**
 * A git repository with one commit holding `a` and `b`, for the staging tests (U12).
 * @param {string} repo
 */
async function initTwoFileRepo(repo) {
  const git = (args, env = {}) => execFileSync('git', args, { cwd: repo, env: { ...process.env, ...env } });
  git(['init', '-q']);
  await writeFiles(repo, { a: 'old a\n', b: 'old b\n' });
  git(['-c', 'user.name=t', '-c', 'user.email=t@t', 'add', 'a', 'b']);
  git(['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'init']);
}

/**
 * Stage `a`'s overlay content into the workspace's own copy of the git index, the way a
 * worker's `git add a` inside its overlay leaves it in the upper layer.
 * @param {string} repo
 * @param {any} workspace
 */
async function stageWorkerIndex(repo, workspace) {
  const workerIndex = path.join(workspace.upper, '.git', 'index');
  await fs.mkdir(path.dirname(workerIndex), { recursive: true });
  await fs.copyFile(path.join(repo, '.git', 'index'), workerIndex);
  execFileSync('git', ['--git-dir', path.join(repo, '.git'), '--work-tree', workspace.upper, 'add', 'a'], {
    cwd: repo,
    env: { ...process.env, GIT_INDEX_FILE: workerIndex },
  });
  return workerIndex;
}

test('a worker staged index over an editor-staged repository fails fast and keeps the live index (U12)', async () => {
  const repo = await makeRepo();
  const git = args => execFileSync('git', args, { cwd: repo, encoding: 'utf8' });
  try {
    await initTwoFileRepo(repo);
    const workspace = makeWorkspace(repo);
    await workspace.write('a', 'worker a\n');
    await stageWorkerIndex(repo, workspace);

    // The editor stages `b` in the live repository while the worker is still running, then
    // keeps editing `b` in the worktree (unstaged). The worker's overlay holds its own
    // `.git/index` with `a` staged.
    await fs.writeFile(path.join(repo, 'b'), 'staged only\n');
    git(['add', 'b']);
    await fs.writeFile(path.join(repo, 'b'), 'later draft\n');

    const applied = await workspace.applyToRepo();

    // Fail-fast: the editor's staging, worktree and history are untouched, and the worker's
    // overlay is retained for recovery instead of landing half its work.
    assert.equal(git(['show', ':b']), 'staged only\n', 'the editor staging survives');
    assert.equal(git(['show', ':a']), 'old a\n', 'the worker index was not copied over the live index');
    assert.deepEqual(applied.modified_paths, [], 'nothing landed in the edited checkout');
    assert.equal(await fs.readFile(path.join(repo, 'a'), 'utf8'), 'old a\n', 'the worktree is untouched');
    assert.equal(await fs.readFile(path.join(repo, 'b'), 'utf8'), 'later draft\n', 'the editor draft is untouched');

    const staging = applied.conflicts.find(conflict => conflict.rel === '.git/index');
    assert.ok(staging !== undefined, JSON.stringify(applied.conflicts));
    assert.equal(staging.kind, 'structural');
    assert.match(staging.reason, /staging conflict — the repository git index changed while this worker ran; kept the live checkout untouched/);
    assert.deepEqual(staging.candidates, [], 'fail-fast writes no conflict candidate');
    assert.equal(applied.unpreserved, true, 'the fail-fast conflict retains the overlay');
    assert.equal(await fs.stat(path.join(repo, '.git', 'index.conflict')).then(() => true, () => false), false,
      'no candidate file is written');
  } finally {
    await fs.rm(repo, { recursive: true, force: true });
  }
});

test('single apply still lands a worker staged index when the repository index did not change (U12)', async () => {
  const repo = await makeRepo();
  const git = args => execFileSync('git', args, { cwd: repo, encoding: 'utf8' });
  try {
    await initTwoFileRepo(repo);
    const workspace = makeWorkspace(repo);
    await workspace.write('a', 'worker a\n');
    await stageWorkerIndex(repo, workspace);

    // Nothing staged in the live repository since the workspace opened: the worker's own
    // staging is the only index change and lands, exactly as before.
    const applied = await workspace.applyToRepo();
    assert.equal(git(['show', ':a']), 'worker a\n');
    assert.equal(applied.conflicts.some(conflict => conflict.rel === '.git/index'), false);
    assert.equal(await exists(path.join(repo, '.git', 'index.conflict')), false);
  } finally {
    await fs.rm(repo, { recursive: true, force: true });
  }
});

test('a directory base recorded by an earlier command still captures its scope when a later command replaces it with a leaf (v0.6.4 H09)', async (t) => {
  // `echo x > f/tmp` records `f` as a directory base with no deletion scope (f is still a
  // directory in the upper layer). `rm -rf f && echo A > f` then replaces that subtree with
  // a leaf: the has-check in `recordBaseSnapshot` used to return before capturing the scope,
  // so a live `f/new` the editor saved afterwards was `rm -rf`'d with no conflict.
  const repo = await makeRepo();
  try {
    await fs.mkdir(path.join(repo, 'f'), { recursive: true });
    await fs.writeFile(path.join(repo, 'f', 'old'), 'old\n');
    const workspace = makeWorkspace(repo);
    if (!(await requireOverlayShell(t, workspace))) return;

    const first = await workspace.shell('echo x > f/tmp');
    assert.equal(first.isError, false, first.content);
    assert.equal(workspace.baseSnapshots.get('f')?.kind, 'dir', 'the first command recorded f as a directory');
    assert.equal(workspace.deletionScopes.has('f'), false, 'the directory stayed a directory, so no scope was owed');

    const second = await workspace.shell('rm -rf f && echo A > f');
    assert.equal(second.isError, false, second.content);
    assert.equal(workspace.deletionScopes.has('f'), true, 'the directory -> leaf transition captured the deletion scope');

    // The editor adds a file under the replaced directory after the overlay replaced it.
    await fs.writeFile(path.join(repo, 'f', 'new'), 'editor new\n');

    const applied = await workspace.applyToRepo();
    assert.equal((await fs.lstat(path.join(repo, 'f'))).isDirectory(), true, 'the editor directory is kept');
    assert.equal(await fs.readFile(path.join(repo, 'f', 'new'), 'utf8'), 'editor new\n', 'the editor file survives');
    const conflict = applied.conflicts.find(entry => entry.rel === 'f');
    assert.ok(conflict !== undefined, JSON.stringify(applied.conflicts));
    assert.equal(conflict.kind, 'structural');
    assert.deepEqual(conflict.candidates, ['f.conflict']);
    assert.equal(await fs.readFile(path.join(repo, 'f.conflict'), 'utf8'), 'A\n', 'the worker leaf is preserved');
    const survivor = applied.conflicts.find(entry => entry.rel === 'f/new');
    assert.ok(survivor !== undefined, JSON.stringify(applied.conflicts));
    assert.match(survivor.reason, /the repository entry f\/new was added after this worker replaced f; kept it/);
  } finally {
    await fs.rm(repo, { recursive: true, force: true });
  }
});

test('a write beneath a removed tree starts from the removal base, not the live editor save (v0.6.4 H10)', async (t) => {
  // `rm -rf f` captures f's tree as the deletion scope. The editor then saves an edit to
  // `f/old` (recreating the directory in the live repository) before the worker writes
  // `f/old` itself: sampling the live repository as that write's base would call the
  // editor's bytes the base and silently replace them at apply time.
  const repo = await makeRepo();
  try {
    await fs.mkdir(path.join(repo, 'f'), { recursive: true });
    await fs.writeFile(path.join(repo, 'f', 'old'), 'old\n');
    const workspace = makeWorkspace(repo);
    if (!(await requireOverlayShell(t, workspace))) return;

    const removed = await workspace.shell('rm -rf f');
    assert.equal(removed.isError, false, removed.content);
    assert.equal(workspace.deletionScopes.has('f'), true, 'the removal captured f');

    // The editor edits the very file the worker removed, before the worker rewrites it.
    await fs.mkdir(path.join(repo, 'f'), { recursive: true });
    await fs.writeFile(path.join(repo, 'f', 'old'), 'user\n');

    const wrote = await workspace.write('f/old', 'A\n');
    assert.equal(wrote.isError, false, wrote.content);
    assert.equal(workspace.baseSnapshots.get('f/old')?.kind, 'file', 'the base came from the removal scope');
    assert.equal(workspace.baseSnapshots.get('f/old')?.bytes?.toString('utf8'), 'old\n', 'the base is the removed file, never the editor save');

    const applied = await workspace.applyToRepo();
    const conflict = applied.conflicts.find(entry => entry.rel === 'f/old');
    assert.ok(conflict !== undefined, JSON.stringify(applied.conflicts));
    assert.equal(conflict.kind, 'text');
    const merged = await fs.readFile(path.join(repo, 'f', 'old'), 'utf8');
    assert.match(merged, /<<<<<<< ours\nuser\n=======\nA\n>>>>>>> theirs/, 'the editor bytes are never silently replaced');
    assert.ok(applied.modified_paths.includes('f/old'), JSON.stringify(applied.modified_paths));
  } finally {
    await fs.rm(repo, { recursive: true, force: true });
  }
});

test('a write of a path absent at the removal records an absent base, not the live editor file (v0.6.4 H10)', async (t) => {
  // `rm -rf f && mkdir f` leaves the scope naming `f` and `f/old` — `f/new` was absent when
  // the tree was removed. The editor then adds `f/new` before the worker writes it: its base
  // is absent (an add/add conflict), and the editor's file is never silently replaced.
  const repo = await makeRepo();
  try {
    await fs.mkdir(path.join(repo, 'f'), { recursive: true });
    await fs.writeFile(path.join(repo, 'f', 'old'), 'old\n');
    const workspace = makeWorkspace(repo);
    if (!(await requireOverlayShell(t, workspace))) return;

    const shelled = await workspace.shell('rm -rf f && mkdir f');
    assert.equal(shelled.isError, false, shelled.content);
    assert.equal(workspace.deletionScopes.has('f'), true, 'the re-created tree captured f');

    await fs.writeFile(path.join(repo, 'f', 'new'), 'user\n');

    const wrote = await workspace.write('f/new', 'A\n');
    assert.equal(wrote.isError, false, wrote.content);
    assert.equal(workspace.baseSnapshots.get('f/new')?.kind, 'absent', 'f/new was absent at the removal');
    assert.equal(workspace.baseSnapshots.get('f/new')?.bytes, undefined);

    const applied = await workspace.applyToRepo();
    const conflict = applied.conflicts.find(entry => entry.rel === 'f/new');
    assert.ok(conflict !== undefined, JSON.stringify(applied.conflicts));
    const merged = await fs.readFile(path.join(repo, 'f', 'new'), 'utf8');
    assert.match(merged, /<<<<<<< ours\nuser\n=======\nA\n>>>>>>> theirs/, 'the editor bytes are never silently replaced');
    assert.ok(applied.modified_paths.includes('f/new'), JSON.stringify(applied.modified_paths));
  } finally {
    await fs.rm(repo, { recursive: true, force: true });
  }
});

test('a re-created directory keeps entries inside an always-ignored subdirectory (v0.6.4 H11)', async (t) => {
  // Seed `f/old` and an empty `f/target/` (an always-ignored directory name). The worker runs
  // `rm -rf f && echo A > f`; the editor adds `f/target/new` before the apply. The coarse
  // `ignoredTree: true` entry used to be removed whole, silently deleting the editor's file.
  const repo = await makeRepo();
  try {
    await fs.mkdir(path.join(repo, 'f', 'target'), { recursive: true });
    await fs.writeFile(path.join(repo, 'f', 'old'), 'old\n');
    const workspace = makeWorkspace(repo);
    if (!(await requireOverlayShell(t, workspace))) return;

    const shelled = await workspace.shell('rm -rf f && echo A > f');
    assert.equal(shelled.isError, false, shelled.content);
    // A small always-ignored directory is enumerated exactly (v0.6.5 N07/N20): its entries
    // are recorded with real digests instead of one coarse marker, and `f/target/new` was
    // absent at the removal.
    const targetEntry = workspace.deletionScopes.get('f')?.get('f/target');
    assert.equal(targetEntry?.kind, 'dir', 'the always-ignored directory is recorded');
    assert.equal(targetEntry?.ignoredTree, undefined, 'a small ignored directory is enumerated exactly');
    assert.equal(workspace.deletionScopes.get('f')?.has('f/target/new'), false, 'the editor file was absent at removal');

    await fs.writeFile(path.join(repo, 'f', 'target', 'new'), 'user\n');

    const applied = await workspace.applyToRepo();
    assert.equal((await fs.lstat(path.join(repo, 'f'))).isDirectory(), true, 'the editor directory is kept');
    assert.equal(await fs.readFile(path.join(repo, 'f', 'target', 'new'), 'utf8'), 'user\n', 'the editor file survives');
    const conflict = applied.conflicts.find(entry => entry.rel === 'f/target' || entry.rel === 'f/target/new');
    assert.ok(conflict !== undefined, JSON.stringify(applied.conflicts));
    assert.equal(conflict.kind, 'structural');
    assert.match(conflict.reason, /the repository entry f\/target(\/new)? was (added|changed) after this worker replaced f; kept it/);
    const leaf = applied.conflicts.find(entry => entry.rel === 'f');
    assert.ok(leaf !== undefined, JSON.stringify(applied.conflicts));
    assert.deepEqual(leaf.candidates, ['f.conflict']);
    assert.equal(await fs.readFile(path.join(repo, 'f.conflict'), 'utf8'), 'A\n', 'the worker leaf is preserved');
  } finally {
    await fs.rm(repo, { recursive: true, force: true });
  }
});

test('a permission-only change under a replaced directory keeps the entry (v0.6.4 H11)', async (t) => {
  // The editor changes only `f/old`'s mode (0644 -> 0600). The content digest still matches,
  // so hashing bytes alone removed the entry with no conflict.
  const repo = await makeRepo();
  try {
    await fs.mkdir(path.join(repo, 'f'), { recursive: true });
    await fs.writeFile(path.join(repo, 'f', 'old'), 'old\n');
    await fs.chmod(path.join(repo, 'f', 'old'), 0o644);
    const workspace = makeWorkspace(repo);
    if (!(await requireOverlayShell(t, workspace))) return;

    const shelled = await workspace.shell('rm -rf f && echo A > f');
    assert.equal(shelled.isError, false, shelled.content);
    assert.equal(workspace.deletionScopes.get('f')?.get('f/old')?.mode, 0o644,
      'the removal scope recorded the file mode');

    await fs.chmod(path.join(repo, 'f', 'old'), 0o600);

    const applied = await workspace.applyToRepo();
    const stat = await fs.lstat(path.join(repo, 'f', 'old'));
    assert.equal(stat.mode & 0o777, 0o600, 'the editor mode survives');
    assert.equal(await fs.readFile(path.join(repo, 'f', 'old'), 'utf8'), 'old\n');
    const conflict = applied.conflicts.find(entry => entry.rel === 'f/old');
    assert.ok(conflict !== undefined, JSON.stringify(applied.conflicts));
    assert.equal(conflict.kind, 'structural');
    assert.match(conflict.reason, /the repository entry f\/old was changed after this worker replaced f; kept it/);
    assert.equal(applied.modified_paths.includes('f/old'), false, JSON.stringify(applied.modified_paths));
    await fs.chmod(path.join(repo, 'f', 'old'), 0o644);
  } finally {
    await fs.rm(repo, { recursive: true, force: true });
  }
});

test('a live subdirectory that cannot be listed is preserved instead of treated as empty (v0.6.4 H11)', async (t) => {
  // Force the `readdir` failure deterministically (independent of the test's uid): the live
  // `f/sub` throws EACCES during the apply. Swallowing it as `[]` used to remove the
  // directory and its children with no conflict.
  const repo = await makeRepo();
  const locked = path.join(repo, 'f', 'sub');
  const originalReaddir = fs.readdir;
  try {
    await fs.mkdir(locked, { recursive: true });
    await fs.writeFile(path.join(repo, 'f', 'sub', 'keep'), 'keep\n');
    const workspace = makeWorkspace(repo);
    if (!(await requireOverlayShell(t, workspace))) return;

    const shelled = await workspace.shell('rm -rf f && echo A > f');
    assert.equal(shelled.isError, false, shelled.content);
    assert.equal(workspace.deletionScopes.has('f'), true, 'the replaced tree was captured');

    fs.readdir = async (target, ...rest) => {
      if (target === locked) throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
      return await originalReaddir(target, ...rest);
    };
    const applied = await workspace.applyToRepo();
    fs.readdir = originalReaddir;

    assert.equal((await fs.lstat(path.join(repo, 'f'))).isDirectory(), true, 'the editor directory is kept');
    assert.equal(await fs.readFile(path.join(repo, 'f', 'sub', 'keep'), 'utf8'), 'keep\n', 'the children survive');
    const conflict = applied.conflicts.find(entry => entry.rel === 'f/sub');
    assert.ok(conflict !== undefined, JSON.stringify(applied.conflicts));
    assert.equal(conflict.kind, 'structural');
    assert.match(conflict.reason, /the repository entry f\/sub was changed after this worker replaced f; kept it/);
  } finally {
    fs.readdir = originalReaddir;
    await fs.rm(repo, { recursive: true, force: true });
  }
});

test('an ignored output copied by the raw walk detaches a hardlinked destination (v0.6.4 H14)', async () => {
  // `copyAppliedFile` used `copyFile` + `chmod` in place: an ignored build output landing on a
  // destination the editor had hardlinked to a backup rewrote the backup's bytes too.
  const repo = await makeRepo();
  try {
    execFileSync('git', ['init', '-q'], { cwd: repo });
    await writeFiles(repo, { '.gitignore': 'f\n', f: 'old\n' });
    const workspace = makeWorkspace(repo);
    const wrote = await workspace.write('f', 'worker\n');
    assert.equal(wrote.isError, false, wrote.content);
    await fs.writeFile(path.join(repo, 'backup'), 'old\n');
    await fs.rm(path.join(repo, 'f'));
    await fs.link(path.join(repo, 'backup'), path.join(repo, 'f'));
    assert.equal((await fs.lstat(path.join(repo, 'f'))).nlink, 2);

    const applied = await workspace.applyToRepo();
    assert.equal(await fs.readFile(path.join(repo, 'f'), 'utf8'), 'worker\n');
    assert.equal(await fs.readFile(path.join(repo, 'backup'), 'utf8'), 'old\n',
      'the unreported backup kept its bytes');
    assert.equal((await fs.lstat(path.join(repo, 'f'))).nlink, 1, 'the write landed on a fresh inode');
    assert.equal(applied.modified_paths.includes('f'), false, 'ignored outputs stay out of the change list');
  } finally {
    await fs.rm(repo, { recursive: true, force: true });
  }
});

test('an ignored output over a live unchanged file lands while a live edit is a conflict (v0.6.4 H12)', async () => {
  // The walk copied ignored regular files straight over the repository: an editor save to
  // an ignored file the worker had staged used to be overwritten with no conflict.
  const repo = await makeRepo();
  try {
    execFileSync('git', ['init', '-q'], { cwd: repo });
    await writeFiles(repo, { '.gitignore': 'f\n', f: 'old\n' });
    const workspace = makeWorkspace(repo);
    const wrote = await workspace.write('f', 'worker\n');
    assert.equal(wrote.isError, false, wrote.content);

    // Uncontested: the live file is still the recorded base, so the worker output lands.
    const first = await workspace.applyToRepo();
    assert.deepEqual(first.conflicts, []);
    assert.equal(await fs.readFile(path.join(repo, 'f'), 'utf8'), 'worker\n');
    assert.equal(first.modified_paths.includes('f'), false, 'ignored outputs stay out of the change list');

    // Now the editor edits the ignored file after a fresh worker overwrite.
    const second = makeWorkspace(repo);
    assert.equal((await second.write('f', 'worker two\n')).isError, false);
    await fs.writeFile(path.join(repo, 'f'), 'user\n');
    const applied = await second.applyToRepo();
    assert.equal(await fs.readFile(path.join(repo, 'f'), 'utf8'), 'user\n', 'the editor file is kept');
    const conflict = applied.conflicts.find(entry => entry.rel === 'f');
    assert.ok(conflict !== undefined, JSON.stringify(applied.conflicts));
    assert.equal(conflict.kind, 'structural');
    assert.deepEqual(conflict.candidates, ['f.conflict']);
    assert.equal(await fs.readFile(path.join(repo, 'f.conflict'), 'utf8'), 'worker two\n',
      'the worker output is preserved as a candidate');
    assert.equal(applied.modified_paths.includes('f'), false);
    assert.equal(applied.modified_paths.includes('f.conflict'), false);
  } finally {
    await fs.rm(repo, { recursive: true, force: true });
  }
});

test('an ignored output over an absent path keeps a live directory the editor created (v0.6.4 H12)', async () => {
  // The worker staged an ignored file `f` where the repository held nothing; the editor
  // created a directory `f/new` meanwhile. The walk `rm -rf`'d the directory to write its
  // file, silently destroying `f/new`.
  const repo = await makeRepo();
  try {
    execFileSync('git', ['init', '-q'], { cwd: repo });
    await writeFiles(repo, { '.gitignore': 'f\n' });
    const workspace = makeWorkspace(repo);
    const wrote = await workspace.write('f', 'worker\n');
    assert.equal(wrote.isError, false, wrote.content);
    await fs.mkdir(path.join(repo, 'f'), { recursive: true });
    await fs.writeFile(path.join(repo, 'f', 'new'), 'user\n');

    const applied = await workspace.applyToRepo();
    assert.equal((await fs.lstat(path.join(repo, 'f'))).isDirectory(), true, 'the editor directory is kept');
    assert.equal(await fs.readFile(path.join(repo, 'f', 'new'), 'utf8'), 'user\n', 'the editor file survives');
    const conflict = applied.conflicts.find(entry => entry.rel === 'f');
    assert.ok(conflict !== undefined, JSON.stringify(applied.conflicts));
    assert.equal(conflict.kind, 'structural');
    assert.deepEqual(conflict.candidates, ['f.conflict']);
    assert.equal(await fs.readFile(path.join(repo, 'f.conflict'), 'utf8'), 'worker\n',
      'the worker output is preserved as a candidate');
    assert.equal(applied.modified_paths.includes('f'), false);
  } finally {
    await fs.rm(repo, { recursive: true, force: true });
  }
});

test('uncontested ignored build outputs still land with zero conflicts (v0.6.4 H12)', async () => {
  const repo = await makeRepo();
  try {
    execFileSync('git', ['init', '-q'], { cwd: repo });
    await writeFiles(repo, { '.gitignore': 'f\ndist/\n', f: 'old\n' });
    const workspace = makeWorkspace(repo);
    assert.equal((await workspace.write('f', 'worker\n')).isError, false);
    assert.equal((await workspace.write('dist/out.js', 'built\n')).isError, false);

    const applied = await workspace.applyToRepo();
    assert.deepEqual(applied.conflicts, []);
    assert.equal(await fs.readFile(path.join(repo, 'f'), 'utf8'), 'worker\n');
    assert.equal(await fs.readFile(path.join(repo, 'dist', 'out.js'), 'utf8'), 'built\n');
    assert.equal(applied.modified_paths.includes('f'), false);
    assert.equal(applied.modified_paths.includes('dist/out.js'), false);
  } finally {
    await fs.rm(repo, { recursive: true, force: true });
  }
});

test('an earlier descendant removal keeps its truth when a later ancestor removal samples the editor save (v0.6.5 N06)', async (t) => {
  // The Codex N06 repro #1: `rm -rf f/sub` captures f/sub's tree, the editor saves
  // `f/sub/x = user`, and the worker then runs `rm -rf f && mkdir f` and rewrites
  // `f/sub/x = A`. The later ancestor scope sampled the live editor save, and the shortest-root
  // lookup picked it — silently replacing `user` with `A`. First-seen truth must win.
  const repo = await makeRepo();
  try {
    await fs.mkdir(path.join(repo, 'f', 'sub'), { recursive: true });
    await fs.writeFile(path.join(repo, 'f', 'sub', 'x'), 'old\n');
    const workspace = makeWorkspace(repo);
    if (!(await requireOverlayShell(t, workspace))) return;

    const removedSub = await workspace.shell('rm -rf f/sub');
    assert.equal(removedSub.isError, false, removedSub.content);
    assert.equal(workspace.deletionScopes.has('f/sub'), true, 'the first removal captured f/sub');

    await fs.mkdir(path.join(repo, 'f', 'sub'), { recursive: true });
    await fs.writeFile(path.join(repo, 'f', 'sub', 'x'), 'user\n');

    const removedAll = await workspace.shell('rm -rf f && mkdir f');
    assert.equal(removedAll.isError, false, removedAll.content);
    assert.equal(workspace.deletionScopes.has('f'), true, 'the second removal captured f');
    assert.equal(workspace.deletionScopes.get('f')?.get('f/sub/x')?.bytes?.toString('utf8'), 'old\n',
      'the later f scope carries the earlier f/sub truth, not the editor save');

    const wrote = await workspace.write('f/sub/x', 'A\n');
    assert.equal(wrote.isError, false, wrote.content);
    assert.equal(workspace.baseSnapshots.get('f/sub/x')?.bytes?.toString('utf8'), 'old\n',
      'the base is the first removal, never the editor save');

    const applied = await workspace.applyToRepo();
    const conflict = applied.conflicts.find(entry => entry.rel === 'f/sub/x');
    assert.ok(conflict !== undefined, JSON.stringify(applied.conflicts));
    const merged = await fs.readFile(path.join(repo, 'f', 'sub', 'x'), 'utf8');
    assert.match(merged, /<<<<<<< ours\nuser\n=======\nA\n>>>>>>> theirs/, 'the editor bytes are never silently replaced');
  } finally {
    await fs.rm(repo, { recursive: true, force: true });
  }
});

test('an earlier ancestor removal keeps its truth when a later descendant replacement samples the editor save (v0.6.5 N06)', async (t) => {
  // The Codex N06 repro #2: `rm -rf f && mkdir -p f/sub` captures f's tree, the editor saves
  // `f/sub/x = user`, and the worker then replaces `f/sub` with a file (`rm -rf f/sub &&
  // echo A > f/sub`). The later f/sub scope sampled the live editor save and
  // `replacedDirectoryState('f/sub')` used it — silently wiping `user`.
  const repo = await makeRepo();
  try {
    await fs.mkdir(path.join(repo, 'f', 'sub'), { recursive: true });
    await fs.writeFile(path.join(repo, 'f', 'sub', 'x'), 'old\n');
    const workspace = makeWorkspace(repo);
    if (!(await requireOverlayShell(t, workspace))) return;

    const removedAll = await workspace.shell('rm -rf f && mkdir -p f/sub');
    assert.equal(removedAll.isError, false, removedAll.content);
    assert.equal(workspace.deletionScopes.has('f'), true, 'the first removal captured f');

    await fs.mkdir(path.join(repo, 'f', 'sub'), { recursive: true });
    await fs.writeFile(path.join(repo, 'f', 'sub', 'x'), 'user\n');

    const replacedSub = await workspace.shell('rm -rf f/sub && echo A > f/sub');
    assert.equal(replacedSub.isError, false, replacedSub.content);
    assert.equal(workspace.deletionScopes.get('f/sub')?.get('f/sub/x')?.bytes?.toString('utf8'), 'old\n',
      'the later f/sub scope carries the earlier f truth, not the editor save');

    const applied = await workspace.applyToRepo();
    assert.equal((await fs.lstat(path.join(repo, 'f', 'sub'))).isDirectory(), true, 'the editor directory is kept');
    assert.equal(await fs.readFile(path.join(repo, 'f', 'sub', 'x'), 'utf8'), 'user\n', 'the editor file survives');
    const conflict = applied.conflicts.find(entry => entry.rel === 'f/sub/x' || entry.rel === 'f/sub');
    assert.ok(conflict !== undefined, JSON.stringify(applied.conflicts));
  } finally {
    await fs.rm(repo, { recursive: true, force: true });
  }
});

test('a write under a removed always-ignored subdirectory keeps the editor save (v0.6.5 N07)', async (t) => {
  // The Codex N07 repro: seed `f/target/x = old`; the worker runs `rm -rf f`; the editor saves
  // the live ignored file as `user`; the worker then writes `f/target/x = A`. The always-ignored
  // subtree used to be one coarse entry, so the write's base fell through to a live sample of
  // `user` and silently replaced it. The bounded snapshot now records `f/target/x`'s digest, so
  // the write's base is the pre-removal `old` and the editor save is a conflict.
  const repo = await makeRepo();
  try {
    execFileSync('git', ['init', '-q'], { cwd: repo });
    await writeFiles(repo, { '.gitignore': 'f\n', 'f/target/x': 'old\n' });
    const workspace = makeWorkspace(repo);
    if (!(await requireOverlayShell(t, workspace))) return;

    const removed = await workspace.shell('rm -rf f');
    assert.equal(removed.isError, false, removed.content);
    assert.equal(workspace.deletionScopes.has('f'), true, 'the removal captured f');

    await fs.mkdir(path.join(repo, 'f', 'target'), { recursive: true });
    await fs.writeFile(path.join(repo, 'f', 'target', 'x'), 'user\n');

    const wrote = await workspace.write('f/target/x', 'A\n');
    assert.equal(wrote.isError, false, wrote.content);
    const base = workspace.baseSnapshots.get('f/target/x');
    assert.equal(base?.kind, 'file', 'the base came from the removal scope, not a live sample');
    assert.notEqual(base?.digest, undefined, 'the recorded base carries the pre-removal digest');
    assert.equal(base?.bytes, undefined, 'the ignored subtree hashes without keeping bytes');

    const applied = await workspace.applyToRepo();
    assert.equal(await fs.readFile(path.join(repo, 'f', 'target', 'x'), 'utf8'), 'user\n',
      'the editor save is kept');
    const conflict = applied.conflicts.find(entry => entry.rel === 'f/target/x');
    assert.ok(conflict !== undefined, JSON.stringify(applied.conflicts));
    assert.equal(conflict.kind, 'structural');
    assert.deepEqual(conflict.candidates, ['f/target/x.conflict']);
    assert.equal(await fs.readFile(path.join(repo, 'f', 'target', 'x.conflict'), 'utf8'), 'A\n',
      'the worker version is preserved as a candidate');
  } finally {
    await fs.rm(repo, { recursive: true, force: true });
  }
});

test('a new write under a removed always-ignored subdirectory conflicts with an editor file (v0.6.5 N07)', async (t) => {
  const repo = await makeRepo();
  try {
    execFileSync('git', ['init', '-q'], { cwd: repo });
    await writeFiles(repo, { '.gitignore': 'f\n', 'f/target/x': 'old\n' });
    const workspace = makeWorkspace(repo);
    if (!(await requireOverlayShell(t, workspace))) return;

    const removed = await workspace.shell('rm -rf f');
    assert.equal(removed.isError, false, removed.content);
    await fs.mkdir(path.join(repo, 'f', 'target'), { recursive: true });
    await fs.writeFile(path.join(repo, 'f', 'target', 'new'), 'user\n');

    const wrote = await workspace.write('f/target/new', 'A\n');
    assert.equal(wrote.isError, false, wrote.content);
    assert.equal(workspace.baseSnapshots.get('f/target/new')?.kind, 'absent',
      'the scope verified the editor file absent at the removal');

    const applied = await workspace.applyToRepo();
    assert.equal(await fs.readFile(path.join(repo, 'f', 'target', 'new'), 'utf8'), 'user\n',
      'the editor file is kept');
    const conflict = applied.conflicts.find(entry => entry.rel === 'f/target/new');
    assert.ok(conflict !== undefined, JSON.stringify(applied.conflicts));
    assert.equal(conflict.kind, 'structural');
    assert.deepEqual(conflict.candidates, ['f/target/new.conflict']);
    assert.equal(await fs.readFile(path.join(repo, 'f', 'target', 'new.conflict'), 'utf8'), 'A\n');
  } finally {
    await fs.rm(repo, { recursive: true, force: true });
  }
});

test('an over-budget ignored subtree records an unknown base and keeps the live entry (v0.6.5 N07)', async (t) => {
  // 300 files push `f/target` past the 256-entry snapshot budget, so the scope keeps one
  // coarse marker. A write beneath it must record `kind: 'unknown'` — never fall through to
  // a live sample of the editor's bytes — and the apply keeps the live entry with a conflict.
  const repo = await makeRepo();
  try {
    execFileSync('git', ['init', '-q'], { cwd: repo });
    const files = { '.gitignore': 'f\n', 'f/target/x': 'old\n' };
    for (let index = 0; index < 300; index += 1) {
      files[`f/target/f${String(index).padStart(3, '0')}`] = `b${index}\n`;
    }
    await writeFiles(repo, files);
    const workspace = makeWorkspace(repo);
    if (!(await requireOverlayShell(t, workspace))) return;

    const removed = await workspace.shell('rm -rf f');
    assert.equal(removed.isError, false, removed.content);
    assert.equal(workspace.deletionScopes.get('f')?.get('f/target')?.ignoredTree, true,
      'the over-budget ignored subtree stays one coarse marker');

    await fs.writeFile(path.join(repo, 'f', 'target', 'x'), 'user\n');
    const wrote = await workspace.write('f/target/x', 'A\n');
    assert.equal(wrote.isError, false, wrote.content);
    assert.equal(workspace.baseSnapshots.get('f/target/x')?.kind, 'unknown',
      'a path beneath a coarse subtree has an unknown base, never a live sample');

    const applied = await workspace.applyToRepo();
    assert.equal(await fs.readFile(path.join(repo, 'f', 'target', 'x'), 'utf8'), 'user\n',
      'the live file is kept');
    const conflict = applied.conflicts.find(entry => entry.rel === 'f/target/x');
    assert.ok(conflict !== undefined, JSON.stringify(applied.conflicts));
    assert.equal(conflict.kind, 'structural');
    assert.deepEqual(conflict.candidates, ['f/target/x.conflict']);
    assert.equal(await fs.readFile(path.join(repo, 'f', 'target', 'x.conflict'), 'utf8'), 'A\n');
  } finally {
    await fs.rm(repo, { recursive: true, force: true });
  }
});

test('rebuilding an existing ignored build output lands with no false conflict (v0.6.5 N20)', async (t) => {
  // `snapshotRepositoryTree` skipped `target/` and `node_modules/` as coarse markers, so a
  // rebuild of an existing ignored output had no pre-command base and every apply reported a
  // false conflict against an "absent" base. The bounded snapshot enumerates small ignored
  // trees exactly, so the rebuild sees the real pre-command digest and lands cleanly.
  const repo = await makeRepo();
  try {
    execFileSync('git', ['init', '-q'], { cwd: repo });
    await writeFiles(repo, {
      '.gitignore': 'target/\nnode_modules/\n',
      'target/old': 'old\n',
      'node_modules/pkg/out': 'old\n',
    });
    const workspace = makeWorkspace(repo);
    if (!(await requireOverlayShell(t, workspace))) return;

    const shelled = await workspace.shell('echo built > target/old && echo built > node_modules/pkg/out');
    assert.equal(shelled.isError, false, shelled.content);

    const applied = await workspace.applyToRepo();
    assert.deepEqual(applied.conflicts, [], JSON.stringify(applied.conflicts));
    assert.equal(await fs.readFile(path.join(repo, 'target', 'old'), 'utf8'), 'built\n');
    assert.equal(await fs.readFile(path.join(repo, 'node_modules', 'pkg', 'out'), 'utf8'), 'built\n');
    assert.equal(applied.modified_paths.includes('target/old'), false, 'ignored outputs stay out of the change list');
    assert.equal(applied.modified_paths.includes('node_modules/pkg/out'), false);
  } finally {
    await fs.rm(repo, { recursive: true, force: true });
  }
});

test('an editor edit to an ignored build output during a rebuild is a conflict (v0.6.5 N20)', async (t) => {
  const repo = await makeRepo();
  try {
    execFileSync('git', ['init', '-q'], { cwd: repo });
    await writeFiles(repo, { '.gitignore': 'target/\n', 'target/old': 'old\n' });
    const workspace = makeWorkspace(repo);
    if (!(await requireOverlayShell(t, workspace))) return;

    const shelled = await workspace.shell('echo built > target/old');
    assert.equal(shelled.isError, false, shelled.content);
    assert.equal(workspace.baseSnapshots.get('target/old')?.kind, 'file',
      'the pre-command snapshot recorded the ignored file base');

    await fs.writeFile(path.join(repo, 'target', 'old'), 'user\n');
    const applied = await workspace.applyToRepo();
    assert.equal(await fs.readFile(path.join(repo, 'target', 'old'), 'utf8'), 'user\n',
      'the editor save is kept');
    const conflict = applied.conflicts.find(entry => entry.rel === 'target/old');
    assert.ok(conflict !== undefined, JSON.stringify(applied.conflicts));
    assert.equal(conflict.kind, 'structural');
    assert.deepEqual(conflict.candidates, ['target/old.conflict']);
    assert.equal(await fs.readFile(path.join(repo, 'target', 'old.conflict'), 'utf8'), 'built\n');
  } finally {
    await fs.rm(repo, { recursive: true, force: true });
  }
});

test('an ignored output copy keeps the live mode when the worker only edited content (v0.6.5 N21)', async () => {
  // `copyAppliedFile` always chmod'ed the destination to the upper file's mode: a live editor
  // that tightened a file to 0600 while the worker edited its content had the chmod silently
  // reversed to 0644. The merged mode keeps the live bits unless the worker changed theirs.
  const repo = await makeRepo();
  try {
    execFileSync('git', ['init', '-q'], { cwd: repo });
    await writeFiles(repo, { '.gitignore': 'f\n', f: 'old\n' });
    await fs.chmod(path.join(repo, 'f'), 0o644);
    const workspace = makeWorkspace(repo);
    const wrote = await workspace.write('f', 'a\n');
    assert.equal(wrote.isError, false, wrote.content);
    // The worker's own copy-up keeps the repository's mode: no `chmod` on the worker side.
    assert.equal((await fs.lstat(path.join(workspace.upper, 'f'))).mode & 0o777, 0o644);
    // The live editor tightens the file's mode while the worker runs.
    await fs.chmod(path.join(repo, 'f'), 0o600);

    const applied = await workspace.applyToRepo();
    assert.deepEqual(applied.conflicts, [], JSON.stringify(applied.conflicts));
    assert.equal(await fs.readFile(path.join(repo, 'f'), 'utf8'), 'a\n');
    assert.equal((await fs.lstat(path.join(repo, 'f'))).mode & 0o777, 0o600,
      'the live chmod on an ignored file is preserved');
  } finally {
    await fs.rm(repo, { recursive: true, force: true });
  }
});

test('a worker chmod on an ignored output still lands (v0.6.5 N21 control)', async () => {
  const repo = await makeRepo();
  try {
    execFileSync('git', ['init', '-q'], { cwd: repo });
    await writeFiles(repo, { '.gitignore': 'f\n', f: 'old\n' });
    await fs.chmod(path.join(repo, 'f'), 0o644);
    const workspace = makeWorkspace(repo);
    const wrote = await workspace.write('f', 'a\n');
    assert.equal(wrote.isError, false, wrote.content);
    await fs.chmod(path.join(workspace.upper, 'f'), 0o755);

    const applied = await workspace.applyToRepo();
    assert.deepEqual(applied.conflicts, [], JSON.stringify(applied.conflicts));
    assert.equal(await fs.readFile(path.join(repo, 'f'), 'utf8'), 'a\n');
    assert.equal((await fs.lstat(path.join(repo, 'f'))).mode & 0o777, 0o755,
      'the worker chmod lands when it changed the mode from the base');
  } finally {
    await fs.rm(repo, { recursive: true, force: true });
  }
});

test('an unverified deletion entry is preserved and never treated as a known base (v0.6.5 Piece 5 review)', async () => {
  // `reconcileDeletionScopeEvidence` keeps a later live sample beneath an earlier coarse
  // ancestor marked `unverified`. Nothing read that flag: `classifyScopedDeletion` marked the
  // editor's entry for deletion, and `baseFromCoveringDeletionScope` handed the later bytes
  // back as a known base.
  const repo = await makeRepo();
  try {
    await writeFiles(repo, { 'd/target/sub/keep.bin': 'editor\n', 'u/x': 'v2\n' });
    const workspace = makeWorkspace(repo);
    workspace.deletionScopes.set('d', new Map([
      ['d', { kind: 'dir', digest: '', mode: 0o755 }],
      ['d/target', { kind: 'dir', digest: '', mode: 0o755, ignoredTree: true }],
      ['d/target/sub', { kind: 'dir', digest: '', mode: 0o755, unverified: true }],
      ['d/target/sub/keep.bin', { kind: 'file', digest: 'deadbeef', mode: 0o644, unverified: true }],
    ]));
    const conflicts = [];
    await workspace.removeScopedEntry('d', 'd/target/sub', conflicts);
    await workspace.removeScopedEntry('d', 'd/target/sub/keep.bin', conflicts);
    assert.equal(await fs.readFile(path.join(repo, 'd/target/sub/keep.bin'), 'utf8'), 'editor\n',
      'an unverified entry is never deleted');
    assert.ok(conflicts.some(entry => entry.rel === 'd/target/sub'), JSON.stringify(conflicts));
    assert.ok(conflicts.some(entry => entry.rel === 'd/target/sub/keep.bin'), JSON.stringify(conflicts));
    // An unverified entry has no known base: `kind: 'unknown'`, never its later live bytes.
    workspace.deletionScopes.set('u', new Map([
      ['u', { kind: 'dir', digest: '', mode: 0o755 }],
      ['u/x', { kind: 'file', digest: 'deadbeef', mode: 0o644, bytes: Buffer.from('v2\n'), unverified: true }],
    ]));
    assert.equal(workspace.baseFromCoveringDeletionScope('u/x')?.kind, 'unknown');
  } finally {
    await fs.rm(repo, { recursive: true, force: true });
  }
});

test('a recreated directory through a cleared whiteout reconciles against an earlier descendant scope (v0.6.5 Piece 5 review)', async (t) => {
  // `markOpaque` captured `collectDeletionScope` straight into `deletionScopes`, bypassing
  // `reconcileDeletionScopeEvidence`: an earlier `f/sub` scope held `v1`, the editor saved
  // `v2`, and a write through `.wh.f` recorded `v2` as the tree the worker removed, so the
  // apply deleted the editor's file with zero conflicts.
  const repo = await makeRepo();
  try {
    await fs.mkdir(path.join(repo, 'f', 'sub'), { recursive: true });
    await fs.writeFile(path.join(repo, 'f', 'sub', 'a.txt'), 'v1\n');
    const workspace = makeWorkspace(repo);
    if (!(await requireOverlayShell(t, workspace))) return;

    const removed = await workspace.shell('rm -rf f/sub');
    assert.equal(removed.isError, false, removed.content);
    assert.equal(workspace.deletionScopes.get('f/sub')?.get('f/sub/a.txt')?.bytes?.toString('utf8'), 'v1\n');

    // The editor edits the live file the removal hid.
    await fs.writeFile(path.join(repo, 'f', 'sub', 'a.txt'), 'v2\n');
    // A hand-made overlay deletion marker for `f`: the write clears it and marks the
    // recreated `f` opaque, which captures `f`'s scope and must reconcile it.
    await fs.writeFile(path.join(workspace.upper, '.wh.f'), '');
    const wrote = await workspace.write('f/new.txt', 'A\n');
    assert.equal(wrote.isError, false, wrote.content);
    assert.equal(workspace.deletionScopes.get('f')?.get('f/sub/a.txt')?.bytes?.toString('utf8'), 'v1\n',
      'the recreated f scope carries the earlier f/sub truth, not the editor save');

    const applied = await workspace.applyToRepo();
    assert.equal(await fs.readFile(path.join(repo, 'f', 'sub', 'a.txt'), 'utf8'), 'v2\n',
      'the editor save survives');
    assert.ok(applied.conflicts.some(entry => entry.rel === 'f/sub/a.txt'), JSON.stringify(applied.conflicts));
    assert.equal(await fs.readFile(path.join(repo, 'f', 'new.txt'), 'utf8'), 'A\n');
  } finally {
    await fs.rm(repo, { recursive: true, force: true });
  }
});

test('earlier absent and non-directory bases purge stale descendants and settled paths win (v0.6.5 Piece 5 review)', async () => {
  // A path recorded absent (or replaced by a leaf) has no descendants: the later scope's
  // sample of `${baseRel}/...` is not first-seen truth and must be purged. And a path an
  // even earlier scope settled (verified absent here) is never re-added by a later scope's
  // entry.
  const repo = await makeRepo();
  try {
    await writeFiles(repo, { 'f/newdir/sub/editor.txt': 'editor\n' });
    const workspace = makeWorkspace(repo);
    workspace.baseSnapshots.set('f/newdir', {
      bytes: undefined, mode: undefined, kind: 'absent', linkTarget: undefined, digest: undefined,
    });
    const scope = new Map([
      ['f', { kind: 'dir', digest: '' }],
      ['f/newdir', { kind: 'dir', digest: '' }],
      ['f/newdir/sub', { kind: 'dir', digest: '' }],
      ['f/newdir/sub/editor.txt', { kind: 'file', digest: 'deadbeef' }],
    ]);
    workspace.reconcileDeletionScopeEvidence('f', scope);
    assert.equal(scope.has('f/newdir'), false);
    assert.equal(scope.has('f/newdir/sub'), false, 'an absent base has no descendants');
    assert.equal(scope.has('f/newdir/sub/editor.txt'), false);

    workspace.baseSnapshots.set('g', {
      bytes: Buffer.from('A\n'), mode: 0o644, kind: 'file', linkTarget: undefined, digest: 'abc',
    });
    const replaced = new Map([
      ['g', { kind: 'dir', digest: '' }],
      ['g/inner', { kind: 'dir', digest: '' }],
      ['g/inner/editor.txt', { kind: 'file', digest: 'deadbeef' }],
    ]);
    workspace.reconcileDeletionScopeEvidence('g', replaced);
    assert.equal(replaced.get('g')?.kind, 'file');
    assert.equal(replaced.has('g/inner'), false, 'a leaf base has no descendants');
    assert.equal(replaced.has('g/inner/editor.txt'), false);

    // The earliest scope verified `p/sub/later` absent; a later earlier-scope entry for it
    // must not re-introduce it into a fresh scope.
    workspace.deletionScopes.set('p', new Map([
      ['p', { kind: 'dir', digest: '' }],
      ['p/sub', { kind: 'dir', digest: '' }],
    ]));
    workspace.deletionScopes.set('p/sub', new Map([
      ['p/sub', { kind: 'dir', digest: '' }],
      ['p/sub/later', { kind: 'file', digest: 'later' }],
    ]));
    const fresh = new Map([
      ['p/sub', { kind: 'dir', digest: '' }],
      ['p/sub/later', { kind: 'file', digest: 'live' }],
    ]);
    workspace.reconcileDeletionScopeEvidence('p/sub', fresh);
    assert.equal(fresh.has('p/sub/later'), false, 'an already-settled absent path is not re-added');
  } finally {
    await fs.rm(repo, { recursive: true, force: true });
  }
});

test('an unchanged 0444 ignored output applies without re-copying, and a mode-only change detaches hardlinks (v0.6.5 Piece 5 review)', async () => {
  // `applyWalkLeaf` re-copied an identical content match through `copyAppliedFile`, which
  // crashed with EACCES on a read-only (`0444`) ignored destination and duplicated the
  // mode-only update. The equal-bytes branch now only applies a mode that actually differs.
  const repo = await makeRepo();
  try {
    execFileSync('git', ['init', '-q'], { cwd: repo });
    await writeFiles(repo, { '.gitignore': 'ro.bin\nlink.bin\n', 'ro.bin': 'same\n', 'link.bin': 'same\n' });
    await fs.chmod(path.join(repo, 'ro.bin'), 0o444);
    await fs.link(path.join(repo, 'link.bin'), path.join(repo, 'backup.bin'));
    const workspace = makeWorkspace(repo);
    const wroteRo = await workspace.write('ro.bin', 'same\n');
    assert.equal(wroteRo.isError, false, wroteRo.content);
    assert.equal((await fs.lstat(path.join(workspace.upper, 'ro.bin'))).mode & 0o777, 0o444);
    const wroteLink = await workspace.write('link.bin', 'same\n');
    assert.equal(wroteLink.isError, false, wroteLink.content);
    await fs.chmod(path.join(workspace.upper, 'link.bin'), 0o600);
    // A marker mtime so a rewrite of `ro.bin` (which an identical-content copy would do) is
    // detectable even when the suite runs as root.
    const marker = new Date('2001-09-09T01:46:40.000Z');
    await fs.utimes(path.join(repo, 'ro.bin'), marker, marker);

    const applied = await workspace.applyToRepo();
    assert.deepEqual(applied.conflicts, [], JSON.stringify(applied.conflicts));
    assert.equal(await fs.readFile(path.join(repo, 'ro.bin'), 'utf8'), 'same\n');
    assert.equal((await fs.lstat(path.join(repo, 'ro.bin'))).mode & 0o777, 0o444);
    assert.equal((await fs.lstat(path.join(repo, 'ro.bin'))).mtimeMs, marker.getTime(),
      'identical content is never re-copied over the live file');
    assert.equal(await fs.readFile(path.join(repo, 'link.bin'), 'utf8'), 'same\n');
    assert.equal((await fs.lstat(path.join(repo, 'link.bin'))).mode & 0o777, 0o600,
      'the worker chmod lands');
    assert.equal((await fs.lstat(path.join(repo, 'backup.bin'))).mode & 0o777, 0o644,
      'the hardlinked backup keeps its mode');
    assert.equal((await fs.lstat(path.join(repo, 'backup.bin'))).nlink, 1);
  } finally {
    await fs.rm(repo, { recursive: true, force: true });
  }
});

test('ignored-file conflict candidates are created 0600 under umask 022 (v0.6.5 N22)', async () => {
  // A candidate copy of a private ignored file used to be created with the umask default
  // (`0644`), publishing its bytes world-readable beside the original.
  const repo = await makeRepo();
  const previousUmask = process.umask(0o022);
  try {
    execFileSync('git', ['init', '-q'], { cwd: repo });
    await writeFiles(repo, { '.gitignore': 'secret.env\n', 'secret.env': 'base\n' });
    await fs.chmod(path.join(repo, 'secret.env'), 0o600);
    const workspace = makeWorkspace(repo);
    assert.equal((await workspace.write('secret.env', 'worker\n')).isError, false);
    await fs.writeFile(path.join(repo, 'secret.env'), 'user\n');

    const applied = await workspace.applyToRepo();
    const conflict = applied.conflicts.find(entry => entry.rel === 'secret.env');
    assert.ok(conflict !== undefined, JSON.stringify(applied.conflicts));
    assert.deepEqual(conflict.candidates, ['secret.env.conflict']);
    const candidate = path.join(repo, 'secret.env.conflict');
    assert.equal((await fs.lstat(candidate)).mode & 0o777, 0o600, 'the candidate is born private');
    assert.equal(await fs.readFile(candidate, 'utf8'), 'worker\n');
    assert.equal(await fs.readFile(path.join(repo, 'secret.env'), 'utf8'), 'user\n');
  } finally {
    process.umask(previousUmask);
    await fs.rm(repo, { recursive: true, force: true });
  }
});

test('atomicReplaceFile creates a 0600 temp and rejects when the final chmod fails (v0.6.5 N22)', async () => {
  // The temp was created with the umask default and its `chmod` failure was swallowed, so a
  // private replacement could silently publish a `0644` file.
  const repo = await makeRepo();
  try {
    await writeFiles(repo, { 'secret.txt': 'old\n' });
    const dest = path.join(repo, 'secret.txt');
    await fs.chmod(dest, 0o600);
    const originalWriteFile = fs.writeFile;
    const originalChmod = fs.chmod;
    try {
      let bornMode;
      fs.writeFile = async (target, data, options) => {
        if (String(target).includes('.dsh-apply-')) bornMode = options?.mode;
        return originalWriteFile.call(fs, target, data, options);
      };
      await atomicReplaceFile(dest, 'new\n', 0o600);
      assert.equal(bornMode, 0o600, 'the temp file is created 0600');
      assert.equal(await fs.readFile(dest, 'utf8'), 'new\n');
      assert.equal((await fs.lstat(dest)).mode & 0o777, 0o600);

      fs.chmod = async (target, mode) => {
        if (String(target).includes('.dsh-apply-')) {
          const error = new Error('permission denied');
          error.code = 'EACCES';
          throw error;
        }
        return originalChmod.call(fs, target, mode);
      };
      await assert.rejects(atomicReplaceFile(dest, 'newer\n', 0o600), /permission denied/);
      assert.equal(await fs.readFile(dest, 'utf8'), 'new\n', 'a failed chmod never publishes the temp');
      const leftovers = (await fs.readdir(repo)).filter(name => name.startsWith('.dsh-apply-'));
      assert.deepEqual(leftovers, [], 'the temp is cleaned up on failure');
    } finally {
      fs.writeFile = originalWriteFile;
      fs.chmod = originalChmod;
    }
  } finally {
    await fs.rm(repo, { recursive: true, force: true });
  }
});

test('a 250-character ignored filename gets a bounded 0600 conflict candidate (v0.6.5 N29)', async () => {
  // `<250-char leaf>.conflict` used to fail with ENAMETOOLONG under NAME_MAX 255.
  const repo = await makeRepo();
  const previousUmask = process.umask(0o022);
  try {
    execFileSync('git', ['init', '-q'], { cwd: repo });
    const name = `${'a'.repeat(246)}.ign`;
    assert.equal(name.length, 250);
    await writeFiles(repo, { '.gitignore': '*.ign\n', [name]: 'old\n' });
    const workspace = makeWorkspace(repo);
    assert.equal((await workspace.write(name, 'worker\n')).isError, false);
    await fs.writeFile(path.join(repo, name), 'user\n');

    const applied = await workspace.applyToRepo();
    const conflict = applied.conflicts.find(entry => entry.rel === name);
    assert.ok(conflict !== undefined, JSON.stringify(applied.conflicts));
    assert.equal(conflict.candidates.length, 1, JSON.stringify(conflict));
    const candidate = conflict.candidates[0];
    const leaf = candidate.split('/').pop();
    assert.ok(Buffer.byteLength(leaf) <= 255, `the candidate leaf is ${Buffer.byteLength(leaf)} bytes`);
    assert.equal(await fs.readFile(path.join(repo, candidate), 'utf8'), 'worker\n');
    assert.equal((await fs.lstat(path.join(repo, candidate))).mode & 0o777, 0o600);
    assert.equal(await fs.readFile(path.join(repo, name), 'utf8'), 'user\n', 'the live file stays');
  } finally {
    process.umask(previousUmask);
    await fs.rm(repo, { recursive: true, force: true });
  }
});

test('writeRepoConflictCandidate flattens to the repository root when the nested parent is obstructed or unwritable (v0.6.5 N29)', async () => {
  const repo = await makeRepo();
  try {
    // A live regular file at `f` obstructs any candidate beneath it.
    await writeFiles(repo, { f: 'live file\n' });
    const obstructed = await writeRepoConflictCandidate(repo, 'f/g.conflict', Buffer.from('A\n'));
    assert.equal(obstructed, 'f~g.conflict');
    assert.equal(await fs.readFile(path.join(repo, obstructed), 'utf8'), 'A\n');
    assert.equal((await fs.lstat(path.join(repo, obstructed))).mode & 0o777, 0o600);
    assert.equal(await fs.readFile(path.join(repo, 'f'), 'utf8'), 'live file\n', 'the obstructing file is untouched');

    // A nested parent this process may not write (EACCES) falls back to the flattened root name.
    await fs.mkdir(path.join(repo, 'd'), { recursive: true });
    const originalWriteFile = fs.writeFile;
    fs.writeFile = async (target, data, options) => {
      if (String(target).startsWith(`${path.join(repo, 'd')}${path.sep}`)) {
        const error = new Error('permission denied');
        error.code = 'EACCES';
        throw error;
      }
      return originalWriteFile.call(fs, target, data, options);
    };
    try {
      const fallback = await writeRepoConflictCandidate(repo, 'd/e.conflict', Buffer.from('B\n'), new Set());
      assert.equal(fallback, 'd~e.conflict');
      assert.equal(await fs.readFile(path.join(repo, fallback), 'utf8'), 'B\n');
      assert.equal((await fs.lstat(path.join(repo, fallback))).mode & 0o777, 0o600);
    } finally {
      fs.writeFile = originalWriteFile;
    }
  } finally {
    await fs.rm(repo, { recursive: true, force: true });
  }
});

test('a failed ignored symlink write reports a conflict and preserves the target as a flattened 0600 candidate (v0.6.5 N23)', async () => {
  // `fsp.rm`/`fsp.symlink` failures were swallowed with `.catch(() => {})`, so an ignored
  // symlink the filesystem refused (a `0555` parent answered EACCES) reported a clean apply
  // and the live file stayed silently. Nothing is swallowed now: the target is preserved
  // beside the live entry and the failure is reported.
  const repo = await makeRepo();
  try {
    execFileSync('git', ['init', '-q'], { cwd: repo });
    await writeFiles(repo, { '.gitignore': 'd/a\n', 'd/a': 'old\n' });
    const workspace = makeWorkspace(repo);
    assert.equal((await workspace.write('d/a', 'old\n')).isError, false);
    // The worker replaces the ignored file with a symlink to `b`.
    const upperLeaf = path.join(workspace.upper, 'd', 'a');
    await fs.rm(upperLeaf);
    await fs.symlink('b', upperLeaf);

    // A `0555` parent refuses both the temp symlink creation inside it and a candidate write
    // there (the tests run as root, which ignores mode bits, so the two refused operations
    // are stubbed). `atomicReplaceSymlink` creates the replacement link as a `.dsh-apply-*`
    // sibling in `d` before touching `d/a` (v0.6.6 G11), so the refusal lands on the temp.
    const originalSymlink = fs.symlink;
    const originalWriteFile = fs.writeFile;
    fs.symlink = async (target, targetPath, ...rest) => {
      if (String(targetPath).startsWith(`${path.join(repo, 'd')}${path.sep}`)) {
        const error = new Error('permission denied');
        error.code = 'EACCES';
        throw error;
      }
      return originalSymlink.call(fs, target, targetPath, ...rest);
    };
    fs.writeFile = async (target, data, options) => {
      if (String(target).startsWith(`${path.join(repo, 'd')}${path.sep}`)) {
        const error = new Error('permission denied');
        error.code = 'EACCES';
        throw error;
      }
      return originalWriteFile.call(fs, target, data, options);
    };
    try {
      const applied = await workspace.applyToRepo();
      const conflict = applied.conflicts.find(entry => entry.rel === 'd/a');
      assert.ok(conflict !== undefined, JSON.stringify(applied.conflicts));
      assert.equal(conflict.kind, 'structural');
      assert.match(conflict.reason, /could not be written/);
      assert.deepEqual(conflict.candidates, ['d~a.conflict']);
      assert.equal(await fs.readFile(path.join(repo, 'd~a.conflict'), 'utf8'), 'b');
      assert.equal((await fs.lstat(path.join(repo, 'd~a.conflict'))).mode & 0o777, 0o600);
      assert.equal(applied.unpreserved, undefined, 'the target was preserved as a candidate');
      const live = await fs.lstat(path.join(repo, 'd', 'a'));
      assert.equal(live.isFile(), true, 'the live entry stays');
      assert.equal(await fs.readFile(path.join(repo, 'd', 'a'), 'utf8'), 'old\n');
      const leftovers = (await fs.readdir(path.join(repo, 'd'))).filter(name => name.startsWith('.dsh-'));
      assert.deepEqual(leftovers, [], 'no temp or backup entry is left behind');
    } finally {
      fs.symlink = originalSymlink;
      fs.writeFile = originalWriteFile;
    }
  } finally {
    await fs.rm(repo, { recursive: true, force: true });
  }
});

test('a staged ignored symlink over an unchanged live file lands and verifies (v0.6.5 N23 control)', async () => {
  const repo = await makeRepo();
  try {
    execFileSync('git', ['init', '-q'], { cwd: repo });
    await writeFiles(repo, { '.gitignore': 'd/a\n', b: 'target\n', 'd/a': 'old\n' });
    const workspace = makeWorkspace(repo);
    assert.equal((await workspace.write('d/a', 'old\n')).isError, false);
    const upperLeaf = path.join(workspace.upper, 'd', 'a');
    await fs.rm(upperLeaf);
    await fs.symlink('../b', upperLeaf);

    const applied = await workspace.applyToRepo();
    assert.deepEqual(applied.conflicts, [], JSON.stringify(applied.conflicts));
    const live = await fs.lstat(path.join(repo, 'd', 'a'));
    assert.equal(live.isSymbolicLink(), true);
    assert.equal(await fs.readlink(path.join(repo, 'd', 'a')), '../b');
  } finally {
    await fs.rm(repo, { recursive: true, force: true });
  }
});

test('a staged ignored directory skipped over a changed live file retains the workspace (v0.6.5 N24)', async () => {
  // The worker replaced the ignored file `d/a` with a directory `d/a/x`; the editor edited
  // the live file meanwhile. The walk kept the live file but left `unpreserved` false, so
  // the batch disposed the overlay — the only remaining copy of `d/a/x`.
  const repo = await makeRepo();
  try {
    execFileSync('git', ['init', '-q'], { cwd: repo });
    await writeFiles(repo, { '.gitignore': 'd/a\n', 'd/a': 'old\n' });
    const workspace = makeWorkspace(repo);
    assert.equal((await workspace.write('d/a', 'old\n')).isError, false);
    const upperLeaf = path.join(workspace.upper, 'd', 'a');
    await fs.rm(upperLeaf);
    await fs.mkdir(upperLeaf);
    await fs.writeFile(path.join(upperLeaf, 'x'), 'X\n');
    await fs.writeFile(path.join(repo, 'd', 'a'), 'user\n');

    const applied = await workspace.applyToRepo();
    const conflict = applied.conflicts.find(entry => entry.rel === 'd/a');
    assert.ok(conflict !== undefined, JSON.stringify(applied.conflicts));
    assert.equal(conflict.kind, 'structural');
    assert.match(conflict.reason, /retained the workspace for recovery/);
    assert.equal(applied.unpreserved, true, 'the skipped staged directory keeps the overlay alive');
    assert.equal(await fs.readFile(path.join(repo, 'd', 'a'), 'utf8'), 'user\n', 'the live file stays');
    assert.equal(await fs.readFile(path.join(workspace.upper, 'd', 'a', 'x'), 'utf8'), 'X\n',
      'the worker subtree is still in the overlay upper layer');
  } finally {
    await fs.rm(repo, { recursive: true, force: true });
  }
});

test('mixed tracked and ignored children under a staged directory over an edited live file retain the overlay (v0.6.5 Piece 6 review)', async (t) => {
  // The worker replaced the live regular file `box` with a directory holding a tracked child
  // `box/tracked.txt` (the merge engine's change set) and an ignored child
  // `box/secret.ignored` (only the raw walk sees it). When the editor edited `box` and the
  // walk skipped the staged directory because the change set already owned a path beneath
  // it, the ignored child was never visited and `unpreserved` stayed false, so disposal
  // destroyed `box/secret.ignored`.
  const repo = await makeRepo();
  try {
    execFileSync('git', ['init', '-q'], { cwd: repo });
    await writeFiles(repo, { '.gitignore': '*.ignored\n', box: 'old\n' });
    const workspace = makeWorkspace(repo);
    if (!(await requireOverlayShell(t, workspace))) return;

    const staged = await workspace.shell(
      'rm box && mkdir box && echo T > box/tracked.txt && echo S > box/secret.ignored',
      '.', 30,
    );
    assert.equal(staged.isError, false, staged.content);
    await fs.writeFile(path.join(repo, 'box'), 'user\n');

    const applied = await workspace.applyToRepo();
    assert.equal(applied.unpreserved, true,
      'the unapplied ignored child keeps the overlay for recovery');
    const conflict = applied.conflicts.find(entry => entry.rel === 'box' && /unapplied entries/.test(entry.reason));
    assert.ok(conflict !== undefined, JSON.stringify(applied.conflicts));
    assert.equal(conflict.kind, 'structural');
    assert.match(conflict.reason, /box\/secret\.ignored/);
    assert.match(conflict.reason, /retained the workspace for recovery/);
    assert.equal(await fs.readFile(path.join(repo, 'box'), 'utf8'), 'user\n', 'the live file stays');
    assert.equal(await fs.readFile(path.join(workspace.upper, 'box', 'secret.ignored'), 'utf8'), 'S\n',
      'the ignored child is still in the overlay upper layer');
  } finally {
    await fs.rm(repo, { recursive: true, force: true });
  }
});

test('a purely tracked nested child under a staged directory over an edited live file does not retain the overlay (v0.6.5 Piece 6 review)', async (t) => {
  // `pendingUpperPaths` lists intermediate directories (`box/sub` for a tracked
  // `box/sub/tracked.txt`), and the walk counted them as unapplied ignored children, so a
  // pure tracked nested conflict on `box` flagged the overlay `unpreserved: true` and leaked
  // it. Only entries the change set never saw are ignored children.
  const repo = await makeRepo();
  try {
    execFileSync('git', ['init', '-q'], { cwd: repo });
    await writeFiles(repo, { box: 'old\n' });
    const workspace = makeWorkspace(repo);
    if (!(await requireOverlayShell(t, workspace))) return;

    const staged = await workspace.shell(
      'rm box && mkdir -p box/sub && echo T > box/sub/tracked.txt',
      '.', 30,
    );
    assert.equal(staged.isError, false, staged.content);
    await fs.writeFile(path.join(repo, 'box'), 'user\n');

    const applied = await workspace.applyToRepo();
    assert.notEqual(applied.unpreserved, true,
      'a tracked intermediate directory is not an unapplied ignored child');
    assert.equal(
      applied.conflicts.some(entry => entry.rel === 'box' && /unapplied entries/.test(entry.reason)),
      false,
      JSON.stringify(applied.conflicts),
    );
    assert.equal(await fs.readFile(path.join(repo, 'box'), 'utf8'), 'user\n', 'the live file stays');
  } finally {
    await fs.rm(repo, { recursive: true, force: true });
  }
});

test('tightening an existing ignored file to 0600 never exposes the new bytes in the looser inode (v0.6.5 Piece 6 review)', async () => {
  // `copyAppliedFile` copied into the existing 0644 file before `chmod`, so a failed chmod
  // left the new (private) bytes written into the live 0644 file. Tightening now goes
  // through the private temp-and-rename: on failure the live file is untouched.
  const repo = await makeRepo();
  try {
    execFileSync('git', ['init', '-q'], { cwd: repo });
    await writeFiles(repo, { '.gitignore': 'f\n', f: 'old\n' });
    await fs.chmod(path.join(repo, 'f'), 0o644);
    const workspace = makeWorkspace(repo);
    assert.equal((await workspace.write('f', 'secret\n')).isError, false);
    await fs.chmod(path.join(workspace.upper, 'f'), 0o600);
    const dest = path.join(repo, 'f');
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
      await assert.rejects(workspace.applyToRepo(), /permission denied/);
      assert.equal(await fs.readFile(dest, 'utf8'), 'old\n',
        'the live file never receives the private bytes at the looser mode');
      assert.equal((await fs.lstat(dest)).mode & 0o777, 0o644, 'the live mode is untouched');
      const leftovers = (await fs.readdir(repo)).filter(name => name.startsWith('.dsh-apply-'));
      assert.deepEqual(leftovers, [], 'the private temp is cleaned up');
    } finally {
      fs.chmod = originalChmod;
    }

    // Control: the same tightening lands with the expected mode when chmod works.
    const applied = await workspace.applyToRepo();
    assert.deepEqual(applied.conflicts, [], JSON.stringify(applied.conflicts));
    assert.equal(await fs.readFile(dest, 'utf8'), 'secret\n');
    assert.equal((await fs.lstat(dest)).mode & 0o777, 0o600);
  } finally {
    await fs.rm(repo, { recursive: true, force: true });
  }
});

test('atomicReplaceSymlink never loses the destination on a failed link creation or install (v0.6.6 G11)', async () => {
  const repo = await makeRepo();
  const originalSymlink = fs.symlink;
  const originalRename = fs.rename;
  try {
    await writeFiles(repo, { 'a': 'old\n', 'dir/x': 'inside\n' });
    const fileDest = path.join(repo, 'a');
    const dirDest = path.join(repo, 'dir');

    // ENOSPC while creating the replacement link's temp: no temp exists, dest is untouched.
    fs.symlink = async (target, dest, ...rest) => {
      if (String(dest).startsWith(`${repo}${path.sep}`) && path.basename(String(dest)).startsWith('.dsh-apply-')) {
        throw Object.assign(new Error('ENOSPC: no space left on device, symlink'), { code: 'ENOSPC' });
      }
      return await originalSymlink.call(fs, target, dest, ...rest);
    };
    await assert.rejects(atomicReplaceSymlink(fileDest, 'b'), /ENOSPC/);
    await assert.rejects(atomicReplaceSymlink(dirDest, 'b'), /ENOSPC/);
    assert.equal(await fs.readFile(fileDest, 'utf8'), 'old\n', 'the live file is untouched');
    assert.equal(await fs.readFile(path.join(dirDest, 'x'), 'utf8'), 'inside\n', 'the live directory is untouched');
    assert.deepEqual((await fs.readdir(repo)).filter(name => name.startsWith('.dsh-')), [],
      'no temp is left behind after a refused symlink creation');
    fs.symlink = originalSymlink;

    // A rename failure after the directory was parked restores the original directory.
    fs.rename = async (from, to) => {
      if (path.basename(String(from)).startsWith('.dsh-apply-') && String(to) === dirDest) {
        throw Object.assign(new Error('EIO: i/o error, rename'), { code: 'EIO' });
      }
      return await originalRename.call(fs, from, to);
    };
    await assert.rejects(atomicReplaceSymlink(dirDest, 'b'), /EIO/);
    fs.rename = originalRename;
    assert.equal((await fs.lstat(dirDest)).isDirectory(), true, 'the parked directory is restored');
    assert.equal(await fs.readFile(path.join(dirDest, 'x'), 'utf8'), 'inside\n');
    assert.deepEqual((await fs.readdir(repo)).filter(name => name.startsWith('.dsh-')), [],
      'the temp and the parked backup are cleaned up');

    // Control: a directory is replaced by the link cleanly, with no backup left behind.
    await atomicReplaceSymlink(dirDest, 'b');
    assert.equal((await fs.lstat(dirDest)).isSymbolicLink(), true);
    assert.equal(await fs.readlink(dirDest), 'b');
    assert.deepEqual((await fs.readdir(repo)).filter(name => name.startsWith('.dsh-')), []);
  } finally {
    fs.symlink = originalSymlink;
    fs.rename = originalRename;
    await fs.rm(repo, { recursive: true, force: true });
  }
});

test('atomicReplaceDirectoryWithFile prepares the replacement before parking the directory (v0.6.6 G11)', async () => {
  const repo = await makeRepo();
  const originalWriteFile = fs.writeFile;
  const originalRename = fs.rename;
  try {
    await writeFiles(repo, { 'd/x': 'inside\n', 'd/y/z': 'deep\n' });
    const dest = path.join(repo, 'd');
    // ENOSPC while preparing the replacement file: the directory is never parked.
    fs.writeFile = async (target, data, options) => {
      if (String(target).startsWith(`${repo}${path.sep}`) && path.basename(String(target)).startsWith('.dsh-apply-')) {
        throw Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' });
      }
      return await originalWriteFile.call(fs, target, data, options);
    };
    await assert.rejects(atomicReplaceDirectoryWithFile(dest, 'new\n', 0o644), /ENOSPC/);
    fs.writeFile = originalWriteFile;
    assert.equal((await fs.lstat(dest)).isDirectory(), true);
    assert.equal(await fs.readFile(path.join(dest, 'x'), 'utf8'), 'inside\n');
    assert.equal(await fs.readFile(path.join(dest, 'y', 'z'), 'utf8'), 'deep\n');
    assert.deepEqual((await fs.readdir(repo)).filter(name => name.startsWith('.dsh-')), []);

    // A rename failure after parking restores the directory intact.
    fs.rename = async (from, to) => {
      if (path.basename(String(from)).startsWith('.dsh-apply-') && String(to) === dest) {
        throw Object.assign(new Error('EIO: i/o error, rename'), { code: 'EIO' });
      }
      return await originalRename.call(fs, from, to);
    };
    await assert.rejects(atomicReplaceDirectoryWithFile(dest, 'new\n', 0o600), /EIO/);
    fs.rename = originalRename;
    assert.equal((await fs.lstat(dest)).isDirectory(), true, 'the parked directory is restored');
    assert.equal(await fs.readFile(path.join(dest, 'y', 'z'), 'utf8'), 'deep\n');
    assert.deepEqual((await fs.readdir(repo)).filter(name => name.startsWith('.dsh-')), []);

    // Control: the directory is replaced by the file with the requested mode.
    await atomicReplaceDirectoryWithFile(dest, 'new\n', 0o600);
    assert.equal((await fs.lstat(dest)).isFile(), true);
    assert.equal(await fs.readFile(dest, 'utf8'), 'new\n');
    assert.equal((await fs.lstat(dest)).mode & 0o777, 0o600);
    assert.deepEqual((await fs.readdir(repo)).filter(name => name.startsWith('.dsh-')), []);
  } finally {
    fs.writeFile = originalWriteFile;
    fs.rename = originalRename;
    await fs.rm(repo, { recursive: true, force: true });
  }
});

test('an ignored directory replaced by a symlink or file survives a late ENOSPC during apply (v0.6.6 G11)', async () => {
  const originalSymlink = fs.symlink;
  const originalWriteFile = fs.writeFile;
  try {
    // Symlink replacement of an ignored directory: the destination directory stays intact.
    const repo = await makeRepo();
    try {
      execFileSync('git', ['init', '-q'], { cwd: repo });
      await writeFiles(repo, { '.gitignore': 'd/a\n', b: 'target\n', 'd/a/x': 'old\n' });
      const workspace = makeWorkspace(repo);
      const shelled = await workspace.shell('rm -rf d/a && ln -s ../b d/a');
      assert.equal(shelled.isError, false, shelled.content);
      const inside = `${path.join(repo, 'd')}${path.sep}`;
      fs.symlink = async (target, dest, ...rest) => {
        if (String(dest).startsWith(inside)) {
          throw Object.assign(new Error('ENOSPC: no space left on device, symlink'), { code: 'ENOSPC' });
        }
        return await originalSymlink.call(fs, target, dest, ...rest);
      };
      const applied = await workspace.applyToRepo();
      fs.symlink = originalSymlink;
      const conflict = applied.conflicts.find(entry => entry.rel === 'd/a');
      assert.ok(conflict !== undefined, JSON.stringify(applied.conflicts));
      assert.match(conflict.reason, /could not be written .*ENOSPC|ENOSPC/);
      assert.equal((await fs.lstat(path.join(repo, 'd', 'a'))).isDirectory(), true,
        'the live ignored directory survives a late ENOSPC');
      assert.equal(await fs.readFile(path.join(repo, 'd', 'a', 'x'), 'utf8'), 'old\n');
      assert.ok(conflict.candidates.length >= 1, JSON.stringify(conflict));
      assert.equal(await fs.readFile(path.join(repo, conflict.candidates[0]), 'utf8'), '../b');
      assert.deepEqual((await fs.readdir(path.join(repo, 'd'))).filter(name => name.startsWith('.dsh-')), []);
    } finally {
      fs.symlink = originalSymlink;
      await fs.rm(repo, { recursive: true, force: true });
    }

    // Regular-file replacement of an ignored directory: a failed temp write leaves it intact.
    const repo2 = await makeRepo();
    try {
      execFileSync('git', ['init', '-q'], { cwd: repo2 });
      await writeFiles(repo2, { '.gitignore': 'd/a\n', 'd/a/x': 'old\n' });
      const workspace = makeWorkspace(repo2);
      const shelled = await workspace.shell('rm -rf d/a && echo NEW > d/a');
      assert.equal(shelled.isError, false, shelled.content);
      const inside = `${path.join(repo2, 'd')}${path.sep}`;
      fs.writeFile = async (target, data, options) => {
        if (String(target).startsWith(inside) && path.basename(String(target)).startsWith('.dsh-apply-')) {
          throw Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' });
        }
        return await originalWriteFile.call(fs, target, data, options);
      };
      const applied = await workspace.applyToRepo();
      fs.writeFile = originalWriteFile;
      const conflict = applied.conflicts.find(entry => entry.rel === 'd/a');
      assert.ok(conflict !== undefined, JSON.stringify(applied.conflicts));
      assert.match(conflict.reason, /ENOSPC/);
      assert.equal((await fs.lstat(path.join(repo2, 'd', 'a'))).isDirectory(), true,
        'the live ignored directory survives a refused replacement file');
      assert.equal(await fs.readFile(path.join(repo2, 'd', 'a', 'x'), 'utf8'), 'old\n');
      assert.ok(conflict.candidates.length >= 1, JSON.stringify(conflict));
      assert.equal(await fs.readFile(path.join(repo2, conflict.candidates[0]), 'utf8'), 'NEW\n');
    } finally {
      fs.writeFile = originalWriteFile;
      await fs.rm(repo2, { recursive: true, force: true });
    }
  } finally {
    fs.symlink = originalSymlink;
    fs.writeFile = originalWriteFile;
  }
});

test('an ignored symlink replaced by a regular file survives a late ENOSPC during apply (v0.6.6 Piece 5 review)', async (t) => {
  // The ignored-output walk used to `rm` a matching live symlink and then copy the worker's
  // file into place: an `ENOSPC` during that copy left the live entry deleted. It now goes
  // through `atomicReplaceFile`, so the link is replaced by one rename only after the
  // replacement temp exists (matching `merge.js`'s `writeRepoFile`).
  const originalWriteFile = fs.writeFile;
  const repo = await makeRepo();
  try {
    execFileSync('git', ['init', '-q'], { cwd: repo });
    await writeFiles(repo, { '.gitignore': 'd/a\n', b: 'target\n' });
    await fs.mkdir(path.join(repo, 'd'), { recursive: true });
    await fs.symlink('../b', path.join(repo, 'd', 'a'));
    const workspace = makeWorkspace(repo);
    if (!(await requireOverlayShell(t, workspace))) return;
    const shelled = await workspace.shell('rm d/a && echo NEW > d/a', '.', 30);
    assert.equal(shelled.isError, false, shelled.content);
    assert.equal(workspace.baseSnapshots.get('d/a')?.kind, 'symlink',
      'the base records the live symlink');
    const inside = `${path.join(repo, 'd')}${path.sep}`;
    fs.writeFile = async (target, data, options) => {
      if (String(target).startsWith(inside) && path.basename(String(target)).startsWith('.dsh-apply-')) {
        throw Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' });
      }
      return await originalWriteFile.call(fs, target, data, options);
    };
    const applied = await workspace.applyToRepo();
    fs.writeFile = originalWriteFile;
    const conflict = applied.conflicts.find(entry => entry.rel === 'd/a');
    assert.ok(conflict !== undefined, JSON.stringify(applied.conflicts));
    assert.match(conflict.reason, /ENOSPC/);
    const live = await fs.lstat(path.join(repo, 'd', 'a'));
    assert.equal(live.isSymbolicLink(), true, 'the live ignored symlink survives a late ENOSPC');
    assert.equal(await fs.readlink(path.join(repo, 'd', 'a')), '../b');
    assert.ok(conflict.candidates.length >= 1, JSON.stringify(conflict));
    assert.equal(await fs.readFile(path.join(repo, conflict.candidates[0]), 'utf8'), 'NEW\n');
    assert.deepEqual((await fs.readdir(path.join(repo, 'd'))).filter(name => name.startsWith('.dsh-')), []);
  } finally {
    fs.writeFile = originalWriteFile;
    await fs.rm(repo, { recursive: true, force: true });
  }
});

test('a directory the worker created 0700 lands 0700 after its children are written (v0.6.6 A06)', async (t) => {
  // Under `umask 022`, `mkdir d` in the merge engine used `0755` (and the walk did too), so
  // a worker's `mkdir -m 0700 d && echo private > d/x` landed `d` world-readable. New
  // directories are born `0700` and given the staged mode once their children exist.
  const repo = await makeRepo();
  const previousUmask = process.umask(0o022);
  try {
    execFileSync('git', ['init', '-q'], { cwd: repo });
    await writeFiles(repo, { 'keep.txt': 'k\n' });
    const workspace = makeWorkspace(repo);
    if (!(await requireOverlayShell(t, workspace))) return;
    const staged = await workspace.shell('mkdir -m 0700 d && echo private > d/x', '.', 30);
    assert.equal(staged.isError, false, staged.content);

    const applied = await workspace.applyToRepo();
    assert.deepEqual(applied.conflicts, []);
    assert.equal((await fs.lstat(path.join(repo, 'd'))).mode & 0o777, 0o700,
      'the worker private directory keeps its 0700 mode');
    assert.equal(await fs.readFile(path.join(repo, 'd', 'x'), 'utf8'), 'private\n');
  } finally {
    process.umask(previousUmask);
    await fs.rm(repo, { recursive: true, force: true });
  }
});

test('an ignored directory created 0700 by the worker lands 0700 through the raw walk (v0.6.6 A06)', async (t) => {
  const repo = await makeRepo();
  const previousUmask = process.umask(0o022);
  try {
    execFileSync('git', ['init', '-q'], { cwd: repo });
    await writeFiles(repo, { '.gitignore': 'd/\n', 'keep.txt': 'k\n' });
    const workspace = makeWorkspace(repo);
    if (!(await requireOverlayShell(t, workspace))) return;
    const staged = await workspace.shell('mkdir -m 0700 d && echo private > d/x', '.', 30);
    assert.equal(staged.isError, false, staged.content);

    const applied = await workspace.applyToRepo();
    assert.deepEqual(applied.conflicts, []);
    assert.equal((await fs.lstat(path.join(repo, 'd'))).mode & 0o777, 0o700,
      'an ignored private directory is never created world-readable');
    assert.equal(await fs.readFile(path.join(repo, 'd', 'x'), 'utf8'), 'private\n');
  } finally {
    process.umask(previousUmask);
    await fs.rm(repo, { recursive: true, force: true });
  }
});

test('an ignored copy never widens a live 0600 file when the upper copy is 0644 (v0.6.6 A07)', async () => {
  // The live file was tightened to 0600 by the editor while the worker's staged copy is
  // 0644. `copyFile` carried the source's `0644` onto the destination BEFORE the `chmod`, so
  // a refused `chmod` left the new bytes exposed at 0644. The private temp publishes the
  // final mode atomically.
  const repo = await makeRepo();
  try {
    execFileSync('git', ['init', '-q'], { cwd: repo });
    await writeFiles(repo, { '.gitignore': 'f\n', f: 'old\n' });
    await fs.chmod(path.join(repo, 'f'), 0o644);
    const workspace = makeWorkspace(repo);
    assert.equal((await workspace.write('f', 'new\n')).isError, false);
    await fs.chmod(path.join(workspace.upper, 'f'), 0o644);
    await fs.chmod(path.join(repo, 'f'), 0o600);

    const originalChmod = fs.chmod;
    fs.chmod = async (target, mode) => {
      if (String(target) === path.join(repo, 'f')) {
        const error = new Error('permission denied');
        error.code = 'EACCES';
        throw error;
      }
      return originalChmod.call(fs, target, mode);
    };
    let applied;
    try {
      applied = await workspace.applyToRepo();
    } finally {
      fs.chmod = originalChmod;
    }
    assert.deepEqual(applied.conflicts, []);
    assert.equal(await fs.readFile(path.join(repo, 'f'), 'utf8'), 'new\n');
    assert.equal((await fs.lstat(path.join(repo, 'f'))).mode & 0o777, 0o600,
      'the live file is never widened to the upper copy mode');
  } finally {
    await fs.rm(repo, { recursive: true, force: true });
  }
});

test('an oversized ignored sibling keeps its mode without discarding the directory snapshot (v0.6.6 A08)', async (t) => {
  // A 17 MiB sibling used to exceed the byte budget and discard the whole directory's
  // snapshot, so `target/x` lost its pre-command base and a mode-only `chmod 600` was
  // silently dropped with zero conflicts. The oversized file is now recorded with its mode
  // (digest unknown, still fail-closed on content) while normal siblings keep their digests.
  const repo = await makeRepo();
  try {
    execFileSync('git', ['init', '-q'], { cwd: repo });
    await writeFiles(repo, { 'keep.txt': 'k\n' });
    await fs.mkdir(path.join(repo, 'target'), { recursive: true });
    await fs.writeFile(path.join(repo, 'target', 'x'), 'x\n');
    await fs.chmod(path.join(repo, 'target', 'x'), 0o644);
    await fs.writeFile(path.join(repo, 'target', 'big'), Buffer.alloc(17 * 1024 * 1024, 0x62));
    const workspace = makeWorkspace(repo);
    if (!(await requireOverlayShell(t, workspace))) return;

    const staged = await workspace.shell('chmod 600 target/x', '.', 30);
    assert.equal(staged.isError, false, staged.content);
    const applied = await workspace.applyToRepo();
    assert.deepEqual(applied.conflicts, []);
    assert.equal((await fs.lstat(path.join(repo, 'target', 'x'))).mode & 0o777, 0o600,
      'the mode-only chmod beside an oversized sibling lands');
    assert.equal(await fs.readFile(path.join(repo, 'target', 'x'), 'utf8'), 'x\n');
  } finally {
    await fs.rm(repo, { recursive: true, force: true });
  }
});

test('a mode-only chmod inside an over-256-entry ignored tree reports a conflict (v0.6.6 A08)', async (t) => {
  // Past the entry cap the directory snapshot is coarse (`kind: 'unknown'`): identical bytes
  // with a different mode cannot be reconciled without a verified base, so the worker's
  // `chmod` must be reported instead of silently dropped.
  const repo = await makeRepo();
  try {
    execFileSync('git', ['init', '-q'], { cwd: repo });
    await writeFiles(repo, { 'keep.txt': 'k\n' });
    await fs.mkdir(path.join(repo, 'target'), { recursive: true });
    for (let index = 0; index < 260; index += 1) {
      await fs.writeFile(path.join(repo, 'target', `f${String(index).padStart(3, '0')}`), 'x\n');
    }
    await fs.chmod(path.join(repo, 'target', 'f000'), 0o644);
    const workspace = makeWorkspace(repo);
    if (!(await requireOverlayShell(t, workspace))) return;

    const staged = await workspace.shell('chmod 600 target/f000', '.', 30);
    assert.equal(staged.isError, false, staged.content);
    const applied = await workspace.applyToRepo();
    const conflict = applied.conflicts.find(entry => entry.rel === 'target/f000');
    assert.ok(conflict !== undefined, JSON.stringify(applied.conflicts));
    assert.match(conflict.reason, /mode change/);
    assert.equal((await fs.lstat(path.join(repo, 'target', 'f000'))).mode & 0o777, 0o644,
      'the live mode stays when the base is unverified');
  } finally {
    await fs.rm(repo, { recursive: true, force: true });
  }
});
