import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Config as AgentConfig, apply as applyAgent } from '../agent.js';
import {
  MAX_IMAGE_PINS,
  MAX_IMAGE_PIN_TOTAL_BYTES,
  hydrateImagePins,
  runWorker,
} from '../src/worker.js';

/**
 * M1 and L4 of the fulmar adversarial review: image pins are bounded and contained, and an
 * early joiner of a parallel `modify` batch hydrates images its worker created in the
 * overlay instead of dropping them.
 */

/** A tiny PNG payload: a real PNG magic header, which is what the hydrator sniffs. */
const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
/** A 17-byte GIF payload the worker's `write` tool can carry as UTF-8 text. */
const GIF_CONTENT = `GIF89a${'x'.repeat(11)}`;

async function makeRepo(prefix = 'flare-image-pins-') {
  const repo = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), prefix)));
  execFileSync('git', ['init', '-q'], { cwd: repo, stdio: 'ignore' });
  return repo;
}

test('an image pin that symlinks into .git/ is dropped, never read (M1)', async () => {
  const repo = await makeRepo();
  try {
    const hidden = path.join(repo, '.git', 'hidden.png');
    await fs.writeFile(hidden, PNG_BYTES);
    await fs.symlink(path.join('.git', 'hidden.png'), path.join(repo, 'leak.png'));
    await fs.writeFile(path.join(repo, 'shot.png'), PNG_BYTES);

    // Control: the symlink really does resolve to readable bytes, so only the resolved
    // `.git` segment check keeps it out — the lexical path `leak.png` looks clean.
    const followed = await fs.realpath(path.join(repo, 'leak.png'));
    assert.equal(followed, await fs.realpath(hidden));
    assert.deepEqual(await fs.readFile(path.join(repo, 'leak.png')), PNG_BYTES);

    const result = await hydrateImagePins(
      repo,
      [{ path: 'leak.png', note: 'through .git' }, { path: 'shot.png', note: 'legit' }],
      1024 * 1024,
    );
    assert.deepEqual(result.pins.map(pin => pin.path), ['shot.png']);
    assert.equal(result.dropped, 1);
  } finally {
    await fs.rm(repo, { recursive: true, force: true });
  }
});

test('a FIFO or oversized image pin is refused before any bytes are read (M1)', async () => {
  const repo = await makeRepo();
  try {
    // A FIFO with no writer: `readFile` on it never returns, so returning at all proves the
    // pin was refused before the read.
    const fifo = path.join(repo, 'pipe.png');
    execFileSync('mkfifo', [fifo]);
    const started = performance.now();
    const fifoResult = await hydrateImagePins(repo, [{ path: 'pipe.png' }], 1024 * 1024);
    const elapsed = performance.now() - started;
    assert.equal(fifoResult.pins.length, 0);
    assert.equal(fifoResult.dropped, 1);
    assert.ok(elapsed < 500, `a FIFO pin took ${elapsed.toFixed(1)}ms`);

    // A directory named like an image is not a regular file either.
    await fs.mkdir(path.join(repo, 'dir.png'));
    const dirResult = await hydrateImagePins(repo, [{ path: 'dir.png' }], 1024 * 1024);
    assert.equal(dirResult.pins.length, 0);
    assert.equal(dirResult.dropped, 1);

    // Size is checked from `stat` before the read: one byte past the budget is dropped and
    // the exact budget is admitted (the fixture keeps the PNG magic so only the size
    // decides).
    await fs.writeFile(path.join(repo, 'big.png'), Buffer.concat([PNG_BYTES, Buffer.from([0x01])]));
    const over = await hydrateImagePins(repo, [{ path: 'big.png' }], PNG_BYTES.length);
    assert.equal(over.pins.length, 0);
    assert.equal(over.dropped, 1);
    const exact = await hydrateImagePins(repo, [{ path: 'big.png' }], PNG_BYTES.length + 1);
    assert.equal(exact.pins.length, 1);
    assert.equal(exact.pins[0].byteLen, PNG_BYTES.length + 1);
  } finally {
    await fs.rm(repo, { recursive: true, force: true });
  }
});

