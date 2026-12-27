import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { FlareAdapter } from '../src/adapter.js';
import { FlareClient } from '../src/client.js';
import { runWorker } from '../src/worker.js';
import { FlareCompactionEngine } from '../compaction.js';
import { apply as applyAgent } from '../agent.js';

/**
 * Helios DeleteContinuation eviction (flare-code #1358 parity):
 * ephemeral branches are deleted with `evictPrefixCache: true` and an
 * `evictStopContinuationId` boundary that preserves the shared trunk prefix,
 * while superseded trunk records remain plain record deletes.
 */

function textTurn(text, continuationId) {
  return [
    { text_delta: { text } },
    {
      completed: {
        prompt_tokens: 10,
        reused_tokens: 0,
        output_tokens: 2,
        finish_reason: 'stop',
        continuation: { continuation_id: continuationId },
      },
    },
  ];
}

async function tempRepo(prefix) {
  const repo = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), prefix)));
  await fs.writeFile(path.join(repo, 'hello.txt'), 'hello\n');
  return repo;
}

function scoutService(client) {
  return {
    client,
    adapter: {
      async capabilities() {
        return {
          strict_tools: true,
          speculative_grammar_delivery: true,
          supports_vision: false,
          allow_logprobs: true,
          max_model_len: 100_000,
        };
      },
    },
  };
}

function finishCall(id = 'call-finish') {
  const args = JSON.stringify({ success: true, summary: 'done', pins: [], image_pins: [] });
  return {
    tool_call_delta: {
      call_index: 0,
      id,
      name: 'finish',
      arguments_delta: args,
      completed: true,
      arguments_json: args,
    },
  };
}

test('FlareClient serializes DeleteContinuation eviction fields on the wire', async () => {
  const requests = [];
  const client = new FlareClient({ baseURL: 'http://127.0.0.1:8001', timeoutMs: 1000 });
  client.client = {
    deleteContinuation(request, metadata, callOptions, callback) {
      requests.push(request);
      callback(null, { deleted: true, evicted_checkpoints: 0, evicted_pages: 0 });
    },
    close() {},
  };
  try {
    await client.deleteContinuation('worker-leaf', undefined, {
      evictPrefixCache: true,
      evictStopContinuationId: 'trunk-cont',
    });
    await client.deleteContinuation('plain-trunk');
    await client.deleteContinuation('root-fork', undefined, { evictPrefixCache: true });
    assert.deepEqual(requests, [
      {
        continuation_id: 'worker-leaf',
        evict_prefix_cache: true,
        evict_stop_continuation_id: 'trunk-cont',
      },
      { continuation_id: 'plain-trunk' },
      { continuation_id: 'root-fork', evict_prefix_cache: true },
    ]);
  } finally {
    client.close();
  }
});

test('worker intermediate advance stops at the successor and final teardown stops at the trunk parent', async () => {
  const repo = await tempRepo('flare-evict-worker-');
  try {
    const starts = [];
    const deletes = [];
    const client = {
      async *sessionTurn(start) {
        starts.push(start);
        if (starts.length === 1) {
          const args = JSON.stringify({ path: 'hello.txt' });
          yield {
            tool_call_delta: {
              call_index: 0,
              id: 'call-read',
              name: 'read',
              arguments_delta: args,
              completed: true,
              arguments_json: args,
            },
          };
          yield {
            completed: {
              continuation: { continuation_id: 'worker-cont-1' },
              finish_reason: 'tool_calls',
              prompt_tokens: 10,
              reused_tokens: 0,
              output_tokens: 2,
            },
          };
          return;
        }
        yield finishCall();
        yield {
          completed: {
            continuation: { continuation_id: 'worker-cont-2' },
            finish_reason: 'tool_calls',
            prompt_tokens: 12,
            reused_tokens: 6,
            output_tokens: 2,
          },
        };
      },
      async deleteContinuation(id, signal, options) {
        deletes.push({ id, options });
      },
    };
    const result = await runWorker({
      service: scoutService(client),
      kind: 'scout',
      assignment: 'Read hello.txt',
      allTurnCalls: [{ id: 'call-scout', name: 'scout', arguments: '{}', continuationId: 'trunk-cont' }],
      activeCallId: 'call-scout',
      repoRoot: repo,
      signal: new AbortController().signal,
    });
    assert.match(result, /^success: true/);
    assert.equal(starts.length, 2);
    assert.equal(starts[0].parent_continuation_id, 'trunk-cont');
    assert.equal(starts[1].parent_continuation_id, 'worker-cont-1');
    assert.deepEqual(deletes, [
      {
        id: 'worker-cont-1',
        options: { evictPrefixCache: true, evictStopContinuationId: 'worker-cont-2' },
      },
      {
        id: 'worker-cont-2',
        options: { evictPrefixCache: true, evictStopContinuationId: 'trunk-cont' },
      },
    ]);
  } finally {
    await fs.rm(repo, { recursive: true, force: true });
  }
});

