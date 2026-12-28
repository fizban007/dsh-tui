import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { makeWorkspace, requireOverlayShell } from './support/workspaces.mjs';

async function tempDir(prefix) {
  return await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), prefix)));
}

/** Run a host git command with user config; GIT_OPTIONAL_LOCKS=1 lets status refresh the index. */
const hostGit = (cwd, args, env = {}) => execFileSync(
  'git',
  ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args],
  { cwd, encoding: 'utf8', env: { ...process.env, GIT_OPTIONAL_LOCKS: '1', ...env } },
);

async function exists(target) {
  return await fs.lstat(target).then(() => true, () => false);
}

const indexOf = async (repo) => await fs.readFile(path.join(repo, '.git', 'index'));

async function makeIncidentRepo(prefix) {
  const repo = await tempDir(prefix);
  await fs.mkdir(path.join(repo, 'shaders'), { recursive: true });
  await fs.writeFile(path.join(repo, 'shaders/aemeath_fx.glsl'), 'void main() {}\n');
  await fs.writeFile(path.join(repo, 'serve.py'), 'print("old")\n');
  await fs.writeFile(path.join(repo, 'README.md'), 'old readme\n');
  hostGit(repo, ['init', '-q', '-b', 'main']);
  hostGit(repo, ['add', '-A']);
  hostGit(repo, ['commit', '-qm', 'init']);
  return repo;
}

async function makeNestedRepo(prefix) {
  const parent = await tempDir(prefix);
  const nested = path.join(parent, 'repo-a');
  await fs.mkdir(nested, { recursive: true });
  await fs.writeFile(path.join(nested, 'a.txt'), 'base\n');
  await fs.writeFile(path.join(nested, 'b.txt'), 'clean\n');
  hostGit(nested, ['init', '-q', '-b', 'main']);
  hostGit(nested, ['add', '-A']);
  hostGit(nested, ['commit', '-qm', 'init']);
  return { parent, nested };
}

async function makeLiveIndexStale(repo, rel = 'shaders/aemeath_fx.glsl') {
  const file = path.join(repo, rel);
  const stat = await fs.stat(file);
  const future = new Date(stat.mtimeMs + 5000);
  await fs.utimes(file, future, future);
}

test('reported incident: overlay stat refresh plus host git diff lands worker edits and leaves live index untouched (Option 3)', async (t) => {
  const repo = await makeIncidentRepo('flare-overlay-index-incident-');
  try {
    await makeLiveIndexStale(repo);
    const workspace = makeWorkspace(repo);
    if (!(await requireOverlayShell(t, workspace))) return;

    const wroteServe = await workspace.write('serve.py', 'print("new")\n');
    assert.equal(wroteServe.isError, false, wroteServe.content);
    const wroteReadme = await workspace.write('README.md', 'new readme\n');
    assert.equal(wroteReadme.isError, false, wroteReadme.content);

    const workerShell = await workspace.shell(
      'touch shaders/aemeath_fx.glsl && git status --short && git diff --stat',
      '.', 30,
    );
    assert.equal(workerShell.isError, false, workerShell.content);
    assert.equal(await exists(path.join(workspace.upper, '.git/index')), true,
      'the overlay git diff copies up a stat-only .git/index');

    const liveBeforeHost = await indexOf(repo);
    // The same neutral read-only diff command dsh-tui's `/diff` runs; it refreshes the
    // live repository's index stat cache as a side effect.
    hostGit(repo, [
      'diff', '--no-ext-diff', '--no-textconv', '--ignore-submodules=dirty',
      '--submodule=short', '--no-color', '--unified=3',
    ]);
    const liveAfterHost = await indexOf(repo);
    assert.equal(liveBeforeHost.equals(liveAfterHost), false,
      'host git diff refreshed the live index stat cache');

    const applied = await workspace.applyToRepo();
    assert.deepEqual(applied.conflicts, [], JSON.stringify(applied.conflicts));
    assert.deepEqual(applied.modified_paths, ['README.md', 'serve.py']);
    assert.equal(applied.unpreserved, undefined);
    assert.deepEqual(await indexOf(repo), liveAfterHost,
      'apply leaves the live .git/index byte-untouched');
    assert.equal(await fs.readFile(path.join(repo, 'serve.py'), 'utf8'), 'print("new")\n');
    assert.equal(await fs.readFile(path.join(repo, 'README.md'), 'utf8'), 'new readme\n');
    assert.equal(hostGit(repo, ['ls-files', '-u']), '');
    assert.equal(hostGit(repo, ['diff', '--cached', '--stat']), '');
  } finally {
    await fs.rm(repo, { recursive: true, force: true });
  }
});

