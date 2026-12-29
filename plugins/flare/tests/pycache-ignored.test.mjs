import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { makeWorkspace, requireOverlayShell } from './support/workspaces.mjs';
import { mergeModifyWorkspaces } from '../src/merge.js';

/** A canonical scratch repository directory (never created through a symlinked tempdir). */
async function makeRepo(prefix) {
  return await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), prefix)));
}

/** Whether a runnable `python3` is available for the bytecode tests. */
function python3Available() {
  const probe = spawnSync('python3', ['-c', 'import sys'], { stdio: 'ignore' });
  return probe.status === 0;
}

/** Run a host git command in `repo`. */
function gitSync(repo, ...args) {
  return execFileSync('git', args, { cwd: repo, encoding: 'utf8' });
}

/** Commit every file in `repo` (force-adding ignored paths when asked). */
function commitAll(repo, message = 'init') {
  gitSync(repo, 'add', '-A');
  gitSync(repo, '-c', 'user.name=w', '-c', 'user.email=w@w', 'commit', '-qm', message);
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
      if (entry.isDirectory()) {
        await walk(full, rel);
      } else if (/\.conflict(?:\.\d+)?$/.test(entry.name)) {
        found.push(rel);
      }
    }
  };
  await walk(root, '');
  return found.sort();
}

/** Every path under `dir`, sorted (`[]` when absent). */
async function listTree(dir) {
  const out = [];
  const walk = async (current, relDir) => {
    const entries = await fs.readdir(current, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      const rel = relDir.length > 0 ? `${relDir}/${entry.name}` : entry.name;
      out.push(rel);
      if (entry.isDirectory()) await walk(path.join(current, entry.name), rel);
    }
  };
  await walk(dir, '');
  return out.sort();
}

test('worker shell defaults PYTHONDONTWRITEBYTECODE=1 so imports emit no __pycache__ bytecode', async (t) => {
  if (!python3Available()) {
    t.skip('python3 is unavailable in this environment');
    return;
  }
  const repo = await makeRepo('flare-pyc-env-');
  try {
    await fs.writeFile(path.join(repo, 'mod.py'), 'VALUE = 41\n');
    const workspace = makeWorkspace(repo);
    if (!(await requireOverlayShell(t, workspace))) return;

    const envResult = await workspace.shell('printf "%s" "${PYTHONDONTWRITEBYTECODE}"', '.', 30);
    assert.equal(envResult.isError, false, envResult.content);
    assert.equal(envResult.content.split('\n')[0], '1', 'worker shell exports PYTHONDONTWRITEBYTECODE=1');

    const imported = await workspace.shell('python3 -c "import mod; print(mod.VALUE)"', '.', 30);
    assert.equal(imported.isError, false, imported.content);
    assert.match(imported.content, /41/);
    await assert.rejects(fs.stat(path.join(workspace.upper, '__pycache__')), 'default import writes no bytecode into the overlay');
    await assert.rejects(fs.stat(path.join(repo, '__pycache__')), 'default import writes no bytecode into the live repository');

    // An explicit command-level override still wins over the default env.
    const override = await workspace.shell('PYTHONDONTWRITEBYTECODE=0 python3 -c "import mod"', '.', 30);
    assert.equal(override.isError, false, override.content);
    const cacheEntries = await fs.readdir(path.join(workspace.upper, '__pycache__'));
    assert.equal(cacheEntries.some(name => name.endsWith('.pyc')), true, 'explicit override emits a .pyc');
  } finally {
    await fs.rm(repo, { recursive: true, force: true });
  }
});

