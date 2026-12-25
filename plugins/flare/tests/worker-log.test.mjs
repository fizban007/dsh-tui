import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  FLARE_WORKER_RECORD_TYPE,
  appendWorkerRecord,
  createWorkerRecorder,
} from '../src/worker-log.js';
import { releasing } from './support/workspaces.mjs';
import { runWorker } from '../src/worker.js';
import { apply as applyAgent } from '../agent.js';

/** Assert a value survives JSON round-tripping unchanged and carries no `undefined` values. */
function assertLosslessJson(value) {
  assert.deepEqual(JSON.parse(JSON.stringify(value)), value);
  const walk = (node, at) => {
    if (node === null || typeof node !== 'object') {
      assert.notEqual(node, undefined, `${at} is undefined`);
      if (typeof node === 'number') assert.ok(Number.isFinite(node), `${at} is not finite`);
      return;
    }
    if (Array.isArray(node)) {
      node.forEach((item, index) => walk(item, `${at}[${index}]`));
      return;
    }
    for (const [key, child] of Object.entries(node)) walk(child, `${at}.${key}`);
  };
  walk(value, '$');
}

function capabilities() {
  return {
    strict_tools: true,
    speculative_grammar_delivery: false,
    supports_vision: false,
    allow_logprobs: true,
    max_model_len: 100000,
  };
}

function workerService(client) {
  return {
    client,
    adapter: { async capabilities() { return capabilities(); } },
  };
}

/**
 * A worker client that plays a fixed script: one tool call per round, in order.
 * Once the script is spent it keeps repeating its last entry (so a script that never
 * ends with `finish` exercises the round limit or the loop guard).
 */
function scriptedClient(calls) {
  const starts = [];
  const client = {
    async *sessionTurn(start) {
      const index = starts.length;
      starts.push(start);
      const call = calls[index] ?? calls[calls.length - 1];
      const args = call.arguments ?? '{}';
      yield {
        tool_call_delta: {
          call_index: 0,
          id: `call-${index}`,
          name: call.name,
          arguments_delta: args,
          completed: true,
          arguments_json: args,
        },
      };
      yield { completed: { continuation: { continuation_id: `cont-${index}` }, finish_reason: 'tool_calls', prompt_tokens: 10, reused_tokens: 0, output_tokens: 2 } };
    },
    async deleteContinuation() {},
  };
  return { client, starts };
}

/** Run a worker with a recorder attached and return the string result plus the summary it reported. */
async function runRecorded(options, init) {
  const recorder = createWorkerRecorder({ callId: 'call-worker', startedAt: Date.now() - 5, ...init });
  const summaries = [];
  const result = await runWorker({
    ...options,
    onProgress: (event) => {
      recorder.onProgress(event);
      options.onProgress?.(event);
    },
    onSummary: (meta) => { summaries.push(meta); },
  });
  assert.equal(summaries.length, 1, 'runWorker reports exactly one summary');
  const record = recorder.finish(summaries[0]);
  assertLosslessJson(record);
  return { result, record, meta: summaries[0] };
}

function scoutOptions(repo, client, extra = {}) {
  return {
    service: workerService(client),
    kind: 'scout',
    assignment: 'read the files',
    allTurnCalls: [{ id: 'call-scout', name: 'scout', arguments: '{}', continuationId: 'trunk-cont' }],
    activeCallId: 'call-scout',
    repoRoot: repo,
    signal: new AbortController().signal,
    ...extra,
  };
}

function modifyOptions(repo, client, extra = {}) {
  return {
    service: workerService(client),
    kind: 'modify',
    assignment: 'Change a.txt',
    allTurnCalls: [{ id: 'call-modify', name: 'modify', arguments: '{}', continuationId: 'trunk-cont' }],
    activeCallId: 'call-modify',
    repoRoot: repo,
    signal: new AbortController().signal,
    ...extra,
  };
}