test('worker abort teardown evicts the active branch up to the trunk parent', async () => {
  const repo = await tempRepo('flare-evict-worker-abort-');
  try {
    const controller = new AbortController();
    const deletes = [];
    const client = {
      async *sessionTurn() {
        const args = JSON.stringify({ path: 'hello.txt' });
        yield {
          tool_call_delta: {
            call_index: 0,
            id: 'call-read',
            name: 'read',
            arguments_delta: args,
            completed: true,
            arguments_json: args,
          },
        };
        yield {
          completed: {
            continuation: { continuation_id: 'worker-abort-cont' },
            finish_reason: 'tool_calls',
            prompt_tokens: 10,
            reused_tokens: 0,
            output_tokens: 2,
          },
        };
      },
      async deleteContinuation(id, signal, options) {
        deletes.push({ id, options });
      },
    };
    const result = await runWorker({
      service: scoutService(client),
      kind: 'scout',
      assignment: 'Read hello.txt',
      allTurnCalls: [{ id: 'call-scout', name: 'scout', arguments: '{}', continuationId: 'trunk-cont' }],
      activeCallId: 'call-scout',
      repoRoot: repo,
      signal: controller.signal,
      onProgress: (event) => {
        if (event.phase === 'tool-done') controller.abort();
      },
    });
    assert.match(result, /^success: false\nSummary: cancelled/);
    assert.deepEqual(deletes, [
      {
        id: 'worker-abort-cont',
        options: { evictPrefixCache: true, evictStopContinuationId: 'trunk-cont' },
      },
    ]);
  } finally {
    await fs.rm(repo, { recursive: true, force: true });
  }
});

test('deferred-Lark draft retirement evicts the draft branch above its trunk parent', async () => {
  const adapter = new FlareAdapter({ get: () => undefined }, {
    provider: 'flare',
    baseURL: 'http://127.0.0.1:8001',
    timeoutMs: 120_000,
    catalog: 'flare',
  });
  const real = adapter.client;
  const starts = [];
  const deletes = [];
  adapter.client = {
    baseURL: 'http://127.0.0.1:8001',
    getCapabilities: async () => ({
      strict_tools: true,
      speculative_grammar_delivery: true,
      supports_vision: false,
      max_model_len: 1_048_576,
    }),
    createContinuation: async () => ({ continuation_id: 'trunk-root' }),
    deleteContinuation: async (id, signal, options) => {
      deletes.push({ id, options });
    },
    async *sessionTurn(start) {
      starts.push(start);
      const turn = starts.length === 1
        ? textTurn('draft answer', 'draft-cont')
        : textTurn('"ok"', 'final-cont');
      for (const event of turn) yield event;
    },
    close() {},
  };
  real.close();
  try {
    adapter.setAnswerFormat('sess-evict-lark', { kind: 'lark', grammar: 'start: "ok"\n' });
    for await (const chunk of adapter.generate({
      provider: 'flare',
      model: 'local-model',
      sessionId: 'sess-evict-lark',
      system: 'SYS PROMPT',
      tools: [],
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }],
    })) {
      void chunk;
    }
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(starts.length, 2);
    assert.equal(starts[0].parent_continuation_id, 'trunk-root');
    assert.equal(starts[1].parent_continuation_id, 'draft-cont');
    assert.deepEqual(deletes, [
      {
        id: 'draft-cont',
        options: { evictPrefixCache: true, evictStopContinuationId: 'trunk-root' },
      },
    ]);
  } finally {
    adapter.close();
  }
});

test('adapter trunk retirement stays a plain record delete without eviction', async () => {
  const adapter = new FlareAdapter({ get: () => undefined }, {
    provider: 'flare',
    baseURL: 'http://127.0.0.1:8001',
    timeoutMs: 120_000,
  });
  const real = adapter.client;
  const calls = [];
  adapter.client = {
    baseURL: 'http://127.0.0.1:8001',
    deleteContinuation: async (...args) => {
      calls.push(args);
    },
    close() {},
  };
  real.close();
  try {
    adapter.retireContinuation('stale-trunk');
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(calls, [['stale-trunk']]);
  } finally {
    adapter.close();
  }
});

