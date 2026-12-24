import test from 'node:test';
import assert from 'node:assert/strict';
import { FlareAdapter } from '../src/adapter.js';
import {
  clearSessionState,
  getTrunkLeaf,
  isContinuationPinned,
  pinContinuation,
  recordTrunkLeaf,
  retireContinuation,
  unpinContinuation,
} from '../src/state.js';
import { apply as applyAgent } from '../agent.js';
import { Config as LlmFlareConfig } from '../index.js';

const CAPS = {
  model_id: 'local/model',
  max_model_len: 1_048_576,
  strict_tools: false,
  speculative_grammar_delivery: false,
  supports_vision: false,
  reasoning_efforts: [],
  default_reasoning_effort: '',
};

function adapterWith(client) {
  const adapter = new FlareAdapter({ get: () => undefined }, {
    provider: 'flare',
    baseURL: 'http://127.0.0.1:8001',
    timeoutMs: 1000,
  });
  adapter.close();
  adapter.capabilities = async () => CAPS;
  adapter.client = client;
  return adapter;
}

/** A persisted trunk assistant message whose replayState carries `continuationId`. */
function assistantMessage(continuationId, toolsHash) {
  return {
    role: 'assistant',
    content: [{ type: 'text', text: 'earlier answer' }],
    source: {
      kind: 'model',
      replayState: {
        response: {
          v: 1,
          provider: 'flare',
          model: 'local/model',
          continuationId,
          toolsHash,
          inputHash: 'input-hash',
          reasoningEffort: null,
          assistantHash: 'assistant-hash',
          promptTokens: 10,
        },
      },
    },
  };
}

async function drain(adapter, options) {
  const chunks = [];
  for await (const chunk of adapter.stream(options)) chunks.push(chunk);
  return chunks;
}

function turnInput(continuationId) {
  return {
    sessionId: 'sess-lifecycle',
    provider: 'flare',
    model: 'local/model',
    // toolsHash of `[]` mapped tools never matches the persisted hash below.
    messages: [
      { role: 'user', content: [{ type: 'text', text: 'hello' }] },
      assistantMessage(continuationId, 'stale-tools-hash'),
    ],
    tools: [],
  };
}

test('a rejected anchor is retired only after the replacement continuation exists', async () => {
  const order = [];
  const deleted = [];
  const adapter = adapterWith({
    async createContinuation() {
      order.push('create');
      return { continuation_id: 'replacement-1' };
    },
    async deleteContinuation(id) {
      order.push(`delete:${id}`);
      deleted.push(id);
      return { deleted: true };
    },
    async *sessionTurn(start) {
      order.push(`turn:${start.parent_continuation_id}`);
      yield { text_delta: { text: 'fresh answer' } };
      yield { completed: { continuation: { continuation_id: 'leaf-1' }, finish_reason: 'stop', prompt_tokens: 10, reused_tokens: 0, output_tokens: 2 } };
    },
  });
  await drain(adapter, turnInput('stale-anchor'));

  assert.deepEqual(deleted, ['stale-anchor']);
  assert.ok(order.indexOf('create') < order.indexOf('delete:stale-anchor'), 'delete must follow the replacement');
  assert.ok(order.includes('turn:replacement-1'));
  // The live leaf and the replacement are never retired.
  assert.ok(!deleted.includes('replacement-1'));
  assert.ok(!deleted.includes('leaf-1'));
});

test('a rebuild retry retires the orphaned parent, not the rebuilt continuation', async () => {
  const deleted = [];
  let created = 0;
  let turns = 0;
  const adapter = adapterWith({
    async createContinuation() {
      created += 1;
      return { continuation_id: `cont-${created}` };
    },
    async deleteContinuation(id) {
      deleted.push(id);
      return { deleted: true };
    },
    async *sessionTurn() {
      turns += 1;
      if (turns === 1) {
        yield { error: { code: 'not_found', message: 'parent continuation "cont-1" not found' } };
        return;
      }
      yield { text_delta: { text: 'rebuilt answer' } };
      yield { completed: { continuation: { continuation_id: 'leaf-2' }, finish_reason: 'stop', prompt_tokens: 10, reused_tokens: 0, output_tokens: 2 } };
    },
  });
  await drain(adapter, {
    sessionId: 'sess-rebuild',
    provider: 'flare',
    model: 'local/model',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }],
    tools: [],
  });

  assert.equal(created, 2);
  assert.deepEqual(deleted, ['cont-1']);
});

test('a continuation a fork still names is not deleted until that fork releases its pin', async () => {
  const deleted = [];
  const adapter = adapterWith({
    async deleteContinuation(id) {
      deleted.push(id);
      return { deleted: true };
    },
  });
  const release = pinContinuation('forked-trunk');
  assert.equal(isContinuationPinned('forked-trunk'), true);

  adapter.retireContinuation('forked-trunk');
  assert.deepEqual(deleted, [], 'a pinned continuation survives supersession');

  release();
  assert.deepEqual(deleted, ['forked-trunk'], 'the deferred delete runs on the last release');
  assert.equal(isContinuationPinned('forked-trunk'), false);
});

