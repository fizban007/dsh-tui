import test from 'node:test';
import assert from 'node:assert/strict';
import { Config, inject, name } from '../index.js';
import { FlareAdapter, MAX_OUTPUT_TOKENS, finishReason, validateMaxOutputTokens } from '../src/adapter.js';
import { getTrunkLeaf } from '../src/state.js';
import {
  VOLATILE_WRITE,
  applyParallelBudget,
  followParallelBudget,
  parallelBudgetFrom,
} from '../src/budget.js';

const fakeContext = { get: () => undefined };

test('plugin metadata and defaults', () => {
  assert.equal(name, 'llm-flare');
  assert.deepEqual(inject, ['llm']);
  assert.ok(Config);
});

test('model metadata follows Flare capabilities', () => {
  const adapter = new FlareAdapter(fakeContext, {
    provider: 'flare',
    baseURL: 'http://127.0.0.1:8001',
    apiKeyEnv: 'FLARE_API_KEY',
    timeoutMs: 120000,
  });
  assert.deepEqual(adapter.providerInfo('flare'), { id: 'flare', name: 'Flare' });
  const info = adapter.modelInfo('flare', 'local-model', {
    model_id: 'local/model',
    max_model_len: '1048576',
    reasoning_efforts: ['low', 'high', 'max'],
    default_reasoning_effort: 'high',
    supports_vision: true,
    strict_tools: true,
    speculative_grammar_delivery: true,
  });
  assert.equal(info.context.contextWindow, 1048576);
  assert.equal(info.reasoning.defaultEffort, 'high');
  assert.deepEqual(info.inputModalities, ['text', 'image']);
  assert.equal(info.systemPromptUpdate, 'in-history');
  adapter.close();
});

/** Minimal cosmokit volatile reference: only the shared write protocol matters here. */
function volatileOf(initial) {
  let current = initial;
  return {
    get: () => current,
    [VOLATILE_WRITE]: (value) => { current = value; },
  };
}

function agentLoopContext(initial) {
  const ref = volatileOf(initial);
  return { ctx: { get: (service) => (service === 'agentLoop' ? { config: { maxParallelToolCalls: ref } } : undefined) }, ref };
}

test('the server max_concurrency is the parallel budget; absent or zero means no budget', () => {
  assert.equal(parallelBudgetFrom({ max_concurrency: 12 }), 12);
  assert.equal(parallelBudgetFrom({ max_concurrency: '6' }), 6);
  assert.equal(parallelBudgetFrom({ max_concurrency: 7.9 }), 7);
  assert.equal(parallelBudgetFrom({ max_concurrency: 0 }), undefined);
  assert.equal(parallelBudgetFrom({}), undefined);
  assert.equal(parallelBudgetFrom(undefined), undefined);
});

test('the host agent-loop budget follows the server max_concurrency', () => {
  const { ctx, ref } = agentLoopContext(10);
  assert.equal(applyParallelBudget(ctx, { max_concurrency: 12 }), 12);
  assert.equal(ref.get(), 12);
  // Same value again is a no-op, and a profile without an agent loop is tolerated.
  assert.equal(applyParallelBudget(ctx, { max_concurrency: 12 }), 12);
  assert.equal(applyParallelBudget(ctx, { max_concurrency: 0 }), undefined);
  assert.equal(applyParallelBudget({ get: () => undefined }, { max_concurrency: 12 }), undefined);
  // A read-only reference (no write protocol) leaves the profile's own value alone.
  const readOnly = { get: (service) => (service === 'agentLoop' ? { config: { maxParallelToolCalls: { get: () => 4 } } } : undefined) };
  assert.equal(applyParallelBudget(readOnly, { max_concurrency: 12 }), undefined);
});

