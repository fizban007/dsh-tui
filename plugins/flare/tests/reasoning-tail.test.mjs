import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  WORKER_REASONING_FLUSH_INTERVAL_MS,
  WORKER_REASONING_TAIL_CHARS,
  appendTailWindow,
  runWorker,
  tailChars,
} from '../src/worker.js';

const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

/** Build one worker turn's `finish` tool-call delta. */
function finishDelta(summary = 'done', success = true) {
  const args = JSON.stringify({ success, summary, pins: [] });
  return {
    tool_call_delta: {
      call_index: 0,
      id: 'call-finish',
      name: 'finish',
      arguments_delta: args,
      completed: true,
      arguments_json: args,
    },
  };
}

/** The `completed` event that closes a fake turn. */
function completedEvent(id = 'worker-1') {
  return {
    completed: {
      continuation: { continuation_id: id },
      finish_reason: 'tool_calls',
      prompt_tokens: 10,
      reused_tokens: 0,
      output_tokens: 4,
    },
  };
}

/** True when `text` carries an unpaired UTF-16 surrogate (a split astral character). */
function hasLoneSurrogate(text) {
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(index + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        index += 1;
        continue;
      }
      return true;
    }
    if (code >= 0xdc00 && code <= 0xdfff) return true;
  }
  return false;
}

/**
 * Where `tail` sits inside `full`, counted in code points: `start`/`end` delimit the
 * window the snapshot covers in the whole reasoning stream. Undefined when the text does
 * not appear at all (a snapshot that is not drawn from the stream).
 */
function tailWindowEnd(full, tail) {
  const haystack = [...full];
  const needle = [...tail];
  if (needle.length === 0 || needle.length > haystack.length) return undefined;
  for (let start = 0; start + needle.length <= haystack.length; start += 1) {
    let matches = true;
    for (let offset = 0; offset < needle.length; offset += 1) {
      if (haystack[start + offset] !== needle[offset]) {
        matches = false;
        break;
      }
    }
    if (matches) return { start, end: start + needle.length };
  }
  return undefined;
}

async function makeRepo() {
  const repo = await fs.mkdtemp(path.join(os.tmpdir(), 'flare-thinking-'));
  await fs.writeFile(path.join(repo, 'hello.txt'), 'hello\n');
  return repo;
}

function serviceFor(client, capabilities = {}) {
  return {
    client,
    adapter: {
      async capabilities() {
        return {
          strict_tools: true,
          speculative_grammar_delivery: true,
          supports_vision: false,
          allow_logprobs: true,
          max_model_len: 100000,
          ...capabilities,
        };
      },
    },
  };
}

/** Run a scout worker against `client` and collect every progress event it emitted. */
async function runScout({ client, repoRoot, signal = new AbortController().signal, progress = [] }) {
  const summaries = [];
  const result = await runWorker({
    service: serviceFor(client),
    kind: 'scout',
    assignment: 'inspect the repository',
    allTurnCalls: [{ id: 'call-scout', name: 'scout', arguments: '{}', continuationId: 'trunk-cont' }],
    activeCallId: 'call-scout',
    repoRoot,
    signal,
    onProgress: (event) => { progress.push(event); },
    onSummary: (meta) => { summaries.push(meta); },
  });
  return { result, progress, summaries };
}

/** The `phase: 'thinking'` events, split into snapshots (`thinking: true`) and clears. */
function thinkingEvents(progress) {
  const events = progress.filter(event => event.phase === 'thinking');
  return {
    all: events,
    snapshots: events.filter(event => event.thinking === true),
    clears: events.filter(event => event.thinking === false),
  };
}

