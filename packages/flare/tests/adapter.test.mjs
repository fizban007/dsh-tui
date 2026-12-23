import test from 'node:test';
import assert from 'node:assert/strict';
import { Config, inject, name } from '../index.js';
import { FlareAdapter } from '../src/adapter.js';

const fakeContext = { get: () => undefined };

test('plugin metadata and defaults', () => {
  assert.equal(name, 'llm-flare');
  assert.deepEqual(inject, ['llm']);
  assert.ok(Config);
});

test('model metadata follows Flare capabilities', () => {
  const adapter = new FlareAdapter(fakeContext, {
    provider: 'flare',
    baseURL: 'http://127.0.0.1:8001',
    apiKeyEnv: 'FLARE_API_KEY',
    timeoutMs: 120000,
  });
  assert.deepEqual(adapter.providerInfo('flare'), { id: 'flare', name: 'Flare' });
  const info = adapter.modelInfo('flare', 'local-model', {
    model_id: 'local/model',
    max_model_len: '1048576',
    reasoning_efforts: ['low', 'high', 'max'],
    default_reasoning_effort: 'high',
    supports_vision: true,
    strict_tools: true,
    speculative_grammar_delivery: true,
  });
  assert.equal(info.context.contextWindow, 1048576);
  assert.equal(info.reasoning.defaultEffort, 'high');
  assert.deepEqual(info.inputModalities, ['text', 'image']);
  assert.equal(info.systemPromptUpdate, 'in-history');
  adapter.close();
});