test('the plugin syncs the budget at startup, on capability refresh, and honours the opt-out', async () => {
  const { ctx, ref } = agentLoopContext(10);
  let notify;
  const adapter = {
    capabilities: async () => ({ max_concurrency: 9 }),
    onCapabilities: (listener) => { notify = listener; return () => { notify = undefined; }; },
  };
  const stop = followParallelBudget(ctx, adapter, { followMaxConcurrency: true });
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(ref.get(), 9);
  notify({ max_concurrency: 3 });
  assert.equal(ref.get(), 3);
  stop();
  assert.equal(notify, undefined);

  const optOut = agentLoopContext(10);
  followParallelBudget(optOut.ctx, adapter, { followMaxConcurrency: false });
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(optOut.ref.get(), 10);

  // An offline server leaves the profile's budget untouched.
  const offline = agentLoopContext(10);
  followParallelBudget(offline.ctx, {
    capabilities: async () => { throw new Error('offline'); },
    onCapabilities: () => () => {},
  }, {});
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(offline.ref.get(), 10);

  // A composition with no writable agent loop warns once and keeps its own budget.
  const warns = [];
  const bare = { get: () => undefined, logger: { warn: (format, ...args) => warns.push([format, ...args]) } };
  let push;
  followParallelBudget(bare, {
    capabilities: async () => ({ max_concurrency: 6 }),
    onCapabilities: (listener) => { push = listener; return () => {}; },
  }, {});
  await new Promise(resolve => setTimeout(resolve, 0));
  push({ max_concurrency: 6 });
  assert.equal(warns.length, 1);
  assert.deepEqual(warns[0], [
    'llm-flare: server max_concurrency is %d but the agent loop budget was not writable; keeping the profile value',
    6,
  ]);
});

test('createRootContinuation mints the trunk-equivalent root for a fresh session', async () => {
  const adapter = new FlareAdapter(fakeContext, {
    provider: 'flare',
    baseURL: 'http://127.0.0.1:8001',
    apiKeyEnv: 'FLARE_API_KEY',
    timeoutMs: 120000,
    catalog: 'flare',
  });
  const requests = [];
  adapter.client.getCapabilities = async () => ({ strict_tools: true, speculative_grammar_delivery: true, supports_vision: false });
  adapter.client.createContinuation = async (request) => {
    requests.push(request);
    return { continuation_id: 'root-1' };
  };
  const id = await adapter.createRootContinuation({
    sessionId: 'sess-fresh',
    systemText: 'TRUNK PROMPT',
    reasoningEffort: 'high',
  });
  assert.equal(id, 'root-1');
  assert.equal(requests.length, 1);
  const request = requests[0];
  // The composed system prompt is the whole prefill prefix, under the session's cache salt
  // the first real trunk turn would use.
  assert.equal(request.cache_salt, 'sess-fresh');
  assert.equal(request.prefill, true);
  assert.equal(request.reasoning_effort, 'high');
  assert.equal(request.messages.length, 1);
  assert.equal(request.messages[0].role, 'ROLE_SYSTEM');
  assert.equal(request.messages[0].parts[0].text, 'TRUNK PROMPT');
  // The fixed flare catalog is sold at token 0: worker rounds send `tools: []`.
  assert.ok(request.tools.some(tool => tool.name === 'finish'), 'the wire catalog carries the worker tools');
  assert.ok(request.tools.every(tool => tool.strict === true));
  // A server that returns no id leaves the caller to fail loudly instead of forking ''.
  adapter.client.createContinuation = async () => ({});
  assert.equal(await adapter.createRootContinuation({ sessionId: 'sess-fresh', systemText: 'x' }), '');
  adapter.close();
});

