import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { GREP_MAX_FILE_BYTES, GREP_SEARCH_TIMEOUT_MS, grepWorkerStats } from '../src/workspaces.js';
import { makeWorkspace } from './support/workspaces.mjs';

/**
 * Wall-clock budgets: a shared CI runner (few vCPUs, many parallel test files) adds scheduling
 * noise that trips a tight millisecond budget with no regression behind it, so `CI=true`/`CI=1`
 * widens only the wall-clock ceiling. Each budget sits orders of magnitude below the cost of
 * the behaviour it guards (a backtracking matcher took ~19 s, a regex-trim line ~3.9 s).
 */
const CI_RUN = process.env.CI === 'true' || process.env.CI === '1';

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

test('globs keep their `**`, `?`, class, brace and negation semantics (M2)', async () => {
  const { repo, cleanup } = await makeFixture();
  try {
    await writeFiles(repo, {
      'src/a.ts': 'needle in a\n',
      'src/nested/b.ts': 'needle in b\n',
      'lib/c.ts': 'needle in c\n',
      'src/d.md': 'needle in d\n',
      'src/x1.ts': 'needle in x1\n',
      'src/xy.ts': 'needle in xy\n',
    });
    const found = async (glob) => {
      const result = await grepIn(repo, { pattern: 'needle', glob });
      assert.equal(result.isError, false, JSON.stringify(glob));
      if (result.content === 'no matches') return [];
      return result.content.split('\n').map(line => line.split(':')[0]).sort();
    };

    // `**/` crosses directories, `*` inside a path segment does not.
    assert.deepEqual(await found(['**/*.ts']), ['lib/c.ts', 'src/a.ts', 'src/nested/b.ts', 'src/x1.ts', 'src/xy.ts']);
    assert.deepEqual(await found(['src/*.ts']), ['src/a.ts', 'src/x1.ts', 'src/xy.ts']);
    assert.deepEqual(await found(['src/**/*.ts']), ['src/a.ts', 'src/nested/b.ts', 'src/x1.ts', 'src/xy.ts']);
    // `?` is exactly one non-`/` character; `[...]` classes take ranges and `!` negation.
    assert.deepEqual(await found(['src/?.ts']), ['src/a.ts']);
    assert.deepEqual(await found(['src/x[0-9].ts']), ['src/x1.ts']);
    assert.deepEqual(await found(['src/x[!0-9].ts']), ['src/xy.ts']);
    // `{a,b}` alternation, ANDed with the include/exclude rules around it.
    assert.deepEqual(await found(['{lib,src}/*.ts']), ['lib/c.ts', 'src/a.ts', 'src/x1.ts', 'src/xy.ts']);
    assert.deepEqual(await found(['**/*', '!**/*.md']), ['lib/c.ts', 'src/a.ts', 'src/nested/b.ts', 'src/x1.ts', 'src/xy.ts']);
    // A literal-only pattern is matched as written, not as a prefix.
    assert.deepEqual(await found(['src/a.ts']), ['src/a.ts']);
    assert.deepEqual(await found(['src/a.t']), []);
    // Malformed patterns are still refused as invalid globs.
    const bad = await grepIn(repo, { pattern: 'needle', glob: ['{src,lib'] });
    assert.equal(bad.isError, true);
    assert.match(bad.content, /^Error: grep: invalid glob \{src,lib/);
  } finally {
    await cleanup();
  }
});

test('a pathological glob and ignore rule answer in milliseconds, not by backtracking (M2)', async () => {
  const { repo, cleanup } = await makeFixture();
  try {
    // The classic backtracking trap: ten `*a` runs against forty `a` characters. A regex
    // translator re-scanned that exponentially (~19 s); the NFA matcher answers at once.
    const name = 'a'.repeat(40);
    await writeFiles(repo, { [name]: 'needle here\n' });
    const nonMatching = '*a*a*a*a*a*a*a*a*a*a*b';
    const matching = '*a*a*a*a*a*a*a*a*a*a*a';
    // Warm-up: workspace setup and the batched `git check-ignore` are part of every call.
    assert.equal((await grepIn(repo, { pattern: 'needle' })).content, `${name}:1:needle here`);

    /** The fastest of two runs, so one slow straggler in a loaded sandbox cannot fail it. */
    const fastest = async (run) => {
      let best = Number.POSITIVE_INFINITY;
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const started = performance.now();
        const result = await run();
        best = Math.min(best, performance.now() - started);
        assert.equal(result.isError, false);
      }
      return best;
    };

    // Each `grepIn` call now also spawns and terminates its own regex worker thread (M3, ~10–30
    // ms of thread startup), so the budget is milliseconds-with-a-thread rather than the ~19 s
    // a backtracking matcher needed — a margin of several hundred times either way.
    const MILLISECOND_BUDGET_MS = CI_RUN ? 500 : 250;

    // As a `glob` argument: no match (the pattern ends in `b`), in milliseconds.
    const globResult = await grepIn(repo, { pattern: 'needle', glob: [nonMatching] });
    assert.equal(globResult.content, 'no matches');
    const globMs = await fastest(() => grepIn(repo, { pattern: 'needle', glob: [nonMatching] }));
    assert.ok(globMs < MILLISECOND_BUDGET_MS, `pathological glob took ${globMs.toFixed(1)} ms`);

    // As an `.ignore` rule the same backtracking shape is evaluated against the 40-`a` name
    // on every walk, and still answers in milliseconds without hiding the file.
    await writeFiles(repo, { '.ignore': `${nonMatching}\n` });
    const ignoreResult = await grepIn(repo, { pattern: 'needle' });
    assert.equal(ignoreResult.content, `${name}:1:needle here`, 'a non-matching rule leaves the file visible');
    const ignoreMs = await fastest(() => grepIn(repo, { pattern: 'needle' }));
    assert.ok(ignoreMs < MILLISECOND_BUDGET_MS, `pathological .ignore rule took ${ignoreMs.toFixed(1)} ms`);

    // A `.gitignore` rule that does match the same 40-`a` name prunes it, just as fast.
    await writeFiles(repo, { '.gitignore': `${matching}\n`, '.ignore': '' });
    const prunedResult = await grepIn(repo, { pattern: 'needle' });
    assert.equal(prunedResult.content, 'no matches');
    const pruneMs = await fastest(() => grepIn(repo, { pattern: 'needle' }));
    assert.ok(pruneMs < MILLISECOND_BUDGET_MS, `pathological .gitignore rule took ${pruneMs.toFixed(1)} ms`);
  } finally {
    await cleanup();
  }
});

