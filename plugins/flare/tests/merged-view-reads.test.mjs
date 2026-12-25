import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { makeWorkspace } from './support/workspaces.mjs';
import { readFileBounded, resolveEffectiveEntry } from '../src/workspaces.js';

/** A canonical repository plus an outside directory, both realpath'd. */
async function makeFixture() {
  const repo = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'flare-read-repo-')));
  const outside = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'flare-read-out-')));
  return {
    repo,
    outside,
    async cleanup() {
      await fs.rm(repo, { recursive: true, force: true });
      await fs.rm(outside, { recursive: true, force: true });
    },
  };
}

/** Write a map of repo-relative path -> contents under `root`. */
async function writeFiles(root, files) {
  for (const [rel, content] of Object.entries(files)) {
    const target = path.join(root, rel);
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, content);
  }
}

test('read sees the merged overlay view: opaque directories and whiteouts hide repository files (L13)', async () => {
  const { repo, cleanup } = await makeFixture();
  try {
    await writeFiles(repo, {
      'a.txt': 'alpha\n',
      'gone.txt': 'deleted by the overlay\n',
      'deldir/old.txt': 'under a recreated directory\n',
      'shadow/x.txt': 'under a directory the overlay replaced with a file\n',
    });
    const workspace = makeWorkspace(repo);
    // Before any overlay change, every path reads its repository content.
    assert.match((await workspace.read('a.txt')).content, /L1: alpha/);
    assert.match((await workspace.read('deldir/old.txt')).content, /L1: under a recreated directory/);

    // 1. An upper edit shadows the repository's copy.
    await workspace.write('a.txt', 'alpha upper\n');
    assert.match((await workspace.read('a.txt')).content, /L1: alpha upper/);

    // 2. A `.wh.<name>` marker deletes the entry in the merged view.
    await fs.writeFile(path.join(workspace.upper, '.wh.gone.txt'), '');
    const marked = await workspace.read('gone.txt');
    assert.equal(marked.isError, true);
    assert.equal(marked.content, 'Error: Read gone.txt: file not found: gone.txt');

    // 3. A char-device whiteout deletes the entry too (needs mknod privileges).
    let charDevice = true;
    try {
      execFileSync('mknod', [path.join(workspace.upper, 'device.txt'), 'c', '0', '0'], { stdio: 'ignore' });
    } catch {
      charDevice = false;
    }
    if (charDevice) {
      await writeFiles(repo, { 'device.txt': 'behind a char device\n' });
      const device = await workspace.read('device.txt');
      assert.equal(device.isError, true);
      assert.equal(device.content, 'Error: Read device.txt: file not found: device.txt');
    }

    // 4. `rm -rf deldir && mkdir deldir` leaves the recreated upper directory opaque: every
    //    lower entry beneath it is gone, an upper file remains readable.
    await fs.mkdir(path.join(workspace.upper, 'deldir'), { recursive: true });
    await fs.writeFile(path.join(workspace.upper, 'deldir', '.wh..wh..opq'), '');
    await fs.writeFile(path.join(workspace.upper, 'deldir', 'fresh.txt'), 'recreated\n');
    const opaqueLeaf = await workspace.read('deldir/old.txt');
    assert.equal(opaqueLeaf.isError, true);
    assert.equal(opaqueLeaf.content, 'Error: Read deldir/old.txt: file not found: deldir/old.txt');
    assert.match((await workspace.read('deldir/fresh.txt')).content, /L1: recreated/);

    // 5. An upper file named `shadow` shadows the repository's `shadow/` directory, so
    //    nothing exists beneath it any more.
    await fs.writeFile(path.join(workspace.upper, 'shadow'), 'i am a file\n');
    const shadowed = await workspace.read('shadow/x.txt');
    assert.equal(shadowed.isError, true);
    assert.equal(shadowed.content, 'Error: Read shadow/x.txt: file not found: shadow/x.txt');
    assert.equal(await resolveEffectiveEntry(workspace, 'shadow/x.txt'), undefined);
    // The merged-view resolver agrees with `read` on every case above.
    assert.equal((await resolveEffectiveEntry(workspace, 'deldir/old.txt')), undefined);
    assert.equal((await resolveEffectiveEntry(workspace, 'deldir/fresh.txt'))?.kind, 'file');
    assert.equal((await resolveEffectiveEntry(workspace, 'gone.txt')), undefined);
  } finally {
    await cleanup();
  }
});

test('a bounded read refuses FIFOs, symlinks, directories and oversized files on the opened descriptor (L8)', async () => {
  const { repo, outside, cleanup } = await makeFixture();
  try {
    await writeFiles(repo, { 'plain.txt': 'hello\n' });
    const workspace = makeWorkspace(repo);
    await workspace.dispose();

    // A regular file reads back its bytes, bounded by the cap.
    const plain = await readFileBounded(path.join(repo, 'plain.txt'), 1024);
    assert.equal(plain.ok, true);
    assert.equal(plain.bytes.toString('utf8'), 'hello\n');
    const exact = await readFileBounded(path.join(repo, 'plain.txt'), 6);
    assert.equal(exact.ok, true);
    const under = await readFileBounded(path.join(repo, 'plain.txt'), 3);
    assert.equal(under.ok, false);
    assert.equal(under.code, 'too-large');
    assert.equal(under.size, 6);

    // A symlink at the final component is refused without following it: the outside file's
    // bytes never come back even though a `stat` would have followed the link.
    await fs.writeFile(path.join(outside, 'secret.txt'), 'top secret\n');
    await fs.symlink(path.join(outside, 'secret.txt'), path.join(repo, 'leak.txt'));
    const symlink = await readFileBounded(path.join(repo, 'leak.txt'), 1024);
    assert.equal(symlink.ok, false);
    assert.equal(symlink.code, 'symlink');

    // A directory is not a regular file.
    await fs.mkdir(path.join(repo, 'sub'), { recursive: true });
    const dir = await readFileBounded(path.join(repo, 'sub'), 1024);
    assert.equal(dir.ok, false);
    assert.equal(dir.code, 'not-regular');

    // A FIFO with no writer never reaches EOF, so a plain read would hang for ever. The
    // non-blocking open returns at once and the descriptor's `fstat` refuses it.
    let madeFifo = true;
    try {
      execFileSync('mkfifo', [path.join(repo, 'pipe')], { stdio: 'ignore' });
    } catch {
      madeFifo = false;
    }
    if (madeFifo) {
      const started = performance.now();
      const fifo = await readFileBounded(path.join(repo, 'pipe'), 1024);
      const elapsed = performance.now() - started;
      assert.equal(fifo.ok, false);
      assert.equal(fifo.code, 'not-regular');
      assert.ok(elapsed < 100, `a FIFO refusal must be immediate, took ${elapsed.toFixed(1)} ms`);

      // The workspace's own read refuses it the same way, at once.
      const workspace2 = makeWorkspace(repo);
      const startedRead = performance.now();
      const refused = await workspace2.read('pipe');
      const elapsedRead = performance.now() - startedRead;
      assert.equal(refused.isError, true);
      assert.equal(refused.content, 'Error: Read pipe: pipe is not a regular file');
      assert.ok(elapsedRead < 100, `read of a FIFO must return at once, took ${elapsedRead.toFixed(1)} ms`);
    }
  } finally {
    await cleanup();
  }
});