test('createRootContinuation preserves prior conversation turns and replaces a leading foreign system message', async () => {
  const adapter = new FlareAdapter(fakeContext, {
    provider: 'flare',
    baseURL: 'http://127.0.0.1:8001',
    apiKeyEnv: 'FLARE_API_KEY',
    timeoutMs: 120000,
    catalog: 'flare',
  });
  const requests = [];
  adapter.client.getCapabilities = async () => ({ strict_tools: true, speculative_grammar_delivery: true, supports_vision: false });
  adapter.client.createContinuation = async (request) => {
    requests.push(request);
    return { continuation_id: 'root-resumed' };
  };
  const id = await adapter.createRootContinuation({
    sessionId: 'sess-resumed',
    systemText: 'FLARE TRUNK PROMPT',
    messages: [
      { role: 'system', content: [{ type: 'text', text: 'OLD NON-FLARE PROMPT' }] },
      { role: 'user', content: [{ type: 'text', text: 'we discussed port 4321' }] },
      { role: 'assistant', content: [{ type: 'text', text: 'yes, port 4321' }] },
    ],
  });
  assert.equal(id, 'root-resumed');
  assert.equal(requests.length, 1);
  assert.deepEqual(
    requests[0].messages.map(m => [m.role, m.parts[0].text]),
    [
      ['ROLE_SYSTEM', 'FLARE TRUNK PROMPT'],
      ['ROLE_USER', 'we discussed port 4321'],
      ['ROLE_ASSISTANT', 'yes, port 4321'],
    ],
  );
  adapter.close();
});

/**
 * An adapter with the flare wire catalog whose transport records every StartTurn, answers
 * a one-block text turn, and reports the given capabilities.
 */
function strictCatalogAdapter(capabilities) {
  const adapter = new FlareAdapter(fakeContext, {
    provider: 'flare',
    baseURL: 'http://127.0.0.1:8001',
    apiKeyEnv: 'FLARE_API_KEY',
    timeoutMs: 120000,
    catalog: 'flare',
  });
  const real = adapter.client;
  const starts = [];
  adapter.client = {
    baseURL: 'http://127.0.0.1:8001',
    getCapabilities: async () => capabilities,
    createContinuation: async () => ({ continuation_id: 'root-1' }),
    async *sessionTurn(start) {
      starts.push(start);
      yield { text_delta: { text: 'ok' } };
      yield {
        completed: {
          prompt_tokens: 8,
          reused_tokens: 0,
          output_tokens: 1,
          finish_reason: 'stop',
          continuation: { continuation_id: 'cont-1' },
        },
      };
    },
    close() {},
  };
  real.close();
  return { adapter, starts };
}

const MAIN_TURN_INPUT = {
  provider: 'flare',
  model: 'local-model',
  messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }],
};

async function drain(generator) {
  for await (const chunk of generator) void chunk;
}

test('a turn offering no tools still sends an empty allowed tool list (F14)', async () => {
  const strict = { strict_tools: true, speculative_grammar_delivery: true, supports_vision: false };
  const { adapter, starts } = strictCatalogAdapter(strict);
  // `tools: []` is a caller offering nothing — under a fixed catalog + strict tools the
  // root tools must still be blocked, so the restriction may not be omitted on the wire.
  await drain(adapter.generate({ ...MAIN_TURN_INPUT, tools: [] }));
  assert.deepEqual(starts[0].tool_choice, {
    mode: 'TOOL_CHOICE_ALLOWED',
    allowed_tools: [],
    require_tool_call: false,
  });
  // The same turn with the main-thread tools offered, and with tools unspecified: both
  // restrict to the catalog's main tools, as before.
  await drain(adapter.generate({
    ...MAIN_TURN_INPUT,
    tools: [{ name: 'scout', description: 's', parameters: {} }, { name: 'not-in-catalog', description: 'x', parameters: {} }],
  }));
  assert.deepEqual(starts[1].tool_choice, {
    mode: 'TOOL_CHOICE_ALLOWED',
    allowed_tools: ['scout'],
    require_tool_call: false,
  });
  await drain(adapter.generate({ ...MAIN_TURN_INPUT }));
  assert.deepEqual(starts[2].tool_choice, {
    mode: 'TOOL_CHOICE_ALLOWED',
    allowed_tools: ['scout', 'audit', 'modify'],
    require_tool_call: false,
  });
  adapter.close();

  // A server without strict tools gets no tool_choice at all, empty list included.
  const plain = strictCatalogAdapter({ supports_vision: false });
  await drain(plain.adapter.generate({ ...MAIN_TURN_INPUT, tools: [] }));
  assert.equal('tool_choice' in plain.starts[0], false);
  plain.adapter.close();
});