test('pins are counted and releases are idempotent', () => {
  const deleted = [];
  const releaseOne = pinContinuation('shared-trunk');
  const releaseTwo = pinContinuation('shared-trunk');
  retireContinuation('shared-trunk', () => { deleted.push('shared-trunk'); });

  releaseOne();
  releaseOne();
  assert.deepEqual(deleted, [], 'one release with another pin held keeps it alive');
  assert.equal(isContinuationPinned('shared-trunk'), true);

  releaseTwo();
  assert.deepEqual(deleted, ['shared-trunk']);
  // Releasing again never re-runs the deferred delete.
  releaseTwo();
  unpinContinuation('shared-trunk');
  assert.deepEqual(deleted, ['shared-trunk']);
});

test('a NOT_FOUND delete is swallowed', async () => {
  const adapter = adapterWith({
    async deleteContinuation() {
      throw new Error('not_found: continuation not found');
    },
  });
  adapter.retireContinuation('already-gone');
  await new Promise((resolve) => { setTimeout(resolve, 10); });
  // Reaching here without an unhandled rejection is the assertion.
  assert.equal(isContinuationPinned('already-gone'), false);
});

test('the trunk leaf is recorded per session and dropped with the session state', async () => {
  const adapter = adapterWith({
    async createContinuation() { return { continuation_id: 'cont-1' }; },
    async *sessionTurn() {
      yield { text_delta: { text: 'answer' } };
      yield { completed: { continuation: { continuation_id: 'leaf-recorded' }, finish_reason: 'stop', prompt_tokens: 10, reused_tokens: 0, output_tokens: 2 } };
    },
  });
  await drain(adapter, {
    sessionId: 'sess-leaf',
    provider: 'flare',
    model: 'local/model',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }],
    tools: [],
  });
  assert.equal(getTrunkLeaf('sess-leaf'), 'leaf-recorded');
  clearSessionState('sess-leaf');
  assert.equal(getTrunkLeaf('sess-leaf'), undefined);
});

/** A fake plugin context that captures the `agent/disposed` handler agent.js registers. */
function disposedHarness(adapter) {
  let disposed;
  const ctx = {
    get(name) { return name === 'flare' ? { adapter } : undefined; },
    systemPrompt: { section() {} },
    tools: { register() {} },
    on(name, handler) { if (name === 'agent/disposed') disposed = handler; },
  };
  applyAgent(ctx, {
    systemPrompt: '',
    loadAgentsMd: false,
    progressUpdates: false,
    safetyEnabled: false,
    allowUnsafe: true,
    safetyThreshold: 0.9,
  });
  return disposed;
}

test('llm-flare keeps the trunk leaf on session close by default (flare-code parity)', () => {
  assert.equal(LlmFlareConfig({}).retireTrunkOnSessionClose, false);
});

test('a disposed session keeps its residual trunk leaf unless retiring is switched on', () => {
  const deleted = [];
  const adapter = { config: {}, retireContinuation(id) { deleted.push(id); } };
  const disposed = disposedHarness(adapter);
  recordTrunkLeaf('sess-keep', 'leaf-keep');

  disposed({ agent: { session: { id: 'sess-keep' } } });
  assert.deepEqual(deleted, [], 'the persisted leaf survives a dispose by default');
  assert.equal(getTrunkLeaf('sess-keep'), undefined, 'per-session state is still cleared');
});

test('retireTrunkOnSessionClose retires the residual trunk leaf when switched on', () => {
  const deleted = [];
  const adapter = {
    config: { retireTrunkOnSessionClose: true },
    retireContinuation(id) { deleted.push(id); },
  };
  const disposed = disposedHarness(adapter);
  recordTrunkLeaf('sess-drop', 'leaf-drop');

  disposed({ agent: { session: { id: 'sess-drop' } } });
  assert.deepEqual(deleted, ['leaf-drop']);
  assert.equal(getTrunkLeaf('sess-drop'), undefined);
});

test('a non-persistent turn (no sessionId) never retires or records anything', async () => {
  const deleted = [];
  const adapter = adapterWith({
    async createContinuation() { return { continuation_id: 'cont-1' }; },
    async deleteContinuation(id) { deleted.push(id); return { deleted: true }; },
    async *sessionTurn() {
      yield { text_delta: { text: 'answer' } };
      yield { completed: { continuation: { continuation_id: 'leaf-x' }, finish_reason: 'stop', prompt_tokens: 10, reused_tokens: 0, output_tokens: 2 } };
    },
  });
  await drain(adapter, {
    provider: 'flare',
    model: 'local/model',
    messages: [
      { role: 'user', content: [{ type: 'text', text: 'hello' }] },
      assistantMessage('stale-anchor', 'stale-tools-hash'),
    ],
    tools: [],
  });
  assert.deepEqual(deleted, []);
});
