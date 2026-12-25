import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { apply as applyAgent } from '../agent.js';
import { MAX_FORK_PROMPT_CHARS, SOFT_FORK_PROMPT_CHARS } from '../src/catalog.js';

/**
 * A minimal end-to-end harness for a main-thread worker tool (`scout`): one fake Flare
 * service whose client answers every worker turn with an immediate `finish`, so a prompt is
 * the only thing that decides what the call does.
 */
async function makeHarness(prefix) {
  const repo = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  await fs.writeFile(path.join(repo, 'a.txt'), 'one\n');
  const finishArgs = JSON.stringify({ success: true, summary: 'looked around', pins: [], image_pins: [] });
  const starts = [];
  const service = {
    client: {
      async *sessionTurn(start) {
        starts.push(start);
        yield {
          tool_call_delta: {
            call_index: 0, id: 'call-finish', name: 'finish',
            arguments_delta: finishArgs, completed: true, arguments_json: finishArgs,
          },
        };
        yield {
          completed: {
            continuation: { continuation_id: `worker-cont-${starts.length}` },
            finish_reason: 'tool_calls', prompt_tokens: 10, reused_tokens: 5, output_tokens: 2,
          },
        };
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
  const call = (id, name, text) => ({
    type: 'tool-call', id, name,
    arguments: JSON.stringify({ [name === 'modify' ? 'task' : 'question']: text }),
  });
  const session = {
    id: 'sess-cap',
    header: { cwd: repo },
    deriveMessages: () => [{
      role: 'assistant',
      content: [call('call-a', 'scout', 'where is the parser?')],
      source: { replayState: { response: { continuationId: 'trunk-cont' } } },
    }],
  };
  const agent = { session, model: { current: () => ({}) } };
  const exec = id => ({ agent, callId: id, signal: new AbortController().signal });
  return {
    repo, service, tools, handlers, agent, exec, starts,
    async cleanup() { await fs.rm(repo, { recursive: true, force: true }); },
  };
}

test('a prompt inside the soft limit runs with no reminder attached', async () => {
  assert.equal(SOFT_FORK_PROMPT_CHARS, 600);
  const harness = await makeHarness('flare-cap-soft-none-');
  try {
    for (const [label, length] of [['short', 20], ['at the soft limit', 600]]) {
      const question = `${'q'.repeat(length - 1)}?`.slice(0, length);
      assert.equal([...question].length, length, label);
      const before = harness.starts.length;
      const output = await harness.tools.get('scout').execute({ question }, harness.exec(`call-${length}`));
      assert.equal(harness.starts.length, before + 1, `${label}: the worker really ran`);
      assert.match(output, /^success: true/, label);
      assert.ok(!output.includes('[Note:'), `${label}: no soft reminder`);
    }
  } finally {
    await harness.cleanup();
  }
});

test('a 601-1200 code point prompt runs and carries the one-line soft reminder', async () => {
  const harness = await makeHarness('flare-cap-soft-note-');
  try {
    for (const [kind, param, length] of [
      ['scout', 'question', 601],
      ['scout', 'question', 1200],
      ['audit', 'question', 777],
    ]) {
      const text = `${kind}-${'w'.repeat(length - kind.length - 1)}`.slice(0, length);
      assert.equal([...text].length, length, `${kind} @${length}`);
      const before = harness.starts.length;
      const output = await harness.tools.get(kind).execute({ [param]: text }, harness.exec(`call-${kind}-${length}`));
      assert.equal(harness.starts.length, before + 1, `${kind} @${length}: the worker ran`);
      assert.match(output, /^success: true/, `${kind} @${length}: the worker's own result comes first`);
      assert.ok(
        output.endsWith(`\n\n[Note: ${kind} ${param} was ${length} chars (over the 600-char soft limit); aim for <=400 chars next time since specialists inherit your full conversation.]`),
        `${kind} @${length}: the soft reminder closes the result`,
      );
      // The reminder is one line and never echoes the brief itself.
      const note = output.slice(output.indexOf('\n\n[Note:'));
      assert.equal(note.includes('\n', 2), false, 'the reminder is a single line');
      assert.equal(note.includes(text), false, 'the reminder never echoes the prompt text');
    }
  } finally {
    await harness.cleanup();
  }
});

test('a prompt over the 1200 code point hard cap is rejected before any worker runs', async () => {
  assert.equal(MAX_FORK_PROMPT_CHARS, 1200);
  const harness = await makeHarness('flare-cap-hard-');
  try {
    for (const [label, kind, param, text, expected] of [
      [
        'ascii', 'scout', 'question', 'a'.repeat(1201),
        'scout question is 1201 chars (1 over the 1200-char hard limit; target <=400 chars); trim or split into smaller sequential calls.',
      ],
      [
        'overage', 'audit', 'question', 'b'.repeat(1250),
        'audit question is 1250 chars (50 over the 1200-char hard limit; target <=400 chars); trim or split into smaller sequential calls.',
      ],
      [
        'emoji', 'scout', 'question', '😀'.repeat(1201),
        'scout question is 1201 chars (1 over the 1200-char hard limit; target <=400 chars); trim or split into smaller sequential calls.',
      ],
    ]) {
      const before = harness.starts.length;
      await assert.rejects(
        harness.tools.get(kind).execute({ [param]: text }, harness.exec(`call-${label}`)),
        error => error.message === expected,
        `${label}: the exact hard-cap message`,
      );
      assert.equal(harness.starts.length, before, `${label}: no worker turn started`);
    }
    // A prompt at the hard cap itself still runs (with the soft reminder, since it is >600).
    const atCap = 'c'.repeat(1200);
    const output = await harness.tools.get('scout').execute({ question: atCap }, harness.exec('call-at-cap'));
    assert.match(output, /^success: true/);
    assert.ok(output.includes('[Note: scout question was 1200 chars (over the 600-char soft limit)'));
  } finally {
    await harness.cleanup();
  }
});