test('tailChars keeps the last 512 code points and never splits a surrogate pair', () => {
  assert.equal(WORKER_REASONING_TAIL_CHARS, 512);
  assert.equal(WORKER_REASONING_FLUSH_INTERVAL_MS, 100);

  // ASCII: a trailing slice, not a head slice.
  const ascii = `${'a'.repeat(100)}${'b'.repeat(600)}`;
  assert.equal(tailChars(ascii), 'b'.repeat(512));
  assert.ok(tailChars(ascii).endsWith('b'.repeat(512)));

  // Short inputs pass through untouched; empty/non-string inputs return ''.
  assert.equal(tailChars('short'), 'short');
  assert.equal(tailChars(''), '');
  assert.equal(tailChars(undefined), '');
  assert.equal(tailChars(null), '');

  // Multi-byte UTF-8: CJK characters are one code point each.
  const cjk = '漢'.repeat(600);
  const cjkTail = tailChars(cjk);
  assert.equal(cjkTail, '漢'.repeat(512));
  assert.equal([...cjkTail].length, 512);
  assert.equal(cjkTail.isWellFormed(), true);

  // Astral emoji: 600 surrogate pairs (1200 UTF-16 units) → 512 intact pairs.
  const emoji = '😀'.repeat(600);
  const emojiTail = tailChars(emoji);
  assert.equal(emojiTail, '😀'.repeat(512));
  assert.equal([...emojiTail].length, 512, 'the cap counts code points, not UTF-16 units');
  assert.equal(emojiTail.length, 1024, 'every kept emoji is a whole surrogate pair');
  assert.equal(hasLoneSurrogate(emojiTail), false);
  assert.equal(emojiTail.isWellFormed(), true);

  // A trailing ASCII character after an emoji run misaligns the equivalent UTF-16 slice:
  // it starts on the low half of a pair. `tailChars` counts code points, so the window is
  // the trailing `x` plus 511 whole emoji and stays well-formed.
  const mixed = `${'😀'.repeat(600)}x`;
  const naive = mixed.slice(mixed.length - 1024);
  assert.equal(hasLoneSurrogate(naive), true, 'the naive UTF-16 slice splits a surrogate pair here');
  const mixedTail = tailChars(mixed);
  assert.equal([...mixedTail].length, 512);
  assert.equal(hasLoneSurrogate(mixedTail), false);
  assert.equal(mixedTail, `${'😀'.repeat(511)}x`);
  assert.equal(mixedTail.isWellFormed(), true);

  // An explicit cap and the degenerate caps.
  assert.equal(tailChars('abcdef', 3), 'def');
  assert.equal(tailChars('😀😀😀', 2), '😀😀');
  assert.equal(tailChars('abcdef', 0), '');
  assert.equal(tailChars('abcdef', -1), '');
});

test('a reasoning worker emits 100ms-throttled reasoningTail snapshots that replace, never append', async () => {
  const repo = await makeRepo();
  const chunks = Array.from({ length: 30 }, (_value, index) => `step ${index} `);
  const full = chunks.join('');
  const arrivals = [];
  const progress = [];
  const client = {
    async *sessionTurn() {
      for (const text of chunks) {
        yield { reasoning_delta: { text } };
        await sleep(6);
      }
      yield finishDelta('read the files');
      yield completedEvent();
    },
    async deleteContinuation() {},
  };
  try {
    await runScout({
      client,
      repoRoot: repo,
      progress,
    });
  } finally {
    await fs.rm(repo, { recursive: true, force: true });
  }
  const samples = progress
    .map((event, index) => ({ event, index }))
    .filter(({ event }) => event.phase === 'thinking' && event.thinking === true);

  // Coalesced: 30 tokens over ~180ms cannot produce 30 snapshots.
  assert.ok(samples.length >= 2, `expected periodic snapshots, got ${samples.length}`);
  assert.ok(samples.length < chunks.length, `deltas are throttled, not one snapshot per token (${samples.length})`);
  assert.ok(samples.length <= 6, `at most ~1 snapshot per 100ms window plus the phase-end flush (${samples.length})`);

  // Every snapshot is the trailing window of what had accumulated by then: the last 512
  // code points of the stream's prefix at that moment. An appended-delta emitter would
  // repeat only the fresh tokens (and so fail this), and a head-truncated buffer would
  // never end where the stream does.
  let previousEnd = 0;
  let previousLength = 0;
  for (const { event } of samples) {
    assert.equal(typeof event.reasoningTail, 'string');
    const points = [...event.reasoningTail];
    assert.ok(points.length <= WORKER_REASONING_TAIL_CHARS);
    assert.equal(hasLoneSurrogate(event.reasoningTail), false);
    const span = tailWindowEnd(full, event.reasoningTail);
    assert.ok(span !== undefined, `snapshot must come from the reasoning stream: ${JSON.stringify(event.reasoningTail)}`);
    assert.ok(span.end >= previousEnd, 'snapshots advance through the stream in order');
    previousEnd = span.end;
    assert.equal(
      event.reasoningTail,
      tailChars([...full].slice(0, span.end).join(''), WORKER_REASONING_TAIL_CHARS),
      'each snapshot is the full trailing window of the accumulated reasoning',
    );
    assert.ok(points.length >= previousLength, 'each snapshot covers at least as much reasoning as the last');
    previousLength = points.length;
  }
  // The phase-end flush carries the complete tail.
  const last = samples[samples.length - 1].event;
  assert.equal(last.reasoningTail, tailChars(full, WORKER_REASONING_TAIL_CHARS));

  // The window is bounded in code points even when a snapshot has to slide.
  assert.equal(tailChars(`${'z'.repeat(400)}${'y'.repeat(400)}`), `${'z'.repeat(112)}${'y'.repeat(400)}`);
});

