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

/**
 * An AbortSignal wrapper that counts its live listeners, so a test can prove a waiter
 * detached its abort listener on settle (no listener leaks).
 */
function trackedAbort() {
  const controller = new AbortController();
  let live = 0;
  const signal = {
    get aborted() { return controller.signal.aborted; },
    addEventListener(type, listener, options) {
      live += 1;
      controller.signal.addEventListener(type, listener, options);
    },
    removeEventListener(type, listener, options) {
      live -= 1;
      controller.signal.removeEventListener(type, listener, options);
    },
  };
  return { controller, signal, listeners: () => live };
}

/**
 * A signal-aware `getCapabilities` stand-in: it records the signal the adapter handed it
 * and rejects when that signal aborts, the way the gRPC transport does.
 */
function gatedCapabilities(adapter, gate) {
  const state = { calls: 0, rpcSignal: undefined, aborted: 0 };
  adapter.client.getCapabilities = signal => {
    state.calls += 1;
    state.rpcSignal = signal;
    return new Promise((resolve, reject) => {
      const onAbort = () => {
        state.aborted += 1;
        reject(new Error('Flare getCapabilities was aborted'));
      };
      if (signal?.aborted === true) {
        onAbort();
        return;
      }
      signal?.addEventListener('abort', onAbort, { once: true });
      gate.promise.then(() => {
        signal?.removeEventListener('abort', onAbort);
        resolve({ model_id: 'local/model', max_model_len: 65536 });
      });
    });
  };
  return state;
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

// ---- coalesced capability reads and per-waiter cancellation (startup audit M1) ---- //

test('one caller aborting does not cancel an unaborted caller shared capability read (M1)', async () => {
  const adapter = makeAdapter();
  const gate = deferred();
  const state = gatedCapabilities(adapter, gate);
  const callerA = trackedAbort();
  const first = adapter.capabilities(callerA.signal);
  const second = adapter.capabilities();
  assert.equal(state.calls, 1, 'one shared GetCapabilities RPC');
  callerA.controller.abort();
  await assert.rejects(first, /aborted/);
  assert.equal(state.rpcSignal.aborted, false, 'the shared RPC keeps running for the unaborted waiter');
  assert.equal(state.aborted, 0, 'the transport call was not cancelled');
  assert.equal(callerA.listeners(), 0, 'the aborted waiter detached its abort listener');
  gate.resolve();
  assert.equal((await second).model_id, 'local/model', 'the unaborted caller still gets its answer');
  assert.equal(state.aborted, 0);
  adapter.close();
});

test('an aborting joiner is released at once while the initiator read continues (M1)', async () => {
  const adapter = makeAdapter();
  const gate = deferred();
  const state = gatedCapabilities(adapter, gate);
  const initiator = adapter.capabilities();
  const joiner = trackedAbort();
  const joined = adapter.capabilities(joiner.signal);
  assert.equal(state.calls, 1, 'the joiner shares the initiator RPC');
  joiner.controller.abort();
  // The joiner rejects while the RPC is still pending — it is never held until the
  // initiator's slow read answers.
  const outcome = await Promise.race([
    joined.then(() => 'resolved', error => error),
    new Promise(resolve => { const timer = setTimeout(() => resolve('timeout'), 250); timer.unref?.(); }),
  ]);
  assert.ok(outcome instanceof Error, `the joiner rejected promptly (got ${String(outcome)})`);
  assert.match(outcome.message, /aborted/);
  assert.equal(state.rpcSignal.aborted, false, 'the initiator RPC was not cancelled');
  assert.equal(joiner.listeners(), 0, 'the joiner detached its abort listener');
  gate.resolve();
  assert.equal((await initiator).model_id, 'local/model', 'the initiator still resolves');
  adapter.close();
});

test('the shared RPC is cancelled only once every active waiter has aborted (M1)', async () => {
  const adapter = makeAdapter();
  const gate = deferred();
  const state = gatedCapabilities(adapter, gate);
  const callerA = trackedAbort();
  const callerB = trackedAbort();
  const first = adapter.capabilities(callerA.signal);
  const second = adapter.capabilities(callerB.signal);
  assert.equal(state.calls, 1);
  callerA.controller.abort();
  await assert.rejects(first, /aborted/);
  assert.equal(state.rpcSignal.aborted, false, 'one waiter remains active');
  assert.equal(state.aborted, 0);
  callerB.controller.abort();
  await assert.rejects(second, /aborted/);
  assert.equal(state.rpcSignal.aborted, true, 'the last waiter aborting cancels the shared RPC');
  assert.equal(state.aborted, 1);
  assert.equal(callerA.listeners(), 0);
  assert.equal(callerB.listeners(), 0);
  // The cancelled read no longer owns the in-flight slot: the next call starts fresh.
  await new Promise(resolve => { setImmediate(resolve); });
  assert.equal(adapter.capabilitiesPromise, undefined, 'the cancelled read cleared the slot');
  gate.resolve();
  const fresh = await adapter.capabilities();
  assert.equal(fresh.model_id, 'local/model');
  assert.equal(state.calls, 2, 'a new RPC was issued after the cancelled one');
  adapter.close();
});

test('closing the adapter aborts and detaches an in-flight shared capability read (M1)', async () => {
  const adapter = makeAdapter();
  const gate = deferred();
  const state = gatedCapabilities(adapter, gate);
  const waiter = trackedAbort();
  const pending = adapter.capabilities(waiter.signal);
  adapter.close();
  assert.equal(state.rpcSignal.aborted, true, 'close cancels the shared RPC');
  await assert.rejects(pending, /aborted/);
  assert.equal(adapter.capabilitiesPromise, undefined);
  assert.equal(adapter.capabilitiesShare, undefined);
  assert.equal(waiter.listeners(), 0);
});