test('createWorkerRecorder folds progress into a compact, losslessly-JSON-serializable record', () => {
  const recorder = createWorkerRecorder({ callId: 'call-1', kind: 'modify', task: '  fix   the\nthing  ', startedAt: 1000 });
  recorder.onProgress({ phase: 'start', round: 0 });
  recorder.onProgress({ phase: 'round', round: 1 });
  recorder.onProgress({ phase: 'tool', round: 1, tool: 'read', summary: 'a.txt' });
  recorder.onProgress({ phase: 'reasoning', round: 2, text: 'thinking hard' });
  recorder.onProgress({ phase: 'output', round: 2, tool: 'shell', text: '$ ls' });
  recorder.onProgress({ phase: 'tool', round: 2, tool: 'shell', summary: 'x'.repeat(300) });
  // A nudge without usable text would render as `nudge: undefined`: it is dropped.
  recorder.onProgress({ phase: 'nudge', round: 2, message: 'undefined' });
  recorder.onProgress({ phase: 'nudge', round: 2, message: '   ' });
  recorder.onProgress({ phase: 'nudge', round: 3, message: 'repetition loop — restarting worker' });
  const record = recorder.finish({ outcome: 'succeeded', endedAt: 4200, maxRounds: 128, reason: 'ignored on success' });

  assertLosslessJson(record);
  assert.deepEqual(record, {
    version: 1,
    callId: 'call-1',
    kind: 'modify',
    task: 'fix the thing',
    startedAt: 1000,
    durationMs: 3200,
    outcome: 'succeeded',
    rounds: 3,
    maxRounds: 128,
    steps: [
      { round: 1, kind: 'tool', tool: 'read', summary: 'a.txt' },
      { round: 2, kind: 'tool', tool: 'shell', summary: `${'x'.repeat(159)}…` },
      { round: 3, kind: 'nudge', message: 'repetition loop — restarting worker' },
    ],
  });

  // An unbounded worker records no `maxRounds` at all (Infinity is not JSON).
  const uncapped = createWorkerRecorder({ callId: 'call-2', kind: 'scout', task: 'look', startedAt: 10 });
  const failed = uncapped.finish({ outcome: 'failed', reason: '  could not\nfind it  ', endedAt: 60, maxRounds: Number.POSITIVE_INFINITY });
  assertLosslessJson(failed);
  assert.equal('maxRounds' in failed, false);
  assert.equal('filesChanged' in failed, false);
  assert.equal('conflicts' in failed, false);
  assert.equal('stepsDropped' in failed, false);
  assert.equal(failed.reason, 'could not find it');
  assert.equal(failed.durationMs, 50);

  // A succeeded run carries no reason even when one is handed in; an unknown outcome is `failed`.
  const odd = createWorkerRecorder({ kind: 'btw', task: 'q', startedAt: 0 });
  const oddRecord = odd.finish({ outcome: 'exploded', reason: 'r'.repeat(400), endedAt: 5 });
  assert.equal(oddRecord.outcome, 'failed');
  assert.equal(oddRecord.reason.length, 240);
  assert.equal(oddRecord.callId, '');
  assert.equal(oddRecord.kind, 'btw');
});

test('createWorkerRecorder keeps the tail of 64 steps and caps changed files at 64', () => {
  const recorder = createWorkerRecorder({ callId: 'c', kind: 'modify', task: 't', startedAt: 0 });
  for (let index = 0; index < 70; index += 1) {
    recorder.onProgress({ phase: 'round', round: index + 1 });
    recorder.onProgress({ phase: 'tool', round: index + 1, tool: 'read', summary: `f${index}.txt` });
  }
  const created = Array.from({ length: 40 }, (_, index) => `c${index}.txt`);
  const modified = Array.from({ length: 30 }, (_, index) => `m${index}.txt`);
  const deleted = Array.from({ length: 10 }, (_, index) => `d${index}.txt`);
  const record = recorder.finish({
    outcome: 'failed',
    reason: 'boom',
    endedAt: 100,
    filesChanged: { created, modified, deleted },
    conflicts: [{ rel: 'a.txt' }, 'b.txt', { path: 'c.txt' }, '', undefined],
  });

  assertLosslessJson(record);
  assert.equal(record.rounds, 70);
  assert.equal(record.steps.length, 64);
  assert.equal(record.stepsDropped, 6);
  // The kept steps are the newest ones, so the end of the run is always visible.
  assert.equal(record.steps[0].summary, 'f6.txt');
  assert.equal(record.steps[0].round, 7);
  assert.equal(record.steps[63].summary, 'f69.txt');
  // 80 changed files capped at 64 (created first, then modified, then deleted).
  assert.equal(record.filesChanged.created.length, 40);
  assert.equal(record.filesChanged.modified.length, 24);
  assert.equal(record.filesChanged.deleted.length, 0);
  assert.equal(record.filesDropped, 16);
  assert.deepEqual(record.conflicts, ['a.txt', 'b.txt', 'c.txt']);

  // A record whose files fit, with no conflicts, omits both optional keys.
  const small = createWorkerRecorder({ callId: 'c2', kind: 'modify', task: 't', startedAt: 0 })
    .finish({ outcome: 'succeeded', endedAt: 1, filesChanged: { created: ['new.txt'], modified: [], deleted: [] } });
  assert.deepEqual(small.filesChanged, { created: ['new.txt'], modified: [], deleted: [] });
  assert.equal('filesDropped' in small, false);
  assert.equal('conflicts' in small, false);
  // No files at all: the key is omitted rather than recorded as three empty arrays.
  const none = createWorkerRecorder({ callId: 'c3', kind: 'modify', task: 't', startedAt: 0 })
    .finish({ outcome: 'failed', reason: 'x', endedAt: 1, filesChanged: { created: [], modified: [], deleted: [] } });
  assert.equal('filesChanged' in none, false);
});

