import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  MAX_TEXT_PINS,
  MAX_TEXT_PIN_FILE_BYTES,
  MAX_TEXT_PIN_TOTAL_BYTES,
  hydrateImagePins,
  hydratePins,
  runWorker,
} from '../src/worker.js';

/**
 * L8, L10, L11, L12 and L14 of the v0.5.1 review: image and text pins read through one
 * opened descriptor and the overlay's merged view, an image's format comes from its magic
 * bytes rather than its name, and a text pin batch is bounded like an image batch.
 */

/** Real magic headers for the four image formats a pin may name. */
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]);
const WEBP = Buffer.concat([
  Buffer.from('RIFF', 'ascii'), Buffer.from([0x00, 0x00, 0x00, 0x00]),
  Buffer.from('WEBP', 'ascii'), Buffer.from([0x00, 0x00, 0x00, 0x00]),
]);

/** A GIF payload a worker's `write` tool can carry as UTF-8 text (magic + filler). */
function gifContent(fill, count) {
  return `GIF89a${fill.repeat(count)}`;
}

async function makeRepo(prefix = 'flare-pin-overlay-') {
  const repo = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), prefix)));
  execFileSync('git', ['init', '-q'], { cwd: repo, stdio: 'ignore' });
  return repo;
}

test('an image pin is typed by its magic bytes, not by its file extension (L12)', async () => {
  const repo = await makeRepo();
  try {
    await fs.writeFile(path.join(repo, 'shot.png'), PNG);
    await fs.writeFile(path.join(repo, 'jpeg-named.png'), JPEG);
    await fs.writeFile(path.join(repo, 'pic.webp'), WEBP);
    await fs.writeFile(path.join(repo, 'anim.gif'), Buffer.from(gifContent('g', 11)));
    // Non-image content wearing an image extension: the bytes say no.
    await fs.writeFile(path.join(repo, 'text.png'), 'not an image');
    await fs.writeFile(path.join(repo, 'empty.jpg'), '');

    const result = await hydrateImagePins(repo, [
      { path: 'shot.png' },
      { path: 'jpeg-named.png' },
      { path: 'pic.webp' },
      { path: 'anim.gif' },
      { path: 'text.png' },
      { path: 'empty.jpg' },
    ], 1024 * 1024);
    assert.deepEqual(result.pins.map(pin => [pin.path, pin.mimeType]), [
      ['shot.png', 'image/png'],
      ['jpeg-named.png', 'image/jpeg'],
      ['pic.webp', 'image/webp'],
      ['anim.gif', 'image/gif'],
    ]);
    assert.equal(result.dropped, 2);
    // The data URL carries the sniffed type, not the extension's claim.
    assert.ok(result.pins[1].dataUrl.startsWith('data:image/jpeg;base64,'));
  } finally {
    await fs.rm(repo, { recursive: true, force: true });
  }
});

