import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  buildFlareCatalog,
  buildFlareWireTools,
  parseWorkerReturnJson,
} from '../src/catalog.js';
import {
  DEFAULT_MAIN_SYSTEM_PROMPT,
  PROGRESS_UPDATES,
  composeSystemPrompt,
  withProgressUpdates,
} from '../src/system-prompt.js';
import { OverlayWorkspace } from '../src/workspaces.js';
import { runWorker } from '../src/worker.js';
import { mergeModifyWorkspaces } from '../src/merge.js';

test('flare system prompt matches flare-code default and composes AGENTS.md', async () => {
  assert.equal(DEFAULT_MAIN_SYSTEM_PROMPT.length, 4196);
  assert.match(DEFAULT_MAIN_SYSTEM_PROMPT, /^You are Flare Code,/);
  assert.match(DEFAULT_MAIN_SYSTEM_PROMPT, /Call `finish\(success, summary, pins\)` alone to complete a workspace mission\.$/);
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'flare-agents-'));
  const repo = path.join(root, 'nested', 'repo');
  await fs.mkdir(repo, { recursive: true });
  await fs.writeFile(path.join(root, 'AGENTS.md'), 'outer rules');
  await fs.writeFile(path.join(repo, 'AGENTS.md'), 'inner rules');
  const prompt = composeSystemPrompt('base', repo);
  assert.ok(prompt.startsWith('base\n\n[REPOSITORY GUIDANCE]'));
  assert.ok(prompt.indexOf('outer rules') < prompt.indexOf('inner rules'));
  assert.equal(composeSystemPrompt('base', repo, false), 'base');
  await fs.rm(root, { recursive: true, force: true });
});

