import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createModifyBatcher, createModifyJoin, MODIFY_BATCH_DEADLINE_MS } from '../src/batch.js';
import { captureBaseSnapshot, mergeModifyWorkspaces } from '../src/merge.js';
import { makeWorkspace } from './support/workspaces.mjs';

const tick = () => new Promise(resolve => setImmediate(resolve));

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

/**
 * Await `promise` against a wall-clock deadline.
 *
 * A test that waits for a real async step — `captureBaseSnapshot` runs `git` — must wait
 * for the step itself, not count event-loop turns: under load a fixed turn count expires
 * before the step has run and the test fails for the machine's speed (re-audit L02).
 */
async function withTimeout(promise, ms, message) {
  let timer;
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${message} (waited ${ms}ms)`)), ms);
  });
  try {
    return await Promise.race([promise, deadline]);
  } finally {
    clearTimeout(timer);
  }
}

test('only the last joiner waits for the merge', async () => {
  const merger = deferred();
  const merges = [];
  const applied = [];
  const batcher = createModifyBatcher({
    apply: async (workspace) => { applied.push(workspace); return { modified_paths: [workspace] }; },
    merge: async (workspaces, context) => {
      merges.push({ workspaces, context });
      return merger.promise;
    },
    onApplied: (result) => applied.push(result),
  });
  const context = { repoRoot: '/repo', sessionId: 's1' };

  // The first two siblings join while the merge has not started: they must not
  // block, or they would hold their tool-call slots waiting for the third.
  await batcher.join({ key: 's1:c', expected: 3, workspace: 'w1', context });
  await batcher.join({ key: 's1:c', expected: 3, workspace: 'w2', context });
  assert.equal(merges.length, 0);
  assert.equal(batcher.pending(), 1);

  const last = batcher.join({ key: 's1:c', expected: 3, workspace: 'w3', context });
  await tick();
  assert.equal(merges.length, 1);
  assert.deepEqual(merges[0].workspaces, ['w1', 'w2', 'w3']);
  assert.deepEqual(merges[0].context, context);
  assert.equal(applied.length, 0, 'the merge has not finished yet');

  merger.resolve({ modified_paths: ['a.ts', 'b.ts'] });
  await last;
  assert.deepEqual(applied, [{ modified_paths: ['a.ts', 'b.ts'] }]);
  assert.equal(batcher.pending(), 0);
});

test('siblings that cannot start yet no longer deadlock the batch', async () => {
  // expected 4 with a concurrency budget of 2: the first two join and must return
  // so their slots free up for the other two (the deadlock was these two waiting).
  const batcher = createModifyBatcher({
    apply: async workspace => ({ modified_paths: [workspace] }),
    merge: async workspaces => ({ modified_paths: workspaces }),
    onApplied: () => {},
  });
  const context = { repoRoot: '/repo', sessionId: 's2' };

  const first = await Promise.race([
    batcher.join({ key: 's2:c', expected: 4, workspace: 'w1', context }),
    tick().then(() => { throw new Error('first sibling blocked'); }),
  ]);
  assert.equal(first, undefined);
  const second = await Promise.race([
    batcher.join({ key: 's2:c', expected: 4, workspace: 'w2', context }),
    tick().then(() => { throw new Error('second sibling blocked'); }),
  ]);
  assert.equal(second, undefined);

  // Now the remaining slots open and the other two run.
  await batcher.join({ key: 's2:c', expected: 4, workspace: 'w3', context });
  const merged = await batcher.join({ key: 's2:c', expected: 4, workspace: 'w4', context });
  assert.deepEqual(merged.modified_paths, ['w1', 'w2', 'w3', 'w4']);
  assert.equal(batcher.pending(), 0);
});

test('a sibling that never joins still completes the batch at the deadline', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const merges = [];
  const applied = [];
  const batcher = createModifyBatcher({
    apply: async workspace => ({ modified_paths: [workspace] }),
    merge: async workspaces => { merges.push(workspaces); return { modified_paths: workspaces }; },
    onApplied: result => applied.push(result),
  });
  const context = { repoRoot: '/repo', sessionId: 's3' };

  await batcher.join({ key: 's3:c', expected: 3, workspace: 'w1', context });
  await batcher.join({ key: 's3:c', expected: 3, workspace: 'w2', context });
  assert.equal(merges.length, 0);

  // The third modify call was cancelled/rejected before it could report.
  t.mock.timers.tick(MODIFY_BATCH_DEADLINE_MS);
  await tick();
  assert.deepEqual(merges, [['w1', 'w2']]);
  assert.deepEqual(applied, [{ modified_paths: ['w1', 'w2'] }]);
  assert.equal(batcher.pending(), 0);
});

test('failed siblings count toward the batch and contribute no worktree', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const applied = [];
  const batcher = createModifyBatcher({
    apply: async workspace => { applied.push(workspace); return { modified_paths: [workspace] }; },
    merge: async workspaces => { throw new Error('merge should not run for one worktree'); },
    onApplied: () => {},
  });
  const context = { repoRoot: '/repo', sessionId: 's4' };

  await batcher.join({ key: 's4:c', expected: 3, workspace: undefined, success: false, context });
  await batcher.join({ key: 's4:c', expected: 3, workspace: 'w1', success: true, context });
  // Two of three joined; the third arrives as a failure and completes the batch.
  await batcher.join({ key: 's4:c', expected: 3, workspace: undefined, success: false, context });
  await tick();
  assert.deepEqual(applied, ['w1']);
  assert.equal(batcher.pending(), 0);
});

test('a batch of only failed siblings applies nothing', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let calls = 0;
  const batcher = createModifyBatcher({
    apply: async () => { calls += 1; return {}; },
    merge: async () => { calls += 1; return {}; },
  });
  const context = { repoRoot: '/repo', sessionId: 's5' };
  await batcher.join({ key: 's5:c', expected: 2, workspace: undefined, success: false, context });
  await batcher.join({ key: 's5:c', expected: 2, workspace: undefined, success: false, context });
  await tick();
  assert.equal(calls, 0);
  assert.equal(batcher.pending(), 0);
});

test('dispose flushes only the matching session', async () => {
  const applied = [];
  const batcher = createModifyBatcher({
    apply: async workspace => { applied.push(workspace); return { modified_paths: [workspace] }; },
    merge: async workspaces => ({ modified_paths: workspaces }),
  });
  const context = { repoRoot: '/repo', sessionId: 's6' };
  await batcher.join({ key: 's6:c', expected: 2, workspace: 'w1', context });
  await batcher.join({ key: 's7:c', expected: 2, workspace: 'w2', context: { repoRoot: '/repo', sessionId: 's7' } });
  assert.equal(batcher.pending(), 2);

  batcher.dispose('s6:');
  await tick();
  assert.deepEqual(applied, ['w1']);
  assert.equal(batcher.pending(), 1, 'the other session keeps waiting for its sibling');

  batcher.dispose();
  await tick();
  assert.deepEqual(applied, ['w1', 'w2']);
  assert.equal(batcher.pending(), 0);
});

test('a merge failure reaches the last joiner and clears the batch', async () => {
  const batcher = createModifyBatcher({
    apply: async () => ({}),
    merge: async () => { throw new Error('merge conflicted hard'); },
  });
  const context = { repoRoot: '/repo', sessionId: 's8' };
  await batcher.join({ key: 's8:c', expected: 2, workspace: 'w1', context });
  await assert.rejects(
    batcher.join({ key: 's8:c', expected: 2, workspace: 'w2', context }),
    /merge conflicted hard/,
  );
  assert.equal(batcher.pending(), 0);
});

test('arming at dispatch starts the deadline before any sibling reports', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const late = [];
  const batcher = createModifyBatcher({
    apply: async workspace => ({ modified_paths: [workspace] }),
    merge: async workspaces => ({ modified_paths: workspaces }),
    onLateSettled: (outcome, context) => late.push({ outcome, context }),
  });
  const context = { repoRoot: '/repo', sessionId: 's10' };

  // Two modify calls dispatched, neither reports yet (both still running, or one was
  // refused before it could run): the batch exists from dispatch.
  batcher.arm({ key: 's10:c', expected: 2, context });
  assert.equal(batcher.pending(), 1);
  // Arming again for the second dispatched call does not reset the count.
  batcher.arm({ key: 's10:c', expected: 2, context });
  assert.equal(batcher.pending(), 1);

  // The deadline is measured from dispatch, so it fires even though nobody joined.
  t.mock.timers.tick(MODIFY_BATCH_DEADLINE_MS);
  await tick();
  assert.equal(batcher.pending(), 0);
  assert.equal(late.length, 1, 'a deadline flush reports its outcome');
  assert.equal(late[0].outcome.applied, undefined);
  assert.equal(late[0].outcome.missing, 2);
  assert.equal(late[0].outcome.error, undefined);
  assert.deepEqual(late[0].context, context);
});

test('turn-end flush settles a batch whose siblings never dispatched', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const merges = [];
  const late = [];
  const batcher = createModifyBatcher({
    apply: async workspace => ({ modified_paths: [workspace] }),
    merge: async workspaces => { merges.push(workspaces); return { modified_paths: workspaces }; },
    onLateSettled: (outcome) => late.push(outcome),
  });
  const context = { repoRoot: '/repo', sessionId: 's11' };

  batcher.arm({ key: 's11:c', expected: 3, context });
  batcher.arm({ key: 's12:c', expected: 2, context: { repoRoot: '/repo', sessionId: 's12' } });
  // Only two of the three siblings ever reported.
  assert.equal(await batcher.join({ key: 's11:c', expected: 3, workspace: 'w1', context }), undefined);
  assert.equal(await batcher.join({ key: 's11:c', expected: 3, workspace: 'w2', context }), undefined);
  assert.equal(merges.length, 0, 'the batch is still waiting for the third sibling');

  // The turn ends: the accepted worktrees are merged right then, no 30 s wait, and
  // the other session's batch is left alone.
  batcher.flushPrefix('s11:');
  await tick();
  assert.deepEqual(merges, [['w1', 'w2']]);
  assert.equal(batcher.pending(), 1, 'only s11 settled');
  assert.equal(late.length, 1);
  assert.deepEqual(late[0].applied, { modified_paths: ['w1', 'w2'] });
  assert.equal(late[0].missing, 1, 'one sibling never reported');

  // A straggler that finally reports after the flush still has its work applied,
  // on its own, and reported as a late settle.
  const straggler = await batcher.join({ key: 's11:c', expected: 3, workspace: 'w3', context });
  await tick();
  assert.deepEqual(straggler.modified_paths, ['w3']);
  assert.equal(late.length, 2);
  assert.deepEqual(late[1].applied, { modified_paths: ['w3'] });
});

test('a late flush reports its failure instead of discarding it', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const late = [];
  const batcher = createModifyBatcher({
    apply: async () => ({}),
    merge: async () => { throw new Error('merge conflicted hard'); },
    onLateSettled: (outcome) => late.push(outcome),
  });
  const context = { repoRoot: '/repo', sessionId: 's13' };
  const unhandled = [];
  const onUnhandled = (reason) => unhandled.push(reason);
  process.on('unhandledRejection', onUnhandled);
  try {
    batcher.arm({ key: 's13:c', expected: 3, context });
    await batcher.join({ key: 's13:c', expected: 3, workspace: 'w1', context });
    await batcher.join({ key: 's13:c', expected: 3, workspace: 'w2', context });
    // Two accepted worktrees: the flush has to merge them, and that merge throws.
    batcher.flushPrefix('s13:');
    await tick();
    assert.equal(late.length, 1);
    assert.match(String(late[0].error?.message), /merge conflicted hard/);
    assert.equal(late[0].missing, 1);
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
  assert.deepEqual(unhandled, [], 'the swallowed rejection is reported, not unhandled');
});

// Review F04: a sibling DSH refused is counted from its `tool/result` with no owner, so
// it can be the last joiner of a batch nobody awaits. Its apply/merge failure has to be
// reported, not swallowed.
test('a last joiner with no owner reports an apply failure instead of swallowing it (F04)', async () => {
  const late = [];
  const batcher = createModifyBatcher({
    apply: async () => { throw new Error('destination unwritable'); },
    merge: async () => { throw new Error('destination unwritable'); },
    onLateSettled: (outcome) => late.push(outcome),
  });
  const context = { repoRoot: '/repo', sessionId: 's14' };
  const unhandled = [];
  const onUnhandled = (reason) => unhandled.push(reason);
  process.on('unhandledRejection', onUnhandled);
  try {
    // Sibling A ran and joined with its owner: it returned early and awaits nothing.
    assert.equal(
      await batcher.join({
        key: 's14:c', expected: 2, workspace: 'w1', context, owner: { callId: 'a', task: 'edit a' },
      }),
      undefined,
    );
    // Sibling B was refused before dispatch: its result counts it with no owner, so it
    // triggers the flush with no awaiting caller to surface the failure to.
    await assert.rejects(
      batcher.join({ key: 's14:c', expected: 2, success: false, callId: 'b', context }),
      /destination unwritable/,
    );
    await tick();
    assert.equal(late.length, 1, 'the ownerless flush reports its outcome');
    assert.match(String(late[0].error?.message), /destination unwritable/);
    assert.equal(late[0].missing, 0);
    assert.equal(late[0].applied, undefined);
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
  assert.deepEqual(unhandled, [], 'the reported rejection is not also unhandled');
});

test('a last joiner with an owner receives the failure itself and emits no late notice (F04)', async () => {
  const late = [];
  const batcher = createModifyBatcher({
    apply: async () => { throw new Error('destination unwritable'); },
    merge: async () => { throw new Error('destination unwritable'); },
    onLateSettled: (outcome) => late.push(outcome),
  });
  const context = { repoRoot: '/repo', sessionId: 's15' };
  await batcher.join({
    key: 's15:c', expected: 2, workspace: 'w1', context, owner: { callId: 'a', task: 'edit a' },
  });
  await assert.rejects(
    batcher.join({
      key: 's15:c', expected: 2, workspace: 'w2', context, owner: { callId: 'b', task: 'edit b' },
    }),
    /destination unwritable/,
  );
  await tick();
  assert.deepEqual(late, [], 'only an unawaited flush reports through the notice channel');
});

test('one dispatched worker is counted once however many times it reports', async () => {
  const merges = [];
  const batcher = createModifyBatcher({
    apply: async workspace => ({ modified_paths: [workspace] }),
    merge: async workspaces => { merges.push(workspaces); return { modified_paths: workspaces }; },
  });
  const context = { repoRoot: '/repo', sessionId: 's9' };
  const joinA = createModifyJoin({ batcher, key: 's9:c', expected: 2, context });
  const joinB = createModifyJoin({ batcher, key: 's9:c', expected: 2, context });

  await joinA('w1', true);
  // A worker whose report threw joins again from its error path: ignored, or the
  // batch would think both siblings had reported and merge a single worktree.
  await joinA(undefined, false);
  assert.equal(merges.length, 0);
  assert.equal(batcher.pending(), 1);

  const merged = await joinB('w2', true);
  assert.deepEqual(merged.modified_paths, ['w1', 'w2']);
  assert.equal(merges.length, 1);
  assert.equal(batcher.pending(), 0);

  // A sibling that never reported still counts when its dispatch fails.
  const joinC = createModifyJoin({ batcher, key: 's9:d', expected: 2, context });
  const joinD = createModifyJoin({ batcher, key: 's9:d', expected: 2, context });
  await joinC(undefined, false);
  const single = await joinD('w3', true);
  assert.deepEqual(single.modified_paths, ['w3']);
});

test('worktree owners reach the merge and the awaiting joiner is named', async () => {
  const seen = [];
  const batcher = createModifyBatcher({
    apply: async () => ({}),
    merge: async (workspaces, context, meta) => {
      seen.push({ workspaces, meta });
      return { modified_paths: workspaces, conflicts: [] };
    },
  });
  const context = { repoRoot: '/repo', sessionId: 's14' };
  const first = { callId: 'call-1', task: 'First edit' };
  const second = { callId: 'call-2', task: 'Second edit' };

  await batcher.join({ key: 's14:c', expected: 2, workspace: 'w1', context, owner: first });
  await batcher.join({ key: 's14:c', expected: 2, workspace: 'w2', context, owner: second });
  assert.equal(seen.length, 1);
  assert.deepEqual([...seen[0].meta.owners.entries()], [['w1', first], ['w2', second]]);
  assert.deepEqual(seen[0].meta.lastJoiner, second, 'the joiner that triggered the merge awaits it');
});

test('a late flush has no awaiting joiner and still carries the owners', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const seen = [];
  const batcher = createModifyBatcher({
    apply: async () => ({}),
    merge: async (workspaces, context, meta) => {
      seen.push(meta);
      return { modified_paths: workspaces, conflicts: [] };
    },
  });
  const context = { repoRoot: '/repo', sessionId: 's15' };
  const first = { callId: 'call-1', task: 'First edit' };
  const second = { callId: 'call-2', task: 'Second edit' };

  batcher.arm({ key: 's15:c', expected: 3, context });
  await batcher.join({ key: 's15:c', expected: 3, workspace: 'w1', context, owner: first });
  await batcher.join({ key: 's15:c', expected: 3, workspace: 'w2', context, owner: second });
  // The turn ends before the third sibling reports: nobody is awaiting this merge.
  batcher.flushPrefix('s15:');
  await tick();
  assert.equal(seen.length, 1);
  assert.equal(seen[0].lastJoiner, undefined);
  assert.deepEqual([...seen[0].owners.entries()], [['w1', first], ['w2', second]]);
});

test('a second join for the same call id is not counted again', async () => {
  const merges = [];
  const batcher = createModifyBatcher({
    apply: async () => ({ modified_paths: [] }),
    merge: async (workspaces) => { merges.push(workspaces); return { modified_paths: [], conflicts: [] }; },
  });
  const context = { repoRoot: '/repo', sessionId: 's20' };
  // The worker joins, then its own `tool/result` reaches the session listener, which
  // joins the same call again: that must not stand in for the missing sibling.
  assert.equal(await batcher.join({ key: 's20:c', expected: 2, workspace: 'w1', context, callId: 'a' }), undefined);
  assert.equal(await batcher.join({ key: 's20:c', expected: 2, success: false, context, callId: 'a' }), undefined);
  assert.equal(batcher.pending(), 1);
  assert.deepEqual(merges, []);
  // The refused sibling's `tool/result` is what completes the batch.
  await batcher.join({ key: 's20:c', expected: 2, success: false, context, callId: 'b' });
  assert.equal(batcher.pending(), 0);
  // …and a report for a call the settled batch already counted stays a no-op.
  assert.equal(await batcher.join({ key: 's20:c', expected: 2, success: false, context, callId: 'b' }), undefined);
});

test('parallel siblings that run past the deadline still settle together through the merge', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const merges = [];
  const applied = [];
  const late = [];
  const batcher = createModifyBatcher({
    apply: async workspace => { applied.push(workspace); return { modified_paths: [workspace] }; },
    merge: async workspaces => { merges.push(workspaces); return { modified_paths: workspaces }; },
    onLateSettled: outcome => late.push(outcome),
  });
  const context = { repoRoot: '/repo', sessionId: 's30' };
  batcher.arm({ key: 's30:c', expected: 2, context, callId: 'call-1' });
  batcher.arm({ key: 's30:c', expected: 2, context, callId: 'call-2' });

  // Both workers are running: the deadline never starts while either is active.
  t.mock.timers.tick(MODIFY_BATCH_DEADLINE_MS * 2);
  await tick();
  assert.equal(batcher.pending(), 1, 'the batch is still waiting for its workers');
  assert.deepEqual(late, [], 'nothing timed out under a running worker');
  assert.deepEqual(merges, []);

  // One sibling finishes; the other is still running past another deadline. Both report
  // through their owner, the shape a running modify worker joins with, so the last joiner
  // is the awaiting caller and its outcome is not a late notice (review F04).
  assert.equal(await batcher.join({
    key: 's30:c', expected: 2, workspace: 'w1', context, owner: { callId: 'call-1', task: 'edit 1' },
  }), undefined);
  t.mock.timers.tick(MODIFY_BATCH_DEADLINE_MS * 3);
  await tick();
  assert.deepEqual(late, [], 'the still-running sibling pauses the deadline');
  assert.equal(merges.length, 0);

  // The second sibling finally reports well past 30 s: both worktrees merge.
  const merged = await batcher.join({
    key: 's30:c', expected: 2, workspace: 'w2', context, owner: { callId: 'call-2', task: 'edit 2' },
  });
  assert.deepEqual(merged.modified_paths, ['w1', 'w2']);
  assert.deepEqual(merges, [['w1', 'w2']]);
  assert.deepEqual(applied, [], 'neither worktree was applied outside the merge');
  assert.equal(late.length, 0);
  assert.equal(batcher.pending(), 0);
});

test('a concurrency-limited sibling pauses the deadline when it finally starts', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const merges = [];
  const late = [];
  const batcher = createModifyBatcher({
    apply: async workspace => ({ modified_paths: [workspace] }),
    merge: async workspaces => { merges.push(workspaces); return { modified_paths: workspaces }; },
    onLateSettled: outcome => late.push(outcome),
  });
  const context = { repoRoot: '/repo', sessionId: 's31' };
  batcher.arm({ key: 's31:c', expected: 3, context, callId: 'a' });
  batcher.arm({ key: 's31:c', expected: 3, context, callId: 'b' });
  assert.equal(await batcher.join({
    key: 's31:c', expected: 3, workspace: 'w1', context, owner: { callId: 'a', task: 'edit a' },
  }), undefined);
  assert.equal(await batcher.join({
    key: 's31:c', expected: 3, workspace: 'w2', context, owner: { callId: 'b', task: 'edit b' },
  }), undefined);

  // Both slots are free and the third sibling has not started yet: the backstop
  // deadline runs — but it is cleared the moment the third sibling is dispatched.
  t.mock.timers.tick(10_000);
  await tick();
  assert.equal(batcher.pending(), 1);
  assert.deepEqual(late, []);
  batcher.arm({ key: 's31:c', expected: 3, context, callId: 'c' });
  t.mock.timers.tick(MODIFY_BATCH_DEADLINE_MS * 2);
  await tick();
  assert.deepEqual(late, [], 'the timer was cleared when the third sibling started');

  const merged = await batcher.join({
    key: 's31:c', expected: 3, workspace: 'w3', context, owner: { callId: 'c', task: 'edit c' },
  });
  assert.deepEqual(merged.modified_paths, ['w1', 'w2', 'w3']);
  assert.deepEqual(merges, [['w1', 'w2', 'w3']]);
  assert.equal(late.length, 0);
});

test('with every active sibling done, a sibling that never dispatches settles at the deadline', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const merges = [];
  const late = [];
  const batcher = createModifyBatcher({
    apply: async workspace => ({ modified_paths: [workspace] }),
    merge: async workspaces => { merges.push(workspaces); return { modified_paths: workspaces }; },
    onLateSettled: (outcome) => late.push(outcome),
  });
  const context = { repoRoot: '/repo', sessionId: 's32' };
  batcher.arm({ key: 's32:c', expected: 3, context, callId: 'a' });
  batcher.arm({ key: 's32:c', expected: 3, context, callId: 'b' });
  await batcher.join({ key: 's32:c', expected: 3, workspace: 'w1', context, callId: 'a' });
  await batcher.join({ key: 's32:c', expected: 3, workspace: 'w2', context, callId: 'b' });

  // Nobody is executing, yet the third sibling never arrives: the deadline is the backstop.
  t.mock.timers.tick(MODIFY_BATCH_DEADLINE_MS - 1);
  await tick();
  assert.equal(batcher.pending(), 1, 'the backstop has not fired yet');
  assert.deepEqual(late, []);
  t.mock.timers.tick(1);
  await tick();
  assert.equal(batcher.pending(), 0);
  assert.deepEqual(merges, [['w1', 'w2']]);
  assert.equal(late.length, 1);
  assert.equal(late[0].missing, 1);
});

test('a straggler after a settled parallel batch is merged, never applied raw', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const merges = [];
  const applied = [];
  const batcher = createModifyBatcher({
    apply: async workspace => { applied.push(workspace); return { modified_paths: [workspace] }; },
    merge: async workspaces => { merges.push(workspaces); return { modified_paths: workspaces }; },
  });
  const context = { repoRoot: '/repo', sessionId: 's33' };
  batcher.arm({ key: 's33:c', expected: 2, context, callId: 'a' });
  await batcher.join({ key: 's33:c', expected: 2, workspace: 'w1', context, callId: 'a' });
  // The turn ended before the second sibling reported: the batch settled late.
  batcher.flushPrefix('s33:');
  await tick();
  assert.deepEqual(applied, ['w1']);

  // The straggler belongs to a two-sibling batch, so it goes through the merge — an
  // apply would overwrite whole files (and `.git/`) the sibling already landed.
  const straggler = await batcher.join({ key: 's33:c', expected: 2, workspace: 'w2', context, callId: 'b' });
  assert.deepEqual(straggler.modified_paths, ['w2']);
  assert.deepEqual(merges, [['w2']]);
  assert.deepEqual(applied, ['w1'], 'the straggler never bypassed the merge');
});

test('a straggler of a single-sibling batch still applies on its own', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const merges = [];
  const applied = [];
  const batcher = createModifyBatcher({
    apply: async workspace => { applied.push(workspace); return { modified_paths: [workspace] }; },
    merge: async workspaces => { merges.push(workspaces); return { modified_paths: workspaces }; },
  });
  const context = { repoRoot: '/repo', sessionId: 's34' };
  batcher.arm({ key: 's34:c', expected: 1, context, callId: 'a' });
  batcher.flushPrefix('s34:');
  await tick();
  const straggler = await batcher.join({ key: 's34:c', expected: 1, workspace: 'w1', context, callId: 'a' });
  assert.deepEqual(straggler.modified_paths, ['w1']);
  assert.deepEqual(applied, ['w1']);
  assert.deepEqual(merges, []);
});

test('a sibling that arms after its batch settled is a straggler, never a raw apply', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const merges = [];
  const applied = [];
  const batcher = createModifyBatcher({
    apply: async workspace => { applied.push(workspace); return { modified_paths: [workspace] }; },
    merge: async (workspaces, context, meta) => {
      merges.push({ workspaces, meta });
      return { modified_paths: workspaces };
    },
  });
  const context = { repoRoot: '/repo', sessionId: 's35' };
  batcher.arm({ key: 's35:c', expected: 2, context, callId: 'a' });
  await batcher.join({ key: 's35:c', expected: 2, workspace: 'w1', context, callId: 'a' });
  // The turn ends before the second sibling was ever dispatched: the batch settles late.
  batcher.flushPrefix('s35:');
  await tick();
  assert.deepEqual(applied, ['w1']);

  // The late sibling now arms. Arming it as a fresh two-sibling batch would leave it
  // pending until a deadline and then apply its worktree raw — clobbering `w1`. It is a
  // straggler of the parallel batch it missed, so it arms a one-sibling batch that
  // forces the 3-way merge.
  batcher.arm({ key: 's35:c', expected: 2, context, callId: 'b' });
  assert.equal(batcher.pending(), 1);
  const straggler = await batcher.join({ key: 's35:c', expected: 2, workspace: 'w2', context, callId: 'b' });
  assert.deepEqual(straggler.modified_paths, ['w2']);
  assert.equal(merges.length, 1, 'the late sibling merged instead of applying raw');
  assert.deepEqual(merges[0].workspaces, ['w2']);
  assert.ok(merges[0].meta.baseSnapshot, 'the straggler merge carries the pre-batch base');
  assert.deepEqual(applied, ['w1'], 'the late sibling never bypassed the merge');
});

test('a late sibling merges against the pre-batch base and reports a real conflict', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const repo = await fs.mkdtemp(path.join(os.tmpdir(), 'flare-batch-base-'));
  await fs.writeFile(path.join(repo, 'lines.txt'), 'one\ntwo\nthree\n');
  const first = makeWorkspace(repo);
  const second = makeWorkspace(repo);
  await first.edit('lines.txt', 'two', 'TWO first');
  await second.edit('lines.txt', 'two', 'TWO second');

  const snapshotAtApply = [];
  const batcher = createModifyBatcher({
    apply: async (workspace, context, meta) => {
      if (meta?.baseSnapshot !== undefined) await captureBaseSnapshot(context.repoRoot, [workspace], meta.baseSnapshot);
      snapshotAtApply.push(meta?.baseSnapshot);
      return workspace.applyToRepo();
    },
    merge: async (workspaces, context, meta) => mergeModifyWorkspaces(context.repoRoot, workspaces, {
      owners: meta?.owners,
      ...(meta?.landed instanceof Map && meta.landed.size > 0 ? { landed: meta.landed } : {}),
      ...(meta?.baseSnapshot === undefined
        ? {}
        : {
          baseBytes: meta.baseSnapshot.bytes,
          baseModes: meta.baseSnapshot.modes,
          ...(meta.baseSnapshot.ancestors instanceof Map ? { baseAncestors: meta.baseSnapshot.ancestors } : {}),
        }),
    }),
  });
  const context = { repoRoot: repo, sessionId: 's36' };
  batcher.arm({ key: 's36:c', expected: 2, context, callId: 'a' });
  await batcher.join({
    key: 's36:c', expected: 2, workspace: first, context, callId: 'a', owner: { callId: 'a', task: 'first' },
  });
  // Turn end: only the first sibling landed, and the pre-batch base was captured before
  // its apply, so the repository's edited file is not mistaken for the base later.
  batcher.flushPrefix('s36:');
  await batcher.whenSettled('s36:');
  assert.equal(await fs.readFile(path.join(repo, 'lines.txt'), 'utf8'), 'one\nTWO first\nthree\n');
  assert.ok(snapshotAtApply[0], 'the single-sibling apply of a parallel batch captures the base');
  assert.equal(snapshotAtApply[0].bytes.get('lines.txt').toString('utf8'), 'one\ntwo\nthree\n');

  // The straggler arms late and merges. Against the live repository its edit would look
  // like a clean replacement (`base === ours`) and silently overwrite `TWO first`; the
  // pre-batch base makes it the conflict it really is.
  batcher.arm({ key: 's36:c', expected: 2, context, callId: 'b' });
  const straggler = await batcher.join({
    key: 's36:c', expected: 2, workspace: second, context, callId: 'b', owner: { callId: 'b', task: 'second' },
  });
  assert.equal(straggler.conflicts.length, 1, 'the late sibling sees the conflict it caused');
  assert.equal(straggler.conflicts[0].rel, 'lines.txt');
  assert.equal(straggler.conflicts[0].kind, 'text');
  const merged = await fs.readFile(path.join(repo, 'lines.txt'), 'utf8');
  assert.match(merged, /<<<<<<< ours\nTWO first\n=======\nTWO second\n>>>>>>> theirs/m);
  await fs.rm(repo, { recursive: true, force: true });
});

test('a sibling that lands before the flush meets a late sibling as a structural conflict (H08)', async () => {
  // The batch settles the siblings that reported; a straggler arriving after the flush merges
  // alone. The batcher carries what the earlier settlement landed into that merge, so a
  // landed `f` and a late `f/child` (or the reverse) cannot replace one another unseen.
  for (const fileFirst of [true, false]) {
    const label = fileFirst ? 'file landed first' : 'subtree landed first';
    const repo = await fs.mkdtemp(path.join(os.tmpdir(), 'flare-batch-landed-'));
    try {
      const landed = makeWorkspace(repo);
      const late = makeWorkspace(repo);
      if (fileFirst) {
        assert.equal((await landed.write('f', 'landed file bytes\n')).isError, false, label);
        assert.equal((await late.write('f/child', 'late child bytes\n')).isError, false, label);
      } else {
        assert.equal((await landed.write('f/child', 'landed child bytes\n')).isError, false, label);
        assert.equal((await late.write('f', 'late file bytes\n')).isError, false, label);
      }
      const batcher = createModifyBatcher({
        apply: async (workspace, context, meta) => {
          if (meta?.baseSnapshot !== undefined) await captureBaseSnapshot(context.repoRoot, [workspace], meta.baseSnapshot);
          return workspace.applyToRepo();
        },
        merge: async (workspaces, context, meta) => mergeModifyWorkspaces(context.repoRoot, workspaces, {
          owners: meta?.owners,
          ...(meta?.landed instanceof Map && meta.landed.size > 0 ? { landed: meta.landed } : {}),
          ...(meta?.baseSnapshot === undefined
            ? {}
            : {
              baseBytes: meta.baseSnapshot.bytes,
              baseModes: meta.baseSnapshot.modes,
              ...(meta.baseSnapshot.ancestors instanceof Map ? { baseAncestors: meta.baseSnapshot.ancestors } : {}),
            }),
        }),
      });
      const context = { repoRoot: repo, sessionId: 's52' };
      batcher.arm({ key: 's52:c', expected: 2, context, callId: 'a' });
      await batcher.join({
        key: 's52:c', expected: 2, workspace: landed, context, callId: 'a', owner: { callId: 'a', task: 'first' },
      });
      batcher.flushPrefix('s52:');
      await batcher.whenSettled('s52:');
      assert.equal((await fs.lstat(path.join(repo, 'f'))).isFile(), fileFirst, label);
      assert.equal(
        await fs.readFile(path.join(repo, fileFirst ? 'f' : 'f/child'), 'utf8'),
        fileFirst ? 'landed file bytes\n' : 'landed child bytes\n',
        label,
      );

      batcher.arm({ key: 's52:c', expected: 2, context, callId: 'b' });
      const straggler = await batcher.join({
        key: 's52:c', expected: 2, workspace: late, context, callId: 'b', owner: { callId: 'b', task: 'second' },
      });

      const structural = straggler.conflicts.filter(conflict => conflict.kind === 'structural');
      const mine = structural.find(conflict => conflict.owner?.callId === 'b');
      const theirs = structural.find(conflict => conflict.owner?.callId === 'a');
      assert.ok(mine !== undefined, `${label}: ${JSON.stringify(straggler.conflicts)}`);
      assert.ok(theirs !== undefined, `${label}: ${JSON.stringify(straggler.conflicts)}`);
      // The directory form owns `f`, and the leaf that could not keep its path was preserved.
      assert.equal((await fs.lstat(path.join(repo, 'f'))).isDirectory(), true, label);
      assert.equal(
        await fs.readFile(path.join(repo, 'f', 'child'), 'utf8'),
        fileFirst ? 'late child bytes\n' : 'landed child bytes\n',
        label,
      );
      assert.equal(
        await fs.readFile(path.join(repo, 'f.conflict'), 'utf8'),
        fileFirst ? 'landed file bytes\n' : 'late file bytes\n',
        label,
      );
      assert.ok(!straggler.modified_paths.includes('f'), `${label}: ${JSON.stringify(straggler.modified_paths)}`);
      // `f/child` is this merge's result only when the late sibling wrote it; landed first,
      // it was already reported by the settlement that applied it.
      assert.equal(straggler.modified_paths.includes('f/child'), fileFirst, `${label}: ${JSON.stringify(straggler.modified_paths)}`);
      assert.ok(straggler.modified_paths.includes('f.conflict'), label);
    } finally {
      await fs.rm(repo, { recursive: true, force: true });
    }
  }
});

test('a late conflict names the sibling that landed the file it would replace (R16)', async () => {
  // Two siblings settle together — B wrote `g`, A wrote `f` and is the batch's last joiner —
  // and the batch records who landed each path. A late sibling writing `g/child` has to
  // attribute `g` to B: recording one owner (the joiner) for every `modified_paths` entry
  // named A for `g` as well, and reported the wrong sibling's file as the one it replaced.
  const repo = await fs.mkdtemp(path.join(os.tmpdir(), 'flare-batch-landed-owner-'));
  try {
    const first = makeWorkspace(repo);
    const second = makeWorkspace(repo);
    const late = makeWorkspace(repo);
    assert.equal((await first.write('f', 'first sibling f\n')).isError, false);
    assert.equal((await second.write('g', 'second sibling g\n')).isError, false);
    assert.equal((await late.write('g/child', 'late child\n')).isError, false);

    /** Every merge this test drives, so the settled result's own attribution can be checked. */
    const merges = [];
    const batcher = createModifyBatcher({
      apply: async (workspace, context, meta) => {
        if (meta?.baseSnapshot !== undefined) await captureBaseSnapshot(context.repoRoot, [workspace], meta.baseSnapshot);
        return workspace.applyToRepo();
      },
      merge: async (workspaces, context, meta) => {
        const merged = await mergeModifyWorkspaces(context.repoRoot, workspaces, {
          owners: meta?.owners,
          ...(meta?.landed instanceof Map && meta.landed.size > 0 ? { landed: meta.landed } : {}),
          ...(meta?.baseSnapshot === undefined
            ? {}
            : {
              baseBytes: meta.baseSnapshot.bytes,
              baseModes: meta.baseSnapshot.modes,
              ...(meta.baseSnapshot.ancestors instanceof Map ? { baseAncestors: meta.baseSnapshot.ancestors } : {}),
            }),
        });
        merges.push(merged);
        return merged;
      },
    });
    const context = { repoRoot: repo, sessionId: 's53' };
    const ownerA = { callId: 'a', task: 'write f' };
    const ownerB = { callId: 'b', task: 'write g' };
    const ownerC = { callId: 'c', task: 'write g/child' };
    // `A` is the last joiner (armed and joined second), so the pre-fix record attributed every
    // landed path — `g` included — to `A`.
    batcher.arm({ key: 's53:c', expected: 2, context, callId: 'b' });
    batcher.arm({ key: 's53:c', expected: 2, context, callId: 'a' });
    assert.equal(
      await batcher.join({ key: 's53:c', expected: 2, workspace: second, context, callId: 'b', owner: ownerB }),
      undefined,
      'the first joiner returns before the merge runs',
    );
    const settled = await batcher.join({
      key: 's53:c', expected: 2, workspace: first, context, callId: 'a', owner: ownerA,
    });
    assert.deepEqual(settled.modified_paths, ['f', 'g']);
    assert.deepEqual(settled.modified_path_owners, { f: ownerA, g: ownerB });
    assert.equal((await fs.readFile(path.join(repo, 'g'), 'utf8')), 'second sibling g\n');

    batcher.arm({ key: 's53:c', expected: 2, context, callId: 'c' });
    const straggler = await batcher.join({
      key: 's53:c', expected: 2, workspace: late, context, callId: 'c', owner: ownerC,
    });
    const structural = straggler.conflicts.filter(conflict => conflict.kind === 'structural');
    // The directory form wins `g`; the landed file `g` — B's — is preserved and reported to B.
    const landedConflict = structural.find(conflict => conflict.rel === 'g' && conflict.owner?.callId === 'b');
    const lateConflict = structural.find(conflict => conflict.rel === 'g/child' && conflict.owner?.callId === 'c');
    assert.ok(landedConflict !== undefined, JSON.stringify(straggler.conflicts));
    assert.ok(lateConflict !== undefined, JSON.stringify(straggler.conflicts));
    assert.match(landedConflict.reason, /kept the directory and preserved this file as g\.conflict/);
    assert.deepEqual(landedConflict.candidates, ['g.conflict']);
    assert.equal(await fs.readFile(path.join(repo, 'g.conflict'), 'utf8'), 'second sibling g\n');
    assert.equal(await fs.readFile(path.join(repo, 'g', 'child'), 'utf8'), 'late child\n');
    // A's file was never part of the late conflict, and it is still A's on disk.
    assert.equal(await fs.readFile(path.join(repo, 'f'), 'utf8'), 'first sibling f\n');
    assert.equal(structural.some(conflict => conflict.rel === 'f'), false);
    assert.deepEqual(merges[1].modified_path_owners, { 'g.conflict': ownerB, 'g/child': ownerC });
  } finally {
    await fs.rm(repo, { recursive: true, force: true });
  }
});

test('whenSettled waits for a batch that nobody awaits, and never rejects', async () => {
  const merger = deferred();
  const batcher = createModifyBatcher({
    apply: async () => ({ modified_paths: [] }),
    merge: async () => merger.promise,
  });
  const context = { repoRoot: '/repo', sessionId: 's21' };
  await batcher.join({ key: 's21:c', expected: 2, workspace: 'w1', context, callId: 'a' });
  // The last joiner's own promise would await the merge; the gate must not need it.
  void batcher.join({ key: 's21:c', expected: 2, workspace: 'w2', context, callId: 'b' }).catch(() => {});
  let done = false;
  const waiting = batcher.whenSettled('s21:').then(() => { done = true; });
  await tick();
  assert.equal(done, false, 'the merge is still running');
  // Another session's gate does not wait on this batch.
  await batcher.whenSettled('other:');
  merger.reject(new Error('merge failed'));
  await waiting;
  assert.equal(done, true);
});

test('a late sibling cannot overtake a paused apply, and whenSettled waits for the chain (F03)', async () => {
  const repo = await fs.mkdtemp(path.join(os.tmpdir(), 'flare-batch-chain-'));
  await fs.writeFile(path.join(repo, 'lines.txt'), 'one\ntwo\nthree\n');
  const first = makeWorkspace(repo);
  const second = makeWorkspace(repo);
  await first.edit('lines.txt', 'two', 'TWO first');
  await second.edit('lines.txt', 'two', 'TWO second');

  const gate = deferred();
  /** Resolved by the apply itself, so the test waits for the pause and not for a turn count. */
  const paused = deferred();
  const events = [];
  const batcher = createModifyBatcher({
    apply: async (workspace, context, meta) => {
      if (meta?.baseSnapshot !== undefined) await captureBaseSnapshot(context.repoRoot, [workspace], meta.baseSnapshot);
      events.push('apply:captured');
      paused.resolve();
      // Paused after base capture — the exact window a late sibling used to overtake in.
      await gate.promise;
      const applied = await workspace.applyToRepo();
      events.push('apply:done');
      return applied;
    },
    merge: async (workspaces, context, meta) => {
      events.push('merge:start');
      return mergeModifyWorkspaces(context.repoRoot, workspaces, {
        owners: meta?.owners,
        ...(meta?.landed instanceof Map && meta.landed.size > 0 ? { landed: meta.landed } : {}),
        ...(meta?.baseSnapshot === undefined
          ? {}
          : {
            baseBytes: meta.baseSnapshot.bytes,
            baseModes: meta.baseSnapshot.modes,
            ...(meta.baseSnapshot.ancestors instanceof Map ? { baseAncestors: meta.baseSnapshot.ancestors } : {}),
          }),
      });
    },
  });
  const context = { repoRoot: repo, sessionId: 's50' };
  try {
    // A joins a two-sibling batch and the turn ends before B ever reports: A's worktree is
    // applied alone, and that apply pauses after it captured the pre-batch base.
    batcher.arm({ key: 's50:c', expected: 2, context, callId: 'a' });
    await batcher.join({
      key: 's50:c', expected: 2, workspace: first, context, callId: 'a', owner: { callId: 'a', task: 'first' },
    });
    batcher.flushPrefix('s50:');
    // `captureBaseSnapshot` runs real git: wait for the apply to report its own pause, with a
    // wall-clock deadline rather than a turn count that expires under load (re-audit L02).
    await withTimeout(paused.promise, 30_000, 'the paused apply never reached its base capture');
    assert.deepEqual(events, ['apply:captured'], 'the apply is paused mid-write');

    // B reports late. Its merge must not start while A is still applying, and the gate
    // must not open until the whole settlement chain — A's apply, then B's merge — is done.
    let settled = false;
    const waiting = batcher.whenSettled('s50:').then(() => { settled = true; });
    batcher.arm({ key: 's50:c', expected: 2, context, callId: 'b' });
    const straggler = batcher.join({
      key: 's50:c', expected: 2, workspace: second, context, callId: 'b', owner: { callId: 'b', task: 'second' },
    });
    await tick();
    await tick();
    assert.deepEqual(events, ['apply:captured'], 'the late merge waits behind the paused apply');
    assert.equal(settled, false, 'whenSettled is still waiting on the chain');

    // Releasing A lets it land first; only then does B merge — against A's landed file and
    // the shared pre-batch base — so A can never silently overwrite B afterwards.
    gate.resolve();
    const result = await straggler;
    await waiting;
    assert.deepEqual(events, ['apply:captured', 'apply:done', 'merge:start'], 'A landed before B merged');
    assert.equal(settled, true, 'whenSettled waits for the whole chain');
    assert.equal(result.conflicts.length, 1, 'the late sibling sees the conflict it caused');
    assert.equal(result.conflicts[0].rel, 'lines.txt');
    const merged = await fs.readFile(path.join(repo, 'lines.txt'), 'utf8');
    assert.match(merged, /<<<<<<< ours\nTWO first\n=======\nTWO second\n>>>>>>> theirs/m);
  } finally {
    // A failed assertion must not leave the paused apply (and its worktrees) hanging.
    gate.resolve();
    await fs.rm(repo, { recursive: true, force: true });
  }
});

test('dispose(prefix) drops the session\'s settled record once its apply finishes', async () => {
  const applied = [];
  const gate = deferred();
  const batcher = createModifyBatcher({
    apply: async (workspace) => { applied.push(workspace); await gate.promise; return { modified_paths: [workspace] }; },
    merge: async workspaces => ({ modified_paths: workspaces }),
  });
  const context = { repoRoot: '/repo', sessionId: 's40' };
  const repeat = () => batcher.join({ key: 's40:c', expected: 1, workspace: 'w1', context, callId: 'a' });

  const done = repeat();
  await tick();
  // While the apply is in flight the settled record is what dedupes a repeat report for
  // the call the batch counted.
  assert.equal(await repeat(), undefined);
  assert.equal(applied.length, 1);

  // Disposing some other session leaves this session's record alone.
  batcher.dispose('s41:');
  assert.equal(await repeat(), undefined);
  assert.equal(applied.length, 1);

  // Disposing this session flushes it, but the record is not dropped while the apply it
  // started is still running: a report for the same call is still that worker.
  batcher.dispose('s40:');
  assert.equal(await repeat(), undefined);
  assert.equal(applied.length, 1, 'the in-flight apply is still the only one');

  gate.resolve();
  await done;
  await tick();

  // The apply has finished, so the record is gone: the same call id is no longer known
  // and starts a fresh batch, which waits for its sibling.
  await batcher.join({ key: 's40:c', expected: 2, workspace: 'w1', context, callId: 'a' });
  assert.equal(batcher.pending(), 1, 'the cleared call id started a new, waiting batch');
  batcher.dispose('s40:');
});

test('dispose(prefix) clears a settled record immediately when nothing is in flight', async () => {
  const applied = [];
  const batcher = createModifyBatcher({
    apply: async (workspace) => { applied.push(workspace); return { modified_paths: [workspace] }; },
    merge: async workspaces => ({ modified_paths: workspaces }),
  });
  const context = { repoRoot: '/repo', sessionId: 's42' };
  await batcher.join({ key: 's42:c', expected: 1, workspace: 'w1', context, callId: 'a' });
  await tick();
  assert.deepEqual(applied, ['w1']);

  // Settled: a repeat report for the counted call is ignored.
  assert.equal(await batcher.join({ key: 's42:c', expected: 1, workspace: 'w1', context, callId: 'a' }), undefined);
  assert.equal(applied.length, 1);

  batcher.dispose('s42:');
  assert.equal(batcher.pending(), 0);

  // Nothing is settled for the session any more: the same call id now starts a fresh
  // batch and applies on its own.
  await batcher.join({ key: 's42:c', expected: 1, workspace: 'w2', context, callId: 'a' });
  await tick();
  assert.deepEqual(applied, ['w1', 'w2']);
});

test('a settlement that throws keeps its overlay and names where it is (U15)', async () => {
  // A candidate write the filesystem refused (EACCES) throws out of the merge: the batch
  // used to dispose the workspace in its `finally`, destroying the only copy of what had
  // not landed. It stays, and the error names where it is.
  const disposed = [];
  const workspace = { root: '/tmp/dsh-flare-ws-u15-retained', dispose: async () => { disposed.push(workspace.root); } };
  const batcher = createModifyBatcher({
    apply: async () => { throw new Error('candidate write failed'); },
    merge: async () => ({}),
  });
  const context = { repoRoot: '/repo', sessionId: 's-u15' };
  await assert.rejects(
    batcher.join({ key: 's-u15:c', expected: 1, workspace, context }),
    (error) => {
      assert.match(String(error?.message), /candidate write failed/);
      assert.match(String(error?.message), /overlay kept for recovery at \/tmp\/dsh-flare-ws-u15-retained/);
      return true;
    },
  );
  assert.deepEqual(disposed, [], 'the workspace was not disposed');
});

test('a settlement that could not preserve conflict content reports the retained overlay (U15)', async () => {
  const disposed = [];
  const workspace = { root: '/tmp/dsh-flare-ws-u15-unpreserved', dispose: async () => { disposed.push(workspace.root); } };
  const batcher = createModifyBatcher({
    apply: async () => ({ modified_paths: [], conflicts: [], unpreserved: true }),
    merge: async () => ({}),
  });
  const context = { repoRoot: '/repo', sessionId: 's-u15b' };
  const applied = await batcher.join({ key: 's-u15b:c', expected: 1, workspace, context });
  assert.equal(applied.unpreserved, true);
  assert.deepEqual(applied.retained_overlays, ['/tmp/dsh-flare-ws-u15-unpreserved']);
  assert.deepEqual(disposed, [], 'the workspace was not disposed');
});

test('a thrown settlement leaves the real overlay upper layer on disk (U15)', async () => {
  const repo = await fs.mkdtemp(path.join(os.tmpdir(), 'flare-batch-u15-'));
  const workspace = makeWorkspace(repo);
  try {
    const wrote = await workspace.write('f', 'staged bytes\n');
    assert.equal(wrote.isError, false, wrote.content);
    // One workspace settles through `apply`; the stub throws the way a candidate write the
    // filesystem refused throws out of the merge engine.
    const batcher = createModifyBatcher({
      apply: async () => { throw new Error('EACCES: permission denied, open candidate'); },
      merge: async () => ({}),
    });
    const context = { repoRoot: repo, sessionId: 's-u15c' };
    await assert.rejects(
      batcher.join({ key: 's-u15c:c', expected: 1, workspace, context }),
      (error) => {
        assert.match(String(error?.message), /overlay kept for recovery at/);
        assert.equal(String(error?.message).includes(workspace.root), true);
        return true;
      },
    );
    // The overlay upper layer - the only copy of the staged change - is still on disk.
    assert.equal(await fs.readFile(path.join(workspace.upper, 'f'), 'utf8'), 'staged bytes\n');
  } finally {
    await fs.rm(repo, { recursive: true, force: true });
  }
});

test('a staged ignored directory replaces a live file raw and the batch disposes the overlay (v0.6.5 N24)', async () => {
  // The worker staged a directory `d/a/x` over the ignored file `d/a` while the editor edited
  // the live file. Raw apply replaces the live file with the worker's directory and lands
  // `d/a/x`; nothing is unpreserved, so the batch disposes the overlay after settling.
  const repo = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'flare-batch-n24-')));
  const workspace = makeWorkspace(repo);
  try {
    execFileSync('git', ['init', '-q'], { cwd: repo });
    await fs.writeFile(path.join(repo, '.gitignore'), 'd/a\n');
    await fs.mkdir(path.join(repo, 'd'), { recursive: true });
    await fs.writeFile(path.join(repo, 'd', 'a'), 'old\n');
    assert.equal((await workspace.write('d/a', 'old\n')).isError, false);
    const upperLeaf = path.join(workspace.upper, 'd', 'a');
    await fs.rm(upperLeaf);
    await fs.mkdir(upperLeaf);
    await fs.writeFile(path.join(upperLeaf, 'x'), 'X\n');
    await fs.writeFile(path.join(repo, 'd', 'a'), 'user\n');

    const batcher = createModifyBatcher({
      apply: async (ws) => await ws.applyToRepo(),
      merge: async (workspaces) => await workspaces[0].applyToRepo(),
    });
    const context = { repoRoot: repo, sessionId: 's-n24' };
    const applied = await batcher.join({ key: 's-n24:c', expected: 1, workspace, context });
    assert.deepEqual(applied.conflicts, [], JSON.stringify(applied.conflicts));
    assert.notEqual(applied.unpreserved, true);
    assert.equal(applied.retained_overlays, undefined);
    assert.equal((await fs.lstat(path.join(repo, 'd', 'a'))).isDirectory(), true);
    assert.equal(await fs.readFile(path.join(repo, 'd', 'a', 'x'), 'utf8'), 'X\n');
    await assert.rejects(fs.lstat(workspace.root), { code: 'ENOENT' }, 'the batch disposed the overlay');
  } finally {
    await fs.rm(repo, { recursive: true, force: true });
  }
});