test('single apply lands explicit __pycache__ and standalone bytecode raw over stale live copies', async (t) => {
  if (!python3Available()) {
    t.skip('python3 is unavailable in this environment');
    return;
  }
  const repo = await makeRepo('flare-pyc-single-');
  try {
    gitSync(repo, 'init', '-q');
    await fs.writeFile(path.join(repo, '.gitignore'), '*.pyc\n*.pyo\n');
    await fs.mkdir(path.join(repo, 'pkg'), { recursive: true });
    await fs.writeFile(path.join(repo, 'pkg', 'mod.py'), 'VALUE = 1\n');
    commitAll(repo);

    const workspace = makeWorkspace(repo);
    if (!(await requireOverlayShell(t, workspace))) return;

    // Simulate a Python import with the bytecode default explicitly disabled, plus a
    // direct py_compile call (which writes bytecode even when the default env is set), and
    // standalone `.pyc`/`.pyo` outputs outside `__pycache__`.
    const imported = await workspace.shell(
      "PYTHONDONTWRITEBYTECODE=0 python3 -c \"import pkg.mod\" && python3 -m py_compile pkg/mod.py && printf 'worker legacy pyc\\n' > legacy.pyc && printf 'worker legacy pyo\\n' > legacy.pyo",
      '.', 30,
    );
    assert.equal(imported.isError, false, imported.content);
    const cacheDir = path.join(workspace.upper, 'pkg', '__pycache__');
    const cacheEntries = (await fs.readdir(cacheDir)).filter(name => name.endsWith('.pyc'));
    assert.ok(cacheEntries.length > 0, 'the worker overlay holds generated bytecode');

    // A stale live copy of the same bytecode file used to trigger a structural conflict
    // and leave `<name>.pyc.conflict` beside it. Raw apply overwrites it with the worker's
    // output, matching upstream `apply_accepted_overlay`.
    const staleRel = `pkg/__pycache__/${cacheEntries[0]}`;
    await fs.mkdir(path.dirname(path.join(repo, staleRel)), { recursive: true });
    await fs.writeFile(path.join(repo, staleRel), 'stale live bytecode\n');
    await fs.writeFile(path.join(repo, 'legacy.pyc'), 'stale legacy pyc\n');
    await fs.writeFile(path.join(repo, 'legacy.pyo'), 'stale legacy pyo\n');

    const edited = await workspace.edit('pkg/mod.py', 'VALUE = 1', 'VALUE = 2');
    assert.equal(edited.isError, false, edited.content);

    const diff = await workspace.diff();
    assert.deepEqual(diff.files.map(file => file.rel_path), ['pkg/mod.py'], 'bytecode stays out of the change set');
    const applied = await workspace.applyToRepo();
    assert.deepEqual(applied.modified_paths, ['pkg/mod.py']);
    assert.deepEqual(applied.conflicts, [], JSON.stringify(applied.conflicts));
    assert.equal(await fs.readFile(path.join(repo, 'pkg', 'mod.py'), 'utf8'), 'VALUE = 2\n');
    assert.deepEqual(
      await fs.readFile(path.join(repo, staleRel)),
      await fs.readFile(path.join(cacheDir, cacheEntries[0])),
      'the worker bytecode replaces the stale live copy raw',
    );
    assert.equal(await fs.readFile(path.join(repo, 'legacy.pyc'), 'utf8'), 'worker legacy pyc\n');
    assert.equal(await fs.readFile(path.join(repo, 'legacy.pyo'), 'utf8'), 'worker legacy pyo\n');
    assert.deepEqual(await conflictFiles(repo), []);
  } finally {
    await fs.rm(repo, { recursive: true, force: true });
  }
});

test('parallel modify merge ignores __pycache__ bytecode from every sibling while source edits land', async (t) => {
  if (!python3Available()) {
    t.skip('python3 is unavailable in this environment');
    return;
  }
  const repo = await makeRepo('flare-pyc-parallel-');
  try {
    gitSync(repo, 'init', '-q');
    await fs.writeFile(path.join(repo, '.gitignore'), '*.pyc\n*.pyo\n');
    await fs.writeFile(path.join(repo, 'a.py'), 'VALUE = 1\n');
    await fs.writeFile(path.join(repo, 'b.py'), 'VALUE = 1\n');
    commitAll(repo);

    const first = makeWorkspace(repo);
    if (!(await requireOverlayShell(t, first))) return;
    const second = makeWorkspace(repo);

    // Each sibling imports its module with bytecode writing forced on and writes its own
    // differing bytecode cache file.
    for (const [workspace, module, marker] of [[first, 'a', 'worker-a'], [second, 'b', 'worker-b']]) {
      await fs.mkdir(path.join(workspace.upper, 'pkg', '__pycache__'), { recursive: true });
      await fs.writeFile(path.join(workspace.upper, 'pkg', '__pycache__', 'shared.cpython-314.pyc'), `${marker}\n`);
      await fs.writeFile(path.join(workspace.upper, 'legacy.pyc'), `${marker} pyc\n`);
      await fs.writeFile(path.join(workspace.upper, 'legacy.pyo'), `${marker} pyo\n`);
      const run = await workspace.shell(
        `PYTHONDONTWRITEBYTECODE=0 python3 -c "import ${module}" && python3 -m py_compile ${module}.py`,
        '.', 30,
      );
      assert.equal(run.isError, false, run.content);
    }
    await first.edit('a.py', 'VALUE = 1', 'VALUE = 2');
    await second.edit('b.py', 'VALUE = 1', 'VALUE = 3');

    const merged = await mergeModifyWorkspaces(repo, [first, second]);
    assert.deepEqual(merged.conflicts, [], JSON.stringify(merged.conflicts));
    assert.deepEqual([...merged.modified_paths].sort(), ['a.py', 'b.py']);
    assert.equal(await fs.readFile(path.join(repo, 'a.py'), 'utf8'), 'VALUE = 2\n');
    assert.equal(await fs.readFile(path.join(repo, 'b.py'), 'utf8'), 'VALUE = 3\n');
    await assert.rejects(fs.stat(path.join(repo, '__pycache__')), 'parallel merge applies no sibling bytecode');
    await assert.rejects(fs.stat(path.join(repo, 'pkg', '__pycache__')));
    await assert.rejects(fs.stat(path.join(repo, 'legacy.pyc')), 'parallel merge applies no standalone bytecode');
    await assert.rejects(fs.stat(path.join(repo, 'legacy.pyo')));
    assert.deepEqual(await conflictFiles(repo), []);
  } finally {
    await fs.rm(repo, { recursive: true, force: true });
  }
});

