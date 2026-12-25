import test from 'node:test';
import assert from 'node:assert/strict';
import { BasicCompactionEngine } from '@deepseek-ai/dsh-compaction-basic';
import { FlareCompactionEngine, basicSummaryRejectionReason, compactionRejectionReason, isContinuationUnavailableError } from '../compaction.js';
import { formatCompactionHandoff, parseCompactionPayload } from '../src/catalog.js';

test('isContinuationUnavailableError recognises grpc status codes and string forms', () => {
  // Numeric gRPC status: 5 = NOT_FOUND, 9 = FAILED_PRECONDITION.
  // String forms: the protocol's lowercase code and the uppercase enum name.
  for (const code of [5, 9, 'NOT_FOUND', 'FAILED_PRECONDITION', 'not_found', 'failed_precondition', 'Not_Found']) {
    assert.equal(isContinuationUnavailableError({ code }), true, `code ${String(code)} must fall back`);
  }
  for (const code of [14, 0, 3, 'unavailable', 'UNAVAILABLE', 'internal', 'internal_error', '', undefined, null]) {
    assert.equal(isContinuationUnavailableError({ code }), false, `code ${String(code)} must not fall back`);
  }
  assert.equal(isContinuationUnavailableError(undefined), false);
  assert.equal(isContinuationUnavailableError(null), false);
  assert.equal(isContinuationUnavailableError(new Error('boom')), false);
  assert.equal(isContinuationUnavailableError({ code: 5, message: 'gone' }), true);
});

test('isContinuationUnavailableError sees through a TRANSPORT wrapper (cause chain)', () => {
  // The shape `src/client.js` really produces for a failed gRPC call: the service error is
  // the `cause` of a TRANSPORT failure, so its numeric status is one link down.
  assert.equal(isContinuationUnavailableError({ code: 'TRANSPORT', cause: { code: 5 } }), true);
  assert.equal(isContinuationUnavailableError({ code: 'TRANSPORT', cause: { code: 9 } }), true);
  assert.equal(isContinuationUnavailableError({ code: 'TRANSPORT', cause: { code: 'NOT_FOUND' } }), true);
  assert.equal(isContinuationUnavailableError({ code: 'TRANSPORT', cause: { code: 'failed_precondition' } }), true);
  assert.equal(isContinuationUnavailableError({ code: 'TRANSPORT', cause: { code: 'Not_Found' } }), true);
  // A wrapper around a wrapper, and the `rebuildable` marker `client.js` sets for exactly
  // these two statuses.
  assert.equal(isContinuationUnavailableError({ code: 'TRANSPORT', cause: { code: 'TRANSPORT', cause: { code: 5 } } }), true);
  assert.equal(isContinuationUnavailableError({ code: 'TRANSPORT', cause: { code: 'TRANSPORT', rebuildable: true } }), true);
  assert.equal(isContinuationUnavailableError({ code: 'TRANSPORT', rebuildable: true }), true);
  // Any other wrapped status stays a failure, and a `cause` cycle must not spin.
  assert.equal(isContinuationUnavailableError({ code: 'TRANSPORT', cause: { code: 14 } }), false);
  assert.equal(isContinuationUnavailableError({ code: 'TRANSPORT', cause: { code: 13, message: 'internal' } }), false);
  assert.equal(isContinuationUnavailableError({ code: 'TRANSPORT', cause: { code: 14 }, rebuildable: false }), false);
  const cyclic = { code: 'TRANSPORT' };
  cyclic.cause = cyclic;
  assert.equal(isContinuationUnavailableError(cyclic), false);
});

/**
 * An engine instance wired to a fake Flare provider whose compaction stream answers with a
 * single `error` event carrying `code`, which is exactly how the adapter relays a server
 * refusal (`event.error.code`).
 */
function engineFor(code) {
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
              max_model_len: 100000,
            };
          },
        },
        client: {
          async *sessionTurn() {
            yield { error: { code, message: 'continuation is gone' } };
          },
          async deleteContinuation() {},
        },
      };
    },
  };
  engine.config = { maxTokens: 512 };
  return engine;
}

const AGENT = {
  session: {
    id: 'session-compaction-fallback-test',
    deriveMessages: () => [{
      role: 'assistant',
      source: { replayState: { response: { continuationId: 'parent-cont' } } },
    }],
  },
  model: { current: () => undefined },
};

test('compaction falls back to basic summarize when the continuation is unavailable', async () => {
  const original = BasicCompactionEngine.prototype.summarize;
  const basic = { summary: [{ type: 'text', text: 'basic fallback summary' }] };
  BasicCompactionEngine.prototype.summarize = async function fallback() { return basic; };
  try {
    for (const code of [5, 9, 'NOT_FOUND', 'FAILED_PRECONDITION', 'not_found', 'failed_precondition']) {
      const result = await engineFor(code).summarize({}, AGENT, undefined);
      assert.deepEqual(result, basic, `code ${String(code)} falls back to basic compaction`);
    }
    // Any other failure is the caller's to see: it must not be silently swapped for a
    // basic summary that would hide a real outage.
    await assert.rejects(() => engineFor(14).summarize({}, AGENT, undefined), /Flare compaction failed \(14\)/);
    await assert.rejects(() => engineFor('unavailable').summarize({}, AGENT, undefined), /Flare compaction failed \(unavailable\)/);
  } finally {
    BasicCompactionEngine.prototype.summarize = original;
  }
});