test('a tool subset from DSH declarations restricts the allowed trunk tools (CI read-only filter)', async () => {
  const strict = { strict_tools: true, speculative_grammar_delivery: true, supports_vision: false };
  const { adapter, starts } = strictCatalogAdapter(strict);
  await drain(adapter.generate({
    ...MAIN_TURN_INPUT,
    tools: [
      { name: 'scout', description: 's', parameters: {} },
      { name: 'audit', description: 'a', parameters: {} },
    ],
  }));
  assert.deepEqual(starts[0].tool_choice, {
    mode: 'TOOL_CHOICE_ALLOWED',
    allowed_tools: ['scout', 'audit'],
    require_tool_call: false,
  });
  adapter.close();
});

test('capability refreshes notify observers once per fresh read', async () => {
  const adapter = new FlareAdapter(fakeContext, {
    provider: 'flare',
    baseURL: 'http://127.0.0.1:8001',
    apiKeyEnv: 'FLARE_API_KEY',
    timeoutMs: 120000,
  });
  let reads = 0;
  adapter.client.getCapabilities = async () => {
    reads += 1;
    return { max_concurrency: 8 + reads };
  };
  const seen = [];
  const stop = adapter.onCapabilities(capabilities => { seen.push(capabilities.max_concurrency); });
  await adapter.capabilities();
  await adapter.capabilities();
  assert.deepEqual(seen, [9]);
  assert.equal(reads, 1);
  stop();
  adapter.capabilitiesCache = undefined;
  await adapter.capabilities();
  assert.deepEqual(seen, [9]);
  adapter.close();
});

/** A fake endpoint client whose probe outcome the test controls. */
function stubEndpointClient(baseURL, { probe }) {
  const client = {
    baseURL,
    closed: 0,
    probeSignals: [],
    async getCapabilities(signal) {
      client.probeSignals.push(signal);
      return await probe(signal, client);
    },
    close() {
      client.closed += 1;
    },
  };
  return client;
}

/** An adapter whose current endpoint and every candidate are fakes. */
function adapterWithCandidates(currentUrl, build) {
  const adapter = new FlareAdapter(fakeContext, {
    provider: 'flare',
    baseURL: currentUrl,
    apiKeyEnv: 'FLARE_API_KEY',
    timeoutMs: 1000,
  });
  const real = adapter.client;
  const original = stubEndpointClient(currentUrl, { probe: async () => ({ max_concurrency: 1 }) });
  adapter.client = original;
  real.close();
  adapter.createClient = config => build(config.baseURL);
  return { adapter, original };
}

test('a switch superseded before its probe starts builds no candidate and never commits', async () => {
  const built = [];
  const capsB = { model_id: 'model-B', max_model_len: 65536, supports_vision: false };
  const { adapter, original } = adapterWithCandidates('http://127.0.0.1:8001', (url) => {
    const client = stubEndpointClient(url, { probe: async () => capsB });
    built.push(client);
    return client;
  });
  const first = adapter.setBaseURL('http://127.0.0.1:8002', undefined, 1);
  const second = adapter.setBaseURL('http://127.0.0.1:8003', undefined, 2);

  await assert.rejects(first, error => error.code === 'SWITCH_SUPERSEDED' && error.superseded === true);
  const result = await second;
  assert.equal(result.url, 'http://127.0.0.1:8003');
  assert.equal(built.length, 1, 'the superseded candidate was never even built');
  assert.equal(built[0].baseURL, 'http://127.0.0.1:8003');
  assert.equal(adapter.client, built[0]);
  assert.equal(adapter.endpointGen, 1, 'only the newer switch committed');
  assert.equal(original.closed, 1);
});