test('progress updates block is the Freehand wording inserted before Specialists', () => {
  assert.match(PROGRESS_UPDATES, /^## Progress updates\nBefore your first tool call/);
  assert.match(PROGRESS_UPDATES, /not a promise\n?to keep working\.$/);
  const prompt = withProgressUpdates(DEFAULT_MAIN_SYSTEM_PROMPT);
  assert.ok(prompt.includes('\n\n## Progress updates\n'));
  assert.ok(prompt.indexOf('## Progress updates') > prompt.indexOf('Core operating rules:'));
  assert.ok(prompt.indexOf('## Progress updates') < prompt.indexOf('\n\nSpecialists:'));
  assert.ok(prompt.endsWith('Call `finish(success, summary, pins)` alone to complete a workspace mission.'));
});

test('flare catalog declares the fixed flare-code worker catalog', () => {
  const caps = {
    strict_tools: true,
    speculative_grammar_delivery: false,
    supports_vision: true,
  };
  const catalog = buildFlareCatalog(caps);
  assert.deepEqual(catalog.map(tool => tool.name), [
    'scout', 'audit', 'modify', 'read', 'edit', 'write', 'shell', 'finish', 'view_image',
  ]);
  assert.ok(catalog.every(tool => tool.strict === false));
  const scout = catalog.find(tool => tool.name === 'scout');
  assert.equal(scout.parameters.properties.question.maxLength, 600);
  assert.equal(scout.parameters.additionalProperties, false);
  const finish = catalog.find(tool => tool.name === 'finish');
  assert.ok(finish.parameters.properties.image_pins);
  const wire = buildFlareWireTools(caps);
  assert.equal(wire.length, 9);
  assert.equal(typeof wire[0].parameters_json, 'string');
  assert.equal(wire[0].parameters_json, JSON.stringify(catalog[0].parameters));
});

test('parseWorkerReturnJson validates finish payloads', () => {
  const parsed = parseWorkerReturnJson(JSON.stringify({
    success: true,
    summary: ' done ',
    pins: [{ path: 'a.txt', start_line: 1, end_line: 2, note: 'n' }, { path: '' }],
    image_pins: [{ path: 'shot.png', note: 'visual' }],
  }));
  assert.equal(parsed.success, true);
  assert.equal(parsed.summary, 'done');
  assert.equal(parsed.pins.length, 1);
  assert.equal(parsed.image_pins.length, 1);
  assert.equal(parseWorkerReturnJson('not json'), undefined);
});

test('overlay workspace isolates edits and applies successful work', async () => {
  const repo = await fs.mkdtemp(path.join(os.tmpdir(), 'flare-repo-'));
  await fs.writeFile(path.join(repo, 'a.txt'), 'alpha\nbeta\n');
  const workspace = new OverlayWorkspace(repo, { readOnly: false });
  assert.match((await workspace.read('a.txt')).content, /L1: alpha/);
  assert.equal((await workspace.edit('a.txt', 'beta', 'BETA')).isError, false);
  assert.equal((await workspace.write('created.txt', 'new\n')).isError, false);
  const shell = await workspace.shell('cat a.txt; echo shell > shell.txt', '.', 30);
  assert.equal(shell.isError, false);
  assert.match(shell.content, /BETA/);
  assert.equal(await fs.readFile(path.join(repo, 'a.txt'), 'utf8'), 'alpha\nbeta\n');
  const diff = await workspace.diff();
  assert.ok(diff.files.some(file => file.rel_path === 'a.txt'));
  await workspace.applyToRepo();
  assert.equal(await fs.readFile(path.join(repo, 'a.txt'), 'utf8'), 'alpha\nBETA\n');
  assert.equal(await fs.readFile(path.join(repo, 'shell.txt'), 'utf8'), 'shell\n');
  await workspace.dispose();
  await fs.rm(repo, { recursive: true, force: true });
});

test('scout worker forks the trunk continuation, executes tools, and hydrates pins', async () => {
  const repo = await fs.mkdtemp(path.join(os.tmpdir(), 'flare-worker-'));
  await fs.writeFile(path.join(repo, 'hello.txt'), 'hello\n');
  const starts = [];
  const deleted = [];
  const events = {};
  const fakeClient = {
    async *sessionTurn(start) {
      starts.push(start);
      if (starts.length === 1) {
        events.start = start;
        yield {
          tool_call_delta: {
            call_index: 0,
            id: 'call-read',
            name: 'read',
            arguments_delta: JSON.stringify({ path: 'hello.txt' }),
            completed: true,
            arguments_json: JSON.stringify({ path: 'hello.txt' }),
          },
        };
        yield {
          completed: {
            continuation: { continuation_id: 'worker-cont-1' },
            finish_reason: 'tool_calls',
            prompt_tokens: 100,
            reused_tokens: 90,
            output_tokens: 5,
          },
        };
      } else {
        yield {
          tool_call_delta: {
            call_index: 0,
            id: 'call-finish',
            name: 'finish',
            arguments_delta: JSON.stringify({
              success: true,
              summary: 'greeting found',
              pins: [{ path: 'hello.txt', start_line: 1, end_line: 1, note: 'greeting' }],
              image_pins: [],
            }),
            completed: true,
            arguments_json: JSON.stringify({
              success: true,
              summary: 'greeting found',
              pins: [{ path: 'hello.txt', start_line: 1, end_line: 1, note: 'greeting' }],
              image_pins: [],
            }),
          },
        };
        yield {
          completed: {
            continuation: { continuation_id: 'worker-cont-2' },
            finish_reason: 'tool_calls',
            prompt_tokens: 120,
            reused_tokens: 110,
            output_tokens: 5,
          },
        };
      }
    },
    async deleteContinuation(id) {
      deleted.push(id);
    },
  };
  const service = {
    client: fakeClient,
    adapter: {
      async capabilities() {
        return {
          strict_tools: true,
          speculative_grammar_delivery: true,
          supports_vision: false,
          max_model_len: 1000000,
        };
      },
    },
  };
  const result = await runWorker({
    service,
    kind: 'scout',
    assignment: 'Read hello.txt',
    allTurnCalls: [{ id: 'call-scout', name: 'scout', arguments: '{}', continuationId: 'trunk-cont' }],
    activeCallId: 'call-scout',
    repoRoot: repo,
    signal: new AbortController().signal,
    reasoningEffort: 'high',
  });
  assert.match(result, /^success: true\nSummary: greeting found/);
  assert.match(result, /L1: hello/);
  assert.equal(starts.length, 2);
  assert.equal(events.start.parent_continuation_id, 'trunk-cont');
  assert.equal(events.start.require_exact_prefix, true);
  assert.deepEqual(events.start.tool_choice, {
    mode: 'TOOL_CHOICE_ALLOWED',
    allowed_tools: ['read', 'shell', 'finish'],
    require_tool_call: true,
  });
  assert.equal(starts[1].parent_continuation_id, 'worker-cont-1');
  assert.ok(deleted.includes('worker-cont-1'));
  assert.ok(deleted.includes('worker-cont-2'));
  await fs.rm(repo, { recursive: true, force: true });
});

test('parallel modify workspaces merge disjoint edits and mark conflicts', async () => {
  const repo = await fs.mkdtemp(path.join(os.tmpdir(), 'flare-merge-'));
  await fs.writeFile(path.join(repo, 'lines.txt'), 'one\ntwo\nthree\nfour\n');
  const first = new OverlayWorkspace(repo);
  const second = new OverlayWorkspace(repo);
  await first.edit('lines.txt', 'one', 'ONE');
  await second.edit('lines.txt', 'four', 'FOUR');
  const merged = await mergeModifyWorkspaces(repo, [first, second]);
  assert.deepEqual(merged.conflicts, []);
  assert.equal(await fs.readFile(path.join(repo, 'lines.txt'), 'utf8'), 'ONE\ntwo\nthree\nFOUR\n');
  const third = new OverlayWorkspace(repo);
  const fourth = new OverlayWorkspace(repo);
  await third.edit('lines.txt', 'two', 'TWO-a');
  await fourth.edit('lines.txt', 'two', 'TWO-b');
  const conflicted = await mergeModifyWorkspaces(repo, [third, fourth]);
  assert.equal(conflicted.conflicts.length, 1);
  const text = await fs.readFile(path.join(repo, 'lines.txt'), 'utf8');
  assert.match(text, /<<<<<<< ours/);
  await first.dispose();
  await second.dispose();
  await third.dispose();
  await fourth.dispose();
  await fs.rm(repo, { recursive: true, force: true });
});