test('text pins are bounded by count, per-file bytes and aggregate bytes (L14)', async () => {
  const repo = await makeRepo();
  try {
    await fs.writeFile(path.join(repo, 'small.txt'), 'one\ntwo\nthree\n');
    const many = Array.from(
      { length: MAX_TEXT_PINS + 4 },
      () => ({ path: 'small.txt', start_line: 1, end_line: 2 }),
    );
    const capped = await hydratePins(repo, many);
    assert.equal(capped.pins.length, MAX_TEXT_PINS);
    assert.equal(capped.dropped, 4);
    assert.equal(capped.pins[0].snippet, 'L1: one\nL2: two\n');

    // One file past the per-file cap is dropped instead of read whole; the exact cap fits.
    await fs.writeFile(path.join(repo, 'big.txt'), 'b'.repeat(MAX_TEXT_PIN_FILE_BYTES + 1));
    const tooBig = await hydratePins(repo, [{ path: 'big.txt', start_line: 1, end_line: 1 }]);
    assert.equal(tooBig.pins.length, 0);
    assert.equal(tooBig.dropped, 1);
    await fs.writeFile(path.join(repo, 'exact.txt'), 'e'.repeat(MAX_TEXT_PIN_FILE_BYTES));
    const exact = await hydratePins(repo, [{ path: 'exact.txt', start_line: 1, end_line: 1 }]);
    assert.equal(exact.pins.length, 1);

    // Aggregate budget: five 120 KiB files fit four deep in a 512 KiB batch.
    const chunk = 'c'.repeat(120 * 1024);
    const names = ['a.txt', 'b.txt', 'c.txt', 'd.txt', 'e.txt'];
    for (const name of names) await fs.writeFile(path.join(repo, name), chunk);
    assert.ok(MAX_TEXT_PIN_TOTAL_BYTES >= 4 * 120 * 1024);
    const aggregate = await hydratePins(
      repo,
      names.map(name => ({ path: name, start_line: 1, end_line: 1 })),
    );
    assert.equal(aggregate.pins.length, 4);
    assert.equal(aggregate.dropped, 1);
  } finally {
    await fs.rm(repo, { recursive: true, force: true });
  }
});

test('an early joiner never resurrects an image the overlay deleted or hid (L10)', async () => {
  const repo = await makeRepo();
  const overlay = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'flare-pin-upper-')));
  try {
    const upper = path.join(overlay, 'upper');
    await fs.mkdir(path.join(upper, 'pics'), { recursive: true });
    await fs.mkdir(path.join(repo, 'pics'), { recursive: true });
    await fs.writeFile(path.join(repo, 'shot.png'), PNG);
    await fs.writeFile(path.join(repo, 'pics', 'inner.png'), PNG);

    // Overlay: a whiteout of shot.png, an opaque pics/ (a recreated, empty directory), and
    // an image only the overlay holds.
    await fs.writeFile(path.join(upper, '.wh.shot.png'), '');
    await fs.writeFile(path.join(upper, 'pics', '.wh..wh..opq'), '');
    await fs.writeFile(path.join(upper, 'fresh.png'), PNG);

    const merged = await hydrateImagePins(
      repo,
      [{ path: 'shot.png' }, { path: 'pics/inner.png' }, { path: 'fresh.png' }],
      1024 * 1024,
      { overlayRoot: upper },
    );
    assert.deepEqual(merged.pins.map(pin => pin.path), ['fresh.png']);
    assert.equal(merged.dropped, 2);

    // Control: without the overlay the two lower images are exactly what the repository
    // holds, so the drops above are the merged view's doing.
    const plain = await hydrateImagePins(repo, [{ path: 'shot.png' }, { path: 'pics/inner.png' }], 1024 * 1024);
    assert.deepEqual(plain.pins.map(pin => pin.path), ['shot.png', 'pics/inner.png']);
  } finally {
    await fs.rm(overlay, { recursive: true, force: true });
    await fs.rm(repo, { recursive: true, force: true });
  }
});

