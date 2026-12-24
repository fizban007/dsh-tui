import test from 'node:test';
import assert from 'node:assert/strict';
import { Config, inject, name } from '../index.js';
import { FlareAdapter } from '../src/adapter.js';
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
