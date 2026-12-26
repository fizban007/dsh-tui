import test from 'node:test';
import assert from 'node:assert/strict';
import { apply as applyFlare } from '../index.js';
import {
  FlareAdapter,
  answerConstraintFor,
  answerFormatInstruction,
  larkGrammarAllowsWhitespaceOnly,
  normalizeAnswerFormat,
} from '../src/adapter.js';
import { getTrunkLeaf } from '../src/state.js';

const STRICT_CAPS = {
  strict_tools: true,
  speculative_grammar_delivery: true,
  supports_vision: false,
  max_model_len: 1_048_576,
};

const PLAIN_CAPS = {
  strict_tools: false,
  speculative_grammar_delivery: false,
  supports_vision: false,
  max_model_len: 1_048_576,
};

/**
 * An adapter over a scripted transport: every StartTurn and every createContinuation
 * request is recorded, and turn `n` replays `turns[n]`.
 */
function formatAdapter(turns, capabilities = PLAIN_CAPS) {
  const adapter = new FlareAdapter({ get: () => undefined }, {
    provider: 'flare',
    baseURL: 'http://127.0.0.1:8001',
    apiKeyEnv: 'FLARE_API_KEY',
    timeoutMs: 120000,
    catalog: 'flare',
  });
  const real = adapter.client;
  const starts = [];
  const continuations = [];
  /** Continuation ids the adapter retired (best-effort deleteContinuation calls). */
  const deleted = [];
  adapter.client = {
    baseURL: 'http://127.0.0.1:8001',
    getCapabilities: async () => capabilities,
    createContinuation: async (request) => {
      continuations.push(request);
      return { continuation_id: 'root-1' };
    },
    deleteContinuation: async (id) => { deleted.push(id); },
    async *sessionTurn(start) {
      starts.push(start);
      for (const event of turns[starts.length - 1] ?? []) yield event;
    },
    close() {},
  };
  real.close();
  return { adapter, starts, continuations, deleted };
}

function textTurn(text, continuationId, { prompt = 10, reused = 0, output = 2 } = {}) {
  return [
    { text_delta: { text } },
    {
      completed: {
        prompt_tokens: prompt,
        reused_tokens: reused,
        output_tokens: output,
        finish_reason: 'stop',
        continuation: { continuation_id: continuationId },
      },
    },
  ];
}

async function collect(generator) {
  const chunks = [];
  for await (const chunk of generator) chunks.push(chunk);
  return chunks;
}

const BASE_INPUT = {
  provider: 'flare',
  model: 'local-model',
  sessionId: 'sess-af',
  system: 'SYS PROMPT',
  tools: [],
  messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }],
};

test('answer format helpers mirror flare-code AnswerFormat', () => {
  const schema = '{"type":"object"}';
  assert.equal(normalizeAnswerFormat({ kind: 'none' }).kind, 'none');
  assert.deepEqual(normalizeAnswerFormat({ kind: 'json_object' }), { kind: 'json_object' });
  assert.deepEqual(normalizeAnswerFormat({ kind: 'json_schema', schema }), { kind: 'json_schema', schema });
  assert.deepEqual(normalizeAnswerFormat({ kind: 'lark', grammar: 'g' }), { kind: 'lark', grammar: 'g' });
  assert.equal(normalizeAnswerFormat({ kind: 'json_schema', schema: '{oops' }), undefined);
  assert.equal(normalizeAnswerFormat({ kind: 'json_schema', schema: '[]' }), undefined);
  assert.equal(normalizeAnswerFormat({ kind: 'lark', grammar: '  ' }), undefined);
  assert.equal(normalizeAnswerFormat({ kind: 'yaml' }), undefined);
  assert.equal(normalizeAnswerFormat(null), undefined);
  assert.deepEqual(answerConstraintFor({ kind: 'json_object' }), { json_object: true });
  assert.equal(answerConstraintFor({ kind: 'none' }), undefined);
  assert.equal(answerFormatInstruction({ kind: 'none' }), undefined);
});

test('json_object: answer_constraint on StartTurn, [OUTPUT FORMAT] in the user delta, message 0 untouched', async () => {
  const { adapter, starts, continuations } = formatAdapter([textTurn('{"ok":true}', 'cont-1')]);
  adapter.setAnswerFormat('sess-af', { kind: 'json_object' });
  const chunks = await collect(adapter.generate({ ...BASE_INPUT }));

  // Message 0 (system) is byte-identical to the undecorated prompt: the KV prefix cache holds.
  assert.deepEqual(continuations[0].messages[0], { role: 'ROLE_SYSTEM', parts: [{ text: 'SYS PROMPT' }] });
  assert.equal(JSON.stringify(continuations[0]).includes('[OUTPUT FORMAT]'), false);

  // The constraint rides StartTurn; the instruction rides the user delta.
  assert.deepEqual(starts[0].answer_constraint, { json_object: true });
  assert.equal(starts[0].continue_final_message, '');
  assert.equal(starts[0].delta_messages.length, 1);
  assert.equal(starts[0].delta_messages[0].role, 'ROLE_USER');
  assert.equal(
    starts[0].delta_messages[0].parts[0].text,
    'hello\n\n[OUTPUT FORMAT] After all tool calls complete, respond ONLY with a valid JSON object (no Markdown fences or surrounding prose).',
  );
  // The answer itself still streams back normally.
  assert.equal(chunks.filter(chunk => chunk.type === 'text-delta').map(chunk => chunk.text).join(''), '{"ok":true}');
  adapter.close();
});

