import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { extractConflictSpans, mergeModifyWorkspaces } from '../src/merge.js';
import {
  CONFLICT_PIN_CONTEXT_LINES,
  formatConflictsBlock,
  hydrateConflictPins,
  hydratePins,
  runWorker,
} from '../src/worker.js';
import { createModifyBatcher, createModifyJoin } from '../src/batch.js';

const CAPS = {
  strict_tools: true,
  speculative_grammar_delivery: true,
  supports_vision: false,
  max_model_len: 1_000_000,
};

function numberedFile(count) {
  return `${Array.from({ length: count }, (_, index) => `line ${index + 1}`).join('\n')}\n`;
}

function toolCallEvent(id, name, args) {
  const raw = JSON.stringify(args);
  return {
    tool_call_delta: {
      call_index: 0,
      id,
      name,
      arguments_delta: raw,
      completed: true,
      arguments_json: raw,
    },
  };
}

function completedEvent(continuationId, finishReason = 'tool_calls') {
  return {
    completed: {
      continuation: { continuation_id: continuationId },
      finish_reason: finishReason,
      prompt_tokens: 10,
      reused_tokens: 0,
      output_tokens: 2,
    },
  };
}

function modifyService({ writePath, writeContent, onSecondRound = undefined }) {
  let round = 0;
  const client = {
    async *sessionTurn() {
      round += 1;
      if (round === 1) {
        yield toolCallEvent('call-write', 'write', { path: writePath, content: writeContent });
        yield completedEvent('worker-cont-1');
        return;
      }
      if (typeof onSecondRound === 'function') await onSecondRound();
      yield toolCallEvent('call-finish', 'finish', { success: true, summary: 'edited the file', pins: [], image_pins: [] });
      yield completedEvent('worker-cont-2');
    },
    async deleteContinuation() {},
  };
  return {
    client,
    adapter: { async capabilities() { return CAPS; } },
  };
}

function runModify(service, repo, { callId, task, onModifyResult = undefined }) {
  return runWorker({
    service,
    kind: 'modify',
    assignment: task,
    allTurnCalls: [{ id: callId, name: 'modify', arguments: '{}', continuationId: 'trunk-cont' }],
    activeCallId: callId,
    repoRoot: repo,
    signal: new AbortController().signal,
    ...(onModifyResult === undefined ? {} : { onModifyResult }),
  });
}

function expandedPinHeader(result, rel, reason) {
  const match = result.match(new RegExp(`--- ${rel.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}:(\\d+)-(\\d+) \\(merge conflict: ${reason.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\) ---`));
  return match;
}

test('extractConflictSpans finds standard hunks, unclosed blocks, and CRLF/LF identically', () => {
  assert.equal(CONFLICT_PIN_CONTEXT_LINES, 5);
  assert.deepEqual(extractConflictSpans('plain\ntext\n'), []);
  assert.deepEqual(extractConflictSpans('<<<<<<< ours\nleft\n=======\nright\n>>>>>>> theirs\n'), [
    { startLine: 1, endLine: 5 },
  ]);
  const multiple = [
    'before',
    '<<<<<<< ours',
    'one',
    '=======',
    'two',
    '>>>>>>> theirs',
    'middle',
    '<<<<<<< ours',
    'three',
    '=======',
    'four',
    '>>>>>>> theirs',
    'after',
    '',
  ].join('\n');
  const expected = [{ startLine: 2, endLine: 6 }, { startLine: 8, endLine: 12 }];
  assert.deepEqual(extractConflictSpans(multiple), expected);
  assert.deepEqual(extractConflictSpans(multiple.replace(/\n/g, '\r\n')), expected, 'CRLF yields the same lines');
  assert.deepEqual(extractConflictSpans('zero\n<<<<<<< ours\nstill open\nlast line\n'), [
    { startLine: 2, endLine: 4 },
  ], 'an unclosed block closes at the final line');
  assert.deepEqual(extractConflictSpans('<<<<<<< ours'), [{ startLine: 1, endLine: 1 }]);
  assert.deepEqual(extractConflictSpans('>>>>>>> theirs\n<<<<<<< ours\nx\n>>>>>>> y\n'), [
    { startLine: 2, endLine: 4 },
  ]);
});