test('a newer sequence aborts the probe in flight, so the superseded candidate never commits', async () => {
  const capsB = { model_id: 'model-B', max_model_len: 65536 };
  let abortSeen = false;
  let announceStarted;
  const started = new Promise((resolve) => { announceStarted = resolve; });
  const candidates = new Map();
  const { adapter, original } = adapterWithCandidates('http://127.0.0.1:8001', (url) => {
    const client = url === 'http://127.0.0.1:8002'
      ? stubEndpointClient(url, {
        probe: signal => new Promise((_resolve, reject) => {
          announceStarted();
          signal?.addEventListener('abort', () => {
            abortSeen = true;
            reject(Object.assign(new Error('probe aborted'), { name: 'AbortError' }));
          }, { once: true });
        }),
      })
      : stubEndpointClient(url, { probe: async () => capsB });
    candidates.set(url, client);
    return client;
  });

  const first = adapter.setBaseURL('http://127.0.0.1:8002', undefined, 1);
  await started;
  const second = adapter.setBaseURL('http://127.0.0.1:8003', undefined, 2);

  await assert.rejects(first, error => error.code === 'SWITCH_SUPERSEDED');
  const result = await second;
  assert.equal(abortSeen, true, 'the superseded probe signal was aborted');
  assert.equal(candidates.get('http://127.0.0.1:8002').closed, 1);
  assert.equal(result.url, 'http://127.0.0.1:8003');
  assert.equal(adapter.client, candidates.get('http://127.0.0.1:8003'));
  assert.equal(adapter.endpointGen, 1, 'only the newer switch committed');
  assert.equal(original.closed, 1);
});

test('a superseded probe that ignores the abort still never commits', async () => {
  const capsA = { model_id: 'model-A', max_model_len: 32768 };
  const capsB = { model_id: 'model-B', max_model_len: 65536 };
  let releaseA;
  const pendingA = new Promise((resolve) => { releaseA = resolve; });
  const candidates = new Map();
  const { adapter } = adapterWithCandidates('http://127.0.0.1:8001', (url) => {
    const client = stubEndpointClient(url, {
      probe: async () => (url === 'http://127.0.0.1:8002' ? await pendingA : capsB),
    });
    candidates.set(url, client);
    return client;
  });
  const emitted = [];
  adapter.onCapabilities(caps => emitted.push(caps.model_id));

  const first = adapter.setBaseURL('http://127.0.0.1:8002', undefined, 1);
  await new Promise((resolve) => { setTimeout(resolve, 0); });
  const second = adapter.setBaseURL('http://127.0.0.1:8003', undefined, 2);
  // A's probe ignores the abort and answers last: it must still be closed, not committed.
  releaseA(capsA);

  await assert.rejects(first, error => error.code === 'SWITCH_SUPERSEDED');
  const result = await second;
  assert.equal(result.url, 'http://127.0.0.1:8003');
  assert.equal(adapter.client, candidates.get('http://127.0.0.1:8003'));
  assert.equal(candidates.get('http://127.0.0.1:8002').closed, 1);
  assert.equal(adapter.endpointGen, 1);
  assert.deepEqual(emitted, ['model-B'], 'only the committed endpoint emits capabilities');
  assert.equal((await adapter.capabilities()).model_id, 'model-B');
  adapter.close();
});

/** An adapter whose transport records every StartTurn and replays the given event lists. */
function recordingAdapter(turns) {
  const adapter = new FlareAdapter(fakeContext, {
    provider: 'flare',
    baseURL: 'http://127.0.0.1:8001',
    apiKeyEnv: 'FLARE_API_KEY',
    timeoutMs: 120000,
    catalog: 'flare',
  });
  const real = adapter.client;
  const starts = [];
  adapter.client = {
    baseURL: 'http://127.0.0.1:8001',
    getCapabilities: async () => ({ strict_tools: true, speculative_grammar_delivery: true, supports_vision: false }),
    createContinuation: async () => ({ continuation_id: 'root-1' }),
    deleteContinuation: async () => {},
    async *sessionTurn(start) {
      starts.push(start);
      for (const event of turns[starts.length - 1] ?? []) yield event;
    },
    close() {},
  };
  real.close();
  return { adapter, starts };
}