test('a tool-done event attaches its duration, exit status and failure to the recorded step (v0.5.4)', () => {
  const recorder = createWorkerRecorder({ callId: 'call-done', kind: 'modify', task: 'run tests', startedAt: 1000 });
  recorder.onProgress({ phase: 'start', round: 0, overlayfs: true });
  recorder.onProgress({ phase: 'tool', round: 1, tool: 'shell', summary: 'npm test', toolId: 1 });
  // The completion event closes row 1: duration and the shell exit status land on the step
  // its `tool` event already pushed, and no second step is recorded.
  recorder.onProgress({ phase: 'tool-done', round: 1, tool: 'shell', summary: 'npm test', toolId: 1, durationMs: 2300, exitCode: 0, isError: false });
  recorder.onProgress({ phase: 'tool', round: 2, tool: 'shell', summary: 'exit 3', toolId: 2 });
  recorder.onProgress({ phase: 'tool-done', round: 2, tool: 'shell', summary: 'exit 3', toolId: 2, durationMs: 155, exitCode: 3, isError: true });
  // A completion for a call whose `tool` event never arrived (or already left the 64-step
  // tail) is ignored, and an event without a matching id never invents a step.
  recorder.onProgress({ phase: 'tool-done', round: 3, tool: 'read', toolId: 99, durationMs: 5 });
  recorder.onProgress({ phase: 'tool-done', round: 3, tool: 'read', durationMs: 5 });
  const record = recorder.finish({ outcome: 'failed', reason: 'tests failed', endedAt: 5000, pins: 2, imagePins: 1 });

  assertLosslessJson(record);
  assert.deepEqual(record.steps, [
    { round: 1, kind: 'tool', tool: 'shell', summary: 'npm test', durationMs: 2300, exitCode: 0 },
    { round: 2, kind: 'tool', tool: 'shell', summary: 'exit 3', durationMs: 155, exitCode: 3, isError: true },
  ]);
  // How many pins the worker returned, recorded as counts for a finished lane's header.
  assert.equal(record.pins, 2);
  assert.equal(record.imagePins, 1);

  // No pins and no completion: neither key nor outcome field is invented.
  const bare = createWorkerRecorder({ callId: 'c-bare', kind: 'scout', task: 't', startedAt: 0 })
    .finish({ outcome: 'succeeded', endedAt: 1, pins: 0, imagePins: 0 });
  assert.equal('pins' in bare, false);
  assert.equal('imagePins' in bare, false);
});

