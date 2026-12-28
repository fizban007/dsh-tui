import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  OverlayWorkspace,
  SHELL_FLUSH_CHUNK_BYTES,
  SHELL_FLUSH_INTERVAL_MS,
  SHELL_LIVE_HEAD_BUDGET,
  SHELL_SPILL_MAX_BYTES,
  SHELL_SPILL_TAIL_BYTES,
} from '../src/workspaces.js';
import { FlareClient } from '../src/client.js';
import { runWorker } from '../src/worker.js';
import { startContinuationServer } from './support/grpc-server.mjs';
import { makeWorkspace, requireOverlayShell } from './support/workspaces.mjs';

/**
 * M1 + O3: bounded single-shell worker Append streaming and shell spill logs.
 *
 * The Append tests drive `runWorker` with a scripted service that records every chunk
 * (text, `flush_prefill`, timestamp) so the exact byte-for-byte equivalence invariant can
 * be asserted against the bounded tool result. The spill-log tests exercise the real
 * overlay shell, real `0700`/`0600` files, and both read-only and modify workspaces.
 */

const CAPS = {
  strict_tools: true,
  speculative_grammar_delivery: true,
  supports_vision: false,
  max_image_bytes: 1024 * 1024,
  max_model_len: 1_000_000,
};

const SCOUT_TOOLS = ['read', 'grep', 'shell', 'finish'];

function scoutTrailer(assignment) {
  return `\n\n[scout — read-only (\`${SCOUT_TOOLS.join('`, `')}\`) — mission: ${assignment}. Stay on-mission and return your findings via \`finish(success, summary, pins)\` once the requested review/information is gathered.]`;
}

async function makeRepo(prefix = 'flare-piece2-') {
  const repo = await fsp.mkdtemp(path.join(os.tmpdir(), prefix));
  execFileSync('git', ['init', '-q'], { cwd: repo, stdio: 'ignore' });
  return repo;
}

async function cleanupDir(dir) {
  await fsp.rm(dir, { recursive: true, force: true });
}

function toolResultContent(start, toolName) {
  for (const message of start?.delta_messages ?? []) {
    for (const part of message.parts ?? []) {
      const result = part.tool_result;
      if (result?.name === toolName) return result;
    }
  }
  return undefined;
}

function spillPathFromText(text) {
  const match = String(text ?? '').match(/full log at ([^\]\n]+) \.\.\./);
  return match?.[1];
}

/**
 * A scripted worker client recording Append chunks verbatim. A script step is one round:
 * either `{ name, args }` or `{ calls: [{ name, args }, …] }` for a multi-tool round; an
 * `args` function receives the accumulated `starts`, `appends` and `appendChunkLogs` so a
 * later round can read a spill path returned by an earlier one.
 */
function scriptedClient(script, options = {}) {
  const starts = [];
  const appends = [];
  const deletes = [];
  const appendChunkLogs = [];
  let appendCalls = 0;
  const resolveArgs = (raw) => (typeof raw === 'function'
    ? raw({ starts, appends, appendChunkLogs })
    : (raw ?? {}));
  const client = {
    async *sessionTurn(start) {
      starts.push(start);
      const step = script[starts.length - 1];
      if (step === undefined) throw new Error(`unexpected worker round ${starts.length}`);
      const calls = Array.isArray(step.calls) ? step.calls : [{ name: step.name, args: step.args }];
      for (let index = 0; index < calls.length; index += 1) {
        const call = calls[index];
        const argsJson = JSON.stringify(resolveArgs(call.args));
        yield {
          tool_call_delta: {
            call_index: index,
            id: call.id ?? `call-${starts.length}-${index + 1}`,
            name: call.name,
            arguments_delta: argsJson,
            completed: true,
            arguments_json: argsJson,
          },
        };
      }
      yield {
        completed: {
          continuation: { continuation_id: step.continuation ?? `worker-cont-${starts.length}` },
          finish_reason: 'tool_calls',
          prompt_tokens: 10,
          reused_tokens: 5,
          output_tokens: 2,
        },
      };
    },
    async append(header, chunks) {
      appendCalls += 1;
      const recorded = [];
      appendChunkLogs.push(recorded);
      for await (const chunk of chunks) {
        recorded.push({ text: chunk.text, flush_prefill: chunk.flush_prefill, at: Date.now() });
        if (typeof options.onChunk === 'function') options.onChunk(chunk, recorded, appendCalls);
      }
      if (options.appendError !== undefined) {
        const error = typeof options.appendError === 'function'
          ? options.appendError(appendCalls)
          : options.appendError;
        throw error;
      }
      const id = `append-cont-${appends.length + 1}`;
      appends.push({
        header,
        chunks: recorded,
        text: recorded.map(chunk => chunk.text).join(''),
        id,
      });
      return { continuation: { continuation_id: id } };
    },
    async deleteContinuation(id) {
      deletes.push(id);
    },
  };
  const service = {
    client,
    adapter: { async capabilities() { return CAPS; } },
  };
  return { service, starts, appends, deletes, appendChunkLogs };
}

function runScripted({
  service,
  kind = 'scout',
  assignment,
  repoRoot,
  signal,
  onProgress,
  onControl,
}) {
  const role = kind === 'modify' ? 'modify' : 'scout';
  const callId = `call-${role}`;
  return runWorker({
    service,
    kind,
    assignment,
    allTurnCalls: [{ id: callId, name: role, arguments: '{}', continuationId: 'trunk-cont' }],
    activeCallId: callId,
    repoRoot,
    signal: signal ?? new AbortController().signal,
    onProgress,
    onControl,
  });
}

function appendText(fake, index = 0) {
  return (fake.appendChunkLogs[index] ?? []).map(chunk => chunk.text).join('');
}

test('shell streaming constants match the bounded head/tail/flush contract', () => {
  assert.equal(SHELL_LIVE_HEAD_BUDGET, 24 * 1024);
  assert.equal(SHELL_SPILL_TAIL_BYTES, 8 * 1024);
  assert.equal(SHELL_FLUSH_CHUNK_BYTES, 4 * 1024);
  assert.equal(SHELL_FLUSH_INTERVAL_MS, 250);
  assert.equal(SHELL_SPILL_MAX_BYTES, 64 * 1024 * 1024);
});

