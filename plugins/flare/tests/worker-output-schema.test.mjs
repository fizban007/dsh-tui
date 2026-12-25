import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { apply as applyAgent } from '../agent.js';

/**
 * H1: a worker tool's result crosses the real `@deepseek-ai/dsh-tools` pipeline, which
 * snapshots the value as lossless JSON and validates it against the tool's output schema
 * before `render` — a mismatch surfaces as `ToolOutputError` / `INVALID_TOOL_OUTPUT` on the
 * main thread. With `{ type: 'string' }` as the schema, every `scout` result carrying
 * `finish.image_pins` failed that check, so the pins never reached the coordinator.
 */

const ROUTE = new URL('../../../node_modules/@deepseek-ai/dsh-tools', import.meta.url);

/** A minimal but real `ToolsService` on a cordis context, with a native root registry. */
async function realToolRuntime() {
  const toolsReal = await fs.realpath(ROUTE);
  const require = createRequire(`${toolsReal}/lib/index.js`);
  const cordis = await import(pathToFileURL(require.resolve('@deepseek-ai/cordis')).href);
  const tools = await import('@deepseek-ai/dsh-tools');
  const pipeline = await import('@deepseek-ai/dsh-tools/pipeline');
  const ctx = new cordis.Context();
  ctx.provide('systemPrompt', { tools: () => () => {}, section: () => () => {} });
  await ctx.plugin(tools.ToolsService);
  await new Promise(resolve => { setTimeout(resolve, 10); });
  ctx.tools.setRoot(new pipeline.NativeToolRegistry('worker-output test root'));
  return { ctx, tools };
}

/**
 * A real PNG header plus a few bytes: `hydrateImagePins` reads the file and checks its
 * extension, and the attachment store receives those exact bytes.
 */
const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);

