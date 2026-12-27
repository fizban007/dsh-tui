import test from 'node:test';
import assert from 'node:assert/strict';
import { FlareCompactionEngine } from '../compaction.js';
import {
  MAX_COMPACTION_THRESHOLD,
  MIN_COMPACTION_THRESHOLD,
  validateCompactionThreshold,
} from '../src/compaction-threshold.js';
import { apply as applyFlare } from '../index.js';
import { recordPromptTokens } from '../src/state.js';

test('validateCompactionThreshold accepts the inclusive 0.50–0.95 range only', () => {
  assert.equal(MIN_COMPACTION_THRESHOLD, 0.50);
  assert.equal(MAX_COMPACTION_THRESHOLD, 0.95);
  for (const ratio of [0.50, 0.5, 0.61, 0.75, 0.85, 0.95]) {
    assert.equal(validateCompactionThreshold(ratio), ratio);
  }
  for (const bad of [0.49, 0.4999, 0.951, 0.96, 0, 1, -0.5, NaN, Infinity, -Infinity, '0.85', null, undefined, {}, [], true]) {
    assert.throws(
      () => validateCompactionThreshold(bad),
      error => /0\.50.*0\.95/.test(error.message),
      `rejects ${JSON.stringify(bad)}`,
    );
  }
});

test('FlareCompactionEngine exposes get/set threshold and preserves the rest of config', () => {
  const engine = Object.create(FlareCompactionEngine.prototype);
  engine.config = { thresholdRatio: 0.85, maxTokens: 8192, retainTokens: 0, auto: true };
  assert.equal(engine.getCompactionThreshold(), 0.85);
  assert.equal(engine.setCompactionThreshold(0.72), 0.72);
  assert.equal(engine.getCompactionThreshold(), 0.72);
  assert.equal(engine.config.thresholdRatio, 0.72);
  assert.equal(engine.config.maxTokens, 8192);
  assert.equal(engine.config.retainTokens, 0);
  assert.equal(engine.config.auto, true);

  for (const bad of [0.49, 0.951, NaN, '0.8', null]) {
    assert.throws(() => engine.setCompactionThreshold(bad), /0\.50.*0\.95/);
    assert.equal(engine.getCompactionThreshold(), 0.72, 'a rejected update leaves the live ratio unchanged');
  }
  // Missing config ratio falls back to Flare-code's 0.85 default.
  const bare = Object.create(FlareCompactionEngine.prototype);
  bare.config = {};
  assert.equal(bare.getCompactionThreshold(), 0.85);
});

test('subsequent compactIfNeeded checks immediately honour the updated threshold', async () => {
  const id = 'session-compaction-threshold-live';
  recordPromptTokens(id, 84, 100); // 0.84 of the context window
  const engine = Object.create(FlareCompactionEngine.prototype);
  engine.config = { thresholdRatio: 0.85, maxTokens: 8192, retainTokens: 0 };
  engine.ctx = {
    get(name) {
      if (name === 'tokenMeter') return engine.ctx.tokenMeter;
      return undefined;
    },
    tokenMeter: { measure: () => ({ totalTokens: 84 }) },
  };
  let compactCalls = 0;
  engine.compactRegion = async () => {
    compactCalls += 1;
    return { ok: true };
  };
  const session = {
    id,
    surface: { nodes: [1], replaceGeneration: 1 },
    eventAt: seq => ({ seq, type: 'user/message', data: {} }),
    deriveMessages: () => [],
  };
  const agent = { session, model: { current: () => undefined } };

  // 84% is below the configured 85% threshold: no compaction.
  assert.equal(await engine.compactIfNeeded(agent, 'pressure', undefined), null);
  assert.equal(compactCalls, 0);

  // Lowering the live threshold below 84% triggers the very next check.
  engine.setCompactionThreshold(0.80);
  const result = await engine.compactIfNeeded(agent, 'pressure', undefined);
  assert.deepEqual(result, { ok: true });
  assert.equal(compactCalls, 1);

  // Raising it again suppresses the next check without a restart.
  engine.setCompactionThreshold(0.90);
  assert.equal(await engine.compactIfNeeded(agent, 'pressure', undefined), null);
  assert.equal(compactCalls, 1);
});

test('the flare provider service exposes validated get/setCompactionThreshold delegating to ctx.compaction', () => {
  const provided = {};
  const calls = [];
  const compaction = {
    config: { thresholdRatio: 0.85 },
    getCompactionThreshold() {
      return this.config.thresholdRatio;
    },
    setCompactionThreshold(ratio) {
      calls.push(ratio);
      this.config = { ...this.config, thresholdRatio: ratio };
      return ratio;
    },
  };
  const ctx = {
    provide(name, value) { provided[name] = value; },
    effect(fn) { fn(); return () => {}; },
    llm: { registerAdapter: () => () => {} },
    get(name) {
      if (name === 'flare') return provided.flare;
      if (name === 'compaction') return compaction;
      return undefined;
    },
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
    assert.equal(service.getCompactionThreshold(), 0.85);
    assert.equal(service.setCompactionThreshold(0.75), 0.75);
    assert.deepEqual(calls, [0.75]);
    assert.equal(service.getCompactionThreshold(), 0.75);
    assert.equal(compaction.config.thresholdRatio, 0.75);
    assert.throws(() => service.setCompactionThreshold(0.30), /0\.50.*0\.95/);
    assert.equal(service.getCompactionThreshold(), 0.75);
    assert.throws(() => service.setCompactionThreshold('0.8'), /0\.50.*0\.95/);
    assert.deepEqual(calls, [0.75]);
  } finally {
    service.adapter.close();
  }
});

test('the flare provider service fails clearly when no flare-compaction engine is mounted', () => {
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
    assert.throws(() => service.getCompactionThreshold(), /flare-compaction engine/);
    assert.throws(() => service.setCompactionThreshold(0.75), /flare-compaction engine/);
    // The range is still validated first, so a bad value reports the range cleanly.
    assert.throws(() => service.setCompactionThreshold(0.99), /0\.50.*0\.95/);
  } finally {
    service.adapter.close();
  }
});

test('the flare provider refuses a basic compaction engine instead of mutating its config', () => {
  const provided = {};
  const basicCompaction = { config: { thresholdRatio: 0.85, retainRatio: 0.2 } };
  const ctx = {
    provide(name, value) { provided[name] = value; },
    effect(fn) { fn(); return () => {}; },
    llm: { registerAdapter: () => () => {} },
    get(name) {
      if (name === 'flare') return provided.flare;
      if (name === 'compaction') return basicCompaction;
      return undefined;
    },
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
    assert.throws(() => service.getCompactionThreshold(), /flare-compaction engine/);
    assert.throws(() => service.setCompactionThreshold(0.75), /flare-compaction engine/);
    assert.deepEqual(basicCompaction.config, { thresholdRatio: 0.85, retainRatio: 0.2 });
    // Validation still runs before the engine check.
    assert.throws(() => service.setCompactionThreshold(0.99), /0\.50.*0\.95/);
  } finally {
    service.adapter.close();
  }
});
