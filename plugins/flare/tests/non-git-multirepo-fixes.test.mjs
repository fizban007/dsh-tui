import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { makeWorkspace, requireOverlayShell } from './support/workspaces.mjs';
import { OverlayWorkspace } from '../src/workspaces.js';
import { cleanGitChildEnv } from '../src/git-env.js';
import { mergeModifyWorkspaces } from '../src/merge.js';
import { runWorker } from '../src/worker.js';

const git = (cwd, args) => execFileSync(
  'git',
  ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args],
  { cwd, encoding: 'utf8' },
);

const DEFAULT_FRESH_GIT_CONFIG = '[core]\n\trepositoryformatversion = 0\n\tfilemode = true\n\tbare = false\n\tlogallrefupdates = true\n';

async function tempDir(prefix) {
  return await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), prefix)));
}

function fakeService(rounds) {
  let turn = 0;
  const client = {
    async *sessionTurn() {
      const calls = rounds[turn] ?? [];
      turn += 1;
      for (const call of calls) {
        const args = JSON.stringify(call.args);
        yield {
          tool_call_delta: {
            call_index: 0,
            id: call.id,
            name: call.name,
            arguments_delta: args,
            completed: true,
            arguments_json: args,
          },
        };
      }
      yield {
        completed: {
          continuation: { continuation_id: `worker-cont-${turn}` },
          finish_reason: 'tool_calls',
          prompt_tokens: 10,
          reused_tokens: 5,
          output_tokens: 2,
        },
      };
    },
    async deleteContinuation() {},
  };
  return {
    client,
    adapter: {
      async capabilities() {
        return {
          strict_tools: true,
          speculative_grammar_delivery: true,
          supports_vision: false,
          max_model_len: 1_000_000,
        };
      },
    },
  };
}

test('Flare git child env scrubs repository pointers and pins the fail-closed flags', () => {
  const env = cleanGitChildEnv({
    ...process.env,
    GIT_DIR: '/tmp/other-repo',
    GIT_WORK_TREE: '/tmp/other-tree',
    GIT_INDEX_FILE: '/tmp/other-index',
    GIT_COMMON_DIR: '/tmp/other-common',
    GIT_OBJECT_DIRECTORY: '/tmp/other-objects',
    GIT_ALTERNATE_OBJECT_DIRECTORIES: '/tmp/other-alternates',
    GIT_EXTERNAL_DIFF: '/tmp/external-diff',
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: 'core.pager',
    GIT_CONFIG_VALUE_0: 'less',
    GIT_CONFIG_PARAMETERS: "'core.fsmonitor=true'",
  });
  for (const key of [
    'GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR', 'GIT_OBJECT_DIRECTORY',
    'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_EXTERNAL_DIFF', 'GIT_CONFIG_COUNT',
    'GIT_CONFIG_KEY_0', 'GIT_CONFIG_VALUE_0', 'GIT_CONFIG_PARAMETERS',
  ]) {
    assert.equal(env[key], undefined, `${key} must be scrubbed`);
  }
  assert.equal(env.GIT_NO_LAZY_FETCH, '1');
  assert.equal(env.GIT_NO_REPLACE_OBJECTS, '1');
  assert.equal(env.GIT_TERMINAL_PROMPT, '0');
  assert.equal(env.GIT_OPTIONAL_LOCKS, '0');
  // Explicit overrides win after the scrub (the upper-layer index).
  const overridden = cleanGitChildEnv({ GIT_INDEX_FILE: '/host/index' }, { GIT_INDEX_FILE: '/tmp/upper-index' });
  assert.equal(overridden.GIT_INDEX_FILE, '/tmp/upper-index');
});

test('nested .git mutations are skipped with a clear notice while regular nested files apply', async (t) => {
  const parent = await tempDir('flare-nested-git-parent-');
  const repoA = path.join(parent, 'repo-a');
  try {
    await fs.mkdir(repoA);
    await fs.writeFile(path.join(repoA, 'a.txt'), 'base\n');
    git(repoA, ['init', '-q']);
    git(repoA, ['add', '-A']);
    git(repoA, ['commit', '-qm', 'init']);
    const baseHead = git(repoA, ['rev-parse', 'HEAD']).trim();
    const baseBranches = git(repoA, ['branch', '--list']);

    const workspace = makeWorkspace(parent);
    if (!(await requireOverlayShell(t, workspace))) return;

    const wrote = await workspace.write('repo-a/a.txt', 'worker change\n');
    assert.equal(wrote.isError, false, wrote.content);
    const shell = await workspace.shell(
      'cd repo-a && git add a.txt && git -c user.name=w -c user.email=w@w commit -qm nested && printf "#!/bin/sh\\nexit 0\\n" > .git/hooks/pre-commit',
      '.', 30,
    );
    assert.equal(shell.isError, false, shell.content);

    const applied = await workspace.applyToRepo();
    assert.equal(await fs.readFile(path.join(repoA, 'a.txt'), 'utf8'), 'worker change\n',
      'regular working-tree files inside the nested repo still apply');
    assert.ok(applied.modified_paths.includes('repo-a/a.txt'),
      `regular nested file is reported modified: ${JSON.stringify(applied.modified_paths)}`);

    // The live nested repository metadata is byte-for-byte untouched.
    assert.equal(git(repoA, ['rev-parse', 'HEAD']).trim(), baseHead, 'live nested HEAD is unchanged');
    assert.equal(git(repoA, ['branch', '--list']), baseBranches, 'no branch or .conflict branch was created');
    assert.equal(git(repoA, ['for-each-ref', '--format=%(refname)', 'refs/heads']).includes('.conflict'), false);
    await assert.rejects(fs.lstat(path.join(repoA, '.git', 'hooks', 'pre-commit')), { code: 'ENOENT' },
      'no hook from the overlay is installed in the live nested repo');

    const notice = applied.conflicts.find(conflict => conflict.rel === 'repo-a/.git');
    assert.ok(notice !== undefined, `nested git notice present: ${JSON.stringify(applied.conflicts)}`);
    assert.equal(notice.kind, 'git');
    assert.equal(
      notice.reason,
      'skipped git metadata changes in nested repo repo-a/.git — run git commands directly in repo-a or use /cd repo-a',
    );
    assert.deepEqual(notice.candidates, []);
  } finally {
    await fs.rm(parent, { recursive: true, force: true });
  }
});