test('single worker stat-cache-only refresh lands cleanly without overwriting live .git/index', async (t) => {
  const repo = await makeIncidentRepo('flare-overlay-index-single-');
  try {
    const workspace = makeWorkspace(repo);
    if (!(await requireOverlayShell(t, workspace))) return;

    await workspace.write('serve.py', 'print("single new")\n');
    await workspace.write('README.md', 'single readme\n');
    const workerShell = await workspace.shell(
      'touch shaders/aemeath_fx.glsl && git status --short && git diff --stat',
      '.', 30,
    );
    assert.equal(workerShell.isError, false, workerShell.content);
    assert.equal(await exists(path.join(workspace.upper, '.git/index')), true,
      'the worker upper .git/index exists (stat-cache refresh)');
    const upperGit = await workspace.collectUpperGitMutations();
    assert.equal(upperGit.hasIndex, false, 'a stat-only upper index is not a git mutation');
    assert.equal(upperGit.hasMutations, false);

    const liveBefore = await indexOf(repo);
    const applied = await workspace.applyToRepo();
    assert.deepEqual(applied.conflicts, [], JSON.stringify(applied.conflicts));
    assert.deepEqual(applied.modified_paths, ['README.md', 'serve.py']);
    assert.deepEqual(await indexOf(repo), liveBefore,
      'a stat-only upper index never rewrites the live .git/index');
    assert.equal(await fs.readFile(path.join(repo, 'serve.py'), 'utf8'), 'print("single new")\n');
    assert.equal(await fs.readFile(path.join(repo, 'README.md'), 'utf8'), 'single readme\n');
  } finally {
    await fs.rm(repo, { recursive: true, force: true });
  }
});

test('held live .git/index.lock does not block a worker whose upper index only had a stat refresh', async (t) => {
  const repo = await makeIncidentRepo('flare-overlay-index-lock-');
  try {
    const workspace = makeWorkspace(repo);
    if (!(await requireOverlayShell(t, workspace))) return;

    await workspace.write('serve.py', 'print("unlocked")\n');
    const workerShell = await workspace.shell(
      'touch shaders/aemeath_fx.glsl && git status --short && git diff --stat',
      '.', 30,
    );
    assert.equal(workerShell.isError, false, workerShell.content);
    assert.equal(await exists(path.join(workspace.upper, '.git/index')), true);

    const lockPath = path.join(repo, '.git/index.lock');
    await fs.writeFile(lockPath, 'foreign-lock');
    const liveBefore = await indexOf(repo);
    const applied = await workspace.applyToRepo();
    assert.deepEqual(applied.conflicts, [], JSON.stringify(applied.conflicts));
    assert.deepEqual(applied.modified_paths, ['serve.py']);
    assert.equal(await fs.readFile(path.join(repo, 'serve.py'), 'utf8'), 'print("unlocked")\n');
    assert.deepEqual(await indexOf(repo), liveBefore);
    assert.equal(await fs.readFile(lockPath, 'utf8'), 'foreign-lock',
      'the apply never touches the foreign lock');
  } finally {
    await fs.rm(repo, { recursive: true, force: true });
  }
});

test('worker stat-only refresh plus a host real git add lands worker edits and preserves host staging', async (t) => {
  const repo = await makeIncidentRepo('flare-overlay-index-host-stage-');
  try {
    const workspace = makeWorkspace(repo);
    if (!(await requireOverlayShell(t, workspace))) return;

    await workspace.write('serve.py', 'print("worker edit")\n');
    const workerShell = await workspace.shell(
      'touch shaders/aemeath_fx.glsl && git status --short && git diff --stat',
      '.', 30,
    );
    assert.equal(workerShell.isError, false, workerShell.content);
    assert.equal(await exists(path.join(workspace.upper, '.git/index')), true);

    await fs.writeFile(path.join(repo, 'README.md'), 'host staged readme\n');
    hostGit(repo, ['add', 'README.md']);
    const liveStaged = await indexOf(repo);
    assert.equal(liveStaged.equals(workspace.gitIndexBase), false);

    const applied = await workspace.applyToRepo();
    assert.deepEqual(applied.conflicts, [], JSON.stringify(applied.conflicts));
    assert.deepEqual(applied.modified_paths, ['serve.py']);
    assert.equal(await fs.readFile(path.join(repo, 'serve.py'), 'utf8'), 'print("worker edit")\n');
    assert.deepEqual(await indexOf(repo), liveStaged,
      'the host staged index is preserved byte for byte');
    assert.equal(hostGit(repo, ['show', ':README.md']), 'host staged readme\n');
  } finally {
    await fs.rm(repo, { recursive: true, force: true });
  }
});