test('single-shell Append sends the exact bounded result for empty, small and non-zero exits', { timeout: 30_000 }, async (t) => {
  const repo = await makeRepo();
  try {
    const probe = makeWorkspace(repo);
    if (!(await requireOverlayShell(t, probe))) return;
    await probe.dispose();
    const assignment = 'append equivalence mission';
    const trailer = scoutTrailer(assignment);
    const cases = [
      { name: 'empty', command: 'true', result: '\n[exit code: 0]' },
      { name: 'small', command: 'printf hello', result: 'hello\n[exit code: 0]' },
      { name: 'non-zero', command: 'printf bad; exit 3', result: 'bad\n[exit code: 3]' },
    ];
    for (const entry of cases) {
      const fake = scriptedClient([
        {
          name: 'shell',
          args: { command: entry.command, cwd: '.', timeout_seconds: 15 },
          continuation: 'worker-cont-1',
        },
        {
          name: 'finish',
          args: { success: true, summary: `${entry.name} done`, pins: [], image_pins: [] },
          continuation: 'worker-cont-2',
        },
      ]);
      const result = await runScripted({ service: fake.service, assignment, repoRoot: repo });
      assert.match(result, /^success: true/, `${entry.name}: ${result}`);
      assert.equal(fake.appends.length, 1, `${entry.name}: one eager Append`);
      const chunks = fake.appendChunkLogs[0];
      assert.ok(chunks.length >= 1);
      assert.equal(chunks[chunks.length - 1].flush_prefill, false, `${entry.name}: final chunk flushes no prefill`);
      const expected = `${entry.result}${trailer}`;
      assert.equal(fake.appends[0].text, expected, `${entry.name}: Append text equals the bounded tool result`);
      if (entry.name !== 'non-zero') {
        assert.equal(fake.starts[1].parent_continuation_id, fake.appends[0].id);
        assert.deepEqual(fake.starts[1].delta_messages, []);
      } else {
        assert.equal(fake.starts[1].parent_continuation_id, 'worker-cont-1');
        const delta = toolResultContent(fake.starts[1], 'shell');
        assert.equal(delta.content, expected);
        assert.equal(delta.is_error, true);
        assert.ok(fake.deletes.includes(fake.appends[0].id), 'an error outcome deletes the Append continuation');
      }
    }
  } finally {
    await cleanupDir(repo);
  }
});

test('single-shell worker uses real loopback gRPC Append and continues from its continuation', { timeout: 30_000 }, async (t) => {
  const repo = await makeRepo('flare-real-append-');
  let server;
  let client;
  try {
    const probe = makeWorkspace(repo);
    if (!(await requireOverlayShell(t, probe))) return;
    await probe.dispose();

    const assignment = 'real loopback append mission';
    const trailer = scoutTrailer(assignment);
    const starts = [];
    const appends = [];
    const deletes = [];
    server = await startContinuationServer({
      session(call) {
        call.on('error', () => {});
        call.on('data', (event) => {
          if (!event.start) return;
          starts.push(event.start);
          const round = starts.length;
          const toolCall = round === 1
            ? {
                id: 'shell-call-1',
                name: 'shell',
                args: { command: "printf 'r%.0s' {1..5000}; sleep 0.35", cwd: '.', timeout_seconds: 15 },
              }
            : {
                id: 'finish-call-2',
                name: 'finish',
                args: { success: true, summary: 'real append done', pins: [], image_pins: [] },
              };
          const args = JSON.stringify(toolCall.args);
          call.write({
            sequence: 1,
            tool_call_delta: {
              call_index: 0,
              id: toolCall.id,
              name: toolCall.name,
              arguments_delta: args,
              completed: true,
              arguments_json: args,
            },
          });
          call.write({
            sequence: 2,
            completed: {
              continuation: { continuation_id: `worker-cont-${round}` },
              finish_reason: 'tool_calls',
              prompt_tokens: 100 + round,
              reused_tokens: 90,
              output_tokens: 10,
            },
          });
        });
      },
      append(call, callback) {
        const frames = [];
        call.on('error', () => {});
        call.on('data', (frame) => { frames.push(frame); });
        call.on('end', () => {
          const header = frames.find(frame => frame.header)?.header;
          const chunks = frames
            .filter(frame => frame.chunk)
            .map(frame => ({ text: frame.chunk.text, flush_prefill: frame.chunk.flush_prefill }));
          appends.push({ header, chunks });
          callback(null, {
            continuation: {
              continuation_id: 'append-cont-real-1',
              parent_continuation_id: header?.parent_continuation_id ?? '',
              model_id: 'local-model',
            },
            prompt_tokens: 200,
            reused_tokens: 180,
            elapsed_ms: 12,
          });
        });
      },
      deleteContinuation(call, callback) {
        deletes.push(call.request.continuation_id);
        callback(null, { deleted: true, evicted_checkpoints: 0, evicted_pages: 0 });
      },
    });

    client = new FlareClient({ baseURL: server.url, timeoutMs: 5000 });
    const service = {
      client,
      adapter: { async capabilities() { return CAPS; } },
    };
    const result = await runWorker({
      service,
      kind: 'scout',
      assignment,
      allTurnCalls: [{ id: 'call-scout', name: 'scout', arguments: '{}', continuationId: 'trunk-cont' }],
      activeCallId: 'call-scout',
      repoRoot: repo,
      signal: new AbortController().signal,
    });

    assert.match(result, /^success: true/, result);
    assert.match(result, /real append done/);
    assert.equal(starts.length, 2, 'the worker ran the shell round then the finish round');
    assert.equal(starts[0].parent_continuation_id, 'trunk-cont');
    assert.equal(starts[1].parent_continuation_id, 'append-cont-real-1', 'follow-up Session continues the appended continuation');
    assert.deepEqual(starts[1].delta_messages, [], 'a successful real Append sends no fallback deltas');

    assert.equal(appends.length, 1, 'one real Append RPC was opened over HTTP/2 gRPC');
    const { header, chunks } = appends[0];
    assert.ok(header, 'Append header arrived');
    assert.equal(header.parent_continuation_id, 'worker-cont-1', 'Append continues the completed single-shell turn');
    assert.equal(header.role, 'ROLE_TOOL');
    assert.equal(header.tool_call_id, 'shell-call-1');
    assert.equal(header.tool_name, 'shell');
    assert.equal(header.ephemeral_prefix_cache, true);
    assert.ok(chunks.length >= 2, `expected live head and final footer chunks, got ${JSON.stringify(chunks)}`);
    assert.ok(chunks.slice(0, -1).every(chunk => chunk.flush_prefill === true), 'head chunk(s) flush prefill');
    assert.equal(chunks[chunks.length - 1].flush_prefill, false, 'final chunk flushes no prefill');
    assert.match(chunks[chunks.length - 1].text, /\[exit code: 0\]/);
    const expected = `${'r'.repeat(5000)}\n[exit code: 0]${trailer}`;
    assert.equal(chunks.map(chunk => chunk.text).join(''), expected, 'Append stream matches outcome.content byte-for-byte');
    assert.ok(deletes.includes('append-cont-real-1'), 'the superseded appended continuation is evicted');
  } finally {
    client?.close();
    if (server !== undefined) await server.close();
    await cleanupDir(repo);
  }
});