test('json_schema: the exact schema travels in answer_constraint and the user delta', async () => {
  const schema = '{"type":"object","properties":{"answer":{"type":"string"}},"required":["answer"]}';
  const { adapter, starts } = formatAdapter([textTurn('{"answer":"x"}', 'cont-1')]);
  adapter.setAnswerFormat('sess-af', { kind: 'json_schema', schema });
  await collect(adapter.generate({ ...BASE_INPUT }));
  assert.deepEqual(starts[0].answer_constraint, { json_schema: schema });
  const instruction = starts[0].delta_messages[0].parts[0].text;
  assert.match(instruction, /\[OUTPUT FORMAT\] After all tool calls complete, respond ONLY with a JSON value matching this exact JSON Schema/);
  assert.ok(instruction.includes(schema));
  adapter.close();
});

test('lark without strict tools: the grammar constraint is attached directly', async () => {
  const grammar = 'start: "{" "ok" ":" boolean "}"\n';
  const { adapter, starts } = formatAdapter([textTurn('{"ok":true}', 'cont-1')], PLAIN_CAPS);
  adapter.setAnswerFormat('sess-af', { kind: 'lark', grammar });
  await collect(adapter.generate({ ...BASE_INPUT }));
  assert.equal(starts.length, 1);
  assert.deepEqual(starts[0].answer_constraint, { lark: grammar });
  assert.equal(starts[0].continue_final_message, '');
  assert.match(starts[0].delta_messages[0].parts[0].text, /\[OUTPUT FORMAT\] After all tool calls complete, your final answer must match this exact Lark grammar:/);
  assert.ok(starts[0].delta_messages[0].parts[0].text.includes(grammar));
  adapter.close();
});

test('lark with strict tools defers the grammar to one tools-disabled finalization turn', async () => {
  const grammar = 'start: "{" "ok" ":" boolean "}"\n';
  const first = [
    ...textTurn('unconstrained draft', 'cont-1', { prompt: 10, reused: 0, output: 5 }),
  ];
  const second = [...textTurn('{"ok":true}', 'cont-2', { prompt: 12, reused: 4, output: 3 })];
  const { adapter, starts } = formatAdapter([first, second], STRICT_CAPS);
  adapter.setAnswerFormat('sess-af', { kind: 'lark', grammar });
  const chunks = await collect(adapter.generate({ ...BASE_INPUT }));

  // Two StartTurns: the unconstrained tool-capable turn, then the constrained finalization.
  assert.equal(starts.length, 2);
  assert.equal('answer_constraint' in starts[0], false);
  assert.equal(starts[0].delta_messages[0].parts[0].text, 'hello', 'no instruction while the Lark answer is deferred');
  // `tools: []` is an empty offer, so the first turn allows no tool at all (review F14).
  assert.deepEqual(starts[0].tool_choice, {
    mode: 'TOOL_CHOICE_ALLOWED', allowed_tools: [], require_tool_call: false,
  });

  const finalization = starts[1];
  assert.equal(finalization.parent_continuation_id, 'cont-1');
  assert.deepEqual(finalization.delta_messages, [
    { role: 'ROLE_USER', parts: [{ text: answerFormatInstruction({ kind: 'lark', grammar }) }] },
  ]);
  assert.deepEqual(finalization.answer_constraint, { lark: grammar });
  assert.deepEqual(finalization.tool_choice, {
    mode: 'TOOL_CHOICE_ALLOWED', allowed_tools: [], require_tool_call: false,
  });
  assert.equal(finalization.require_exact_prefix, false);
  assert.equal(finalization.continue_final_message, '');
  assert.equal(finalization.parallel_tool_calls, false);

  // Only the constrained answer is surfaced; the unconstrained draft is dropped.
  assert.equal(chunks.filter(chunk => chunk.type === 'text-delta').map(chunk => chunk.text).join(''), '{"ok":true}');
  const finish = chunks.find(chunk => chunk.type === 'finish');
  assert.equal(finish.replayState.response.continuationId, 'cont-2');
  // Usage spans both turns: the finalization's prompt and both turns' output tokens.
  const usage = chunks.find(chunk => chunk.type === 'usage').usage;
  assert.equal(usage.inputTokens, 8);
  assert.equal(usage.cacheReadTokens, 4);
  assert.equal(usage.outputTokens, 8);
  adapter.close();
});

test('maxTokens rides both the primary and the deferred-lark finalization StartTurns (v0.6.4 L05)', async () => {
  const grammar = 'start: "{" "ok" ":" boolean "}"\n';
  const { adapter, starts } = formatAdapter([
    textTurn('unconstrained draft', 'cont-1'),
    textTurn('{"ok":true}', 'cont-2'),
  ], STRICT_CAPS);
  adapter.setAnswerFormat('sess-af', { kind: 'lark', grammar });
  await collect(adapter.generate({ ...BASE_INPUT, maxTokens: 8192 }));
  assert.equal(starts.length, 2, 'primary turn plus constrained finalization');
  assert.equal(starts[0].max_output_tokens, 8192);
  assert.equal(starts[1].max_output_tokens, 8192);
  adapter.close();
});

