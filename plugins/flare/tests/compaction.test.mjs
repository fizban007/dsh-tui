import test from 'node:test';
import assert from 'node:assert/strict';
import { BasicCompactionEngine } from '@deepseek-ai/dsh-compaction-basic';
import { FlareCompactionEngine, compactionRejectionReason, isContinuationUnavailableError } from '../compaction.js';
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