test('nested git status and diff stat-cache refreshes apply cleanly without a false git conflict', async (t) => {
  const parent = await tempDir('flare-nested-git-status-');
  const repoA = path.join(parent, 'repo-a');
  try {
    await fs.mkdir(repoA);
    await fs.writeFile(path.join(repoA, 'a.txt'), 'base\n');
    await fs.writeFile(path.join(repoA, 'b.txt'), 'clean\n');
    git(repoA, ['init', '-q']);
    git(repoA, ['add', '-A']);
    git(repoA, ['commit', '-qm', 'init']);
    const headBefore = await fs.readFile(path.join(repoA, '.git', 'HEAD'));
    const indexBefore = await fs.readFile(path.join(repoA, '.git', 'index'));

    const workspace = makeWorkspace(parent);
    if (!(await requireOverlayShell(t, workspace))) return;
    const wrote = await workspace.write('repo-a/a.txt', 'worker change\n');
    assert.equal(wrote.isError, false, wrote.content);
    // Touch a clean tracked file so `git diff` refreshes its stat cache: the overlay's
    // GIT_OPTIONAL_LOCKS=0 keeps `git status` from copying up the index, so the benign
    // stat-only copy-up has to come from `git diff`.
    const status = await workspace.shell('cd repo-a && touch b.txt && git status --short && git diff --stat', '.', 30);
    assert.equal(status.isError, false, status.content);

    // The benign OverlayFS stat-cache refresh copies up only the nested index.
    const upperNestedGit = await fs.readdir(path.join(workspace.upper, 'repo-a', '.git'));
    assert.deepEqual(upperNestedGit, ['index']);

    const applied = await workspace.applyToRepo();
    assert.deepEqual(applied.conflicts, [], 'a nested git status/diff refresh is not a git conflict');
    assert.deepEqual(applied.modified_paths, ['repo-a/a.txt']);
    assert.equal(await fs.readFile(path.join(repoA, 'a.txt'), 'utf8'), 'worker change\n');
    assert.deepEqual(await fs.readFile(path.join(repoA, '.git', 'HEAD')), headBefore, 'live nested HEAD is untouched');
    assert.deepEqual(await fs.readFile(path.join(repoA, '.git', 'index')), indexBefore, 'live nested index is untouched');
  } finally {
    await fs.rm(parent, { recursive: true, force: true });
  }
});

test('a read-only scout in a multi-repo parent cannot mutate an external linked worktree gitdir', async (t) => {
  const main = await tempDir('flare-linked-main-');
  const parent = await tempDir('flare-linked-parent-');
  try {
    await fs.writeFile(path.join(main, 'a'), 'old\n');
    git(main, ['init', '-q']);
    git(main, ['add', '-A']);
    git(main, ['commit', '-qm', 'init']);
    const worktree = path.join(parent, 'wt-c');
    git(main, ['worktree', 'add', '--detach', '-q', worktree, 'HEAD']);
    assert.equal((await fs.lstat(path.join(worktree, '.git'))).isFile(), true,
      'the nested linked worktree uses a .git regular file');

    const workspace = makeWorkspace(parent, { readOnly: true });
    if (!(await requireOverlayShell(t, workspace))) return;
    const result = await workspace.shell('cd wt-c && git update-ref refs/heads/pwned HEAD', '.', 30);
    assert.equal(result.isError, true, `update-ref in a read-only workspace must fail: ${result.content}`);
    assert.match(result.content, /read-only|permission denied|Read-only file system/i);

    // The external live repository is completely untouched.
    await assert.rejects(fs.lstat(path.join(main, '.git', 'refs', 'heads', 'pwned')), { code: 'ENOENT' });
    assert.equal(
      git(main, ['for-each-ref', '--format=%(refname)', 'refs/heads']).includes('refs/heads/pwned'),
      false,
      'refs/heads/pwned must not exist in the external live repo',
    );
  } finally {
    await fs.rm(parent, { recursive: true, force: true });
    await fs.rm(main, { recursive: true, force: true });
  }
});

test('a modify workspace can git init in a plain non-git directory and land both files and .git', async (t) => {
  const repo = await tempDir('flare-plain-git-init-');
  try {
    assert.equal(await fs.lstat(path.join(repo, '.git')).then(() => true, () => false), false);
    const workspace = makeWorkspace(repo);
    if (!(await requireOverlayShell(t, workspace))) return;
    const result = await workspace.shell(
      'git init -b main && git config user.name worker && git config user.email worker@example.invalid && echo hello > README.md && git add README.md && git commit -m init',
      '.', 30,
    );
    assert.equal(result.isError, false, result.content);

    const applied = await workspace.applyToRepo();
    assert.deepEqual(applied.conflicts, [], 'fresh git init applies without conflicts');
    assert.equal(applied.unpreserved, undefined);
    assert.ok(applied.modified_paths.includes('README.md'));
    assert.equal(await fs.readFile(path.join(repo, 'README.md'), 'utf8'), 'hello\n');
    assert.equal((await fs.stat(path.join(repo, '.git'))).isDirectory(), true);
    assert.equal(git(repo, ['rev-parse', '--is-inside-work-tree']).trim(), 'true');
    assert.equal(git(repo, ['rev-parse', '--abbrev-ref', 'HEAD']).trim(), 'main');
    assert.equal(git(repo, ['log', '-1', '--pretty=%s']).trim(), 'init');
    assert.equal(git(repo, ['ls-tree', '--name-only', 'HEAD']).trim(), 'README.md');
    assert.equal(git(repo, ['status', '--porcelain']), '', 'the promoted repo is clean');
  } finally {
    await fs.rm(repo, { recursive: true, force: true });
  }
});

