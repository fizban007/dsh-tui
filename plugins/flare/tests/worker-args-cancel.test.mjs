import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { runWorker } from '../src/worker.js';
import { makeWorkspace } from './support/workspaces.mjs';

/**
 * F09, F10 and F11 of the review (Waves 2 and 4B):
 *
 * - F09: a workspace tool call whose required string argument is missing or mistyped is
 *   refused with a readable tool error before the workspace is touched. A missing `content`
 *   used to truncate the file to nothing (`String(content ?? '')`) and a missing
 *   `replacement` was interpolated into the file as the literal text `undefined`; an
 *   intentionally supplied empty string stays valid.
 * - F10: a cancellation that lands while the worker awaits its continuation cleanup or the
 *   diff discards the overlay and reports `cancelled` instead of committing the edit.
 * - F11: a shell command is never started once its signal has aborted — neither when the
 *   abort lands while the approval is pending nor when the signal is already aborted at
 *   entry.
 */

async function makeRepo(prefix = 'flare-worker-args-') {
  const repo = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), prefix)));
  execFileSync('git', ['init', '-q'], { cwd: repo, stdio: 'ignore' });
  return repo;
}

/**
 * A fake Flare service whose turns replay `steps` in order: one `sessionTurn` call per
 * round, each yielding its scripted tool calls and a completion.
 */
function serviceFor(steps, options = {}) {
  const starts = [];
  const client = {
    async *sessionTurn(start) {
      starts.push(start);
      const step = steps[starts.length - 1];
      if (step === undefined) throw new Error(`unexpected round ${starts.length}`);
      for (const [index, call] of (step.calls ?? []).entries()) {
        const args = JSON.stringify(call.args);
        yield {
          tool_call_delta: {
            call_index: index,
            id: call.id ?? `call-${starts.length}-${index}`,
            name: call.name,
            arguments_delta: args,
            completed: true,
            arguments_json: args,
          },
        };
      }
      yield {
        completed: {
          continuation: { continuation_id: step.continuation ?? `worker-cont-${starts.length}` },
          finish_reason: step.finishReason ?? 'tool_calls',
        },
      };
    },
    async deleteContinuation(id) {
      if (options.onDelete !== undefined) await options.onDelete(id);
    },
  };
  return {
    starts,
    service: {
      client,
      adapter: {
        async capabilities() {
          return {
            strict_tools: true,
            speculative_grammar_delivery: true,
            supports_vision: false,
            max_image_bytes: 1024 * 1024,
          };
        },
      },
    },
  };
}

/** Run one modify worker against `repo` and return its result text plus the summaries. */
async function runModify(service, repo, extra = {}) {
  const summaries = [];
  const controller = extra.controller ?? new AbortController();
  const result = await runWorker({
    service,
    kind: 'modify',
    assignment: 'edit files in the repository',
    allTurnCalls: [{ id: 'call-modify', name: 'modify', arguments: '{}', continuationId: 'trunk-cont' }],
    activeCallId: 'call-modify',
    repoRoot: repo,
    signal: controller.signal,
    onSummary: meta => { summaries.push(meta); },
  });
  return { result, summaries };
}

/** Every tool result the worker was handed on round `index` (the request after round `index`). */
function toolResults(starts, index) {
  return (starts[index]?.delta_messages ?? [])
    .flatMap(message => (message.parts ?? []).map(part => part.tool_result?.content))
    .filter(content => typeof content === 'string');
}

const FINISH = {
  name: 'finish',
  args: { success: true, summary: 'done', pins: [], image_pins: [] },
};