test('runWorker reports per-call durations and overlayfs in its progress stream (v0.5.4)', async () => {
  const repo = await fsp.mkdtemp(path.join(os.tmpdir(), 'flare-worker-log-durations-'));
  await fsp.writeFile(path.join(repo, 'a.txt'), 'one\ntwo\n');
  try {
    const events = [];
    const client = scriptedClient([
      { name: 'read', arguments: JSON.stringify({ path: 'a.txt' }) },
      {
        name: 'finish',
        arguments: JSON.stringify({
          success: true,
          summary: 'read it',
          pins: [{ path: 'a.txt', start_line: 1, end_line: 1, note: 'the first line' }],
        }),
      },
    ]);
    const { record } = await runRecorded(scoutOptions(repo, client.client, {
      onProgress: (event) => { events.push(event); },
    }), { callId: 'call-durations', kind: 'scout', task: 'read a.txt' });

    // The worker's first event declares its workspace kind: read-only here.
    const start = events.find(event => event.phase === 'start');
    assert.equal(start?.overlayfs, false);
    // Every announced tool call is closed by a `tool-done` carrying the same id.
    const opened = events.filter(event => event.phase === 'tool');
    const closed = events.filter(event => event.phase === 'tool-done');
    assert.deepEqual(closed.map(event => event.toolId), opened.map(event => event.toolId));
    assert.deepEqual(opened.map(event => event.tool), ['read', 'finish']);
    assert.ok(opened.every(event => Number.isInteger(event.toolId) && event.toolId > 0));
    const readDone = closed[0];
    assert.equal(readDone.tool, 'read');
    assert.equal(readDone.isError, false);
    assert.equal(typeof readDone.durationMs, 'number');
    assert.ok(readDone.durationMs >= 0);
    assert.equal('exitCode' in readDone, false, 'a read has no shell exit status');
    // `finish` reports its outcome without a measured duration.
    const finishDone = closed[1];
    assert.equal(finishDone.tool, 'finish');
    assert.equal(finishDone.isError, false);
    assert.equal('durationMs' in finishDone, false);
    // The recorded steps carry the same facts, and the pin count reaches the record.
    assert.equal(typeof record.steps[0]?.durationMs, 'number');
    assert.equal(record.steps[0]?.isError, undefined);
    assert.equal(record.pins, 1);

    // A modify worker declares the overlayfs workspace on its first event.
    const modifyEvents = [];
    const modifyClient = scriptedClient([
      { name: 'write', arguments: JSON.stringify({ path: 'a.txt', content: 'two\n' }) },
      { name: 'finish', arguments: JSON.stringify({ success: true, summary: 'changed a.txt', pins: [] }) },
    ]);
    await runRecorded(modifyOptions(repo, modifyClient.client, {
      onProgress: (event) => { modifyEvents.push(event); },
    }), { callId: 'call-modify-durations', kind: 'modify', task: 'Change a.txt' });
    assert.equal(modifyEvents.find(event => event.phase === 'start')?.overlayfs, true);
  } finally {
    await fsp.rm(repo, { recursive: true, force: true });
  }
});

test('runWorker classifications: succeeded, failed, round-limit, loop-detected and cancelled', async () => {
  const repo = await fsp.mkdtemp(path.join(os.tmpdir(), 'flare-worker-log-'));
  await fsp.writeFile(path.join(repo, 'a.txt'), 'one\ntwo\n');

  // succeeded
  const okClient = scriptedClient([
    { name: 'read', arguments: JSON.stringify({ path: 'a.txt' }) },
    { name: 'finish', arguments: JSON.stringify({ success: true, summary: 'all good', pins: [] }) },
  ]);
  const ok = await runRecorded(scoutOptions(repo, okClient.client), { callId: 'call-ok', kind: 'scout', task: 'read a.txt' });
  assert.match(ok.result, /^success: true\nSummary: all good/);
  assert.equal(ok.record.outcome, 'succeeded');
  assert.equal(ok.record.rounds, 2);
  assert.equal(ok.record.maxRounds, 128);
  assert.equal('reason' in ok.record, false);
  assert.deepEqual(ok.record.steps.map(step => step.tool), ['read', 'finish']);
  assert.equal(ok.record.task, 'read a.txt');
  assert.equal(ok.record.callId, 'call-ok');
  assert.equal(ok.record.kind, 'scout');
  assert.ok(ok.record.durationMs >= 0);

  // failed (explicit finish(success: false))
  const failClient = scriptedClient([
    { name: 'read', arguments: JSON.stringify({ path: 'a.txt' }) },
    { name: 'finish', arguments: JSON.stringify({ success: false, summary: 'the file proves nothing', pins: [] }) },
  ]);
  const failed = await runRecorded(scoutOptions(repo, failClient.client), { callId: 'call-fail' });
  assert.match(failed.result, /^success: false\nSummary: the file proves nothing/);
  assert.equal(failed.record.outcome, 'failed');
  assert.equal(failed.record.reason, 'the file proves nothing');
  assert.equal('filesChanged' in failed.record, false);

  // round-limit (an explicit finite budget the worker never finishes inside)
  const roundClient = scriptedClient([
    { name: 'read', arguments: JSON.stringify({ path: 'a.txt', start_line: 1, end_line: 1 }) },
    { name: 'read', arguments: JSON.stringify({ path: 'a.txt', start_line: 2, end_line: 2 }) },
  ]);
  const capped = await runRecorded(scoutOptions(repo, roundClient.client, { maxRounds: 2 }), { callId: 'call-cap' });
  assert.match(capped.result, /^success: false\nSummary: worker reached 2-round limit without calling finish/);
  assert.equal(capped.record.outcome, 'round-limit');
  assert.equal(capped.record.reason, 'worker reached 2-round limit without calling finish');
  assert.equal(capped.record.rounds, 2);
  assert.equal(capped.record.maxRounds, 2);
  assert.ok(capped.record.steps.some(step => step.kind === 'nudge' && /round limit/.test(step.message ?? '')));

  // loop-detected (the progress guard ends a repetition loop; the run is not a round limit)
  const loopClient = scriptedClient([{ name: 'read', arguments: JSON.stringify({ path: 'a.txt', start_line: 1, end_line: 2 }) }]);
  const looped = await runRecorded(scoutOptions(repo, loopClient.client), { callId: 'call-loop' });
  assert.match(looped.result, /^success: false\nSummary: /);
  assert.equal(looped.record.outcome, 'loop-detected');
  assert.match(looped.record.reason, /repeated identical tool calls|without progress|redundant|no-op/i);
  assert.ok(looped.record.rounds >= 2);
  assert.ok(looped.record.rounds < 128, 'the loop guard ended the run long before the round cap');

  // cancelled (an aborted signal: the worker returns the cancelled summary and reports it)
  const controller = new AbortController();
  controller.abort();
  const cancelClient = scriptedClient([{ name: 'read', arguments: JSON.stringify({ path: 'a.txt' }) }]);
  const cancelled = await runRecorded(scoutOptions(repo, cancelClient.client, { signal: controller.signal }), { callId: 'call-cancel' });
  assert.match(cancelled.result, /^success: false\nSummary: cancelled/);
  assert.equal(cancelled.record.outcome, 'cancelled');
  assert.equal(cancelled.record.reason, 'cancelled');
  assert.equal(cancelled.record.rounds, 0);

  await fsp.rm(repo, { recursive: true, force: true });
});

