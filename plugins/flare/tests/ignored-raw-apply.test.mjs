import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { makeWorkspace, requireOverlayShell } from './support/workspaces.mjs';
import { mergeModifyWorkspaces } from '../src/merge.js';

/** A canonical scratch repository directory. */
async function makeRepo(prefix) {
  return await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), prefix)));
}

/** Run a host git command in `repo`. */
function gitSync(repo, ...args) {
  return execFileSync('git', args, { cwd: repo, encoding: 'utf8' });
}

/** Whether a runnable `python3` is available for the explicit-bytecode regression. */
function python3Available() {
  const probe = spawnSync('python3', ['-c', 'import sys'], { stdio: 'ignore' });
  return probe.status === 0;
}

/** Recursively list every conflict-candidate file under `root`. */
async function conflictFiles(root) {
  const found = [];
  const walk = async (dir, relDir) => {
    const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (entry.name === '.git') continue;
      const rel = relDir.length > 0 ? `${relDir}/${entry.name}` : entry.name;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) await walk(full, rel);
      else if (/\.conflict(?:\.\d+)?$/.test(entry.name)) found.push(rel);
    }
  };
  await walk(root, '');
  return found.sort();
}

/** Write a map of repo-relative path -> content under `root`. */
async function writeFiles(root, files) {
  for (const [rel, content] of Object.entries(files)) {
    const target = path.join(root, rel);
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, content);
  }
}

test('shell writes into .venv, target and node_modules land cleanly on single apply', async (t) => {
  // The marimo failure mode: pre-existing live files inside always-ignored dependency trees
  // have no recorded base snapshot, so the old walk emitted `.conflict` storms for every
  // overwritten file. Raw apply overwrites them with zero conflicts.
  const repo = await makeRepo('flare-raw-venv-');
  try {
    gitSync(repo, 'init', '-q');
    await writeFiles(repo, {
      '.gitignore': '.venv/\ntarget/\nnode_modules/\n',
      'app.txt': 'one\n',
      '.venv/lib/site.py': 'old dependency\n',
      'target/debug/out.txt': 'old build\n',
      'node_modules/pkg/index.js': 'old dependency\n',
    });
    gitSync(repo, 'add', '-A');
    gitSync(repo, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'init');

    const workspace = makeWorkspace(repo);
    if (!(await requireOverlayShell(t, workspace))) return;
    const shelled = await workspace.shell([
      "printf 'new dependency\\n' > .venv/lib/site.py",
      "printf 'new build\\n' > target/debug/out.txt",
      "printf 'new dependency\\n' > node_modules/pkg/index.js",
      "printf 'fresh\\n' > node_modules/pkg/new.js",
    ].join(' && '), '.', 30);
    assert.equal(shelled.isError, false, shelled.content);
    assert.equal((await workspace.edit('app.txt', 'one', 'two')).isError, false);

    const applied = await workspace.applyToRepo();
    assert.deepEqual(applied.conflicts, [], JSON.stringify(applied.conflicts));
    assert.deepEqual(applied.modified_paths, ['app.txt']);
    assert.equal(await fs.readFile(path.join(repo, 'app.txt'), 'utf8'), 'two\n');
    assert.equal(await fs.readFile(path.join(repo, '.venv', 'lib', 'site.py'), 'utf8'), 'new dependency\n');
    assert.equal(await fs.readFile(path.join(repo, 'target', 'debug', 'out.txt'), 'utf8'), 'new build\n');
    assert.equal(await fs.readFile(path.join(repo, 'node_modules', 'pkg', 'index.js'), 'utf8'), 'new dependency\n');
    assert.equal(await fs.readFile(path.join(repo, 'node_modules', 'pkg', 'new.js'), 'utf8'), 'fresh\n');
    assert.deepEqual(await conflictFiles(repo), []);
  } finally {
    await fs.rm(repo, { recursive: true, force: true });
  }
});