test('a truncated unconstrained draft is not finalized: its max-tokens finish surfaces (kahawai audit M1)', async () => {
  const grammar = 'start: "{" "ok" ":" boolean "}"\n';
  for (const rawFinish of ['length', 'max_tokens']) {
    const draft = textTurn('unconstrained draft', 'cont-1', { prompt: 10, reused: 0, output: 900 });
    const completed = draft[draft.length - 1].completed;
    completed.finish_reason = rawFinish;
    const finalization = textTurn('{"ok":true}', 'cont-2', { prompt: 12, reused: 4, output: 3 });
    const { adapter, starts, deleted } = formatAdapter([draft, finalization], STRICT_CAPS);
    adapter.setAnswerFormat('sess-af', { kind: 'lark', grammar });
    const chunks = await collect(adapter.generate({ ...BASE_INPUT }));

    // The constrained finalization never runs, so its clean `stop` cannot mask the truncation.
    assert.equal(starts.length, 1, `${rawFinish}: the draft is not finalized`);
    assert.equal('answer_constraint' in starts[0], false, `${rawFinish}: the draft stays unconstrained`);
    const finish = chunks.find(chunk => chunk.type === 'finish');
    assert.equal(finish.reason.kind, 'max-tokens', `${rawFinish}: the truncated finish surfaces`);
    assert.equal(finish.replayState.response.continuationId, 'cont-1');
    assert.equal(
      chunks.filter(chunk => chunk.type === 'text-delta').map(chunk => chunk.text).join(''),
      'unconstrained draft',
      `${rawFinish}: the draft text is what the caller sees`,
    );
    assert.deepEqual(deleted, [], `${rawFinish}: no continuation is retired when nothing was replaced`);
    adapter.close();
  }
});

test('deferred lark retires the draft continuation once the finalization mints its replacement (kahawai audit M1)', async () => {
  const grammar = 'start: "ok"\n';
  const draft = textTurn('draft answer', 'cont-draft', { prompt: 10, reused: 0, output: 5 });
  const finalization = textTurn('"ok"', 'cont-final', { prompt: 12, reused: 4, output: 3 });
  const { adapter, starts, deleted } = formatAdapter([draft, finalization], STRICT_CAPS);
  adapter.setAnswerFormat('sess-af', { kind: 'lark', grammar });
  const chunks = await collect(adapter.generate({ ...BASE_INPUT }));

  assert.equal(starts.length, 2);
  // The intermediate continuation the unconstrained draft ran on is superseded and retired;
  // the trunk parent it forked from (`root-1`) is left alone.
  assert.deepEqual(deleted, ['cont-draft']);
  const finish = chunks.find(chunk => chunk.type === 'finish');
  assert.equal(finish.replayState.response.continuationId, 'cont-final');
  adapter.close();
});

test('normalizeAnswerFormat enforces the 256 KiB UTF-8 ceiling on schema and grammar (kahawai audit M4)', () => {
  const limit = 256 * 1024;
  const oversized = 'g'.repeat(limit + 1);
  assert.equal(normalizeAnswerFormat({ kind: 'lark', grammar: oversized }), undefined);
  const oversizedSchema = `{"type":"object","description":"${'s'.repeat(limit)}"}`
  assert.equal(normalizeAnswerFormat({ kind: 'json_schema', schema: oversizedSchema }), undefined);
  // A multi-byte grammar is measured in UTF-8 bytes, not code units.
  assert.equal(normalizeAnswerFormat({ kind: 'lark', grammar: 'é'.repeat(limit / 2 + 1) }), undefined);
  // Exactly at the ceiling is still accepted.
  const exact = 'g'.repeat(limit);
  assert.deepEqual(normalizeAnswerFormat({ kind: 'lark', grammar: exact }), { kind: 'lark', grammar: exact });
  assert.deepEqual(normalizeAnswerFormat({ kind: 'lark', grammar: 'start: "ok"' }), { kind: 'lark', grammar: 'start: "ok"' });
});

test('deferred lark keeps tool-calling rounds unconstrained and emits their tool calls', async () => {
  const grammar = 'start: "ok"\n';
  const toolTurn = [
    {
      tool_call_delta: {
        call_index: 0, id: 'call-1', name: 'scout', arguments_delta: '{}', completed: true, arguments_json: '{}',
      },
    },
    {
      completed: {
        prompt_tokens: 10, reused_tokens: 0, output_tokens: 4,
        finish_reason: 'tool_calls', continuation: { continuation_id: 'cont-tool' },
      },
    },
  ];
  const { adapter, starts } = formatAdapter([toolTurn], STRICT_CAPS);
  adapter.setAnswerFormat('sess-af', { kind: 'lark', grammar });
  const chunks = await collect(adapter.generate({ ...BASE_INPUT }));
  assert.equal(starts.length, 1, 'a tool-calling round is not finalized');
  assert.equal('answer_constraint' in starts[0], false);
  assert.ok(chunks.some(chunk => chunk.type === 'block-end' && chunk.block.type === 'tool-call'));
  adapter.close();
});

test('continue_final_message stays suppressed while an answer format is active, loop break included', async () => {
  const repeated = 'Let me check the same file again and again before editing it. ';
  const looped = [
    ...Array.from({ length: 8 }, () => ({ text_delta: { text: repeated } })),
    {
      completed: {
        prompt_tokens: 10, reused_tokens: 0, output_tokens: 10,
        finish_reason: 'stop', continuation: { continuation_id: 'cont-loop' },
      },
    },
  ];
  const clean = textTurn('{"ok":true}', 'cont-clean', { prompt: 20, reused: 10, output: 2 });
  const { adapter, starts } = formatAdapter([looped, clean], STRICT_CAPS);
  adapter.setAnswerFormat('sess-af', { kind: 'json_object' });
  const chunks = await collect(adapter.generate({ ...BASE_INPUT }));
  assert.equal(starts.length, 2);
  for (const start of starts) {
    assert.equal(start.continue_final_message, '', 'continue_final_message is suppressed under a format');
    assert.deepEqual(start.answer_constraint, { json_object: true });
  }
  const recovery = starts[1].delta_messages.at(-1);
  assert.equal(recovery.role, 'ROLE_USER');
  assert.match(recovery.parts[0].text, /repetition loop/);
  assert.equal(chunks.filter(chunk => chunk.type === 'text-delta').map(chunk => chunk.text).join(''), '{"ok":true}');
  adapter.close();
});