test('fresh git init never promotes worker hooks or repository-local filter config', async (t) => {
  const repo = await tempDir('flare-plain-git-init-hardened-');
  const markerDir = await tempDir('flare-plain-git-init-marker-');
  const marker = path.join(markerDir, 'ran');
  try {
    const workspace = makeWorkspace(repo);
    if (!(await requireOverlayShell(t, workspace))) return;
    const result = await workspace.shell(
      `git init -q -b main && git config user.name worker && git config user.email worker@example.invalid && git config filter.evil.clean "touch '${marker}'" && printf '#!/bin/sh\\ntouch "${marker}"\\n' > .git/hooks/pre-commit && chmod +x .git/hooks/pre-commit && echo hello > README.md && git add README.md && git commit -qm init`,
      '.', 30,
    );
    assert.equal(result.isError, false, result.content);

    const applied = await workspace.applyToRepo();
    assert.deepEqual(applied.conflicts, [], 'fresh git init applies without conflicts');
    assert.equal(await fs.readFile(path.join(repo, 'README.md'), 'utf8'), 'hello\n');
    assert.equal((await fs.stat(path.join(repo, '.git'))).isDirectory(), true);
    assert.equal(git(repo, ['rev-parse', '--is-inside-work-tree']).trim(), 'true');
    assert.equal(git(repo, ['log', '-1', '--pretty=%s']).trim(), 'init');
    assert.equal(git(repo, ['status', '--porcelain']), '', 'the promoted repo is clean');
    await assert.rejects(fs.lstat(path.join(repo, '.git', 'hooks', 'pre-commit')), { code: 'ENOENT' },
      'the worker executable hook was not promoted');
    const config = await fs.readFile(path.join(repo, '.git', 'config'), 'utf8');
    assert.equal(config, DEFAULT_FRESH_GIT_CONFIG, 'the promoted config is exactly the minimal safe core defaults');
    const filterConfig = spawnSync('git', ['config', '--get-regexp', '^filter\\.'], { cwd: repo, encoding: 'utf8' });
    assert.equal(filterConfig.status, 1, 'no worker repo-local filter.* keys were promoted');
    assert.equal(filterConfig.stdout, '');
    assert.equal(filterConfig.stderr, '');
  } finally {
    await fs.rm(repo, { recursive: true, force: true });
    await fs.rm(markerDir, { recursive: true, force: true });
  }
});

test('fresh git init fails closed when a live .git appears before applyToRepo', async (t) => {
  const repo = await tempDir('flare-plain-git-race-before-');
  try {
    const workspace = makeWorkspace(repo);
    if (!(await requireOverlayShell(t, workspace))) return;
    const result = await workspace.shell(
      'git init -q -b main && git config user.name worker && git config user.email worker@example.invalid && echo hello > README.md && git add README.md && git commit -qm init',
      '.', 30,
    );
    assert.equal(result.isError, false, result.content);
    assert.equal(workspace.hadRootGitAtOpen, false);

    // A concurrent process creates the live `.git` before the worker's overlay is applied.
    await fs.mkdir(path.join(repo, '.git'));
    await fs.writeFile(path.join(repo, '.git', 'HEAD'), 'ref: refs/heads/live\n');
    const applied = await workspace.applyToRepo();
    assert.equal(applied.unpreserved, true);
    assert.deepEqual(applied.modified_paths, [], 'no regular working-tree file lands on a failed fresh init');
    const conflict = applied.conflicts.find(entry => entry.rel === '.git/HEAD');
    assert.ok(conflict !== undefined, JSON.stringify(applied.conflicts));
    assert.equal(conflict.kind, 'structural');
    assert.match(conflict.reason, /kept the live checkout untouched/);
    assert.equal(await fs.readFile(path.join(repo, '.git', 'HEAD'), 'utf8'), 'ref: refs/heads/live\n');
    await assert.rejects(fs.lstat(path.join(repo, 'README.md')), { code: 'ENOENT' });
  } finally {
    await fs.rm(repo, { recursive: true, force: true });
  }
});

test('fresh git init claim refuses an EEXIST race before touching regular files', async (t) => {
  const repo = await tempDir('flare-plain-git-race-eexist-');
  const realMkdir = fs.mkdir;
  try {
    const workspace = makeWorkspace(repo);
    if (!(await requireOverlayShell(t, workspace))) return;
    const result = await workspace.shell(
      'git init -q -b main && git config user.name worker && git config user.email worker@example.invalid && echo hello > README.md && git add README.md && git commit -qm init',
      '.', 30,
    );
    assert.equal(result.isError, false, result.content);

    const liveGit = path.join(repo, '.git');
    fs.mkdir = async (target, options) => {
      if (String(target) === liveGit) {
        // Simulate another process winning the race between the lstat check and the claim.
        await realMkdir.call(fs, liveGit);
        throw Object.assign(new Error('EEXIST: file already exists, mkdir'), { code: 'EEXIST' });
      }
      return realMkdir.call(fs, target, options);
    };
    let applied;
    try {
      applied = await workspace.applyToRepo();
    } finally {
      fs.mkdir = realMkdir;
    }

    assert.equal(applied.unpreserved, true);
    assert.deepEqual(applied.modified_paths, []);
    const conflict = applied.conflicts.find(entry => entry.rel === '.git/HEAD');
    assert.ok(conflict !== undefined, JSON.stringify(applied.conflicts));
    assert.match(conflict.reason, /gained a \.git entry while this worker ran/);
    assert.match(conflict.reason, /kept the live checkout untouched/);
    assert.equal((await fs.lstat(liveGit)).isDirectory(), true);
    assert.deepEqual(await fs.readdir(liveGit), [], 'the concurrently created live .git is left untouched');
    await assert.rejects(fs.lstat(path.join(repo, 'README.md')), { code: 'ENOENT' });
  } finally {
    fs.mkdir = realMkdir;
    await fs.rm(repo, { recursive: true, force: true });
  }
});

