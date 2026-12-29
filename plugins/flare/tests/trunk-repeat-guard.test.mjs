import test from 'node:test';
import assert from 'node:assert/strict';
import {
  TRUNK_REPEAT_NUDGE,
  TRUNK_REPEAT_WARNING,
  TrunkRepeatGuard,
} from '../src/trunk-repeat-guard.js';
import {
  FlareAdapter,
  answerFormatInstruction,
} from '../src/adapter.js';
import { Config as AgentConfig, apply as applyAgent } from '../agent.js';

const PLAIN_CAPS = {
  model_id: 'local/model',
  max_model_len: 1_048_576,
  strict_tools: false,
  speculative_grammar_delivery: false,
  supports_vision: false,
  reasoning_efforts: [],
  default_reasoning_effort: '',
};

const REPEAT_ARGS = '{"question":"inspect src/client.js"}';

function callSignature(id = 'c1') {
  return [{ type: 'tool-call', id, name: 'scout', arguments: REPEAT_ARGS }];
}

function assistantRound(id) {
  return { role: 'assistant', content: callSignature(id) };
}

function toolResultRound(id) {
  return { role: 'tool', toolCallId: id, content: [{ type: 'text', text: 'Error: repeated' }] };
}

function historyWithRounds(rounds) {
  const messages = [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }];
  for (let i = 0; i < rounds; i += 1) {
    messages.push(assistantRound(`hist-${i}`), toolResultRound(`hist-${i}`));
  }
  return messages;
}

async function collect(generator) {
  const chunks = [];
  for await (const chunk of generator) chunks.push(chunk);
  return chunks;
}

test('TrunkRepeatGuard counts consecutive identical signatures and resets on differences and no-tool rounds', () => {
  const guard = new TrunkRepeatGuard();
  const observe = (signature) => guard.observe({ sessionKey: 's', userKey: 'u1', signature }).action;
  const same = [['scout', REPEAT_ARGS]];
  const different = [['scout', '{"question":"different"}']];
  assert.equal(observe(same), 'none');
  assert.equal(observe(same), 'none');
  assert.equal(observe(different), 'none', 'a different call resets the streak');
  assert.equal(observe(different), 'none');
  assert.equal(observe(different), 'nudge');
  assert.equal(observe(different), 'terminate');
  assert.equal(observe(different), 'none', 'termination resets the next turn');

  assert.equal(observe(same), 'none');
  assert.equal(observe(same), 'none');
  assert.equal(observe(undefined), 'none', 'a tool-free response resets the streak');
  assert.equal(observe(same), 'none');
  assert.equal(observe(undefined), 'none');
  assert.equal(guard.observe({ sessionKey: 's', userKey: 'u2', signature: same }).action, 'none',
    'a new user turn resets repeat state');
  assert.equal(guard.observe({ sessionKey: 's', userKey: 'u2', signature: same }).action, 'none');
  assert.equal(guard.observe({ sessionKey: 's', userKey: 'u2', signature: same }).action, 'nudge');
});