test('explicit bytecode outputs land raw in single apply while parallel merge discards them', async (t) => {
  if (!python3Available()) {
    t.skip('python3 is unavailable in this environment');
    return;
  }
  for (const mode of ['single', 'parallel']) {
    const repo = await makeRepo(`flare-raw-bytes-${mode}-`);
    try {
      gitSync(repo, 'init', '-q');
      await writeFiles(repo, {
        '.gitignore': '__pycache__/\n*.pyc\n*.pyo\n',
        'a.py': 'VALUE = 1\n',
        'b.py': 'VALUE = 1\n',
      });
      gitSync(repo, 'add', '-A');
      gitSync(repo, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'init');

      const first = makeWorkspace(repo);
      if (!(await requireOverlayShell(t, first))) return;
      const shelled = await first.shell([
        'PYTHONDONTWRITEBYTECODE=0 python3 -c "import a"',
        'python3 -m py_compile a.py',
        "printf 'standalone pyc\\n' > standalone.pyc",
        "printf 'standalone pyo\\n' > standalone.pyo",
      ].join(' && '), '.', 30);
      assert.equal(shelled.isError, false, shelled.content);
      assert.equal((await first.edit('a.py', 'VALUE = 1', 'VALUE = 2')).isError, false);

      if (mode === 'single') {
        const applied = await first.applyToRepo();
        assert.deepEqual(applied.conflicts, [], JSON.stringify(applied.conflicts));
        assert.deepEqual(applied.modified_paths, ['a.py']);
        assert.equal(await fs.readFile(path.join(repo, 'a.py'), 'utf8'), 'VALUE = 2\n');
        const cache = await fs.readdir(path.join(repo, '__pycache__')).catch(() => []);
        assert.equal(cache.some(name => name.endsWith('.pyc')), true, 'generated bytecode lands raw');
        assert.equal(await fs.readFile(path.join(repo, 'standalone.pyc'), 'utf8'), 'standalone pyc\n');
        assert.equal(await fs.readFile(path.join(repo, 'standalone.pyo'), 'utf8'), 'standalone pyo\n');
        assert.deepEqual(await conflictFiles(repo), []);
      } else {
        const second = makeWorkspace(repo);
        await fs.mkdir(path.join(second.upper, '__pycache__'), { recursive: true });
        await fs.writeFile(path.join(second.upper, '__pycache__', 'second.pyc'), 'second cache\n');
        await fs.writeFile(path.join(second.upper, 'second.pyc'), 'second standalone\n');
        assert.equal((await second.edit('b.py', 'VALUE = 1', 'VALUE = 3')).isError, false);
        const merged = await mergeModifyWorkspaces(repo, [first, second]);
        assert.deepEqual(merged.conflicts, [], JSON.stringify(merged.conflicts));
        assert.deepEqual([...merged.modified_paths].sort(), ['a.py', 'b.py']);
        assert.equal(await fs.readFile(path.join(repo, 'a.py'), 'utf8'), 'VALUE = 2\n');
        assert.equal(await fs.readFile(path.join(repo, 'b.py'), 'utf8'), 'VALUE = 3\n');
        await assert.rejects(fs.stat(path.join(repo, '__pycache__')));
        await assert.rejects(fs.stat(path.join(repo, 'standalone.pyc')));
        await assert.rejects(fs.stat(path.join(repo, 'standalone.pyo')));
        await assert.rejects(fs.stat(path.join(repo, 'second.pyc')));
        assert.deepEqual(await conflictFiles(repo), []);
      }
    } finally {
      await fs.rm(repo, { recursive: true, force: true });
    }
  }
});

