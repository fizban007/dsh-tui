import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { apply as applyAgent } from '../agent.js';
import { READ_ONLY_DISCARD_SUMMARY, READ_ONLY_TOOL_ERROR, runWorker } from '../src/worker.js';
import { clearSessionState, getTouchedFiles } from '../src/state.js';

const CAPABILITIES = {
  strict_tools: true,
  speculative_grammar_delivery: true,
  supports_vision: false,
  max_model_len: 1_000_000,
};

const FINISH = {
  id: 'call-finish',
  name: 'finish',
  args: { success: true, summary: 'done', pins: [], image_pins: [] },
};

async function makeRepo(prefix) {
  const repo = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), prefix)));
  execFileSync('git', ['init', '-q'], { cwd: repo, stdio: 'ignore' });
  for (const name of ['a.txt', 'b.txt', 'c.txt']) {
    await fs.writeFile(path.join(repo, name), 'one\n');
  }
  return repo;
}

/** A fake Flare service scripted by worker-round number. */
function serviceFor(buildStep) {
  const starts = [];
  const client = {
    async *sessionTurn(start) {
      starts.push(start);
      const step = buildStep(starts.length, start);
      if (step === undefined) throw new Error(`unexpected worker round ${starts.length}`);
      for (const [index, call] of (step.calls ?? []).entries()) {
        const args = typeof call.args === 'string' ? call.args : JSON.stringify(call.args ?? {});
        yield {
          tool_call_delta: {
            call_index: index,
            id: call.id ?? `call-${starts.length}-${index}`,
            name: call.name,
            arguments_delta: args,
            completed: true,
            arguments_json: args,
          },
        };
      }
      yield {
        completed: {
          continuation: { continuation_id: step.continuation ?? `worker-cont-${starts.length}` },
          finish_reason: 'tool_calls',
          prompt_tokens: 10,
          reused_tokens: 5,
          output_tokens: 2,
        },
      };
    },
    async deleteContinuation() {},
  };
  return {
    starts,
    service: {
      client,
      adapter: { async capabilities() { return CAPABILITIES; } },
    },
  };
}