test('TrunkRepeatGuard detects the streak from trailing transcript history with a fresh instance', () => {
  const signature = [['scout', REPEAT_ARGS]];
  const check = (rounds) => new TrunkRepeatGuard().observe({
    sessionKey: 's',
    userKey: 'u',
    signature,
    historyMessages: historyWithRounds(rounds),
  });
  assert.deepEqual(check(0), { consecutiveIdenticalCalls: 0, action: 'none' });
  assert.deepEqual(check(1), { consecutiveIdenticalCalls: 1, action: 'none' });
  assert.deepEqual(check(2), { consecutiveIdenticalCalls: 2, action: 'nudge' });
  assert.deepEqual(check(3), { consecutiveIdenticalCalls: 3, action: 'terminate' });

  // A different trailing round resets history detection to the current round.
  const differingHistory = [
    { role: 'user', content: [{ type: 'text', text: 'hello' }] },
    assistantRound('a'),
    toolResultRound('a'),
    { role: 'assistant', content: [{ type: 'tool-call', id: 'b', name: 'scout', arguments: '{"question":"other"}' }] },
    toolResultRound('b'),
  ];
  const verdict = new TrunkRepeatGuard().observe({
    sessionKey: 's',
    userKey: 'u',
    signature,
    historyMessages: differingHistory,
  });
  assert.deepEqual(verdict, { consecutiveIdenticalCalls: 0, action: 'none' });

  // Messages before the latest user message do not count into the new turn.
  const newTurnHistory = [
    ...historyWithRounds(3),
    { role: 'user', content: [{ type: 'text', text: 'new question' }] },
  ];
  assert.deepEqual(new TrunkRepeatGuard().observe({
    sessionKey: 's',
    userKey: 'u2',
    signature,
    historyMessages: newTurnHistory,
  }), { consecutiveIdenticalCalls: 0, action: 'none' });
});

test('TrunkRepeatGuard registers one nudge per repeated round call and consumes it once', () => {
  const guard = new TrunkRepeatGuard();
  const calls = [
    { id: 'call-a', name: 'scout', arguments: REPEAT_ARGS },
    { id: 'call-b', name: 'audit', arguments: '{"question":"review"}' },
  ];
  guard.setNudge('sess', calls, 'the nudge');
  assert.equal(guard.consumeNudge({
    agent: { session: { id: 'sess' } },
    callId: 'call-a',
    name: 'scout',
    arguments: { question: 'inspect src/client.js' },
  }), 'the nudge');
  assert.equal(guard.consumeNudge({
    agent: { session: { id: 'sess' } },
    callId: 'call-a',
    name: 'scout',
    arguments: { question: 'inspect src/client.js' },
  }), undefined, 'each call is denied at most once');
  // Fallback matching by name + parsed arguments when call id is omitted.
  assert.equal(guard.consumeNudge({ name: 'audit', arguments: { question: 'review' } }), 'the nudge');
  assert.equal(guard.consumeNudge({ name: 'audit', arguments: { question: 'review' } }), undefined);
});

function scriptedFlareAdapter(turns, { caps = PLAIN_CAPS, logger } = {}) {
  const adapter = new FlareAdapter(
    { get: () => undefined, ...(logger === undefined ? {} : { logger }) },
    {
      provider: 'flare',
      baseURL: 'http://127.0.0.1:8001',
      timeoutMs: 1000,
      catalog: 'flare',
    },
  );
  adapter.close();
  adapter.capabilities = async () => caps;
  const starts = [];
  adapter.client = {
    baseURL: 'http://127.0.0.1:8001',
    getCapabilities: async () => caps,
    async createContinuation() {
      return { continuation_id: 'trunk-root' };
    },
    async deleteContinuation() {},
    async *sessionTurn(start) {
      starts.push(start);
      const script = turns[Math.min(starts.length - 1, turns.length - 1)] ?? [];
      for (const event of script) yield event;
    },
    close() {},
  };
  return { adapter, starts };
}

function repeatedToolTurns(count, args = REPEAT_ARGS) {
  return Array.from({ length: count }, (_, index) => [
    {
      tool_call_delta: {
        call_index: 0,
        id: `call-${index + 1}`,
        name: 'scout',
        arguments_delta: args,
        completed: true,
        arguments_json: args,
      },
    },
    {
      completed: {
        continuation: { continuation_id: `cont-${index + 1}` },
        finish_reason: 'tool_calls',
        prompt_tokens: 10,
        reused_tokens: 0,
        output_tokens: 2,
      },
    },
  ]);
}

const BASE_INPUT = {
  provider: 'flare',
  model: 'local/model',
  sessionId: 'sess-repeat',
  system: 'SYS PROMPT',
  tools: [],
  messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }],
};

