import test from 'node:test';
import assert from 'node:assert/strict';
import { BasicCompactionEngine } from '@deepseek-ai/dsh-compaction-basic';
import { FlareCompactionEngine, isContinuationUnavailableError } from '../compaction.js';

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