/** Tool-result payloads the worker was handed on the request after round `index`. */
function toolOutcomes(starts, index) {
  return (starts[index]?.delta_messages ?? [])
    .flatMap(message => (message.parts ?? []).map(part => part.tool_result))
    .filter(Boolean);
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

function loadPlugin(service, policyState) {
  const tools = new Map();
  const handlers = new Map();
  const ctx = {
    get(name) {
      if (name === 'flare') return service;
      if (name === 'sandboxPolicy') return { resolve: () => ({ mode: policyState.mode }) };
      if (name === 'workingDirectory') return { get: () => policyState.repo };
      return undefined;
    },
    on(name, handler) {
      handlers.set(name, [...(handlers.get(name) ?? []), handler]);
    },
    systemPrompt: { section() {} },
    tools: { register(tool) { tools.set(tool.name, tool); } },
  };
  applyAgent(ctx, {
    systemPrompt: '',
    loadAgentsMd: false,
    progressUpdates: false,
    safetyEnabled: false,
    allowUnsafe: true,
    safetyThreshold: 0.9,
  });
  return { tools, handlers };
}

const execFor = (agent, callId) => ({ agent, callId, signal: new AbortController().signal });
const toolResultEvent = callId => ({
  type: 'tool/result',
  data: { message: { role: 'tool', toolCallId: callId, source: { kind: 'tool', callId } } },
});

test('a live isReadOnly callback refuses later modify mutations and discards the overlay on finish', async () => {
  const repo = await makeRepo('flare-live-readonly-');
  try {
    let readOnly = false;
    const { service, starts } = serviceFor((round) => {
      if (round === 1) {
        return { calls: [{ name: 'write', args: { path: 'a.txt', content: 'two\n' } }] };
      }
      if (round === 2) {
        // The session switches to read-only mid-worker, after the first write landed in the overlay.
        readOnly = true;
        return {
          calls: [
            { name: 'read', args: { path: 'b.txt' } },
            { name: 'write', args: { path: 'b.txt', content: 'two\n' } },
            { name: 'edit', args: { path: 'c.txt', target: 'one', replacement: 'two' } },
            { name: 'shell', args: { command: 'touch marker.txt' } },
          ],
        };
      }
      return { calls: [FINISH] };
    });
    const summaries = [];
    const result = await runWorker({
      service,
      kind: 'modify',
      assignment: 'change the files',
      allTurnCalls: [{ id: 'call-modify', name: 'modify', arguments: '{}', continuationId: 'trunk-cont' }],
      activeCallId: 'call-modify',
      repoRoot: repo,
      signal: new AbortController().signal,
      isReadOnly: () => readOnly,
      onSummary: meta => { summaries.push(meta); },
    });

    assert.match(result, /^success: false/);
    assert.match(result, /read-only/);
    assert.match(result, /discarded/);
    assert.ok(result.includes(READ_ONLY_DISCARD_SUMMARY));

    // Round 2's mutating calls were refused; read stayed available.
    const outcomes = toolOutcomes(starts, 2);
    const byName = new Map(outcomes.map(outcome => [outcome.name, outcome]));
    assert.equal(byName.get('read')?.is_error, false);
    assert.match(String(byName.get('read')?.content), /L1: one/);
    for (const name of ['write', 'edit', 'shell']) {
      const outcome = byName.get(name);
      assert.equal(outcome?.is_error, true, `${name} must be refused while read-only`);
      assert.equal(outcome?.content, READ_ONLY_TOOL_ERROR);
    }

    // The overlay was discarded: the repository is completely untouched.
    for (const name of ['a.txt', 'b.txt', 'c.txt']) {
      assert.equal(await fs.readFile(path.join(repo, name), 'utf8'), 'one\n');
    }
    await assert.rejects(fs.stat(path.join(repo, 'marker.txt')), { code: 'ENOENT' });
    assert.equal(summaries.length, 1);
    assert.equal(summaries[0].outcome, 'failed');
    assert.match(summaries[0].reason, /read-only/);
  } finally {
    await fs.rm(repo, { recursive: true, force: true });
  }
});

test('agent.js passes a live isReadOnly callback to a single modify worker and discards read-only results', async () => {
  const repo = await makeRepo('flare-agent-live-readonly-');
  try {
    const policyState = { mode: 'workspace-write', repo };
    let finishWorker;
    const { service, starts } = serviceFor((round) => {
      if (round === 1) {
        return { calls: [{ name: 'write', args: { path: 'a.txt', content: 'two\n' } }] };
      }
      if (round === 2) {
        policyState.mode = 'read-only';
        return { calls: [{ name: 'write', args: { path: 'b.txt', content: 'two\n' } }] };
      }
      finishWorker = true;
      return { calls: [FINISH] };
    });
    const { tools } = loadPlugin(service, policyState);
    const session = sessionFor(repo, 'sess-agent-live-ro', [{ id: 'call-a', args: { task: 'change a.txt' } }]);
    const agent = { session, model: { current: () => ({}) } };

    const output = await tools.get('modify').execute({ task: 'change a.txt' }, execFor(agent, 'call-a'));
    assert.match(output, /^success: false/);
    assert.match(output, /read-only/);
    assert.match(output, /discarded/);
    assert.equal(finishWorker, true);
    const round2 = toolOutcomes(starts, 2);
    assert.equal(round2[0]?.content, READ_ONLY_TOOL_ERROR);
    for (const name of ['a.txt', 'b.txt', 'c.txt']) {
      assert.equal(await fs.readFile(path.join(repo, name), 'utf8'), 'one\n');
    }
    assert.deepEqual([...getTouchedFiles(session.id)], [], 'a read-only discard records no touched files');
    clearSessionState(session.id);
  } finally {
    await fs.rm(repo, { recursive: true, force: true });
  }
});

test('a queued modify sibling is discarded rather than applied after the session turns read-only (batch apply path)', async () => {
  const repo = await makeRepo('flare-batch-apply-readonly-');
  try {
    const policyState = { mode: 'workspace-write', repo };
    const { service } = serviceFor((round) => {
      if (round === 1) {
        return { calls: [{ name: 'write', args: { path: 'a.txt', content: 'two\n' } }] };
      }
      return { calls: [FINISH] };
    });
    const { tools, handlers } = loadPlugin(service, policyState);
    const session = sessionFor(repo, 'sess-batch-apply-ro', [
      { id: 'call-a', args: { task: 'change a.txt' } },
      { id: 'call-b', args: { task: 'change b.txt' } },
    ]);
    const agent = { session, model: { current: () => ({}) } };

    const queued = await tools.get('modify').execute({ task: 'change a.txt' }, execFor(agent, 'call-a'));
    assert.match(queued, /^success: true/);
    assert.match(queued, /Batch: this change is merged with the sibling modify workers' changes/);
    assert.equal(await fs.readFile(path.join(repo, 'a.txt'), 'utf8'), 'one\n');

    // The session turns read-only while the sibling batch is still waiting to settle.
    policyState.mode = 'read-only';
    for (const handler of handlers.get('session/event') ?? []) {
      handler(session, toolResultEvent('call-b'));
    }
    const [gate] = handlers.get('agent/request') ?? [];
    assert.equal(typeof gate, 'function');
    await gate({ agent, turn: 1, step: 2, signal: new AbortController().signal }, async () => 'config');
    assert.equal(await fs.readFile(path.join(repo, 'a.txt'), 'utf8'), 'one\n');
    assert.equal(await fs.readFile(path.join(repo, 'b.txt'), 'utf8'), 'one\n');
    assert.equal(await fs.readFile(path.join(repo, 'c.txt'), 'utf8'), 'one\n');
    assert.deepEqual([...getTouchedFiles(session.id)], [], 'a read-only batch apply records no touched files');
    clearSessionState(session.id);
  } finally {
    await fs.rm(repo, { recursive: true, force: true });
  }
});

test('queued parallel modify workspaces are discarded rather than merged after the session turns read-only (batch merge path)', async () => {
  const repo = await makeRepo('flare-batch-merge-readonly-');
  try {
    const policyState = { mode: 'workspace-write', repo };
    const { service } = serviceFor((round) => {
      if (round === 1) {
        return { calls: [{ name: 'write', args: { path: 'a.txt', content: 'two\n' } }] };
      }
      if (round === 2) return { calls: [FINISH] };
      if (round === 3) {
        return { calls: [{ name: 'write', args: { path: 'b.txt', content: 'two\n' } }] };
      }
      return { calls: [FINISH] };
    });
    const { tools, handlers } = loadPlugin(service, policyState);
    const session = sessionFor(repo, 'sess-batch-merge-ro', [
      { id: 'call-a', args: { task: 'change a.txt' } },
      { id: 'call-b', args: { task: 'change b.txt' } },
      { id: 'call-c', args: { task: 'change c.txt' } },
    ]);
    const agent = { session, model: { current: () => ({}) } };

    const first = await tools.get('modify').execute({ task: 'change a.txt' }, execFor(agent, 'call-a'));
    const second = await tools.get('modify').execute({ task: 'change b.txt' }, execFor(agent, 'call-b'));
    assert.match(first, /^success: true/);
    assert.match(second, /^success: true/);
    assert.match(first, /Batch: this change is merged with the sibling modify workers' changes/);
    assert.match(second, /Batch: this change is merged with the sibling modify workers' changes/);
    assert.equal(await fs.readFile(path.join(repo, 'a.txt'), 'utf8'), 'one\n');
    assert.equal(await fs.readFile(path.join(repo, 'b.txt'), 'utf8'), 'one\n');

    // The session turns read-only while both accepted workspaces wait for the third sibling.
    policyState.mode = 'read-only';
    for (const handler of handlers.get('session/event') ?? []) {
      handler(session, toolResultEvent('call-c'));
    }
    const [gate] = handlers.get('agent/request') ?? [];
    assert.equal(typeof gate, 'function');
    await gate({ agent, turn: 1, step: 2, signal: new AbortController().signal }, async () => 'config');
    for (const name of ['a.txt', 'b.txt', 'c.txt']) {
      assert.equal(await fs.readFile(path.join(repo, name), 'utf8'), 'one\n');
    }
    assert.deepEqual([...getTouchedFiles(session.id)], [], 'a read-only batch merge records no touched files');
    clearSessionState(session.id);
  } finally {
    await fs.rm(repo, { recursive: true, force: true });
  }
});

test('a single accepted modify worker records its touched files after the apply lands', async () => {
  const repo = await makeRepo('flare-touched-files-');
  const sessionId = 'sess-touched-files';
  clearSessionState(sessionId);
  try {
    const { service } = serviceFor((round) => {
      if (round === 1) {
        return { calls: [{ name: 'write', args: { path: 'a.txt', content: 'two\n' } }] };
      }
      return { calls: [FINISH] };
    });
    const result = await runWorker({
      service,
      kind: 'modify',
      assignment: 'change a.txt',
      allTurnCalls: [{ id: 'call-modify', name: 'modify', arguments: '{}', continuationId: 'trunk-cont' }],
      activeCallId: 'call-modify',
      repoRoot: repo,
      signal: new AbortController().signal,
      sessionId,
    });
    assert.match(result, /^success: true/);
    assert.deepEqual([...getTouchedFiles(sessionId)], ['a.txt']);
    assert.equal(await fs.readFile(path.join(repo, 'a.txt'), 'utf8'), 'two\n');
  } finally {
    clearSessionState(sessionId);
    await fs.rm(repo, { recursive: true, force: true });
  }
});
