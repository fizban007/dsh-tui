import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { LoopGuard } from '../src/loop-guard.js';
import {
  MIN_KEPT_REASONING_CHARS,
  supportsContinueFinalMessage,
} from '../src/catalog.js';
import { FlareAdapter } from '../src/adapter.js';
import { runWorker } from '../src/worker.js';

const CLEAN_PREFIX = 'I inspected src/client.js and confirmed the session turn wrapper must send CancelTurn before closing the loop. ';
const REPEATED = 'Let me double-check the exact struct definition again before editing.\n';
const PLAIN_CAPS = {
  model_id: 'local/model',
  max_model_len: 1_048_576,
  strict_tools: false,
  speculative_grammar_delivery: false,
  supports_vision: false,
  reasoning_efforts: [],
  default_reasoning_effort: '',
};
const STRICT_CAPS = {
  ...PLAIN_CAPS,
  strict_tools: true,
  speculative_grammar_delivery: true,
};

function reasoningLoopEvents(prefix) {
  const events = [{ reasoning_delta: { text: prefix } }];
  for (let i = 0; i < 8; i += 1) events.push({ reasoning_delta: { text: REPEATED } });
  return events;
}

function completedTurn(continuationId, { reasoning, text } = {}) {
  const events = [];
  if (typeof reasoning === 'string' && reasoning.length > 0) {
    events.push({ reasoning_delta: { text: reasoning } });
  }
  if (typeof text === 'string' && text.length > 0) {
    events.push({ text_delta: { text } });
  }
  events.push({
    completed: {
      continuation: { continuation_id: continuationId },
      finish_reason: 'stop',
      prompt_tokens: 20,
      reused_tokens: 10,
      output_tokens: 2,
    },
  });
  return events;
}

async function collect(generator) {
  const chunks = [];
  for await (const chunk of generator) chunks.push(chunk);
  return chunks;
}

