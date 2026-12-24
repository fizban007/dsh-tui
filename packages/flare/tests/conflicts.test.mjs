import test from 'node:test';
import assert from 'node:assert/strict';
import { conflictNotice, ownerLabel, partitionConflicts } from '../src/conflicts.js';

test('ownerLabel names the sibling by its task, then by call id', () => {
  assert.equal(ownerLabel({ callId: 'call-1', task: 'Fix the parser' }), 'modify(Fix the parser)');
  // Whitespace collapses so a multi-line task stays on one line.
  assert.equal(ownerLabel({ callId: 'call-2', task: '  Fix\n  the parser  ' }), 'modify(Fix the parser)');
  // A long task is clipped.
  const long = ownerLabel({ callId: 'call-3', task: 'a'.repeat(80) });
  assert.equal(long.length, 'modify('.length + 40 + ')'.length);
  assert.match(long, /…\)$/);
  // No task: fall back to the call id, then to a generic label.
  assert.equal(ownerLabel({ callId: 'call_9f34' }), 'modify call_9f34');
  assert.equal(ownerLabel({ callId: '', task: '   ' }), 'modify worker');
  assert.equal(ownerLabel(undefined), 'modify worker');
});

test('partitionConflicts separates this worker\'s conflicts from its siblings\'', () => {
  const mine = { rel: 'a.txt', kind: 'text', reason: 'r', candidates: [], owner: { callId: 'call-2', task: 'Second' } };
  const theirs = { rel: 'b.txt', kind: 'text', reason: 'r', candidates: [], owner: { callId: 'call-1', task: 'First' } };
  const unattributed = { rel: 'c.txt', kind: 'text', reason: 'r', candidates: [] };

  const split = partitionConflicts([mine, theirs, unattributed], 'call-2');
  assert.deepEqual(split.own, [mine, unattributed], 'own conflicts and unattributed ones belong to the caller');
  assert.deepEqual(split.siblings, [theirs]);

  // Without an owner on any conflict (a direct merge call, older bridge data) every
  // conflict stays the caller's, which is the pre-attribution behaviour.
  assert.deepEqual(partitionConflicts([unattributed], 'call-2').siblings, []);
  // Without a call id nothing can be attributed to a sibling either.
  assert.deepEqual(partitionConflicts([mine, theirs], undefined).siblings, []);
  assert.deepEqual(partitionConflicts(undefined, 'call-2'), { own: [], siblings: [] });
});

test('conflictNotice reports only the conflicts no awaiting worker will report', () => {
  const first = { callId: 'call-1', task: 'First' };
  const second = { callId: 'call-2', task: 'Second' };
  const theirs = { rel: 'b.txt', kind: 'text', reason: '2 merge conflict(s) — conflict markers written', candidates: [], owner: first };
  const mine = { rel: 'a.txt', kind: 'binary', reason: 'binary conflict — kept ours in place, no markers written', candidates: ['a.txt.base'], owner: second };

  // The last joiner (call-2) awaits: its own conflict is reported in its result, so
  // only call-1's conflict needs the notice — and it names the owner.
  const notice = conflictNotice([mine, theirs], second);
  assert.equal(notice.level, 'warn');
  assert.match(notice.message, /^modify batch: 1 merge conflict\(s\) — b\.txt — 2 merge conflict\(s\) — conflict markers written \(owner: modify\(First\)\)$/);
  assert.equal(notice.message.includes('a.txt'), false, 'the awaiting joiner\'s own conflict is not repeated');

  // A late flush has nobody awaiting: every conflict is reported.
  const late = conflictNotice([mine, theirs], undefined);
  assert.match(late.message, /^modify batch: 2 merge conflict\(s\) — /);
  assert.match(late.message, /a\.txt .*\(owner: modify\(Second\)\)/);
  assert.match(late.message, /b\.txt .*\(owner: modify\(First\)\)/);

  // Clean merge, or only the awaiting joiner's own conflict: no notice at all.
  assert.equal(conflictNotice([], second), undefined);
  assert.equal(conflictNotice([mine], second), undefined);
  // An unattributed conflict is the awaiting joiner's own, so it does not notify.
  assert.equal(conflictNotice([{ rel: 'c.txt', reason: 'r' }], second), undefined);
  assert.notEqual(conflictNotice([{ rel: 'c.txt', reason: 'r' }], undefined), undefined);
});