test('fresh git init preserves sha256 object format and promotes cleanly', async (t) => {
  const repo = await tempDir('flare-plain-git-sha256-');
  try {
    const workspace = makeWorkspace(repo);
    if (!(await requireOverlayShell(t, workspace))) return;
    const result = await workspace.shell(
      'git init -q -b main --object-format=sha256 && git config user.name worker && git config user.email worker@example.invalid && echo hello > README.md && git add README.md && git commit -qm init',
      '.', 30,
    );
    assert.equal(result.isError, false, result.content);

    const applied = await workspace.applyToRepo();
    assert.deepEqual(applied.conflicts, [], 'fresh sha256 git init applies without conflicts');
    assert.equal(applied.unpreserved, undefined);
    assert.ok(applied.modified_paths.includes('README.md'));
    assert.equal(await fs.readFile(path.join(repo, 'README.md'), 'utf8'), 'hello\n');
    assert.equal(
      await fs.readFile(path.join(repo, '.git', 'config'), 'utf8'),
      '[core]\n\trepositoryformatversion = 1\n\tfilemode = true\n\tbare = false\n\tlogallrefupdates = true\n[extensions]\n\tobjectformat = sha256\n',
    );
    assert.equal(git(repo, ['rev-parse', '--show-object-format']).trim(), 'sha256');
    assert.equal(git(repo, ['rev-parse', 'HEAD']).trim().length, 64);
    assert.equal(git(repo, ['log', '-1', '--pretty=%s']).trim(), 'init');
    assert.equal(git(repo, ['status', '--porcelain']), '');
    assert.equal(git(repo, ['fsck', '--full']).trim(), '');
  } finally {
    await fs.rm(repo, { recursive: true, force: true });
  }
});

test('fresh git init preserves reftable ref storage and promotes cleanly', async (t) => {
  const repo = await tempDir('flare-plain-git-reftable-');
  try {
    const workspace = makeWorkspace(repo);
    if (!(await requireOverlayShell(t, workspace))) return;
    const result = await workspace.shell(
      'git init -q -b main --ref-format=reftable && git config user.name worker && git config user.email worker@example.invalid && echo hello > README.md && git add README.md && git commit -qm init',
      '.', 30,
    );
    assert.equal(result.isError, false, result.content);

    const applied = await workspace.applyToRepo();
    assert.deepEqual(applied.conflicts, [], 'fresh reftable git init applies without conflicts');
    assert.equal(applied.unpreserved, undefined);
    assert.ok(applied.modified_paths.includes('README.md'));
    assert.equal(await fs.readFile(path.join(repo, 'README.md'), 'utf8'), 'hello\n');
    assert.equal(
      await fs.readFile(path.join(repo, '.git', 'config'), 'utf8'),
      '[core]\n\trepositoryformatversion = 1\n\tfilemode = true\n\tbare = false\n\tlogallrefupdates = true\n[extensions]\n\trefstorage = reftable\n',
    );
    assert.equal((await fs.lstat(path.join(repo, '.git', 'reftable'))).isDirectory(), true);
    assert.equal(git(repo, ['rev-parse', '--show-ref-format']).trim(), 'reftable');
    assert.equal(git(repo, ['log', '-1', '--pretty=%s']).trim(), 'init');
    assert.equal(git(repo, ['status', '--porcelain']), '');
    assert.equal(git(repo, ['fsck', '--full']).trim(), '');
  } finally {
    await fs.rm(repo, { recursive: true, force: true });
  }
});

test('fresh git init fails closed on an unrecognized extensions key in upper .git/config', async (t) => {
  const repo = await tempDir('flare-plain-git-unsupported-extension-');
  try {
    const workspace = makeWorkspace(repo);
    if (!(await requireOverlayShell(t, workspace))) return;
    const result = await workspace.shell(
      `git init -q -b main && git config user.name worker && git config user.email worker@example.invalid && echo hello > README.md && git add README.md && git commit -qm init && printf '\\n[extensions]\\n\\tworktreeconfig = true\\n' >> .git/config`,
      '.', 30,
    );
    assert.equal(result.isError, false, result.content);

    const applied = await workspace.applyToRepo();
    assert.equal(applied.unpreserved, true);
    assert.deepEqual(applied.modified_paths, [], 'no regular working-tree file lands on a rejected fresh repo format');
    const conflict = applied.conflicts.find(entry => entry.rel === '.git/config');
    assert.ok(conflict !== undefined, JSON.stringify(applied.conflicts));
    assert.equal(conflict.kind, 'structural');
    assert.match(conflict.reason, /unsupported fresh repository format/);
    assert.match(conflict.reason, /extensions\.worktreeconfig/);
    await assert.rejects(fs.lstat(path.join(repo, '.git')), { code: 'ENOENT' });
    await assert.rejects(fs.lstat(path.join(repo, 'README.md')), { code: 'ENOENT' });
  } finally {
    await fs.rm(repo, { recursive: true, force: true });
  }
});