test('compaction summary fork teardown evicts above the pinned trunk parent', async () => {
  const starts = [];
  const deletes = [];
  const engine = Object.create(FlareCompactionEngine.prototype);
  engine.ctx = {
    get(name) {
      if (name !== 'flare') return undefined;
      return {
        adapter: {
          async capabilities() {
            return {
              strict_tools: false,
              speculative_grammar_delivery: false,
              supports_vision: false,
              allow_logprobs: true,
              max_model_len: 100_000,
            };
          },
        },
        client: {
          async *sessionTurn(start) {
            starts.push(start);
            for (const event of [
              { text_delta: { text: JSON.stringify({ goal: 'ship feature', completed_edits: [], open_issues: [], touched_files: [] }) } },
              {
                completed: {
                  continuation: { continuation_id: 'compaction-cont' },
                  finish_reason: 'stop',
                  prompt_tokens: 10,
                  reused_tokens: 0,
                  output_tokens: 5,
                },
              },
            ]) yield event;
          },
          async deleteContinuation(id, signal, options) {
            deletes.push({ id, options });
          },
        },
      };
    },
  };
  engine.config = { maxTokens: 512 };
  const history = [
    { role: 'user', content: [{ type: 'text', text: 'summarize' }] },
    {
      role: 'assistant',
      content: [{ type: 'text', text: 'earlier answer' }],
      source: { replayState: { response: { continuationId: 'parent-cont' } } },
    },
  ];
  const agent = {
    session: {
      id: 'session-evict-compaction',
      deriveMessages: () => history,
    },
    model: { current: () => undefined },
  };
  const result = await engine.summarize({ messages: history }, agent, undefined);
  await new Promise(resolve => setImmediate(resolve));
  assert.match(result.summary[0].text, /Goal: ship feature/);
  assert.equal(starts.length, 1);
  assert.equal(starts[0].parent_continuation_id, 'parent-cont');
  assert.equal(starts[0].ephemeral_prefix_cache, true);
  assert.deepEqual(deletes, [
    {
      id: 'compaction-cont',
      options: { evictPrefixCache: true, evictStopContinuationId: 'parent-cont' },
    },
  ]);
});

function btwAgentFixture(service, repo, history) {
  const ctx = {
    get(name) {
      if (name === 'flare') return service;
      if (name === 'workingDirectory') return { get: () => repo };
      return undefined;
    },
    systemPrompt: { section() {} },
    tools: { register() {} },
    on() {},
  };
  applyAgent(ctx, {
    systemPrompt: 'TRUNK PROMPT',
    loadAgentsMd: false,
    progressUpdates: false,
    safetyEnabled: false,
    allowUnsafe: true,
    safetyThreshold: 0.9,
  });
  const session = { id: 'sess-btw-evict', header: { cwd: repo }, deriveMessages: () => history };
  const agent = { session, model: { current: () => ({ reasoningEffort: undefined }) } };
  return { agent };
}

test('/btw fork teardown evicts its ephemeral leaf up to the trunk parent', async () => {
  const repo = await tempRepo('flare-evict-btw-');
  try {
    const starts = [];
    const deletes = [];
    const client = {
      baseURL: 'http://127.0.0.1:8001',
      async *sessionTurn(start) {
        starts.push(start);
        yield finishCall();
        yield {
          completed: {
            continuation: { continuation_id: 'btw-cont' },
            finish_reason: 'tool_calls',
            prompt_tokens: 5,
            reused_tokens: 0,
            output_tokens: 2,
          },
        };
      },
      async deleteContinuation(id, signal, options) {
        deletes.push({ id, options });
      },
    };
    const service = {
      client,
      adapter: {
        async capabilities() {
          return {
            strict_tools: true,
            speculative_grammar_delivery: true,
            supports_vision: false,
            allow_logprobs: true,
            max_model_len: 100_000,
          };
        },
      },
    };
    const { agent } = btwAgentFixture(service, repo, [
      {
        role: 'assistant',
        content: [{ type: 'text', text: 'earlier' }],
        source: { replayState: { response: { continuationId: 'trunk-cont' } } },
      },
    ]);
    const result = await service.runBtw({
      agent,
      question: 'where is x?',
      callId: 'btw-evict',
      signal: new AbortController().signal,
    });
    assert.match(result.output, /success: true/);
    assert.equal(starts.length, 1);
    assert.equal(starts[0].parent_continuation_id, 'trunk-cont');
    assert.deepEqual(deletes, [
      {
        id: 'btw-cont',
        options: { evictPrefixCache: true, evictStopContinuationId: 'trunk-cont' },
      },
    ]);
  } finally {
    await fs.rm(repo, { recursive: true, force: true });
  }
});