test('git-tracked files inside ignored trees keep their edits and deletions in both apply paths', async (t) => {
  for (const mode of ['single', 'parallel']) {
    const repo = await makeRepo(`flare-pyc-tracked-${mode}-`);
    try {
      gitSync(repo, 'init', '-q');
      await fs.writeFile(path.join(repo, '.gitignore'), '__pycache__/\n*.pyc\n*.pyo\n');
      await fs.mkdir(path.join(repo, 'pkg', '__pycache__'), { recursive: true });
      await fs.writeFile(path.join(repo, 'pkg', '__pycache__', 'tracked.pyc'), 'old tracked pyc\n');
      await fs.writeFile(path.join(repo, 'pkg', '__pycache__', 'gone.pyc'), 'gone tracked pyc\n');
      await fs.writeFile(path.join(repo, 'legacy.pyc'), 'old legacy pyc\n');
      await fs.writeFile(path.join(repo, '__pycache__'), 'tracked file named __pycache__\n');
      await fs.writeFile(path.join(repo, 'pkg', 'src.py'), 'VALUE = 1\n');
      gitSync(repo, 'add', '-f',
        'pkg/__pycache__/tracked.pyc',
        'pkg/__pycache__/gone.pyc',
        'legacy.pyc',
        '__pycache__',
      );
      commitAll(repo);

      const workspace = makeWorkspace(repo);
      if (mode === 'single' && !(await requireOverlayShell(t, workspace))) return;

      const shelled = await workspace.shell([
        "printf 'new tracked pyc\\n' > pkg/__pycache__/tracked.pyc",
        'rm pkg/__pycache__/gone.pyc',
        "printf 'auto untracked\\n' > pkg/__pycache__/untracked.pyc",
        "printf 'new legacy pyc\\n' > legacy.pyc",
        "printf 'new tracked __pycache__ file\\n' > __pycache__",
      ].join(' && '), '.', 30);
      assert.equal(shelled.isError, false, `${mode}: ${shelled.content}`);
      assert.equal((await workspace.edit('pkg/src.py', 'VALUE = 1', 'VALUE = 2')).isError, false);

      const expected = [
        '__pycache__',
        'legacy.pyc',
        'pkg/__pycache__/gone.pyc',
        'pkg/__pycache__/tracked.pyc',
        'pkg/src.py',
      ];
      const changes = await workspace.changedFiles();
      assert.deepEqual(changes.map(change => change.rel).sort(), expected, mode);
      assert.deepEqual(
        (await workspace.diff()).files.map(file => [file.rel_path, file.kind]).sort(),
        [
          ['__pycache__', 'modified'],
          ['legacy.pyc', 'modified'],
          ['pkg/__pycache__/gone.pyc', 'deleted'],
          ['pkg/__pycache__/tracked.pyc', 'modified'],
          ['pkg/src.py', 'modified'],
        ],
        mode,
      );

      const applied = mode === 'single'
        ? await workspace.applyToRepo()
        : await mergeModifyWorkspaces(repo, [workspace]);
      assert.deepEqual(applied.conflicts, [], `${mode}: ${JSON.stringify(applied.conflicts)}`);
      assert.deepEqual([...applied.modified_paths].sort(), expected, mode);
      assert.equal(await fs.readFile(path.join(repo, 'pkg', '__pycache__', 'tracked.pyc'), 'utf8'), 'new tracked pyc\n', mode);
      await assert.rejects(fs.stat(path.join(repo, 'pkg', '__pycache__', 'gone.pyc')), mode);
      if (mode === 'single') {
        assert.equal(await fs.readFile(path.join(repo, 'pkg', '__pycache__', 'untracked.pyc'), 'utf8'),
          'auto untracked\n', 'single apply lands the untracked bytecode sibling raw');
      } else {
        await assert.rejects(fs.stat(path.join(repo, 'pkg', '__pycache__', 'untracked.pyc')),
          'parallel merge discards the untracked bytecode sibling');
      }
      assert.equal(await fs.readFile(path.join(repo, 'legacy.pyc'), 'utf8'), 'new legacy pyc\n', mode);
      assert.equal(await fs.readFile(path.join(repo, '__pycache__'), 'utf8'), 'new tracked __pycache__ file\n', mode);
      assert.equal(await fs.readFile(path.join(repo, 'pkg', 'src.py'), 'utf8'), 'VALUE = 2\n', mode);
      assert.deepEqual(await conflictFiles(repo), [], mode);
    } finally {
      await fs.rm(repo, { recursive: true, force: true });
    }
  }
});