test('a long reasoning stream slides the 512-code-point window and times snapshots at the interval', async () => {
  const repo = await makeRepo();
  // Emoji-heavy chunks push the accumulated reasoning past 512 code points so the
  // trailing window must slide; each chunk is a whole number of surrogate pairs.
  const chunks = Array.from({ length: 40 }, (_value, index) => `${'😀'.repeat(20)}${index} `);
  const full = chunks.join('');
  const snapshots = [];
  const progress = [];
  const client = {
    async *sessionTurn() {
      for (const text of chunks) {
        yield { reasoning_delta: { text } };
        await sleep(5);
      }
      yield finishDelta('done');
      yield completedEvent('worker-2');
    },
    async deleteContinuation() {},
  };
  const observe = (event) => {
    if (event.phase === 'thinking' && event.thinking === true) snapshots.push({ at: Date.now(), tail: event.reasoningTail });
  };
  const startedAt = Date.now();
  try {
    await runWorker({
      service: serviceFor(client),
      kind: 'scout',
      assignment: 'inspect the repository',
      allTurnCalls: [{ id: 'call-scout', name: 'scout', arguments: '{}', continuationId: 'trunk-cont' }],
      activeCallId: 'call-scout',
      repoRoot: repo,
      signal: new AbortController().signal,
      onProgress: (event) => {
        progress.push(event);
        observe(event);
      },
    });
  } finally {
    await fs.rm(repo, { recursive: true, force: true });
  }
  const elapsed = Date.now() - startedAt;
  assert.ok([...full].length > WORKER_REASONING_TAIL_CHARS, 'the test stream must exceed the 512-code-point window');
  assert.ok(snapshots.length >= 2, `expected several snapshots, got ${snapshots.length}`);
  assert.ok(snapshots.length < chunks.length, 'snapshots are throttled below one per token');

  for (const snapshot of snapshots) {
    assert.equal([...snapshot.tail].length <= WORKER_REASONING_TAIL_CHARS, true);
    assert.equal(hasLoneSurrogate(snapshot.tail), false);
    const span = tailWindowEnd(full, snapshot.tail);
    assert.ok(span !== undefined, 'each snapshot comes from the reasoning stream');
    assert.equal(
      snapshot.tail,
      tailChars([...full].slice(0, span.end).join(''), WORKER_REASONING_TAIL_CHARS),
      'each snapshot is the trailing 512-code-point window of the accumulated reasoning',
    );
  }
  // The window actually slid: the final snapshot is the last 512 code points, which no
  // longer contains the stream's opening text.
  const finalTail = snapshots[snapshots.length - 1].tail;
  assert.equal(finalTail, tailChars(full, WORKER_REASONING_TAIL_CHARS));
  assert.ok(!finalTail.includes(chunks[0].trim()));

  // Timer pacing: every interval between snapshots except the phase-end flush is at
  // least the flush interval minus a generous scheduler slack. (The flush fires the
  // moment thinking ends, so the last gap may be shorter.)
  const gaps = snapshots.slice(1).map((snapshot, index) => snapshot.at - snapshots[index].at);
  const pacedGaps = gaps.slice(0, Math.max(0, gaps.length - 1));
  assert.ok(pacedGaps.length >= 1, `expected at least one timer-paced gap, got ${JSON.stringify(gaps)}`);
  for (const gap of pacedGaps) {
    assert.ok(gap >= WORKER_REASONING_FLUSH_INTERVAL_MS - 20, `snapshot gap ${gap}ms is under the ${WORKER_REASONING_FLUSH_INTERVAL_MS}ms throttle (elapsed ${elapsed}ms)`);
  }
});