test('runWorker classify records a modify worker: changed files applied, conflicts, and round-limit partial work', async () => {
  const repo = await fsp.mkdtemp(path.join(os.tmpdir(), 'flare-worker-log-modify-'));
  await fsp.writeFile(path.join(repo, 'a.txt'), 'one\n');

  // succeeded modify: a modified file and a created file are reported, grouped by kind
  const okClient = scriptedClient([
    { name: 'write', arguments: JSON.stringify({ path: 'a.txt', content: 'two\n' }) },
    { name: 'write', arguments: JSON.stringify({ path: 'b.txt', content: 'brand new\n' }) },
    { name: 'finish', arguments: JSON.stringify({ success: true, summary: 'changed a.txt and added b.txt', pins: [] }) },
  ]);
  const ok = await runRecorded(modifyOptions(repo, okClient.client), { callId: 'call-m-ok', kind: 'modify', task: 'Change a.txt' });
  assert.match(ok.result, /^success: true\nSummary: changed a\.txt and added b\.txt/);
  assert.match(ok.result, /Changed files \(2, \+2 -1\)/);
  assert.equal(ok.record.outcome, 'succeeded');
  assert.deepEqual(ok.record.filesChanged, { created: ['b.txt'], modified: ['a.txt'], deleted: [] });
  assert.equal('conflicts' in ok.record, false);
  assert.equal('reason' in ok.record, false);

  // merge conflict: the own conflict is recorded with its path, and the run is a failure
  const conflictClient = scriptedClient([
    { name: 'write', arguments: JSON.stringify({ path: 'a.txt', content: 'three\n' }) },
    { name: 'finish', arguments: JSON.stringify({ success: true, summary: 'changed a.txt', pins: [] }) },
  ]);
  const conflicted = await runRecorded(modifyOptions(repo, conflictClient.client, {
    onModifyResult: releasing({ conflicts: [{ rel: 'a.txt', reason: 'overlapping edits' }] }),
  }), { callId: 'call-m-conflict', kind: 'modify', task: 'Change a.txt' });
  assert.match(conflicted.result, /^success: false\nSummary: changed a\.txt/);
  assert.match(conflicted.result, /Conflicts \(1\)/);
  assert.equal(conflicted.record.outcome, 'failed');
  assert.equal(conflicted.record.reason, 'merge conflicts (1): a.txt');
  assert.deepEqual(conflicted.record.conflicts, ['a.txt']);
  assert.deepEqual(conflicted.record.filesChanged, { created: [], modified: ['a.txt'], deleted: [] });

  // round-limit partial modify: the work was applied, so the record says round-limit + files
  await fsp.writeFile(path.join(repo, 'a.txt'), 'one\n');
  const capClient = scriptedClient([
    { name: 'write', arguments: JSON.stringify({ path: 'a.txt', content: 'kept\n' }) },
    { name: 'read', arguments: JSON.stringify({ path: 'a.txt' }) },
  ]);
  const capped = await runRecorded(modifyOptions(repo, capClient.client, { maxRounds: 2 }), { callId: 'call-m-cap', kind: 'modify', task: 'Change a.txt' });
  assert.match(capped.result, /^success: false\nSummary: worker reached 2-round limit without calling finish/);
  assert.equal(capped.record.outcome, 'round-limit');
  assert.equal(capped.record.reason, 'worker reached 2-round limit without calling finish');
  assert.deepEqual(capped.record.filesChanged, { created: [], modified: ['a.txt'], deleted: [] });
  assert.equal(await fsp.readFile(path.join(repo, 'a.txt'), 'utf8'), 'kept\n');

  // failed modify rolls back: the record has no changed files at all
  await fsp.writeFile(path.join(repo, 'a.txt'), 'one\n');
  const failedClient = scriptedClient([
    { name: 'write', arguments: JSON.stringify({ path: 'a.txt', content: 'rolled back\n' }) },
    { name: 'finish', arguments: JSON.stringify({ success: false, summary: 'could not finish the task', pins: [] }) },
  ]);
  const rolledBack = await runRecorded(modifyOptions(repo, failedClient.client), { callId: 'call-m-fail', kind: 'modify', task: 'Change a.txt' });
  assert.match(rolledBack.result, /0 file changes were applied/);
  assert.equal(rolledBack.record.outcome, 'failed');
  assert.equal(rolledBack.record.reason, 'could not finish the task');
  assert.equal('filesChanged' in rolledBack.record, false);
  assert.equal(await fsp.readFile(path.join(repo, 'a.txt'), 'utf8'), 'one\n');

  await fsp.rm(repo, { recursive: true, force: true });
});