test('ignored file over live directory and ignored directory over live file land raw', async () => {
  const repo = await makeRepo('flare-raw-replace-');
  try {
    gitSync(repo, 'init', '-q');
    await writeFiles(repo, { '.gitignore': 'fileout\ndirout/\n' });
    gitSync(repo, 'add', '.gitignore');
    gitSync(repo, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'init');
    await fs.mkdir(path.join(repo, 'fileout'), { recursive: true });
    await fs.writeFile(path.join(repo, 'fileout', 'saved.txt'), 'editor\n');
    await fs.writeFile(path.join(repo, 'dirout'), 'old live file\n');

    const workspace = makeWorkspace(repo);
    await fs.mkdir(path.join(workspace.upper, 'dirout'), { recursive: true });
    await fs.writeFile(path.join(workspace.upper, 'fileout'), 'worker file\n');
    await fs.writeFile(path.join(workspace.upper, 'dirout', 'x'), 'worker dir child\n');

    const applied = await workspace.applyToRepo();
    assert.deepEqual(applied.conflicts, [], JSON.stringify(applied.conflicts));
    assert.deepEqual(applied.modified_paths, []);
    assert.equal((await fs.lstat(path.join(repo, 'fileout'))).isFile(), true);
    assert.equal(await fs.readFile(path.join(repo, 'fileout'), 'utf8'), 'worker file\n');
    await assert.rejects(fs.stat(path.join(repo, 'fileout', 'saved.txt')),
      error => error.code === 'ENOENT' || error.code === 'ENOTDIR');
    assert.equal((await fs.lstat(path.join(repo, 'dirout'))).isDirectory(), true);
    assert.equal(await fs.readFile(path.join(repo, 'dirout', 'x'), 'utf8'), 'worker dir child\n');
    assert.deepEqual(await conflictFiles(repo), []);
  } finally {
    await fs.rm(repo, { recursive: true, force: true });
  }
});

test('mixed tracked and ignored children under a staged directory over an edited live file retain the overlay', async (t) => {
  const repo = await makeRepo('flare-raw-mixed-');
  try {
    gitSync(repo, 'init', '-q');
    await writeFiles(repo, { '.gitignore': '*.ignored\n', box: 'old\n' });
    gitSync(repo, 'add', '-A');
    gitSync(repo, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'init');
    const workspace = makeWorkspace(repo);
    if (!(await requireOverlayShell(t, workspace))) return;
    const staged = await workspace.shell(
      'rm box && mkdir box && echo T > box/tracked.txt && echo S > box/secret.ignored',
      '.', 30,
    );
    assert.equal(staged.isError, false, staged.content);
    await fs.writeFile(path.join(repo, 'box'), 'user\n');

    const applied = await workspace.applyToRepo();
    assert.equal(applied.unpreserved, true);
    assert.equal(await fs.readFile(path.join(repo, 'box'), 'utf8'), 'user\n', 'the live file stays');
    const conflict = applied.conflicts.find(entry => entry.rel === 'box' && /unapplied entries/.test(entry.reason));
    assert.ok(conflict !== undefined, JSON.stringify(applied.conflicts));
    assert.match(conflict.reason, /box\/secret\.ignored/);
    assert.equal(await fs.readFile(path.join(workspace.upper, 'box', 'secret.ignored'), 'utf8'), 'S\n');
  } finally {
    await fs.rm(repo, { recursive: true, force: true });
  }
});

test('raw ignored leaf and directory writes through escaping live symlinks are blocked', async () => {
  const repo = await makeRepo('flare-raw-escape-repo-');
  const outside = await makeRepo('flare-raw-escape-out-');
  try {
    gitSync(repo, 'init', '-q');
    await writeFiles(repo, { '.gitignore': '*.log\n' });
    gitSync(repo, 'add', '.gitignore');
    gitSync(repo, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'init');
    await fs.mkdir(path.join(repo, 'd'), { recursive: true });
    await fs.writeFile(path.join(outside, 'secret.txt'), 'outside\n');
    await fs.mkdir(path.join(outside, 'dir'), { recursive: true });
    await fs.symlink(path.join(outside, 'secret.txt'), path.join(repo, 'd', 'leaf.log'));
    await fs.symlink(path.join(outside, 'dir'), path.join(repo, 'd', 'escape'));

    const workspace = makeWorkspace(repo);
    await fs.mkdir(path.join(workspace.upper, 'd', 'escape'), { recursive: true });
    await fs.writeFile(path.join(workspace.upper, 'd', 'leaf.log'), 'worker leaf\n');
    await fs.writeFile(path.join(workspace.upper, 'd', 'escape', 'new.log'), 'worker dir\n');

    const applied = await workspace.applyToRepo();
    const blocked = applied.conflicts.filter(entry => entry.kind === 'symlink');
    assert.deepEqual(blocked.map(entry => entry.rel).sort(), ['d/escape', 'd/leaf.log']);
    for (const conflict of blocked) {
      assert.match(conflict.reason, /blocked write outside repository through symlink/);
      assert.deepEqual(conflict.candidates, []);
    }
    assert.equal(await fs.readFile(path.join(outside, 'secret.txt'), 'utf8'), 'outside\n');
    await assert.rejects(fs.stat(path.join(outside, 'dir', 'new.log')), { code: 'ENOENT' });
    assert.equal((await fs.lstat(path.join(repo, 'd', 'leaf.log'))).isSymbolicLink(), true);
    assert.equal((await fs.lstat(path.join(repo, 'd', 'escape'))).isSymbolicLink(), true);
  } finally {
    await fs.rm(repo, { recursive: true, force: true });
    await fs.rm(outside, { recursive: true, force: true });
  }
});

