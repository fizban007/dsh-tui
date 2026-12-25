import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { makeWorkspace } from './support/workspaces.mjs';

/**
 * A git-initialised repository plus an outside directory, both canonical (the workspace
 * canonicalizes its own root and the tests compare real paths, so a `/tmp` -> `/private/tmp`
 * mount cannot make an assertion flaky).
 */
async function makeFixture() {
  const repo = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'flare-grep-repo-')));
  const outside = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'flare-grep-out-')));
  execFileSync('git', ['init', '-q'], { cwd: repo, stdio: 'ignore' });
  await fs.mkdir(path.join(repo, '.git', 'hooks'), { recursive: true });
  await fs.writeFile(path.join(repo, '.git', 'hooks', 'pre-commit'), '#!/bin/sh\n');
  await fs.writeFile(path.join(outside, 'secret.txt'), 'needle in the outside world\n');
  return {
    repo,
    outside,
    async cleanup() {
      await fs.rm(repo, { recursive: true, force: true });
      await fs.rm(outside, { recursive: true, force: true });
    },
  };
}

/** Write `files` (map of repo-relative path -> contents) under `root`. */
async function writeFiles(root, files) {
  for (const [rel, content] of Object.entries(files)) {
    const target = path.join(root, rel);
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, content);
  }
}

/** Run `workspace.grep` against a fresh workspace for `repo`, disposing it afterwards. */
async function grepIn(repo, args, options = {}) {
  const workspace = makeWorkspace(repo, options.workspaceOptions);
  try {
    return await workspace.grep(args, options.grepOptions);
  } finally {
    await workspace.dispose();
  }
}

test('grep returns path:line:text matches in repository-path order', async () => {
  const { repo, cleanup } = await makeFixture();
  try {
    await writeFiles(repo, {
      'b.txt': 'nothing\nneedle in b\n',
      'a.txt': 'needle first\nneedle second\n',
      'dir/c.txt': 'needle in c\n',
    });
    const result = await grepIn(repo, { pattern: 'needle', path: '.' });
    assert.equal(result.isError, false);
    assert.equal(result.content, [
      'a.txt:1:needle first',
      'a.txt:2:needle second',
      'b.txt:2:needle in b',
      'dir/c.txt:1:needle in c',
    ].join('\n'));
    assert.equal(result.summary, 'needle (4 matches in 3 file(s))');
  } finally {
    await cleanup();
  }
});