test('a catastrophic pattern is matched in a worker thread, so an abort kills it at once (M3)', async () => {
  const { repo, cleanup } = await makeFixture();
  try {
    // `(a+)+$` against a run of `a`s followed by `!` backtracks exponentially in V8. The
    // control measures the same shape in-thread on a short run: the cost roughly doubles per
    // extra `a` (measured here: 24 chars ~0.1 s, 26 ~0.45 s, 30 ~7 s), so a synchronous test
    // of the 30-character line below would block the event loop for seconds and could not be
    // interrupted. Matching runs in a worker thread now, so aborting ends it in milliseconds.
    const inlineStart = performance.now();
    assert.equal(/(a+)+$/.test(`${'a'.repeat(24)}!`), false);
    const inlineMs = performance.now() - inlineStart;
    assert.ok(inlineMs > 30, `the control pattern must really be expensive in-thread (${inlineMs.toFixed(1)} ms)`);

    await writeFiles(repo, { 'redos.txt': `${'a'.repeat(30)}!\n`, 'ok.txt': 'needle\n' });
    const workspace = makeWorkspace(repo);
    const controller = new AbortController();
    let ticks = 0;
    // A 10 ms ticker proves the host event loop stays free while the catastrophic regex runs:
    // an in-thread match would starve it completely until the abort's timer could not even fire.
    const ticker = setInterval(() => { ticks += 1; }, 10);
    try {
      const abortTimer = setTimeout(() => controller.abort(), 150);
      const started = performance.now();
      const result = await workspace.grep(
        { pattern: '(a+)+$', path: 'redos.txt' },
        { signal: controller.signal },
      );
      const elapsed = performance.now() - started;
      clearTimeout(abortTimer);
      assert.equal(result.isError, true);
      assert.equal(result.content, 'Error: grep search cancelled');
      assert.equal(result.summary, '(a+)+$ (cancelled)');
      assert.ok(elapsed < 600, `an abort must kill the regex worker at once, took ${elapsed.toFixed(1)} ms`);
      assert.ok(ticks >= 3, `the event loop must stay responsive during the search, saw ${ticks} ticks`);
      // The worker thread was terminated: nothing outlives the search.
      assert.equal(grepWorkerStats().alive, 0, 'no grep worker thread survives a cancelled search');
    } finally {
      clearInterval(ticker);
      await workspace.dispose();
    }
  } finally {
    await cleanup();
  }
});

