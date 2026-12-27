import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { apply as applyAgent, Config as AgentConfig } from '../agent.js';
import { runWorker, WORKER_TOOL_INTERRUPTED_RESULT } from '../src/worker.js';
import { makeWorkspace, requireOverlayShell } from './support/workspaces.mjs';

/** Worker capabilities shared by the scripted fake Flare services below. */
const CAPS = {
  strict_tools: true,
  speculative_grammar_delivery: true,
  supports_vision: false,
  max_image_bytes: 1024 * 1024,
  max_model_len: 1_000_000,
};

const sleep = ms => new Promise(resolve => { setTimeout(resolve, ms); });

async function makeRepo(prefix) {
  const repo = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), prefix)));
  execFileSync('git', ['init', '-q'], { cwd: repo, stdio: 'ignore' });
  return repo;
}

async function waitFor(predicate, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await sleep(10);
  }
  throw new Error(`timed out waiting for ${label}`);
}

/**
 * A scripted worker client: one tool call plus a completion per round, a real drainable
 * Append RPC, and a no-op continuation deleter. The script must include the finish round.
 */
function scriptedClient(script) {
  const starts = [];
  const appends = [];
  const deletes = [];
  const client = {
    async *sessionTurn(start) {
      starts.push(start);
      const step = script[starts.length - 1];
      if (step === undefined) throw new Error(`unexpected round ${starts.length}`);
      const args = JSON.stringify(step.args);
      yield {
        tool_call_delta: {
          call_index: 0,
          id: `call-${starts.length}`,
          name: step.name,
          arguments_delta: args,
          completed: true,
          arguments_json: args,
        },
      };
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
      const texts = [];
      for await (const chunk of chunks) texts.push(chunk.text);
      const id = `append-cont-${appends.length + 1}`;
      appends.push({ header, text: texts.join(''), id });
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
  return { service, starts, appends, deletes };
}

test('interruptTools cancels only the running shell, keeps earlier overlay edits, and steers the next round', { timeout: 20_000 }, async (t) => {
  const repo = await makeRepo('flare-interrupt-overlay-');
  const outer = new AbortController();
  let workerPromise;
  try {
    const probe = makeWorkspace(repo);
    if (!(await requireOverlayShell(t, probe))) {
      await fs.rm(repo, { recursive: true, force: true });
      return;
    }
    const { service, starts, appends, deletes } = scriptedClient([
      { name: 'write', args: { path: 'early.txt', content: 'kept\n' }, continuation: 'worker-cont-1' },
      { name: 'shell', args: { command: 'sleep 30', cwd: '.', timeout_seconds: 30 }, continuation: 'worker-cont-2' },
      { name: 'write', args: { path: 'final.txt', content: 'done\n' }, continuation: 'worker-cont-3' },
      { name: 'finish', args: { success: true, summary: 'interrupted cleanly and finished', pins: [], image_pins: [] }, continuation: 'worker-cont-4' },
    ]);
    let control;
    let shellStarted = false;
    const releases = [];
    workerPromise = runWorker({
      service,
      kind: 'modify',
      assignment: 'write two files in the workspace',
      allTurnCalls: [{ id: 'call-modify', name: 'modify', arguments: '{}', continuationId: 'trunk-cont' }],
      activeCallId: 'call-modify',
      repoRoot: repo,
      signal: outer.signal,
      onProgress: (event) => {
        if (event.phase === 'tool' && event.tool === 'shell') shellStarted = true;
      },
      onControl: (handle) => {
        control = handle;
        return () => { releases.push(Date.now()); };
      },
    });

    await waitFor(
      () => control !== undefined && shellStarted && control.hasRunningTool(),
      5000,
      'the modify worker to start its shell tool',
    );
    const started = Date.now();
    assert.equal(control.interruptTools(), true);
    assert.equal(control.interruptTools(), false, 'a second interrupt finds no running tool');
    assert.equal(control.enqueueSteer('focus on tests'), true);
    assert.equal(control.enqueueSteer('   '), false);

    const result = await workerPromise;
    const elapsed = Date.now() - started;
    assert.ok(elapsed < 5000, `the interrupted shell held the worker for ${elapsed}ms`);
    assert.match(result, /^success: true/, result);
    assert.match(result, /Summary: interrupted cleanly and finished/);
    assert.equal(starts.length, 4, 'the worker ran the next round and finished');

    // The steer rides the interrupted tool-result message: no extra user delta message is
    // inserted, so the Helios continuation prefix stays exact.
    const next = starts[2].delta_messages;
    assert.equal(next.length, 1);
    assert.equal(next[0].role, 'ROLE_TOOL');
    const shellResult = next[0].parts[0].tool_result;
    assert.equal(shellResult.is_error, true);
    assert.ok(shellResult.content.includes(WORKER_TOOL_INTERRUPTED_RESULT), shellResult.content);
    assert.ok(shellResult.content.includes('[User steer]: focus on tests'), shellResult.content);

    // The single-shell eager append was opened before the shell ran; its error outcome
    // deletes that continuation rather than adopting it.
    assert.equal(appends.length, 1);
    assert.ok(deletes.includes(appends[0].id));

    // The round-one overlay file survived the tool interrupt and was applied together with
    // the later edit when the worker finished cleanly.
    assert.equal(await fs.readFile(path.join(repo, 'early.txt'), 'utf8'), 'kept\n');
    assert.equal(await fs.readFile(path.join(repo, 'final.txt'), 'utf8'), 'done\n');

    assert.equal(releases.length, 1, 'the control handle is unregistered in finally');
    assert.equal(control.hasRunningTool(), false);
    assert.equal(control.interruptTools(), false);
  } finally {
    outer.abort();
    await workerPromise?.catch(() => {});
    await fs.rm(repo, { recursive: true, force: true });
  }
});

test('the outer worker signal still aborts immediately and discards the overlay', { timeout: 20_000 }, async (t) => {
  const repo = await makeRepo('flare-outer-abort-overlay-');
  const outer = new AbortController();
  let workerPromise;
  try {
    const probe = makeWorkspace(repo);
    if (!(await requireOverlayShell(t, probe))) {
      await fs.rm(repo, { recursive: true, force: true });
      return;
    }
    const { service, starts, appends, deletes } = scriptedClient([
      { name: 'write', args: { path: 'early.txt', content: 'discard me\n' }, continuation: 'worker-cont-1' },
      { name: 'shell', args: { command: 'sleep 30', cwd: '.', timeout_seconds: 30 }, continuation: 'worker-cont-2' },
      { name: 'finish', args: { success: true, summary: 'must not finish', pins: [], image_pins: [] }, continuation: 'worker-cont-3' },
    ]);
    let control;
    let shellStarted = false;
    const releases = [];
    workerPromise = runWorker({
      service,
      kind: 'modify',
      assignment: 'write a file then sleep',
      allTurnCalls: [{ id: 'call-modify', name: 'modify', arguments: '{}', continuationId: 'trunk-cont' }],
      activeCallId: 'call-modify',
      repoRoot: repo,
      signal: outer.signal,
      onProgress: (event) => {
        if (event.phase === 'tool' && event.tool === 'shell') shellStarted = true;
      },
      onControl: (handle) => {
        control = handle;
        return () => { releases.push(Date.now()); };
      },
    });

    await waitFor(
      () => control !== undefined && shellStarted && control.hasRunningTool(),
      5000,
      'the modify worker to start its shell tool',
    );
    const started = Date.now();
    outer.abort(new Error('stop the turn'));
    const result = await workerPromise;
    const elapsed = Date.now() - started;
    assert.ok(elapsed < 5000, `the outer abort held the worker for ${elapsed}ms`);
    assert.match(result, /^success: false/, result);
    assert.match(result, /Summary: cancelled/);
    assert.equal(starts.length, 2, 'the worker never reached a later round');
    assert.equal(appends.length, 1);
    assert.ok(deletes.includes(appends[0].id), 'the aborted single-shell append is cleaned up');
    await assert.rejects(fs.stat(path.join(repo, 'early.txt')), { code: 'ENOENT' });
    assert.equal(releases.length, 1);
    assert.equal(control.hasRunningTool(), false);
  } finally {
    outer.abort();
    await workerPromise?.catch(() => {});
    await fs.rm(repo, { recursive: true, force: true });
  }
});

test('a steer queued during a successful single-shell round rides the eager append stream', { timeout: 20_000 }, async (t) => {
  const repo = await fs.mkdtemp(path.join(os.tmpdir(), 'flare-append-steer-'));
  const outer = new AbortController();
  let workerPromise;
  try {
    await fs.writeFile(path.join(repo, 'hello.txt'), 'hello\n');
    const probe = makeWorkspace(repo);
    if (!(await requireOverlayShell(t, probe))) {
      await fs.rm(repo, { recursive: true, force: true });
      return;
    }
    const { service, starts, appends } = scriptedClient([
      { name: 'shell', args: { command: 'sleep 0.2; cat hello.txt', cwd: '.' }, continuation: 'worker-cont-1' },
      { name: 'finish', args: { success: true, summary: 'read with steer', pins: [] }, continuation: 'worker-cont-2' },
    ]);
    let control;
    let shellStarted = false;
    workerPromise = runWorker({
      service,
      kind: 'scout',
      assignment: 'read hello with a steer',
      allTurnCalls: [{ id: 'call-scout', name: 'scout', arguments: '{}', continuationId: 'trunk-cont' }],
      activeCallId: 'call-scout',
      repoRoot: repo,
      signal: outer.signal,
      onProgress: (event) => {
        if (event.phase === 'tool' && event.tool === 'shell') shellStarted = true;
      },
      onControl: (handle) => { control = handle; },
    });
    await waitFor(
      () => control !== undefined && shellStarted && control.hasRunningTool(),
      5000,
      'the scout worker to start its shell tool',
    );
    assert.equal(control.enqueueSteer('check the output'), true);
    const result = await workerPromise;
    assert.match(result, /^success: true/, result);
    assert.match(result, /Summary: read with steer/);
    assert.equal(appends.length, 1);
    assert.match(appends[0].text, /hello/);
    assert.match(appends[0].text, /\n\n\[User steer\]: check the output/);
    // The appended continuation carries the steer in its tool-result prefix: the next turn
    // continues from it with no extra user delta message.
    assert.equal(starts.length, 2);
    assert.equal(starts[1].parent_continuation_id, appends[0].id);
    assert.deepEqual(starts[1].delta_messages, []);
  } finally {
    outer.abort();
    await workerPromise?.catch(() => {});
    await fs.rm(repo, { recursive: true, force: true });
  }
});

test('interruptTools returns false while the worker is streaming and no tool is running', { timeout: 10_000 }, async () => {
  const repo = await fs.mkdtemp(path.join(os.tmpdir(), 'flare-interrupt-streaming-'));
  let releaseTurn;
  const turnGate = new Promise(resolve => { releaseTurn = resolve; });
  let markStarted;
  const turnStarted = new Promise(resolve => { markStarted = resolve; });
  const finishArgs = JSON.stringify({ success: true, summary: 'streamed finish', pins: [] });
  const client = {
    async *sessionTurn() {
      markStarted();
      await turnGate;
      yield {
        tool_call_delta: {
          call_index: 0,
          id: 'call-finish',
          name: 'finish',
          arguments_delta: finishArgs,
          completed: true,
          arguments_json: finishArgs,
        },
      };
      yield {
        completed: {
          continuation: { continuation_id: 'worker-cont-1' },
          finish_reason: 'tool_calls',
          prompt_tokens: 10,
          reused_tokens: 5,
          output_tokens: 2,
        },
      };
    },
    async deleteContinuation() {},
  };
  const service = {
    client,
    adapter: { async capabilities() { return CAPS; } },
  };
  let control;
  const releases = [];
  const running = runWorker({
    service,
    kind: 'scout',
    assignment: 'wait for the model then finish',
    allTurnCalls: [{ id: 'call-scout', name: 'scout', arguments: '{}', continuationId: 'trunk-cont' }],
    activeCallId: 'call-scout',
    repoRoot: repo,
    signal: new AbortController().signal,
    onControl: (handle) => {
      control = handle;
      return () => { releases.push(1); };
    },
  });
  try {
    await turnStarted;
    await waitFor(() => control !== undefined, 1000, 'worker control registration');
    // Streaming tokens is not a running tool: stage two may stop the whole turn.
    assert.equal(control.hasRunningTool(), false);
    assert.equal(control.interruptTools(), false);
    releaseTurn();
    const result = await running;
    assert.match(result, /^success: true/, result);
    assert.match(result, /Summary: streamed finish/);
    assert.equal(releases.length, 1);
    assert.equal(control.hasRunningTool(), false);
    assert.equal(control.interruptTools(), false);
  } finally {
    releaseTurn();
    await running.catch(() => {});
    await fs.rm(repo, { recursive: true, force: true });
  }
});

test('the agent service registers running workers for staged interrupt and steer routing', { timeout: 20_000 }, async (t) => {
  const repo = await makeRepo('flare-agent-interrupt-steer-');
  try {
    const probe = makeWorkspace(repo);
    if (!(await requireOverlayShell(t, probe))) {
      await fs.rm(repo, { recursive: true, force: true });
      return;
    }
    const { service: clientService, starts } = scriptedClient([
      { name: 'shell', args: { command: 'sleep 30', cwd: '.', timeout_seconds: 30 }, continuation: 'worker-cont-1' },
      { name: 'finish', args: { success: true, summary: 'steered to finish', pins: [], image_pins: [] }, continuation: 'worker-cont-2' },
    ]);
    const progress = [];
    const service = {
      ...clientService,
      emitWorkerProgress(event) { progress.push(event); },
    };
    const tools = new Map();
    applyAgent({
      get: name => (name === 'flare'
        ? service
        : name === 'workingDirectory'
          ? { get: () => repo }
          : undefined),
      on() {},
      systemPrompt: { section() {} },
      tools: { register: tool => { tools.set(tool.name, tool); } },
    }, AgentConfig({
      systemPrompt: '',
      loadAgentsMd: false,
      progressUpdates: false,
      safetyEnabled: false,
      allowUnsafe: true,
      safetyThreshold: 0.9,
    }));
    assert.equal(typeof service.interruptActiveTool, 'function');
    assert.equal(typeof service.steerActiveWorkers, 'function');

    const sessionId = 'sess-interrupt-steer';
    const session = {
      id: sessionId,
      header: { cwd: repo },
      deriveMessages: () => [{
        role: 'assistant',
        content: [{ type: 'tool-call', id: 'call-scout', name: 'scout', arguments: '{"question":"check the shell"}' }],
        source: { replayState: { response: { continuationId: 'trunk-cont' } } },
      }],
    };
    const agent = { session, model: { current: () => ({}) } };
    const execution = tools.get('scout').execute({ question: 'check the shell' }, {
      agent,
      callId: 'call-scout',
      signal: new AbortController().signal,
    });

    await waitFor(
      () => service.interruptActiveTool(sessionId) === true,
      5000,
      'the agent-registered worker to expose its running shell tool',
    );
    assert.equal(service.steerActiveWorkers(sessionId, 'include docs'), 1);
    assert.equal(service.steerActiveWorkers(sessionId, '   '), 0);
    // A session with no active worker is a clean no-op.
    assert.equal(service.interruptActiveTool('another-session'), false);
    assert.equal(service.steerActiveWorkers('another-session', 'hello'), 0);

    const output = await execution;
    const text = typeof output === 'string' ? output : output.text;
    assert.match(text, /^success: true/, text);
    assert.match(text, /Summary: steered to finish/);
    assert.equal(starts.length, 2);
    const next = starts[1].delta_messages;
    assert.equal(next.length, 1, 'the steer is appended to the tool result only');
    const shellResult = next[0].parts[0].tool_result;
    assert.equal(shellResult.is_error, true);
    assert.ok(shellResult.content.includes(WORKER_TOOL_INTERRUPTED_RESULT), shellResult.content);
    assert.ok(shellResult.content.includes('[User steer]: include docs'), shellResult.content);
    assert.ok(progress.some(event => event.phase === 'tool' && event.tool === 'shell'));

    // Once the worker's finally ran, its control handle is gone: late staged interrupts
    // and steers cannot leak into a settled run.
    assert.equal(service.interruptActiveTool(sessionId), false);
    assert.equal(service.steerActiveWorkers(sessionId, 'late'), 0);
  } finally {
    await fs.rm(repo, { recursive: true, force: true });
  }
});

test('main-turn interrupt and steer routing ignore a concurrent /btw side question', { timeout: 20_000 }, async (t) => {
  const repo = await makeRepo('flare-agent-btw-control-');
  try {
    const probe = makeWorkspace(repo);
    if (!(await requireOverlayShell(t, probe))) {
      await fs.rm(repo, { recursive: true, force: true });
      return;
    }
    const { service: clientService, starts } = scriptedClient([
      { name: 'shell', args: { command: 'sleep 30', cwd: '.', timeout_seconds: 30 }, continuation: 'btw-cont-1' },
      { name: 'finish', args: { success: true, summary: 'btw finished', pins: [] }, continuation: 'btw-cont-2' },
    ]);
    const progress = [];
    const service = {
      ...clientService,
      emitWorkerProgress(event) { progress.push(event); },
    };
    const tools = new Map();
    applyAgent({
      get: name => (name === 'flare'
        ? service
        : name === 'workingDirectory'
          ? { get: () => repo }
          : undefined),
      on() {},
      systemPrompt: { section() {} },
      tools: { register: tool => { tools.set(tool.name, tool); } },
    }, AgentConfig({
      systemPrompt: '',
      loadAgentsMd: false,
      progressUpdates: false,
      safetyEnabled: false,
      allowUnsafe: true,
      safetyThreshold: 0.9,
    }));
    const sessionId = 'sess-btw-control';
    const session = {
      id: sessionId,
      header: { cwd: repo },
      deriveMessages: () => [{
        role: 'assistant',
        content: [{ type: 'tool-call', id: 'call-scout', name: 'scout', arguments: '{"question":"prior"}' }],
        source: { replayState: { response: { continuationId: 'trunk-cont' } } },
      }],
    };
    const agent = { session, model: { current: () => ({}) } };
    const btwRun = service.runBtw({
      agent,
      question: 'side question',
      callId: 'btw-1',
      signal: new AbortController().signal,
    }).catch(error => error);
    await waitFor(
      () => progress.some(event => event.phase === 'tool' && event.tool === 'shell'),
      5000,
      'the /btw side question to start its shell tool',
    );
    await sleep(30);
    // `/btw` is a separate side question: main-turn stage-one Esc and session/steer must
    // never reach its tool or queue a steer into it.
    assert.equal(service.steerActiveWorkers(sessionId, 'main-turn steer'), 0);
    assert.equal(service.interruptActiveTool(sessionId), false);
    assert.deepEqual(service.cancelBtw({ sessionId, callId: 'btw-1' }), { cancelled: 1 });
    const outcome = await btwRun;
    assert.equal(outcome instanceof Error, true);
    assert.match(outcome.message, /btw cancelled/);
    assert.equal(starts.length, 1);
    assert.equal(service.steerActiveWorkers(sessionId, 'late'), 0);
    assert.equal(service.interruptActiveTool(sessionId), false);
  } finally {
    await fs.rm(repo, { recursive: true, force: true });
  }
});
