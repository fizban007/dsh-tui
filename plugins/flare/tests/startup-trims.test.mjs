import test from 'node:test';
import assert from 'node:assert/strict';
import { FlareAdapter } from '../src/adapter.js';

const fakeContext = { get: () => undefined };

function makeAdapter() {
  const adapter = new FlareAdapter(fakeContext, {
    provider: 'flare',
    baseURL: 'http://127.0.0.1:8001',
    apiKeyEnv: 'FLARE_API_KEY',
    timeoutMs: 1000,
    catalog: 'flare',
  });
  // Drop the real (lazy) client so a test cannot leave a channel behind; the adapter's
  // `close()` calls `client.close()` so every stand-in provides it.
  const real = adapter.client;
  adapter.client = { baseURL: 'http://127.0.0.1:8001', close() {} };
  real.close();
  return adapter;
}

/** A promise plus its resolver, for driving a capability read that has not answered yet. */
function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

test('concurrent capability reads share one GetCapabilities RPC and one notification', async () => {
  const adapter = makeAdapter();
  const gate = deferred();
  let calls = 0;
  adapter.client.getCapabilities = async () => {
    calls += 1;
    await gate.promise;
    return { max_concurrency: 6, model_id: 'local/model' };
  };
  const seen = [];
  adapter.onCapabilities(capabilities => { seen.push(capabilities.max_concurrency); });

  // The budget warmup (followParallelBudget at plugin apply) and initialize's resolveModel
  // ask at the same moment: both join the one in-flight read instead of firing two RPCs.
  const first = adapter.capabilities();
  const second = adapter.capabilities();
  const third = adapter.resolveModel('flare', 'local-model');
  assert.equal(calls, 1, 'one RPC serves every concurrent caller');
  gate.resolve();
  const [one, two, info] = await Promise.all([first, second, third]);
  assert.deepEqual(one, { max_concurrency: 6, model_id: 'local/model' });
  assert.deepEqual(two, one);
  assert.equal(calls, 1, 'no second RPC after the shared read settled');
  assert.deepEqual(seen, [6], 'observers are notified once for the shared read');
  assert.equal(info.context, undefined, 'the optimistic model info carries no guessed context window');
  adapter.close();
});

test('the in-flight slot is cleared when the read settles, including a rejection', async () => {
  const adapter = makeAdapter();
  let calls = 0;
  adapter.client.getCapabilities = async () => {
    calls += 1;
    throw new Error('connect ECONNREFUSED 127.0.0.1:8001');
  };
  await assert.rejects(adapter.capabilities(), /ECONNREFUSED/);
  assert.equal(adapter.capabilitiesPromise, undefined, 'a rejected read clears the slot');
  adapter.client.getCapabilities = async () => {
    calls += 1;
    return { model_id: 'local/model' };
  };
  const capabilities = await adapter.capabilities();
  assert.equal(calls, 2, 'the next call starts a fresh read instead of joining a settled one');
  assert.equal(capabilities.model_id, 'local/model');
  adapter.close();
});

test('a /servers switch drops the stale in-flight read and its answer never poisons the cache', async () => {
  const adapter = makeAdapter();
  const staleGate = deferred();
  const oldClient = {
    baseURL: 'http://127.0.0.1:8001',
    closed: 0,
    async getCapabilities() {
      await staleGate.promise;
      return { model_id: 'old/model' };
    },
    close() { oldClient.closed += 1; },
  };
  adapter.client = oldClient;
  const seen = [];
  adapter.onCapabilities(capabilities => { seen.push(capabilities.model_id); });
  // A read starts against the configured endpoint and has not answered yet.
  const stale = adapter.capabilities();
  // The user switches servers: the candidate's probe answers and commits.
  adapter.createClient = config => ({
    baseURL: config.baseURL,
    async getCapabilities() { return { model_id: 'new/model' }; },
    close() {},
  });
  await adapter.setBaseURL('http://127.0.0.1:8002');
  // A caller after the switch sees the committed endpoint's capabilities, never the stale read.
  const afterSwitch = await adapter.capabilities();
  assert.equal(afterSwitch.model_id, 'new/model');
  // The old read finally answers: it resolves for its own caller but changes nothing here.
  staleGate.resolve();
  assert.equal((await stale).model_id, 'old/model');
  assert.equal(adapter.capabilitiesCache.value.model_id, 'new/model', 'the stale answer never replaces the cache');
  assert.deepEqual(seen, ['new/model'], 'only the committed endpoint was announced');
  adapter.close();
});