test('worker real git add plus host stat-only refresh lands the worker staged index cleanly', async (t) => {
  const repo = await makeIncidentRepo('flare-overlay-index-worker-add-');
  try {
    const workspace = makeWorkspace(repo);
    if (!(await requireOverlayShell(t, workspace))) return;

    await workspace.write('serve.py', 'print("worker staged")\n');
    const workerShell = await workspace.shell('git add serve.py', '.', 30);
    assert.equal(workerShell.isError, false, workerShell.content);
    assert.equal(await exists(path.join(workspace.upper, '.git/index')), true);
    assert.equal((await workspace.collectUpperGitMutations()).hasIndex, true,
      'a real staged index is a semantic mutation');

    // Host-only stat refresh of the live index (same bytes, newer mtime): semantic compare
    // must allow the worker's staging to publish.
    await makeLiveIndexStale(repo, 'README.md');
    hostGit(repo, ['status', '--short']);
    const liveAfterHost = await indexOf(repo);
    assert.equal(liveAfterHost.equals(workspace.gitIndexBase), false,
      'host status refreshed the live index stat cache');

    const applied = await workspace.applyToRepo();
    assert.deepEqual(applied.conflicts, [], JSON.stringify(applied.conflicts));
    assert.deepEqual(applied.modified_paths, ['serve.py']);
    assert.equal(await fs.readFile(path.join(repo, 'serve.py'), 'utf8'), 'print("worker staged")\n');
    assert.equal(hostGit(repo, ['show', ':serve.py']), 'print("worker staged")\n');
    assert.equal(hostGit(repo, ['diff', '--cached', '--name-only']).trim(), 'serve.py');
  } finally {
    await fs.rm(repo, { recursive: true, force: true });
  }
});

test('worker real git add plus host real git add still fails closed with a staging conflict', async (t) => {
  const repo = await makeIncidentRepo('flare-overlay-index-conflict-');
  try {
    const workspace = makeWorkspace(repo);
    if (!(await requireOverlayShell(t, workspace))) return;

    await workspace.write('serve.py', 'print("worker staged")\n');
    const workerShell = await workspace.shell('git add serve.py', '.', 30);
    assert.equal(workerShell.isError, false, workerShell.content);

    await fs.writeFile(path.join(repo, 'README.md'), 'host staged\n');
    hostGit(repo, ['add', 'README.md']);
    const liveStaged = await indexOf(repo);

    const applied = await workspace.applyToRepo();
    const conflict = applied.conflicts.find(entry => entry.rel === '.git/index');
    assert.ok(conflict !== undefined, JSON.stringify(applied.conflicts));
    assert.equal(conflict.kind, 'structural');
    assert.equal(conflict.reason,
      'staging conflict — the repository git index changed while this worker ran; kept the live checkout untouched');
    assert.deepEqual(conflict.candidates, []);
    assert.equal(applied.unpreserved, true);
    assert.deepEqual(applied.modified_paths, []);
    assert.equal(await fs.readFile(path.join(repo, 'serve.py'), 'utf8'), 'print("old")\n');
    assert.deepEqual(await indexOf(repo), liveStaged);
    assert.equal(hostGit(repo, ['show', ':README.md']), 'host staged\n');
    assert.equal(hostGit(repo, ['show', ':serve.py']), 'print("old")\n');
  } finally {
    await fs.rm(repo, { recursive: true, force: true });
  }
});