test('single-shell Append flushes pending head at 4 KiB while the command runs and keeps medium output bounded', { timeout: 30_000 }, async (t) => {
  const repo = await makeRepo();
  try {
    const probe = makeWorkspace(repo);
    if (!(await requireOverlayShell(t, probe))) return;
    await probe.dispose();
    const assignment = 'medium mission';
    const trailer = scoutTrailer(assignment);
    const output = `${'m'.repeat(8192)}`;
    const fake = scriptedClient([
      {
        name: 'shell',
        args: {
          command: `printf 'm%.0s' {1..5000}; sleep 0.35; printf 'm%.0s' {1..3192}`,
          cwd: '.',
          timeout_seconds: 15,
        },
        continuation: 'worker-cont-1',
      },
      {
        name: 'finish',
        args: { success: true, summary: 'medium done', pins: [], image_pins: [] },
        continuation: 'worker-cont-2',
      },
    ]);
    const result = await runScripted({ service: fake.service, assignment, repoRoot: repo });
    assert.match(result, /^success: true/, result);
    assert.equal(fake.appends.length, 1);
    const chunks = fake.appendChunkLogs[0];
    assert.ok(chunks.length >= 2, `expected an intermediate flush, got ${JSON.stringify(chunks)}`);
    assert.equal(chunks[0].flush_prefill, true, 'the 4 KiB threshold flushes with flush_prefill: true');
    assert.equal(chunks[chunks.length - 1].flush_prefill, false);
    assert.ok(chunks[chunks.length - 1].at - chunks[0].at >= 50, 'the first flush lands while the command is still running');
    const expected = `${output}\n[exit code: 0]${trailer}`;
    assert.equal(fake.appends[0].text, expected);
    assert.ok(!fake.appends[0].text.includes('bytes omitted'), 'medium output stays within the head budget');
    assert.equal(fake.starts[1].parent_continuation_id, fake.appends[0].id);
  } finally {
    await cleanupDir(repo);
  }
});

test('single-shell Append flushes quiet output on the 250 ms timer and strips split ANSI plus UTF-8 chunks', { timeout: 30_000 }, async (t) => {
  const repo = await makeRepo();
  try {
    const probe = makeWorkspace(repo);
    if (!(await requireOverlayShell(t, probe))) return;
    await probe.dispose();
    const assignment = 'timer mission';
    const trailer = scoutTrailer(assignment);
    const fake = scriptedClient([
      {
        name: 'shell',
        args: {
          command: "printf '\\033[3'; sleep 0.12; printf '1mred \\033[0m'; printf '\\342\\202'; sleep 0.15; printf '\\254 done'; sleep 0.35; printf '!'",
          cwd: '.',
          timeout_seconds: 15,
        },
        continuation: 'worker-cont-1',
      },
      {
        name: 'finish',
        args: { success: true, summary: 'timer done', pins: [], image_pins: [] },
        continuation: 'worker-cont-2',
      },
    ]);
    const result = await runScripted({ service: fake.service, assignment, repoRoot: repo });
    assert.match(result, /^success: true/, result);
    assert.equal(fake.appends.length, 1);
    const chunks = fake.appendChunkLogs[0];
    assert.ok(chunks.length >= 2, `expected timer and final chunks, got ${JSON.stringify(chunks)}`);
    assert.equal(chunks[0].flush_prefill, true, 'quiet output flushes on the 250 ms timer');
    assert.equal(chunks[0].text, 'red € done', 'split escapes and split UTF-8 codepoints are repaired before streaming');
    assert.equal(chunks[chunks.length - 1].flush_prefill, false);
    assert.ok(chunks[chunks.length - 1].at - chunks[0].at >= 100, 'the timer flush precedes command completion');
    assert.equal(fake.appends[0].text, `red € done!\n[exit code: 0]${trailer}`);
    assert.ok(!fake.appends[0].text.includes('\u001b'));
    assert.ok(!fake.appends[0].text.includes('\uFFFD'));
  } finally {
    await cleanupDir(repo);
  }
});

