import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { apply as applyAgent, forkPromptPreflightError } from '../agent.js';
import { createModifyPreflight } from '../src/batch.js';

/**
 * Shared CI runners add scheduling noise to a wall-clock ceiling; `CI=true`/`CI=1` widens the
 * bounce budget here while the regression it guards (a sibling started a worker, taking minutes)
 * still fails either way.
 */
const CI_RUN = process.env.CI === 'true' || process.env.CI === '1';

const CAPABILITIES = {
  strict_tools: true,
  speculative_grammar_delivery: true,
  supports_vision: false,
  max_model_len: 1_000_000,
};

const FINISH_ARGS = JSON.stringify({ success: true, summary: 'done', pins: [], image_pins: [] });

/** One assistant turn's `tool-call` delta. */
function* toolCallDelta(id, name, args) {
  yield { tool_call_delta: { call_index: 0, id, name, arguments_delta: args, completed: true, arguments_json: args } };
}

/** The `completed` event that closes one fake worker round. */
function completed(continuationId) {
  return {
    completed: {
      continuation: { continuation_id: continuationId },
      finish_reason: 'tool_calls',
      prompt_tokens: 10,
      reused_tokens: 5,
      output_tokens: 2,
    },
  };
}

/** A repository fixture with three tracked files. */
async function makeRepo(prefix) {
  const repo = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  for (const name of ['a.txt', 'b.txt', 'c.txt']) await fs.writeFile(path.join(repo, name), 'one\n');
  return repo;
}