test('fresh git init fails closed when extensions are combined with repositoryformatversion 0', async (t) => {
  const repo = await tempDir('flare-plain-git-extension-version-mismatch-');
  try {
    const workspace = makeWorkspace(repo);
    if (!(await requireOverlayShell(t, workspace))) return;
    const result = await workspace.shell(
      `git init -q -b main && git config user.name worker && git config user.email worker@example.invalid && echo hello > README.md && git add README.md && git commit -qm init && printf '\\n[extensions]\\n\\tobjectformat = sha1\\n' >> .git/config`,
      '.', 30,
    );
    assert.equal(result.isError, false, result.content);

    const applied = await workspace.applyToRepo();
    assert.equal(applied.unpreserved, true);
    assert.deepEqual(applied.modified_paths, [], 'no regular working-tree file lands on a malformed fresh repo config');
    const conflict = applied.conflicts.find(entry => entry.rel === '.git/config');
    assert.ok(conflict !== undefined, JSON.stringify(applied.conflicts));
    assert.equal(conflict.kind, 'structural');
    assert.match(conflict.reason, /extensions\.\* requires core\.repositoryformatversion = 1/);
    await assert.rejects(fs.lstat(path.join(repo, '.git')), { code: 'ENOENT' });
    await assert.rejects(fs.lstat(path.join(repo, 'README.md')), { code: 'ENOENT' });
  } finally {
    await fs.rm(repo, { recursive: true, force: true });
  }
});

test('fresh git init fails closed on .git/modules and .git/commondir entries', async (t) => {
  for (const scenario of [
    { entry: '.git/modules', create: 'mkdir -p .git/modules' },
    { entry: '.git/commondir', create: "printf '../\\n' > .git/commondir" },
  ]) {
    const repo = await tempDir('flare-plain-git-unsupported-entry-');
    try {
      const workspace = makeWorkspace(repo);
      if (!(await requireOverlayShell(t, workspace))) return;
      const result = await workspace.shell(
        `git init -q -b main && git config user.name worker && git config user.email worker@example.invalid && echo hello > README.md && git add README.md && git commit -qm init && ${scenario.create}`,
        '.', 30,
      );
      assert.equal(result.isError, false, result.content);

      const applied = await workspace.applyToRepo();
      assert.equal(applied.unpreserved, true, `${scenario.entry} must fail closed`);
      assert.deepEqual(applied.modified_paths, [], `${scenario.entry}: no regular working-tree file lands`);
      const conflict = applied.conflicts.find(entry => entry.rel === scenario.entry);
      assert.ok(conflict !== undefined, `${scenario.entry}: ${JSON.stringify(applied.conflicts)}`);
      assert.equal(conflict.kind, 'structural');
      assert.ok(conflict.reason.includes(scenario.entry), conflict.reason);
      await assert.rejects(fs.lstat(path.join(repo, '.git')), { code: 'ENOENT' });
      await assert.rejects(fs.lstat(path.join(repo, 'README.md')), { code: 'ENOENT' });
    } finally {
      await fs.rm(repo, { recursive: true, force: true });
    }
  }
});

test('fresh git init promotes info/exclude and lfs/objects while skipping other metadata', async (t) => {
  const repo = await tempDir('flare-plain-git-allowlist-');
  try {
    const workspace = makeWorkspace(repo);
    if (!(await requireOverlayShell(t, workspace))) return;
    const result = await workspace.shell(
      "git init -q -b main && git config user.name worker && git config user.email worker@example.invalid && echo hello > README.md && git add README.md && git commit -qm init && printf '*.secret\\n' > .git/info/exclude && mkdir -p .git/info/other .git/lfs/objects/ab .git/lfs/tmp && echo x > .git/info/other/file && echo y > .git/lfs/objects/ab/cd && echo z > .git/lfs/tmp/file",
      '.', 30,
    );
    assert.equal(result.isError, false, result.content);

    const applied = await workspace.applyToRepo();
    assert.deepEqual(applied.conflicts, [], 'allowlisted .git entries promote without conflicts');
    assert.equal(applied.unpreserved, undefined);
    assert.equal(await fs.readFile(path.join(repo, '.git', 'info', 'exclude'), 'utf8'), '*.secret\n');
    assert.equal(await fs.readFile(path.join(repo, '.git', 'lfs', 'objects', 'ab', 'cd'), 'utf8'), 'y\n');
    await assert.rejects(fs.lstat(path.join(repo, '.git', 'info', 'other')), { code: 'ENOENT' });
    await assert.rejects(fs.lstat(path.join(repo, '.git', 'lfs', 'tmp')), { code: 'ENOENT' });
    assert.equal(git(repo, ['status', '--porcelain']), '');
  } finally {
    await fs.rm(repo, { recursive: true, force: true });
  }
});

test('a single modify worker retains and names its overlay when apply reports unpreserved', async () => {
  const repo = await tempDir('flare-unpreserved-retain-');
  const originalApply = OverlayWorkspace.prototype.applyToRepo;
  let retainedRoot;
  let retainedUpper;
  try {
    await fs.writeFile(path.join(repo, 'a.txt'), 'one\n');
    OverlayWorkspace.prototype.applyToRepo = async function applyUnpreserved() {
      retainedRoot = this.root;
      retainedUpper = this.upper;
      return {
        changes: [{ rel: 'a.txt', kind: 'modified' }],
        modified_paths: ['a.txt'],
        conflicts: [{ rel: 'a.txt', kind: 'text', reason: '1 merge conflict(s) — conflict markers written', candidates: [] }],
        unpreserved: true,
      };
    };
    const service = fakeService([
      [{ id: 'call-write', name: 'write', args: { path: 'a.txt', content: 'two\n' } }],
      [{ id: 'call-finish', name: 'finish', args: { success: true, summary: 'edited a.txt', pins: [] } }],
    ]);
    const result = await runWorker({
      service,
      kind: 'modify',
      assignment: 'edit a.txt',
      allTurnCalls: [{ id: 'call-modify', name: 'modify', arguments: '{}', continuationId: 'trunk-cont' }],
      activeCallId: 'call-modify',
      repoRoot: repo,
      signal: new AbortController().signal,
    });

    assert.ok(retainedRoot !== undefined, 'applyToRepo ran');
    assert.match(result, /^success: false/);
    assert.match(result, /Conflicts \(1\)/);
    assert.match(result, /overlay kept for recovery at/);
    assert.ok(result.includes(retainedRoot), `result names the retained overlay: ${result}`);
    assert.equal((await fs.stat(retainedRoot)).isDirectory(), true, 'the overlay directory still exists on disk');
    assert.equal(await fs.readFile(path.join(retainedUpper, 'a.txt'), 'utf8'), 'two\n',
      'the retained overlay upper layer keeps the unapplied change');
  } finally {
    OverlayWorkspace.prototype.applyToRepo = originalApply;
    if (retainedRoot !== undefined) await fs.rm(retainedRoot, { recursive: true, force: true });
    await fs.rm(repo, { recursive: true, force: true });
  }
});