test('appendWorkerRecord persists through appendPluginRecord and swallows every failure', async () => {
  const record = createWorkerRecorder({ callId: 'call-1', kind: 'scout', task: 'find it', startedAt: 1 })
    .finish({ outcome: 'succeeded', endedAt: 2 });

  const calls = [];
  const ok = await appendWorkerRecord({ id: 'session-1' }, record, {
    appendPluginRecord: (session, type, data) => {
      calls.push([session, type, data]);
      return 4;
    },
  });
  assert.deepEqual(ok, { ok: true, seq: 4 });
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0][0], { id: 'session-1' });
  assert.equal(calls[0][1], FLARE_WORKER_RECORD_TYPE);
  assert.equal(calls[0][1], 'plugin:flare/worker');
  assert.deepEqual(calls[0][2], record);

  // A thrown host error (e.g. a Session from a second copy of the store, or an unentered
  // session) is reported, never rethrown.
  const thrown = await appendWorkerRecord({}, record, {
    appendPluginRecord: () => { throw new TypeError('Cannot read private member #appendRecord from an object whose class did not declare it'); },
  });
  assert.equal(thrown.ok, false);
  assert.match(thrown.error, /#appendRecord/);

  // A rejected async append is caught just the same.
  const rejected = await appendWorkerRecord({}, record, {
    appendPluginRecord: async () => { throw new Error('store is closed'); },
  });
  assert.equal(rejected.ok, false);
  assert.match(rejected.error, /store is closed/);

  // No session at all (a stub without a log): nothing is attempted.
  let called = 0;
  const missing = await appendWorkerRecord(undefined, record, {
    appendPluginRecord: () => { called += 1; return 0; },
  });
  assert.equal(missing.ok, false);
  assert.equal(typeof missing.error, 'string');
  assert.equal(called, 0);
});