/**
 * An engine whose compaction stream itself rejects with `error` — what `client.js` produces
 * when a gRPC call fails: `{ code: 'TRANSPORT', cause: { code: <grpc status> } }`.
 */
function engineThrowing(error) {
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
              max_model_len: 100000,
            };
          },
        },
        client: {
          async *sessionTurn() {
            throw error;
          },
          async deleteContinuation() {},
        },
      };
    },
  };
  engine.config = { maxTokens: 512 };
  return engine;
}

test('compaction falls back when the transport wrapped the gRPC status in a cause', async () => {
  const original = BasicCompactionEngine.prototype.summarize;
  const basic = { summary: [{ type: 'text', text: 'basic fallback summary' }] };
  BasicCompactionEngine.prototype.summarize = async function fallback() { return basic; };
  try {
    // `client.js` `transportError` wraps a gRPC failure in a TRANSPORT `LlmError` whose
    // `cause` is the service error: 5 = NOT_FOUND, 9 = FAILED_PRECONDITION.
    for (const cause of [{ code: 5 }, { code: 9 }]) {
      const error = Object.assign(new Error('ContinuationService/Session failed: gone'), {
        code: 'TRANSPORT',
        cause,
      });
      const result = await engineThrowing(error).summarize({}, AGENT, undefined);
      assert.deepEqual(result, basic, `wrapped status ${String(cause.code)} falls back to basic compaction`);
    }
    // A different wrapped status is still the caller's to see.
    const other = Object.assign(new Error('ContinuationService/Session failed: unavailable'), {
      code: 'TRANSPORT',
      cause: { code: 14 },
    });
    await assert.rejects(() => engineThrowing(other).summarize({}, AGENT, undefined), /failed: unavailable/);
  } finally {
    BasicCompactionEngine.prototype.summarize = original;
  }
});

/**
 * An engine whose compaction stream yields `events` and records every `start` request it was
 * handed, so a test can inspect the delta messages and generation budget the Flare
 * continuation is asked for.
 */
function engineWithEvents(starts, events, config = { maxTokens: 512 }) {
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
              max_model_len: 100000,
            };
          },
        },
        client: {
          async *sessionTurn(start) {
            starts.push(start);
            for (const event of events) yield event;
          },
          async deleteContinuation() {},
        },
      };
    },
  };
  engine.config = config;
  return engine;
}

/** The required handoff JSON a healthy compaction answer carries. */
const VALID_HANDOFF = JSON.stringify({
  goal: 'ship feature',
  completed_edits: ['edited a'],
  open_issues: ['test it'],
  touched_files: [],
});

/** The three messages a selected compaction span normally holds. */
const SPAN_USER = { role: 'user', content: [{ type: 'text', text: 'fix the parser' }] };
const SPAN_ASSISTANT = {
  role: 'assistant',
  content: [{ type: 'tool-call', id: 'call-scout', name: 'scout', arguments: '{"question":"where"}' }],
  source: { replayState: { response: { continuationId: 'parent-cont' } } },
};
const SPAN_TOOL = {
  role: 'tool',
  toolCallId: 'call-scout',
  content: [{ type: 'text', text: 'DISTINCTIVE_TOOL_RESULT_XYZ: parser at src/a.ts:12' }],
};

test('the compaction delta carries the span tail that follows the assistant continuation (F12)', async () => {
  const starts = [];
  const engine = engineWithEvents(starts, [
    { text_delta: { text: VALID_HANDOFF } },
    { completed: { continuation: { continuation_id: 'compaction-cont' }, finish_reason: 'stop' } },
  ]);
  const result = await engine.summarize({ messages: [SPAN_USER, SPAN_ASSISTANT, SPAN_TOOL] }, AGENT, undefined);

  assert.equal(starts.length, 1, 'the Flare continuation ran once');
  const delta = starts[0].delta_messages;
  // The tool result the assistant's `scout` call produced is NOT in the parent prefix: it
  // must ride in the delta, before the summary prompt, or the checkpoint would replace a
  // message the server was never shown.
  assert.equal(delta.length, 2, 'the tool result plus the summary prompt');
  const toolMessage = delta[0];
  assert.equal(toolMessage.role, 'ROLE_TOOL');
  const toolResult = toolMessage.parts[0].tool_result;
  assert.equal(toolResult.id, 'call-scout');
  assert.equal(toolResult.name, 'scout', 'the tool name comes from the preceding tool-call block');
  assert.match(toolResult.content, /DISTINCTIVE_TOOL_RESULT_XYZ/);
  // The summary prompt stays the last message of the request.
  assert.equal(delta[1].role, 'ROLE_USER');
  assert.match(delta[1].parts[0].text, /\[OUTPUT FORMAT\]/);
  // And the response is the schema-shaped handoff.
  assert.match(result.summary[0].text, /Goal: ship feature/);
});