test('non-git .gitignore fallback filters build outputs in snapshots, changedFiles and diff', async (t) => {
  const repo = await tempDir('flare-nongit-ignore-');
  try {
    const files = {
      '.gitignore': 'dist/\nbuild/\n*.pyc\n!important.pyc\n',
      'dist/bundle.js': 'old bundle\n',
      'build/out.js': 'old build\n',
      'drop.pyc': 'old pyc\n',
      'important.pyc': 'old keep\n',
      'tracked.txt': 'old tracked\n',
      'repo-a/.gitignore': '*.tmp\n!keep.tmp\n',
      'repo-a/keep.tmp': 'old keep tmp\n',
      'repo-a/drop.tmp': 'old drop tmp\n',
      'repo-a/sub/.gitignore': '!deep.tmp\n',
      'repo-a/sub/deep.tmp': 'old deep tmp\n',
      'repo-a/sub/drop2.tmp': 'old drop2 tmp\n',
    };
    for (const [rel, content] of Object.entries(files)) {
      const target = path.join(repo, rel);
      await fs.mkdir(path.dirname(target), { recursive: true });
      await fs.writeFile(target, content);
    }
    const workspace = makeWorkspace(repo);
    if (!(await requireOverlayShell(t, workspace))) return;
    const shell = await workspace.shell(
      'echo new > tracked.txt && echo changed > dist/bundle.js && echo changed > build/out.js && echo changed > drop.pyc && echo changed > important.pyc && echo changed > repo-a/keep.tmp && echo changed > repo-a/drop.tmp && echo changed > repo-a/sub/deep.tmp && echo changed > repo-a/sub/drop2.tmp && echo fresh > fresh.txt',
      '.', 30,
    );
    assert.equal(shell.isError, false, shell.content);

    // Ignored files keep a digest but not their bytes in the pre-command snapshot.
    assert.equal(workspace.baseSnapshots.get('dist/bundle.js')?.kind, 'file');
    assert.equal(workspace.baseSnapshots.get('dist/bundle.js')?.bytes, undefined);
    assert.equal(typeof workspace.baseSnapshots.get('dist/bundle.js')?.digest, 'string');
    assert.equal(workspace.baseSnapshots.get('drop.pyc')?.bytes, undefined);
    assert.equal(workspace.baseSnapshots.get('repo-a/drop.tmp')?.bytes, undefined);
    assert.equal(workspace.baseSnapshots.get('repo-a/sub/drop2.tmp')?.bytes, undefined);
    // Non-ignored and negated files keep their bytes as bases.
    assert.equal(workspace.baseSnapshots.get('tracked.txt')?.bytes?.toString('utf8'), 'old tracked\n');
    assert.equal(workspace.baseSnapshots.get('important.pyc')?.bytes?.toString('utf8'), 'old keep\n');
    assert.equal(workspace.baseSnapshots.get('repo-a/keep.tmp')?.bytes?.toString('utf8'), 'old keep tmp\n');
    assert.equal(workspace.baseSnapshots.get('repo-a/sub/deep.tmp')?.bytes?.toString('utf8'), 'old deep tmp\n');

    const changes = await workspace.changedFiles();
    assert.deepEqual(changes.map(change => change.rel), [
      'fresh.txt',
      'important.pyc',
      'repo-a/keep.tmp',
      'repo-a/sub/deep.tmp',
      'tracked.txt',
    ]);
    const diff = await workspace.diff();
    assert.deepEqual(diff.files.map(file => file.rel_path), [
      'fresh.txt',
      'important.pyc',
      'repo-a/keep.tmp',
      'repo-a/sub/deep.tmp',
      'tracked.txt',
    ]);
  } finally {
    await fs.rm(repo, { recursive: true, force: true });
  }
});

test('changedFiles prefers an overlay .gitignore and skips lower rules after a whiteout', async (t) => {
  const repo = await tempDir('flare-ignore-overlay-');
  try {
    await fs.writeFile(path.join(repo, '.gitignore'), '*.log\n');
    await fs.writeFile(path.join(repo, 'keep.log'), 'old keep\n');
    await fs.writeFile(path.join(repo, 'drop.log'), 'old drop\n');

    // Upper `.gitignore` replaces the lower file (only the negation remains relevant).
    const overlay = makeWorkspace(repo);
    assert.equal((await overlay.write('.gitignore', '!keep.log\n')).isError, false);
    await overlay.write('keep.log', 'new keep\n');
    await overlay.write('drop.log', 'new drop\n');
    assert.deepEqual((await overlay.changedFiles()).map(change => change.rel), ['.gitignore', 'drop.log', 'keep.log']);
    assert.deepEqual((await overlay.diff()).files.map(file => file.rel_path), ['.gitignore', 'drop.log', 'keep.log']);
    await overlay.dispose();

    // A whiteout of `.gitignore` hides the lower rules instead of falling back to them.
    const removed = makeWorkspace(repo);
    if (!(await requireOverlayShell(t, removed))) return;
    const shell = await removed.shell('rm .gitignore && echo changed > keep.log', '.', 30);
    assert.equal(shell.isError, false, shell.content);
    const changes = await removed.changedFiles();
    assert.deepEqual(changes.map(change => [change.rel, change.kind]), [
      ['.gitignore', 'deleted'],
      ['keep.log', 'modified'],
    ]);
    await removed.dispose();
  } finally {
    await fs.rm(repo, { recursive: true, force: true });
  }
});