test('image pins are capped in count and aggregate bytes (M1)', async () => {
  const repo = await makeRepo();
  try {
    await fs.writeFile(path.join(repo, 'shot.png'), PNG_BYTES);
    assert.ok(MAX_IMAGE_PINS > 0);
    assert.ok(MAX_IMAGE_PIN_TOTAL_BYTES >= PNG_BYTES.length);

    // A worker that pins the same image 25 times gets MAX_IMAGE_PINS of them, not 25.
    const many = Array.from({ length: 25 }, () => ({ path: 'shot.png' }));
    const capped = await hydrateImagePins(repo, many, 1024 * 1024);
    assert.equal(capped.pins.length, MAX_IMAGE_PINS);
    assert.equal(capped.dropped, 25 - MAX_IMAGE_PINS);

    // The aggregate budget stops the batch once it is spent: two 8-byte images fit in 16.
    const aggregate = await hydrateImagePins(
      repo,
      [{ path: 'shot.png' }, { path: 'shot.png' }, { path: 'shot.png' }],
      1024 * 1024,
      { maxTotalBytes: 2 * PNG_BYTES.length },
    );
    assert.equal(aggregate.pins.length, 2);
    assert.equal(aggregate.dropped, 1);

    // A budget smaller than one pin admits nothing.
    const none = await hydrateImagePins(repo, [{ path: 'shot.png' }], 1024 * 1024, { maxTotalBytes: 4 });
    assert.equal(none.pins.length, 0);
    assert.equal(none.dropped, 1);
  } finally {
    await fs.rm(repo, { recursive: true, force: true });
  }
});

/** A fake `scout` tool run whose worker finishes with `imagePins` image pins. */
function imagePinScoutHarness({ repo, attachments, imagePins }) {
  const finishArgs = JSON.stringify({
    success: true,
    summary: 'Captured images',
    pins: [],
    image_pins: imagePins,
  });
  const tools = new Map();
  const client = {
    baseURL: 'http://127.0.0.1:8001',
    async *sessionTurn() {
      yield {
        tool_call_delta: {
          call_index: 0,
          id: 'fin-1',
          name: 'finish',
          completed: true,
          arguments_json: finishArgs,
        },
      };
      yield { completed: { continuation: { continuation_id: 'w-1' }, finish_reason: 'tool_calls' } };
    },
    async deleteContinuation() {},
  };
  const flare = {
    client,
    configuredBaseURL: 'http://127.0.0.1:8001',
    adapter: {
      capabilitiesCache: { value: { supports_vision: true } },
      async capabilities() { return { supports_vision: true, max_image_bytes: 16 * 1024 * 1024 }; },
    },
    emitWorkerProgress() {},
  };
  const ctx = {
    get(service) {
      if (service === 'flare') return flare;
      if (service === 'attachments') return attachments;
      if (service === 'workingDirectory') return { get: () => repo };
      return undefined;
    },
    on() { return () => {}; },
    systemPrompt: { section() {} },
    tools: { register(def) { tools.set(def.name, def); } },
  };
  applyAgent(ctx, AgentConfig({ safetyEnabled: false }));
  const session = {
    id: 'sess-image-caps',
    header: { cwd: repo },
    deriveMessages: () => [{
      role: 'assistant',
      source: { replayState: { response: { continuationId: 'trunk-1', baseURL: 'http://127.0.0.1:8001' } } },
      content: [{ type: 'tool-call', id: 'c1', name: 'scout', arguments: '{"question":"capture shots"}' }],
    }],
  };
  const agent = { session, model: { current: () => ({ provider: 'flare', model: 'local-model' }) } };
  return { scoutTool: tools.get('scout'), agent };
}

test('attachments limits bound the admitted batch and saveImages is used (M1)', async () => {
  const repo = await makeRepo();
  try {
    await fs.writeFile(path.join(repo, 'shot.png'), PNG_BYTES);
    const many = Array.from({ length: 25 }, () => ({ path: 'shot.png', note: 'shot' }));

    /** Run one scout that pins `many` images against a store with `imageLimits`. */
    const runWithLimits = async (imageLimits) => {
      let batchCalls = 0;
      let singleCalls = 0;
      const savedBatches = [];
      let kept = 0;
      const attachments = {
        imageLimits,
        async saveImages(inputs) {
          batchCalls += 1;
          savedBatches.push(inputs.length);
          return inputs.map((input, index) => ({
            attachmentId: `att-${index}`,
            mediaType: input.mediaType,
            bytes: input.data.length,
            width: 1,
            height: 1,
            name: input.name,
          }));
        },
        async saveImage() {
          singleCalls += 1;
          throw new Error('saveImages must be preferred when the store offers it');
        },
      };
      const { scoutTool, agent } = imagePinScoutHarness({ repo, attachments, imagePins: many });
      const result = await scoutTool.execute({ question: 'capture shots' }, { agent, callId: 'c1' });
      kept = result.images.length;
      return { batchCalls, singleCalls, savedBatches, kept, text: result.text };
    };

    // The count limit binds first: the store accepts two images per message, so the batch
    // it sees is two pins, not the MAX_IMAGE_PINS the worker's hydrator let through.
    const countRun = await runWithLimits({ maxImagesPerMessage: 2, maxMessageImageBytes: 1024 * 1024 });
    assert.equal(countRun.batchCalls, 1, 'the whole batch goes through saveImages once');
    assert.deepEqual(countRun.savedBatches, [2], 'the store image-count limit bounds the batch');
    assert.equal(countRun.singleCalls, 0);
    assert.equal(countRun.kept, 2);
    // The pins that did not fit are reported, never silently lost.
    assert.match(countRun.text, /\[dropped \d+ invalid\/out-of-repo\/oversized image pin reference\(s\)\]/);

    // The aggregate-byte limit binds on its own: with room for two 8-byte images the third
    // is left out even though the count limit would allow it.
    const byteRun = await runWithLimits({ maxImagesPerMessage: 8, maxMessageImageBytes: 2 * PNG_BYTES.length });
    assert.deepEqual(byteRun.savedBatches, [2], 'the store aggregate-byte limit bounds the batch');
    assert.equal(byteRun.kept, 2);
  } finally {
    await fs.rm(repo, { recursive: true, force: true });
  }
});