test('raw ignored files preserve upper mtime and detach hardlinked destinations', async () => {
  const repo = await makeRepo('flare-raw-mtime-');
  try {
    gitSync(repo, 'init', '-q');
    await writeFiles(repo, { '.gitignore': 'f\ng\n', f: 'old f\n', backup: 'old backup\n', g: 'old g\n' });
    await fs.rm(path.join(repo, 'f'));
    await fs.link(path.join(repo, 'backup'), path.join(repo, 'f'));
    assert.equal((await fs.lstat(path.join(repo, 'f'))).nlink, 2);
    const workspace = makeWorkspace(repo);
    await writeFiles(workspace.upper, { f: 'worker f\n', g: 'worker g\n' });
    const firstMtime = new Date('2001-02-03T04:05:06.000Z');
    const secondMtime = new Date('2002-03-04T05:06:07.000Z');
    await fs.utimes(path.join(workspace.upper, 'f'), firstMtime, firstMtime);
    await fs.utimes(path.join(workspace.upper, 'g'), secondMtime, secondMtime);

    const applied = await workspace.applyToRepo();
    assert.deepEqual(applied.conflicts, []);
    assert.equal(await fs.readFile(path.join(repo, 'f'), 'utf8'), 'worker f\n');
    assert.equal(await fs.readFile(path.join(repo, 'backup'), 'utf8'), 'old backup\n');
    assert.equal((await fs.lstat(path.join(repo, 'f'))).nlink, 1, 'the write landed on a fresh inode');
    assert.equal(await fs.readFile(path.join(repo, 'g'), 'utf8'), 'worker g\n');
    assert.equal((await fs.lstat(path.join(repo, 'f'))).mtimeMs, firstMtime.getTime());
    assert.equal((await fs.lstat(path.join(repo, 'g'))).mtimeMs, secondMtime.getTime());
  } finally {
    await fs.rm(repo, { recursive: true, force: true });
  }
});

test('ignored whiteouts and opaque ignored directories remove live entries raw', async () => {
  const repo = await makeRepo('flare-raw-opaque-');
  try {
    gitSync(repo, 'init', '-q');
    await writeFiles(repo, {
      '.gitignore': 'dist/\nbuild/\n',
      'dist/old.txt': 'old dist\n',
      'build/old.txt': 'old build\n',
      'build/sub/deep.txt': 'old deep\n',
    });
    gitSync(repo, 'add', '.gitignore');
    gitSync(repo, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'init');
    const workspace = makeWorkspace(repo);
    await fs.writeFile(path.join(workspace.upper, '.wh.dist'), '');
    await fs.mkdir(path.join(workspace.upper, 'build'), { recursive: true });
    await fs.writeFile(path.join(workspace.upper, 'build', '.wh..wh..opq'), '');
    await fs.writeFile(path.join(workspace.upper, 'build', 'new.txt'), 'new build\n');

    const applied = await workspace.applyToRepo();
    assert.deepEqual(applied.conflicts, [], JSON.stringify(applied.conflicts));
    assert.deepEqual(applied.modified_paths, []);
    await assert.rejects(fs.stat(path.join(repo, 'dist')), { code: 'ENOENT' });
    await assert.rejects(fs.stat(path.join(repo, 'build', 'old.txt')), { code: 'ENOENT' });
    await assert.rejects(fs.stat(path.join(repo, 'build', 'sub')), { code: 'ENOENT' });
    assert.equal(await fs.readFile(path.join(repo, 'build', 'new.txt'), 'utf8'), 'new build\n');
    assert.deepEqual(await conflictFiles(repo), []);
  } finally {
    await fs.rm(repo, { recursive: true, force: true });
  }
});

