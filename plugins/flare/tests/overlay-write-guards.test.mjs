import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { makeWorkspace } from './support/workspaces.mjs';
import { ancestorObstruction } from '../src/workspaces.js';

/**
 * F01, F07, F08 and F09 of the v0.5.3 review: a nested write (`f/child`) must not convert an
 * existing file `f` into a directory; a text edit must not rewrite non-UTF-8 bytes it was
 * never asked to touch; a permission change made in the overlay must survive later writes;
 * and a missing or non-string argument must be refused at runtime instead of truncating a
 * file or inserting the literal `undefined`.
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