test('a workspace tool call with a missing or mistyped argument is refused before touching a file (F09)', async () => {
  const repo = await makeRepo();
  try {
    await fs.writeFile(path.join(repo, 'f.txt'), 'one\ntwo\n', 'utf8');
    await fs.writeFile(path.join(repo, 'g.txt'), 'alpha beta\n', 'utf8');
    const { service, starts } = serviceFor([
      {
        calls: [
          // The two shapes that used to lose data: `write` with no content truncated the
          // file, `edit` with no replacement wrote the literal text `undefined`.
          { name: 'write', args: { path: 'f.txt' } },
          { name: 'write', args: { path: 'f.txt', content: 42 } },
          { name: 'edit', args: { path: 'g.txt', target: 'alpha' } },
        ],
      },
      { calls: [FINISH] },
    ]);
    const { result } = await runModify(service, repo);
    assert.match(result, /^success: true/, result);

    const errors = toolResults(starts, 1);
    assert.ok(
      errors.includes('Error: write: content must be a string (argument is missing)'),
      `expected the missing-content error, got ${JSON.stringify(errors)}`,
    );
    assert.ok(
      errors.includes('Error: write: content must be a string (argument is a number)'),
      `expected the mistyped-content error, got ${JSON.stringify(errors)}`,
    );
    assert.ok(
      errors.includes('Error: edit: replacement must be a string (argument is missing)'),
      `expected the missing-replacement error, got ${JSON.stringify(errors)}`,
    );
    // The existing files are byte-identical: nothing was truncated and `undefined` was
    // never written into `g.txt`.
    assert.equal(await fs.readFile(path.join(repo, 'f.txt'), 'utf8'), 'one\ntwo\n');
    assert.equal(await fs.readFile(path.join(repo, 'g.txt'), 'utf8'), 'alpha beta\n');
  } finally {
    await fs.rm(repo, { recursive: true, force: true });
  }
});

test('read, grep and shell refuse a missing required argument instead of running empty (F09)', async () => {
  const repo = await makeRepo();
  try {
    const { service, starts } = serviceFor([
      { calls: [{ name: 'read', args: {} }, { name: 'grep', args: {} }, { name: 'shell', args: {} }] },
      { calls: [FINISH] },
    ]);
    const { result } = await runModify(service, repo);
    assert.match(result, /^success: true/, result);
    const errors = toolResults(starts, 1);
    for (const expected of [
      'Error: read: path must be a string (argument is missing)',
      'Error: grep: pattern must be a string (argument is missing)',
      'Error: shell: command must be a string (argument is missing)',
    ]) {
      assert.ok(errors.includes(expected), `expected ${expected}, got ${JSON.stringify(errors)}`);
    }
  } finally {
    await fs.rm(repo, { recursive: true, force: true });
  }
});

test('an intentionally supplied empty string is still a valid write content and edit replacement (F09)', async () => {
  const repo = await makeRepo();
  try {
    await fs.writeFile(path.join(repo, 'h.txt'), 'will be emptied\n', 'utf8');
    await fs.writeFile(path.join(repo, 'g.txt'), 'alpha beta\n', 'utf8');
    const { service } = serviceFor([
      {
        calls: [
          { name: 'write', args: { path: 'h.txt', content: '' } },
          { name: 'edit', args: { path: 'g.txt', target: 'alpha ', replacement: '' } },
        ],
      },
      { calls: [FINISH] },
    ]);
    const { result } = await runModify(service, repo);
    assert.match(result, /^success: true/, result);
    // Exact empty strings are honoured, not treated as missing: the write truncates the
    // file and the edit deletes the target span.
    assert.equal(await fs.readFile(path.join(repo, 'h.txt'), 'utf8'), '');
    assert.equal(await fs.readFile(path.join(repo, 'g.txt'), 'utf8'), 'beta\n');
  } finally {
    await fs.rm(repo, { recursive: true, force: true });
  }
});

