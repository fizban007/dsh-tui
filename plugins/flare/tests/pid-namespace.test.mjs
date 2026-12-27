import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { makeWorkspace } from './support/workspaces.mjs';
import { overlayUnshareFlags, probePidNamespaceSupport } from '../src/workspaces.js';

/** Single-quote one shell word safely (the wrapper command receives arbitrary paths). */
function shellQuote(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

function setsidAvailable() {
  return spawnSync('sh', ['-c', 'command -v setsid'], { stdio: 'ignore' }).status === 0;
}

function isOverlayUnavailable(result) {
  return result.isError === true
    && /unshare|overlay|Operation not permitted|Permission denied|Invalid argument/i.test(String(result.content));
}

async function makeRepo(prefix) {
  return await fsp.realpath(await fsp.mkdtemp(path.join(os.tmpdir(), prefix)));
}

/** Best-effort cleanup for a survivor left behind only when an assertion or skip failed. */
function reapFallback(token) {
  spawnSync('pkill', ['-f', token], { stdio: 'ignore' });
}

test('PID-namespace unshare flags include --pid --fork --kill-child and omit --mount-proc', () => {
  const flags = overlayUnshareFlags(true);
  assert.deepEqual(flags, ['--user', '--map-root-user', '--mount', '--pid', '--fork', '--kill-child=SIGKILL']);
  assert.equal(flags.includes('--mount-proc'), false);
  assert.deepEqual(overlayUnshareFlags(false), ['-Ur', '-m']);
});

test('a timed-out overlay shell reaps a setsid background grandchild when PID namespaces are available', async (t) => {
  if (!setsidAvailable()) {
    t.skip('setsid is unavailable on this host');
    return;
  }
  if (!probePidNamespaceSupport()) {
    t.skip('PID namespaces are unavailable in this environment');
    return;
  }
  const repo = await makeRepo('flare-pidns-reap-');
  const token = `flare-pidns-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const marker = path.join(os.tmpdir(), `${token}.marker`);
  let workspace;
  let commandRan = false;
  try {
    workspace = makeWorkspace(repo);
    const probe = await workspace.shell('true', '.', 30);
    if (isOverlayUnavailable(probe)) {
      t.skip('user-namespace overlay mounts are unavailable in this environment');
      return;
    }
    assert.equal(probe.isError, false, probe.content);
    const daemon = `sleep 2; echo survived > ${shellQuote(marker)}; sleep 30`;
    const command = `setsid sh -c ${shellQuote(daemon)} >/dev/null 2>&1 &\nsleep 30`;
    commandRan = true;
    const started = Date.now();
    const result = await workspace.shell(command, '.', 1);
    assert.equal(result.isError, true);
    assert.equal(result.exitCode, 124);
    assert.match(result.content, /timed out after 1s/);
    assert.ok(Date.now() - started < 10_000, 'timeout did not settle promptly');
    // The daemon would write the marker two seconds after the command started; if the
    // PID namespace did not reap it when the shell was killed, the file lands now.
    await new Promise(resolve => { setTimeout(resolve, 2500); });
    assert.equal(fs.existsSync(marker), false, 'setsid grandchild survived the timed-out overlay shell');
  } finally {
    await workspace?.dispose().catch(() => {});
    if (commandRan) reapFallback(token);
    await fsp.rm(marker, { force: true }).catch(() => {});
    await fsp.rm(repo, { recursive: true, force: true }).catch(() => {});
  }
});

test('an aborted overlay shell reaps a setsid background grandchild when PID namespaces are available', async (t) => {
  if (!setsidAvailable()) {
    t.skip('setsid is unavailable on this host');
    return;
  }
  if (!probePidNamespaceSupport()) {
    t.skip('PID namespaces are unavailable in this environment');
    return;
  }
  const repo = await makeRepo('flare-pidns-abort-');
  const token = `flare-pidns-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const marker = path.join(os.tmpdir(), `${token}.marker`);
  let workspace;
  let commandRan = false;
  try {
    workspace = makeWorkspace(repo);
    const probe = await workspace.shell('true', '.', 30);
    if (isOverlayUnavailable(probe)) {
      t.skip('user-namespace overlay mounts are unavailable in this environment');
      return;
    }
    assert.equal(probe.isError, false, probe.content);
    const daemon = `sleep 2; echo survived > ${shellQuote(marker)}; sleep 30`;
    const command = `setsid sh -c ${shellQuote(daemon)} >/dev/null 2>&1 &\nsleep 30`;
    const controller = new AbortController();
    commandRan = true;
    const started = Date.now();
    const pending = workspace.shell(command, '.', 30, controller.signal);
    setTimeout(() => { controller.abort(); }, 150);
    const result = await pending;
    assert.equal(result.isError, true);
    assert.equal(result.exitCode, 130);
    assert.match(result.content, /cancelled/);
    assert.ok(Date.now() - started < 10_000, 'abort did not settle promptly');
    await new Promise(resolve => { setTimeout(resolve, 2500); });
    assert.equal(fs.existsSync(marker), false, 'setsid grandchild survived the aborted overlay shell');
  } finally {
    await workspace?.dispose().catch(() => {});
    if (commandRan) reapFallback(token);
    await fsp.rm(marker, { force: true }).catch(() => {});
    await fsp.rm(repo, { recursive: true, force: true }).catch(() => {});
  }
});

test('overlay shell falls back to unshare -Ur -m when PID-namespace support is disabled', async (t) => {
  const repo = await makeRepo('flare-pidns-fallback-');
  try {
    const workspace = makeWorkspace(repo, { pidNamespace: false });
    const ran = await workspace.shell('printf fallback-ok', '.', 30);
    if (isOverlayUnavailable(ran)) {
      t.skip('user-namespace overlay mounts are unavailable in this environment');
      return;
    }
    assert.equal(ran.isError, false, ran.content);
    assert.match(ran.content, /fallback-ok/);
    assert.deepEqual(overlayUnshareFlags(false), ['-Ur', '-m']);
  } finally {
    await fsp.rm(repo, { recursive: true, force: true }).catch(() => {});
  }
});