test('nested stat-only git status/diff refresh stays benign and leaves live nested index untouched', async (t) => {
  const { parent, nested } = await makeNestedRepo('flare-overlay-index-nested-stat-');
  try {
    const liveIndexBefore = await fs.readFile(path.join(nested, '.git/index'));
    const workspace = makeWorkspace(parent);
    if (!(await requireOverlayShell(t, workspace))) return;

    const wrote = await workspace.write('repo-a/a.txt', 'worker change\n');
    assert.equal(wrote.isError, false, wrote.content);
    const workerShell = await workspace.shell(
      // Touching a clean tracked file makes `git diff` refresh its stat cache and copy up
      // the nested index; `GIT_OPTIONAL_LOCKS=0` keeps `git status` from doing so itself.
      'cd repo-a && touch b.txt && git status --short && git diff --stat',
      '.', 30,
    );
    assert.equal(workerShell.isError, false, workerShell.content);
    assert.equal(await exists(path.join(workspace.upper, 'repo-a/.git/index')), true);

    const applied = await workspace.applyToRepo();
    assert.deepEqual(applied.conflicts, [], JSON.stringify(applied.conflicts));
    assert.deepEqual(applied.modified_paths, ['repo-a/a.txt']);
    assert.equal(await fs.readFile(path.join(nested, 'a.txt'), 'utf8'), 'worker change\n');
    assert.deepEqual(await fs.readFile(path.join(nested, '.git/index')), liveIndexBefore,
      'the live nested index is untouched');
  } finally {
    await fs.rm(parent, { recursive: true, force: true });
  }
});

test('nested index-only semantic mutations emit the skipped nested git metadata notice', async (t) => {
  for (const [label, command] of [
    ['git rm --cached', 'cd repo-a && git rm -q --cached a.txt'],
    ['skip-worktree', 'cd repo-a && git update-index --skip-worktree a.txt'],
  ]) {
    const { parent, nested } = await makeNestedRepo(`flare-overlay-index-nested-${label.replace(/[^a-z]+/gi, '-')}-`);
    try {
      const liveIndexBefore = await fs.readFile(path.join(nested, '.git/index'));
      const workspace = makeWorkspace(parent);
      if (!(await requireOverlayShell(t, workspace))) return;

      const workerShell = await workspace.shell(command, '.', 30);
      assert.equal(workerShell.isError, false, `${label}: ${workerShell.content}`);
      assert.deepEqual(await fs.readdir(path.join(workspace.upper, 'repo-a/.git')), ['index'],
        `${label}: only the nested index was copied up`);

      const applied = await workspace.applyToRepo();
      const notice = applied.conflicts.find(entry => entry.rel === 'repo-a/.git');
      assert.ok(notice !== undefined, `${label}: ${JSON.stringify(applied.conflicts)}`);
      assert.equal(notice.kind, 'git');
      assert.equal(notice.reason,
        'skipped git metadata changes in nested repo repo-a/.git — run git commands directly in repo-a or use /cd repo-a');
      assert.deepEqual(notice.candidates, []);
      assert.deepEqual(await fs.readFile(path.join(nested, '.git/index')), liveIndexBefore,
        `${label}: the live nested index is untouched`);
    } finally {
      await fs.rm(parent, { recursive: true, force: true });
    }
  }
});

test('worker shell exports GIT_OPTIONAL_LOCKS=0 so git status avoids copy-up while add and commit still work', async (t) => {
  const repo = await makeIncidentRepo('flare-overlay-index-env-');
  try {
    const workspace = makeWorkspace(repo);
    if (!(await requireOverlayShell(t, workspace))) return;

    const envResult = await workspace.shell('printf "%s" "${GIT_OPTIONAL_LOCKS}"', '.', 30);
    assert.equal(envResult.isError, false, envResult.content);
    assert.equal(envResult.content.split('\n')[0], '0', envResult.content);

    const status = await workspace.shell('git status --short', '.', 30);
    assert.equal(status.isError, false, status.content);
    assert.equal(await exists(path.join(workspace.upper, '.git')), false,
      'GIT_OPTIONAL_LOCKS=0 git status does not copy up .git/index');

    await workspace.write('serve.py', 'print("committed")\n');
    const committed = await workspace.shell(
      'git add serve.py && git -c user.name=w -c user.email=w@w commit -qm worker',
      '.', 30,
    );
    assert.equal(committed.isError, false, committed.content);
    const applied = await workspace.applyToRepo();
    assert.deepEqual(applied.conflicts, [], JSON.stringify(applied.conflicts));
    assert.ok(applied.modified_paths.includes('serve.py'));
    assert.match(hostGit(repo, ['log', '--oneline', '--all', '-2']), /worker/);
    assert.equal(await fs.readFile(path.join(repo, 'serve.py'), 'utf8'), 'print("committed")\n');
    assert.equal(hostGit(repo, ['status', '--short']), '');
  } finally {
    await fs.rm(repo, { recursive: true, force: true });
  }
});
