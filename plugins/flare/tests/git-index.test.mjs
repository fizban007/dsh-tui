import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { parseGitIndexSemantics, semanticGitIndexesEqual } from '../src/git-index.js';

async function tempDir(prefix) {
  return await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), prefix)));
}

const git = (cwd, args, env = {}) => execFileSync(
  'git',
  ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args],
  { cwd, encoding: 'utf8', env: { ...process.env, ...env } },
);

/** Recompute the trailing DIRC checksum for `format` over `buf` minus its checksum. */
function rehash(buf, format = 'sha1') {
  const hashBytes = format === 'sha256' ? 32 : 20;
  const body = buf.subarray(0, buf.length - hashBytes);
  return Buffer.concat([body, createHash(format).update(body).digest()]);
}

/** Append a well-formed index extension (no-op cache or semantic) and fix the checksum. */
function appendExtension(buf, signature, payload, format = 'sha1') {
  const hashBytes = format === 'sha256' ? 32 : 20;
  const body = buf.subarray(0, buf.length - hashBytes);
  const header = Buffer.alloc(8);
  header.write(signature, 0, 4, 'latin1');
  header.writeUInt32BE(payload.length, 4);
  const withExtension = Buffer.concat([body, header, payload]);
  return Buffer.concat([withExtension, createHash(format).update(withExtension).digest()]);
}

/** Rewrite every stat-cache field of the entry at `entryOffset` and fix the checksum. */
function mutateStatCache(buf, entryOffset, format = 'sha1') {
  const copy = Buffer.from(buf);
  copy.writeUInt32BE(0x11111111, entryOffset + 0); // ctime s
  copy.writeUInt32BE(0x22222222, entryOffset + 4); // ctime ns
  copy.writeUInt32BE(0x33333333, entryOffset + 8); // mtime s
  copy.writeUInt32BE(0x44444444, entryOffset + 12); // mtime ns
  copy.writeUInt32BE(0x55, entryOffset + 16); // dev
  copy.writeUInt32BE(0x66, entryOffset + 20); // ino
  copy.writeUInt32BE(0x77, entryOffset + 28); // uid
  copy.writeUInt32BE(0x88, entryOffset + 32); // gid
  copy.writeUInt32BE(0x99, entryOffset + 36); // size
  return rehash(copy, format);
}

async function initRepo(repo, { format = 'sha1', files = { 'a.txt': 'base\n', 'b.txt': 'base b\n' } } = {}) {
  await fs.mkdir(repo, { recursive: true });
  for (const [rel, content] of Object.entries(files)) {
    const target = path.join(repo, rel);
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, content);
  }
  git(repo, ['init', '-q', '-b', 'main', ...(format === 'sha256' ? ['--object-format=sha256'] : [])]);
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-qm', 'init']);
  return repo;
}

const indexOf = async (repo) => await fs.readFile(path.join(repo, '.git', 'index'));