test('a cancel during the awaited continuation cleanup discards the modify overlay (F10)', async () => {
  const repo = await makeRepo();
  try {
    await fs.writeFile(path.join(repo, 'f.txt'), 'one\n', 'utf8');
    const controller = new AbortController();
    const deleted = [];
    const { service } = serviceFor(
      [
        {
          continuation: 'worker-cont-1',
          calls: [{ name: 'write', args: { path: 'f.txt', content: 'two\n' } }],
        },
        {
          continuation: 'worker-cont-2',
          // The finish lands while the worker is deleting the superseded continuation: the
          // abort fires inside that awaited cleanup, before the modify workspace is applied.
          calls: [FINISH],
        },
      ],
      {
        onDelete: async (id) => {
          deleted.push(id);
          if (id === 'worker-cont-1') {
            controller.abort();
            // Give the abort a macrotask to be observed, as a real deletion would.
            await new Promise(resolve => { setTimeout(resolve, 5); });
          }
        },
      },
    );
    const { result, summaries } = await runModify(service, repo, { controller });

    assert.ok(deleted.includes('worker-cont-1'), 'the prior continuation was deleted');
    // The worker reported cancelled and never claimed to have applied anything.
    assert.match(result, /^success: false/, result);
    assert.match(result, /Summary: cancelled/, result);
    assert.match(result, /0 file changes were applied to the repository/, result);
    assert.equal(summaries.length, 1);
    assert.equal(summaries[0].outcome, 'cancelled');
    // The overlay was discarded: the repository file keeps its pre-worker bytes.
    assert.equal(await fs.readFile(path.join(repo, 'f.txt'), 'utf8'), 'one\n');
  } finally {
    await fs.rm(repo, { recursive: true, force: true });
  }
});

test('a shell command cancelled while its approval is pending never starts (F11)', async () => {
  const repo = await makeRepo();
  try {
    const workspace = makeWorkspace(repo);
    const controller = new AbortController();
    const seen = [];
    workspace.setAuthorizer(async (action) => {
      seen.push(action);
      // The turn ends while the approval is outstanding, and the approval still comes
      // back positive: the command has to be refused rather than started after the abort.
      controller.abort();
      return { ok: true };
    });

    const result = await workspace.shell('touch marker.txt', '.', 30, controller.signal);

    assert.equal(seen.length, 1, 'the approval was requested before the abort');
    assert.equal(seen[0].kind, 'shell_command');
    assert.equal(result.isError, true);
    assert.match(result.content, /Run touch marker\.txt: cancelled/);
    assert.match(result.summary, /\(cancelled\)$/);
    // Nothing spawned: the marker exists neither in the repository nor in the overlay.
    await assert.rejects(fs.stat(path.join(repo, 'marker.txt')), { code: 'ENOENT' });
    assert.deepEqual(await workspace.changedFiles(), []);
  } finally {
    await fs.rm(repo, { recursive: true, force: true });
  }
});

test('a shell command given an already-aborted signal asks no approval and never starts (F11)', async () => {
  const repo = await makeRepo();
  try {
    const workspace = makeWorkspace(repo);
    const controller = new AbortController();
    controller.abort();
    const seen = [];
    workspace.setAuthorizer(async (action) => { seen.push(action); return { ok: true }; });

    const result = await workspace.shell('touch marker.txt', '.', 30, controller.signal);

    assert.equal(result.isError, true);
    assert.match(result.content, /Run touch marker\.txt: cancelled/);
    assert.deepEqual(seen, [], 'a cancelled command never reaches the authorizer');
    await assert.rejects(fs.stat(path.join(repo, 'marker.txt')), { code: 'ENOENT' });
    assert.deepEqual(await workspace.changedFiles(), []);
  } finally {
    await fs.rm(repo, { recursive: true, force: true });
  }
});

test('the same modify worker commits its overlay when it is not cancelled (F10 control)', async () => {
  const repo = await makeRepo();
  try {
    await fs.writeFile(path.join(repo, 'f.txt'), 'one\n', 'utf8');
    const { service } = serviceFor([
      {
        continuation: 'worker-cont-1',
        calls: [{ name: 'write', args: { path: 'f.txt', content: 'two\n' } }],
      },
      { continuation: 'worker-cont-2', calls: [FINISH] },
    ]);
    const { result, summaries } = await runModify(service, repo);
    assert.match(result, /^success: true/, result);
    assert.equal(summaries[0].outcome, 'succeeded');
    assert.equal(await fs.readFile(path.join(repo, 'f.txt'), 'utf8'), 'two\n');
  } finally {
    await fs.rm(repo, { recursive: true, force: true });
  }
});