function loadAgentHandlers(services) {
  const handlers = new Map();
  const ctx = {
    get: name => services[name],
    on: (event, handler, options) => {
      handlers.set(event, [...(handlers.get(event) ?? []), { handler, options }]);
    },
    systemPrompt: { section() {} },
    tools: { register() {} },
  };
  applyAgent(ctx, AgentConfig({
    loadAgentsMd: false,
    safetyEnabled: false,
    allowUnsafe: true,
    safetyThreshold: 0.9,
  }));
  return handlers;
}

test('adapter repeats execute twice, deny the third through the pre-execute hook, and stop on the fourth', async () => {
  const loggerWarnings = [];
  const { adapter } = scriptedFlareAdapter(repeatedToolTurns(4), {
    logger: { warn: (...args) => loggerWarnings.push(args.join(' ')) },
  });
  const handlers = loadAgentHandlers({ flare: { adapter } });
  const preExecute = handlers.get('tools/pre-execute')?.find(entry => entry.options?.global)?.handler;
  assert.equal(typeof preExecute, 'function');
  const progress = [];
  adapter.onTrunkProgress((event) => progress.push(event));

  // Rounds 1 and 2 execute normally: tool calls emitted, no nudge pending.
  for (let round = 1; round <= 2; round += 1) {
    const chunks = await collect(adapter.generate({ ...BASE_INPUT }));
    assert.ok(chunks.some(chunk => chunk.type === 'block-end' && chunk.block.type === 'tool-call'),
      `round ${round} emits its tool call`);
    assert.equal(adapter.consumeTrunkRepeatNudge({
      agent: { session: { id: 'sess-repeat' } },
      callId: `call-${round}`,
      name: 'scout',
      arguments: { question: 'inspect src/client.js' },
    }), undefined, `round ${round} is not denied`);
  }

  // Round 3 still emits the tool call, and the agent pre-execute hook denies execution
  // with the exact upstream nudge before the tool body can run.
  const third = await collect(adapter.generate({ ...BASE_INPUT }));
  assert.ok(third.some(chunk => chunk.type === 'block-end' && chunk.block.type === 'tool-call'));
  let nextCalls = 0;
  const denial = await preExecute({
    callId: 'call-3',
    name: 'scout',
    arguments: { question: 'inspect src/client.js' },
    definition: { name: 'scout' },
    agent: { session: { id: 'sess-repeat' } },
  }, async () => { nextCalls += 1; return { kind: 'allow' }; });
  assert.deepEqual(denial, {
    kind: 'deny',
    reason: TRUNK_REPEAT_NUDGE,
    info: { name: 'RepeatedToolCall', code: 'REPEATED_TOOL_CALL' },
  });
  assert.equal(nextCalls, 0, 'the denied call never reaches the tool body');
  assert.deepEqual(await preExecute({
    callId: 'call-3',
    name: 'scout',
    arguments: { question: 'inspect src/client.js' },
    definition: { name: 'scout' },
    agent: { session: { id: 'sess-repeat' } },
  }, async () => { nextCalls += 1; return { kind: 'allow' }; }), { kind: 'allow' });
  // That second check consumed the default policy path (definition present -> next()).
  assert.equal(nextCalls, 1);

  // Round 4 ends the turn with the warning as the only text block, no tool calls and no
  // replay state, and reports the warning through trunk progress + logger.
  const fourth = await collect(adapter.generate({ ...BASE_INPUT }));
  assert.equal(fourth.filter(chunk => chunk.type === 'tool-call-delta').length, 0);
  assert.equal(fourth.filter(chunk => chunk.type === 'block-end' && chunk.block.type === 'tool-call').length, 0);
  const textBlock = fourth.find(chunk => chunk.type === 'block-end' && chunk.block.type === 'text');
  assert.equal(textBlock?.block.text, TRUNK_REPEAT_WARNING);
  assert.equal(fourth.filter(chunk => chunk.type === 'text-delta').map(chunk => chunk.text).join(''), TRUNK_REPEAT_WARNING);
  const finish = fourth.find(chunk => chunk.type === 'finish');
  assert.deepEqual(finish?.reason, { kind: 'stop' });
  assert.equal('replayState' in (finish ?? {}), false);
  assert.equal(progress.filter(event => event.type === 'warning').length, 1);
  assert.equal(progress.find(event => event.type === 'warning')?.message, TRUNK_REPEAT_WARNING);
  assert.deepEqual(loggerWarnings, [TRUNK_REPEAT_WARNING]);

  // A new user turn starts a fresh streak.
  const nextTurn = await collect(adapter.generate({
    ...BASE_INPUT,
    messages: [{ role: 'user', content: [{ type: 'text', text: 'new question' }] }],
  }));
  assert.ok(nextTurn.some(chunk => chunk.type === 'block-end' && chunk.block.type === 'tool-call'));
  assert.equal(nextTurn.find(chunk => chunk.type === 'block-end' && chunk.block.type === 'text')?.block.text, undefined);
  adapter.close();
});