test('a span that cannot be aligned with the continuation uses the basic compaction path (F12)', async () => {
  const original = BasicCompactionEngine.prototype.summarize;
  const basic = { summary: [{ type: 'text', text: 'basic fallback summary' }] };
  let basicCalls = 0;
  BasicCompactionEngine.prototype.summarize = async function fallback() {
    basicCalls += 1;
    return basic;
  };
  try {
    // No assistant anchor inside the span (the user message and tool result only): the
    // continuation's prefix does not correspond to the selected region.
    const noAnchorStarts = [];
    const noAnchor = engineWithEvents(noAnchorStarts, [
      { completed: { continuation: { continuation_id: 'compaction-cont' }, finish_reason: 'stop' } },
    ]);
    assert.deepEqual(await noAnchor.summarize({ messages: [SPAN_USER, SPAN_TOOL] }, AGENT, undefined), basic);
    assert.equal(noAnchorStarts.length, 0, 'no Flare continuation request is opened for an unaligned span');

    // A newer assistant turn with a different continuation stands between the anchor and the
    // span tail: the prefix is not this span either.
    const mismatchStarts = [];
    const mismatch = engineWithEvents(mismatchStarts, [
      { completed: { continuation: { continuation_id: 'compaction-cont' }, finish_reason: 'stop' } },
    ]);
    const otherAssistant = {
      role: 'assistant',
      content: [{ type: 'text', text: 'another turn' }],
      source: { replayState: { response: { continuationId: 'different-cont' } } },
    };
    assert.deepEqual(
      await mismatch.summarize({ messages: [SPAN_USER, SPAN_ASSISTANT, SPAN_TOOL, otherAssistant] }, AGENT, undefined),
      basic,
    );
    assert.equal(mismatchStarts.length, 0);
    assert.equal(basicCalls, 2);
  } finally {
    BasicCompactionEngine.prototype.summarize = original;
  }
});

test('compaction sends the configured maxTokens as max_output_tokens (F17)', async () => {
  const events = [
    { text_delta: { text: VALID_HANDOFF } },
    { completed: { continuation: { continuation_id: 'compaction-cont' }, finish_reason: 'stop' } },
  ];
  // A nondefault budget reaches the wire request verbatim.
  const starts = [];
  const engine = engineWithEvents(starts, events, { maxTokens: 4096 });
  await engine.summarize({}, AGENT, undefined);
  assert.equal(starts.length, 1);
  assert.equal(starts[0].max_output_tokens, 4096);

  // The profile's own budget rides the same way, beside the continuation id it belongs to.
  const profileStarts = [];
  const profileEngine = engineWithEvents(profileStarts, events, { maxTokens: 8192 });
  await profileEngine.summarize({}, AGENT, undefined);
  assert.equal(profileStarts[0].max_output_tokens, 8192);
  assert.equal(profileStarts[0].parent_continuation_id, 'parent-cont');
});

test('a truncated, empty or schema-violating compaction answer falls back to basic compaction (F13)', async () => {
  const original = BasicCompactionEngine.prototype.summarize;
  const basic = { summary: [{ type: 'text', text: 'basic fallback summary' }] };
  let basicCalls = 0;
  BasicCompactionEngine.prototype.summarize = async function fallback() {
    basicCalls += 1;
    return basic;
  };
  try {
    const cases = [
      {
        name: 'finish_reason=length with no text',
        events: [{ completed: { continuation: { continuation_id: 'c1' }, finish_reason: 'length' } }],
        reason: /finish_reason/,
      },
      {
        name: 'max_tokens truncation with a partial answer',
        events: [
          { text_delta: { text: '{"goal":"ship' } },
          { completed: { continuation: { continuation_id: 'c1' }, finish_reason: 'max_tokens' } },
        ],
        reason: /finish_reason/,
      },
      {
        name: 'stop with empty output',
        events: [{ completed: { continuation: { continuation_id: 'c1' }, finish_reason: 'stop' } }],
        reason: /empty/,
      },
      {
        name: 'stop with prose instead of the handoff JSON',
        events: [
          { text_delta: { text: 'here is a summary of the work' } },
          { completed: { continuation: { continuation_id: 'c1' }, finish_reason: 'stop' } },
        ],
        reason: /required handoff schema/,
      },
      {
        name: 'stop with JSON missing touched_files',
        events: [
          { text_delta: { text: JSON.stringify({ goal: 'g', completed_edits: [], open_issues: [] }) } },
          { completed: { continuation: { continuation_id: 'c1' }, finish_reason: 'stop' } },
        ],
        reason: /required handoff schema/,
      },
      {
        // re-audit H12: every key present, every value blank — used to replace 5k tokens of
        // live history with `Compacted session context:\nGoal: \n`.
        name: 'stop with a blank goal and empty lists',
        events: [
          { text_delta: { text: '{"goal":" ","completed_edits":[],"open_issues":[],"touched_files":[]}' } },
          { completed: { continuation: { continuation_id: 'c1' }, finish_reason: 'stop' } },
        ],
        reason: /required handoff schema/,
      },
      {
        name: 'stop with non-string completed_edits items',
        events: [
          { text_delta: { text: JSON.stringify({ goal: 'g', completed_edits: [{ text: 'edited a' }, null, '  '], open_issues: [], touched_files: [] }) } },
          { completed: { continuation: { continuation_id: 'c1' }, finish_reason: 'stop' } },
        ],
        reason: /required handoff schema/,
      },
      {
        name: 'stop with a null open_issues item',
        events: [
          { text_delta: { text: JSON.stringify({ goal: 'g', completed_edits: [], open_issues: [null], touched_files: [] }) } },
          { completed: { continuation: { continuation_id: 'c1' }, finish_reason: 'stop' } },
        ],
        reason: /required handoff schema/,
      },
      {
        name: 'stop with a touched_files item missing its note',
        events: [
          { text_delta: { text: JSON.stringify({ goal: 'g', completed_edits: [], open_issues: [], touched_files: [{ path: 'src/a.ts' }] }) } },
          { completed: { continuation: { continuation_id: 'c1' }, finish_reason: 'stop' } },
        ],
        reason: /required handoff schema/,
      },
      {
        name: 'stop with a touched_files item whose path the session never touched',
        events: [
          { text_delta: { text: JSON.stringify({ goal: 'g', completed_edits: [], open_issues: [], touched_files: [{ path: 'hallucinated.ts', note: 'cited' }] }) } },
          { completed: { continuation: { continuation_id: 'c1' }, finish_reason: 'stop' } },
        ],
        reason: /required handoff schema/,
      },
      {
        // Round-3 R20: the schema closes both object levels with `additionalProperties:
        // false`, so an extra top-level key is a schema violation and not a payload whose
        // `remaining_steps` is silently dropped by the formatter.
        name: 'stop with an extra top-level key outside the schema',
        events: [
          { text_delta: { text: JSON.stringify({ goal: 'g', completed_edits: [], open_issues: [], touched_files: [], remaining_steps: ['UNIQUE_INFO'] }) } },
          { completed: { continuation: { continuation_id: 'c1' }, finish_reason: 'stop' } },
        ],
        reason: /required handoff schema/,
      },
      {
        name: 'stop with an extra key inside a touched_files item',
        events: [
          { text_delta: { text: JSON.stringify({ goal: 'g', completed_edits: [], open_issues: [], touched_files: [{ path: 'src/a.ts', note: 'n', UNIQUE_INFO: 'x' }] }) } },
          { completed: { continuation: { continuation_id: 'c1' }, finish_reason: 'stop' } },
        ],
        reason: /required handoff schema/,
      },
    ];
    for (const entry of cases) {
      const starts = [];
      const engine = engineWithEvents(starts, entry.events);
      const result = await engine.summarize({}, AGENT, undefined);
      assert.deepEqual(result, basic, `${entry.name} falls back to the basic path`);
      assert.equal(starts.length, 1, `${entry.name} still asked the Flare continuation first`);
      // The rejection reason names what was wrong with the answer. The touched-file set is
      // passed as the engine passes it — this session touched no files, so any citation is
      // ungrounded (re-audit H12).
      const completed = entry.events.at(-1).completed;
      const text = entry.events.find(event => event.text_delta)?.text_delta?.text ?? '';
      assert.match(compactionRejectionReason(completed, text, new Set()) ?? '', entry.reason, entry.name);
    }
    assert.equal(basicCalls, cases.length, 'every rejected answer is summarized by the basic path');

    // Control: a complete, schema-shaped answer with a completed finish reason is used as-is.
    const goodStarts = [];
    const good = engineWithEvents(goodStarts, [
      { text_delta: { text: VALID_HANDOFF } },
      { completed: { continuation: { continuation_id: 'c1' }, finish_reason: 'stop' } },
    ]);
    const handoff = await good.summarize({}, AGENT, undefined);
    assert.match(handoff.summary[0].text, /Goal: ship feature/);
    assert.equal(basicCalls, cases.length, 'a valid answer never reaches the basic path');
    assert.equal(compactionRejectionReason({ finish_reason: 'stop' }, VALID_HANDOFF), undefined);
  } finally {
    BasicCompactionEngine.prototype.summarize = original;
  }
});