test('resolveModel answers optimistically when the endpoint hangs, and the warmup still completes', async () => {
  const adapter = makeAdapter();
  const warmGate = deferred();
  let calls = 0;
  adapter.client.getCapabilities = async () => {
    calls += 1;
    await warmGate.promise;
    return {
      model_id: 'local/model',
      max_model_len: 65536,
      supports_vision: true,
      reasoning_efforts: ['low', 'high'],
      default_reasoning_effort: 'high',
    };
  };
  const started = Date.now();
  const info = await adapter.resolveModel('flare', 'local-model');
  const elapsed = Date.now() - started;
  // Bounded by the short initialize grace instead of the endpoint's own (unbounded) wait.
  assert.ok(elapsed < 1000, `resolveModel returned promptly (${elapsed}ms)`);
  assert.deepEqual(info, {
    provider: 'flare',
    id: 'local-model',
    name: 'local-model',
    description: 'Flare model local-model',
    inputModalities: ['text'],
    systemPromptUpdate: 'in-history',
  });
  assert.equal(calls, 1, 'the background warmup started one read and kept it in flight');
  // When the server finally answers, the warmup fills the cache (no second RPC).
  warmGate.resolve();
  const capabilities = await adapter.capabilities();
  assert.equal(capabilities.model_id, 'local/model');
  assert.equal(adapter.capabilitiesCache.value.max_model_len, 65536);
  assert.equal(calls, 1, 'the late warmup answer was reused, not re-fetched');
  // A later resolveModel (llm/model) sees the real metadata now.
  const refreshed = await adapter.resolveModel('flare', 'local-model');
  assert.equal(refreshed.context.contextWindow, 65536);
  assert.equal(refreshed.reasoning.defaultEffort, 'high');
  adapter.close();
});

test('resolveModel does not fail initialize on an offline endpoint; real turns still report the error', async () => {
  const adapter = makeAdapter();
  adapter.client.getCapabilities = async () => {
    throw new Error('connect ECONNREFUSED 127.0.0.1:8001');
  };
  const info = await adapter.resolveModel('flare', 'local-model');
  assert.equal(info.provider, 'flare');
  assert.equal(info.id, 'local-model');
  assert.equal(info.description, 'Flare model local-model');
  assert.equal(adapter.capabilitiesCache, undefined, 'a failed read caches nothing');
  // The first real turn (generate) awaits capabilities(), so the transport failure surfaces.
  await assert.rejects(adapter.capabilities(), /ECONNREFUSED/);
  adapter.close();
});

test('resolveModel uses the fresh capability cache without an RPC', async () => {
  const adapter = makeAdapter();
  let calls = 0;
  adapter.client.getCapabilities = async () => {
    calls += 1;
    return { model_id: 'local/model' };
  };
  adapter.capabilitiesCache = {
    at: Date.now(),
    value: {
      model_id: 'local/model',
      max_model_len: 1048576,
      supports_vision: true,
      reasoning_efforts: ['low', 'high'],
      default_reasoning_effort: 'high',
    },
  };
  const info = await adapter.resolveModel('flare', 'local-model');
  assert.equal(info.context.contextWindow, 1048576);
  assert.equal(info.reasoning.defaultEffort, 'high');
  assert.deepEqual(info.inputModalities, ['text', 'image']);
  assert.equal(calls, 0, 'the warm cache answered with no RPC');
  adapter.close();
});

test('resolveModel reuses a warmup read that answers inside its grace period', async () => {
  const adapter = makeAdapter();
  let calls = 0;
  adapter.client.getCapabilities = async () => {
    calls += 1;
    await Promise.resolve();
    return {
      model_id: 'local/model',
      max_model_len: 131072,
      supports_vision: false,
      reasoning_efforts: ['high'],
      default_reasoning_effort: 'high',
    };
  };
  // followParallelBudget fires the warmup at plugin apply; initialize asks right after.
  const warm = adapter.capabilities();
  const info = await adapter.resolveModel('flare', 'local-model');
  assert.equal(calls, 1, 'resolveModel shared the startup warmup RPC');
  assert.equal(info.context.contextWindow, 131072);
  assert.deepEqual(info.reasoning.efforts, [{ id: 'high', name: 'high' }]);
  await warm;
  adapter.close();
});