test('clearing the format (clearAnswerFormat or kind none) restores unconstrained turns', async () => {
  // Cold turn first, then a formatted turn, then the cleared turn: all in one adapter.
  const cold = textTurn('plain answer', 'cont-cold');
  const formatted = textTurn('{"ok":true}', 'cont-formatted');
  const cleared = textTurn('plain again', 'cont-cleared');
  // (The third turn answers the post-clear generate below.)
  const { adapter, starts } = formatAdapter([cold, formatted, cleared], PLAIN_CAPS);
  assert.equal(adapter.answerFormat('sess-af'), undefined);
  // Cold turn: no constraint, no instruction.
  await collect(adapter.generate({ ...BASE_INPUT }));
  assert.equal('answer_constraint' in starts[0], false);
  assert.equal('continue_final_message' in starts[0], false);
  assert.equal(starts[0].delta_messages[0].parts[0].text, 'hello');

  // A set format applies, and clearAnswerFormat removes it again.
  adapter.setAnswerFormat('sess-af', { kind: 'json_object' });
  await collect(adapter.generate({ ...BASE_INPUT }));
  assert.deepEqual(starts[1].answer_constraint, { json_object: true });
  adapter.clearAnswerFormat('sess-af');
  assert.equal(adapter.answerFormat('sess-af'), undefined);
  await collect(adapter.generate({ ...BASE_INPUT }));
  assert.equal('answer_constraint' in starts[2], false);
  assert.equal(starts[2].delta_messages[0].parts[0].text, 'hello');

  // `{ kind: 'none' }` is the wire form of the same clear.
  adapter.setAnswerFormat('sess-af', { kind: 'lark', grammar: 'start: "ok"' });
  adapter.setAnswerFormat('sess-af', { kind: 'none' });
  assert.equal(adapter.answerFormat('sess-af'), undefined);
  adapter.close();
});

test('an anchored tool-result delta carries no instruction (the user turn already did)', async () => {
  const toolTurn = [
    {
      tool_call_delta: {
        call_index: 0, id: 'call-1', name: 'scout', arguments_delta: '{}', completed: true, arguments_json: '{}',
      },
    },
    {
      completed: {
        prompt_tokens: 10, reused_tokens: 0, output_tokens: 5,
        finish_reason: 'tool_calls', continuation: { continuation_id: 'cont-anchor' },
      },
    },
  ];
  const final = textTurn('{"ok":true}', 'cont-next', { prompt: 20, reused: 10, output: 2 });
  const { adapter, starts } = formatAdapter([toolTurn, final], PLAIN_CAPS);
  adapter.setAnswerFormat('sess-af', { kind: 'json_object' });

  // Turn 1: the user message is decorated and the tool call replays with its state.
  let replayState;
  const blocks = [];
  for await (const chunk of adapter.generate({ ...BASE_INPUT })) {
    if (chunk.type === 'block-end') blocks.push(chunk.block);
    if (chunk.type === 'finish') replayState = chunk.replayState;
  }
  assert.match(starts[0].delta_messages[0].parts[0].text, /\[OUTPUT FORMAT\]/);
  assert.equal(blocks[0].type, 'tool-call');

  // Turn 2: the delta holds only the tool result; no second instruction is injected.
  const history = [
    { role: 'system', content: [{ type: 'text', text: 'SYS PROMPT' }], source: { kind: 'system-prompt' } },
    { role: 'user', content: [{ type: 'text', text: 'hello' }] },
    { role: 'assistant', content: blocks, source: { kind: 'model', replayState } },
    { role: 'tool', toolCallId: 'call-1', content: [{ type: 'text', text: 'scout report' }] },
  ];
  await collect(adapter.generate({ ...BASE_INPUT, system: undefined, messages: history }));
  assert.equal(starts[1].parent_continuation_id, 'cont-anchor');
  assert.equal(starts[1].delta_messages.length, 1);
  assert.equal(JSON.stringify(starts[1].delta_messages).includes('[OUTPUT FORMAT]'), false);
  assert.deepEqual(starts[1].answer_constraint, { json_object: true });
  adapter.close();
});

test('answer format applies only to the persistent trunk, never to auxiliary purpose calls (v0.6.4 M09)', async () => {
  const schema = '{"type":"object","properties":{"answer":{"type":"string"}},"required":["answer"]}';
  const { adapter, starts } = formatAdapter([
    textTurn('compaction prose handoff', 'cont-compact'),
    textTurn('{"answer":"x"}', 'cont-trunk'),
  ], PLAIN_CAPS);
  adapter.setAnswerFormat('sess-af', { kind: 'json_schema', schema });

  // An auxiliary compaction call reads the session history but must summarize in prose: a
  // schema constraint here makes the summarizer answer with schema JSON instead of a handoff.
  const compactChunks = await collect(adapter.generate({ ...BASE_INPUT, purpose: 'compaction' }));
  assert.equal(starts.length, 1);
  assert.equal('answer_constraint' in starts[0], false, 'compaction carries no answer_constraint');
  assert.equal(starts[0].delta_messages[0].parts[0].text, 'hello', 'no [OUTPUT FORMAT] instruction on compaction');
  assert.equal(JSON.stringify(starts[0]).includes('[OUTPUT FORMAT]'), false);
  assert.equal(compactChunks.find(chunk => chunk.type === 'finish').replayState, undefined,
    'an auxiliary call never becomes the trunk anchor');
  assert.equal(compactChunks.filter(chunk => chunk.type === 'text-delta').map(chunk => chunk.text).join(''),
    'compaction prose handoff');

  // The persistent trunk turn on the same session still carries the constraint and instruction.
  await collect(adapter.generate({ ...BASE_INPUT }));
  assert.equal(starts.length, 2);
  assert.deepEqual(starts[1].answer_constraint, { json_schema: schema });
  assert.match(starts[1].delta_messages[0].parts[0].text, /\[OUTPUT FORMAT\]/);
  adapter.close();
});