test('single-shell Append streams a bounded huge result, spills full output and lets the next round read it', { timeout: 30_000 }, async (t) => {
  const repo = await makeRepo();
  try {
    const probe = makeWorkspace(repo);
    if (!(await requireOverlayShell(t, probe))) return;
    await probe.dispose();
    const assignment = 'huge mission';
    const trailer = scoutTrailer(assignment);
    const line = '0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ\n';
    const full = line.repeat(2000);
    assert.equal(full.length, 126_000);
    const fake = scriptedClient([
      {
        name: 'shell',
        args: {
          command: "yes '0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ' | head -n 2000",
          cwd: '.',
          timeout_seconds: 15,
        },
        continuation: 'worker-cont-1',
      },
      {
        name: 'read',
        args: (state) => {
          const spillPath = spillPathFromText(appendText({ appendChunkLogs: state.appendChunkLogs }));
          assert.ok(spillPath, 'the Append footer named a spill log');
          return { path: spillPath, start_line: 3, end_line: 5 };
        },
        continuation: 'worker-cont-2',
      },
      {
        name: 'finish',
        args: { success: true, summary: 'huge done', pins: [], image_pins: [] },
        continuation: 'worker-cont-3',
      },
    ]);
    const result = await runScripted({ service: fake.service, assignment, repoRoot: repo });
    assert.match(result, /^success: true/, result);
    assert.equal(fake.appends.length, 1);
    const chunks = fake.appendChunkLogs[0];
    assert.ok(chunks.length >= 2);
    assert.equal(chunks[chunks.length - 1].flush_prefill, false);
    assert.ok(chunks.slice(0, -1).some(chunk => chunk.flush_prefill === true), 'the live head was prefilled');
    const text = fake.appends[0].text;
    const spillPath = spillPathFromText(text);
    assert.ok(spillPath, text.slice(SHELL_LIVE_HEAD_BUDGET - 20, SHELL_LIVE_HEAD_BUDGET + 200));
    assert.match(spillPath, /\/shell-spills\/call-1-1-\d+\.log$/);
    const omitted = full.length - SHELL_LIVE_HEAD_BUDGET - SHELL_SPILL_TAIL_BYTES;
    const expected = full.slice(0, SHELL_LIVE_HEAD_BUDGET)
      + `\n[... ${omitted} bytes omitted, full log at ${spillPath} ...]\n`
      + full.slice(-SHELL_SPILL_TAIL_BYTES)
      + `\n[exit code: 0]${trailer}`;
    assert.equal(text, expected, 'concatenated Append text equals the exact bounded tool result');
    assert.ok(Buffer.byteLength(text, 'utf8') < 34 * 1024, `bounded Append was ${Buffer.byteLength(text, 'utf8')} bytes`);
    assert.equal(fake.starts[1].parent_continuation_id, fake.appends[0].id);
    assert.deepEqual(fake.starts[1].delta_messages, [], 'a successful Append round sends no fallback deltas');

    // The next round read lines 3-5 from the registered spill log through the worker's
    // own `read` tool; the read result rides ordinary deltas because it is not a shell.
    const readResult = toolResultContent(fake.starts[2], 'read');
    assert.ok(readResult, 'the read round answered with a tool result');
    assert.equal(readResult.is_error, false, readResult.content);
    assert.match(readResult.content, new RegExp(`\\[${spillPath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}: lines 3-5 of 2000\\]`));
    assert.match(readResult.content, /L3: 0123456789/);
    assert.match(readResult.content, /L5: 0123456789/);
    assert.ok(!readResult.content.includes('L6:'));

    // The worker disposed its workspace: the spill log and its directory are gone.
    assert.equal(fs.existsSync(spillPath), false);
    assert.equal(fs.existsSync(path.dirname(spillPath)), false);
  } finally {
    await cleanupDir(repo);
  }
});

test('single-shell Append failure falls back to nextDeltas and deletes a partial continuation', { timeout: 30_000 }, async (t) => {
  const repo = await makeRepo();
  try {
    const probe = makeWorkspace(repo);
    if (!(await requireOverlayShell(t, probe))) return;
    await probe.dispose();
    const assignment = 'fallback mission';
    const trailer = scoutTrailer(assignment);
    const expected = `hello\n[exit code: 0]${trailer}`;
    const errorShapes = [
      () => {
        const error = new Error('append stream broke');
        error.continuation = { continuation_id: 'append-partial-1' };
        return { error, partialId: 'append-partial-1' };
      },
      () => {
        const error = new Error('append stream broke');
        error.continuation_id = 'append-partial-2';
        return { error, partialId: 'append-partial-2' };
      },
    ];
    for (const makeError of errorShapes) {
      const { error, partialId } = makeError();
      const fake = scriptedClient([
        {
          name: 'shell',
          args: { command: 'printf hello', cwd: '.', timeout_seconds: 15 },
          continuation: 'worker-cont-1',
        },
        {
          name: 'finish',
          args: { success: true, summary: 'fallback done', pins: [], image_pins: [] },
          continuation: 'worker-cont-2',
        },
      ], { appendError: error });
      const result = await runScripted({ service: fake.service, assignment, repoRoot: repo });
      assert.match(result, /^success: true/, result);
      assert.equal(fake.appends.length, 0, 'the failed Append is not adopted');
      assert.equal(appendText(fake), expected, 'the streamed chunks still carried the exact tool result');
      assert.equal(fake.starts[1].parent_continuation_id, 'worker-cont-1');
      const delta = toolResultContent(fake.starts[1], 'shell');
      assert.equal(delta.content, expected, 'the fallback nextDeltas result equals outcome.content plus trailers');
      assert.equal(delta.is_error, false);
      assert.ok(fake.deletes.includes(partialId), `the partially returned continuation ${partialId} is deleted`);
    }
  } finally {
    await cleanupDir(repo);
  }
});

test('a streamed head that is not a prefix of outcome.content aborts Append and falls back', async () => {
  const repo = await makeRepo();
  const originalShell = OverlayWorkspace.prototype.shell;
  try {
    const streamedHead = 's'.repeat(SHELL_FLUSH_CHUNK_BYTES + 16);
    OverlayWorkspace.prototype.shell = async function fakeShell(_command, _cwd, _timeout, _signal, onOutput) {
      if (typeof onOutput === 'function') onOutput(streamedHead);
      return { content: 'different-content\n[exit code: 0]', summary: 'Run', isError: false, exitCode: 0 };
    };
    const assignment = 'mismatch mission';
    const trailer = scoutTrailer(assignment);
    const fake = scriptedClient([
      { name: 'shell', args: { command: 'anything', cwd: '.', timeout_seconds: 15 }, continuation: 'worker-cont-1' },
      { name: 'finish', args: { success: true, summary: 'mismatch done', pins: [], image_pins: [] }, continuation: 'worker-cont-2' },
    ]);
    const result = await runScripted({ service: fake.service, assignment, repoRoot: repo });
    assert.match(result, /^success: true/, result);
    assert.equal(fake.appends.length, 1);
    assert.ok(fake.deletes.includes('append-cont-1'));
    assert.equal(appendText(fake), streamedHead, 'no corrupted suffix is appended after the mismatched head');
    assert.equal(fake.starts[1].parent_continuation_id, 'worker-cont-1');
    const delta = toolResultContent(fake.starts[1], 'shell');
    assert.equal(delta.content, `different-content\n[exit code: 0]${trailer}`);
  } finally {
    OverlayWorkspace.prototype.shell = originalShell;
    await cleanupDir(repo);
  }
});