test('parses real DIRC v2/v3/v4 indexes for SHA-1 and SHA-256 and ignores stat-only differences', async () => {
  const tmp = await tempDir('flare-git-index-formats-');
  try {
    for (const format of ['sha1', 'sha256']) {
      const repo = path.join(tmp, format);
      await initRepo(repo, {
        format,
        files: {
          'dir/alpha.txt': 'a\n',
          'dir/alphabet.txt': 'b\n',
          'z.txt': 'c\n',
        },
      });
      for (const version of [2, 3, 4]) {
        // Git writes DIRC v2 unless an extended flag (skip-worktree) requires v3+, so
        // generate a real v3/v4 index with skip-worktree set on one entry.
        if (version === 2) git(repo, ['update-index', '--index-version', '2']);
        else git(repo, ['update-index', '--index-version', String(version), '--skip-worktree', 'dir/alpha.txt']);
        const base = await indexOf(repo);
        const parsed = parseGitIndexSemantics(base);
        assert.equal(parsed.ok, true, `${format} v${version}: ${parsed.ok ? '' : parsed.reason}`);
        assert.equal(parsed.version, version);
        assert.equal(parsed.objectFormat, format);
        assert.deepEqual(
          parsed.entries.map(entry => entry.path.toString('utf8')),
          ['dir/alpha.txt', 'dir/alphabet.txt', 'z.txt'],
        );
        const oidBytes = format === 'sha256' ? 32 : 20;
        for (const entry of parsed.entries) {
          assert.equal(entry.oid.length, oidBytes);
          assert.equal(entry.stage, 0);
          assert.equal(entry.assumeUnchanged, false);
          assert.equal(entry.intentToAdd, false);
          assert.equal(entry.skipWorktree, version !== 2 && entry.path.toString('utf8') === 'dir/alpha.txt');
        }
        assert.equal(parseGitIndexSemantics(base, { objectFormat: format }).ok, true);

        const statChanged = mutateStatCache(base, 12, format);
        assert.deepEqual(semanticGitIndexesEqual(base, statChanged), { equal: true },
          `${format} v${version} stat-only change must compare equal`);
        assert.deepEqual(semanticGitIndexesEqual(base, statChanged, { objectFormat: format }), { equal: true });
        // Byte-identical malformed/valid buffers use the documented fast path.
        assert.deepEqual(semanticGitIndexesEqual(base, Buffer.from(base)), { equal: true });

        const wrongFormat = format === 'sha1' ? 'sha256' : 'sha1';
        const wrong = semanticGitIndexesEqual(base, statChanged, { objectFormat: wrongFormat });
        assert.equal(wrong.equal, false, `${format} v${version} wrong explicit format must fail closed`);
      }
    }
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test('ignores volatile cache extensions and compares REUC resolve-undo payloads', async () => {
  const tmp = await tempDir('flare-git-index-extensions-');
  try {
    const repo = path.join(tmp, 'repo');
    await initRepo(repo);
    const base = await indexOf(repo);
    assert.equal(semanticGitIndexesEqual(base, base).equal, true);

    for (const signature of ['TREE', 'UNTR', 'FSMN', 'EOIE', 'IEOT', 'sdir']) {
      const changed = appendExtension(base, signature, Buffer.from(`cache-${signature}`), 'sha1');
      assert.deepEqual(semanticGitIndexesEqual(base, changed), { equal: true },
        `${signature} is a volatile cache extension`);
    }

    const undoA = appendExtension(base, 'REUC', Buffer.from('resolve-undo-a'), 'sha1');
    const undoB = appendExtension(base, 'REUC', Buffer.from('resolve-undo-b'), 'sha1');
    const undoASame = appendExtension(base, 'REUC', Buffer.from('resolve-undo-a'), 'sha1');
    assert.deepEqual(semanticGitIndexesEqual(base, undoA), {
      equal: false, reason: 'resolve-undo-differs',
    });
    assert.deepEqual(semanticGitIndexesEqual(undoA, undoB), {
      equal: false, reason: 'resolve-undo-differs',
    });
    assert.deepEqual(semanticGitIndexesEqual(undoA, undoASame), { equal: true });

    // A real merge-resolved index carries REUC; compare it to a clean index with the same
    // staged entry set but no resolve-undo state.
    const conflicted = path.join(tmp, 'conflicted');
    await initRepo(conflicted, { files: { 'a.txt': 'base\n' } });
    git(conflicted, ['checkout', '-qb', 'side']);
    await fs.writeFile(path.join(conflicted, 'a.txt'), 'side\n');
    git(conflicted, ['commit', '-qam', 'side']);
    git(conflicted, ['checkout', '-q', 'main']);
    await fs.writeFile(path.join(conflicted, 'a.txt'), 'main\n');
    git(conflicted, ['commit', '-qam', 'main']);
    try { git(conflicted, ['merge', 'side']); } catch { /* expected conflict */ }
    await fs.writeFile(path.join(conflicted, 'a.txt'), 'resolved\n');
    git(conflicted, ['add', 'a.txt']);

    const resolvedIndex = await indexOf(conflicted);
    const parsedResolved = parseGitIndexSemantics(resolvedIndex);
    assert.equal(parsedResolved.ok, true);
    assert.ok(parsedResolved.resolveUndo.length > 0, 'resolved conflict index has REUC data');

    const clean = path.join(tmp, 'clean');
    await initRepo(clean, { files: { 'a.txt': 'resolved\n' } });
    const cleanIndex = await indexOf(clean);
    assert.deepEqual(semanticGitIndexesEqual(resolvedIndex, cleanIndex), {
      equal: false, reason: 'resolve-undo-differs',
    });
    const stripped = resolvedIndex;
    assert.equal(parseGitIndexSemantics(stripped).ok, true);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test('parses v4 multi-byte prefix-compressed paths accurately', async () => {
  const tmp = await tempDir('flare-git-index-v4-prefix-');
  try {
    const repo = path.join(tmp, 'repo');
    const prefix = 'a'.repeat(200);
    await initRepo(repo, {
      files: {
        [`${prefix}/file000.txt`]: '0\n',
        [`${prefix}/file001.txt`]: '1\n',
        'zzz.txt': 'z\n',
      },
    });
    git(repo, ['update-index', '--index-version', '4']);
    const base = await indexOf(repo);
    const parsed = parseGitIndexSemantics(base);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.version, 4);
    assert.deepEqual(
      parsed.entries.map(entry => entry.path.toString('utf8')),
      [`${prefix}/file000.txt`, `${prefix}/file001.txt`, 'zzz.txt'],
    );
    assert.deepEqual(semanticGitIndexesEqual(base, mutateStatCache(base, 12, 'sha1')), { equal: true });
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test('reports semantic differences for content, mode, path, stage and index flags', async () => {
  const tmp = await tempDir('flare-git-index-semantics-');
  try {
    const repo = path.join(tmp, 'repo');
    await initRepo(repo, { files: { 'a.txt': 'a1\n', 'b.txt': 'b1\n' } });
    const baseline = await indexOf(repo);
    const parsedBaseline = parseGitIndexSemantics(baseline);
    assert.equal(parsedBaseline.ok, true);
    const entryFor = (parsed, name, stage = 0) => parsed.entries.find(
      entry => entry.path.toString('utf8') === name && entry.stage === stage,
    );

    // Modified blob OID.
    await fs.writeFile(path.join(repo, 'a.txt'), 'a2\n');
    git(repo, ['add', 'a.txt']);
    const oidChanged = await indexOf(repo);
    const parsedOid = parseGitIndexSemantics(oidChanged);
    assert.equal(parsedOid.ok, true);
    assert.notDeepEqual(entryFor(parsedOid, 'a.txt').oid, entryFor(parsedBaseline, 'a.txt').oid);
    assert.deepEqual(semanticGitIndexesEqual(baseline, oidChanged), {
      equal: false, reason: 'entries-differ',
    });

    // Mode change.
    git(repo, ['reset', '-q', '--hard', 'HEAD']);
    const modeBase = await indexOf(repo);
    git(repo, ['update-index', '--chmod=+x', 'a.txt']);
    const modeChanged = await indexOf(repo);
    const parsedMode = parseGitIndexSemantics(modeChanged);
    assert.equal(parsedMode.ok, true);
    assert.equal(entryFor(parsedMode, 'a.txt').mode, 0o100755);
    assert.deepEqual(semanticGitIndexesEqual(modeBase, modeChanged), {
      equal: false, reason: 'entries-differ',
    });
    git(repo, ['update-index', '--chmod=-x', 'a.txt']);
    assert.deepEqual(semanticGitIndexesEqual(modeBase, await indexOf(repo)), { equal: true });

    // Skip-worktree flag.
    const flagBase = await indexOf(repo);
    git(repo, ['update-index', '--skip-worktree', 'a.txt']);
    const skipIndex = await indexOf(repo);
    const parsedSkip = parseGitIndexSemantics(skipIndex);
    assert.equal(parsedSkip.ok, true);
    assert.equal(entryFor(parsedSkip, 'a.txt').skipWorktree, true);
    assert.deepEqual(semanticGitIndexesEqual(flagBase, skipIndex), {
      equal: false, reason: 'entries-differ',
    });
    git(repo, ['update-index', '--no-skip-worktree', 'a.txt']);
    assert.deepEqual(semanticGitIndexesEqual(flagBase, await indexOf(repo)), { equal: true });

    // Assume-unchanged flag.
    git(repo, ['update-index', '--assume-unchanged', 'a.txt']);
    const assumeIndex = await indexOf(repo);
    const parsedAssume = parseGitIndexSemantics(assumeIndex);
    assert.equal(parsedAssume.ok, true);
    assert.equal(entryFor(parsedAssume, 'a.txt').assumeUnchanged, true);
    assert.deepEqual(semanticGitIndexesEqual(flagBase, assumeIndex), {
      equal: false, reason: 'entries-differ',
    });
    git(repo, ['update-index', '--no-assume-unchanged', 'a.txt']);
    assert.deepEqual(semanticGitIndexesEqual(flagBase, await indexOf(repo)), { equal: true });

    // Intent-to-add flag.
    await fs.writeFile(path.join(repo, 'new.txt'), 'new\n');
    git(repo, ['add', '-N', 'new.txt']);
    const intentIndex = await indexOf(repo);
    const parsedIntent = parseGitIndexSemantics(intentIndex);
    assert.equal(parsedIntent.ok, true);
    assert.equal(entryFor(parsedIntent, 'new.txt').intentToAdd, true);
    assert.deepEqual(semanticGitIndexesEqual(flagBase, intentIndex), {
      equal: false, reason: 'entries-differ',
    });
    git(repo, ['reset', '-q', '--hard', 'HEAD']);
    await fs.rm(path.join(repo, 'new.txt'), { force: true });

    // Add, delete and rename change the path set.
    const pathBase = await indexOf(repo);
    await fs.writeFile(path.join(repo, 'c.txt'), 'c\n');
    git(repo, ['add', 'c.txt']);
    assert.deepEqual(semanticGitIndexesEqual(pathBase, await indexOf(repo)), {
      equal: false, reason: 'entries-differ',
    });
    git(repo, ['rm', '-q', '--cached', 'c.txt']);
    assert.deepEqual(semanticGitIndexesEqual(pathBase, await indexOf(repo)), { equal: true });
    await fs.rm(path.join(repo, 'c.txt'), { force: true });
    git(repo, ['mv', 'a.txt', 'renamed.txt']);
    const renamed = await indexOf(repo);
    const parsedRenamed = parseGitIndexSemantics(renamed);
    assert.equal(parsedRenamed.ok, true);
    assert.ok(parsedRenamed.entries.some(entry => entry.path.toString('utf8') === 'renamed.txt'));
    assert.deepEqual(semanticGitIndexesEqual(pathBase, renamed), {
      equal: false, reason: 'entries-differ',
    });

    // Unmerged stages 1/2/3.
    const mergeRepo = path.join(tmp, 'merge');
    await initRepo(mergeRepo, { files: { 'a.txt': 'line1\n' } });
    const beforeMerge = await indexOf(mergeRepo);
    git(mergeRepo, ['checkout', '-qb', 'side']);
    await fs.writeFile(path.join(mergeRepo, 'a.txt'), 'side\n');
    git(mergeRepo, ['commit', '-qam', 'side']);
    git(mergeRepo, ['checkout', '-q', 'main']);
    await fs.writeFile(path.join(mergeRepo, 'a.txt'), 'main\n');
    git(mergeRepo, ['commit', '-qam', 'main']);
    try { git(mergeRepo, ['merge', 'side']); } catch { /* expected conflict */ }
    const unmergedIndex = await indexOf(mergeRepo);
    const parsedUnmerged = parseGitIndexSemantics(unmergedIndex);
    assert.equal(parsedUnmerged.ok, true);
    assert.deepEqual(
      parsedUnmerged.entries.filter(entry => entry.path.toString('utf8') === 'a.txt').map(entry => entry.stage),
      [1, 2, 3],
    );
    assert.deepEqual(semanticGitIndexesEqual(beforeMerge, unmergedIndex), {
      equal: false, reason: 'entries-differ',
    });
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test('fails closed on malformed, bad-checksum, unknown-extension and split indexes', async () => {
  const tmp = await tempDir('flare-git-index-fail-closed-');
  try {
    const repo = path.join(tmp, 'repo');
    await initRepo(repo);
    const base = await indexOf(repo);
    assert.equal(parseGitIndexSemantics(base).ok, true);

    const assertFails = (buf, pattern, label) => {
      const parsed = parseGitIndexSemantics(buf);
      assert.equal(parsed.ok, false, `${label}: parse must fail closed`);
      assert.match(parsed.reason, pattern, label);
      const compared = semanticGitIndexesEqual(base, buf);
      assert.equal(compared.equal, false, `${label}: semantic compare must not equal`);
      assert.match(compared.reason, pattern, label);
    };

    assertFails(base.subarray(0, base.length - 3), /checksum|truncated/, 'truncated buffer');

    const badMagic = Buffer.from(base);
    badMagic.write('NOPE', 0, 4, 'latin1');
    assertFails(rehash(badMagic, 'sha1'), /^bad-magic$/, 'bad magic');

    const badVersion = Buffer.from(base);
    badVersion.writeUInt32BE(5, 4);
    assertFails(rehash(badVersion, 'sha1'), /^unsupported-version$/, 'unsupported version');

    const badChecksum = Buffer.from(base);
    badChecksum[badChecksum.length - 1] ^= 0xff;
    assertFails(badChecksum, /^bad-checksum$/, 'bad checksum');

    assertFails(
      appendExtension(base, 'ZZZZ', Buffer.from('future-semantic'), 'sha1'),
      /^unknown-extension:ZZZZ$/,
      'unknown extension',
    );
    assertFails(
      appendExtension(base, 'link', Buffer.from('sharedindex.deadbeef'), 'sha1'),
      /^split-index$/,
      'split-index link extension',
    );

    // A real split index is rejected too (its internal shared-index representation is not
    // parsed here; treating it as changed is fail-closed).
    const splitRepo = path.join(tmp, 'split');
    await initRepo(splitRepo);
    git(splitRepo, ['update-index', '--split-index']);
    const splitIndex = await indexOf(splitRepo);
    const parsedSplit = parseGitIndexSemantics(splitIndex);
    assert.equal(parsedSplit.ok, false, 'real split index fails closed');
    assert.equal(parsedSplit.reason, 'split-index');
    assert.equal(semanticGitIndexesEqual(await indexOf(repo), splitIndex).equal, false);

    const invalidInput = semanticGitIndexesEqual(null, base);
    assert.deepEqual(invalidInput, { equal: false, reason: 'invalid-input' });
    assert.equal(parseGitIndexSemantics('not a buffer').ok, false);
    assert.equal(parseGitIndexSemantics(base, { objectFormat: 'sha512' }).ok, false);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});