/** A single completed turn carrying an arbitrary wire `finish_reason` and continuation id. */
function finishTurn(events, rawFinish, continuationId, usage = { prompt: 12, reused: 4, output: 3 }) {
  return [
    ...events,
    {
      completed: {
        prompt_tokens: usage.prompt,
        reused_tokens: usage.reused,
        output_tokens: usage.output,
        finish_reason: rawFinish,
        continuation: { continuation_id: continuationId },
      },
    },
  ];
}

/** An unconstrained draft turn with an explicit continuation payload (or none at all). */
function draftTurn(continuation, rawFinish = 'stop') {
  return [
    { text_delta: { text: 'unconstrained draft' } },
    {
      completed: {
        prompt_tokens: 10,
        reused_tokens: 0,
        output_tokens: 5,
        finish_reason: rawFinish,
        ...(continuation === undefined ? {} : { continuation }),
      },
    },
  ];
}

const LARK_GRAMMAR = 'start: "ok"\n';

test('deferred lark requires a nonempty draft continuation id and never falls back to the trunk parent (v0.6.4 M10)', async () => {
  for (const continuation of [undefined, { continuation_id: '' }, { continuation_id: '   ' }]) {
    const { adapter, starts, deleted } = formatAdapter([
      draftTurn(continuation),
      textTurn('"ok"', 'cont-final-m10'),
    ], STRICT_CAPS);
    adapter.setAnswerFormat('sess-m10', { kind: 'lark', grammar: LARK_GRAMMAR });

    await assert.rejects(
      collect(adapter.generate({ ...BASE_INPUT, sessionId: 'sess-m10' })),
      (error) => {
        assert.equal(error.code, 'DEFERRED_LARK_MISSING_CONTINUATION');
        assert.match(error.message, /draft continuation id/);
        return true;
      },
      `continuation ${JSON.stringify(continuation)} must fail closed`,
    );
    assert.equal(starts.length, 1, 'no second StartTurn is issued against the trunk parent');
    assert.equal(starts[0].parent_continuation_id, 'root-1');
    assert.equal('answer_constraint' in starts[0], false, 'the draft itself stays unconstrained');
    assert.deepEqual(deleted, [], 'nothing is retired when the draft cannot be finalized');
    adapter.close();
  }
});

test('a reasoning-only constrained finalization fails closed with EMPTY_CONSTRAINED_ANSWER and leaves the draft intact (v0.6.4 M11)', async () => {
  const { adapter, starts, deleted } = formatAdapter([
    draftTurn({ continuation_id: 'cont-draft-m11a' }),
    finishTurn([{ reasoning_delta: { text: 'thinking only' } }], 'stop', 'cont-final-m11a'),
  ], STRICT_CAPS);
  adapter.setAnswerFormat('sess-m11-empty', { kind: 'lark', grammar: LARK_GRAMMAR });

  const emitted = [];
  await assert.rejects(
    (async () => {
      for await (const chunk of adapter.generate({ ...BASE_INPUT, sessionId: 'sess-m11-empty' })) emitted.push(chunk);
    })(),
    (error) => {
      assert.equal(error.code, 'EMPTY_CONSTRAINED_ANSWER');
      assert.match(error.message, /no answer text/);
      return true;
    },
  );
  assert.equal(starts.length, 2, 'the constrained finalization did run');
  assert.deepEqual(starts[1].answer_constraint, { lark: LARK_GRAMMAR });
  assert.equal(emitted.filter(chunk => chunk.type === 'text-delta').length, 0, 'no text was surfaced');
  assert.equal(emitted.filter(chunk => chunk.type === 'usage' || chunk.type === 'finish').length, 0,
    'no usage or finish chunk was emitted for the rejected answer');
  assert.deepEqual(deleted, [], 'the draft continuation is NOT retired on a rejected finalization');
  assert.equal(getTrunkLeaf('sess-m11-empty'), undefined, 'no trunk leaf is recorded for a rejected finalization');
  adapter.close();
});