test('raw ignored symlink keeps a live directory holding a tracked change-set path', async () => {
  const repo = await makeRepo('flare-raw-symlink-tracked-');
  try {
    gitSync(repo, 'init', '-q');
    await writeFiles(repo, {
      '.gitignore': 'node_modules/\n',
      'node_modules/link/tracked.txt': 'old tracked\n',
      'node_modules/link/keep.txt': 'keep\n',
    });
    gitSync(repo, 'add', '.gitignore');
    gitSync(repo, 'add', '-f', 'node_modules/link/tracked.txt');
    gitSync(repo, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'init');

    const workspace = makeWorkspace(repo);
    await fs.mkdir(path.join(workspace.upper, 'node_modules'), { recursive: true });
    await fs.symlink('target.txt', path.join(workspace.upper, 'node_modules', 'link'));
    const changes = await workspace.changedFiles();
    assert.equal(changes.some(change => change.rel === 'node_modules/link/tracked.txt'), true,
      JSON.stringify(changes));

    const applied = await workspace.applyToRepo();
    const conflict = applied.conflicts.find(entry => entry.rel === 'node_modules/link');
    assert.ok(conflict !== undefined, JSON.stringify(applied.conflicts));
    assert.equal(conflict.kind, 'structural');
    assert.match(conflict.reason, /the repository holds a directory at node_modules\/link/);
    assert.equal((await fs.lstat(path.join(repo, 'node_modules', 'link'))).isDirectory(), true,
      'the live directory holding a tracked change-set path stays intact');
    assert.equal(await fs.readFile(path.join(repo, 'node_modules', 'link', 'keep.txt'), 'utf8'), 'keep\n');
    assert.equal((await fs.lstat(path.join(workspace.upper, 'node_modules', 'link'))).isSymbolicLink(), true);
  } finally {
    await fs.rm(repo, { recursive: true, force: true });
  }
});

test('ignored directory whiteout and opaque removal keep live directories with tracked changes', async () => {
  for (const mode of ['whiteout', 'opaque']) {
    const repo = await makeRepo(`flare-raw-protected-${mode}-`);
    try {
      gitSync(repo, 'init', '-q');
      await writeFiles(repo, {
        '.gitignore': 'node_modules/\n',
        'node_modules/pkg/tracked.txt': 'old tracked\n',
        'node_modules/cache.txt': 'cache\n',
      });
      gitSync(repo, 'add', '.gitignore');
      gitSync(repo, 'add', '-f', 'node_modules/pkg/tracked.txt');
      gitSync(repo, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'init');
      const workspace = makeWorkspace(repo);
      if (mode === 'whiteout') {
        await fs.writeFile(path.join(workspace.upper, '.wh.node_modules'), '');
      } else {
        await fs.mkdir(path.join(workspace.upper, 'node_modules'), { recursive: true });
        await fs.writeFile(path.join(workspace.upper, 'node_modules', '.wh..wh..opq'), '');
        await fs.writeFile(path.join(workspace.upper, 'node_modules', 'new.txt'), 'new\n');
      }
      const changes = await workspace.changedFiles();
      assert.equal(changes.some(change => change.rel === 'node_modules/pkg/tracked.txt'), true,
        `${mode}: ${JSON.stringify(changes)}`);

      const applied = await workspace.applyToRepo();
      if (mode === 'whiteout') {
        const conflict = applied.conflicts.find(entry => entry.rel === 'node_modules');
        assert.ok(conflict !== undefined, JSON.stringify(applied.conflicts));
        assert.equal(conflict.kind, 'structural');
        assert.match(conflict.reason, /ignored directory node_modules contains a tracked change-set path/);
        assert.equal(await fs.readFile(path.join(repo, 'node_modules', 'cache.txt'), 'utf8'), 'cache\n');
        assert.equal((await fs.lstat(path.join(repo, 'node_modules'))).isDirectory(), true);
      } else {
        const conflict = applied.conflicts.find(entry => entry.rel === 'node_modules/pkg');
        assert.ok(conflict !== undefined, JSON.stringify(applied.conflicts));
        assert.equal(conflict.kind, 'structural');
        assert.match(conflict.reason, /ignored directory node_modules\/pkg contains a tracked change-set path/);
        assert.equal((await fs.lstat(path.join(repo, 'node_modules', 'pkg'))).isDirectory(), true);
        await assert.rejects(fs.stat(path.join(repo, 'node_modules', 'cache.txt')), { code: 'ENOENT' });
        assert.equal(await fs.readFile(path.join(repo, 'node_modules', 'new.txt'), 'utf8'), 'new\n');
      }
    } finally {
      await fs.rm(repo, { recursive: true, force: true });
    }
  }
});