test('a leading (?i) makes the search case-insensitive and invalid patterns are reported', async () => {
  const { repo, cleanup } = await makeFixture();
  try {
    await writeFiles(repo, { 'a.txt': 'Needle here\nNEEDLE there\nother\n' });
    const insensitive = await grepIn(repo, { pattern: '(?i)needle' });
    assert.equal(insensitive.isError, false);
    assert.equal(insensitive.content, 'a.txt:1:Needle here\na.txt:2:NEEDLE there');
    // Without the flag the same pattern does not match the capitalised lines.
    const sensitive = await grepIn(repo, { pattern: 'needle' });
    assert.equal(sensitive.content, 'no matches');
    assert.equal(sensitive.isError, false);

    const invalid = await grepIn(repo, { pattern: '(unclosed' });
    assert.equal(invalid.isError, true);
    assert.match(invalid.content, /^Error: grep: invalid regular expression: \(unclosed: /);
  } finally {
    await cleanup();
  }
});

test('path and glob narrow the search, and a leading ! excludes', async () => {
  const { repo, cleanup } = await makeFixture();
  try {
    await writeFiles(repo, {
      'src/app.ts': 'needle in app\n',
      'src/app.test.ts': 'needle in test\n',
      'src/nested/deep.ts': 'needle in deep\n',
      'docs/readme.md': 'needle in docs\n',
    });
    const scoped = await grepIn(repo, { pattern: 'needle', path: 'src' });
    assert.equal(scoped.content, [
      'src/app.test.ts:1:needle in test',
      'src/app.ts:1:needle in app',
      'src/nested/deep.ts:1:needle in deep',
    ].join('\n'));

    const globbed = await grepIn(repo, { pattern: 'needle', glob: ['*.ts', '!*.test.ts'] });
    assert.equal(globbed.content, [
      'src/app.ts:1:needle in app',
      'src/nested/deep.ts:1:needle in deep',
    ].join('\n'));

    const onlyTests = await grepIn(repo, { pattern: 'needle', path: 'src', glob: ['*.test.ts'] });
    assert.equal(onlyTests.content, 'src/app.test.ts:1:needle in test');

    const bad = await grepIn(repo, { pattern: 'needle', glob: ['[unclosed'] });
    assert.equal(bad.isError, true);
    assert.match(bad.content, /^Error: grep: invalid glob \[unclosed/);
  } finally {
    await cleanup();
  }
});

test('offset pages through matches and reports when it runs past the end', async () => {
  const { repo, cleanup } = await makeFixture();
  try {
    await writeFiles(repo, { 'a.txt': 'needle 1\nneedle 2\nneedle 3\nneedle 4\nneedle 5\n' });
    const first = await grepIn(repo, { pattern: 'needle', offset: 0, max_matches: 2 });
    assert.equal(first.content, 'a.txt:1:needle 1\na.txt:2:needle 2\n… stopped at 2 matches; narrow path/glob, raise max_matches, or set offset');
    assert.equal(first.summary, 'needle (2+ matches in 1 file(s))');

    const second = await grepIn(repo, { pattern: 'needle', offset: 2, max_matches: 2 });
    assert.equal(second.content, 'a.txt:3:needle 3\na.txt:4:needle 4\n… stopped at 2 matches; narrow path/glob, raise max_matches, or set offset');

    const pastEnd = await grepIn(repo, { pattern: 'needle', offset: 10 });
    assert.equal(pastEnd.isError, false);
    assert.equal(pastEnd.content, 'no matches at offset 10: the search found 5 match(es) before it');
    assert.equal(pastEnd.summary, 'needle (no matches at offset 10)');
  } finally {
    await cleanup();
  }
});

test('max_matches caps the result and clamps to 500', async () => {
  const { repo, cleanup } = await makeFixture();
  try {
    const lines = Array.from({ length: 8 }, (_value, index) => `needle ${index + 1}`).join('\n');
    await writeFiles(repo, { 'a.txt': `${lines}\n` });
    const capped = await grepIn(repo, { pattern: 'needle', max_matches: 3 });
    assert.equal(capped.isError, false);
    assert.equal(
      capped.content,
      'a.txt:1:needle 1\na.txt:2:needle 2\na.txt:3:needle 3\n… stopped at 3 matches; narrow path/glob, raise max_matches, or set offset',
    );
    assert.equal(capped.summary, 'needle (3+ matches in 1 file(s))');

    const unlimited = await grepIn(repo, { pattern: 'needle', max_matches: 500 });
    assert.equal(unlimited.content.split('\n').length, 8);
    assert.equal(unlimited.summary, 'needle (8 matches in 1 file(s))');
  } finally {
    await cleanup();
  }
});

test('an invalid max_matches or offset is rejected', async () => {
  const { repo, cleanup } = await makeFixture();
  try {
    await writeFiles(repo, { 'a.txt': 'needle\n' });
    const zero = await grepIn(repo, { pattern: 'needle', max_matches: 0 });
    assert.equal(zero.isError, true);
    assert.equal(zero.content, 'Error: grep: max_matches must be >= 1, got 0');
    const fractional = await grepIn(repo, { pattern: 'needle', max_matches: 1.5 });
    assert.equal(fractional.isError, true);
    assert.equal(fractional.content, 'Error: grep: max_matches must be >= 1, got 1.5');
    const negativeOffset = await grepIn(repo, { pattern: 'needle', offset: -1 });
    assert.equal(negativeOffset.isError, true);
    assert.equal(negativeOffset.content, 'Error: grep: offset must be >= 0, got -1');
    const emptyPattern = await grepIn(repo, { pattern: '' });
    assert.equal(emptyPattern.isError, true);
    assert.equal(emptyPattern.content, 'Error: grep: pattern must not be empty');
  } finally {
    await cleanup();
  }
});

test('the 32 KiB output cap holds and appends the byte footer', async () => {
  const { repo, cleanup } = await makeFixture();
  try {
    // 120 files whose matching line clips to 500 characters: ~60 KiB of would-be output.
    const files = {};
    for (let index = 0; index < 120; index += 1) {
      const name = `f${String(index).padStart(3, '0')}.txt`;
      files[name] = `needle ${'x'.repeat(600)}\n`;
    }
    await writeFiles(repo, files);
    const result = await grepIn(repo, { pattern: 'needle', max_matches: 500 });
    assert.equal(result.isError, false);
    assert.ok(result.content.endsWith('\n… stopped at 32768 bytes of output; narrow path/glob or set offset'));
    assert.ok(
      Buffer.byteLength(result.content, 'utf8') <= 32768,
      `output exceeded the 32 KiB cap: ${Buffer.byteLength(result.content, 'utf8')} bytes`,
    );
    assert.match(result.summary, /^needle \(\d+\+ matches in \d+ file\(s\)\)$/);
  } finally {
    await cleanup();
  }
});

test('a matched line is clipped to 500 characters and trailing whitespace is stripped', async () => {
  const { repo, cleanup } = await makeFixture();
  try {
    await writeFiles(repo, {
      'a.txt': `needle ${'y'.repeat(700)}   \n`,
    });
    const result = await grepIn(repo, { pattern: 'needle' });
    assert.equal(result.isError, false);
    const text = result.content.slice(result.content.indexOf(':', result.content.indexOf(':') + 1) + 1);
    assert.equal([...text].length, 500);
    assert.ok(text.startsWith('needle yyyy'));
    assert.ok(!text.endsWith(' '));
  } finally {
    await cleanup();
  }
});

test('binary (NUL-carrying) and hidden files are skipped', async () => {
  const { repo, cleanup } = await makeFixture();
  try {
    await writeFiles(repo, {
      'binary.bin': 'needle\0with a nul byte\n',
      '.hidden.txt': 'needle in a dotfile\n',
      '.hiddendir/inner.txt': 'needle in a hidden dir\n',
      'visible.txt': 'needle in the open\n',
    });
    const result = await grepIn(repo, { pattern: 'needle' });
    assert.equal(result.isError, false);
    assert.equal(result.content, 'visible.txt:1:needle in the open');
    assert.equal(result.summary, 'needle (1 matches in 1 file(s))');
  } finally {
    await cleanup();
  }
});

test('.gitignore and .ignore hide matching files', async () => {
  const { repo, cleanup } = await makeFixture();
  try {
    await writeFiles(repo, {
      '.gitignore': 'ignored.txt\n',
      '.ignore': 'skipped.txt\n',
      'ignored.txt': 'needle in a gitignored file\n',
      'skipped.txt': 'needle in an ignored file\n',
      'kept.txt': 'needle in a searched file\n',
    });
    const result = await grepIn(repo, { pattern: 'needle' });
    assert.equal(result.isError, false);
    assert.equal(result.content, 'kept.txt:1:needle in a searched file');
  } finally {
    await cleanup();
  }
});

test('grep searches the overlay view: edits and new files appear, whiteouts hide deleted files', async () => {
  const { repo, cleanup } = await makeFixture();
  const workspace = makeWorkspace(repo);
  try {
    await writeFiles(repo, {
      'edited.txt': 'needle in the original\n',
      'gone.txt': 'needle in a deleted file\n',
    });
    // Lower-layer content is visible before any change.
    const before = await workspace.grep({ pattern: 'needle' });
    assert.equal(before.content, 'edited.txt:1:needle in the original\ngone.txt:1:needle in a deleted file');

    await workspace.write('new.txt', 'needle in a brand new file\n');
    await workspace.edit('edited.txt', 'needle in the original', 'needle in the edited copy');
    // A whiteout marker in the upper layer hides `gone.txt`.
    await fs.writeFile(path.join(workspace.upper, '.wh.gone.txt'), '');

    const after = await workspace.grep({ pattern: 'needle' });
    assert.equal(after.isError, false);
    assert.equal(after.content, [
      'edited.txt:1:needle in the edited copy',
      'new.txt:1:needle in a brand new file',
    ].join('\n'));
    assert.equal(after.summary, 'needle (2 matches in 2 file(s))');
  } finally {
    await workspace.dispose();
    await cleanup();
  }
});

test('an aborted signal cancels the search, in both the entry and per-file paths', async () => {
  const { repo, cleanup } = await makeFixture();
  try {
    await writeFiles(repo, { 'a.txt': 'needle\n' });
    const preAborted = await grepIn(repo, { pattern: 'needle' }, { grepOptions: { signal: AbortSignal.abort() } });
    assert.equal(preAborted.isError, true);
    assert.equal(preAborted.content, 'Error: grep search cancelled');
    assert.equal(preAborted.summary, 'needle (cancelled)');

    // An abort that lands while the search is running also stops it.
    const controller = new AbortController();
    const workspace = makeWorkspace(repo);
    try {
      await writeFiles(repo, { 'big.txt': `${'needle line\n'.repeat(5_000)}` });
      const pending = workspace.grep({ pattern: 'needle', max_matches: 500 }, { signal: controller.signal });
      controller.abort();
      const cancelled = await pending;
      assert.equal(cancelled.isError, true);
      assert.equal(cancelled.content, 'Error: grep search cancelled');
    } finally {
      await workspace.dispose();
    }
  } finally {
    await cleanup();
  }
});

test('grep is callable in a read-only (scout/audit) workspace', async () => {
  const { repo, cleanup } = await makeFixture();
  try {
    await writeFiles(repo, { 'a.txt': 'needle in a read-only search\n' });
    const result = await grepIn(repo, { pattern: 'needle' }, { workspaceOptions: { readOnly: true } });
    assert.equal(result.isError, false);
    assert.equal(result.content, 'a.txt:1:needle in a read-only search');
    assert.equal(result.summary, 'needle (1 matches in 1 file(s))');
  } finally {
    await cleanup();
  }
});

test('a `..` escape and any .git path are refused, even with a positive glob', async () => {
  const { repo, cleanup } = await makeFixture();
  try {
    await writeFiles(repo, { 'a.txt': 'needle\n' });
    await fs.writeFile(path.join(repo, '.git', 'config'), 'needle in the git config\n');
    const escape = await grepIn(repo, { pattern: 'needle', path: '../outside' });
    assert.equal(escape.isError, true);
    assert.equal(
      escape.content,
      'Error: grep: path ../outside is outside the repository workspace or inside .git/; grep searches only repository files',
    );
    const absoluteEscape = await grepIn(repo, { pattern: 'needle', path: '/etc' });
    assert.equal(absoluteEscape.isError, true);
    assert.match(absoluteEscape.content, /is outside the repository workspace or inside \.git\//);

    for (const gitPath of ['.git', '.git/config', '.git/objects']) {
      const denied = await grepIn(repo, { pattern: 'needle', path: gitPath, glob: ['**/*'] });
      assert.equal(denied.isError, true, gitPath);
      assert.equal(
        denied.content,
        `Error: grep: path ${gitPath} is outside the repository workspace or inside .git/; grep searches only repository files`,
      );
      assert.ok(!denied.content.includes('needle in the git config'));
    }

    // A walk from the root never enters `.git` even when a positive glob matches everything.
    const rootWalk = await grepIn(repo, { pattern: 'needle', path: '.', glob: ['**/*'] });
    assert.equal(rootWalk.isError, false);
    assert.equal(rootWalk.content, 'a.txt:1:needle');
  } finally {
    await cleanup();
  }
});

test('symlinks escaping the repository are refused for an explicit dir and file, and never followed in walks', async () => {
  const { repo, outside, cleanup } = await makeFixture();
  try {
    await writeFiles(repo, { 'a.txt': 'needle inside\n' });
    await fs.symlink(outside, path.join(repo, 'ext'));
    await fs.symlink(path.join(outside, 'secret.txt'), path.join(repo, 'leak.txt'));

    const dir = await grepIn(repo, { pattern: 'needle', path: 'ext' });
    assert.equal(dir.isError, true);
    assert.equal(
      dir.content,
      'Error: grep: path ext cannot be searched: resolved symlink escapes repository workspace or enters .git/',
    );

    const file = await grepIn(repo, { pattern: 'needle', path: 'leak.txt' });
    assert.equal(file.isError, true);
    assert.equal(file.content, 'Error: grep: path leak.txt resolves outside the repository workspace');

    // A root walk skips both links: no outside content, and no failure.
    const walk = await grepIn(repo, { pattern: 'needle', path: '.' });
    assert.equal(walk.isError, false);
    assert.equal(walk.content, 'a.txt:1:needle inside');
    assert.ok(!walk.content.includes('outside world'));

    // A missing explicit target is reported, not silently empty.
    const missing = await grepIn(repo, { pattern: 'needle', path: 'nope.txt' });
    assert.equal(missing.isError, true);
    assert.equal(missing.content, 'Error: grep: path nope.txt does not exist inside the repository workspace');
  } finally {
    await cleanup();
  }
});

test('a repository core.fsmonitor never runs during grep', async () => {
  const { repo, outside, cleanup } = await makeFixture();
  try {
    const marker = path.join(outside, 'fsmonitor-ran');
    const hookScript = path.join(repo, 'fsmonitor.sh');
    await fs.writeFile(hookScript, `#!/bin/sh\ntouch '${marker}'\nexit 1\n`, { mode: 0o755 });
    execFileSync('git', ['config', 'core.fsmonitor', hookScript], { cwd: repo });
    await writeFiles(repo, {
      '.gitignore': 'ignored.txt\n',
      'ignored.txt': 'needle ignored\n',
      'kept.txt': 'needle kept\n',
    });

    // Control: an un-neutralised, index-aware `check-ignore` in this very repository *does*
    // run the configured command — so the assertion below is not vacuous.
    execFileSync('git', ['check-ignore', '-z', '--stdin'], {
      cwd: repo,
      input: 'ignored.txt\0',
      stdio: ['pipe', 'ignore', 'ignore'],
    });
    await fs.stat(marker);
    await fs.rm(marker);

    const result = await grepIn(repo, { pattern: 'needle', path: '.' });
    assert.equal(result.isError, false);
    assert.equal(result.content, 'kept.txt:1:needle kept');
    await assert.rejects(fs.stat(marker), 'core.fsmonitor must never execute');
  } finally {
    await cleanup();
  }
});

test('an explicit path the overlay deleted is missing, never read from the repository (RT-M1)', async () => {
  const { repo, cleanup } = await makeFixture();
  const workspace = makeWorkspace(repo);
  try {
    await writeFiles(repo, {
      'gone.txt': 'needle in a deleted file\n',
      'deleted-device.txt': 'needle behind a char-device whiteout\n',
      'deldir/old.txt': 'needle in a file under a recreated directory\n',
    });
    // Both files are readable before the overlay deletes them.
    assert.equal((await workspace.grep({ pattern: 'needle', path: 'gone.txt' })).isError, false);
    assert.equal((await workspace.grep({ pattern: 'needle', path: 'deleted-device.txt' })).isError, false);
    assert.equal((await workspace.grep({ pattern: 'needle', path: 'deldir/old.txt' })).isError, false);

    // 1. A `.wh.<name>` marker deletes the entry in the merged view.
    await fs.writeFile(path.join(workspace.upper, '.wh.gone.txt'), '');
    const marker = await workspace.grep({ pattern: 'needle', path: 'gone.txt' });
    assert.equal(marker.isError, true);
    assert.equal(marker.content, 'Error: grep: path gone.txt does not exist inside the repository workspace');

    // 2. An overlayfs char-device whiteout deletes the entry too (needs mknod privileges).
    let charDevice = true;
    try {
      execFileSync('mknod', [path.join(workspace.upper, 'deleted-device.txt'), 'c', '0', '0'], { stdio: 'ignore' });
    } catch {
      charDevice = false;
    }
    if (charDevice) {
      const device = await workspace.grep({ pattern: 'needle', path: 'deleted-device.txt' });
      assert.equal(device.isError, true);
      assert.equal(device.content, 'Error: grep: path deleted-device.txt does not exist inside the repository workspace');
    }

    // 3. `rm -rf deldir && mkdir deldir` in an overlayfs leaves the recreated upper directory
    //    opaque (`.wh..wh..opq`): every lower entry beneath it is gone, an upper file remains.
    await fs.mkdir(path.join(workspace.upper, 'deldir'), { recursive: true });
    await fs.writeFile(path.join(workspace.upper, 'deldir', '.wh..wh..opq'), '');
    await fs.writeFile(path.join(workspace.upper, 'deldir', 'fresh.txt'), 'needle in a recreated directory\n');
    const opaqueLeaf = await workspace.grep({ pattern: 'needle', path: 'deldir/old.txt' });
    assert.equal(opaqueLeaf.isError, true);
    assert.equal(opaqueLeaf.content, 'Error: grep: path deldir/old.txt does not exist inside the repository workspace');
    const opaqueDir = await workspace.grep({ pattern: 'needle', path: 'deldir' });
    assert.equal(opaqueDir.isError, false);
    assert.equal(opaqueDir.content, 'deldir/fresh.txt:1:needle in a recreated directory');

    // Control: an upper-recreated file is still searchable through its explicit path.
    const fresh = await workspace.grep({ pattern: 'needle', path: 'deldir/fresh.txt' });
    assert.equal(fresh.isError, false);
    assert.equal(fresh.content, 'deldir/fresh.txt:1:needle in a recreated directory');
  } finally {
    await workspace.dispose();
    await cleanup();
  }
});

test('a trailing newline does not add a phantom empty last line (RT-L1)', async () => {
  const { repo, cleanup } = await makeFixture();
  try {
    await writeFiles(repo, { 'upper.txt': 'MODIFIED_UPPER\n', 'two.txt': 'one\n\ntwo\n' });
    // `^$` matches an empty line, and `MODIFIED_UPPER\n` has none: without the fix the
    // split left a phantom `''` element that reported a match on the nonexistent line 2.
    const empty = await grepIn(repo, { pattern: '^$', path: 'upper.txt' });
    assert.equal(empty.isError, false);
    assert.equal(empty.content, 'no matches');
    assert.equal(empty.summary, '^$ (no matches)');

    // A real blank line in the middle is still reported, at its true 1-based line number.
    const middle = await grepIn(repo, { pattern: '^$', path: 'two.txt' });
    assert.equal(middle.content, 'two.txt:2:');
  } finally {
    await cleanup();
  }
});

test('chained leading inline flag groups compile instead of failing (RT-L2)', async () => {
  const { repo, cleanup } = await makeFixture();
  try {
    await writeFiles(repo, { 'a.txt': 'modified\nModified in prose\nunchanged\n' });
    const chained = await grepIn(repo, { pattern: '(?i)(?m)^modified', path: '.' });
    assert.equal(chained.isError, false);
    assert.equal(chained.content, 'a.txt:1:modified\na.txt:2:Modified in prose');
    // A single leading group and a three-group chain behave the same way.
    const single = await grepIn(repo, { pattern: '(?i)^modified', path: '.' });
    assert.equal(single.content, 'a.txt:1:modified\na.txt:2:Modified in prose');
    const triple = await grepIn(repo, { pattern: '(?i)(?m)(?s)^MODIFIED', path: '.' });
    assert.equal(triple.isError, false);
    assert.equal(triple.content, 'a.txt:1:modified\na.txt:2:Modified in prose');
  } finally {
    await cleanup();
  }
});

test('a non-git directory still honours .gitignore and always-ignored directory names (RT-M2)', async () => {
  // No `git init`: this is a plain directory, so `git check-ignore` cannot answer at all
  // and the walk itself is the only thing standing between the search and the ignored tree.
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'flare-grep-plain-')));
  try {
    assert.throws(
      () => execFileSync('git', ['rev-parse', '--is-inside-work-tree'], { cwd: root, stdio: 'ignore' }),
      'the fixture directory must not be inside a git work tree',
    );
    await writeFiles(root, {
      '.gitignore': 'build/\n*.log\n',
      'src/app.ts': 'needle in src\n',
      'build/out.js': 'needle in build output\n',
      'nested/build/out.js': 'needle in a nested build output\n',
      'debug.log': 'needle in a log file\n',
      // No ignore file mentions these: `ALWAYS_IGNORED_DIRS` prunes them on its own.
      'node_modules/pkg/index.js': 'needle in a dependency\n',
      'target/debug/out.txt': 'needle in target output\n',
    });

    const result = await grepIn(root, { pattern: 'needle' });
    assert.equal(result.isError, false);
    assert.equal(result.content, 'src/app.ts:1:needle in src');
    assert.equal(result.summary, 'needle (1 matches in 1 file(s))');
    // The ignored subtrees really do hold matching content, so the pruning is what removed
    // them rather than an absent match.
    const everything = await grepIn(root, { pattern: 'needle', path: 'node_modules' });
    assert.equal(everything.content, 'node_modules/pkg/index.js:1:needle in a dependency');
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('an upper .gitignore negation un-ignores a file the repository ignores (RT-M2)', async () => {
  const { repo, cleanup } = await makeFixture();
  const workspace = makeWorkspace(repo);
  try {
    await writeFiles(repo, {
      '.gitignore': '*.log\n',
      'ignored.log': 'needle in the log file\n',
      'kept.txt': 'needle in a kept file\n',
    });
    // Control: git itself ignores the log file, so the ignore query would hide it if the
    // overlay's negation never reached the walk.
    assert.doesNotThrow(
      () => execFileSync('git', ['check-ignore', '--no-index', 'ignored.log'], { cwd: repo, stdio: 'ignore' }),
      'the repository .gitignore must ignore ignored.log',
    );
    const before = await workspace.grep({ pattern: 'needle' });
    assert.equal(before.content, 'kept.txt:1:needle in a kept file');

    // The overlay rewrites `.gitignore` to un-ignore the log file: the upper copy shadows
    // the repository's own one, and git (which cannot see the overlay) must not re-hide it.
    await workspace.write('.gitignore', '!ignored.log\n');
    const after = await workspace.grep({ pattern: 'needle' });
    assert.equal(after.isError, false);
    assert.equal(after.content, [
      'ignored.log:1:needle in the log file',
      'kept.txt:1:needle in a kept file',
    ].join('\n'));
    assert.equal(after.summary, 'needle (2 matches in 2 file(s))');
    // The repository's own file is untouched: only the overlay changed.
    assert.equal(await fs.readFile(path.join(repo, '.gitignore'), 'utf8'), '*.log\n');
  } finally {
    await workspace.dispose();
    await cleanup();
  }
});