test('hydrateConflictPins expands ±5 lines, merges overlapping/adjacent spans, clamps bounds, and skips non-marker conflicts', async () => {
  const repo = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'flare-conflict-pins-')));
  const outside = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'flare-conflict-outside-')));
  try {
    await fs.writeFile(path.join(repo, 'overlap.txt'), numberedFile(12));
    await fs.writeFile(path.join(repo, 'adjacent.txt'), numberedFile(17));
    await fs.writeFile(path.join(repo, 'eof.txt'), numberedFile(20));
    await fs.writeFile(path.join(outside, 'secret.txt'), numberedFile(10));
    const reason = '1 merge conflict(s) — conflict markers written';
    const pins = await hydrateConflictPins(repo, [
      // Expanded [1,8] and [1,10] overlap and start before line 1: one pin, clamped at 1.
      { rel: 'overlap.txt', kind: 'text', reason, candidates: [], conflictSpans: [{ startLine: 2, endLine: 3 }, { startLine: 4, endLine: 5 }] },
      // Expanded [1,8] and [9,19] are adjacent (9 <= 8 + 1): one merged pin; end clamps to 17.
      { rel: 'adjacent.txt', kind: 'text', reason, candidates: [], conflictSpans: [{ startLine: 2, endLine: 3 }, { startLine: 14, endLine: 14 }] },
      // Expanded [13,24] clamps to the 20-line file.
      { rel: 'eof.txt', kind: 'text', reason, candidates: [], conflictSpans: [{ startLine: 18, endLine: 19 }] },
      // Structural/binary/non-marker conflicts have no spans and are skipped.
      { rel: 'overlap.txt', kind: 'structural', reason: 'structural conflict', candidates: [] },
      { rel: 'overlap.txt', kind: 'binary', reason: 'binary conflict', candidates: [], conflictSpans: [] },
      // Out-of-repo and .git paths are dropped by hydratePins containment.
      { rel: '../secret.txt', kind: 'text', reason, candidates: [], conflictSpans: [{ startLine: 1, endLine: 1 }] },
      { rel: '.git/config', kind: 'text', reason, candidates: [], conflictSpans: [{ startLine: 1, endLine: 1 }] },
    ]);
    assert.equal(pins.length, 3);
    assert.deepEqual(pins.map(pin => [pin.path, pin.start_line, pin.end_line]), [
      ['overlap.txt', 1, 10],
      ['adjacent.txt', 1, 17],
      ['eof.txt', 13, 20],
    ]);
    for (const pin of pins) {
      assert.equal(pin.note, `merge conflict: ${reason}`);
      assert.match(pin.snippet, /^L\d+: /);
    }
    assert.match(pins[0].snippet, /^L1: line 1\n[\s\S]*L10: line 10\n$/);
    assert.match(pins[2].snippet, /^L13: line 13\n[\s\S]*L20: line 20\n$/);
    assert.doesNotMatch(pins[2].snippet, /L21:/);

    // A conflict on an escaping symlink target also stays contained.
    await fs.symlink(path.join(outside, 'secret.txt'), path.join(repo, 'escape.txt'));
    const escaped = await hydrateConflictPins(repo, [
      { rel: 'escape.txt', kind: 'text', reason, candidates: [], conflictSpans: [{ startLine: 1, endLine: 1 }] },
    ]);
    assert.deepEqual(escaped, []);
  } finally {
    await fs.rm(repo, { recursive: true, force: true });
    await fs.rm(outside, { recursive: true, force: true });
  }
});

test('hydratePins rejects binary/NUL content and clamps ends to the file', async () => {
  const repo = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'flare-pin-binary-')));
  try {
    await fs.writeFile(path.join(repo, 'nul.txt'), Buffer.from('one\ntwo\0three\n'));
    await fs.writeFile(path.join(repo, 'bad-utf8.txt'), Buffer.from([0xff, 0xfe, 0x41, 0x0a]));
    await fs.writeFile(path.join(repo, 'empty.txt'), '');
    await fs.writeFile(path.join(repo, 'short.txt'), 'one\ntwo\nthree\n');
    const pins = await hydratePins(repo, [
      { path: 'nul.txt', start_line: 1, end_line: 2 },
      { path: 'bad-utf8.txt', start_line: 1, end_line: 1 },
      { path: 'empty.txt', start_line: 1, end_line: 1 },
      { path: 'short.txt', start_line: 2, end_line: 99 },
      { path: 'short.txt', start_line: 2, end_line: 1 },
    ]);
    assert.equal(pins.pins.length, 2);
    assert.equal(pins.dropped, 3);
    assert.deepEqual(
      pins.pins.map(pin => [pin.path, pin.start_line, pin.end_line, pin.snippet]),
      [
        ['short.txt', 2, 3, 'L2: two\nL3: three\n'],
        ['short.txt', 2, 2, 'L2: two\n'],
      ],
    );
  } finally {
    await fs.rm(repo, { recursive: true, force: true });
  }
});