test('a search past its deadline fails cleanly and terminates the worker (M3)', async () => {
  const { repo, cleanup } = await makeFixture();
  try {
    assert.equal(GREP_SEARCH_TIMEOUT_MS, 15_000, 'the default per-search deadline is 15 s');
    await writeFiles(repo, { 'redos.txt': `${'a'.repeat(30)}!\n` });
    const workspace = makeWorkspace(repo);
    try {
      const before = grepWorkerStats();
      const started = performance.now();
      const timedOut = await workspace.grep(
        { pattern: '(a+)+$', path: 'redos.txt' },
        { timeoutMs: 200 },
      );
      const elapsed = performance.now() - started;
      assert.equal(timedOut.isError, true);
      assert.equal(timedOut.content, 'Error: grep: search timed out after 200 ms');
      assert.equal(timedOut.summary, '(a+)+$ (error)');
      assert.ok(elapsed < 900, `the deadline must fire promptly, took ${elapsed.toFixed(1)} ms`);
      const after = grepWorkerStats();
      assert.equal(after.alive, 0, 'no grep worker thread survives a timed-out search');
      assert.equal(after.spawned, before.spawned + 1, 'the search spawned one worker for its one file batch');

      // A second search after the terminated worker still works: nothing is left broken.
      await writeFiles(repo, { 'ok.txt': 'needle here\n' });
      const next = await workspace.grep({ pattern: 'needle', path: 'ok.txt' }, { timeoutMs: 5_000 });
      assert.equal(next.isError, false);
      assert.equal(next.content, 'ok.txt:1:needle here');
      assert.equal(grepWorkerStats().alive, 0, 'a normal search terminates its worker too');
    } finally {
      await workspace.dispose();
    }
  } finally {
    await cleanup();
  }
});

test('an explicit non-regular path (FIFO) is refused before anything is opened (M4)', async () => {
  const { repo, cleanup } = await makeFixture();
  try {
    await writeFiles(repo, { 'ok.txt': 'needle here\n' });
    let madeFifo = true;
    try {
      execFileSync('mkfifo', [path.join(repo, 'pipe')], { stdio: 'ignore' });
    } catch {
      madeFifo = false;
    }
    // A FIFO with no writer never reaches EOF, so a search that opened it would hang for the
    // whole deadline; the check has to happen before the read, and the call has to return at once.
    if (madeFifo) {
      const started = performance.now();
      const fifo = await grepIn(repo, { pattern: 'x', path: 'pipe' });
      const elapsed = performance.now() - started;
      assert.equal(fifo.isError, true);
      assert.equal(fifo.content, 'Error: grep: path pipe is not a regular file or directory');
      assert.ok(elapsed < 100, `a FIFO refusal must be immediate, took ${elapsed.toFixed(1)} ms`);
    }

    // A walk never opens it either: an entry that is not a file or directory is skipped.
    const walk = await grepIn(repo, { pattern: 'needle', path: '.' });
    assert.equal(walk.isError, false);
    assert.equal(walk.content, 'ok.txt:1:needle here');
  } finally {
    await cleanup();
  }
});