test('a timed-out shell still streams the exact footer/tail result and cleans its spill dir', { timeout: 30_000 }, async (t) => {
  const repo = await makeRepo();
  try {
    const probe = makeWorkspace(repo);
    if (!(await requireOverlayShell(t, probe))) return;
    await probe.dispose();
    const assignment = 'timeout mission';
    const trailer = scoutTrailer(assignment);
    const fake = scriptedClient([
      {
        name: 'shell',
        args: {
          command: "awk 'BEGIN { for (i = 0; i < 40000; i++) printf \"t\" }'; sleep 5",
          cwd: '.',
          timeout_seconds: 1,
        },
        continuation: 'worker-cont-1',
      },
      {
        name: 'finish',
        args: { success: true, summary: 'timeout observed', pins: [], image_pins: [] },
        continuation: 'worker-cont-2',
      },
    ]);
    const result = await runScripted({ service: fake.service, assignment, repoRoot: repo });
    assert.match(result, /^success: true/, result);
    const delta = toolResultContent(fake.starts[1], 'shell');
    assert.ok(delta, 'the worker continued from the timeout tool result');
    assert.equal(delta.is_error, true);
    assert.ok(delta.content.endsWith(`[timed out after 1s; exit code: 124]${trailer}`));
    assert.equal(appendText(fake), delta.content, 'the Append stream equals the exact timed-out bounded result');
    assert.ok(fake.deletes.includes('append-cont-1'));
    const spillPath = spillPathFromText(delta.content);
    assert.ok(spillPath);
    assert.equal(fs.existsSync(spillPath), false, 'the spill log is removed with the timed-out worker workspace');
    assert.equal(fs.existsSync(path.dirname(spillPath)), false);
  } finally {
    await cleanupDir(repo);
  }
});

test('an interrupted single-shell round streams the exact interrupted tool result and deletes its Append continuation', { timeout: 30_000 }, async (t) => {
  const repo = await makeRepo();
  let workerPromise;
  const outer = new AbortController();
  try {
    const probe = makeWorkspace(repo);
    if (!(await requireOverlayShell(t, probe))) return;
    await probe.dispose();
    const assignment = 'interrupt mission';
    const trailer = scoutTrailer(assignment);
    const fake = scriptedClient([
      {
        name: 'shell',
        args: { command: 'sleep 30', cwd: '.', timeout_seconds: 30 },
        continuation: 'worker-cont-1',
      },
      {
        name: 'finish',
        args: { success: true, summary: 'interrupt observed', pins: [], image_pins: [] },
        continuation: 'worker-cont-2',
      },
    ]);
    let control;
    let shellStarted = false;
    workerPromise = runScripted({
      service: fake.service,
      assignment,
      repoRoot: repo,
      signal: outer.signal,
      onProgress: (event) => {
        if (event.phase === 'tool' && event.tool === 'shell') shellStarted = true;
      },
      onControl: (handle) => { control = handle; },
    });
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline && !(control !== undefined && shellStarted && control.hasRunningTool())) {
      await new Promise(resolve => { setTimeout(resolve, 10); });
    }
    assert.ok(control !== undefined && control.hasRunningTool(), 'the shell tool is running before the interrupt');
    assert.equal(control.interruptTools(), true);
    const result = await workerPromise;
    assert.match(result, /^success: true/, result);
    const delta = toolResultContent(fake.starts[1], 'shell');
    assert.ok(delta);
    assert.equal(delta.is_error, true);
    assert.match(delta.content, /Interrupted by user/);
    assert.ok(delta.content.endsWith(trailer));
    assert.equal(appendText(fake), delta.content, 'the Append stream equals the exact interrupted tool result');
    assert.equal(fake.starts[1].parent_continuation_id, 'worker-cont-1');
    assert.equal(fake.appends.length, 1);
    assert.ok(fake.deletes.includes('append-cont-1'));
  } finally {
    outer.abort();
    await workerPromise?.catch(() => {});
    await cleanupDir(repo);
  }
});

test('cancelling a worker removes its spill log and directory before returning', { timeout: 30_000 }, async (t) => {
  const repo = await makeRepo();
  const outer = new AbortController();
  let workerPromise;
  try {
    const probe = makeWorkspace(repo);
    if (!(await requireOverlayShell(t, probe))) return;
    await probe.dispose();
    const fake = scriptedClient([
      {
        name: 'shell',
        args: {
          command: "awk 'BEGIN { for (i = 0; i < 800; i++) printf \"cancel-line-%04d %s\\n\", i, \"abcdefghijklmnopqrstuvwxyz0123456789abcdefghijklmnopqrstuvwxyz\" }'; sleep 30",
          cwd: '.',
          timeout_seconds: 30,
        },
        continuation: 'worker-cont-1',
      },
      {
        name: 'finish',
        args: { success: true, summary: 'unreachable after cancel', pins: [], image_pins: [] },
        continuation: 'worker-cont-2',
      },
    ]);
    let outputBytes = 0;
    workerPromise = runScripted({
      service: fake.service,
      assignment: 'cancel mission',
      repoRoot: repo,
      signal: outer.signal,
      onProgress: (event) => {
        if (event.phase === 'output') {
          outputBytes += event.text.length;
          if (outputBytes >= 30_000 && !outer.signal.aborted) outer.abort();
        }
      },
    });
    const result = await workerPromise;
    assert.match(result, /^success: false\nSummary: cancelled/s, result);
    const text = appendText(fake);
    assert.match(text, /\[cancelled; exit code: 130\]/);
    const spillPath = spillPathFromText(text);
    assert.ok(spillPath, 'the cancelled shell had already spilled past 24 KiB');
    assert.equal(fs.existsSync(spillPath), false);
    assert.equal(fs.existsSync(path.dirname(spillPath)), false);
  } finally {
    outer.abort();
    await workerPromise?.catch(() => {});
    await cleanupDir(repo);
  }
});