test('/btw cancel teardown evicts the active fork up to the trunk parent', async () => {
  const repo = await tempRepo('flare-evict-btw-cancel-');
  try {
    let roundTwoStarted;
    const roundTwo = new Promise((resolve) => { roundTwoStarted = resolve; });
    const deletes = [];
    const client = {
      baseURL: 'http://127.0.0.1:8001',
      async *sessionTurn(start, signal) {
        if (signal?.aborted) return;
        if (start.parent_continuation_id === 'trunk-cont') {
          const args = JSON.stringify({ path: 'hello.txt' });
          yield {
            tool_call_delta: {
              call_index: 0,
              id: 'call-read',
              name: 'read',
              arguments_delta: args,
              completed: true,
              arguments_json: args,
            },
          };
          yield {
            completed: {
              continuation: { continuation_id: 'btw-cancel-cont' },
              finish_reason: 'tool_calls',
              prompt_tokens: 5,
              reused_tokens: 0,
              output_tokens: 2,
            },
          };
          return;
        }
        roundTwoStarted();
        await new Promise((resolve) => {
          if (signal?.aborted) resolve();
          else signal?.addEventListener('abort', resolve, { once: true });
        });
      },
      async deleteContinuation(id, signal, options) {
        deletes.push({ id, options });
      },
    };
    const service = {
      client,
      adapter: {
        async capabilities() {
          return {
            strict_tools: true,
            speculative_grammar_delivery: true,
            supports_vision: false,
            allow_logprobs: true,
            max_model_len: 100_000,
          };
        },
      },
    };
    const { agent } = btwAgentFixture(service, repo, [
      {
        role: 'assistant',
        content: [{ type: 'text', text: 'earlier' }],
        source: { replayState: { response: { continuationId: 'trunk-cont' } } },
      },
    ]);
    const run = service.runBtw({
      agent,
      question: 'where is x?',
      callId: 'btw-evict-cancel',
      signal: new AbortController().signal,
    });
    await roundTwo;
    assert.deepEqual(service.cancelBtw({ sessionId: 'sess-btw-evict', callId: 'btw-evict-cancel' }), { cancelled: 1 });
    await assert.rejects(run, /btw cancelled/);
    assert.deepEqual(deletes, [
      {
        id: 'btw-cancel-cont',
        options: { evictPrefixCache: true, evictStopContinuationId: 'trunk-cont' },
      },
    ]);
  } finally {
    await fs.rm(repo, { recursive: true, force: true });
  }
});

test('/btw rebuilt root keeps its prefix until its worker leaf is evicted above it', async () => {
  const repo = await tempRepo('flare-evict-btw-rebuild-');
  try {
    const starts = [];
    const deletes = [];
    const roots = [];
    const retired = [];
    const client = {
      baseURL: 'http://127.0.0.1:8001',
      async *sessionTurn(start) {
        starts.push(start);
        if (starts.length === 1) {
          yield { error: { code: 'not_found', message: 'missing parent continuation' } };
          return;
        }
        yield finishCall();
        yield {
          completed: {
            continuation: { continuation_id: 'btw-rebuilt-cont' },
            finish_reason: 'tool_calls',
            prompt_tokens: 5,
            reused_tokens: 0,
            output_tokens: 2,
          },
        };
      },
      async deleteContinuation(id, signal, options) {
        deletes.push({ id, options });
      },
    };
    const service = {
      client,
      adapter: {
        fixedCatalog: true,
        async capabilities() {
          return {
            strict_tools: true,
            speculative_grammar_delivery: true,
            supports_vision: false,
            allow_logprobs: true,
            max_model_len: 100_000,
          };
        },
        async createRootContinuation(request) {
          roots.push(request);
          return 'btw-root';
        },
        retireContinuation(id, options) {
          retired.push({ id, options });
        },
      },
    };
    const { agent } = btwAgentFixture(service, repo, [
      {
        role: 'assistant',
        content: [{ type: 'text', text: 'earlier' }],
        source: { replayState: { response: { continuationId: 'trunk-cont' } } },
      },
    ]);
    const result = await service.runBtw({
      agent,
      question: 'where is x?',
      callId: 'btw-evict-rebuild',
      signal: new AbortController().signal,
    });
    assert.match(result.output, /success: true/);
    assert.equal(roots.length, 1);
    assert.equal(starts.length, 2);
    assert.equal(starts[0].parent_continuation_id, 'trunk-cont');
    assert.equal(starts[1].parent_continuation_id, 'btw-root');
    assert.deepEqual(deletes, [
      {
        id: 'btw-rebuilt-cont',
        options: { evictPrefixCache: true, evictStopContinuationId: 'btw-root' },
      },
    ]);
    // The `/btw`-owned temporary root is retired after its worker leaf, as a plain
    // record delete: its cache can still warm the trunk's next root.
    assert.deepEqual(retired, [{ id: 'btw-root', options: undefined }]);
  } finally {
    await fs.rm(repo, { recursive: true, force: true });
  }
});