const TOOL_CALL_TURN = [
  {
    tool_call_delta: {
      call_index: 0, id: 'call-1', name: 'scout', arguments_delta: '{}', completed: true, arguments_json: '{}',
    },
  },
  {
    completed: {
      prompt_tokens: 10,
      reused_tokens: 0,
      output_tokens: 5,
      finish_reason: 'tool_calls',
      continuation: { continuation_id: 'cont-anchor' },
    },
  },
];

const TEXT_TURN = [
  { text_delta: { text: 'done' } },
  {
    completed: {
      prompt_tokens: 12,
      reused_tokens: 4,
      output_tokens: 1,
      finish_reason: 'stop',
      continuation: { continuation_id: 'cont-next' },
    },
  },
];

test('an incremental tool result keeps the tool name full-history mapping gives it (F16)', async () => {
  const { adapter, starts } = recordingAdapter([TOOL_CALL_TURN, TEXT_TURN]);
  // Turn 1: a persistent session whose only block is a `scout` tool call, which also
  // records the replayState the next turn's anchor resumes from.
  const blocks = [];
  let replayState;
  for await (const chunk of adapter.generate({
    provider: 'flare', model: 'local-model', sessionId: 'sess-f16', tools: [],
    messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }],
  })) {
    if (chunk.type === 'block-end') blocks.push(chunk.block);
    if (chunk.type === 'finish') replayState = chunk.replayState;
  }
  assert.equal(blocks.length, 1);
  assert.deepEqual(blocks[0], { type: 'tool-call', id: 'call-1', name: 'scout', arguments: '{}' });
  assert.equal(replayState.response.continuationId, 'cont-anchor');

  // Turn 2: the history now holds that assistant message plus the tool result answering
  // the call it declared, so the anchored turn sends only the suffix as its delta.
  const history = [
    { role: 'user', content: [{ type: 'text', text: 'hello' }] },
    { role: 'assistant', content: blocks, source: { kind: 'model', replayState } },
    { role: 'tool', toolCallId: 'call-1', content: [{ type: 'text', text: 'scout report' }] },
    { role: 'user', content: [{ type: 'text', text: 'continue' }] },
  ];
  await drain(adapter.generate({
    provider: 'flare', model: 'local-model', sessionId: 'sess-f16', tools: [], messages: history,
  }));
  const anchored = starts[1];
  assert.equal(anchored.parent_continuation_id, 'cont-anchor', 'the turn resumed from the anchor');
  assert.equal(anchored.delta_messages.length, 2, 'only the suffix after the anchor is sent');
  const deltaResult = anchored.delta_messages[0].parts[0].tool_result;
  assert.equal(deltaResult.id, 'call-1');
  assert.equal(deltaResult.name, 'scout', 'the delta names the tool the anchor declared');
  // Full-history mapping of the same conversation agrees on the name.
  const full = await adapter.mapMessages(history, true, new Map());
  assert.equal(full[2].parts[0].tool_result.name, 'scout');
  assert.equal(full[2].parts[0].tool_result.name, deltaResult.name);

  // A fresh continuation built from history sends the same suffix as its delta: the tool
  // call it answers lives in the prefix, so its name has to survive that split too.
  const rebuild = recordingAdapter([TEXT_TURN]);
  await drain(rebuild.adapter.generate({
    provider: 'flare', model: 'local-model', sessionId: 'sess-f16-rebuild', tools: [],
    messages: [
      { role: 'user', content: [{ type: 'text', text: 'hello' }] },
      {
        role: 'assistant',
        content: [{ type: 'tool-call', id: 'call-9', name: 'grep', arguments: '{"pattern":"x"}' }],
      },
      { role: 'tool', toolCallId: 'call-9', content: [{ type: 'text', text: 'match' }] },
      { role: 'user', content: [{ type: 'text', text: 'continue' }] },
    ],
  }));
  const rebuiltDelta = rebuild.starts[0].delta_messages[0].parts[0].tool_result;
  assert.equal(rebuiltDelta.id, 'call-9');
  assert.equal(rebuiltDelta.name, 'grep');
  rebuild.adapter.close();
  adapter.close();
});