test('a constrained finalization that returns tool calls fails closed with CONSTRAINED_TOOL_CALL (v0.6.4 M11)', async () => {
  const toolCall = {
    tool_call_delta: {
      call_index: 0, id: 'call-1', name: 'write_file', arguments_delta: '{"path":"a"}', completed: true, arguments_json: '{"path":"a"}',
    },
  };
  for (const rawFinish of ['tool_calls', 'stop']) {
    const { adapter, starts, deleted } = formatAdapter([
      draftTurn({ continuation_id: 'cont-draft-m11b' }),
      finishTurn([toolCall], rawFinish, 'cont-final-m11b'),
    ], STRICT_CAPS);
    adapter.setAnswerFormat('sess-m11-call', { kind: 'lark', grammar: LARK_GRAMMAR });

    const emitted = [];
    await assert.rejects(
      (async () => {
        for await (const chunk of adapter.generate({ ...BASE_INPUT, sessionId: 'sess-m11-call' })) emitted.push(chunk);
      })(),
      (error) => {
        assert.equal(error.code, 'CONSTRAINED_TOOL_CALL', `${rawFinish}: unexpected tool calls are rejected`);
        assert.match(error.message, /unexpected tool calls/);
        return true;
      },
    );
    assert.equal(starts.length, 2);
    assert.equal(emitted.filter(chunk => chunk.type === 'tool-call-delta' || chunk.type === 'block-end').length, 0,
      `${rawFinish}: zero tool-call chunks are emitted`);
    assert.deepEqual(deleted, [], `${rawFinish}: the draft continuation is NOT retired`);
    assert.equal(getTrunkLeaf('sess-m11-call'), undefined, `${rawFinish}: no trunk leaf is recorded`);
    adapter.close();
  }
});

test('a constrained finalization preserves max-tokens, aborted and error finishes (v0.6.4 M11/M12)', async () => {
  const cases = [
    { raw: 'length', kind: 'max-tokens', retires: true },
    { raw: 'cancelled', kind: 'aborted', retires: false },
    { raw: 'error', kind: 'error', retires: false },
  ];
  for (const { raw, kind, retires } of cases) {
    const sessionId = `sess-m11-finish-${raw}`;
    const draftId = `cont-draft-finish-${raw}`;
    const finalId = `cont-final-finish-${raw}`;
    const { adapter, starts, deleted } = formatAdapter([
      draftTurn({ continuation_id: draftId }),
      finishTurn([{ text_delta: { text: 'partial constrained' } }], raw, finalId),
    ], STRICT_CAPS);
    adapter.setAnswerFormat(sessionId, { kind: 'lark', grammar: LARK_GRAMMAR });

    const chunks = await collect(adapter.generate({ ...BASE_INPUT, sessionId }));
    assert.equal(starts.length, 2, `${raw}: the constrained finalization ran`);
    const finish = chunks.find(chunk => chunk.type === 'finish');
    assert.equal(finish.reason.kind, kind, `${raw}: the finalization's finish reason is preserved`);
    assert.equal(
      chunks.filter(chunk => chunk.type === 'text-delta').map(chunk => chunk.text).join(''),
      'partial constrained',
      `${raw}: the constrained text is what the caller sees`,
    );
    assert.deepEqual(deleted, retires ? [draftId] : [], `${raw}: draft retirement`);
    assert.equal(getTrunkLeaf(sessionId), retires ? finalId : undefined, `${raw}: trunk leaf`);
    assert.equal(finish.replayState === undefined, !retires, `${raw}: replay state only for reusable finishes`);
    adapter.close();
  }
});

test('deferred lark skips finalization when the draft itself finished error, cancelled or truncated (v0.6.4 M10/M12)', async () => {
  const cases = [
    { raw: 'error', kind: 'error' },
    { raw: 'cancelled', kind: 'aborted' },
    { raw: 'max_output_tokens', kind: 'max-tokens' },
  ];
  for (const { raw, kind } of cases) {
    const sessionId = `sess-m10-draft-${raw}`;
    const { adapter, starts, deleted } = formatAdapter([
      draftTurn({ continuation_id: `cont-draft-${raw}` }, raw),
      textTurn('"ok"', `cont-final-${raw}`),
    ], STRICT_CAPS);
    adapter.setAnswerFormat(sessionId, { kind: 'lark', grammar: LARK_GRAMMAR });

    const chunks = await collect(adapter.generate({ ...BASE_INPUT, sessionId }));
    assert.equal(starts.length, 1, `${raw}: the draft is not finalized`);
    assert.equal('answer_constraint' in starts[0], false, `${raw}: the draft stays unconstrained`);
    assert.equal(chunks.find(chunk => chunk.type === 'finish').reason.kind, kind, `${raw}: the draft finish surfaces`);
    assert.deepEqual(deleted, [], `${raw}: nothing is retired`);
    adapter.close();
  }
});

test('the flare service exposes setAnswerFormat, answerFormat and clearAnswerFormat', () => {
  const provided = {};
  const ctx = {
    provide(name, value) { provided[name] = value; },
    effect(fn) { fn(); return () => {}; },
    llm: { registerAdapter: () => () => {} },
    get(name) { return name === 'flare' ? provided.flare : undefined; },
  };
  applyFlare(ctx, {
    provider: 'flare',
    baseURL: 'http://127.0.0.1:8001',
    apiKeyEnv: 'FLARE_API_KEY',
    timeoutMs: 1000,
    catalog: 'flare',
    followMaxConcurrency: false,
    retireTrunkOnSessionClose: false,
  });
  const service = provided.flare;
  try {
    assert.equal(service.answerFormat('sess-x'), undefined);
    assert.deepEqual(service.setAnswerFormat('sess-x', { kind: 'json_object' }), { kind: 'json_object' });
    assert.deepEqual(service.answerFormat('sess-x'), { kind: 'json_object' });
    assert.equal(service.adapter.answerFormat('sess-x').kind, 'json_object');
    // Other sessions are unaffected, and clearing drops only the named one.
    service.setAnswerFormat('sess-y', { kind: 'lark', grammar: 'start: "ok"' });
    service.clearAnswerFormat('sess-x');
    assert.equal(service.answerFormat('sess-x'), undefined);
    assert.deepEqual(service.answerFormat('sess-y'), { kind: 'lark', grammar: 'start: "ok"' });
    assert.throws(() => service.setAnswerFormat('sess-z', { kind: 'bogus' }), /format must be a valid answer format/);
  } finally {
    service.adapter.close();
  }
});