/** Apply the Flare plugin against `service` and return the registered tools and listeners. */
function loadPlugin(service) {
  const tools = new Map();
  const handlers = new Map();
  applyAgent({
    get: name => (name === 'flare' ? service : undefined),
    on: (name, handler) => { handlers.set(name, [...(handlers.get(name) ?? []), handler]); },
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
  return { tools, handlers };
}

/** A fake Flare service whose `sessionTurn` is scripted by `turn` and counted in `turns`. */
function fakeService(turn, turns = []) {
  return {
    client: {
      async *sessionTurn(start) {
        turns.push(start);
        yield* turn(start);
      },
      async deleteContinuation() {},
    },
    adapter: {
      async capabilities() {
        return CAPABILITIES;
      },
    },
  };
}

/** A session whose newest assistant message dispatched `calls` on one trunk continuation. */
function sessionFor(repo, sessionId, calls, continuationId = 'trunk-cont') {
  return {
    id: sessionId,
    header: { cwd: repo },
    deriveMessages: () => [{
      role: 'assistant',
      content: calls.map(call => ({
        type: 'tool-call',
        id: call.id,
        name: call.name ?? 'modify',
        arguments: JSON.stringify(call.args),
      })),
      source: { replayState: { response: { continuationId } } },
    }],
  };
}

const execFor = (agent, callId, signal = new AbortController().signal) => ({ agent, callId, signal });

test('the pre-flight batch seals on the next microtask and clears its session slot', async () => {
  const preflight = createModifyPreflight();
  assert.equal(preflight.pending(), 0);

  // Two registrations in the same tick join one batch, so one failure bounces both. The
  // registration is synchronous: the batch is open before either call awaits its seal.
  const failed = preflight.enroll('s1', 'modify task must not be empty');
  const sibling = preflight.enroll('s1', null);
  assert.equal(preflight.pending(), 1, 'both calls registered in the same open batch');
  const bounced = { ok: false, firstError: 'modify task must not be empty' };
  assert.deepEqual(await failed, bounced);
  assert.deepEqual(await sibling, bounced);
  assert.equal(preflight.pending(), 0, 'the seal cleared the session slot');

  // A registration after the seal gets a fresh batch: no stale failure bounces it.
  assert.deepEqual(await preflight.enroll('s1', null), { ok: true });

  // A clean batch proceeds, and sessions never share a batch.
  const other = preflight.enroll('s2', null);
  const clean = preflight.enroll('s3', null);
  assert.equal(preflight.pending(), 2);
  assert.deepEqual(await other, { ok: true });
  assert.deepEqual(await clean, { ok: true });

  // dispose releases a caller waiting on an open batch instead of stranding it.
  const waiting = preflight.enroll('s4', null);
  preflight.dispose();
  assert.deepEqual(await waiting, { ok: true });
  assert.equal(preflight.pending(), 0);
});

test('pre-flight validation names the rejected field, count, overage and type only', () => {
  assert.equal(forkPromptPreflightError('modify', { task: 'change a.txt' }), null);
  assert.equal(forkPromptPreflightError('modify', { task: '   ' }), 'modify task must not be empty');
  assert.equal(forkPromptPreflightError('modify', {}), 'modify task must not be empty');
  assert.equal(forkPromptPreflightError('modify', { task: null }), 'modify task must not be empty');
  assert.equal(forkPromptPreflightError('modify', { task: 42 }), 'modify task must be a string');
  assert.equal(forkPromptPreflightError('scout', { question: ['q'] }), 'scout question must be a string');
  const overCap = forkPromptPreflightError('modify', { task: `SECRET_TASK ${'x'.repeat(1190)}` });
  assert.equal(
    overCap,
    'modify task is 1202 chars (2 over the 1200-char hard limit; target <=400 chars); trim or split into smaller sequential calls.',
  );
  assert.ok(!overCap.includes('SECRET_TASK'), 'the validation error never echoes prompt text');
  // A prompt inside the hard cap passes pre-flight even over the soft limit: it runs, with a note.
  assert.equal(forkPromptPreflightError('modify', { task: 'x'.repeat(601) }), null);
  assert.equal(forkPromptPreflightError('modify', { task: 'x'.repeat(1200) }), null);
  assert.equal(forkPromptPreflightError('modify', { task: '😀'.repeat(1200) }), null, '1200 code points');
  assert.equal(
    forkPromptPreflightError('modify', { task: '😀'.repeat(1201) }),
    'modify task is 1201 chars (1 over the 1200-char hard limit; target <=400 chars); trim or split into smaller sequential calls.',
  );
});

test('an invalid modify bounces its valid siblings at 0 ms with zero worker streams', async () => {
  const cases = [
    ['over the hard cap', `SECRET_TASK ${'x'.repeat(1190)}`, 'modify task is 1202 chars (2 over the 1200-char hard limit; target <=400 chars); trim or split into smaller sequential calls.'],
    ['empty', '   ', 'modify task must not be empty'],
  ];
  for (const [label, invalidTask, expectedError] of cases) {
    const repo = await makeRepo(`flare-preflight-${label.replace(/\s+/g, '-')}-`);
    try {
      const turns = [];
      // Any worker stream would be a failure: the barrier must bounce before the client is
      // ever reached.
      const service = fakeService(function* sessionTurn() {
        throw new Error('no worker may start for a bounced batch');
      }, turns);
      const { tools } = loadPlugin(service);
      const calls = [
        { id: 'call-a', args: { task: 'change a.txt' } },
        { id: 'call-b', args: { task: invalidTask } },
        { id: 'call-c', args: { task: 'change c.txt' } },
      ];
      const session = sessionFor(repo, `sess-bounce-${label}`, calls);
      const agent = { session, model: { current: () => ({}) } };

      const started = Date.now();
      const results = await Promise.allSettled([
        tools.get('modify').execute({ task: 'change a.txt' }, execFor(agent, 'call-a')),
        tools.get('modify').execute({ task: invalidTask }, execFor(agent, 'call-b')),
        tools.get('modify').execute({ task: 'change c.txt' }, execFor(agent, 'call-c')),
      ]);
      const elapsed = Date.now() - started;

      assert.ok(elapsed < (CI_RUN ? 500 : 100), `${label}: the bounced batch settled in ${elapsed}ms, not at 0 ms`);
      assert.equal(turns.length, 0, `${label}: no worker LLM stream may be opened`);
      assert.ok(results.every(result => result.status === 'rejected'), `${label}: every modify call settles`);
      // The invalid call reports its own exact validation error.
      assert.equal(results[1].reason.message, expectedError);
      // …and the valid siblings return at once with the bounce, naming the first failure.
      const bounce = `Cancelled before starting because a sibling modify call failed pre-flight validation (${expectedError}); fix the invalid call and re-dispatch.`;
      assert.equal(results[0].reason.message, bounce);
      assert.equal(results[2].reason.message, bounce);
      assert.ok(!bounce.includes('SECRET_TASK'), 'the bounce never echoes prompt text');
      // Zero overlays ran: the repository is exactly as it was.
      for (const name of ['a.txt', 'b.txt', 'c.txt']) {
        assert.equal(await fs.readFile(path.join(repo, name), 'utf8'), 'one\n');
      }
    } finally {
      await fs.rm(repo, { recursive: true, force: true });
    }
  }
});

test('three valid parallel modify calls all run and their work merges', async () => {
  const repo = await makeRepo('flare-preflight-valid-');
  try {
    const files = ['a.txt', 'b.txt', 'c.txt'];
    const turns = [];
    let nextWorker = 0;
    const service = fakeService(function* sessionTurn(start) {
      const parent = start?.parent_continuation_id;
      if (typeof parent === 'string' && parent.startsWith('worker-cont-')) {
        // The worker's second round: finish, so its worktree joins the batch.
        yield* toolCallDelta('call-finish', 'finish', FINISH_ARGS);
        yield completed(`${parent}-done`);
        return;
      }
      const index = nextWorker;
      nextWorker += 1;
      const writeArgs = JSON.stringify({ path: files[index % files.length], content: 'two\n' });
      yield* toolCallDelta('call-write', 'write', writeArgs);
      yield completed(`worker-cont-${index}`);
    }, turns);

    const { tools } = loadPlugin(service);
    const calls = [
      { id: 'call-a', args: { task: 'change a.txt' } },
      { id: 'call-b', args: { task: 'change b.txt' } },
      { id: 'call-c', args: { task: 'change c.txt' } },
    ];
    const session = sessionFor(repo, 'sess-valid', calls);
    const agent = { session, model: { current: () => ({}) } };

    const results = await Promise.allSettled([
      tools.get('modify').execute({ task: 'change a.txt' }, execFor(agent, 'call-a')),
      tools.get('modify').execute({ task: 'change b.txt' }, execFor(agent, 'call-b')),
      tools.get('modify').execute({ task: 'change c.txt' }, execFor(agent, 'call-c')),
    ]);

    for (const result of results) {
      assert.equal(result.status, 'fulfilled', result.status === 'rejected' ? String(result.reason?.message) : '');
      assert.match(result.value, /^success: true/);
    }
    // Three workers ran: two rounds each.
    assert.equal(nextWorker, 3, 'all three modify calls started their own worker');
    assert.equal(turns.length, 6, 'every worker ran its write and finish rounds');
    // The merged result landed in the repository: each worker changed its own file.
    for (const name of files) {
      assert.equal(await fs.readFile(path.join(repo, name), 'utf8'), 'two\n', `${name} carries its sibling's change`);
    }
  } finally {
    await fs.rm(repo, { recursive: true, force: true });
  }
});

test('a failed scout never bounces its valid siblings', async () => {
  const repo = await makeRepo('flare-preflight-scout-');
  try {
    const turns = [];
    const service = fakeService(function* sessionTurn() {
      yield* toolCallDelta('call-finish', 'finish', JSON.stringify({ success: true, summary: 'found it', pins: [] }));
      yield completed('scout-cont');
    }, turns);
    const { tools } = loadPlugin(service);
    const overCap = `SECRET_QUESTION ${'q'.repeat(1202 - 'SECRET_QUESTION '.length)}`;
    const calls = [
      { id: 'call-a', name: 'scout', args: { question: 'locate the parser' } },
      { id: 'call-b', name: 'scout', args: { question: overCap } },
      { id: 'call-c', name: 'scout', args: { question: 'locate the tokenizer' } },
    ];
    const session = sessionFor(repo, 'sess-scout', calls);
    const agent = { session, model: { current: () => ({}) } };

    const results = await Promise.allSettled([
      tools.get('scout').execute({ question: 'locate the parser' }, execFor(agent, 'call-a')),
      tools.get('scout').execute({ question: overCap }, execFor(agent, 'call-b')),
      tools.get('scout').execute({ question: 'locate the tokenizer' }, execFor(agent, 'call-c')),
    ]);

    // The invalid scout reports its own over-cap error…
    assert.equal(results[1].status, 'rejected');
    assert.equal(
      results[1].reason.message,
      'scout question is 1202 chars (2 over the 1200-char hard limit; target <=400 chars); trim or split into smaller sequential calls.',
    );
    // …while the valid siblings are untouched by it and answer normally.
    assert.equal(results[0].status, 'fulfilled');
    assert.equal(results[2].status, 'fulfilled');
    assert.match(results[0].value, /^success: true\nSummary: found it/);
    assert.match(results[2].value, /^success: true\nSummary: found it/);
    assert.equal(turns.length, 2, 'both valid scouts ran their own worker stream');
  } finally {
    await fs.rm(repo, { recursive: true, force: true });
  }
});

test('a later turn after a bounced modify batch runs cleanly on a fresh batch', async () => {
  const repo = await makeRepo('flare-preflight-after-bounce-');
  try {
    const turns = [];
    let nextWorker = 0;
    const service = fakeService(function* sessionTurn(start) {
      const parent = start?.parent_continuation_id;
      if (typeof parent === 'string' && parent.startsWith('worker-cont-')) {
        yield* toolCallDelta('call-finish', 'finish', FINISH_ARGS);
        yield completed(`${parent}-done`);
        return;
      }
      nextWorker += 1;
      yield* toolCallDelta('call-write', 'write', JSON.stringify({ path: 'a.txt', content: 'two\n' }));
      yield completed('worker-cont-0');
    }, turns);
    const { tools } = loadPlugin(service);
    const agentFor = session => ({ session, model: { current: () => ({}) } });

    // Turn 1: one invalid sibling bounces the batch before any worker starts.
    const bounced = sessionFor(repo, 'sess-followup', [
      { id: 'call-a', args: { task: 'change a.txt' } },
      { id: 'call-b', args: { task: '' } },
    ], 'trunk-cont-1');
    const bouncedAgent = agentFor(bounced);
    const firstTurn = await Promise.allSettled([
      tools.get('modify').execute({ task: 'change a.txt' }, execFor(bouncedAgent, 'call-a')),
      tools.get('modify').execute({ task: '' }, execFor(bouncedAgent, 'call-b')),
    ]);
    assert.ok(firstTurn.every(result => result.status === 'rejected'));
    assert.equal(turns.length, 0);
    assert.equal(await fs.readFile(path.join(repo, 'a.txt'), 'utf8'), 'one\n');

    // Turn 2 (same session id, a new batch): the model retried with one valid call.
    const followUp = sessionFor(repo, 'sess-followup', [
      { id: 'call-c', args: { task: 'change a.txt' } },
    ], 'trunk-cont-2');
    const followUpAgent = agentFor(followUp);
    const output = await tools.get('modify').execute({ task: 'change a.txt' }, execFor(followUpAgent, 'call-c'));
    assert.match(output, /^success: true/);
    assert.equal(nextWorker, 1, 'the follow-up turn ran exactly one worker');
    assert.equal(await fs.readFile(path.join(repo, 'a.txt'), 'utf8'), 'two\n');
  } finally {
    await fs.rm(repo, { recursive: true, force: true });
  }
});

test('a pre-aborted modify call reports cancellation without bouncing its sibling', async () => {
  const repo = await makeRepo('flare-preflight-aborted-');
  try {
    const turns = [];
    const service = fakeService(function* sessionTurn(start) {
      if (typeof start?.parent_continuation_id === 'string' && start.parent_continuation_id.startsWith('worker-cont-')) {
        yield* toolCallDelta('call-finish', 'finish', FINISH_ARGS);
        yield completed('worker-cont-0-done');
        return;
      }
      yield* toolCallDelta('call-write', 'write', JSON.stringify({ path: 'b.txt', content: 'two\n' }));
      yield completed('worker-cont-0');
    }, turns);
    const { tools, handlers } = loadPlugin(service);
    const session = sessionFor(repo, 'sess-aborted', [
      { id: 'call-a', args: { task: 'change b.txt' } },
      { id: 'call-b', args: { task: 'change c.txt' } },
    ]);
    const agent = { session, model: { current: () => ({}) } };
    const aborted = new AbortController();
    aborted.abort();

    const results = await Promise.allSettled([
      tools.get('modify').execute({ task: 'change b.txt' }, execFor(agent, 'call-a')),
      tools.get('modify').execute({ task: 'change c.txt' }, execFor(agent, 'call-b', aborted.signal)),
    ]);

    // The cancelled sibling neither starts a worker nor bounces the call that can still run.
    assert.equal(results[1].status, 'rejected');
    assert.match(results[1].reason.message, /cancelled before starting/);
    assert.equal(results[0].status, 'fulfilled');
    assert.match(results[0].value, /^success: true/);
    assert.equal(turns.length, 2, 'only the live sibling ran its two worker rounds');

    // The cancelled sibling is still counted toward the modify batch from its `tool/result`
    // (the barrier left no stale state behind), so the live sibling's work lands now.
    const toolResult = callId => ({
      type: 'tool/result',
      data: { message: { role: 'tool', toolCallId: callId, source: { kind: 'tool', callId } } },
    });
    for (const handler of handlers.get('session/event') ?? []) handler(session, toolResult('call-b'));
    const [gate] = handlers.get('agent/request') ?? [];
    assert.equal(typeof gate, 'function');
    await gate({ agent, turn: 1, step: 2, signal: new AbortController().signal }, async () => 'config');
    assert.equal(await fs.readFile(path.join(repo, 'b.txt'), 'utf8'), 'two\n');
    assert.equal(await fs.readFile(path.join(repo, 'c.txt'), 'utf8'), 'one\n');
  } finally {
    await fs.rm(repo, { recursive: true, force: true });
  }
});
