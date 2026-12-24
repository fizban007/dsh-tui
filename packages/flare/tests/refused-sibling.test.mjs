import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { apply as applyAgent } from '../agent.js';

/**
 * Audit S3: two parallel `modify` calls where DSH refuses one before dispatch (a
 * denied approval). The accepted worker returns first; the refused call is counted
 * from its `tool/result`, and the next model request waits until the change is on
 * disk — no turn-end or deadline wait, no stale read.
 */
test('a sibling DSH refuses is counted from its tool/result and the next request waits for the apply', async () => {
  const repo = await fs.mkdtemp(path.join(os.tmpdir(), 'flare-refused-sibling-'));
  await fs.writeFile(path.join(repo, 'a.txt'), 'one\n');
  const writeArgs = JSON.stringify({ path: 'a.txt', content: 'two\n' });
  const finishArgs = JSON.stringify({ success: true, summary: 'updated a.txt', pins: [], image_pins: [] });
  let round = 0;
  const service = {
    client: {
      async *sessionTurn() {
        round += 1;
        const [id, name, args] = round === 1 ? ['call-write', 'write', writeArgs] : ['call-finish', 'finish', finishArgs];
        yield { tool_call_delta: { call_index: 0, id, name, arguments_delta: args, completed: true, arguments_json: args } };
        yield { completed: { continuation: { continuation_id: `worker-cont-${round}` }, finish_reason: 'tool_calls', prompt_tokens: 10, reused_tokens: 5, output_tokens: 2 } };
      },
      async deleteContinuation() {},
    },
    adapter: {
      async capabilities() {
        return { strict_tools: true, speculative_grammar_delivery: true, supports_vision: false, max_model_len: 1000000 };
      },
    },
  };
  const handlers = new Map();
  const tools = new Map();
  const ctx = {
    get: name => (name === 'flare' ? service : undefined),
    on: (name, handler) => { handlers.set(name, [...(handlers.get(name) ?? []), handler]); },
    systemPrompt: { section() {} },
    tools: { register: tool => { tools.set(tool.name, tool); } },
  };
  applyAgent(ctx, {
    systemPrompt: '',
    loadAgentsMd: false,
    progressUpdates: false,
    safetyEnabled: false,
    allowUnsafe: true,
    safetyThreshold: 0.9,
  });
  const modifyCall = (id, task) => ({ type: 'tool-call', id, name: 'modify', arguments: JSON.stringify({ task }) });
  const session = {
    id: 'sess-refused',
    header: { cwd: repo },
    deriveMessages: () => [{
      role: 'assistant',
      content: [modifyCall('call-a', 'change a.txt'), modifyCall('call-b', 'change b.txt')],
      source: { replayState: { response: { continuationId: 'trunk-cont' } } },
    }],
  };
  const agent = { session, model: { current: () => ({}) } };
  const emit = event => { for (const handler of handlers.get('session/event') ?? []) handler(session, event); };
  const toolResult = callId => ({ type: 'tool/result', data: { message: { role: 'tool', toolCallId: callId, source: { kind: 'tool', callId } } } });

  const output = await tools.get('modify').execute({ task: 'change a.txt' }, {
    agent, callId: 'call-a', signal: new AbortController().signal,
  });
  assert.match(output, /^success: true/);
  assert.match(output, /Batch: this change is merged with the sibling modify workers' changes before your next step/);
  // Queued with the batch: call-b has not been counted yet.
  assert.equal(await fs.readFile(path.join(repo, 'a.txt'), 'utf8'), 'one\n');

  // DSH records call-a's own result (a no-op: it already joined), then call-b's
  // refusal, which completes the batch.
  emit(toolResult('call-a'));
  assert.equal(await fs.readFile(path.join(repo, 'a.txt'), 'utf8'), 'one\n');
  emit(toolResult('call-b'));

  // The next model request waits for the apply before it is prepared.
  const [gate] = handlers.get('agent/request') ?? [];
  assert.equal(typeof gate, 'function');
  const config = await gate({ agent, turn: 1, step: 2, signal: new AbortController().signal }, async () => {
    assert.equal(await fs.readFile(path.join(repo, 'a.txt'), 'utf8'), 'two\n');
    return 'config';
  });
  assert.equal(config, 'config');
  await fs.rm(repo, { recursive: true, force: true });
});

test('two accepted siblings both land: the early joiner keeps its worktree until the merge', async () => {
  const repo = await fs.mkdtemp(path.join(os.tmpdir(), 'flare-two-siblings-'));
  await fs.writeFile(path.join(repo, 'a.txt'), 'one\n');
  await fs.writeFile(path.join(repo, 'b.txt'), 'one\n');
  const finishArgs = JSON.stringify({ success: true, summary: 'done', pins: [], image_pins: [] });
  let round = 0;
  const service = {
    client: {
      async *sessionTurn() {
        round += 1;
        // Worker A runs rounds 1–2 and edits a.txt; worker B runs rounds 3–4 and edits b.txt.
        const write = JSON.stringify({ path: round === 1 ? 'a.txt' : 'b.txt', content: 'two\n' });
        const [id, name, args] = round % 2 === 1 ? ['call-write', 'write', write] : ['call-finish', 'finish', finishArgs];
        yield { tool_call_delta: { call_index: 0, id, name, arguments_delta: args, completed: true, arguments_json: args } };
        yield { completed: { continuation: { continuation_id: `worker-cont-${round}` }, finish_reason: 'tool_calls', prompt_tokens: 10, reused_tokens: 5, output_tokens: 2 } };
      },
      async deleteContinuation() {},
    },
    adapter: {
      async capabilities() {
        return { strict_tools: true, speculative_grammar_delivery: true, supports_vision: false, max_model_len: 1000000 };
      },
    },
  };
  const tools = new Map();
  applyAgent({
    get: name => (name === 'flare' ? service : undefined),
    on() {},
    systemPrompt: { section() {} },
    tools: { register: tool => { tools.set(tool.name, tool); } },
  }, { systemPrompt: '', loadAgentsMd: false, progressUpdates: false, safetyEnabled: false, allowUnsafe: true, safetyThreshold: 0.9 });
  const modifyCall = (id, task) => ({ type: 'tool-call', id, name: 'modify', arguments: JSON.stringify({ task }) });
  const session = {
    id: 'sess-two',
    header: { cwd: repo },
    deriveMessages: () => [{
      role: 'assistant',
      content: [modifyCall('call-a', 'change a.txt'), modifyCall('call-b', 'change b.txt')],
      source: { replayState: { response: { continuationId: 'trunk-cont' } } },
    }],
  };
  const agent = { session, model: { current: () => ({}) } };
  const exec = callId => ({ agent, callId, signal: new AbortController().signal });

  // Concurrency one: A finishes and returns before B starts.
  const first = await tools.get('modify').execute({ task: 'change a.txt' }, exec('call-a'));
  assert.match(first, /^success: true/);
  const second = await tools.get('modify').execute({ task: 'change b.txt' }, exec('call-b'));
  assert.match(second, /^success: true/);
  assert.equal(await fs.readFile(path.join(repo, 'a.txt'), 'utf8'), 'two\n', 'the early joiner\'s change must survive');
  assert.equal(await fs.readFile(path.join(repo, 'b.txt'), 'utf8'), 'two\n');
  await fs.rm(repo, { recursive: true, force: true });
});