test('a file past the 16 MiB cap is skipped in a walk and refused when named explicitly (L1)', async () => {
  const { repo, cleanup } = await makeFixture();
  try {
    assert.equal(GREP_MAX_FILE_BYTES, 16 * 1024 * 1024);
    // 17 MiB of matching lines: over the cap, and small enough to write quickly.
    const line = `${'needle '.repeat(8)}\n`;
    const big = line.repeat(Math.ceil((17 * 1024 * 1024) / line.length));
    assert.ok(big.length > GREP_MAX_FILE_BYTES);
    await writeFiles(repo, { 'big.txt': big, 'small.txt': 'needle small\n' });

    // The walk skips the oversized file instead of failing: the small match still comes back.
    const walk = await grepIn(repo, { pattern: 'needle', path: '.' });
    assert.equal(walk.isError, false);
    assert.equal(walk.content, 'small.txt:1:needle small');

    // Named explicitly, it is refused with a clear error rather than read into memory.
    const explicit = await grepIn(repo, { pattern: 'needle', path: 'big.txt' });
    assert.equal(explicit.isError, true);
    assert.match(
      explicit.content,
      /^Error: grep: big\.txt is too large to search \(\d+ bytes; max 16777216\)$/,
    );
  } finally {
    await cleanup();
  }
});

test('a huge whitespace run does not make the trailing trim quadratic (L2)', async () => {
  const { repo, cleanup } = await makeFixture();
  try {
    // `/\s+$/u` retried at every offset of this line (~3.9 s per line in Node); `trimEnd()`
    // walks from the end once, so several such lines cost nothing measurable.
    const wide = `${' '.repeat(100_000)}x\n`;
    await writeFiles(repo, { 'wide.txt': wide.repeat(8) });

    const timings = [];
    for (let run = 0; run < 3; run += 1) {
      const started = performance.now();
      const result = await grepIn(repo, { pattern: 'x', path: 'wide.txt' });
      timings.push(performance.now() - started);
      assert.equal(result.isError, false);
      assert.equal(result.content.split('\n').length, 8, 'all eight wide lines match');
    }
    const fastest = Math.min(...timings);
    assert.ok(
      fastest < (CI_RUN ? 250 : 50),
      `a grep over 800,000 leading spaces took ${fastest.toFixed(1)} ms (the regex trim took ~3.9 s per line)`,
    );
  } finally {
    await cleanup();
  }
});

test('an upper file or symlink over a repository directory hides everything beneath it (L3)', async () => {
  const { repo, cleanup } = await makeFixture();
  const workspace = makeWorkspace(repo);
  try {
    await writeFiles(repo, {
      'X/old.txt': 'needle under a lower directory\n',
      'other/keep.txt': 'needle in other\n',
    });
    // Control: the repository's own directory is searchable before the overlay shadows it.
    const before = await workspace.grep({ pattern: 'needle', path: 'X/old.txt' });
    assert.equal(before.isError, false);
    assert.equal(before.content, 'X/old.txt:1:needle under a lower directory');

    // 1. An upper regular file named `X` shadows the repository's `X/` directory: nothing
    //    exists beneath it, even though the lower layer still holds `X/old.txt`.
    await fs.writeFile(path.join(workspace.upper, 'X'), 'needle in the upper file\n');
    const byFile = await workspace.grep({ pattern: 'needle', path: 'X/old.txt' });
    assert.equal(byFile.isError, true);
    assert.equal(byFile.content, 'Error: grep: path X/old.txt does not exist inside the repository workspace');
    // The upper file itself is still searchable through its own explicit path.
    const upperFile = await workspace.grep({ pattern: 'needle', path: 'X' });
    assert.equal(upperFile.isError, false);
    assert.equal(upperFile.content, 'X:1:needle in the upper file');

    // 2. An upper symlink named `X` is not a directory either.
    await fs.rm(path.join(workspace.upper, 'X'));
    await fs.symlink(path.join(repo, 'other'), path.join(workspace.upper, 'X'));
    const byLink = await workspace.grep({ pattern: 'needle', path: 'X/old.txt' });
    assert.equal(byLink.isError, true);
    assert.equal(byLink.content, 'Error: grep: path X/old.txt does not exist inside the repository workspace');
  } finally {
    await workspace.dispose();
    await cleanup();
  }
});