test('parallel modify in a non-git multi-repo ignores build outputs without conflicts', async () => {
  const repo = await tempDir('flare-nongit-merge-ignore-');
  try {
    await fs.writeFile(path.join(repo, '.gitignore'), 'dist/\nbuild/\n*.pyc\n');
    await fs.writeFile(path.join(repo, 'one.txt'), 'one\n');
    await fs.writeFile(path.join(repo, 'two.txt'), 'two\n');
    const first = makeWorkspace(repo);
    const second = makeWorkspace(repo);
    await first.write('dist/bundle.js', 'first build\n');
    await first.write('build/a.js', 'first build\n');
    await first.write('drop.pyc', 'first pyc\n');
    await first.edit('one.txt', 'one', 'ONE');
    await second.write('dist/bundle.js', 'second build\n');
    await second.write('build/b.js', 'second build\n');
    await second.write('drop.pyc', 'second pyc\n');
    await second.edit('two.txt', 'two', 'TWO');

    assert.deepEqual((await first.changedFiles()).map(change => change.rel), ['one.txt']);
    assert.deepEqual((await second.changedFiles()).map(change => change.rel), ['two.txt']);
    const merged = await mergeModifyWorkspaces(repo, [first, second]);
    assert.deepEqual(merged.conflicts, []);
    assert.deepEqual(merged.modified_paths, ['one.txt', 'two.txt']);
    assert.equal(await fs.readFile(path.join(repo, 'one.txt'), 'utf8'), 'ONE\n');
    assert.equal(await fs.readFile(path.join(repo, 'two.txt'), 'utf8'), 'TWO\n');
    await first.dispose();
    await second.dispose();
  } finally {
    await fs.rm(repo, { recursive: true, force: true });
  }
});

test('subdirectory grep honors ancestor .ignore and .gitignore files', async () => {
  const parent = await tempDir('flare-grep-ancestors-');
  try {
    await fs.writeFile(path.join(parent, '.gitignore'), '*.log\nignored-dir/\n!keep.log\n');
    await fs.writeFile(path.join(parent, '.ignore'), 'root-only.txt\n');
    await fs.mkdir(path.join(parent, 'src', 'ignored-dir'), { recursive: true });
    await fs.mkdir(path.join(parent, 'src', 'sub'), { recursive: true });
    await fs.writeFile(path.join(parent, 'src', '.gitignore'), 'local.js\n');
    await fs.writeFile(path.join(parent, 'src', '.ignore'), 'src-ignored.txt\n');
    await fs.writeFile(path.join(parent, 'src', 'app.js'), 'needle app\n');
    await fs.writeFile(path.join(parent, 'src', 'skip.log'), 'needle skip\n');
    await fs.writeFile(path.join(parent, 'src', 'keep.log'), 'needle keep\n');
    await fs.writeFile(path.join(parent, 'src', 'root-only.txt'), 'needle root-only\n');
    await fs.writeFile(path.join(parent, 'src', 'ignored-dir', 'x.txt'), 'needle ignored-dir\n');
    await fs.writeFile(path.join(parent, 'src', 'local.js'), 'needle local\n');
    await fs.writeFile(path.join(parent, 'src', 'src-ignored.txt'), 'needle src-ignored\n');
    await fs.writeFile(path.join(parent, 'src', 'sub', '.gitignore'), 'deep.js\n');
    await fs.writeFile(path.join(parent, 'src', 'sub', '.ignore'), 'ign.txt\n');
    await fs.writeFile(path.join(parent, 'src', 'sub', 'ok.txt'), 'needle ok\n');
    await fs.writeFile(path.join(parent, 'src', 'sub', 'deep.js'), 'needle deep\n');
    await fs.writeFile(path.join(parent, 'src', 'sub', 'ign.txt'), 'needle ign\n');

    await fs.mkdir(path.join(parent, 'repo-a', 'src', 'sub'), { recursive: true });
    git(path.join(parent, 'repo-a'), ['init', '-q']);
    await fs.writeFile(path.join(parent, 'repo-a', '.gitignore'), 'local.js\n');
    await fs.writeFile(path.join(parent, 'repo-a', 'src', '.ignore'), 'src-ignored.txt\n');
    await fs.writeFile(path.join(parent, 'repo-a', 'src', 'app.js'), 'needle app\n');
    await fs.writeFile(path.join(parent, 'repo-a', 'src', 'skip.log'), 'needle skip\n');
    await fs.writeFile(path.join(parent, 'repo-a', 'src', 'keep.log'), 'needle keep\n');
    await fs.writeFile(path.join(parent, 'repo-a', 'src', 'local.js'), 'needle local\n');
    await fs.writeFile(path.join(parent, 'repo-a', 'src', 'src-ignored.txt'), 'needle src-ignored\n');
    await fs.writeFile(path.join(parent, 'repo-a', 'src', 'sub', 'ok.txt'), 'needle ok\n');

    const workspace = makeWorkspace(parent);
    try {
      const src = await workspace.grep({ pattern: 'needle', path: 'src' });
      assert.equal(src.isError, false, src.content);
      assert.deepEqual(src.content.split('\n'), [
        'src/app.js:1:needle app',
        'src/keep.log:1:needle keep',
        'src/sub/ok.txt:1:needle ok',
      ]);
      const repoASrc = await workspace.grep({ pattern: 'needle', path: 'repo-a/src' });
      assert.equal(repoASrc.isError, false, repoASrc.content);
      assert.deepEqual(repoASrc.content.split('\n'), [
        'repo-a/src/app.js:1:needle app',
        'repo-a/src/keep.log:1:needle keep',
        'repo-a/src/sub/ok.txt:1:needle ok',
      ]);
      const nestedSub = await workspace.grep({ pattern: 'needle', path: 'src/sub' });
      assert.equal(nestedSub.isError, false, nestedSub.content);
      assert.deepEqual(nestedSub.content.split('\n'), ['src/sub/ok.txt:1:needle ok']);
    } finally {
      await workspace.dispose();
    }
  } finally {
    await fs.rm(parent, { recursive: true, force: true });
  }
});

