import test from 'node:test';
import assert from 'node:assert/strict';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { makeWorkspace, requireOverlayShell } from './support/workspaces.mjs';
import { buildOverlayShellWrapper, preferredUnixShell } from '../src/workspaces.js';

/** A canonical scratch repository directory. */
async function makeRepo(prefix) {
  return await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), prefix)));
}

/** Single-quote one shell word safely. */
function shellQuote(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

/** Whether `target` exists. */
async function exists(target) {
  return await fs.lstat(target).then(() => true, () => false);
}

test('writable shell binds the overlay over the repo root for absolute paths and real pwd', async (t) => {
  const repo = await makeRepo('flare-shell-abs-');
  try {
    await fs.writeFile(path.join(repo, 'a.txt'), 'old\n');
    const workspace = makeWorkspace(repo);
    if (!(await requireOverlayShell(t, workspace))) return;
    const foo = path.join(repo, 'foo.txt');
    const a = path.join(repo, 'a.txt');
    const ran = await workspace.shell([
      'pwd',
      `printf 'abs foo\\n' > ${shellQuote(foo)}`,
      `printf 'worker a\\n' > ${shellQuote(a)}`,
      `cat ${shellQuote(foo)}`,
      `cat ${shellQuote(a)}`,
    ].join(' && '), '.', 30);
    assert.equal(ran.isError, false, ran.content);
    const lines = ran.content.split('\n');
    assert.equal(lines[0], repo, 'pwd reports the real repository path, not the merged temp directory');
    assert.equal(lines[1], 'abs foo');
    assert.equal(lines[2], 'worker a');
    // The live repository is untouched inside the writable overlay shell.
    assert.equal(await exists(foo), false);
    assert.equal(await fs.readFile(a, 'utf8'), 'old\n');
    // Subsequent overlay reads and shells see the worker's absolute-path writes.
    assert.match((await workspace.read('foo.txt')).content, /L1: abs foo/);
    assert.match((await workspace.read('a.txt')).content, /L1: worker a/);
    const relative = await workspace.shell('pwd && cat foo.txt && cat a.txt', '.', 30);
    assert.equal(relative.isError, false, relative.content);
    assert.equal(relative.content.split('\n')[0], repo);
    assert.match(relative.content, /abs foo/);
    assert.match(relative.content, /worker a/);

    const applied = await workspace.applyToRepo();
    assert.deepEqual(applied.conflicts, []);
    assert.equal(await fs.readFile(foo, 'utf8'), 'abs foo\n');
    assert.equal(await fs.readFile(a, 'utf8'), 'worker a\n');
  } finally {
    await fs.rm(repo, { recursive: true, force: true });
  }
});

test('read-only shell mounts source read-only and keeps a per-worker target overlay writable', async (t) => {
  const repo = await makeRepo('flare-shell-ro-');
  try {
    await fs.writeFile(path.join(repo, 'a.txt'), 'old\n');
    await fs.mkdir(path.join(repo, 'target'), { recursive: true });
    await fs.writeFile(path.join(repo, 'target', 'cached.bin'), 'cached\n');
    const workspace = makeWorkspace(repo, { readOnly: true });
    if (!(await requireOverlayShell(t, workspace))) return;
    // All read-only target overlay roots exist up front.
    for (const dir of [
      path.join(workspace.upper, 'target'),
      path.join(workspace.upper, 'cargo-target'),
      path.join(workspace.merged, 'target'),
    ]) {
      assert.equal((await fs.lstat(dir)).isDirectory(), true, `${dir} must exist`);
    }

    const relWrite = await workspace.shell("printf 'bad\\n' > a.txt", '.', 30);
    assert.equal(relWrite.isError, true, relWrite.content);
    assert.match(relWrite.content, /read-only file system/i);
    const absWrite = await workspace.shell(`printf 'bad\\n' > ${shellQuote(path.join(repo, 'abs.txt'))}`, '.', 30);
    assert.equal(absWrite.isError, true, absWrite.content);
    assert.match(absWrite.content, /read-only file system/i);
    assert.equal(await fs.readFile(path.join(repo, 'a.txt'), 'utf8'), 'old\n');
    assert.equal(await exists(path.join(repo, 'abs.txt')), false);
    assert.equal(await exists(path.join(workspace.upper, 'a.txt')), false);
    assert.equal(await exists(path.join(workspace.upper, 'abs.txt')), false);

    const targetOut = path.join(repo, 'target', 'out.bin');
    const targetWrite = await workspace.shell([
      'cat target/cached.bin',
      `printf 'built\\n' > ${shellQuote(targetOut)}`,
      `cat ${shellQuote(targetOut)}`,
    ].join(' && '), '.', 30);
    assert.equal(targetWrite.isError, false, targetWrite.content);
    assert.match(targetWrite.content, /cached/);
    assert.match(targetWrite.content, /built/);
    assert.equal(await exists(targetOut), false, 'host target/ stays untouched');
    assert.equal(await fs.readFile(path.join(repo, 'target', 'cached.bin'), 'utf8'), 'cached\n');
    assert.equal(await fs.readFile(path.join(workspace.upper, 'target', 'out.bin'), 'utf8'), 'built\n');
    // The per-worker target overlay persists across shells in the same workspace.
    const reread = await workspace.shell('cat target/out.bin', '.', 30);
    assert.equal(reread.isError, false, reread.content);
    assert.match(reread.content, /built/);
  } finally {
    await fs.rm(repo, { recursive: true, force: true });
  }
});

test('read-only shell defaults CARGO_TARGET_DIR to the per-worker cargo-target directory', async (t) => {
  const repo = await makeRepo('flare-shell-cargo-');
  const previousCargo = process.env.CARGO_TARGET_DIR;
  try {
    delete process.env.CARGO_TARGET_DIR;
    await fs.writeFile(path.join(repo, 'a.txt'), 'old\n');
    const workspace = makeWorkspace(repo, { readOnly: true });
    if (!(await requireOverlayShell(t, workspace))) return;
    const expected = path.join(workspace.upper, 'cargo-target');
    const result = await workspace.shell(
      'printf "%s\\n" "${CARGO_TARGET_DIR:-unset}" && printf "cargo\\n" > "$CARGO_TARGET_DIR/out"',
      '.', 30,
    );
    assert.equal(result.isError, false, result.content);
    assert.equal(result.content.split('\n')[0], expected);
    assert.equal(await fs.readFile(path.join(expected, 'out'), 'utf8'), 'cargo\n');
    assert.equal(await exists(path.join(repo, 'cargo-target')), false);

    // An explicit process environment value still wins, matching upstream `${VAR:-default}`.
    const explicit = await makeRepo('flare-shell-cargo-env-');
    try {
      process.env.CARGO_TARGET_DIR = explicit;
      const override = await workspace.shell('printf "%s" "$CARGO_TARGET_DIR"', '.', 30);
      assert.equal(override.isError, false, override.content);
      assert.equal(override.content.split('\n')[0], explicit);
    } finally {
      if (previousCargo === undefined) delete process.env.CARGO_TARGET_DIR;
      else process.env.CARGO_TARGET_DIR = previousCargo;
      await fs.rm(explicit, { recursive: true, force: true });
    }
  } finally {
    if (previousCargo === undefined) delete process.env.CARGO_TARGET_DIR;
    else process.env.CARGO_TARGET_DIR = previousCargo;
    await fs.rm(repo, { recursive: true, force: true });
  }
});

test('shell checks cwd existence before authorizing and supports overlay-created directories', async (t) => {
  const repo = await makeRepo('flare-shell-cwd-');
  try {
    await fs.writeFile(path.join(repo, 'file.txt'), 'file\n');
    const workspace = makeWorkspace(repo);
    if (!(await requireOverlayShell(t, workspace))) return;
    const actions = [];
    workspace.setAuthorizer(async (action) => {
      actions.push(action);
      return { ok: true };
    });

    const missing = await workspace.shell('pwd', 'missing', 30);
    assert.equal(missing.isError, true, missing.content);
    assert.equal(missing.content, 'working directory does not exist: missing');
    assert.equal(actions.length, 0, 'a missing cwd is refused before authorization');

    const fileCwd = await workspace.shell('pwd', 'file.txt', 30);
    assert.equal(fileCwd.isError, true, fileCwd.content);
    assert.equal(fileCwd.content, 'working directory does not exist: file.txt');
    assert.equal(actions.length, 0, 'a file-as-cwd is refused before authorization');

    const created = await workspace.shell('mkdir created && printf "inside\\n" > created/child.txt', '.', 30);
    assert.equal(created.isError, false, created.content);
    assert.equal(await exists(path.join(repo, 'created')), false, 'created dir lives only in the overlay');
    const inCreated = await workspace.shell('pwd && cat child.txt', 'created', 30);
    assert.equal(inCreated.isError, false, inCreated.content);
    assert.equal(inCreated.content.split('\n')[0], path.join(repo, 'created'));
    assert.match(inCreated.content, /inside/);
    assert.ok(actions.length >= 2, 'valid shell calls still reach the authorizer');

    const wroteDir = await workspace.write('written/from-tool.txt', 'tool\n');
    assert.equal(wroteDir.isError, false, wroteDir.content);
    const inWritten = await workspace.shell('cat from-tool.txt', 'written', 30);
    assert.equal(inWritten.isError, false, inWritten.content);
    assert.match(inWritten.content, /tool/);

    const readOnly = makeWorkspace(repo, { readOnly: true });
    const roMissing = await readOnly.shell('pwd', 'missing', 30);
    assert.equal(roMissing.isError, true, roMissing.content);
    assert.equal(roMissing.content, 'working directory does not exist: missing');
    const roExisting = await readOnly.shell('pwd', '.', 30);
    assert.equal(roExisting.isError, false, roExisting.content);
    assert.equal(roExisting.content.split('\n')[0], repo);
  } finally {
    await fs.rm(repo, { recursive: true, force: true });
  }
});

test('shell environment is deterministic and preferredUnixShell falls back to /bin/sh', async (t) => {
  const repo = await makeRepo('flare-shell-env-');
  const previousTerm = process.env.TERM;
  const previousPager = process.env.PAGER;
  const originalExists = fsSync.existsSync;
  const originalStat = fsSync.statSync;
  const originalAccess = fsSync.accessSync;
  try {
    process.env.TERM = 'dumb';
    process.env.PAGER = 'less';
    const workspace = makeWorkspace(repo);
    if (!(await requireOverlayShell(t, workspace))) return;
    const env = await workspace.shell(
      'printf "%s|%s|%s|%s" "$TERM" "$PAGER" "$GIT_OPTIONAL_LOCKS" "$PYTHONDONTWRITEBYTECODE"',
      '.', 30,
    );
    assert.equal(env.isError, false, env.content);
    assert.equal(env.content.split('\n')[0], 'xterm-256color|cat|0|1');

    // Simulate a host with no bash anywhere: the fixed paths and PATH lookups all miss.
    fsSync.existsSync = () => false;
    fsSync.statSync = () => ({ isFile: () => true });
    fsSync.accessSync = () => {};
    assert.equal(preferredUnixShell({ env: { PATH: '/custom/bin' } }), '/bin/sh');

    // With /bin/bash absent but bash on PATH, the PATH executable is selected.
    const pathShell = preferredUnixShell({
      env: { PATH: '/custom/bin' },
      fileSystem: {
        existsSync: candidate => candidate === '/custom/bin/bash',
        statSync: () => ({ isFile: () => true }),
        accessSync: () => {},
      },
    });
    assert.equal(pathShell, '/custom/bin/bash');
  } finally {
    fsSync.existsSync = originalExists;
    fsSync.statSync = originalStat;
    fsSync.accessSync = originalAccess;
    if (previousTerm === undefined) delete process.env.TERM;
    else process.env.TERM = previousTerm;
    if (previousPager === undefined) delete process.env.PAGER;
    else process.env.PAGER = previousPager;
    await fs.rm(repo, { recursive: true, force: true });
  }
});

test('overlay shell cleanup unmounts the saved lower and merged paths after argument shift', () => {
  const writable = buildOverlayShellWrapper({ readOnly: false, usePidNamespace: true });
  assert.match(writable, /_dsh_lower=\$1\n_dsh_merged=\$4\n_dsh_cwd=\$5\n_dsh_shell=\$6\n_dsh_cmd=\$7\nshift 7/);
  const writableAfterShift = writable.slice(writable.indexOf('shift 7'));
  assert.match(writableAfterShift,
    /umount "\$_dsh_lower" 2>\/dev\/null \|\| umount -l "\$_dsh_lower" 2>\/dev\/null \|\| true/);
  assert.match(writableAfterShift,
    /umount "\$_dsh_merged" 2>\/dev\/null \|\| umount -l "\$_dsh_merged" 2>\/dev\/null \|\| true/);
  assert.doesNotMatch(writableAfterShift, /umount "\$1"/);
  assert.doesNotMatch(writableAfterShift, /umount "\$4"/);
  assert.match(writable, /mount -t proc proc \/proc 2>\/dev\/null \|\| true/);

  const readOnly = buildOverlayShellWrapper({ readOnly: true, usePidNamespace: true });
  const readOnlyAfterShift = readOnly.slice(readOnly.indexOf('shift 7'));
  assert.match(readOnlyAfterShift,
    /umount "\$\{_dsh_lower\}\/target" 2>\/dev\/null \|\| umount -l "\$\{_dsh_lower\}\/target"/);
  assert.match(readOnlyAfterShift,
    /umount "\$\{_dsh_merged\}\/target" 2>\/dev\/null \|\| umount -l "\$\{_dsh_merged\}\/target"/);
  assert.doesNotMatch(readOnlyAfterShift, /umount "\$1\/target"/);
  assert.doesNotMatch(readOnlyAfterShift, /umount "\$4\/target"/);

  const fallback = buildOverlayShellWrapper({ readOnly: false, usePidNamespace: false });
  assert.doesNotMatch(fallback, /mount -t proc proc \/proc/);
});