test('an explicit symlink to a directory inside the repository is searched via its target (L4)', async () => {
  const { repo, cleanup } = await makeFixture();
  try {
    await writeFiles(repo, {
      'src/app.txt': 'needle in src\n',
      'src/nested/deep.txt': 'needle deep\n',
      'docs/readme.md': 'needle in docs\n',
    });
    await fs.symlink('src', path.join(repo, 'srclink'));

    // The link name is a directory in neither layer; the search walks the verified target.
    const through = await grepIn(repo, { pattern: 'needle', path: 'srclink' });
    assert.equal(through.isError, false);
    assert.equal(through.content, [
      'src/app.txt:1:needle in src',
      'src/nested/deep.txt:1:needle deep',
    ].join('\n'));
    assert.equal(through.summary, 'needle (2 matches in 2 file(s))');

    // A root walk still never follows the link, so the tree is reported once.
    const walk = await grepIn(repo, { pattern: 'needle', path: '.' });
    assert.equal(walk.isError, false);
    assert.equal(walk.content, [
      'docs/readme.md:1:needle in docs',
      'src/app.txt:1:needle in src',
      'src/nested/deep.txt:1:needle deep',
    ].join('\n'));
  } finally {
    await cleanup();
  }
});

test('a negated glob character class never matches a path separator (L1)', async () => {
  const { repo, cleanup } = await makeFixture();
  try {
    await writeFiles(repo, {
      'src/x.ts': 'needle in src x\n',
      'src/1x.ts': 'needle in src 1x\n',
      'src-x.ts': 'needle in the flat sibling\n',
    });
    // A bracket expression names one character inside a single path segment. `src[!0-9]x.ts`
    // matched the nested `src/x.ts` while the negated class was allowed to consume `/`.
    const negatedBracket = await grepIn(repo, { pattern: 'needle', glob: ['src[!0-9]x.ts'] });
    assert.equal(negatedBracket.isError, false);
    assert.equal(negatedBracket.content, 'src-x.ts:1:needle in the flat sibling');
    const caretNegation = await grepIn(repo, { pattern: 'needle', glob: ['src[^0-9]x.ts'] });
    assert.equal(caretNegation.content, 'src-x.ts:1:needle in the flat sibling');

    // The negated class still matches an ordinary character in its own segment, and a
    // positive class that lists `/` explicitly is the only way one consumes a separator.
    const positive = await grepIn(repo, { pattern: 'needle', glob: ['src[/]x.ts'] });
    assert.equal(positive.isError, false);
    assert.equal(positive.content, 'src/x.ts:1:needle in src x');
    const digit = await grepIn(repo, { pattern: 'needle', glob: ['src/[0-9]x.ts'] });
    assert.equal(digit.content, 'src/1x.ts:1:needle in src 1x');

    // Ignore rules use the same matcher, so an `.ignore` class cannot hide across a directory.
    await writeFiles(repo, { '.ignore': 'src[!0-9]x.ts\n' });
    const ignored = await grepIn(repo, { pattern: 'needle' });
    assert.equal(ignored.isError, false);
    assert.equal(ignored.content, [
      'src/1x.ts:1:needle in src 1x',
      'src/x.ts:1:needle in src x',
    ].join('\n'));
  } finally {
    await cleanup();
  }
});

