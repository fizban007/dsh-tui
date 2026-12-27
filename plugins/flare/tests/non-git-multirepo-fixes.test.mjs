import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { makeWorkspace, requireOverlayShell } from './support/workspaces.mjs';
import { OverlayWorkspace } from '../src/workspaces.js';
import { runWorker } from '../src/worker.js';

const git = (cwd, args) => execFileSync(
  'git',
  ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args],
  { cwd, encoding: 'utf8' },
);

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
    git(repoA, ['init', '-q']);
    git(repoA, ['add', '-A']);
    git(repoA, ['commit', '-qm', 'init']);
    const headBefore = await fs.readFile(path.join(repoA, '.git', 'HEAD'));
    const indexBefore = await fs.readFile(path.join(repoA, '.git', 'index'));

    const workspace = makeWorkspace(parent);
    if (!(await requireOverlayShell(t, workspace))) return;
    const wrote = await workspace.write('repo-a/a.txt', 'worker change\n');
    assert.equal(wrote.isError, false, wrote.content);
    const status = await workspace.shell('cd repo-a && git status --short && git diff --stat', '.', 30);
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