test('shell keeps no spill log within the 24 KiB head budget, including exactly at the boundary', { timeout: 30_000 }, async (t) => {
  const repo = await makeRepo();
  try {
    const workspace = makeWorkspace(repo, { readOnly: true });
    if (!(await requireOverlayShell(t, workspace))) return;
    const small = await workspace.shell('printf small', '.', 30, undefined, undefined, { callId: 'small-call' });
    assert.equal(small.isError, false, small.content);
    assert.equal(small.content, 'small\n[exit code: 0]');
    assert.equal(small.spillLogPath, undefined);
    assert.equal(workspace.spillLogs.size, 0);
    assert.equal(fs.existsSync(path.join(workspace.root, 'shell-spills')), false, 'no spill directory is created for small output');

    const boundary = await workspace.shell(
      `awk 'BEGIN { for (i = 0; i < ${SHELL_LIVE_HEAD_BUDGET}; i++) printf "b" }'`,
      '.', 30, undefined, undefined, { callId: 'boundary-call' },
    );
    assert.equal(boundary.isError, false, boundary.content);
    assert.equal(boundary.content, `${'b'.repeat(SHELL_LIVE_HEAD_BUDGET)}\n[exit code: 0]`);
    assert.equal(boundary.spillLogPath, undefined);
    assert.equal(workspace.spillLogs.size, 0);
    assert.equal(fs.existsSync(path.join(workspace.root, 'shell-spills')), false, 'exactly 24 KiB stays in the head');
  } finally {
    await cleanupDir(repo);
  }
});

test('shell spills full output from byte 0 to a 0600 log in a 0700 directory with a safe name', { timeout: 30_000 }, async (t) => {
  const repo = await makeRepo();
  try {
    const workspace = makeWorkspace(repo, { readOnly: true });
    if (!(await requireOverlayShell(t, workspace))) return;
    const totalBytes = 40_000;
    const result = await workspace.shell(
      `awk 'BEGIN { for (i = 0; i < ${totalBytes}; i++) printf "z" }'`,
      '.', 30, undefined, undefined, { callId: 'call/../../weird id!' },
    );
    assert.equal(result.isError, false, result.content);
    assert.ok(result.spillLogPath, 'output over 24 KiB creates a spill log');
    const spillPath = result.spillLogPath;
    const spillDir = path.dirname(spillPath);
    assert.equal(spillDir, path.join(workspace.root, 'shell-spills'));
    assert.equal(fs.statSync(spillDir).mode & 0o777, 0o700, 'spill directory is private 0700');
    assert.equal(fs.statSync(spillPath).mode & 0o777, 0o600, 'spill file is 0600');
    assert.match(path.basename(spillPath), /^call_\.\._\.\._weird_id_-\d+\.log$/);
    assert.equal(path.relative(workspace.repoRoot, spillPath).startsWith('..'), true);
    assert.equal(workspace.spillLogs.has(spillPath), true, 'the canonical spill path is registered');
    const full = 'z'.repeat(totalBytes);
    assert.equal(fs.readFileSync(spillPath, 'utf8'), full, 'the spill log contains the full raw output from byte 0');
    const omitted = totalBytes - SHELL_LIVE_HEAD_BUDGET - SHELL_SPILL_TAIL_BYTES;
    assert.equal(
      result.content,
      `${'z'.repeat(SHELL_LIVE_HEAD_BUDGET)}\n[... ${omitted} bytes omitted, full log at ${spillPath} ...]\n`
        + `${'z'.repeat(SHELL_SPILL_TAIL_BYTES)}\n[exit code: 0]`,
    );
    assert.deepEqual(
      (await fsp.readdir(spillDir)).sort(),
      [path.basename(spillPath)],
      'the private spill dir holds only the created log',
    );
  } finally {
    await cleanupDir(repo);
  }
});

test('read accepts exact registered spill logs with offsets in read-only and modify workspaces', { timeout: 30_000 }, async (t) => {
  const repo = await makeRepo();
  try {
    for (const readOnly of [true, false]) {
      const workspace = makeWorkspace(repo, { readOnly });
      if (!(await requireOverlayShell(t, workspace))) return;
      const result = await workspace.shell(
        "yes 'spill-line-0123456789abcdefghijklmnopqrstuvwxyz' | head -n 800",
        '.', 30, undefined, undefined, { callId: `read-spill-${readOnly ? 'ro' : 'rw'}` },
      );
      assert.equal(result.isError, false, result.content);
      assert.ok(result.spillLogPath);
      const spillPath = result.spillLogPath;
      const lines = await workspace.read(spillPath, 20, 25);
      assert.equal(lines.isError, false, lines.content);
      assert.equal(lines.summary, `${spillPath}:20-25 (6 lines)`);
      assert.match(lines.content, new RegExp(`^\\[${spillPath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}: lines 20-25 of 800\\]\\n`));
      const numbered = lines.content.split('\n').filter(line => /^L\d+: /.test(line));
      assert.equal(numbered.length, 6);
      assert.match(numbered[0], /^L20: spill-line-0123456789/);
      assert.match(numbered[5], /^L25: spill-line-0123456789/);

      const first = await workspace.read(spillPath, 1, 2);
      assert.equal(first.isError, false, first.content);
      assert.match(first.content, /L1: spill-line-0123456789/);
      assert.match(first.content, /\nL2: spill-line-0123456789/);
      assert.ok(!first.content.includes('L3:'));

      await workspace.dispose();
      assert.equal(fs.existsSync(spillPath), false);
      assert.equal(fs.existsSync(path.dirname(spillPath)), false);
      assert.equal(workspace.spillLogs.size, 0);
    }
  } finally {
    await cleanupDir(repo);
  }
});