test('deferred lark rejects a draft that reuses the trunk parent as its continuation (v0.6.5 N16)', async () => {
  // The server echoes the parent the draft forked from (`root-1`) instead of minting a new
  // leaf: finalizing on it would run the constrained turn against the pre-draft trunk, which
  // holds neither the user prompt delta nor the draft answer.
  const { adapter, starts, deleted } = formatAdapter([
    draftTurn({ continuation_id: 'root-1' }),
    textTurn('"ok"', 'cont-final-n16'),
  ], STRICT_CAPS);
  adapter.setAnswerFormat('sess-n16', { kind: 'lark', grammar: LARK_GRAMMAR });

  await assert.rejects(
    collect(adapter.generate({ ...BASE_INPUT, sessionId: 'sess-n16' })),
    (error) => {
      assert.equal(error.code, 'DEFERRED_LARK_REUSED_PARENT');
      assert.match(error.message, /trunk parent/);
      return true;
    },
  );
  assert.equal(starts.length, 1, 'no second StartTurn is issued against the trunk parent');
  assert.equal(starts[0].parent_continuation_id, 'root-1');
  assert.equal('answer_constraint' in starts[0], false, 'the draft itself stays unconstrained');
  assert.deepEqual(deleted, [], 'nothing is retired when the draft leaf is the trunk parent');
  assert.equal(getTrunkLeaf('sess-n16'), undefined, 'no trunk leaf is recorded');
  adapter.close();
});

test('larkGrammarAllowsWhitespaceOnly reads only the start rule (v0.6.5 N30)', () => {
  assert.equal(larkGrammarAllowsWhitespaceOnly('start: "ok"'), false);
  assert.equal(larkGrammarAllowsWhitespaceOnly('start: "ok"\n'), false);
  assert.equal(larkGrammarAllowsWhitespaceOnly('start: "ok" | "yes"'), false);
  // One blank alternative is enough: the grammar accepts blank output.
  assert.equal(larkGrammarAllowsWhitespaceOnly('start: "ok" | WS*'), true);
  assert.equal(larkGrammarAllowsWhitespaceOnly('start: "ok" | ""'), true);
  assert.equal(larkGrammarAllowsWhitespaceOnly('start: ""'), true);
  assert.equal(larkGrammarAllowsWhitespaceOnly('start: \'\''), true);
  assert.equal(larkGrammarAllowsWhitespaceOnly('start: WS*\nWS: /\\s+/'), true);
  // A bare whitespace rule name is already optional/repeated in its own definition.
  assert.equal(larkGrammarAllowsWhitespaceOnly('start: WS'), true);
  assert.equal(larkGrammarAllowsWhitespaceOnly('start: WS\nWS: /\\s*/'), true);
  assert.equal(larkGrammarAllowsWhitespaceOnly('start: TOKEN'), false);
  assert.equal(larkGrammarAllowsWhitespaceOnly('start: /\\s+/'), true);
  assert.equal(larkGrammarAllowsWhitespaceOnly('start: /(\\s+)/'), true);
  assert.equal(larkGrammarAllowsWhitespaceOnly('start: /([\\s]+)/'), true);
  assert.equal(larkGrammarAllowsWhitespaceOnly('start: /[\\s]*/'), true);
  // Bare letters are atoms, never whitespace escapes: `/fn/` and `/x+/` require tokens.
  assert.equal(larkGrammarAllowsWhitespaceOnly('start: /fn/'), false);
  assert.equal(larkGrammarAllowsWhitespaceOnly('start: /x+/'), false);
  assert.equal(larkGrammarAllowsWhitespaceOnly('start: /\\S+/'), false);
  assert.equal(larkGrammarAllowsWhitespaceOnly('start: /[^\\s]+/'), false);
  assert.equal(larkGrammarAllowsWhitespaceOnly('start: ""\nother: "ok"'), true);
  assert.equal(larkGrammarAllowsWhitespaceOnly('other: "ok"\n'), false);
  assert.equal(larkGrammarAllowsWhitespaceOnly(undefined), false);
  assert.equal(larkGrammarAllowsWhitespaceOnly('   '), false);
});

test('larkGrammarAllowsWhitespaceOnly requires real escapes and accepts blank alternatives (v0.6.5 review)', () => {
  // Repro 1: bare letters in a regex literal are tokens, not whitespace escapes.
  assert.equal(larkGrammarAllowsWhitespaceOnly('start: /fn/'), false);
  assert.equal(larkGrammarAllowsWhitespaceOnly('start: /ok/'), false);
  // Repro 2: a grouped whitespace regex is still whitespace-only.
  assert.equal(larkGrammarAllowsWhitespaceOnly('start: /(\\s+)/'), true);
  // Repro 3: one alternative that permits blank output is enough.
  assert.equal(larkGrammarAllowsWhitespaceOnly('start: "ok" | ""'), true);
  // Repro 4: a bare whitespace rule needs no repetition quantifier.
  assert.equal(larkGrammarAllowsWhitespaceOnly('start: WS'), true);
  // A negated class matches non-whitespace and must stay rejected.
  assert.equal(larkGrammarAllowsWhitespaceOnly('start: /[^\\s]/'), false);
});