test('thinking clears when a tool call starts, when a tool result lands, and on worker finish', async () => {
  const repo = await makeRepo();
  const firstChunks = ['planning ', 'the ', 'read '];
  const secondChunks = ['reading ', 'succeeded, ', 'summarising '];
  const readArgs = JSON.stringify({ path: 'hello.txt' });
  let turn = 0;
  const client = {
    async *sessionTurn() {
      turn += 1;
      if (turn === 1) {
        for (const text of firstChunks) yield { reasoning_delta: { text } };
        yield {
          tool_call_delta: {
            call_index: 0,
            id: 'call-read',
            name: 'read',
            arguments_delta: readArgs,
            completed: true,
            arguments_json: readArgs,
          },
        };
        yield completedEvent('worker-read');
        return;
      }
      for (const text of secondChunks) yield { reasoning_delta: { text } };
      yield finishDelta('read hello.txt');
      yield completedEvent('worker-finish');
    },
    async deleteContinuation() {},
  };
  const progress = [];
  try {
    await runScout({ client, repoRoot: repo, progress });
  } finally {
    await fs.rm(repo, { recursive: true, force: true });
  }
  const { all, snapshots, clears } = thinkingEvents(progress);
  assert.ok(snapshots.length >= 2, 'both reasoning phases emit snapshots');
  assert.ok(clears.length >= 2, 'the tool call and the run end each emit a clear');

  // Every clear carries an empty tail.
  for (const clear of clears) {
    assert.equal(clear.thinking, false);
    assert.equal(clear.reasoningTail, '');
    assert.equal(typeof clear.round, 'number');
  }

  // The clear for the tool call is emitted immediately before the `tool` event: the
  // preview must never outlive the step it describes.
  const toolReadIndex = progress.findIndex(event => event.phase === 'tool' && event.tool === 'read');
  assert.ok(toolReadIndex > 0, 'the read tool call is reported');
  const beforeTool = progress[toolReadIndex - 1];
  assert.equal(beforeTool.phase, 'thinking');
  assert.equal(beforeTool.thinking, false);
  assert.equal(beforeTool.reasoningTail, '');

  // The first phase's snapshots carry the first reasoning, and the second phase starts
  // from a clean window (no text leaks across the tool call).
  const firstPhase = snapshots.filter(event => !event.reasoningTail.includes('summarising'));
  assert.ok(firstPhase.some(event => event.reasoningTail === firstChunks.join('')));
  const secondPhase = snapshots.filter(event => event.reasoningTail.includes('summarising'));
  assert.ok(secondPhase.length >= 1, 'reasoning after the tool result opens a fresh window');
  for (const snapshot of secondPhase) {
    assert.ok(!snapshot.reasoningTail.includes('planning'), 'the pre-tool reasoning is gone');
    assert.ok(secondChunks.join('').endsWith(snapshot.reasoningTail));
  }

  // The clear before the `finish` tool event, and the final thinking event in the run.
  const toolFinishIndex = progress.findIndex(event => event.phase === 'tool' && event.tool === 'finish');
  assert.ok(toolFinishIndex > 0);
  const beforeFinish = progress[toolFinishIndex - 1];
  assert.equal(beforeFinish.phase, 'thinking');
  assert.equal(beforeFinish.thinking, false);
  assert.equal(beforeFinish.reasoningTail, '');

  const lastThinking = all[all.length - 1];
  assert.equal(lastThinking.thinking, false);
  assert.equal(lastThinking.reasoningTail, '');
  const lastThinkingIndex = progress.lastIndexOf(lastThinking);
  assert.equal(
    progress.slice(lastThinkingIndex + 1).filter(event => event.phase === 'thinking').length,
    0,
    'no thinking event follows the final clear',
  );
});