test('unregistered spill paths and outside files are rejected by read, and edit/write reject registered logs', { timeout: 30_000 }, async (t) => {
  const repo = await makeRepo();
  const outside = await fsp.mkdtemp(path.join(os.tmpdir(), 'flare-piece2-out-'));
  try {
    await fsp.writeFile(path.join(outside, 'secret.txt'), 'outside secret\n');
    const workspace = makeWorkspace(repo);
    if (!(await requireOverlayShell(t, workspace))) return;
    const seen = [];
    workspace.setAuthorizer(async (action) => {
      seen.push(action);
      return { ok: true };
    });
    const result = await workspace.shell(
      "yes 'guard-line-0123456789abcdefghijklmnopqrstuvwxyz' | head -n 800",
      '.', 30, undefined, undefined, { callId: 'guard-call' },
    );
    assert.ok(result.spillLogPath);
    const spillPath = result.spillLogPath;
    const spillDir = path.dirname(spillPath);
    seen.length = 0; // the shell command itself was authorized above
    const ok = await workspace.read(spillPath, 1, 1);
    assert.equal(ok.isError, false, ok.content);
    assert.equal(seen.length, 0, 'a registered spill read bypasses external authorization');

    const rogue = path.join(spillDir, 'rogue.log');
    await fsp.writeFile(rogue, 'rogue\n');
    const rogueRead = await workspace.read(rogue);
    assert.equal(rogueRead.isError, true);
    assert.match(rogueRead.content, /registered shell spill log/);
    assert.equal(seen.length, 0, 'unregistered spill-dir paths are rejected before the authorizer');

    const dirRead = await workspace.read(spillDir);
    assert.equal(dirRead.isError, true);

    const upperFile = path.join(workspace.upper, 'secret.txt');
    await fsp.writeFile(upperFile, 'upper\n');
    const upperRead = await workspace.read(upperFile);
    assert.equal(upperRead.isError, true);
    assert.match(upperRead.content, /registered shell spill log/);
    assert.equal(seen.length, 0);

    // An unregistered file outside the repository is rejected by the default (no
    // authorizer) containment policy; an authorizer decision is still required for the
    // ordinary external-read path.
    const plain = makeWorkspace(repo);
    const outsideRead = await plain.read(path.join(outside, 'secret.txt'));
    assert.equal(outsideRead.isError, true);
    assert.match(outsideRead.content, /external read refused without an authorizer/);
    await plain.dispose();

    // Even with an allow-all authorizer, `edit` and `write` refuse spill paths (and any
    // path inside the worker temp tree) without consulting it.
    const edit = await workspace.edit(spillPath, 'guard-line', 'pwned');
    assert.equal(edit.isError, true);
    assert.match(edit.content, /outside the repository|read-only/);
    const write = await workspace.write(spillPath, 'pwned');
    assert.equal(write.isError, true);
    assert.match(write.content, /outside the repository|read-only/);
    assert.equal(seen.length, 0, 'edit/write spill rejections happen before external authorization');
    assert.match(fs.readFileSync(spillPath, 'utf8'), /^guard-line-0123456789/);

    // A final-component symlink cannot redirect a read even when its target is registered.
    const backup = path.join(spillDir, 'backup.log');
    fs.renameSync(spillPath, backup);
    fs.symlinkSync(path.join(outside, 'secret.txt'), spillPath);
    const symlinked = await workspace.read(spillPath);
    assert.equal(symlinked.isError, true, 'O_NOFOLLOW rejects a replaced spill file');
    fs.unlinkSync(spillPath);
    fs.renameSync(backup, spillPath);
    const linkToRegistered = path.join(spillDir, 'link.log');
    fs.symlinkSync(spillPath, linkToRegistered);
    const linkedRead = await workspace.read(linkToRegistered);
    assert.equal(linkedRead.isError, true, 'an unregistered symlink in the spill dir never becomes a spill read');
  } finally {
    await cleanupDir(repo);
    await cleanupDir(outside);
  }
});

test('spill output stops at spillMaxBytes and appends a clear truncation notice', { timeout: 30_000 }, async (t) => {
  const repo = await makeRepo();
  try {
    const workspace = makeWorkspace(repo, { readOnly: true, spillMaxBytes: 1024 });
    if (!(await requireOverlayShell(t, workspace))) return;
    const result = await workspace.shell(
      "awk 'BEGIN { for (i = 0; i < 40000; i++) printf \"q\" }'",
      '.', 30, undefined, undefined, { callId: 'capped-call' },
    );
    assert.equal(result.isError, false, result.content);
    assert.ok(result.spillLogPath);
    const bytes = fs.readFileSync(result.spillLogPath);
    assert.equal(bytes.subarray(0, 1024).toString('utf8'), 'q'.repeat(1024));
    assert.ok(bytes.length > 1024 && bytes.length < 1024 + 256, `capped spill size ${bytes.length}`);
    assert.match(bytes.toString('utf8'), /\[shell spill log truncated at 1024 bytes; additional output omitted\]/);
    assert.equal(workspace.spillLogs.has(result.spillLogPath), true);
    const read = await workspace.read(result.spillLogPath, 1, 2);
    assert.equal(read.isError, false, read.content);
    assert.match(read.content, /shell spill log truncated at 1024 bytes/);
  } finally {
    await cleanupDir(repo);
  }
});

test('spill creation and write failures degrade to the omission notice without failing the shell', { timeout: 30_000 }, async (t) => {
  const repo = await makeRepo();
  try {
    const workspace = makeWorkspace(repo, { readOnly: true });
    if (!(await requireOverlayShell(t, workspace))) return;
    const totalBytes = 40_000;
    const omitted = totalBytes - SHELL_LIVE_HEAD_BUDGET - SHELL_SPILL_TAIL_BYTES;
    const fallback = `${'f'.repeat(SHELL_LIVE_HEAD_BUDGET)}\n... [${omitted} bytes omitted from shell output] ...\n`
      + `${'f'.repeat(SHELL_SPILL_TAIL_BYTES)}\n[exit code: 0]`;
    const originalOpen = workspace.openSpillLog.bind(workspace);

    // Creation returns undefined.
    workspace.openSpillLog = () => undefined;
    const noCreate = await workspace.shell(
      `awk 'BEGIN { for (i = 0; i < ${totalBytes}; i++) printf "f" }'`,
      '.', 30, undefined, undefined, { callId: 'no-create' },
    );
    assert.equal(noCreate.isError, false, noCreate.content);
    assert.equal(noCreate.spillLogPath, undefined);
    assert.equal(noCreate.content, fallback);
    assert.equal(workspace.spillLogs.size, 0);

    // Creation throws (EACCES simulation).
    workspace.openSpillLog = () => { throw new Error('EACCES simulated'); };
    const thrown = await workspace.shell(
      `awk 'BEGIN { for (i = 0; i < ${totalBytes}; i++) printf "f" }'`,
      '.', 30, undefined, undefined, { callId: 'open-throws' },
    );
    assert.equal(thrown.isError, false, thrown.content);
    assert.equal(thrown.spillLogPath, undefined);
    assert.equal(thrown.content, fallback);
    assert.equal(workspace.spillLogs.size, 0);

    // Write fails with ENOSPC (/dev/full): the partial spill is discarded and the shell
    // still succeeds with the omission notice.
    if (fs.existsSync('/dev/full')) {
      workspace.openSpillLog = () => {
        const dir = path.join(workspace.root, 'shell-spills');
        fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
        return { fd: fs.openSync('/dev/full', 'w'), path: path.join(dir, 'enospc.log') };
      };
      const enospc = await workspace.shell(
        `awk 'BEGIN { for (i = 0; i < ${totalBytes}; i++) printf "f" }'`,
        '.', 30, undefined, undefined, { callId: 'write-enospc' },
      );
      assert.equal(enospc.isError, false, enospc.content);
      assert.equal(enospc.spillLogPath, undefined);
      assert.equal(enospc.content, fallback);
      assert.equal(workspace.spillLogs.size, 0);
      assert.equal(fs.existsSync(path.join(workspace.root, 'shell-spills', 'enospc.log')), false);
    }
    workspace.openSpillLog = originalOpen;
  } finally {
    await cleanupDir(repo);
  }
});