test('view_image reads the worker overlay first, not the stale repository copy (L11)', async () => {
  const repo = await makeRepo();
  try {
    // The repository already holds a 17-byte image of that name; the worker writes a
    // 9-byte replacement (and one image the repository never had) into its overlay.
    const repoImage = gifContent('r', 11);
    const overlayImage = gifContent('o', 3);
    assert.equal(Buffer.byteLength(repoImage), 17);
    assert.equal(Buffer.byteLength(overlayImage), 9);
    await fs.writeFile(path.join(repo, 'pic.gif'), repoImage);

    const steps = [
      { name: 'write', args: JSON.stringify({ path: 'pic.gif', content: overlayImage }) },
      { name: 'write', args: JSON.stringify({ path: 'new.gif', content: overlayImage }) },
      { name: 'view_image', args: JSON.stringify({ path: 'pic.gif' }) },
      { name: 'view_image', args: JSON.stringify({ path: 'new.gif' }) },
      {
        name: 'finish',
        args: JSON.stringify({ success: true, summary: 'viewed both images', pins: [], image_pins: [] }),
      },
    ];
    const starts = [];
    const client = {
      async *sessionTurn(start) {
        starts.push(start);
        const step = steps[starts.length - 1];
        yield {
          tool_call_delta: {
            call_index: 0,
            id: `call-${starts.length}`,
            name: step.name,
            arguments_delta: step.args,
            completed: true,
            arguments_json: step.args,
          },
        };
        yield { completed: { continuation: { continuation_id: `worker-cont-${starts.length}` }, finish_reason: 'tool_calls' } };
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
      assignment: 'Rewrite pic.gif and view both images',
      allTurnCalls: [{ id: 'call-modify', name: 'modify', arguments: '{}', continuationId: 'trunk-cont' }],
      activeCallId: 'call-modify',
      repoRoot: repo,
      signal: new AbortController().signal,
    });
    assert.match(result, /^success: true/);

    /** Every tool result message the worker sent on the nth round. */
    const toolResults = index => (starts[index]?.delta_messages ?? [])
      .flatMap(message => (message.parts ?? []).map(part => part.tool_result?.content))
      .filter(content => typeof content === 'string');

    // Round 4 follows the `view_image pic.gif` call: the overlay's 9-byte image is what the
    // worker saw, not the repository's stale 17-byte copy.
    assert.ok(
      toolResults(3).some(content => content === '[image pic.gif: image/gif, 9 B]'),
      `expected the overlay image, got ${JSON.stringify(toolResults(3))}`,
    );
    // Round 5 follows `view_image new.gif`: an image that exists only in the overlay reads.
    assert.ok(
      toolResults(4).some(content => content === '[image new.gif: image/gif, 9 B]'),
      `expected the overlay-only image, got ${JSON.stringify(toolResults(4))}`,
    );
  } finally {
    await fs.rm(repo, { recursive: true, force: true });
  }
});

test('a pin that is a FIFO or an escaping symlink is refused before any bytes are read (L8)', async () => {
  const repo = await makeRepo();
  const outside = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'flare-pin-outside-')));
  try {
    execFileSync('mkfifo', [path.join(repo, 'pipe.png')]);
    execFileSync('mkfifo', [path.join(repo, 'pipe.txt')]);
    await fs.writeFile(path.join(outside, 'secret.png'), PNG);
    await fs.writeFile(path.join(outside, 'secret.txt'), 'outside text\n');
    await fs.symlink(path.join(outside, 'secret.png'), path.join(repo, 'escape.png'));
    await fs.symlink(path.join(outside, 'secret.txt'), path.join(repo, 'escape.txt'));

    const started = performance.now();
    const images = await hydrateImagePins(
      repo,
      [{ path: 'pipe.png' }, { path: 'escape.png' }],
      1024 * 1024,
    );
    const texts = await hydratePins(repo, [
      { path: 'pipe.txt', start_line: 1, end_line: 1 },
      { path: 'escape.txt', start_line: 1, end_line: 1 },
    ]);
    const elapsed = performance.now() - started;

    assert.equal(images.pins.length, 0, 'a FIFO and an escaping symlink are not images');
    assert.equal(images.dropped, 2);
    assert.equal(texts.pins.length, 0, 'a FIFO and an escaping symlink are not text pins');
    assert.equal(texts.dropped, 2);
    assert.ok(elapsed < 500, `a FIFO pin took ${elapsed.toFixed(1)}ms instead of returning at once`);

    // Control: a regular in-repository file of the same shape is admitted.
    await fs.writeFile(path.join(repo, 'ok.png'), PNG);
    const ok = await hydrateImagePins(repo, [{ path: 'ok.png' }], 1024 * 1024);
    assert.equal(ok.pins.length, 1);
  } finally {
    await fs.rm(outside, { recursive: true, force: true });
    await fs.rm(repo, { recursive: true, force: true });
  }
});