test('standalone untracked .pyc/.pyo files are ignored by the change set but land raw on single apply', async () => {
  const repo = await makeRepo('flare-pyc-legacy-');
  try {
    gitSync(repo, 'init', '-q');
    await fs.writeFile(path.join(repo, '.gitignore'), '*.pyc\n*.pyo\n');
    await fs.writeFile(path.join(repo, 'app.py'), 'VALUE = 1\n');
    gitSync(repo, 'add', '.gitignore', 'app.py');
    gitSync(repo, '-c', 'user.name=w', '-c', 'user.email=w@w', 'commit', '-qm', 'init');
    await fs.writeFile(path.join(repo, 'legacy.pyc'), 'stale live pyc\n');
    await fs.writeFile(path.join(repo, 'legacy.pyo'), 'stale live pyo\n');

    const workspace = makeWorkspace(repo);
    await fs.mkdir(path.join(workspace.upper, '__pycache__'), { recursive: true });
    await fs.writeFile(path.join(workspace.upper, '__pycache__', 'stale.cpython-314.pyc'), 'worker cache\n');
    await fs.writeFile(path.join(workspace.upper, 'legacy.pyc'), 'worker pyc\n');
    await fs.writeFile(path.join(workspace.upper, 'legacy.pyo'), 'worker pyo\n');
    await fs.writeFile(path.join(workspace.upper, 'fresh.pyc'), 'worker fresh pyc\n');
    await workspace.edit('app.py', 'VALUE = 1', 'VALUE = 2');

    assert.deepEqual((await workspace.changedFiles()).map(change => change.rel), ['app.py']);
    const applied = await workspace.applyToRepo();
    assert.deepEqual(applied.modified_paths, ['app.py']);
    assert.deepEqual(applied.conflicts, [], JSON.stringify(applied.conflicts));
    assert.equal(await fs.readFile(path.join(repo, 'app.py'), 'utf8'), 'VALUE = 2\n');
    assert.equal(await fs.readFile(path.join(repo, 'legacy.pyc'), 'utf8'), 'worker pyc\n');
    assert.equal(await fs.readFile(path.join(repo, 'legacy.pyo'), 'utf8'), 'worker pyo\n');
    assert.equal(await fs.readFile(path.join(repo, '__pycache__', 'stale.cpython-314.pyc'), 'utf8'),
      'worker cache\n');
    assert.equal(await fs.readFile(path.join(repo, 'fresh.pyc'), 'utf8'), 'worker fresh pyc\n');
    assert.deepEqual(await listTree(workspace.upper), [
      '__pycache__',
      '__pycache__/stale.cpython-314.pyc',
      'app.py',
      'fresh.pyc',
      'legacy.pyc',
      'legacy.pyo',
    ]);
    assert.deepEqual(await conflictFiles(repo), []);
  } finally {
    await fs.rm(repo, { recursive: true, force: true });
  }
});