test('removing a non-ignored directory holding ignored dependency trees and pycache removes cleanly (incident #1)', async (t) => {
  for (const hostAddsEditor of [false, true]) {
    const repo = await makeRepo(`flare-incident1-${hostAddsEditor ? 'editor' : 'clean'}-`);
    try {
      gitSync(repo, 'init', '-q');
      await writeFiles(repo, {
        '.gitignore': '__pycache__/\n.venv/\ntarget/\n*.log\n',
        'app.txt': 'one\n',
        '.nxref/networkx/__init__.py': 'VALUE = 1\n',
        '.nxref/networkx/__pycache__/net.cpython-312.pyc': 'net bytecode\n',
        '.nxref/.venv/lib/site-packages/mod.py': 'venv module\n',
        '.nxref/target/debug/out.txt': 'target output\n',
        '.nxref/build.log': 'build log\n',
      });
      gitSync(repo, 'add', '-A');
      gitSync(repo, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'init');

      const workspace = makeWorkspace(repo);
      if (!(await requireOverlayShell(t, workspace))) return;
      const removed = await workspace.shell('rm -rf .nxref', '.', 30);
      assert.equal(removed.isError, false, removed.content);
      assert.equal((await workspace.edit('app.txt', 'one', 'two')).isError, false);
      if (hostAddsEditor) await fs.writeFile(path.join(repo, '.nxref', 'editor.py'), 'hand edit\n');

      const applied = await workspace.applyToRepo();
      assert.equal(await fs.readFile(path.join(repo, 'app.txt'), 'utf8'), 'two\n');
      if (!hostAddsEditor) {
        assert.deepEqual(applied.conflicts, [], JSON.stringify(applied.conflicts));
        assert.notEqual(applied.unpreserved, true);
        await assert.rejects(fs.stat(path.join(repo, '.nxref')), { code: 'ENOENT' });
      } else {
        assert.equal(await fs.readFile(path.join(repo, '.nxref', 'editor.py'), 'utf8'), 'hand edit\n');
        const conflict = applied.conflicts.find(entry => entry.rel === '.nxref/editor.py');
        assert.ok(conflict !== undefined, JSON.stringify(applied.conflicts));
        assert.equal(conflict.kind, 'structural');
        assert.match(conflict.reason, /the repository entry \.nxref\/editor\.py was added after this worker removed \.nxref; kept it/);
        assert.equal(
          applied.conflicts.some(entry => entry.rel.includes('__pycache__')
            || entry.rel.includes('/.venv')
            || entry.rel.includes('/target/')
            || entry.rel === '.nxref/build.log'),
          false,
          JSON.stringify(applied.conflicts),
        );
        await assert.rejects(fs.stat(path.join(repo, '.nxref', 'networkx')), { code: 'ENOENT' });
      }
      assert.deepEqual(await conflictFiles(repo), []);
    } finally {
      await fs.rm(repo, { recursive: true, force: true });
    }
  }
});