test('outer-ignored nested git repo works in grep, diff and parallel modify while honoring its .gitignore', async () => {
  const parent = await tempDir('flare-nested-outer-ignored-');
  const sub = path.join(parent, 'sub-ignored');
  try {
    await fs.writeFile(path.join(parent, '.gitignore'), 'sub-ignored/\n');
    await fs.mkdir(path.join(sub, 'src'), { recursive: true });
    await fs.mkdir(path.join(sub, 'build'), { recursive: true });
    git(sub, ['init', '-q']);
    git(sub, ['config', 'user.email', 't@t']);
    git(sub, ['config', 'user.name', 't']);
    await fs.writeFile(path.join(sub, '.gitignore'), 'build/\n');
    await fs.writeFile(path.join(sub, 'app.txt'), 'needle app\n');
    await fs.writeFile(path.join(sub, 'src', 'x.txt'), 'needle src\n');
    await fs.writeFile(path.join(sub, 'build', 'out.txt'), 'needle build\n');

    const workspace = makeWorkspace(parent);
    try {
      const grepApp = await workspace.grep({ pattern: 'needle', path: 'sub-ignored' });
      assert.equal(grepApp.isError, false, grepApp.content);
      assert.deepEqual(grepApp.content.split('\n'), [
        'sub-ignored/app.txt:1:needle app',
        'sub-ignored/src/x.txt:1:needle src',
      ]);
      const grepSrc = await workspace.grep({ pattern: 'needle', path: 'sub-ignored/src' });
      assert.equal(grepSrc.isError, false, grepSrc.content);
      assert.deepEqual(grepSrc.content.split('\n'), ['sub-ignored/src/x.txt:1:needle src']);

      await workspace.write('sub-ignored/app.txt', 'changed app\n');
      await workspace.write('sub-ignored/build/out.txt', 'changed build\n');
      assert.deepEqual((await workspace.changedFiles()).map(change => change.rel), ['sub-ignored/app.txt']);
      assert.deepEqual((await workspace.diff()).files.map(file => file.rel_path), ['sub-ignored/app.txt']);
    } finally {
      await workspace.dispose();
    }

    const first = makeWorkspace(parent);
    const second = makeWorkspace(parent);
    await first.write('sub-ignored/app.txt', 'first app\n');
    await first.write('sub-ignored/build/out.txt', 'first build\n');
    await second.write('sub-ignored/src/x.txt', 'second src\n');
    await second.write('sub-ignored/build/out.txt', 'second build\n');
    assert.deepEqual((await first.changedFiles()).map(change => change.rel), ['sub-ignored/app.txt']);
    assert.deepEqual((await second.changedFiles()).map(change => change.rel), ['sub-ignored/src/x.txt']);
    const merged = await mergeModifyWorkspaces(parent, [first, second]);
    assert.deepEqual(merged.conflicts, []);
    assert.deepEqual(merged.modified_paths, ['sub-ignored/app.txt', 'sub-ignored/src/x.txt']);
    assert.equal(await fs.readFile(path.join(sub, 'app.txt'), 'utf8'), 'first app\n');
    assert.equal(await fs.readFile(path.join(sub, 'src', 'x.txt'), 'utf8'), 'second src\n');
    await first.dispose();
    await second.dispose();
  } finally {
    await fs.rm(parent, { recursive: true, force: true });
  }
});

test('outer git check-ignore does not hide edits inside an ignored nested git repo', async () => {
  const parent = await tempDir('flare-nested-outer-git-');
  const sub = path.join(parent, 'sub-ignored');
  try {
    git(parent, ['init', '-q']);
    git(parent, ['config', 'user.email', 't@t']);
    git(parent, ['config', 'user.name', 't']);
    await fs.writeFile(path.join(parent, '.gitignore'), 'sub-ignored/\n');
    await fs.writeFile(path.join(parent, 'outer.txt'), 'outer\n');
    git(parent, ['add', '.gitignore', 'outer.txt']);
    git(parent, ['commit', '-qm', 'outer']);
    await fs.mkdir(path.join(sub, 'src'), { recursive: true });
    await fs.mkdir(path.join(sub, 'build'), { recursive: true });
    git(sub, ['init', '-q']);
    git(sub, ['config', 'user.email', 't@t']);
    git(sub, ['config', 'user.name', 't']);
    await fs.writeFile(path.join(sub, '.gitignore'), 'build/\n');
    await fs.writeFile(path.join(sub, 'app.txt'), 'needle app\n');
    await fs.writeFile(path.join(sub, 'src', 'x.txt'), 'needle src\n');
    await fs.writeFile(path.join(sub, 'build', 'out.txt'), 'needle build\n');

    const workspace = makeWorkspace(parent);
    try {
      const grep = await workspace.grep({ pattern: 'needle', path: 'sub-ignored' });
      assert.equal(grep.isError, false, grep.content);
      assert.deepEqual(grep.content.split('\n'), [
        'sub-ignored/app.txt:1:needle app',
        'sub-ignored/src/x.txt:1:needle src',
      ]);
      await workspace.write('sub-ignored/app.txt', 'changed app\n');
      await workspace.write('sub-ignored/build/out.txt', 'changed build\n');
      assert.deepEqual((await workspace.changedFiles()).map(change => change.rel), ['sub-ignored/app.txt']);
      assert.deepEqual((await workspace.diff()).files.map(file => file.rel_path), ['sub-ignored/app.txt']);
    } finally {
      await workspace.dispose();
    }
  } finally {
    await fs.rm(parent, { recursive: true, force: true });
  }
});