function scriptedAdapter(turns, capabilities) {
  const adapter = new FlareAdapter({ get: () => undefined }, {
    provider: 'flare',
    baseURL: 'http://127.0.0.1:8001',
    timeoutMs: 1000,
    catalog: 'flare',
  });
  adapter.close();
  adapter.capabilities = async () => capabilities;
  const starts = [];
  adapter.client = {
    baseURL: 'http://127.0.0.1:8001',
    getCapabilities: async () => capabilities,
    async createContinuation() {
      return { continuation_id: 'trunk-1' };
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

const BASE_INPUT = {
  provider: 'flare',
  model: 'local/model',
  sessionId: 'sess-loop',
  system: 'SYS PROMPT',
  tools: [],
  messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }],
};

test('LoopGuard reports cleanReasoning as the pre-loop reasoning prefix or full reasoning by source', () => {
  const reasoningGuard = new LoopGuard();
  assert.equal(reasoningGuard.pushReasoning(CLEAN_PREFIX), undefined);
  let reasoningHit;
  for (let i = 0; i < 8 && reasoningHit === undefined; i += 1) {
    reasoningHit = reasoningGuard.pushReasoning(REPEATED);
  }
  assert.ok(reasoningHit);
  assert.equal(reasoningHit.cleanReasoning, CLEAN_PREFIX.trimEnd());
  assert.equal(reasoningHit.preLoopPrefix, CLEAN_PREFIX.trimEnd());

  const textGuard = new LoopGuard();
  const reasoning = 'I already checked the read loop and found the retry condition.';
  assert.equal(textGuard.pushReasoning(reasoning), undefined);
  let textHit;
  for (let i = 0; i < 8 && textHit === undefined; i += 1) textHit = textGuard.pushText(REPEATED);
  assert.ok(textHit);
  assert.equal(textHit.cleanReasoning, reasoning);
  assert.equal(textHit.inReasoning, false);

  const toolGuard = new LoopGuard();
  assert.equal(toolGuard.pushReasoning(reasoning), undefined);
  const segment = 'checked src/lib.rs line 42 and confirmed it matches; ';
  let toolHit;
  for (let i = 0; i < 12 && toolHit === undefined; i += 1) {
    toolHit = toolGuard.pushToolArgs(0, 'shell', segment);
  }
  assert.ok(toolHit);
  assert.equal(toolHit.cleanReasoning, reasoning);
});

test('supportsContinueFinalMessage mirrors upstream capability gates and keeps the 64-char threshold', () => {
  assert.equal(MIN_KEPT_REASONING_CHARS, 64);
  assert.equal(supportsContinueFinalMessage({}), true);
  assert.equal(supportsContinueFinalMessage({ strict_tools: true, speculative_grammar_delivery: false }), true);
  assert.equal(supportsContinueFinalMessage({ strict_tools: true, speculative_grammar_delivery: true }), false);
  assert.equal(supportsContinueFinalMessage({ tool_parser_kind: 'dsml' }), false);
  assert.equal(supportsContinueFinalMessage({ supports_continue_final_message: false }), false);
  assert.equal(supportsContinueFinalMessage({ supportsContinueFinalMessage: false }), false);
  assert.equal(supportsContinueFinalMessage({}, { strictTools: true }), false);
});

test('adapter loop break carries clean reasoning with continue_final_message and reports LoopBroken', async () => {
  const clean = CLEAN_PREFIX.trimEnd();
  const { adapter, starts } = scriptedAdapter([
    reasoningLoopEvents(CLEAN_PREFIX),
    completedTurn('trunk-2', { reasoning: 'Final reasoning.', text: 'done answer' }),
  ], PLAIN_CAPS);
  const progress = [];
  adapter.onTrunkProgress((event) => { progress.push(event); });
  const chunks = await collect(adapter.generate({ ...BASE_INPUT }));

  assert.equal(starts.length, 2);
  assert.equal('continue_final_message' in starts[0], false);
  assert.equal(starts[1].continue_final_message, 'content');
  assert.equal(starts[1].require_exact_prefix, false);
  assert.deepEqual(starts[1].delta_messages.at(-1), {
    role: 'ROLE_ASSISTANT',
    parts: [{ reasoning: clean }],
  });

  const loopEvents = progress.filter(event => event.type === 'loop-broken');
  assert.equal(loopEvents.length, 1);
  assert.equal(loopEvents[0].sessionId, 'sess-loop');
  assert.equal(loopEvents[0].keptReasoningChars, Array.from(clean).length);
  assert.ok(loopEvents[0].keptReasoningChars >= MIN_KEPT_REASONING_CHARS);
  assert.match(loopEvents[0].reason, /substring repeated \d+ times in reasoning/);

  const expectedReasoning = `${clean}\nFinal reasoning.`;
  const blockEnd = chunks.find(chunk => chunk.type === 'block-end' && chunk.block.type === 'reasoning');
  assert.equal(blockEnd?.block.text, expectedReasoning);
  const streamed = chunks
    .filter(chunk => chunk.type === 'reasoning-delta')
    .map(chunk => chunk.text)
    .join('');
  assert.equal(streamed, expectedReasoning, 'streamed reasoning deltas match the block');
  assert.equal(chunks.filter(chunk => chunk.type === 'text-delta').map(chunk => chunk.text).join(''), 'done answer');
  adapter.close();
});

test('adapter loop break falls back to the user nudge when kept reasoning is too short', async () => {
  const shortPrefix = 'too short\n';
  const { adapter, starts } = scriptedAdapter([
    reasoningLoopEvents(shortPrefix),
    completedTurn('trunk-2', { text: 'clean answer' }),
  ], PLAIN_CAPS);
  const progress = [];
  adapter.onTrunkProgress((event) => { progress.push(event); });
  const chunks = await collect(adapter.generate({ ...BASE_INPUT }));

  assert.equal(starts.length, 2);
  assert.equal('continue_final_message' in starts[0], false);
  assert.equal('continue_final_message' in starts[1], false);
  const recovery = starts[1].delta_messages.at(-1);
  assert.equal(recovery.role, 'ROLE_USER');
  assert.match(recovery.parts[0].text, /repetition loop/);
  const loopEvents = progress.filter(event => event.type === 'loop-broken');
  assert.equal(loopEvents.length, 1);
  assert.equal(loopEvents[0].keptReasoningChars, 0);
  assert.equal(chunks.filter(chunk => chunk.type === 'text-delta').map(chunk => chunk.text).join(''), 'clean answer');
  adapter.close();
});

function workerHarness(capabilities, prefix) {
  const starts = [];
  const client = {
    async *sessionTurn(start) {
      starts.push(start);
      if (starts.length === 1) {
        for (const event of reasoningLoopEvents(prefix)) yield event;
        return;
      }
      const finishArgs = JSON.stringify({ success: true, summary: 'done', pins: [] });
      yield {
        tool_call_delta: {
          call_index: 0,
          id: 'call-finish',
          name: 'finish',
          arguments_delta: finishArgs,
          completed: true,
          arguments_json: finishArgs,
        },
      };
      yield {
        completed: {
          continuation: { continuation_id: 'cont-2' },
          finish_reason: 'tool_calls',
          prompt_tokens: 10,
          reused_tokens: 0,
          output_tokens: 2,
        },
      };
    },
    async deleteContinuation() {},
  };
  const service = {
    client,
    adapter: {
      async capabilities() { return capabilities; },
    },
  };
  return { service, starts };
}

test('worker loop break carries clean reasoning with continue_final_message and reports keptReasoningChars', async () => {
  const repo = await fs.mkdtemp(path.join(os.tmpdir(), 'flare-worker-carry-'));
  const clean = CLEAN_PREFIX.trimEnd();
  const { service, starts } = workerHarness(PLAIN_CAPS, CLEAN_PREFIX);
  const progress = [];
  try {
    const result = await runWorker({
      service,
      kind: 'scout',
      assignment: 'read the files',
      allTurnCalls: [{ id: 'call-scout', name: 'scout', arguments: '{}', continuationId: 'trunk-cont' }],
      activeCallId: 'call-scout',
      repoRoot: repo,
      signal: new AbortController().signal,
      onProgress: (event) => { progress.push(event); },
    });
    assert.match(result, /^success: true\nSummary: done/);
    assert.equal(starts.length, 2);
    assert.equal('continue_final_message' in starts[0], false);
    assert.equal(starts[1].continue_final_message, 'content');
    assert.equal(starts[1].require_exact_prefix, false);
    assert.deepEqual(starts[1].delta_messages.at(-1), {
      role: 'ROLE_ASSISTANT',
      parts: [{ reasoning: clean }],
    });
    const nudges = progress.filter(event => event.phase === 'nudge');
    assert.equal(nudges.length, 1);
    assert.match(nudges[0].message, /^repetition loop \(consecutive \d+-char substring repeated \d+ times in reasoning\) — restarting worker$/);
    assert.equal(nudges[0].keptReasoningChars, Array.from(clean).length);
  } finally {
    await fs.rm(repo, { recursive: true, force: true });
  }
});

test('worker loop break falls back to the user nudge when strict tools suppress continuation', async () => {
  const repo = await fs.mkdtemp(path.join(os.tmpdir(), 'flare-worker-carry-fallback-'));
  const { service, starts } = workerHarness(STRICT_CAPS, CLEAN_PREFIX);
  const progress = [];
  try {
    const result = await runWorker({
      service,
      kind: 'scout',
      assignment: 'read the files',
      allTurnCalls: [{ id: 'call-scout', name: 'scout', arguments: '{}', continuationId: 'trunk-cont' }],
      activeCallId: 'call-scout',
      repoRoot: repo,
      signal: new AbortController().signal,
      onProgress: (event) => { progress.push(event); },
    });
    assert.match(result, /^success: true\nSummary: done/);
    assert.equal(starts.length, 2);
    assert.equal('continue_final_message' in starts[0], false);
    assert.equal('continue_final_message' in starts[1], false);
    const recovery = starts[1].delta_messages.at(-1);
    assert.equal(recovery.role, 'ROLE_USER');
    assert.match(recovery.parts[0].text, /repetition loop/);
    const nudges = progress.filter(event => event.phase === 'nudge');
    assert.equal(nudges.length, 1);
    assert.equal(nudges[0].keptReasoningChars, 0);
  } finally {
    await fs.rm(repo, { recursive: true, force: true });
  }
});