/** The `dsh` entrypoint installed on this machine, or undefined when there is none. */
function findDshEntry() {
  const candidates = [];
  if (typeof process.env.DSH_BIN === 'string' && process.env.DSH_BIN.length > 0) candidates.push(process.env.DSH_BIN);
  try {
    const found = execFileSync('which', ['dsh'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    if (found.length > 0) candidates.push(found);
  } catch {
    /* dsh is not on PATH */
  }
  candidates.push(path.join(os.homedir(), '.npm-global', 'bin', 'dsh'), '/usr/local/bin/dsh', '/usr/bin/dsh');
  for (const candidate of candidates) {
    try {
      const real = fs.realpathSync(candidate);
      if (fs.statSync(real).isFile()) return real;
    } catch {
      /* keep looking */
    }
  }
  return undefined;
}

/**
 * Load the real `@deepseek-ai/dsh-session-store` (and the pieces a `Session` needs to
 * be constructed) from the installed `dsh`, or skip the test cleanly when there is none.
 */
async function loadHostDsh(t) {
  const entry = findDshEntry();
  if (entry === undefined) {
    t.skip('dsh (with @deepseek-ai/dsh-session-store) is not installed on this machine');
    return undefined;
  }
  const require = createRequire(entry);
  const resolved = {};
  try {
    for (const name of ['@deepseek-ai/dsh-session-store', '@deepseek-ai/dsh-session-data', '@deepseek-ai/dsh-session', '@deepseek-ai/cordis']) {
      resolved[name] = require.resolve(name);
    }
  } catch (error) {
    t.skip(`the dsh host modules are unavailable: ${error instanceof Error ? error.message : String(error)}`);
    return undefined;
  }
  const store = await import(pathToFileURL(resolved['@deepseek-ai/dsh-session-store']).href);
  const data = await import(pathToFileURL(resolved['@deepseek-ai/dsh-session-data']).href);
  const sessionModule = await import(pathToFileURL(resolved['@deepseek-ai/dsh-session']).href);
  const cordis = await import(pathToFileURL(resolved['@deepseek-ai/cordis']).href);
  const ctx = new cordis.Context();
  const service = new data.SessionDataService(ctx);
  const makeSession = (id) => {
    const header = sessionModule.buildSessionHeader(sessionModule.SessionId(id));
    const log = sessionModule.checkSessionLog(header.id, header, [], undefined, 'snapshot');
    return store.Session.fromData(new data.ArraySessionData(log, service), { mode: 'create' });
  };
  return { entry, store, sessionModule, makeSession };
}

test('appendWorkerRecord round-trips through a real dsh Session as an ignorable plugin record', async (t) => {
  const host = await loadHostDsh(t);
  if (host === undefined) return;
  const session = host.makeSession('flare-worker-log-test');

  const recorder = createWorkerRecorder({ callId: 'call-1', kind: 'scout', task: 'find the facts', startedAt: Date.now() - 25 });
  recorder.onProgress({ phase: 'round', round: 1 });
  recorder.onProgress({ phase: 'tool', round: 1, tool: 'read', summary: 'a.txt' });
  const record = recorder.finish({ outcome: 'failed', reason: 'worker error: boom', endedAt: Date.now(), maxRounds: 128 });
  assertLosslessJson(record);

  // Resolve the store the way the plugin does in a real session: through the host
  // entrypoint (`process.argv[1]`). That is what keeps the `Session` class identity —
  // and therefore its private `#appendRecord` — intact.
  const previousArgv1 = process.argv[1];
  process.argv[1] = host.entry;
  let result;
  try {
    result = await appendWorkerRecord(session, record);
  } finally {
    process.argv[1] = previousArgv1;
  }
  assert.equal(result.ok, true, result.ok ? '' : result.error);
  assert.equal(typeof result.seq, 'number');

  const events = session.snapshotEvents();
  const event = events[events.length - 1];
  assert.equal(event?.type, FLARE_WORKER_RECORD_TYPE);
  assert.equal(event?.ignorable, true);
  const parsed = host.store.pluginRecordOf(event);
  assert.ok(parsed);
  assert.equal(parsed.type, 'plugin:flare/worker');
  assert.equal(parsed.seq, event?.seq);
  assert.deepEqual(parsed.data, record);
  // A plugin record never enters the model-visible surface of the session.
  assert.equal(session.deriveMessages().length, 0);
});

test('the agent plugin writes exactly one worker event per tool call and per /btw, error paths included', async (t) => {
  const host = await loadHostDsh(t);
  if (host === undefined) return;
  const repo = await fsp.mkdtemp(path.join(os.tmpdir(), 'flare-agent-worker-log-'));
  await fsp.writeFile(path.join(repo, 'a.txt'), 'one\ntwo\n');

  // A real DSH Session (so `appendPluginRecord` sees its own class) whose transcript is
  // the one assistant turn the worker anchors onto.
  const session = host.makeSession('flare-agent-worker-log-test');
  const assistantMessage = {
    role: 'assistant',
    content: [{ type: 'tool-call', id: 'call-scout-1', name: 'scout', arguments: '{"question":"read a.txt"}' }],
    source: { replayState: { response: { continuationId: 'trunk-cont' } } },
  };
  session.deriveMessages = () => [assistantMessage];

  const { client } = scriptedClient([
    { name: 'read', arguments: JSON.stringify({ path: 'a.txt' }) },
    { name: 'finish', arguments: JSON.stringify({ success: true, summary: 'a.txt has two lines', pins: [] }) },
  ]);
  const service = {
    client,
    adapter: { async capabilities() { return capabilities(); } },
    emitWorkerProgress() {},
  };
  const tools = new Map();
  applyAgent({
    get: name => (name === 'flare'
      ? service
      : name === 'workingDirectory'
        ? { get: () => repo }
        : undefined),
    on() {},
    systemPrompt: { section() {} },
    tools: { register: tool => { tools.set(tool.name, tool); } },
  }, {
    systemPrompt: '',
    loadAgentsMd: false,
    progressUpdates: false,
    safetyEnabled: false,
    allowUnsafe: true,
    safetyThreshold: 0.9,
  });
  const agent = { session, model: { current: () => ({}) } };
  const records = () => session.snapshotEvents()
    .map(event => host.store.pluginRecordOf(event))
    .filter(record => record !== undefined);

  const previousArgv1 = process.argv[1];
  process.argv[1] = host.entry;
  try {
    // A successful scout: one record, with the run's steps and outcome.
    const output = await tools.get('scout').execute({ question: 'read a.txt' }, {
      agent,
      callId: 'call-scout-1',
      signal: new AbortController().signal,
    });
    assert.match(output, /^success: true\nSummary: a\.txt has two lines/);
    assert.equal(records().length, 1);
    assert.equal(records()[0].type, 'plugin:flare/worker');
    assert.equal(records()[0].data.callId, 'call-scout-1');
    assert.equal(records()[0].data.kind, 'scout');
    assert.equal(records()[0].data.task, 'read a.txt');
    assert.equal(records()[0].data.outcome, 'succeeded');
    assert.equal(records()[0].data.rounds, 2);
    assert.deepEqual(records()[0].data.steps.map(step => step.tool), ['read', 'finish']);

    // A call that fails before the worker runs (an empty assignment) is recorded too —
    // exactly once, as a failure.
    await assert.rejects(
      tools.get('scout').execute({ question: '   ' }, {
        agent,
        callId: 'call-scout-2',
        signal: new AbortController().signal,
      }),
      /scout question must not be empty/,
    );
    assert.equal(records().length, 2);
    assert.equal(records()[1].data.callId, 'call-scout-2');
    assert.equal(records()[1].data.outcome, 'failed');
    assert.equal(records()[1].data.reason, 'scout question must not be empty');
    assert.equal(records()[1].data.rounds, 0);
    assert.deepEqual(records()[1].data.steps, []);

    // `/btw` records its side question the same way.
    const btw = await service.runBtw({ agent, question: 'what is in a.txt?', callId: 'btw-1', signal: new AbortController().signal });
    assert.equal(typeof btw.output, 'string');
    assert.equal(records().length, 3);
    assert.equal(records()[2].data.callId, 'btw-1');
    assert.equal(records()[2].data.kind, 'btw');
    assert.equal(records()[2].data.task, 'what is in a.txt?');
    assert.equal(records()[2].data.outcome, 'succeeded');
  } finally {
    process.argv[1] = previousArgv1;
    await fsp.rm(repo, { recursive: true, force: true });
  }

  // Every recorded event is ignorable, so none of them reached the model-visible message
  // list: the session's own deriveMessages was left alone by the recorder.
  const pluginEvents = session.snapshotEvents().filter(event => event.type === FLARE_WORKER_RECORD_TYPE);
  assert.equal(pluginEvents.length, 3);
  for (const event of pluginEvents) assert.equal(event.ignorable, true);
  assert.equal(session.snapshotEvents().length, 3);
});