test('maxTokens outside the uint32 wire range is rejected before any StartTurn (v0.6.4 L05)', async () => {
  const { adapter, starts } = strictCatalogAdapter({ strict_tools: true, speculative_grammar_delivery: true, supports_vision: false });
  assert.equal(MAX_OUTPUT_TOKENS, 4_294_967_295, 'the ceiling is the uint32 max max_output_tokens can carry');
  assert.equal(validateMaxOutputTokens(MAX_OUTPUT_TOKENS), 4_294_967_295);

  await drain(adapter.generate({ ...MAIN_TURN_INPUT, maxTokens: 4096 }));
  assert.equal(starts[0].max_output_tokens, 4096);
  await drain(adapter.generate({ ...MAIN_TURN_INPUT, maxTokens: MAX_OUTPUT_TOKENS }));
  assert.equal(starts[1].max_output_tokens, 4_294_967_295, 'the ceiling itself is serialized verbatim');

  // 4294967296 wraps to 0 on the Helios uint32 wire, so it never reaches a StartTurn.
  for (const bad of [4_294_967_296, 6_000_000_000, Number.MAX_SAFE_INTEGER, 0, -5, 1.5, Number.NaN, Number.POSITIVE_INFINITY, '4096', null]) {
    await assert.rejects(
      drain(adapter.generate({ ...MAIN_TURN_INPUT, maxTokens: bad })),
      error => error.code === 'INVALID_MAX_TOKENS'
        && error.message.includes('maxTokens must be a positive integer up to 4294967295'),
      `maxTokens=${String(bad)}`,
    );
  }
  assert.equal(starts.length, 2, 'no StartTurn carried a rejected max_output_tokens');
  adapter.close();
});

test('finishReason enumerates the known wire reasons and fails closed on the rest (v0.6.4 M12)', () => {
  for (const raw of ['stop', 'end_turn', 'end-turn', 'stop_sequence', 'completed', 'STOP']) {
    assert.deepEqual(finishReason(raw, false), { kind: 'stop' }, `${raw} without tool calls stops`);
    assert.deepEqual(finishReason(raw, true), { kind: 'tool-calls' }, `${raw} with tool calls names the tool stop`);
  }
  for (const raw of ['tool_calls', 'tool_use', 'tool-calls']) {
    assert.deepEqual(finishReason(raw, false), { kind: 'tool-calls' }, raw);
  }
  for (const raw of ['length', 'max_tokens', 'max-tokens', 'max_output_tokens', 'max-output-tokens', 'maxtokens', 'token_limit', 'content_filter', 'content-filter', 'MAX_OUTPUT_TOKENS']) {
    assert.deepEqual(finishReason(raw, false), { kind: 'max-tokens' }, raw);
    // A truncated turn stays truncated even when its last block was a tool call.
    assert.deepEqual(finishReason(raw, true), { kind: 'max-tokens' }, `${raw} with tool calls`);
  }
  for (const raw of ['cancelled', 'canceled', 'aborted']) {
    const reason = finishReason(raw, false);
    assert.equal(reason.kind, 'aborted', raw);
    assert.equal(reason.failure.code, 'ABORTED');
    assert.match(reason.failure.message, new RegExp(`Flare turn finished with ${raw}`));
    assert.equal(finishReason(raw, true).kind, 'aborted', `${raw} is never masked by tool calls`);
  }
  for (const raw of ['error', 'failed', 'bogus', 'unknown_reason', '  error  ']) {
    const reason = finishReason(raw, false);
    assert.equal(reason.kind, 'error', raw);
    assert.equal(reason.failure.code, 'FINISH_ERROR');
    assert.equal(finishReason(raw, true).kind, 'error', `${raw} stays an error even with tool-call blocks`);
  }
  const empty = finishReason('', false);
  assert.equal(empty.kind, 'error', 'a missing finish_reason without tool calls is not a clean stop');
  assert.equal(empty.failure.code, 'FINISH_ERROR');
  assert.match(empty.failure.message, /without a finish_reason/);
  assert.deepEqual(finishReason('', true), { kind: 'tool-calls' }, 'an omitted reason with tool-call blocks names the tool stop');
  assert.equal(finishReason(undefined, false).kind, 'error');
  assert.equal(finishReason(null, false).kind, 'error');
});