test('a cancelled reasoning worker clears thinking at once and leaves no timer running', async () => {
  const repo = await makeRepo();
  const controller = new AbortController();
  const progress = [];
  const client = {
    async *sessionTurn() {
      for (let index = 0; index < 4; index += 1) {
        yield { reasoning_delta: { text: `thinking ${index} ` } };
        await sleep(4);
      }
      // Abort mid-reasoning, while deltas are still pending in the throttle window: the
      // phase is active and dirty when the worker tears down.
      controller.abort();
      throw Object.assign(new Error('aborted'), { name: 'AbortError' });
    },
    async deleteContinuation() {},
  };
  let result;
  let summaries;
  try {
    ({ result, summaries } = await runScout({ client, repoRoot: repo, signal: controller.signal, progress }));
  } finally {
    await fs.rm(repo, { recursive: true, force: true });
  }
  assert.match(result, /success: false/);
  assert.equal(summaries.length, 1, 'the run reports exactly one summary');
  assert.equal(summaries[0].outcome, 'cancelled', 'an aborted worker is reported as cancelled');

  const { all, snapshots, clears } = thinkingEvents(progress);
  assert.ok(snapshots.length >= 1, 'the reasoning before the abort was previewed');
  assert.ok(clears.length >= 1, 'the cancellation emits a clear');
  const lastThinking = all[all.length - 1];
  assert.equal(lastThinking.thinking, false);
  assert.equal(lastThinking.reasoningTail, '');
  for (const snapshot of snapshots) {
    assert.ok([...snapshot.reasoningTail].length <= WORKER_REASONING_TAIL_CHARS);
    assert.equal(hasLoneSurrogate(snapshot.reasoningTail), false);
  }

  // No timer survives the run: wait several throttle intervals and confirm the stream
  // is silent.
  const settled = progress.length;
  await sleep(WORKER_REASONING_FLUSH_INTERVAL_MS * 3);
  assert.equal(progress.length, settled, 'no progress event arrives after the worker settled');
});

test('a worker that never reasons emits no thinking events at all', async () => {
  const repo = await makeRepo();
  const progress = [];
  const client = {
    async *sessionTurn() {
      yield finishDelta('no reasoning here');
      yield completedEvent('worker-quiet');
    },
    async deleteContinuation() {},
  };
  try {
    await runScout({ client, repoRoot: repo, progress });
  } finally {
    await fs.rm(repo, { recursive: true, force: true });
  }
  const { all } = thinkingEvents(progress);
  assert.deepEqual(all, [], 'a silent worker keeps the thinking preview off');
  const settled = progress.length;
  await sleep(WORKER_REASONING_FLUSH_INTERVAL_MS * 2);
  assert.equal(progress.length, settled);
});