test('a single rejected pin still admits the rest of the batch (M1)', async () => {
  const repo = await makeRepo();
  try {
    await fs.writeFile(path.join(repo, 'shot.png'), PNG_BYTES);
    const attachments = {
      async saveImages() {
        throw new Error('one pin failed the batch');
      },
      async saveImage(input) {
        if (this.calls === undefined) this.calls = 0;
        this.calls += 1;
        if (this.calls === 1) throw new Error('first pin rejected');
        return {
          attachmentId: `att-${this.calls}`,
          mediaType: input.mediaType,
          bytes: input.data.length,
          width: 1,
          height: 1,
          name: input.name,
        };
      },
    };
    const { scoutTool, agent } = imagePinScoutHarness({
      repo,
      attachments,
      imagePins: [{ path: 'shot.png' }, { path: 'shot.png' }],
    });
    const result = await scoutTool.execute({ question: 'capture shots' }, { agent, callId: 'c1' });
    assert.equal(result.images.length, 1, 'the fallback admits the pins that succeed');
  } finally {
    await fs.rm(repo, { recursive: true, force: true });
  }
});

test('an early joiner of a parallel modify batch keeps an image its worker created in the overlay (L4)', async () => {
  const repo = await makeRepo();
  const overlayRoots = [];
  try {
    await fs.writeFile(path.join(repo, 'a.txt'), 'line 1\n');
    const writeArgs = JSON.stringify({ path: 'shot.gif', content: GIF_CONTENT });
    const finishArgs = JSON.stringify({
      success: true,
      summary: 'wrote a.txt and rendered shot.gif',
      pins: [],
      image_pins: [{ path: 'shot.gif', note: 'new overlay image' }],
    });
    let round = 0;
    const client = {
      async *sessionTurn() {
        round += 1;
        const call = round === 1 ? { name: 'write', args: writeArgs } : { name: 'finish', args: finishArgs };
        yield {
          tool_call_delta: {
            call_index: 0,
            id: `call-${round}`,
            name: call.name,
            arguments_delta: call.args,
            completed: true,
            arguments_json: call.args,
          },
        };
        yield { completed: { continuation: { continuation_id: `worker-cont-${round}` }, finish_reason: 'tool_calls' } };
      },
      async deleteContinuation() {},
    };
    const service = {
      client,
      adapter: {
        async capabilities() {
          return { strict_tools: true, speculative_grammar_delivery: true, supports_vision: true, max_image_bytes: 1024 * 1024 };
        },
      },
    };
    const result = await runWorker({
      service,
      kind: 'modify',
      assignment: 'Write a.txt and render shot.gif',
      allTurnCalls: [{ id: 'call-modify', name: 'modify', arguments: '{}', continuationId: 'trunk-cont' }],
      activeCallId: 'call-modify',
      repoRoot: repo,
      signal: new AbortController().signal,
      // An early joiner: the batch owns the worktree, so nothing was applied to the
      // repository and the workspace is not disposed here.
      onModifyResult: async (workspace) => {
        overlayRoots.push(workspace.root);
        return undefined;
      },
    });

    assert.match(result, /Image pins \(attached visually in order from this worker's overlay or the pre-batch disk; this worker's edits are queued\):/);
    assert.match(result, /\[image 1\] shot\.gif \(image\/gif, 17 B\) — new overlay image/);
    assert.equal(/dropped \d+ invalid\/out-of-repo\/oversized image pin reference/.test(result), false);

    // Control: the image exists only in the overlay — the repository never received it, so
    // a repo-root-only hydration drops the same pin.
    const repoOnly = await hydrateImagePins(repo, [{ path: 'shot.gif' }], 1024 * 1024);
    assert.equal(repoOnly.pins.length, 0);
    assert.equal(repoOnly.dropped, 1);
  } finally {
    for (const root of overlayRoots) await fs.rm(root, { recursive: true, force: true });
    await fs.rm(repo, { recursive: true, force: true });
  }
});