test('a compaction handoff must carry nested content, not just the schema keys (H12)', () => {
  // The re-audit's repro: every required key present, every value blank. It used to be
  // accepted and persisted as `Compacted session context:\nGoal: \n` over live history.
  const blank = '{"goal":" ","completed_edits":[],"open_issues":[],"touched_files":[]}';
  assert.equal(parseCompactionPayload(blank), undefined);
  assert.equal(formatCompactionHandoff(blank, new Set()), `Compacted session context:\n${blank}`);

  const valid = (overrides = {}) => JSON.stringify({
    goal: 'ship feature',
    completed_edits: ['edited a'],
    open_issues: ['test it'],
    touched_files: [],
    ...overrides,
  });
  assert.notEqual(parseCompactionPayload(valid()), undefined);

  // Nested list items must be non-blank strings: `String(item)` used to print
  // `[object Object]` and `null` straight into the handoff.
  for (const bad of [
    { completed_edits: [{ text: 'edited a' }] },
    { completed_edits: [null] },
    { completed_edits: [7] },
    { completed_edits: [''] },
    { completed_edits: ['   '] },
    { open_issues: [{ issue: 'x' }] },
    { open_issues: ['\t'] },
    { open_issues: [null] },
    { goal: '   ' },
    { goal: 42 },
  ]) {
    assert.equal(parseCompactionPayload(valid(bad)), undefined, `rejects ${JSON.stringify(bad)}`);
    assert.match(formatCompactionHandoff(valid(bad), new Set()), /^Compacted session context:\n\{/);
  }

  // touched_files: objects with a non-blank path and note, and only paths the session touched.
  const touched = [{ path: 'src/a.ts', note: 'parser fix' }];
  assert.notEqual(parseCompactionPayload(valid({ touched_files: touched })), undefined);
  assert.notEqual(parseCompactionPayload(valid({ touched_files: touched }), new Set(['src/a.ts'])), undefined);
  assert.notEqual(parseCompactionPayload(valid({ touched_files: [] }), new Set(['src/a.ts'])), undefined);
  for (const bad of [
    [{ path: 'src/a.ts' }],
    [{ path: 'src/a.ts', note: '   ' }],
    [{ path: '  ', note: 'note' }],
    [{ path: 'src/a.ts', note: 42 }],
    [null],
    ['src/a.ts'],
    [7],
  ]) {
    assert.equal(parseCompactionPayload(valid({ touched_files: bad })), undefined, `rejects ${JSON.stringify(bad)}`);
  }
  // A citation the session never touched is a schema violation (the schema's `enum`).
  const hallucinated = [{ path: 'fake.ts', note: 'hallucinated' }];
  assert.equal(parseCompactionPayload(valid({ touched_files: hallucinated }), new Set(['src/a.ts'])), undefined);
  assert.match(
    formatCompactionHandoff(valid({ touched_files: hallucinated }), new Set(['src/a.ts'])),
    /^Compacted session context:\n\{/,
  );

  // A valid, grounded answer formats cleanly with no `[object Object]` residue.
  const handoff = formatCompactionHandoff(valid({ touched_files: touched }), new Set(['src/a.ts']));
  assert.match(handoff, /Goal: ship feature/);
  assert.match(handoff, /Completed edits:\n- edited a/);
  assert.match(handoff, /Open issues:\n- test it/);
  assert.match(handoff, /Touched files:\n- src\/a\.ts: parser fix/);
  assert.doesNotMatch(handoff, /object Object/);
});

test('basicSummaryRejectionReason rejects unusable basic output and keeps prose (R09)', () => {
  const result = text => ({ summary: [{ type: 'text', text }], provider: 'basic', model: 'basic-model' });
  // The handoff JSON the Flare path already rejected, echoed by the basic model.
  assert.match(
    basicSummaryRejectionReason(result('{"goal":" ","completed_edits":[],"open_issues":[],"touched_files":[]}')) ?? '',
    /not a valid handoff payload/,
  );
  // An extra schema key is just as invalid on this side (Round-3 R20).
  assert.match(
    basicSummaryRejectionReason(result(JSON.stringify({ goal: 'g', completed_edits: [], open_issues: [], touched_files: [], remaining_steps: ['x'] }))) ?? '',
    /not a valid handoff payload/,
  );
  // Fenced JSON counts as an attempt at the handoff too.
  assert.match(basicSummaryRejectionReason(result('```json\n{"goal":" "}\n```')) ?? '', /not a valid handoff payload/);
  // Nothing at all, no text block, or the formatter's empty shell.
  assert.match(basicSummaryRejectionReason(result('   \n\t  ')) ?? '', /the summary was empty/);
  assert.match(basicSummaryRejectionReason({ summary: [] }) ?? '', /the summary was empty/);
  assert.match(basicSummaryRejectionReason({ summary: [{ type: 'image', attachment: {} }] }) ?? '', /the summary was empty/);
  assert.match(
    basicSummaryRejectionReason(result('Compacted session context:\nGoal: \n')) ?? '',
    /the summary carried only handoff boilerplate/,
  );
  assert.match(
    basicSummaryRejectionReason(result('Compacted session context:\nGoal: \nCompleted edits:\n- ')) ?? '',
    /the summary carried only handoff boilerplate/,
  );
  // Valid basic prose, and an actual valid handoff, are both usable.
  assert.equal(basicSummaryRejectionReason(result('The parser was fixed and the tests pass.')), undefined);
  assert.equal(basicSummaryRejectionReason(result(VALID_HANDOFF)), undefined);
});

test('a rejected Flare answer is not persisted through the basic fallback either (R09)', async () => {
  const original = BasicCompactionEngine.prototype.summarize;
  const blankHandoff = '{"goal":" ","completed_edits":[],"open_issues":[],"touched_files":[]}';
  const basicResult = text => ({ summary: [{ type: 'text', text }], provider: 'basic', model: 'basic-model' });
  /** What the basic summarizer answers: the test sets it before each run. */
  let fallback = basicResult('basic fallback summary');
  let basicCalls = 0;
  BasicCompactionEngine.prototype.summarize = async function fallbackSummarize() {
    basicCalls += 1;
    return fallback;
  };
  try {
    // The exact repro: the Flare answer is the blank handoff JSON and the basic model echoes
    // the very same text. Without the check on the fallback's own result the transaction
    // persisted `Compacted session context:\nGoal: \n` over 5,118 tokens of live history.
    const rejectedFallback = [
      ['the blank handoff JSON itself', basicResult(blankHandoff), /not a valid handoff payload/],
      ['whitespace only', basicResult('   \n\t '), /the summary was empty/],
      ['no text block at all', { summary: [{ type: 'image', attachment: {} }], provider: 'basic', model: 'm' }, /the summary was empty/],
      ['the empty handoff shell', basicResult('Compacted session context:\nGoal: \n'), /only handoff boilerplate/],
      ['a rejected handoff with an extra key', basicResult(JSON.stringify({ goal: ' ', remaining_steps: ['x'] })), /not a valid handoff payload/],
    ];
    for (const [label, result, reason] of rejectedFallback) {
      fallback = result;
      const starts = [];
      const engine = engineWithEvents(starts, [
        { text_delta: { text: blankHandoff } },
        { completed: { continuation: { continuation_id: 'c1' }, finish_reason: 'stop' } },
      ]);
      await assert.rejects(
        () => engine.summarize({}, AGENT, undefined),
        (error) => {
          assert.match(String(error?.message), /basic summary rejected/, label);
          assert.match(String(error?.message), reason, label);
          return true;
        },
        `${label} fails the compaction transaction instead of persisting the basic answer`,
      );
      assert.equal(starts.length, 1, `${label} still asked the Flare continuation first`);
    }
    const beforePlain = basicCalls;

    // A service without Flare goes straight to the basic path, which is validated the same way.
    const noFlare = Object.create(FlareCompactionEngine.prototype);
    noFlare.ctx = { get: () => undefined };
    noFlare.config = { maxTokens: 512 };
    fallback = basicResult(blankHandoff);
    await assert.rejects(() => noFlare.summarize({}, AGENT, undefined), /basic summary rejected .*not a valid handoff payload/);
    assert.equal(basicCalls, beforePlain + 1);

    // Controls: valid basic prose and a valid handoff are returned as the persisted summary.
    fallback = basicResult('The parser was fixed; the suite is green.');
    const prose = await noFlare.summarize({}, AGENT, undefined);
    assert.equal(prose.summary[0].text, 'The parser was fixed; the suite is green.');
    fallback = basicResult(VALID_HANDOFF);
    const handoff = await engineWithEvents([], [
      { text_delta: { text: blankHandoff } },
      { completed: { continuation: { continuation_id: 'c1' }, finish_reason: 'stop' } },
    ]).summarize({}, AGENT, undefined);
    assert.equal(handoff.summary[0].text, VALID_HANDOFF, 'a valid basic handoff is kept verbatim');
  } finally {
    BasicCompactionEngine.prototype.summarize = original;
  }
});

test('a handoff with keys outside the schema is rejected, not silently dropped (R20)', () => {
  const valid = (overrides = {}) => JSON.stringify({
    goal: 'ship feature',
    completed_edits: ['edited a'],
    open_issues: ['test it'],
    touched_files: [],
    ...overrides,
  });
  // Both object levels are closed in the schema (`additionalProperties: false`), and the
  // formatter prints only the declared keys: accepting an extra key dropped what it carried.
  const extraTop = valid({ remaining_steps: ['UNIQUE_INFO'] });
  assert.equal(parseCompactionPayload(extraTop), undefined);
  assert.match(formatCompactionHandoff(extraTop, new Set()), /^Compacted session context:\n\{/);
  assert.match(formatCompactionHandoff(extraTop, new Set()), /UNIQUE_INFO/, 'the raw read keeps the information it carried');

  const extraItem = valid({ touched_files: [{ path: 'src/a.ts', note: 'n', UNIQUE_INFO: 'x' }] });
  assert.equal(parseCompactionPayload(extraItem), undefined);
  assert.equal(parseCompactionPayload(extraItem, new Set(['src/a.ts'])), undefined);

  // The declared key sets are accepted as before.
  assert.notEqual(parseCompactionPayload(valid()), undefined);
  assert.notEqual(parseCompactionPayload(valid({ touched_files: [{ path: 'src/a.ts', note: 'n' }] }), new Set(['src/a.ts'])), undefined);
  const formatted = formatCompactionHandoff(valid({ touched_files: [{ path: 'src/a.ts', note: 'n' }] }), new Set(['src/a.ts']));
  assert.match(formatted, /Goal: ship feature/);
  assert.match(formatted, /Touched files:\n- src\/a\.ts: n/);
});

test('basicSummaryRejectionReason normalises fences, labels and heading skeletons (T08)', () => {
  const result = text => ({ summary: [{ type: 'text', text }], provider: 'basic', model: 'basic-model' });
  const blank = '{"goal":" ","completed_edits":[],"open_issues":[],"touched_files":[]}';
  // Round-4 T08: the blank handoff wrapped in an UPPERCASE ```JSON fence, or behind the
  // formatter's own label, was read as prose and persisted over the live history.
  for (const [label, text] of [
    ['uppercase JSON fence', '```JSON\n' + blank + '\n```'],
    ['tilde fence with a JSON tag', '~~~JSON\n' + blank + '\n~~~'],
    ['Compacted session context label', 'Compacted session context:\n' + blank],
    ['labelled fenced answer', 'Compacted session context:\n```JSON\n' + blank + '\n```'],
    ['a JSON array', '[]'],
    ['a truncated object', '{"goal":"'],
    ['fenced json with a truncated body', '```JSON\n{"goal":"'],
    ['a json-tagged fence holding prose', '```JSON\nThe parser was fixed.\n```'],
  ]) {
    assert.match(basicSummaryRejectionReason(result(text)) ?? '', /not a valid handoff payload/, label);
  }
  // A heading-only Markdown skeleton says nothing even though every line carries text.
  const headingSkeleton = ['## Goal:', '## Completed edits:', '## Open issues:', '## Touched files:'].join('\n');
  assert.match(basicSummaryRejectionReason(result(headingSkeleton)) ?? '', /only handoff boilerplate/);
  assert.match(
    basicSummaryRejectionReason(result(['**Goal:**', '- **Completed edits:**', '_Open issues:_', '### Touched files:'].join('\n'))) ?? '',
    /only handoff boilerplate/,
  );
  assert.match(
    basicSummaryRejectionReason(result('Compacted session context:\n# Goal:\n# Open issues:')) ?? '',
    /only handoff boilerplate/,
  );
  // Wrapped but valid answers still pass: a fenced handoff, a labelled handoff, and real prose.
  assert.equal(basicSummaryRejectionReason(result('```JSON\n' + VALID_HANDOFF + '\n```')), undefined);
  assert.equal(basicSummaryRejectionReason(result('Compacted session context:\n' + VALID_HANDOFF)), undefined);
  assert.equal(basicSummaryRejectionReason(result('```\nThe parser was fixed and the tests pass.\n```')), undefined);
  assert.equal(basicSummaryRejectionReason(result('## Goal:\nThe parser was fixed and the tests pass.')), undefined);
  assert.equal(basicSummaryRejectionReason(result('- fixed the parser\n- suite is green')), undefined);
  // The shared fence stripping recognises the language tag in any case.
  assert.notEqual(parseCompactionPayload('```JSON\n' + VALID_HANDOFF + '\n```'), undefined);
  assert.equal(parseCompactionPayload('```JSON\n' + blank + '\n```'), undefined);
});

test('a wrapped blank answer fails both summarizers and keeps the active history (T08)', async () => {
  const original = BasicCompactionEngine.prototype.summarize;
  const blank = '{"goal":" ","completed_edits":[],"open_issues":[],"touched_files":[]}';
  const wrapped = '```JSON\n' + blank + '\n```';
  const basicResult = text => ({ summary: [{ type: 'text', text }], provider: 'basic', model: 'basic-model' });
  let fallback = basicResult('Compacted session context:\n' + wrapped);
  BasicCompactionEngine.prototype.summarize = async function fallbackSummarize() { return fallback; };
  try {
    // Both summarizers answer the blank handoff inside wrappers: an uppercase fence from the
    // Flare stream, the formatter's label from the basic model. Neither is a summary.
    const starts = [];
    await assert.rejects(
      () => engineWithEvents(starts, [
        { text_delta: { text: wrapped } },
        { completed: { continuation: { continuation_id: 'c1' }, finish_reason: 'stop' } },
      ]).summarize({}, AGENT, undefined),
      (error) => {
        assert.match(String(error?.message), /basic summary rejected/);
        assert.match(String(error?.message), /not a valid handoff payload/);
        return true;
      },
    );
    assert.equal(starts.length, 1, 'the Flare continuation was asked first');

    // A heading-only Markdown skeleton from the fallback is boilerplate too.
    fallback = basicResult('## Goal:\n## Completed edits:\n## Open issues:\n## Touched files:');
    await assert.rejects(
      () => engineWithEvents([], [
        { text_delta: { text: wrapped } },
        { completed: { continuation: { continuation_id: 'c1' }, finish_reason: 'stop' } },
      ]).summarize({}, AGENT, undefined),
      /basic summary rejected .*only handoff boilerplate/,
    );

    // The primary gate strips the same wrappers: a fence in any case around a valid handoff
    // passes, the fenced blank payload does not.
    assert.equal(compactionRejectionReason({ finish_reason: 'stop' }, '```JSON\n' + VALID_HANDOFF + '\n```'), undefined);
    assert.match(
      compactionRejectionReason({ finish_reason: 'stop' }, wrapped) ?? '',
      /does not match the required handoff schema/,
    );

    // Control: real prose from the fallback is kept verbatim.
    fallback = basicResult('The parser was fixed; the suite is green.');
    const prose = await engineWithEvents([], [
      { text_delta: { text: wrapped } },
      { completed: { continuation: { continuation_id: 'c1' }, finish_reason: 'stop' } },
    ]).summarize({}, AGENT, undefined);
    assert.equal(prose.summary[0].text, 'The parser was fixed; the suite is green.');
  } finally {
    BasicCompactionEngine.prototype.summarize = original;
  }
});

test('basicSummaryRejectionReason rejects colon-free headings, bare null, rules and prose-fenced JSON (U07)', () => {
  const result = text => ({ summary: [{ type: 'text', text }], provider: 'basic', model: 'basic-model' });
  const blank = '{"goal":" ","completed_edits":[],"open_issues":[],"touched_files":[]}';
  // The exact colon-free 4-heading skeleton the review reproduced: stripping `#` markers used
  // to leave `Goal` … as "content" because the label regex required a colon.
  for (const [label, text] of [
    ['colon-free Markdown headings', ['## Goal', '## Completed edits', '## Open issues', '## Touched files'].join('\n')],
    ['colon-free plain lines', ['Goal', 'Completed edits', 'Open issues', 'Touched files'].join('\n')],
    ['colon-free bold headings', ['**Goal**', '**Completed edits**', '**Open issues**', '**Touched files**'].join('\n')],
    ['colon-free under the formatter label', 'Compacted session context:\nGoal\nCompleted edits'],
    ['headings with horizontal rules', '## Goal\n---\n## Touched files\n---'],
  ]) {
    assert.match(basicSummaryRejectionReason(result(text)) ?? '', /only handoff boilerplate/, label);
  }
  // Empty JSON values are rejected wherever they appear (Round-5 U07).
  assert.match(basicSummaryRejectionReason(result('null')) ?? '', /not a valid handoff payload/);
  assert.match(basicSummaryRejectionReason(result('---')) ?? '', /only handoff boilerplate/);
  assert.match(
    basicSummaryRejectionReason(result(`Here is the summary:\n\`\`\`json\n${blank}\n\`\`\``)) ?? '',
    /not a valid handoff payload/,
    'a blank handoff fenced behind an introductory sentence is still the handoff',
  );
  assert.match(
    basicSummaryRejectionReason(result(`Here is the summary:\n\`\`\`JSON\n${blank}\n\`\`\``)) ?? '',
    /not a valid handoff payload/,
  );
  // A valid handoff behind prose still parses, and real prose with a heading is kept.
  const valid = JSON.stringify({ goal: 'ship feature', completed_edits: ['edited a'], open_issues: ['test it'], touched_files: [] });
  assert.equal(basicSummaryRejectionReason(result(`Here is the summary:\n\`\`\`json\n${valid}\n\`\`\``)), undefined);
  assert.equal(basicSummaryRejectionReason(result('## Goal:\nThe parser was fixed and the tests pass.')), undefined);
  assert.equal(basicSummaryRejectionReason(result('Goal: the parser was fixed\nOpen issues: none')), undefined);
});

test('a colon-free heading skeleton from the basic fallback fails the compaction transaction (U07)', async () => {
  const original = BasicCompactionEngine.prototype.summarize;
  const blank = '{"goal":" ","completed_edits":[],"open_issues":[],"touched_files":[]}';
  const basicResult = text => ({ summary: [{ type: 'text', text }], provider: 'basic', model: 'basic-model' });
  let fallback = basicResult(['## Goal', '## Completed edits', '## Open issues', '## Touched files'].join('\n'));
  BasicCompactionEngine.prototype.summarize = async function fallbackSummarize() { return fallback; };
  try {
    // The primary answer is the blank handoff, the fallback its colon-free heading skeleton:
    // neither is a summary, so the transaction fails and the active history stays intact.
    await assert.rejects(
      () => engineWithEvents([], [
        { text_delta: { text: blank } },
        { completed: { continuation: { continuation_id: 'c1' }, finish_reason: 'stop' } },
      ]).summarize({}, AGENT, undefined),
      (error) => {
        assert.match(String(error?.message), /basic summary rejected/);
        assert.match(String(error?.message), /only handoff boilerplate/);
        return true;
      },
    );
    // A fenced blank payload behind prose from the fallback is rejected as a handoff attempt.
    fallback = basicResult(`Here is the summary:\n\`\`\`json\n${blank}\n\`\`\``);
    await assert.rejects(
      () => engineWithEvents([], [
        { text_delta: { text: blank } },
        { completed: { continuation: { continuation_id: 'c1' }, finish_reason: 'stop' } },
      ]).summarize({}, AGENT, undefined),
      /basic summary rejected .*not a valid handoff payload/,
    );
    // Control: real prose from the fallback is kept.
    fallback = basicResult('The parser was fixed; the suite is green.');
    const prose = await engineWithEvents([], [
      { text_delta: { text: blank } },
      { completed: { continuation: { continuation_id: 'c1' }, finish_reason: 'stop' } },
    ]).summarize({}, AGENT, undefined);
    assert.equal(prose.summary[0].text, 'The parser was fixed; the suite is green.');
  } finally {
    BasicCompactionEngine.prototype.summarize = original;
  }
});

test('bracket-prefixed prose and Markdown links are prose, real array literals are not (U20)', () => {
  const result = text => ({ summary: [{ type: 'text', text }], provider: 'basic', model: 'basic-model' });
  // The exact repro: a summary that opens with a bracketed label was classified as a JSON
  // array and rejected as a broken handoff.
  assert.equal(
    basicSummaryRejectionReason(result('[parser] Fixed the lexer. Still need to run npm test.')),
    undefined,
  );
  assert.equal(
    basicSummaryRejectionReason(result('[notes](https://example.com/pr/1) updated the docs')),
    undefined,
  );
  assert.equal(basicSummaryRejectionReason(result('[done] all edits applied\n- suite green')), undefined);
  // An actual JSON array literal is still a structured (and here invalid) attempt.
  for (const [label, text] of [
    ['empty array', '[]'],
    ['string array', '["a", "b"]'],
    ['number array', '[1, 2]'],
    ['object array', '[{"goal":"x"}]'],
    ['nested array', '[["a"]]'],
    ['null array', '[null]'],
    ['array behind prose', 'Here is the handoff:\n["a"]'],
  ]) {
    assert.match(basicSummaryRejectionReason(result(text)) ?? '', /not a valid handoff payload/, label);
  }
});

test('a label-prefixed valid handoff is formatted as the same normalised payload (U24)', async () => {
  const labelled = 'Compacted session context:\n' + VALID_HANDOFF;
  const formatted = formatCompactionHandoff(labelled, new Set());
  assert.equal(formatted.split('Compacted session context:').length - 1, 1, 'the header appears once');
  assert.match(formatted, /^Compacted session context:\nGoal: ship feature\n/);
  assert.match(formatted, /Completed edits:\n- edited a/);
  assert.match(formatted, /Open issues:\n- test it/);
  assert.doesNotMatch(formatted, /\{"goal"/, 'no raw JSON is left in the formatted handoff');
  // The payload itself parses with or without the wrapper, and the fenced form too.
  assert.notEqual(parseCompactionPayload(labelled, new Set()), undefined);
  assert.notEqual(parseCompactionPayload('```JSON\n' + VALID_HANDOFF + '\n```', new Set()), undefined);

  // End to end: the Flare answer arrives behind the label, validates, and is persisted as the
  // structured handoff while `rawOutput` keeps the model's own response verbatim.
  const starts = [];
  const persisted = await engineWithEvents(starts, [
    { text_delta: { text: labelled } },
    { completed: { continuation: { continuation_id: 'c1' }, finish_reason: 'stop' } },
  ]).summarize({}, AGENT, undefined);
  assert.match(persisted.summary[0].text, /^Compacted session context:\nGoal: ship feature\n/);
  assert.equal(persisted.summary[0].text.split('Compacted session context:').length - 1, 1);
  assert.equal(persisted.rawOutput[0].text, labelled, 'the raw model response is preserved');
  assert.equal(starts.length, 1);
});