test('direct rm -rf evalbench/__pycache__ with untracked pyc removes cleanly (incident #2)', async (t) => {
  for (const cacheExistedBeforeWorkspace of [false, true]) {
    const repo = await makeRepo(`flare-incident2-${cacheExistedBeforeWorkspace ? 'before' : 'after'}-`);
    try {
      gitSync(repo, 'init', '-q');
      await writeFiles(repo, {
        '.gitignore': '__pycache__/\n*.pyc\n*.pyo\n',
        'evalbench/__init__.py': 'VALUE = 1\n',
      });
      gitSync(repo, 'add', '-A');
      gitSync(repo, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'init');
      const writeCache = () => writeFiles(repo, {
        'evalbench/__pycache__/mod.cpython-312.pyc': 'untracked bytecode\n',
        'evalbench/__pycache__/eval.cpython-312.pyc': 'more bytecode\n',
      });
      if (cacheExistedBeforeWorkspace) await writeCache();
      const workspace = makeWorkspace(repo);
      if (!cacheExistedBeforeWorkspace) await writeCache();
      if (!(await requireOverlayShell(t, workspace))) return;
      const removed = await workspace.shell('rm -rf evalbench/__pycache__', '.', 30);
      assert.equal(removed.isError, false, removed.content);
      assert.equal((await workspace.edit('evalbench/__init__.py', 'VALUE = 1', 'VALUE = 2')).isError, false);

      const applied = await workspace.applyToRepo();
      assert.deepEqual(applied.conflicts, [], JSON.stringify(applied.conflicts));
      assert.notEqual(applied.unpreserved, true);
      assert.equal(await fs.readFile(path.join(repo, 'evalbench', '__init__.py'), 'utf8'), 'VALUE = 2\n');
      await assert.rejects(fs.stat(path.join(repo, 'evalbench', '__pycache__')), { code: 'ENOENT' });
      assert.deepEqual(await conflictFiles(repo), []);
    } finally {
      await fs.rm(repo, { recursive: true, force: true });
    }
  }
});

test('a git-tracked file forced inside an ignored __pycache__ stays protected when edited on the host', async (t) => {
  const repo = await makeRepo('flare-incident2-tracked-');
  try {
    gitSync(repo, 'init', '-q');
    await writeFiles(repo, {
      '.gitignore': '__pycache__/\n*.pyc\n*.pyo\n',
      'evalbench/__init__.py': 'VALUE = 1\n',
      'evalbench/__pycache__/tracked.pyc': 'old tracked bytecode\n',
      'evalbench/__pycache__/untracked.pyc': 'untracked bytecode\n',
    });
    gitSync(repo, 'add', '.gitignore', 'evalbench/__init__.py');
    gitSync(repo, 'add', '-f', 'evalbench/__pycache__/tracked.pyc');
    gitSync(repo, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'init');

    const workspace = makeWorkspace(repo);
    if (!(await requireOverlayShell(t, workspace))) return;
    const removed = await workspace.shell('rm -rf evalbench/__pycache__', '.', 30);
    assert.equal(removed.isError, false, removed.content);
    await fs.writeFile(path.join(repo, 'evalbench', '__pycache__', 'tracked.pyc'), 'host edited tracked bytecode\n');

    const applied = await workspace.applyToRepo();
    assert.equal(
      await fs.readFile(path.join(repo, 'evalbench', '__pycache__', 'tracked.pyc'), 'utf8'),
      'host edited tracked bytecode\n',
      JSON.stringify(applied.conflicts),
    );
    const conflict = applied.conflicts.find(entry => entry.rel === 'evalbench/__pycache__/tracked.pyc');
    assert.ok(conflict !== undefined, JSON.stringify(applied.conflicts));
    assert.equal(conflict.kind, 'structural');
    assert.match(conflict.reason, /the repository entry evalbench\/__pycache__\/tracked\.pyc was (changed|added) after this worker removed evalbench\/__pycache__; kept it/);
  } finally {
    await fs.rm(repo, { recursive: true, force: true });
  }
});

test('a git-tracked file forced inside .nxref survives rm -rf .nxref when edited on the host', async (t) => {
  const repo = await makeRepo('flare-incident1-tracked-');
  try {
    gitSync(repo, 'init', '-q');
    await writeFiles(repo, {
      '.gitignore': '*.txt\n__pycache__/\n',
      'app.txt': 'one\n',
      '.nxref/networkx/__pycache__/net.pyc': 'bytecode\n',
      '.nxref/tracked.txt': 'old tracked\n',
    });
    gitSync(repo, 'add', '-A');
    gitSync(repo, 'add', '-f', '.nxref/tracked.txt');
    gitSync(repo, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'init');

    const workspace = makeWorkspace(repo);
    if (!(await requireOverlayShell(t, workspace))) return;
    const removed = await workspace.shell('rm -rf .nxref', '.', 30);
    assert.equal(removed.isError, false, removed.content);
    await fs.writeFile(path.join(repo, '.nxref', 'tracked.txt'), 'host edited\n');

    const applied = await workspace.applyToRepo();
    assert.equal(await fs.readFile(path.join(repo, '.nxref', 'tracked.txt'), 'utf8'), 'host edited\n',
      JSON.stringify(applied.conflicts));
    const conflict = applied.conflicts.find(entry => entry.rel === '.nxref/tracked.txt');
    assert.ok(conflict !== undefined, JSON.stringify(applied.conflicts));
    assert.equal(conflict.kind, 'structural');
    assert.match(conflict.reason, /the repository entry \.nxref\/tracked\.txt was (changed|added) after this worker removed \.nxref; kept it/);
    assert.equal(applied.conflicts.some(entry => entry.rel.includes('__pycache__')), false,
      JSON.stringify(applied.conflicts));
  } finally {
    await fs.rm(repo, { recursive: true, force: true });
  }
});