test('the reasoning tail buffer is trimmed on append, so its work stays bounded (L10)', () => {
  // Contract: an append returns the trailing window of the concatenation, for any chunk
  // size and any chunk shape (ascii, astral pairs, mixed).
  const cases = [
    ['', 'hello'],
    ['abc', 'def'],
    ['a'.repeat(400), 'b'.repeat(400)],
    ['😀'.repeat(200), 'x'.repeat(400)],
    ['x'.repeat(300), '😀'.repeat(300)],
    ['x'.repeat(100), '😀'.repeat(600)],
    ['prefix', 'tail'.repeat(500)],
    // An oversized single chunk (2 MiB) fills the window on its own.
    ['x'.repeat(WORKER_REASONING_TAIL_CHARS), 'r'.repeat(2 * 1024 * 1024)],
  ];
  for (const [window, chunk] of cases) {
    const appended = appendTailWindow(window, chunk);
    assert.equal(appended, tailChars(window + chunk, WORKER_REASONING_TAIL_CHARS), JSON.stringify([window.length, chunk.length]));
    assert.ok([...appended].length <= WORKER_REASONING_TAIL_CHARS);
    assert.equal(hasLoneSurrogate(appended), false);
  }
  // A non-string chunk and a degenerate cap behave the way `tailChars` does.
  assert.equal(appendTailWindow('keep', undefined), 'keep');
  assert.equal(appendTailWindow('keep', ''), 'keep');
  assert.equal(appendTailWindow('abcdef', 'ghijk', 3), 'ijk');
  assert.equal(appendTailWindow(undefined, 'abcdef', 2), 'ef');

  // Bounded work: the buffer never grows past the window no matter how long the stream
  // runs, so a very long run of appends costs a bounded scan each time.
  let window = '';
  const started = performance.now();
  for (let index = 0; index < 200_000; index += 1) window = appendTailWindow(window, `chunk ${index} `);
  const elapsed = performance.now() - started;
  assert.ok([...window].length <= WORKER_REASONING_TAIL_CHARS, 'the buffer stays bounded across appends');
  assert.ok(window.length <= 2 * WORKER_REASONING_TAIL_CHARS, 'the buffer is bounded in UTF-16 units too, not just code points');
  assert.ok(window.endsWith('chunk 199999 '), 'the window keeps the newest reasoning');
  assert.equal(hasLoneSurrogate(window), false);
  assert.ok(elapsed < 5_000, `200k appends took ${elapsed.toFixed(1)}ms`);

  // Trimming a multi-megabyte string is a scan of the window, not of the string: the
  // whole-string `Array.from` this replaced (and the per-snapshot re-scan it implied) were
  // proportional to everything reasoned so far.
  const huge = `${'a'.repeat(8 * 1024 * 1024)}tail!`;
  const trimStarted = performance.now();
  const trimmed = tailChars(huge, WORKER_REASONING_TAIL_CHARS);
  const trimElapsed = performance.now() - trimStarted;
  assert.equal([...trimmed].length, WORKER_REASONING_TAIL_CHARS);
  assert.ok(trimmed.endsWith('tail!'));
  assert.ok(trimElapsed < 500, `tailChars on 8 MiB took ${trimElapsed.toFixed(1)}ms`);
});

test('a long reasoning stream keeps every snapshot inside the window and settles promptly (L10)', async () => {
  const repo = await makeRepo();
  // Distinct tokens so the loop guard's repetition scan stays quiet, with astral pairs mixed
  // in so the sliding window has to cut on whole code points. Pacing the chunks lets the
  // throttled snapshots fire while the stream runs, so the window is observed sliding.
  const chunks = Array.from({ length: 40 }, (_value, index) => (
    `${Array.from({ length: 90 }, (_word, word) => `w${index}p${word} `).join('')}😀${index % 7}`
  ));
  const full = chunks.join('');
  const snapshots = [];
  const client = {
    async *sessionTurn() {
      for (const text of chunks) {
        yield { reasoning_delta: { text } };
        await sleep(6);
      }
      yield finishDelta('done');
      yield completedEvent('worker-large');
    },
    async deleteContinuation() {},
  };
  const startedAt = Date.now();
  try {
    await runWorker({
      service: serviceFor(client),
      kind: 'scout',
      assignment: 'inspect the repository',
      allTurnCalls: [{ id: 'call-scout', name: 'scout', arguments: '{}', continuationId: 'trunk-cont' }],
      activeCallId: 'call-scout',
      repoRoot: repo,
      signal: new AbortController().signal,
      // Only the thinking channel is retained: the coalesced `reasoning` deltas are
      // thousands of events and say nothing about the tail buffer.
      onProgress: (event) => {
        if (event.phase === 'thinking' && event.thinking === true) snapshots.push(event.reasoningTail);
      },
    });
  } finally {
    await fs.rm(repo, { recursive: true, force: true });
  }
  const elapsed = Date.now() - startedAt;
  assert.ok([...full].length > WORKER_REASONING_TAIL_CHARS * 20, 'the stream slides the window many times over');
  assert.ok(snapshots.length >= 2, `expected several snapshots, got ${snapshots.length}`);
  for (const tail of snapshots) {
    assert.ok([...tail].length <= WORKER_REASONING_TAIL_CHARS, 'every snapshot is inside the 512-code-point window');
    assert.equal(hasLoneSurrogate(tail), false, 'no snapshot splits a surrogate pair');
  }
  assert.equal(snapshots[snapshots.length - 1], tailChars(full, WORKER_REASONING_TAIL_CHARS), 'the last snapshot is the stream tail');
  assert.ok(elapsed < 10_000, `a long reasoning stream took ${elapsed}ms`);
});