test('a symlink does not leak an overlay-deleted target directory (L2)', async () => {
  const { repo, cleanup } = await makeFixture();
  const workspace = makeWorkspace(repo);
  try {
    await writeFiles(repo, {
      'src/app.txt': 'needle in src\n',
      'docs/readme.md': 'needle in docs\n',
    });
    await fs.symlink('src', path.join(repo, 'srclink'));
    // Control: with the target intact the link walks the canonical `src` directory.
    const before = await workspace.grep({ pattern: 'needle', path: 'srclink' });
    assert.equal(before.isError, false);
    assert.equal(before.content, 'src/app.txt:1:needle in src');

    // The overlay deletes `src` with a whiteout marker while the link stays on disk: the
    // link still resolves, so the target's overlay visibility is what decides.
    await fs.mkdir(workspace.upper, { recursive: true });
    await fs.writeFile(path.join(workspace.upper, '.wh.src'), '');
    const whiteout = await workspace.grep({ pattern: 'needle', path: 'srclink' });
    assert.equal(whiteout.isError, true);
    assert.equal(whiteout.content, 'Error: grep: path srclink does not exist inside the repository workspace');

    // Same when an upper regular file shadows the target directory.
    await fs.rm(path.join(workspace.upper, '.wh.src'));
    await fs.writeFile(path.join(workspace.upper, 'src'), 'needle in the upper file\n');
    const shadowed = await workspace.grep({ pattern: 'needle', path: 'srclink' });
    assert.equal(shadowed.isError, true);
    assert.equal(shadowed.content, 'Error: grep: path srclink does not exist inside the repository workspace');
    // The upper file itself is still searchable at its own path.
    const direct = await workspace.grep({ pattern: 'needle', path: 'src' });
    assert.equal(direct.isError, false);
    assert.equal(direct.content, 'src:1:needle in the upper file');
  } finally {
    await workspace.dispose();
    await cleanup();
  }
});

test('the grep worker starts cleanly under a host launched with --input-type=module (L3)', async () => {
  const { repo, cleanup } = await makeFixture();
  try {
    await writeFiles(repo, { 'a.txt': 'needle here\n' });
    const workspacesUrl = new URL('../src/workspaces.js', import.meta.url).href;
    // `--input-type=module` is a flag for `-e`/stdin input; a worker thread that inherited it
    // through `execArgv` refused to load its file URL (`--input-type can only be used with
    // string input via --eval, --print, or STDIN`), which surfaced as a grep error.
    const script = [
      `import { OverlayWorkspace } from ${JSON.stringify(workspacesUrl)};`,
      `const workspace = new OverlayWorkspace(${JSON.stringify(repo)}, { readOnly: false });`,
      "const result = await workspace.grep({ pattern: 'needle' });",
      'await workspace.dispose();',
      'console.log(JSON.stringify(result));',
    ].join('\n');
    const stdout = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
      encoding: 'utf8',
      cwd: repo,
      timeout: 30_000,
    });
    const last = stdout.trim().split('\n').pop() ?? '';
    const parsed = JSON.parse(last);
    assert.equal(parsed.isError, false, `the worker inherited the host's --input-type: ${parsed.content}`);
    assert.equal(parsed.content, 'a.txt:1:needle here');
  } finally {
    await cleanup();
  }
});