test('the third-round nudge carries the active answer-format instruction', async () => {
  const { adapter } = scriptedFlareAdapter(repeatedToolTurns(4));
  adapter.setAnswerFormat('sess-format', { kind: 'json_object' });
  const input = { ...BASE_INPUT, sessionId: 'sess-format' };
  for (let round = 1; round <= 2; round += 1) {
    await collect(adapter.generate(input));
    assert.equal(adapter.consumeTrunkRepeatNudge({
      agent: { session: { id: 'sess-format' } },
      callId: `call-${round}`,
    }), undefined);
  }
  await collect(adapter.generate(input));
  const nudge = adapter.consumeTrunkRepeatNudge({
    agent: { session: { id: 'sess-format' } },
    callId: 'call-3',
  });
  const instruction = answerFormatInstruction({ kind: 'json_object' });
  assert.ok(instruction.length > 0);
  assert.equal(nudge, `${TRUNK_REPEAT_NUDGE}\n${instruction}`);
  adapter.close();
});

test('distinct calls reset the streak, and two identical rounds never nudge', async () => {
  const { adapter } = scriptedFlareAdapter([
    repeatedToolTurns(1, REPEAT_ARGS)[0],
    repeatedToolTurns(1, REPEAT_ARGS)[0],
    repeatedToolTurns(1, '{"question":"different"}')[0],
    repeatedToolTurns(1, '{"question":"different"}')[0],
    repeatedToolTurns(1, '{"question":"different"}')[0],
  ]);
  for (let round = 1; round <= 2; round += 1) {
    await collect(adapter.generate({ ...BASE_INPUT }));
    assert.equal(adapter.consumeTrunkRepeatNudge({
      agent: { session: { id: 'sess-repeat' } },
      callId: `call-${round}`,
      name: 'scout',
      arguments: { question: 'inspect src/client.js' },
    }), undefined);
  }
  // A different call resets the count from 1 to 0.
  await collect(adapter.generate({ ...BASE_INPUT }));
  assert.equal(adapter.consumeTrunkRepeatNudge({
    agent: { session: { id: 'sess-repeat' } },
    callId: 'call-3',
    name: 'scout',
    arguments: { question: 'different' },
  }), undefined);
  await collect(adapter.generate({ ...BASE_INPUT }));
  assert.equal(adapter.consumeTrunkRepeatNudge({
    agent: { session: { id: 'sess-repeat' } },
    callId: 'call-4',
    name: 'scout',
    arguments: { question: 'different' },
  }), undefined);
  // Third consecutive identical call after the reset is the nudge round.
  await collect(adapter.generate({ ...BASE_INPUT }));
  assert.equal(adapter.consumeTrunkRepeatNudge({
    agent: { session: { id: 'sess-repeat' } },
    callId: 'call-5',
    name: 'scout',
    arguments: { question: 'different' },
  }), TRUNK_REPEAT_NUDGE);
  adapter.close();
});