/** A Flare plugin harness whose `scout` worker finishes with one image pin. */
async function makeHarness(prefix, { imagePins }) {
  const repo = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  await fs.writeFile(path.join(repo, 'a.txt'), 'one\n');
  await fs.writeFile(path.join(repo, 'shot.png'), PNG_BYTES);
  const finishArgs = JSON.stringify({ success: true, summary: 'looked around', pins: [], image_pins: imagePins });
  const service = {
    client: {
      async *sessionTurn() {
        yield {
          tool_call_delta: {
            call_index: 0, id: 'call-finish', name: 'finish',
            arguments_delta: finishArgs, completed: true, arguments_json: finishArgs,
          },
        };
        yield {
          completed: {
            continuation: { continuation_id: 'worker-cont-1' },
            finish_reason: 'tool_calls', prompt_tokens: 10, reused_tokens: 5, output_tokens: 2,
          },
        };
      },
      async deleteContinuation() {},
    },
    adapter: {
      async capabilities() {
        return { strict_tools: true, speculative_grammar_delivery: true, supports_vision: true, max_model_len: 1000000 };
      },
    },
  };
  /** The host attachment store: one saved image, returned as a plain reference. */
  const saved = [];
  const attachments = {
    async saveImage({ data, mediaType, name }) {
      saved.push({ data, mediaType, name });
      return { attachmentId: 'att-1', mediaType, bytes: data.length, width: 4, height: 4, name };
    },
  };
  const handlers = new Map();
  const tools = new Map();
  const ctx = {
    get: (name) => (name === 'flare' ? service : name === 'attachments' ? attachments : undefined),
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
  const call = {
    type: 'tool-call',
    id: 'call-scout',
    name: 'scout',
    arguments: JSON.stringify({ question: 'what does the screenshot show?' }),
  };
  const session = {
    id: 'sess-output',
    header: { cwd: repo },
    deriveMessages: () => [{
      role: 'assistant',
      content: [call],
      source: { replayState: { response: { continuationId: 'trunk-cont' } } },
    }],
  };
  const agent = { session, model: { current: () => ({}) } };
  return {
    repo, tools, attachments, saved, agent,
    async cleanup() { await fs.rm(repo, { recursive: true, force: true }); },
  };
}

test('a scout result carrying finish.image_pins passes the real dsh-tools output validation (H1)', async () => {
  const harness = await makeHarness('flare-output-images-', { imagePins: [{ path: 'shot.png', note: 'the artifact' }] });
  const { ctx: toolCtx, tools: dshTools } = await realToolRuntime();
  try {
    const definition = harness.tools.get('scout');
    assert.ok(definition, 'the flare plugin registers a scout tool');
    // Registering into the real service runs `assertToolDefinition` over the output schema,
    // so the schema must belong to the dsh-tools value-schema DSL.
    toolCtx.tools.register(definition);

    const batch = await toolCtx.tools.execute({
      calls: [{ type: 'tool-call', id: 'call-scout', name: 'scout', arguments: { question: 'what does the screenshot show?' } }],
      signal: new AbortController().signal,
      agent: harness.agent,
    });
    const outcome = batch.results?.[0]?.result;
    assert.ok(outcome, 'the pipeline returns one outcome per call');

    // The image pin reached the attachment store and the result carries it as an image block.
    assert.equal(outcome.isError, false, `unexpected tool failure: ${JSON.stringify(outcome.error ?? outcome.content)}`);
    assert.deepEqual(harness.saved.map(entry => ({ mediaType: entry.mediaType, name: entry.name })),
      [{ mediaType: 'image/png', name: 'shot.png' }]);

    const value = outcome.value;
    assert.equal(typeof value, 'object');
    assert.match(value.text, /^success: true/);
    assert.equal(value.images.length, 1);
    assert.deepEqual(value.images[0], {
      attachmentId: 'att-1',
      mediaType: 'image/png',
      bytes: PNG_BYTES.length,
      width: 4,
      height: 4,
      name: 'shot.png',
    });

    // Control: the schema this replaced (`{ type: 'string' }`) rejects the very same value —
    // that rejection is the `ToolOutputError` the pipeline turned into an error result.
    assert.notDeepEqual(dshTools.validateJsonSchemaValue({ type: 'string' }, value, 'value'), []);
    assert.deepEqual(dshTools.validateJsonSchemaValue(definition.output.schema, value, 'value'), []);

    // The value is plain lossless JSON: the pipeline snapshots it before validating.
    assert.deepEqual(JSON.parse(JSON.stringify(value)), value);

    // And the rendered blocks carry the image reference next to the worker's text.
    const imageBlock = (outcome.content ?? []).find(block => block.type === 'image');
    assert.ok(imageBlock, 'the rendered content carries an image block');
    assert.deepEqual(imageBlock.attachment, value.images[0]);
    assert.equal((outcome.content ?? [])[0]?.type, 'text');
  } finally {
    await harness.cleanup();
  }
});

test('a scout result with no image pins stays a plain string through the real pipeline (H1)', async () => {
  const harness = await makeHarness('flare-output-text-', { imagePins: [] });
  const { ctx: toolCtx } = await realToolRuntime();
  try {
    toolCtx.tools.register(harness.tools.get('scout'));
    const batch = await toolCtx.tools.execute({
      calls: [{ type: 'tool-call', id: 'call-scout', name: 'scout', arguments: { question: 'where is the parser?' } }],
      signal: new AbortController().signal,
      agent: harness.agent,
    });
    const outcome = batch.results?.[0]?.result;
    assert.equal(outcome.isError, false, `unexpected tool failure: ${JSON.stringify(outcome.error ?? outcome.content)}`);
    assert.equal(typeof outcome.value, 'string');
    assert.match(outcome.value, /^success: true/);
    assert.equal((outcome.content ?? []).length, 1);
    assert.equal(outcome.content[0].type, 'text');
  } finally {
    await harness.cleanup();
  }
});

test('the worker output schema rejects a non-normalized image reference (H1)', async () => {
  const harness = await makeHarness('flare-output-badref-', { imagePins: [] });
  const { tools: dshTools } = await realToolRuntime();
  try {
    const schema = harness.tools.get('scout').output.schema;
    // A valid text-only object and a valid image-bearing object both pass.
    assert.deepEqual(dshTools.validateJsonSchemaValue(schema, 'plain text', 'value'), []);
    assert.deepEqual(dshTools.validateJsonSchemaValue(schema, {
      text: 'done',
      images: [{ attachmentId: 'a', mediaType: 'image/png', bytes: 1, width: 1, height: 1 }],
    }, 'value'), []);
    // A reference missing its required fields, carrying an unknown field, or the wrong
    // media type fails — so an un-normalized store object can never slip through.
    assert.notDeepEqual(dshTools.validateJsonSchemaValue(schema, {
      text: 'done', images: [{ attachmentId: 'a', mediaType: 'image/png' }],
    }, 'value'), []);
    assert.notDeepEqual(dshTools.validateJsonSchemaValue(schema, {
      text: 'done', images: [{ attachmentId: 'a', mediaType: 'image/png', bytes: 1, width: 1, height: 1, extra: true }],
    }, 'value'), []);
    assert.notDeepEqual(dshTools.validateJsonSchemaValue(schema, {
      text: 'done', images: [{ attachmentId: 'a', mediaType: 'text/plain', bytes: 1, width: 1, height: 1 }],
    }, 'value'), []);
    assert.notDeepEqual(dshTools.validateJsonSchemaValue(schema, { text: 'done' }, 'value'), []);
    assert.notDeepEqual(dshTools.validateJsonSchemaValue(schema, 42, 'value'), []);
  } finally {
    await harness.cleanup();
  }
});