test('star runs collapse and oversized glob/ignore lines are capped (M4)', async () => {
  const { repo, cleanup } = await makeFixture();
  try {
    await writeFiles(repo, {
      'a.ts': 'needle in a\n',
      'x/b.ts': 'needle in b\n',
      'x/y/c.ts': 'needle in c\n',
      'ab': 'needle in ab\n',
    });
    const found = async (glob) => {
      const result = await grepIn(repo, { pattern: 'needle', glob });
      assert.equal(result.isError, false, JSON.stringify(glob).slice(0, 80));
      if (result.content === 'no matches') return [];
      return result.content.split('\n').map(line => line.split(':')[0]).sort();
    };

    // A run of `*` is one star shape whatever its length: `***` / `****` behave like `**`.
    assert.deepEqual(await found(['**/*.ts']), ['a.ts', 'x/b.ts', 'x/y/c.ts']);
    assert.deepEqual(await found(['***/*.ts']), ['a.ts', 'x/b.ts', 'x/y/c.ts']);
    assert.deepEqual(await found(['****/*.ts']), ['a.ts', 'x/b.ts', 'x/y/c.ts']);
    // …and `*` keeps its single-segment meaning.
    assert.deepEqual(await found(['x/*.ts']), ['x/b.ts']);
    // Duplicate `**/` segments collapse to the same path set: `**/**/b.ts` is `**/b.ts`.
    assert.deepEqual(await found(['**/**/b.ts']), ['x/b.ts']);
    assert.deepEqual(await found(['**/**/*.ts']), ['a.ts', 'x/b.ts', 'x/y/c.ts']);

    // A long-but-legal star run (under the 4 KiB cap) collapses to one instruction and
    // answers at once: it matches any name ending in `b`.
    const longRun = `${'*'.repeat(2000)}b`;
    assert.equal((await grepIn(repo, { pattern: 'needle', glob: [longRun] })).isError, false);
    assert.deepEqual(await found([longRun]), ['ab']);

    // A pattern past the 4 KiB cap is refused as an invalid glob instead of building a
    // 20,000-instruction matcher: it returns in milliseconds.
    const huge = `${'*'.repeat(20_000)}b`;
    const startedGlob = performance.now();
    const oversized = await grepIn(repo, { pattern: 'needle', glob: [huge] });
    const globMs = performance.now() - startedGlob;
    assert.equal(oversized.isError, true);
    assert.match(oversized.content, /^Error: grep: invalid glob /);
    assert.ok(globMs < (CI_RUN ? 2000 : 500), `an oversized glob took ${globMs.toFixed(1)} ms`);

    // The same shape in a `.gitignore` line is skipped rather than compiled: the walk still
    // honours the other lines and finishes in milliseconds.
    await writeFiles(repo, {
      '.gitignore': `${huge}\nkeep-out.txt\n`,
      'keep-out.txt': 'needle in kept-out\n',
      'visible.txt': 'needle in visible\n',
    });
    const startedIgnore = performance.now();
    const ignored = await grepIn(repo, { pattern: 'kept|visible' });
    const ignoreMs = performance.now() - startedIgnore;
    assert.equal(ignored.isError, false);
    assert.equal(ignored.content, 'visible.txt:1:needle in visible');
    assert.ok(ignoreMs < (CI_RUN ? 2000 : 500), `an oversized .gitignore line took ${ignoreMs.toFixed(1)} ms`);
  } finally {
    await cleanup();
  }
});

test('colon-prefixed filenames are ignored accurately by the git ignore query (L2)', async () => {
  // `git check-ignore` reads a pathspec starting with `:` as pathspec magic: `:!x/a.txt` is an
  // exclude pathspec (fatal for this command) and `:/y` means "y from the repository root".
  // A fatal answer resolved as `undefined` (no git filtering), so real files of those names
  // leaked into grep results. `.git/info/exclude` is read by git alone — the JS rule parser
  // only reads `.gitignore` / `.ignore` — so this exercises the git query directly.
  const { repo, cleanup } = await makeFixture();
  try {
    await writeFiles(repo, {
      ':!x/a.txt': 'needle in the exclude-named file\n',
      ':/y': 'needle in the root-named file\n',
      'keep.txt': 'needle in keep\n',
    });
    await fs.writeFile(path.join(repo, '.git', 'info', 'exclude'), ':!x/a.txt\n:/y\n');

    const result = await grepIn(repo, { pattern: 'needle' });
    assert.equal(result.isError, false);
    assert.equal(result.content, 'keep.txt:1:needle in keep');

    // The `./`-prefixed specs still match ordinary ignored paths too.
    await writeFiles(repo, { '.gitignore': 'ordinary.log\n', 'ordinary.log': 'needle in a log\n' });
    const withOrdinary = await grepIn(repo, { pattern: 'needle' });
    assert.equal(withOrdinary.isError, false);
    assert.equal(withOrdinary.content, 'keep.txt:1:needle in keep');
  } finally {
    await cleanup();
  }
});