test('formatConflictsBlock shows marker spans inline and appends auto conflict pins', () => {
  const reason = '1 merge conflict(s) — conflict markers written';
  const block = formatConflictsBlock([
    {
      rel: 'lines.txt',
      kind: 'text',
      reason,
      candidates: ['lines.txt.conflict'],
      conflictSpans: [{ startLine: 10, endLine: 18 }, { startLine: 40, endLine: 46 }],
    },
    {
      rel: 'logo.png',
      kind: 'binary',
      reason: 'binary conflict — kept ours in place, no markers written',
      candidates: ['logo.png.base'],
    },
  ], [
    { path: 'lines.txt', start_line: 5, end_line: 23, note: `merge conflict: ${reason}`, snippet: 'L5: context\nL10: <<<<<<< ours\n' },
  ]);
  assert.match(block, /- lines\.txt \(L10-L18, L40-L46\) — 1 merge conflict\(s\) — conflict markers written; candidates: lines\.txt\.conflict/);
  assert.match(block, /- logo\.png — binary conflict — kept ours in place, no markers written; candidates: logo\.png\.base/);
  assert.match(block, /Pins \(verbatim from disk\):/);
  assert.match(block, /--- lines\.txt:5-23 \(merge conflict: 1 merge conflict\(s\) — conflict markers written\) ---\nL5: context\nL10: <<<<<<< ours/);
  // Without conflict pins the block has no pins section.
  assert.equal(formatConflictsBlock([{ rel: 'x.txt', kind: 'text', reason, candidates: [] }]).includes('Pins ('), false);
});

test('single-worker host-edit conflict reports spans and auto-hydrates the ±5-line marker hunk', async () => {
  const repo = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'flare-single-conflict-')));
  try {
    await fs.writeFile(path.join(repo, 'conflict.txt'), numberedFile(30));
    const workerContent = numberedFile(30).replace('line 12\n', 'worker line 12\n');
    const service = modifyService({
      writePath: 'conflict.txt',
      writeContent: workerContent,
      onSecondRound: async () => {
        // The host changes the same line after this worker opened its base snapshot.
        await fs.writeFile(path.join(repo, 'conflict.txt'), numberedFile(30).replace('line 12\n', 'host line 12\n'));
      },
    });
    const result = await runModify(service, repo, { callId: 'call-modify', task: 'edit conflict.txt' });
    const disk = await fs.readFile(path.join(repo, 'conflict.txt'), 'utf8');
    const spans = extractConflictSpans(disk);
    assert.equal(spans.length, 1, 'merge wrote one conflict marker block');
    assert.deepEqual(extractConflictSpans(disk), spans);
    assert.match(result, /^success: false\nSummary: edited the file/);
    assert.match(result, /Conflicts \(1\) — this worker's change could not be applied to the repository:/);
    assert.ok(result.includes(`- conflict.txt (L${spans[0].startLine}-L${spans[0].endLine}) — 1 merge conflict(s) — conflict markers written`));
    const lines = disk.split(/\r?\n/);
    if (lines[lines.length - 1] === '') lines.pop();
    const expectedStart = Math.max(1, spans[0].startLine - CONFLICT_PIN_CONTEXT_LINES);
    const expectedEnd = Math.min(lines.length, spans[0].endLine + CONFLICT_PIN_CONTEXT_LINES);
    const reason = '1 merge conflict(s) — conflict markers written';
    assert.ok(expandedPinHeader(result, 'conflict.txt', reason), `expected conflict pin header in:\n${result}`);
    assert.ok(result.includes(`--- conflict.txt:${expectedStart}-${expectedEnd} (merge conflict: ${reason}) ---`));
    assert.match(result, /Pins \(verbatim from disk\):/);
    assert.ok(result.includes(`L${spans[0].startLine}: <<<<<<< ours`));
    assert.ok(result.includes(`L${spans[0].endLine}: >>>>>>> theirs`));
    assert.ok(result.includes(`L${expectedStart}: ${lines[expectedStart - 1]}`), 'pin includes the full ±5 pre-context');
    assert.ok(result.includes(`L${expectedEnd}: ${lines[expectedEnd - 1]}`), 'pin includes the full ±5 post-context');
  } finally {
    await fs.rm(repo, { recursive: true, force: true });
  }
});