test('spill logs and directory are removed on disposal after an error exit and cancellation', { timeout: 30_000 }, async (t) => {
  const repo = await makeRepo();
  try {
    const probe = makeWorkspace(repo);
    if (!(await requireOverlayShell(t, probe))) return;
    await probe.dispose();

    const errored = makeWorkspace(repo, { readOnly: true });
    const errorResult = await errored.shell(
      "yes 'error-line-0123456789abcdefghijklmnopqrstuvwxyz' | head -n 800; exit 5",
      '.', 30, undefined, undefined, { callId: 'error-call' },
    );
    assert.equal(errorResult.isError, true);
    assert.match(errorResult.content, /\[exit code: 5\]$/);
    assert.ok(errorResult.spillLogPath);
    assert.equal(fs.existsSync(errorResult.spillLogPath), true);
    await errored.dispose();
    assert.equal(fs.existsSync(errorResult.spillLogPath), false);
    assert.equal(fs.existsSync(path.dirname(errorResult.spillLogPath)), false);
    assert.equal(errored.spillLogs.size, 0);

    const cancelled = makeWorkspace(repo, { readOnly: true });
    const controller = new AbortController();
    let seenBytes = 0;
    const cancelledResult = await cancelled.shell(
      "awk 'BEGIN { for (i = 0; i < 800; i++) printf \"cancel-line-%04d %s\\n\", i, \"abcdefghijklmnopqrstuvwxyz0123456789abcdefghijklmnopqrstuvwxyz\" }'; sleep 5",
      '.', 30, controller.signal,
      (chunk) => {
        seenBytes += chunk.length;
        if (seenBytes >= 30_000 && !controller.signal.aborted) controller.abort();
      },
      { callId: 'cancel-call' },
    );
    assert.equal(cancelledResult.isError, true);
    assert.match(cancelledResult.content, /\[cancelled; exit code: 130\]$/);
    assert.ok(cancelledResult.spillLogPath, 'the spill log existed while the cancelled command was running');
    assert.equal(fs.existsSync(cancelledResult.spillLogPath), true);
    await cancelled.dispose();
    assert.equal(fs.existsSync(cancelledResult.spillLogPath), false);
    assert.equal(fs.existsSync(path.dirname(cancelledResult.spillLogPath)), false);
    assert.equal(cancelled.spillLogs.size, 0);
  } finally {
    await cleanupDir(repo);
  }
});

test('a multi-tool round gets spill logs and read access without opening single-shell Append', { timeout: 30_000 }, async (t) => {
  const repo = await makeRepo();
  try {
    await fsp.writeFile(path.join(repo, 'seed.txt'), 'seed\n');
    const probe = makeWorkspace(repo);
    if (!(await requireOverlayShell(t, probe))) return;
    await probe.dispose();
    const assignment = 'multi-tool spill mission';
    const trailer = scoutTrailer(assignment);
    const fake = scriptedClient([
      {
        calls: [
          {
            name: 'shell',
            args: {
              command: "yes 'multi-tool-spill-line-0123456789abcdefghijklmnopqrstuvwxyz' | head -n 800",
              cwd: '.',
              timeout_seconds: 15,
            },
          },
          { name: 'read', args: { path: 'seed.txt' } },
        ],
        continuation: 'worker-cont-1',
      },
      {
        name: 'read',
        args: (state) => {
          const shellStart = state.starts[1];
          const shellResult = toolResultContent(shellStart, 'shell');
          const spillPath = spillPathFromText(shellResult?.content);
          assert.ok(spillPath, 'the multi-tool shell result names its spill log');
          return { path: spillPath, start_line: 2, end_line: 4 };
        },
        continuation: 'worker-cont-2',
      },
      {
        name: 'finish',
        args: { success: true, summary: 'multi-tool done', pins: [], image_pins: [] },
        continuation: 'worker-cont-3',
      },
    ]);
    const result = await runScripted({ service: fake.service, assignment, repoRoot: repo });
    assert.match(result, /^success: true/, result);
    assert.equal(fake.appendChunkLogs.length, 0, 'a multi-tool round does not use single-shell Append');
    const shellResult = toolResultContent(fake.starts[1], 'shell');
    assert.ok(shellResult);
    assert.ok(shellResult.content.endsWith(`[exit code: 0]${trailer}`));
    const spillPath = spillPathFromText(shellResult.content);
    assert.ok(spillPath);
    const readResult = toolResultContent(fake.starts[2], 'read');
    assert.ok(readResult);
    assert.equal(readResult.is_error, false, readResult.content);
    assert.match(readResult.content, /lines 2-4 of 800/);
    assert.match(readResult.content, /L2: multi-tool-spill-line-0123456789/);
    assert.match(readResult.content, /L4: multi-tool-spill-line-0123456789/);
    assert.ok(!readResult.content.includes('L5:'));
    assert.equal(fs.existsSync(spillPath), false, 'the multi-tool worker disposed its workspace and spill dir');
    assert.equal(fs.existsSync(path.dirname(spillPath)), false);
  } finally {
    await cleanupDir(repo);
  }
});