test('replacing a directory holding ignored __pycache__ with a file resolves cleanly unless the host added a non-ignored entry', async (t) => {
  for (const hostAddsFile of [false, true]) {
    const repo = await makeRepo(`flare-replaced-ignored-${hostAddsFile ? 'host' : 'clean'}-`);
    try {
      gitSync(repo, 'init', '-q');
      await writeFiles(repo, {
        '.gitignore': '__pycache__/\n*.pyc\n',
        'build_dir/main.txt': 'old main\n',
      });
      gitSync(repo, 'add', '-A');
      gitSync(repo, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'init');
      await writeFiles(repo, {
        'build_dir/__pycache__/main.cpython-312.pyc': 'build bytecode\n',
      });

      const workspace = makeWorkspace(repo);
      if (!(await requireOverlayShell(t, workspace))) return;
      const replaced = await workspace.shell('rm -rf build_dir && echo replacement > build_dir', '.', 30);
      assert.equal(replaced.isError, false, replaced.content);
      if (hostAddsFile) {
        await fs.writeFile(path.join(repo, 'build_dir', 'host.txt'), 'host file\n');
      }

      const applied = await workspace.applyToRepo();
      if (!hostAddsFile) {
        assert.deepEqual(applied.conflicts, [], JSON.stringify(applied.conflicts));
        assert.notEqual(applied.unpreserved, true);
        assert.equal((await fs.lstat(path.join(repo, 'build_dir'))).isFile(), true);
        assert.equal(await fs.readFile(path.join(repo, 'build_dir'), 'utf8'), 'replacement\n');
        await assert.rejects(fs.stat(path.join(repo, 'build_dir', '__pycache__')),
          error => error.code === 'ENOENT' || error.code === 'ENOTDIR');
      } else {
        assert.equal((await fs.lstat(path.join(repo, 'build_dir'))).isDirectory(), true);
        assert.equal(await fs.readFile(path.join(repo, 'build_dir', 'host.txt'), 'utf8'), 'host file\n');
        const directoryConflict = applied.conflicts.find(entry => entry.rel === 'build_dir');
        assert.ok(directoryConflict !== undefined, JSON.stringify(applied.conflicts));
        assert.equal(directoryConflict.kind, 'structural');
        assert.match(directoryConflict.reason, /the repository directory build_dir gained entries after this worker replaced it with a file/);
        assert.deepEqual(directoryConflict.candidates, ['build_dir.conflict']);
        assert.equal(await fs.readFile(path.join(repo, 'build_dir.conflict'), 'utf8'), 'replacement\n');
        const hostConflict = applied.conflicts.find(entry => entry.rel === 'build_dir/host.txt');
        assert.ok(hostConflict !== undefined, JSON.stringify(applied.conflicts));
        assert.match(hostConflict.reason, /the repository entry build_dir\/host\.txt was added after this worker replaced build_dir; kept it/);
        assert.equal(applied.conflicts.some(entry => entry.rel.includes('__pycache__')), false,
          JSON.stringify(applied.conflicts));
        await assert.rejects(fs.stat(path.join(repo, 'build_dir', '__pycache__')), { code: 'ENOENT' });
      }
      assert.deepEqual(await conflictFiles(repo), hostAddsFile ? ['build_dir.conflict'] : []);
    } finally {
      await fs.rm(repo, { recursive: true, force: true });
    }
  }
});