test('parallel two-worker overlapping text conflict reports spans and auto-hydrates the ±5-line marker hunk', async () => {
  const repo = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'flare-parallel-conflict-')));
  const batcher = createModifyBatcher({
    apply: async (workspace) => workspace.applyToRepo(),
    merge: async (workspaces, context, meta) => mergeModifyWorkspaces(context.repoRoot, workspaces, {
      owners: meta?.owners,
    }),
  });
  try {
    await fs.writeFile(path.join(repo, 'conflict.txt'), numberedFile(30));
    const key = 'sess-parallel:trunk-cont';
    const context = { repoRoot: repo, sessionId: 'sess-parallel' };
    const joinA = createModifyJoin({
      batcher,
      key,
      expected: 2,
      context,
      owner: { callId: 'call-a', task: 'worker A' },
    });
    const joinB = createModifyJoin({
      batcher,
      key,
      expected: 2,
      context,
      owner: { callId: 'call-b', task: 'worker B' },
    });
    const resultA = runModify(
      modifyService({
        writePath: 'conflict.txt',
        writeContent: numberedFile(30).replace('line 12\n', 'worker A line 12\n'),
      }),
      repo,
      { callId: 'call-a', task: 'worker A', onModifyResult: (workspace, diff, success) => joinA(workspace, success) },
    );
    const resultB = runModify(
      modifyService({
        writePath: 'conflict.txt',
        writeContent: numberedFile(30).replace('line 12\n', 'worker B line 12\n'),
      }),
      repo,
      { callId: 'call-b', task: 'worker B', onModifyResult: (workspace, diff, success) => joinB(workspace, success) },
    );
    const [a, b] = await Promise.all([resultA, resultB]);
    const disk = await fs.readFile(path.join(repo, 'conflict.txt'), 'utf8');
    const spans = extractConflictSpans(disk);
    assert.equal(spans.length, 1, 'the merge wrote conflict markers');
    const conflictedResults = [a, b].filter(result => result.includes('Conflicts (1)'));
    assert.equal(conflictedResults.length, 1, 'only the last joiner owns the merge conflict');
    const result = conflictedResults[0];
    assert.match(result, /^success: false/);
    assert.ok(result.includes(`- conflict.txt (L${spans[0].startLine}-L${spans[0].endLine}) — 1 merge conflict(s) — conflict markers written`));
    const lines = disk.split(/\r?\n/);
    if (lines[lines.length - 1] === '') lines.pop();
    const expectedStart = Math.max(1, spans[0].startLine - CONFLICT_PIN_CONTEXT_LINES);
    const expectedEnd = Math.min(lines.length, spans[0].endLine + CONFLICT_PIN_CONTEXT_LINES);
    const reason = '1 merge conflict(s) — conflict markers written';
    assert.ok(result.includes(`--- conflict.txt:${expectedStart}-${expectedEnd} (merge conflict: ${reason}) ---`));
    assert.match(result, /Pins \(verbatim from disk\):/);
    assert.ok(result.includes(`L${spans[0].startLine}: <<<<<<< ours`));
    assert.ok(result.includes(`L${spans[0].endLine}: >>>>>>> theirs`));
    assert.ok(result.includes(`L${expectedStart}: ${lines[expectedStart - 1]}`));
    assert.ok(result.includes(`L${expectedEnd}: ${lines[expectedEnd - 1]}`));
  } finally {
    batcher.dispose('sess-parallel:');
    await fs.rm(repo, { recursive: true, force: true });
  }
});
