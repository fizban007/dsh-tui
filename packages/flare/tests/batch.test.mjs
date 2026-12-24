import test from 'node:test';
import assert from 'node:assert/strict';
import { createModifyBatcher, createModifyJoin, MODIFY_BATCH_DEADLINE_MS } from '../src/batch.js';

const tick = () => new Promise(resolve => setImmediate(resolve));

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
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