/** A one-block turn whose completed event carries an arbitrary wire `finish_reason`. */
function reasonTurn(raw, continuationId) {
  return [
    { text_delta: { text: 'partial answer' } },
    {
      completed: {
        prompt_tokens: 10, reused_tokens: 0, output_tokens: 2,
        finish_reason: raw, continuation: { continuation_id: continuationId },
      },
    },
  ];
}

async function collectChunks(generator) {
  const chunks = [];
  for await (const chunk of generator) chunks.push(chunk);
  return chunks;
}

test('truncated, aborted and error finishes surface their reason and only reusable turns record a trunk leaf (v0.6.4 M12)', async () => {
  const { adapter } = recordingAdapter([
    reasonTurn('max_output_tokens', 'cont-trunc'),
    reasonTurn('cancelled', 'cont-abort'),
    reasonTurn('error', 'cont-err'),
    reasonTurn('bogus_reason', 'cont-bogus'),
  ]);

  // A truncated turn keeps its replay state and trunk leaf: the next turn may fork from it,
  // and `dst exec` still fails closed on the `max-tokens` finish reason.
  const truncated = await collectChunks(adapter.generate({ ...MAIN_TURN_INPUT, sessionId: 'sess-trunc' }));
  const truncatedFinish = truncated.find(chunk => chunk.type === 'finish');
  assert.deepEqual(truncatedFinish.reason, { kind: 'max-tokens' });
  assert.equal(truncatedFinish.replayState.response.continuationId, 'cont-trunc');
  assert.equal(getTrunkLeaf('sess-trunc'), 'cont-trunc');

  // An aborted/cancelled turn reports its failure and becomes neither a trunk leaf nor a replay anchor.
  const aborted = await collectChunks(adapter.generate({ ...MAIN_TURN_INPUT, sessionId: 'sess-abort' }));
  const abortedFinish = aborted.find(chunk => chunk.type === 'finish');
  assert.equal(abortedFinish.reason.kind, 'aborted');
  assert.equal(abortedFinish.reason.failure.code, 'ABORTED');
  assert.equal(abortedFinish.replayState, undefined, 'an aborted turn carries no replayState');
  assert.equal(getTrunkLeaf('sess-abort'), undefined, 'an aborted turn is not the trunk leaf');

  // `error` and any unrecognized reason fail closed the same way instead of reporting `stop`.
  for (const [sessionId, raw] of [['sess-err', 'error'], ['sess-bogus', 'bogus_reason']]) {
    const chunks = await collectChunks(adapter.generate({ ...MAIN_TURN_INPUT, sessionId }));
    const finish = chunks.find(chunk => chunk.type === 'finish');
    assert.equal(finish.reason.kind, 'error', `${raw} is an error finish`);
    assert.equal(finish.reason.failure.code, 'FINISH_ERROR');
    assert.equal(finish.replayState, undefined, `${raw} carries no replayState`);
    assert.equal(getTrunkLeaf(sessionId), undefined, `${raw} is not recorded as a trunk leaf`);
  }
  adapter.close();
});