test('larkGrammarAllowsWhitespaceOnly resolves whitespace literals, locals and imports (v0.6.6 A03/A04)', () => {
  // A03: quoted whitespace literals (space, tab, several spaces) allow blank output.
  assert.equal(larkGrammarAllowsWhitespaceOnly('start: " "'), true);
  assert.equal(larkGrammarAllowsWhitespaceOnly('start: "\\t"'), true);
  assert.equal(larkGrammarAllowsWhitespaceOnly("start: '   '"), true);
  assert.equal(larkGrammarAllowsWhitespaceOnly('start: "ok" | " "'), true);
  assert.equal(larkGrammarAllowsWhitespaceOnly('start: " " " "'), true);
  assert.equal(larkGrammarAllowsWhitespaceOnly('start: "ok" " "'), false);
  assert.equal(larkGrammarAllowsWhitespaceOnly('start: "ok" "y"'), false);
  // A03: a locally defined blank rule resolves through its own definition.
  assert.equal(larkGrammarAllowsWhitespaceOnly('start: BLANK\nBLANK: /[ ]+/'), true);
  assert.equal(larkGrammarAllowsWhitespaceOnly('start: BLANK+\nBLANK: " "'), true);
  assert.equal(larkGrammarAllowsWhitespaceOnly('start: (BLANK)\nBLANK: /\\s+/'), true);
  // A04: a local definition wins over a built-in whitespace name.
  assert.equal(larkGrammarAllowsWhitespaceOnly('start: WS\nWS: "ok"'), false);
  assert.equal(larkGrammarAllowsWhitespaceOnly('start: WS*\nWS: "ok"'), false);
  assert.equal(larkGrammarAllowsWhitespaceOnly('start: _NL\n_NL: "x"'), false);
  // A04: an imported whitespace terminal still allows blank output.
  assert.equal(larkGrammarAllowsWhitespaceOnly('start: WS\n%import common.WS'), true);
  assert.equal(larkGrammarAllowsWhitespaceOnly('start: SPACE\n%import common.WS -> SPACE'), true);
  assert.equal(larkGrammarAllowsWhitespaceOnly('start: WS\n%import common (WS, WS_INLINE)'), true);
  assert.equal(larkGrammarAllowsWhitespaceOnly('start: OTHER\n%import common (WS, WS_INLINE)'), false);
  assert.equal(larkGrammarAllowsWhitespaceOnly('start: INT\n%import common.INT'), false);
  // Cyclic rules fail closed instead of recursing forever.
  assert.equal(larkGrammarAllowsWhitespaceOnly('start: a\na: b\nb: a'), false);
  assert.equal(larkGrammarAllowsWhitespaceOnly('start: a\na: a'), false);
  assert.equal(larkGrammarAllowsWhitespaceOnly('start: a\na: " " | b\nb: a'), true);
  // Comments are stripped only outside strings and regexes.
  assert.equal(larkGrammarAllowsWhitespaceOnly('start: "#" # comment'), false);
  assert.equal(larkGrammarAllowsWhitespaceOnly('start: " " # comment'), true);
  assert.equal(larkGrammarAllowsWhitespaceOnly('start: /[#]/ # comment'), false);
});

test('deferred lark rejects a whitespace-only finalization when the grammar requires tokens (v0.6.5 N30)', async () => {
  const { adapter, starts, deleted } = formatAdapter([
    draftTurn({ continuation_id: 'cont-draft-n30' }),
    finishTurn([{ text_delta: { text: '   ' } }], 'stop', 'cont-final-n30'),
  ], STRICT_CAPS);
  adapter.setAnswerFormat('sess-n30', { kind: 'lark', grammar: LARK_GRAMMAR });

  const emitted = [];
  await assert.rejects(
    (async () => {
      for await (const chunk of adapter.generate({ ...BASE_INPUT, sessionId: 'sess-n30' })) emitted.push(chunk);
    })(),
    (error) => {
      assert.equal(error.code, 'EMPTY_CONSTRAINED_ANSWER');
      assert.match(error.message, /no answer text/);
      return true;
    },
  );
  assert.equal(starts.length, 2, 'the constrained finalization did run');
  assert.equal(emitted.filter(chunk => chunk.type === 'text-delta').length, 0, 'the blanks were not surfaced');
  assert.deepEqual(deleted, [], 'the draft continuation is NOT retired');
  assert.equal(getTrunkLeaf('sess-n30'), undefined, 'no trunk leaf is recorded');
  adapter.close();
});

test('deferred lark accepts a whitespace-only finalization when the grammar explicitly allows blank output (v0.6.5 N30)', async () => {
  const grammars = ['start: /\\s+/\n', 'start: WS*\nWS: /\\s+/\n', 'start: ""\n'];
  for (const [index, grammar] of grammars.entries()) {
    const sessionId = `sess-n30-allow-${index}`;
    const { adapter, starts, deleted } = formatAdapter([
      draftTurn({ continuation_id: 'cont-draft-allow' }),
      finishTurn([{ text_delta: { text: '   ' } }], 'stop', 'cont-final-allow'),
    ], STRICT_CAPS);
    adapter.setAnswerFormat(sessionId, { kind: 'lark', grammar });

    const chunks = await collect(adapter.generate({ ...BASE_INPUT, sessionId }));
    assert.equal(starts.length, 2, `${grammar}: the finalization ran`);
    assert.equal(
      chunks.filter(chunk => chunk.type === 'text-delta').map(chunk => chunk.text).join(''),
      '   ',
      `${grammar}: the blank answer is surfaced`,
    );
    assert.deepEqual(deleted, ['cont-draft-allow'], `${grammar}: the draft is retired for the accepted answer`);
    adapter.close();
  }
});
