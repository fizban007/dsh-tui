import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  MAIN_ALLOWED_TOOLS,
  WORKER_ONLY_TOOLS,
  buildFlareCatalog,
  buildFlareWireTools,
  mainToolSpec,
  parseWorkerReturnJson,
} from '../src/catalog.js';
import {
  Config as AgentConfig,
  apply as applyAgent,
  forkPromptOverLimitMessage,
  mainThreadDisallowedToolReason,
  parseAssignment,
} from '../agent.js';
import {
  DEFAULT_MAIN_SYSTEM_PROMPT,
  PROGRESS_UPDATES,
  composeSystemPrompt,
  withProgressUpdates,
} from '../src/system-prompt.js';
import { makeWorkspace, releasing } from './support/workspaces.mjs';
import { formatConflictsBlock, formatSiblingConflictsBlock, runWorker } from '../src/worker.js';
import { mergeModifyWorkspaces } from '../src/merge.js';

test('flare system prompt matches flare-code default and composes AGENTS.md', async () => {
  assert.match(DEFAULT_MAIN_SYSTEM_PROMPT, /^You are Flare Code,/);
  assert.match(DEFAULT_MAIN_SYSTEM_PROMPT, /Call `finish\(success, summary, pins\)` alone to complete a workspace mission\.$/);
  // Routing asks for light, self-contained modify units instead of one deep pass.
  assert.match(DEFAULT_MAIN_SYSTEM_PROMPT, /light self-contained `modify` units/);
  assert.match(DEFAULT_MAIN_SYSTEM_PROMPT, /Keep each `modify` call light and self-contained—one cohesive feature, fix, or small cluster of files/);
  assert.doesNotMatch(DEFAULT_MAIN_SYSTEM_PROMPT, /one deep pass in `modify`/);
  // …and states when modify calls run sequentially vs. in parallel, with the caveats
  // that come from the copy-on-write apply and the source-files-only 3-way merge.
  assert.match(DEFAULT_MAIN_SYSTEM_PROMPT, /Sequential by default, parallel only when disjoint/);
  assert.match(DEFAULT_MAIN_SYSTEM_PROMPT, /only a single accepted `modify` applies its full CoW worktree as-is/);
  assert.match(DEFAULT_MAIN_SYSTEM_PROMPT, /strictly file-disjoint and interface-independent/);
  assert.match(DEFAULT_MAIN_SYSTEM_PROMPT, /never ask parallel `modify` workers to `git commit`/);
  // The `\n\nSpecialists:` anchor `withProgressUpdates` inserts before is intact.
  assert.ok(DEFAULT_MAIN_SYSTEM_PROMPT.includes('\n\nSpecialists:'));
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

test('progress updates block is the Flare-native inter-dispatch wording inserted before Specialists', () => {
  const lines = PROGRESS_UPDATES.split('\n');
  assert.equal(lines[0], 'Progress updates:');
  assert.equal(lines.length, 5);
  for (const bullet of lines.slice(1)) {
    assert.ok(bullet.startsWith('- '), `expected unwrapped bullet line, got: ${bullet}`);
  }
  assert.doesNotMatch(PROGRESS_UPDATES, /^## /m);
  // The opening rule is framed for multi-step tasks so a single-dispatch reply is never
  // asked for a narration it does not need.
  assert.match(PROGRESS_UPDATES, /^Progress updates:\n- On multi-step tasks, state in one sentence what you are about to do before your first tool call; skip updates for trivial single-dispatch replies\.\n/);
  // Flare's two-level loop: an update is a brief status message BETWEEN dispatches, naming
  // what the previous worker found or changed and what the next dispatch will do.
  assert.match(PROGRESS_UPDATES, /Between `scout`, `audit`, and `modify` dispatches on a multi-step task, emit a brief 1-2 sentence status update stating what the previous worker found or changed and what the next dispatch will do\./);
  assert.match(PROGRESS_UPDATES, /skip updates for trivial single-dispatch replies/);
  // The block still closes on the same note as the rest of the prompt.
  assert.match(PROGRESS_UPDATES, /finish with the result rather than a promise to keep working\./);
  // Turn-ending caveat: an update that rides in its own reply ends the turn, so it must
  // share the response with the next dispatch.
  assert.match(PROGRESS_UPDATES, /Put each update in the same response as the next dispatch; a reply without a tool call ends your turn\.$/);
  // The old Freehand-specific "Before a lengthy operation" narration is gone.
  assert.doesNotMatch(PROGRESS_UPDATES, /Before a lengthy operation/);
  const prompt = withProgressUpdates(DEFAULT_MAIN_SYSTEM_PROMPT);
  assert.ok(prompt.includes('\n\nProgress updates:\n'));
  assert.ok(prompt.indexOf('Progress updates:') > prompt.indexOf('Core operating rules:'));
  assert.ok(prompt.indexOf('Progress updates:') < prompt.indexOf('\n\nSpecialists:'));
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
    'scout', 'audit', 'modify', 'read', 'grep', 'edit', 'write', 'shell', 'finish', 'view_image',
  ]);
  assert.ok(catalog.every(tool => tool.strict === false));
  const scout = catalog.find(tool => tool.name === 'scout');
  assert.equal(scout.parameters.properties.question.maxLength, 600);
  assert.equal(scout.parameters.additionalProperties, false);
  const finish = catalog.find(tool => tool.name === 'finish');
  assert.ok(finish.parameters.properties.image_pins);
  const wire = buildFlareWireTools(caps);
  assert.equal(wire.length, 10);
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
  const workspace = makeWorkspace(repo, { readOnly: false });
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
    allowed_tools: ['read', 'grep', 'shell', 'finish'],
    require_tool_call: true,
  });
  assert.equal(starts[1].parent_continuation_id, 'worker-cont-1');
  assert.ok(deleted.includes('worker-cont-1'));
  assert.ok(deleted.includes('worker-cont-2'));
  await fs.rm(repo, { recursive: true, force: true });
});

function gitSync(cwd, ...args) {
  return execFileSync('git', ['-c', 'user.email=flare@example.com', '-c', 'user.name=Flare Test', ...args], { cwd, encoding: 'utf8' });
}

async function makeGitRepo(prefix, gitignore) {
  const repo = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  gitSync(repo, 'init', '-q', '.');
  await fs.writeFile(path.join(repo, '.gitignore'), gitignore);
  return repo;
}

test('gitignored churn stays out of a worker diff but is still applied as-is', async () => {
  const repo = await makeGitRepo('flare-ignore-', 'node_modules/\ndist/\n*.log\n');
  await fs.writeFile(path.join(repo, 'app.js'), 'one\ntwo\n');
  await fs.writeFile(path.join(repo, 'kept.log'), 'tracked but ignored\n');
  gitSync(repo, 'add', '-A');
  gitSync(repo, 'add', '-f', 'kept.log');
  gitSync(repo, 'commit', '-qm', 'init');

  const workspace = makeWorkspace(repo);
  // Builder churn: a dependency cache, a vitest results file and a build output.
  await workspace.write('node_modules/.vitest-cache/entry.js', 'cache\n'.repeat(400));
  await workspace.write('node_modules/.vite/results.json', '{"version":1}\n');
  await workspace.write('dist/bundle.js', 'built\n');
  await workspace.write('dist/nested/chunk.js', 'chunk\n');
  // Real source changes, including a tracked file a pattern also matches.
  await workspace.edit('app.js', 'one', 'ONE');
  await workspace.write('new.js', 'fresh\n');
  await workspace.write('kept.log', 'tracked but ignored, edited\n');

  const diff = await workspace.diff();
  assert.deepEqual(diff.files.map(file => file.rel_path), ['app.js', 'kept.log', 'new.js']);
  assert.doesNotMatch(diff.combined_diff, /vitest-cache|bundle\.js|results\.json|chunk\.js/);
  const added = diff.files.reduce((sum, file) => sum + file.added_lines, 0);
  const removed = diff.files.reduce((sum, file) => sum + file.removed_lines, 0);
  assert.equal(diff.total_added, added);
  assert.equal(diff.total_removed, removed);
  assert.ok(diff.total_added < 20, `cache churn leaked into the total (+${diff.total_added})`);

  // A single accepted modify still applies the worktree as-is, build outputs included,
  // while the reported touched paths stay filtered.
  const applied = await workspace.applyToRepo();
  assert.deepEqual(applied.changes.map(change => change.rel), ['app.js', 'kept.log', 'new.js']);
  assert.deepEqual(applied.modified_paths, ['app.js', 'kept.log', 'new.js']);
  assert.equal(await fs.readFile(path.join(repo, 'app.js'), 'utf8'), 'ONE\ntwo\n');
  assert.equal(await fs.readFile(path.join(repo, 'new.js'), 'utf8'), 'fresh\n');
  assert.equal(await fs.readFile(path.join(repo, 'kept.log'), 'utf8'), 'tracked but ignored, edited\n');
  assert.equal(await fs.readFile(path.join(repo, 'dist/bundle.js'), 'utf8'), 'built\n');
  assert.equal(await fs.readFile(path.join(repo, 'node_modules/.vite/results.json'), 'utf8'), '{"version":1}\n');

  await workspace.dispose();
  await fs.rm(repo, { recursive: true, force: true });
});

test('parallel modify merge discards gitignored outputs from every sibling', async () => {
  const repo = await makeGitRepo('flare-merge-ignore-', 'node_modules/\ndist/\n');
  await fs.writeFile(path.join(repo, 'app.js'), 'one\ntwo\nthree\n');
  gitSync(repo, 'add', '-A');
  gitSync(repo, 'commit', '-qm', 'init');

  const first = makeWorkspace(repo);
  const second = makeWorkspace(repo);
  await first.write('dist/a.js', 'a\n');
  await first.write('node_modules/.cache/a.js', 'cache\n');
  await first.edit('app.js', 'one', 'ONE');
  await second.write('dist/b.js', 'b\n');
  await second.write('node_modules/.cache/b.js', 'cache\n');
  await second.write('other.js', 'second\n');

  const merged = await mergeModifyWorkspaces(repo, [first, second]);
  assert.deepEqual(merged.conflicts, []);
  assert.deepEqual(merged.modified_paths, ['app.js', 'other.js']);
  assert.equal(await fs.readFile(path.join(repo, 'app.js'), 'utf8'), 'ONE\ntwo\nthree\n');
  assert.equal(await fs.readFile(path.join(repo, 'other.js'), 'utf8'), 'second\n');
  await assert.rejects(fs.stat(path.join(repo, 'dist/a.js')));
  await assert.rejects(fs.stat(path.join(repo, 'dist/b.js')));
  await assert.rejects(fs.stat(path.join(repo, 'node_modules/.cache/a.js')));
  await assert.rejects(fs.stat(path.join(repo, 'node_modules/.cache/b.js')));

  await first.dispose();
  await second.dispose();
  await fs.rm(repo, { recursive: true, force: true });
});

test('without git, the always-ignored directory names still filter the change set', async () => {
  const repo = await fs.mkdtemp(path.join(os.tmpdir(), 'flare-nogit-'));
  await fs.writeFile(path.join(repo, 'app.js'), 'one\n');
  const workspace = makeWorkspace(repo);
  await workspace.write('node_modules/pkg/index.js', 'dep\n');
  await workspace.write('target/debug/out', 'build\n');
  await workspace.write('dist/bundle.js', 'built\n');
  await workspace.write('src/new.js', 'fresh\n');
  await workspace.edit('app.js', 'one', 'ONE');

  const diff = await workspace.diff();
  assert.deepEqual(diff.files.map(file => file.rel_path), ['app.js', 'dist/bundle.js', 'src/new.js']);
  const applied = await workspace.applyToRepo();
  assert.deepEqual(applied.modified_paths, ['app.js', 'dist/bundle.js', 'src/new.js']);
  assert.equal(await fs.readFile(path.join(repo, 'node_modules/pkg/index.js'), 'utf8'), 'dep\n');

  await workspace.dispose();
  await fs.rm(repo, { recursive: true, force: true });
});

test('a tracked file named like an ignored directory keeps its change', async () => {
  const repo = await makeGitRepo('flare-target-file-', 'node_modules/\ntarget/\n');
  await fs.writeFile(path.join(repo, 'target'), 'file that happens to be called target\n');
  await fs.writeFile(path.join(repo, 'app.js'), 'one\n');
  gitSync(repo, 'add', '-A');
  gitSync(repo, 'commit', '-qm', 'init');

  // Editing the file named `target` is a real change.
  const editing = makeWorkspace(repo);
  await editing.edit('target', 'file that', 'FILE that');
  await editing.edit('app.js', 'one', 'ONE');
  const edited = await editing.diff();
  assert.deepEqual(edited.files.map(file => file.rel_path), ['app.js', 'target']);
  await editing.dispose();

  // Deleting it is a real deletion, too.
  const deleting = makeWorkspace(repo);
  const removed = await deleting.shell('rm target', '.', 30);
  assert.equal(removed.isError, false);
  const deleted = await deleting.diff();
  assert.deepEqual(deleted.files.map(file => [file.rel_path, file.kind]), [['target', 'deleted']]);
  await deleting.dispose();

  // A tracked file called `node_modules` is the same story; a *directory* of that
  // name is still ignored for the whole tree.
  const dirRepo = await makeGitRepo('flare-target-dir-', 'node_modules/\ntarget/\n');
  await fs.writeFile(path.join(dirRepo, 'app.js'), 'one\n');
  gitSync(dirRepo, 'add', '-A');
  gitSync(dirRepo, 'commit', '-qm', 'init');
  const scratch = makeWorkspace(dirRepo);
  await scratch.write('target/debug/out', 'build\n');
  await scratch.write('node_modules/pkg/index.js', 'dep\n');
  await scratch.edit('app.js', 'one', 'ONE');
  const dirDiff = await scratch.diff();
  assert.deepEqual(dirDiff.files.map(file => file.rel_path), ['app.js']);
  await scratch.dispose();

  await fs.rm(repo, { recursive: true, force: true });
  await fs.rm(dirRepo, { recursive: true, force: true });
});

test('creating a new file named like an ignored directory keeps its change', async () => {
  const repo = await makeGitRepo('flare-target-created-', 'node_modules/\ntarget/\n');
  await fs.writeFile(path.join(repo, 'app.js'), 'one\n');
  gitSync(repo, 'add', '-A');
  gitSync(repo, 'commit', '-qm', 'init');

  // A brand-new file whose *name* is an always-ignored directory name is a real
  // change: `.gitignore`'s `node_modules/` and `target/` match directories only, and
  // the always-ignored rule is applied to directories, not to files.
  const creating = makeWorkspace(repo);
  await creating.write('target', 'a new file called target\n');
  await creating.write('node_modules', 'a new file called node_modules\n');
  await creating.edit('app.js', 'one', 'ONE');
  const created = await creating.diff();
  assert.deepEqual(
    created.files.map(file => [file.rel_path, file.kind]),
    [['app.js', 'modified'], ['node_modules', 'created'], ['target', 'created']],
  );
  const applied = await creating.applyToRepo();
  assert.deepEqual(applied.modified_paths, ['app.js', 'node_modules', 'target']);
  assert.equal(await fs.readFile(path.join(repo, 'target'), 'utf8'), 'a new file called target\n');
  assert.equal(await fs.readFile(path.join(repo, 'node_modules'), 'utf8'), 'a new file called node_modules\n');
  await creating.dispose();

  // A *directory* of either name is still ignored for the whole tree (fresh repo, so
  // the files created above cannot shadow the directories).
  const dirRepo = await makeGitRepo('flare-target-created-dir-', 'node_modules/\ntarget/\n');
  await fs.writeFile(path.join(dirRepo, 'app.js'), 'one\n');
  gitSync(dirRepo, 'add', '-A');
  gitSync(dirRepo, 'commit', '-qm', 'init');
  const scratch = makeWorkspace(dirRepo);
  await scratch.write('target/debug/out', 'build\n');
  await scratch.write('node_modules/pkg/index.js', 'dep\n');
  await scratch.edit('app.js', 'one', 'ONE');
  assert.deepEqual((await scratch.diff()).files.map(file => file.rel_path), ['app.js']);
  await scratch.dispose();

  await fs.rm(repo, { recursive: true, force: true });
  await fs.rm(dirRepo, { recursive: true, force: true });
});

test('parallel modify workspaces merge disjoint edits and mark conflicts', async () => {
  const repo = await fs.mkdtemp(path.join(os.tmpdir(), 'flare-merge-'));
  await fs.writeFile(path.join(repo, 'lines.txt'), 'one\ntwo\nthree\nfour\n');
  const first = makeWorkspace(repo);
  const second = makeWorkspace(repo);
  await first.edit('lines.txt', 'one', 'ONE');
  await second.edit('lines.txt', 'four', 'FOUR');
  const merged = await mergeModifyWorkspaces(repo, [first, second]);
  assert.deepEqual(merged.conflicts, []);
  assert.equal(await fs.readFile(path.join(repo, 'lines.txt'), 'utf8'), 'ONE\ntwo\nthree\nFOUR\n');
  const third = makeWorkspace(repo);
  const fourth = makeWorkspace(repo);
  await third.edit('lines.txt', 'two', 'TWO-a');
  await fourth.edit('lines.txt', 'two', 'TWO-b');
  const conflicted = await mergeModifyWorkspaces(repo, [third, fourth]);
  assert.equal(conflicted.conflicts.length, 1);
  assert.equal(conflicted.conflicts[0].rel, 'lines.txt');
  assert.equal(conflicted.conflicts[0].kind, 'text');
  assert.deepEqual(conflicted.conflicts[0].candidates, []);
  const text = await fs.readFile(path.join(repo, 'lines.txt'), 'utf8');
  assert.match(text, /^<<<<<<< ours\nTWO-a\n=======\nTWO-b\n>>>>>>> theirs\n/m);
  await first.dispose();
  await second.dispose();
  await third.dispose();
  await fourth.dispose();
  await fs.rm(repo, { recursive: true, force: true });
});

test('binary merge conflicts keep both candidates and never write markers into the bytes', async () => {
  const repo = await fs.mkdtemp(path.join(os.tmpdir(), 'flare-merge-binary-'));
  const base = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02, 0x03]);
  const ours = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x0a, 0x0b, 0x0c]);
  const theirs = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x0d, 0x0e, 0x0f]);
  await fs.writeFile(path.join(repo, 'logo.png'), base);
  const first = makeWorkspace(repo);
  const second = makeWorkspace(repo);
  await fs.writeFile(path.join(first.upper, 'logo.png'), ours);
  await fs.writeFile(path.join(second.upper, 'logo.png'), theirs);

  const merged = await mergeModifyWorkspaces(repo, [first, second]);
  assert.equal(merged.conflicts.length, 1);
  const conflict = merged.conflicts[0];
  assert.equal(conflict.rel, 'logo.png');
  assert.equal(conflict.kind, 'binary');
  assert.deepEqual(conflict.candidates, ['logo.png.base', 'logo.png.theirs']);
  // Bytes are exact everywhere: ours stays in place, base and theirs are preserved.
  assert.deepEqual(await fs.readFile(path.join(repo, 'logo.png')), ours);
  assert.deepEqual(await fs.readFile(path.join(repo, 'logo.png.base')), base);
  assert.deepEqual(await fs.readFile(path.join(repo, 'logo.png.theirs')), theirs);
  const onDisk = await fs.readFile(path.join(repo, 'logo.png'));
  assert.equal(onDisk.includes(Buffer.from('<<<<<<<')), false, 'no UTF-8 markers in a binary file');
  assert.deepEqual(merged.modified_paths, ['logo.png', 'logo.png.base', 'logo.png.theirs']);

  await first.dispose();
  await second.dispose();
  await fs.rm(repo, { recursive: true, force: true });
});

test('merge candidates never overwrite an existing file', async () => {
  const repo = await fs.mkdtemp(path.join(os.tmpdir(), 'flare-merge-candidate-taken-'));
  const base = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02, 0x03]);
  const ours = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x0a, 0x0b, 0x0c]);
  const theirs = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x0d, 0x0e, 0x0f]);
  await fs.writeFile(path.join(repo, 'logo.png'), base);
  // A file the repository already has under the candidate name (an earlier merge's
  // candidate, or real content) must survive untouched.
  await fs.writeFile(path.join(repo, 'logo.png.base'), 'pre-existing\n');
  const first = makeWorkspace(repo);
  const second = makeWorkspace(repo);
  await fs.writeFile(path.join(first.upper, 'logo.png'), ours);
  await fs.writeFile(path.join(second.upper, 'logo.png'), theirs);

  const merged = await mergeModifyWorkspaces(repo, [first, second]);
  assert.equal(merged.conflicts.length, 1);
  const conflict = merged.conflicts[0];
  assert.equal(conflict.kind, 'binary');
  // The taken name is skipped; the next free one is reported as the candidate.
  assert.deepEqual(conflict.candidates, ['logo.png.base.1', 'logo.png.theirs']);
  assert.equal(await fs.readFile(path.join(repo, 'logo.png.base'), 'utf8'), 'pre-existing\n');
  assert.deepEqual(await fs.readFile(path.join(repo, 'logo.png.base.1')), base);
  assert.deepEqual(await fs.readFile(path.join(repo, 'logo.png.theirs')), theirs);
  assert.deepEqual(await fs.readFile(path.join(repo, 'logo.png')), ours);
  assert.deepEqual(
    merged.modified_paths,
    ['logo.png', 'logo.png.base.1', 'logo.png.theirs'],
  );

  await first.dispose();
  await second.dispose();
  await fs.rm(repo, { recursive: true, force: true });
});

test('merge conflicts are attributed to the sibling whose change conflicted', async () => {
  const build = async () => {
    const repo = await fs.mkdtemp(path.join(os.tmpdir(), 'flare-merge-owner-'));
    await fs.writeFile(path.join(repo, 'lines.txt'), 'one\ntwo\nthree\n');
    const first = makeWorkspace(repo);
    const second = makeWorkspace(repo);
    await first.edit('lines.txt', 'two', 'TWO-a');
    await second.edit('lines.txt', 'two', 'TWO-b');
    return { repo, first, second };
  };
  const firstOwner = { callId: 'call-1', task: 'First edit' };
  const secondOwner = { callId: 'call-2', task: 'Second edit' };

  // Owners as an array parallel to the worktrees: the incoming sibling (index 1)
  // owns the conflict its change caused — the first sibling applied cleanly.
  const arrayCase = await build();
  const owned = await mergeModifyWorkspaces(arrayCase.repo, [arrayCase.first, arrayCase.second], { owners: [firstOwner, secondOwner] });
  assert.equal(owned.conflicts.length, 1);
  assert.equal(owned.conflicts[0].kind, 'text');
  assert.deepEqual(owned.conflicts[0].owner, secondOwner);

  // Owners as a Map keyed by worktree — what the batch coordinator passes.
  const mapCase = await build();
  const owners = new Map([[mapCase.first, firstOwner], [mapCase.second, secondOwner]]);
  const mapped = await mergeModifyWorkspaces(mapCase.repo, [mapCase.first, mapCase.second], { owners });
  assert.equal(mapped.conflicts.length, 1);
  assert.deepEqual(mapped.conflicts[0].owner, secondOwner);

  // Without owners the conflict carries none: it reads as the reporter's own.
  const plainCase = await build();
  const plain = await mergeModifyWorkspaces(plainCase.repo, [plainCase.first, plainCase.second]);
  assert.equal(plain.conflicts.length, 1);
  assert.equal('owner' in plain.conflicts[0], false);

  for (const scenario of [arrayCase, mapCase, plainCase]) {
    await scenario.first.dispose();
    await scenario.second.dispose();
    await fs.rm(scenario.repo, { recursive: true, force: true });
  }
});

test('identical binary changes from two siblings merge cleanly', async () => {
  const repo = await fs.mkdtemp(path.join(os.tmpdir(), 'flare-merge-binary-same-'));
  const base = Buffer.from([0x00, 0x01, 0x02]);
  const shared = Buffer.from([0x00, 0x09, 0x09]);
  await fs.writeFile(path.join(repo, 'logo.png'), base);
  const first = makeWorkspace(repo);
  const second = makeWorkspace(repo);
  await fs.writeFile(path.join(first.upper, 'logo.png'), shared);
  await fs.writeFile(path.join(second.upper, 'logo.png'), shared);

  const merged = await mergeModifyWorkspaces(repo, [first, second]);
  assert.deepEqual(merged.conflicts, []);
  assert.deepEqual(merged.modified_paths, ['logo.png']);
  assert.deepEqual(await fs.readFile(path.join(repo, 'logo.png')), shared);
  await assert.rejects(fs.stat(path.join(repo, 'logo.png.base')));
  await assert.rejects(fs.stat(path.join(repo, 'logo.png.theirs')));

  await first.dispose();
  await second.dispose();
  await fs.rm(repo, { recursive: true, force: true });
});

test('merge keeps a sibling chmod +x when the other sibling only edited the text', async () => {
  const repo = await fs.mkdtemp(path.join(os.tmpdir(), 'flare-merge-chmod-a-'));
  await fs.writeFile(path.join(repo, 'run.sh'), 'echo hi\n');
  await fs.chmod(path.join(repo, 'run.sh'), 0o644);
  const editor = makeWorkspace(repo);
  const chmodder = makeWorkspace(repo);
  await editor.edit('run.sh', 'hi', 'HELLO');
  // A worker's `chmod +x` leaves the upper copy with the same bytes under a new mode.
  await fs.mkdir(path.dirname(path.join(chmodder.upper, 'run.sh')), { recursive: true });
  await fs.copyFile(path.join(repo, 'run.sh'), path.join(chmodder.upper, 'run.sh'));
  await fs.chmod(path.join(chmodder.upper, 'run.sh'), 0o755);
  assert.deepEqual(
    (await chmodder.changedFiles()).map(change => change.rel),
    ['run.sh'],
    'a chmod is a change of its own even with identical bytes',
  );

  const merged = await mergeModifyWorkspaces(repo, [editor, chmodder]);
  assert.deepEqual(merged.conflicts, []);
  assert.equal(await fs.readFile(path.join(repo, 'run.sh'), 'utf8'), 'echo HELLO\n');
  assert.equal((await fs.lstat(path.join(repo, 'run.sh'))).mode & 0o777, 0o755, 'the +x survived the text edit');

  await editor.dispose();
  await chmodder.dispose();
  await fs.rm(repo, { recursive: true, force: true });
});

test('merge keeps an earlier sibling chmod +x when a later sibling edits the text', async () => {
  const repo = await fs.mkdtemp(path.join(os.tmpdir(), 'flare-merge-chmod-b-'));
  await fs.writeFile(path.join(repo, 'run.sh'), 'echo hi\n');
  await fs.chmod(path.join(repo, 'run.sh'), 0o644);
  const chmodder = makeWorkspace(repo);
  const editor = makeWorkspace(repo);
  await fs.mkdir(path.dirname(path.join(chmodder.upper, 'run.sh')), { recursive: true });
  await fs.copyFile(path.join(repo, 'run.sh'), path.join(chmodder.upper, 'run.sh'));
  await fs.chmod(path.join(chmodder.upper, 'run.sh'), 0o755);
  await editor.edit('run.sh', 'hi', 'HELLO');

  const merged = await mergeModifyWorkspaces(repo, [chmodder, editor]);
  assert.deepEqual(merged.conflicts, []);
  assert.equal(await fs.readFile(path.join(repo, 'run.sh'), 'utf8'), 'echo HELLO\n');
  assert.equal(
    (await fs.lstat(path.join(repo, 'run.sh'))).mode & 0o777,
    0o755,
    'a later text-only edit must not clear the earlier +x',
  );

  await chmodder.dispose();
  await editor.dispose();
  await fs.rm(repo, { recursive: true, force: true });
});

test('a supplied pre-batch base exposes a conflict the live repository would hide', async () => {
  const repo = await fs.mkdtemp(path.join(os.tmpdir(), 'flare-merge-base-'));
  await fs.writeFile(path.join(repo, 'lines.txt'), 'one\ntwo\nthree\n');
  const first = makeWorkspace(repo);
  const second = makeWorkspace(repo);
  await first.edit('lines.txt', 'two', 'TWO first');
  await second.edit('lines.txt', 'two', 'TWO second');

  // The pre-batch base, captured before any sibling lands.
  const baseBytes = new Map([['lines.txt', await fs.readFile(path.join(repo, 'lines.txt'))]]);
  const baseModes = new Map([['lines.txt', (await fs.lstat(path.join(repo, 'lines.txt'))).mode & 0o777]]);

  // Sibling 1 lands first, exactly as an early flush of the batch would have it.
  await first.applyToRepo();
  assert.equal(await fs.readFile(path.join(repo, 'lines.txt'), 'utf8'), 'one\nTWO first\nthree\n');

  const merged = await mergeModifyWorkspaces(repo, [second], { baseBytes, baseModes });
  assert.equal(merged.conflicts.length, 1, 'the pre-batch base turns the overwrite into a conflict');
  assert.equal(merged.conflicts[0].rel, 'lines.txt');
  const text = await fs.readFile(path.join(repo, 'lines.txt'), 'utf8');
  assert.match(text, /<<<<<<< ours\nTWO first\n=======\nTWO second\n>>>>>>> theirs/m);

  await first.dispose();
  await second.dispose();
  await fs.rm(repo, { recursive: true, force: true });
});

test('a worker started after an earlier batch landed merges its edit cleanly', async () => {
  const repo = await fs.mkdtemp(path.join(os.tmpdir(), 'flare-merge-late-worker-'));
  await fs.writeFile(path.join(repo, 'lines.txt'), 'one\n');

  // The batch's pre-batch base: the file before any sibling of it landed.
  const baseBytes = new Map([['lines.txt', await fs.readFile(path.join(repo, 'lines.txt'))]]);
  const baseModes = new Map([['lines.txt', (await fs.lstat(path.join(repo, 'lines.txt'))).mode & 0o777]]);

  // An earlier sibling of the batch lands first, adding a line.
  const earlier = makeWorkspace(repo);
  await earlier.write('lines.txt', 'one\ntwo\n');
  await earlier.applyToRepo();
  assert.equal(await fs.readFile(path.join(repo, 'lines.txt'), 'utf8'), 'one\ntwo\n');

  // A straggler starts now — it never saw the pre-batch file — and edits the line the
  // earlier sibling added.
  const late = makeWorkspace(repo);
  await late.edit('lines.txt', 'two', 'two late');
  assert.equal(
    late.baseSnapshots.get('lines.txt')?.bytes?.toString('utf8'),
    'one\ntwo\n',
    'the workspace recorded the post-batch file it edited from as its own base',
  );

  // Merging it against the batch-wide pre-batch base would report a conflict; the
  // worker's own recorded base applies its edit cleanly.
  const merged = await mergeModifyWorkspaces(repo, [late], { baseBytes, baseModes });
  assert.deepEqual(merged.conflicts, []);
  assert.equal(await fs.readFile(path.join(repo, 'lines.txt'), 'utf8'), 'one\ntwo late\n');
  assert.deepEqual(merged.modified_paths, ['lines.txt']);

  // Concurrent siblings of one batch both record the same pre-batch bytes, so their merge
  // still sees the pre-batch base and reports a conflict.
  const first = makeWorkspace(repo);
  const second = makeWorkspace(repo);
  await first.edit('lines.txt', 'two late', 'TWO first');
  await second.edit('lines.txt', 'two late', 'TWO second');
  const concurrent = await mergeModifyWorkspaces(repo, [first, second]);
  assert.equal(concurrent.conflicts.length, 1);
  assert.match(
    await fs.readFile(path.join(repo, 'lines.txt'), 'utf8'),
    /<<<<<<< ours\nTWO first\n=======\nTWO second\n>>>>>>> theirs/m,
  );

  await earlier.dispose();
  await late.dispose();
  await first.dispose();
  await second.dispose();
  await fs.rm(repo, { recursive: true, force: true });
});

test('formatConflictsBlock lists each conflict with its preserved candidates', () => {
  assert.equal(formatConflictsBlock([]), '');
  assert.equal(formatConflictsBlock(undefined), '');
  const block = formatConflictsBlock([
    { rel: 'logo.png', kind: 'binary', reason: 'binary conflict — kept ours in place, no markers written', candidates: ['logo.png.base', 'logo.png.theirs'] },
    { rel: 'lines.txt', kind: 'text', reason: '1 merge conflict(s) — conflict markers written', candidates: [] },
  ]);
  assert.match(block, /^\n\nConflicts \(2\)/);
  // No owner: these came from applying this worker's own change (a blocked escape, say),
  // not from a sibling batch merge.
  assert.match(block, /^\n\nConflicts \(2\) — this worker's change could not be applied to the repository:/);
  assert.match(block, /- logo\.png — binary conflict — kept ours in place, no markers written; candidates: logo\.png\.base, logo\.png\.theirs/);
  assert.match(block, /- lines\.txt — 1 merge conflict\(s\) — conflict markers written$/m);
});

test('formatSiblingConflictsBlock names the owning worker for each conflict', () => {
  assert.equal(formatSiblingConflictsBlock([]), '');
  assert.equal(formatSiblingConflictsBlock(undefined), '');
  const block = formatSiblingConflictsBlock([
    {
      rel: 'lines.txt',
      kind: 'text',
      reason: '1 merge conflict(s) — conflict markers written',
      candidates: [],
      owner: { callId: 'call-1', task: 'First edit' },
    },
    {
      rel: 'logo.png',
      kind: 'binary',
      reason: 'binary conflict — kept ours in place, no markers written',
      candidates: ['logo.png.base', 'logo.png.theirs'],
      owner: { callId: 'call-2', task: '' },
    },
  ]);
  assert.match(block, /^\n\nSibling conflicts \(2\) — other modify workers in this batch did not merge cleanly \(this worker's own change applied\):/);
  assert.match(block, /- lines\.txt — 1 merge conflict\(s\) — conflict markers written \(owner: modify\(First edit\)\)$/m);
  assert.match(block, /- logo\.png — binary conflict — kept ours in place, no markers written; candidates: logo\.png\.base, logo\.png\.theirs \(owner: modify call-2\)$/m);
});

test('a modify worker reports merge conflicts instead of clean success', async () => {
  const repo = await fs.mkdtemp(path.join(os.tmpdir(), 'flare-modify-conflict-'));
  await fs.writeFile(path.join(repo, 'a.txt'), 'one\n');
  const writeArgs = JSON.stringify({ path: 'a.txt', content: 'two\n' });
  const finishArgs = JSON.stringify({ success: true, summary: 'updated a.txt', pins: [], image_pins: [] });
  let round = 0;
  const fakeClient = {
    async *sessionTurn() {
      round += 1;
      if (round === 1) {
        yield {
          tool_call_delta: { call_index: 0, id: 'call-write', name: 'write', arguments_delta: writeArgs, completed: true, arguments_json: writeArgs },
        };
        yield { completed: { continuation: { continuation_id: 'worker-cont-1' }, finish_reason: 'tool_calls', prompt_tokens: 10, reused_tokens: 5, output_tokens: 2 } };
      } else {
        yield {
          tool_call_delta: { call_index: 0, id: 'call-finish', name: 'finish', arguments_delta: finishArgs, completed: true, arguments_json: finishArgs },
        };
        yield { completed: { continuation: { continuation_id: 'worker-cont-2' }, finish_reason: 'tool_calls', prompt_tokens: 12, reused_tokens: 8, output_tokens: 2 } };
      }
    },
    async deleteContinuation() {},
  };
  const service = {
    client: fakeClient,
    adapter: {
      async capabilities() {
        return { strict_tools: true, speculative_grammar_delivery: true, supports_vision: false, max_model_len: 1000000 };
      },
    },
  };
  const merged = {
    modified_paths: ['a.txt'],
    conflicts: [{ rel: 'a.txt', kind: 'text', reason: '1 merge conflict(s) — conflict markers written', candidates: [] }],
  };
  const result = await runWorker({
    service,
    kind: 'modify',
    assignment: 'Change a.txt',
    allTurnCalls: [{ id: 'call-modify', name: 'modify', arguments: '{}', continuationId: 'trunk-cont' }],
    activeCallId: 'call-modify',
    repoRoot: repo,
    signal: new AbortController().signal,
    onModifyResult: releasing(merged),
  });
  assert.match(result, /^success: false\nSummary: updated a\.txt/);
  assert.match(result, /Conflicts \(1\)/);
  assert.match(result, /- a\.txt — 1 merge conflict\(s\) — conflict markers written/);

  // A clean merge still reports plain success with no conflicts section.
  round = 0;
  const clean = await runWorker({
    service,
    kind: 'modify',
    assignment: 'Change a.txt',
    allTurnCalls: [{ id: 'call-modify', name: 'modify', arguments: '{}', continuationId: 'trunk-cont' }],
    activeCallId: 'call-modify',
    repoRoot: repo,
    signal: new AbortController().signal,
    onModifyResult: releasing({ modified_paths: ['a.txt'], conflicts: [] }),
  });
  assert.match(clean, /^success: true\nSummary: updated a\.txt/);
  assert.equal(clean.includes('Conflicts ('), false);

  // An early joiner's batch join resolves `undefined`: its worktree is queued, not
  // applied, and the result says so instead of implying the repository holds it.
  round = 0;
  const queuedResult = await runWorker({
    service,
    kind: 'modify',
    assignment: 'Change a.txt',
    allTurnCalls: [{ id: 'call-modify', name: 'modify', arguments: '{}', continuationId: 'trunk-cont' }],
    activeCallId: 'call-modify',
    repoRoot: repo,
    signal: new AbortController().signal,
    onModifyResult: releasing(undefined),
  });
  assert.match(queuedResult, /^success: true\nSummary: updated a\.txt/);
  assert.match(queuedResult, /Batch: this change is merged with the sibling modify workers' changes before your next step/);

  await fs.rm(repo, { recursive: true, force: true });
});

test('a last joiner reports a sibling\'s conflict without failing itself', async () => {
  const repo = await fs.mkdtemp(path.join(os.tmpdir(), 'flare-modify-sibling-conflict-'));
  await fs.writeFile(path.join(repo, 'b.txt'), 'one\n');
  const writeArgs = JSON.stringify({ path: 'b.txt', content: 'two\n' });
  const finishArgs = JSON.stringify({ success: true, summary: 'updated b.txt', pins: [], image_pins: [] });
  let round = 0;
  const fakeClient = {
    async *sessionTurn() {
      round += 1;
      if (round === 1) {
        yield {
          tool_call_delta: { call_index: 0, id: 'call-write', name: 'write', arguments_delta: writeArgs, completed: true, arguments_json: writeArgs },
        };
        yield { completed: { continuation: { continuation_id: 'worker-cont-1' }, finish_reason: 'tool_calls', prompt_tokens: 10, reused_tokens: 5, output_tokens: 2 } };
      } else {
        yield {
          tool_call_delta: { call_index: 0, id: 'call-finish', name: 'finish', arguments_delta: finishArgs, completed: true, arguments_json: finishArgs },
        };
        yield { completed: { continuation: { continuation_id: 'worker-cont-2' }, finish_reason: 'tool_calls', prompt_tokens: 12, reused_tokens: 8, output_tokens: 2 } };
      }
    },
    async deleteContinuation() {},
  };
  const service = {
    client: fakeClient,
    adapter: {
      async capabilities() {
        return { strict_tools: true, speculative_grammar_delivery: true, supports_vision: false, max_model_len: 1000000 };
      },
    },
  };
  const own = { callId: 'call-second', task: 'Second edit' };
  const sibling = { callId: 'call-first', task: 'First edit' };
  const run = (conflicts) => runWorker({
    service,
    kind: 'modify',
    assignment: 'Edit b.txt',
    allTurnCalls: [{ id: 'call-second', name: 'modify', arguments: '{}', continuationId: 'trunk-cont' }],
    activeCallId: 'call-second',
    repoRoot: repo,
    signal: new AbortController().signal,
    onModifyResult: releasing({ modified_paths: ['b.txt'], conflicts }),
  });

  // The only conflict belongs to the sibling that already reported success: this
  // worker's own change applied, so its result stays successful and names the owner.
  round = 0;
  const siblingOnly = await run([
    { rel: 'lines.txt', kind: 'text', reason: '1 merge conflict(s) — conflict markers written', candidates: [], owner: sibling },
  ]);
  assert.match(siblingOnly, /^success: true\nSummary: updated b\.txt/);
  assert.equal(siblingOnly.includes('\n\nConflicts ('), false, 'no own-conflict block');
  assert.match(siblingOnly, /Sibling conflicts \(1\) — other modify workers in this batch did not merge cleanly/);
  assert.match(siblingOnly, /- lines\.txt — 1 merge conflict\(s\) — conflict markers written \(owner: modify\(First edit\)\)/);

  // Its own conflict still fails it — and only its own lines are in `Conflicts`.
  round = 0;
  const ownConflict = await run([
    { rel: 'lines.txt', kind: 'text', reason: '1 merge conflict(s) — conflict markers written', candidates: [], owner: sibling },
    { rel: 'b.txt', kind: 'text', reason: '2 merge conflict(s) — conflict markers written', candidates: [], owner: own },
  ]);
  assert.match(ownConflict, /^success: false\nSummary: updated b\.txt/);
  assert.match(ownConflict, /Conflicts \(1\) — this worker's change was merged with sibling modify workers and did not apply cleanly:\n- b\.txt — 2 merge conflict\(s\) — conflict markers written/);
  assert.match(ownConflict, /Sibling conflicts \(1\)[\s\S]*- lines\.txt — 1 merge conflict\(s\) — conflict markers written \(owner: modify\(First edit\)\)/);

  await fs.rm(repo, { recursive: true, force: true });
});

test('applying a workspace leaves existing git objects alone and tolerates read-only internals', async () => {
  const repo = await makeGitRepo('flare-apply-gitobjects-', 'node_modules/\n');
  await fs.writeFile(path.join(repo, 'app.js'), 'one\n');
  gitSync(repo, 'add', '-A');
  gitSync(repo, 'commit', '-qm', 'init');

  const workspace = makeWorkspace(repo);
  await workspace.edit('app.js', 'one', 'ONE');
  await workspace.write('second.js', 'two\n');
  // A worker that commits inside its workspace writes loose objects into the upper layer.
  const committed = await workspace.shell('git add -A && git commit -qm second', '.', 30);
  assert.equal(committed.isError, false);

  const upperObjects = path.join(workspace.upper, '.git', 'objects');
  const freshObjects = [];
  for (const dir of await fs.readdir(upperObjects)) {
    if (!/^[0-9a-f]{2}$/.test(dir)) continue;
    for (const name of await fs.readdir(path.join(upperObjects, dir))) {
      const rel = `.git/objects/${dir}/${name}`;
      if (!(await fs.stat(path.join(repo, rel)).catch(() => undefined))) freshObjects.push(rel);
    }
  }
  assert.ok(freshObjects.length > 0, 'the workspace commit should have created loose objects');

  // An object that already exists in the repository: content-addressed, so git wrote it
  // 0444 and copying over it raised EACCES before the fix. The repository's bytes win.
  const [collided, fresh] = freshObjects;
  await fs.mkdir(path.dirname(path.join(repo, collided)), { recursive: true });
  await fs.writeFile(path.join(repo, collided), 'already here\n');
  await fs.chmod(path.join(repo, collided), 0o444);

  const applied = await workspace.applyToRepo();
  assert.deepEqual(applied.modified_paths, ['app.js', 'second.js']);
  assert.equal(await fs.readFile(path.join(repo, 'app.js'), 'utf8'), 'ONE\n');
  assert.equal(await fs.readFile(path.join(repo, collided), 'utf8'), 'already here\n');
  assert.deepEqual(
    await fs.readFile(path.join(repo, fresh)),
    await fs.readFile(path.join(workspace.upper, fresh)),
  );

  // A `.git` internal that cannot be written is tolerated; a working-tree file still fails loudly.
  const originalCopyFile = fs.copyFile;
  try {
    fs.copyFile = async (src, dest, ...rest) => {
      if (String(dest).includes(`${path.sep}.git${path.sep}`)) {
        const error = new Error('permission denied');
        error.code = 'EACCES';
        throw error;
      }
      return originalCopyFile.call(fs, src, dest, ...rest);
    };
    await workspace.applyToRepo();

    fs.copyFile = async () => {
      const error = new Error('permission denied');
      error.code = 'EACCES';
      throw error;
    };
    await assert.rejects(workspace.applyToRepo(), /permission denied/);
  } finally {
    fs.copyFile = originalCopyFile;
  }

  await workspace.dispose();
  await fs.rm(repo, { recursive: true, force: true });
});

/** Run agent.js against a fake ctx and capture what it registers. */
function loadAgentPlugin(configOverrides = {}) {
  const tools = new Map();
  const handlers = new Map();
  const promptSections = [];
  const ctx = {
    get: () => undefined,
    on: (event, handler, options) => {
      handlers.set(event, [...(handlers.get(event) ?? []), { handler, options }]);
    },
    systemPrompt: { section: section => promptSections.push(section) },
    tools: { register: tool => { tools.set(tool.name, tool); } },
  };
  applyAgent(ctx, {
    ...AgentConfig({
      loadAgentsMd: false,
      safetyEnabled: false,
      allowUnsafe: true,
      safetyThreshold: 0.9,
    }),
    ...configOverrides,
  });
  return { tools, handlers, promptSections };
}

test('agent.js registers the main-thread tools with catalog.js descriptions', () => {
  const { tools } = loadAgentPlugin();
  assert.deepEqual([...tools.keys()], MAIN_ALLOWED_TOOLS);
  const catalog = buildFlareCatalog({ supports_vision: false });
  for (const name of MAIN_ALLOWED_TOOLS) {
    const registered = tools.get(name);
    const entry = catalog.find(tool => tool.name === name);
    assert.ok(entry, `${name} must exist in the wire catalog`);
    const spec = mainToolSpec(name, { supports_vision: false });
    assert.equal(spec.name, name);
    // The registry description and parameter description are the wire catalog's, verbatim.
    assert.equal(registered.description, entry.description);
    assert.equal(spec.description, entry.description);
    assert.equal(spec.parameterDescription, entry.parameters.properties[spec.parameterName].description);
    assert.deepEqual(registered.parameters.required, [spec.parameterName]);
    assert.equal(registered.parameters.properties[spec.parameterName].description, spec.parameterDescription);
    // `mainToolSpec` defaults to the non-vision variant the registry registers.
    assert.deepEqual(mainToolSpec(name), spec);
  }
  // Only the three main-thread kinds have a spec.
  assert.equal(mainToolSpec('shell'), undefined);
  assert.equal(mainToolSpec('bash'), undefined);
});

test('non-vision catalog carries the light sequential modify guidance and never names vision tools', () => {
  const catalog = buildFlareCatalog({ supports_vision: false });
  assert.ok(!catalog.some(tool => tool.name === 'view_image'));
  const serialized = JSON.stringify(catalog);
  assert.ok(!serialized.includes('image_pins'), 'non-vision catalog must not mention image_pins');
  assert.ok(!serialized.includes('view_image'), 'non-vision catalog must not mention view_image');
  const modify = catalog.find(tool => tool.name === 'modify');
  assert.match(modify.description, /light, self-contained unit—one cohesive feature, fix, or small cluster of files/);
  assert.match(modify.description, /not a monolithic pass/);
  assert.match(modify.description, /run `modify` calls sequentially when their units share files/);
  assert.match(modify.description, /only when their edits are strictly file-disjoint and interface-independent/);
  assert.match(modify.description, /never have parallel `modify` workers `git commit`/);
  assert.doesNotMatch(modify.description, /inspects artifacts visually/);
  assert.ok(!modify.description.includes('image_pins'));
  const finish = catalog.find(tool => tool.name === 'finish');
  assert.match(finish.description, /\{success, summary, pins\}/);
  assert.equal(finish.parameters.properties.image_pins, undefined);
});

test('vision catalog adds view_image and image_pins and keeps the light sequential modify guidance', () => {
  const catalog = buildFlareCatalog({ supports_vision: true });
  assert.ok(catalog.some(tool => tool.name === 'view_image'));
  const modify = catalog.find(tool => tool.name === 'modify');
  assert.match(modify.description, /`read`, `grep`, `view_image`, `edit`, `write`, `shell`, `finish`/);
  assert.match(modify.description, /inspects artifacts visually/);
  assert.ok(modify.description.endsWith('Optional `image_pins` expand final artifacts visually.'));
  assert.match(modify.description, /light, self-contained unit—one cohesive feature, fix, or small cluster of files/);
  assert.match(modify.description, /run `modify` calls sequentially when their units share files/);
  assert.match(modify.description, /never have parallel `modify` workers `git commit`/);
  const scout = catalog.find(tool => tool.name === 'scout');
  assert.match(scout.description, /`read`, `grep`, `view_image`, `shell`, `finish`/);
  const finish = catalog.find(tool => tool.name === 'finish');
  assert.ok(finish.parameters.properties.image_pins);
  assert.match(finish.description, /\{success, summary, pins, image_pins\}/);
  // The non-vision and vision modify texts differ only in the vision additions.
  const plain = buildFlareCatalog({ supports_vision: false }).find(tool => tool.name === 'modify');
  assert.notEqual(plain.description, modify.description);
});

test('WORKER_ONLY_TOOLS is the catalog minus the main-thread tools', () => {
  const catalog = buildFlareCatalog({ supports_vision: true });
  const workerOnly = catalog.map(tool => tool.name).filter(name => !MAIN_ALLOWED_TOOLS.includes(name));
  assert.deepEqual([...WORKER_ONLY_TOOLS].sort(), [...workerOnly].sort());
  assert.deepEqual([...WORKER_ONLY_TOOLS].sort(), ['edit', 'finish', 'grep', 'read', 'shell', 'view_image', 'write']);
  const { tools } = loadAgentPlugin();
  for (const name of WORKER_ONLY_TOOLS) assert.ok(!tools.has(name), `${name} must not be registered on the main thread`);
});

test('the main thread refuses worker-only tools with flare-code\'s guiding error and delegates the rest', async () => {
  const { handlers } = loadAgentPlugin();
  const registered = handlers.get('tools/pre-execute') ?? [];
  assert.equal(registered.length, 1);
  const [{ handler: listener, options }] = registered;
  assert.equal(options?.global, true);
  let nextCalls = 0;
  const next = async () => { nextCalls += 1; return { kind: 'allow' }; };
  for (const name of WORKER_ONLY_TOOLS) {
    const reason = `Tool \`${name}\` is not callable on the main thread; dispatch a \`scout\`, \`audit\`, or \`modify\` transaction first.`;
    assert.equal(mainThreadDisallowedToolReason(name), reason);
    assert.deepEqual(await listener({ name }, next), { kind: 'deny', reason });
  }
  assert.equal(nextCalls, 0, 'a denied call never reaches the next policy handler');
  for (const name of ['scout', 'audit', 'modify', 'bash', 'some-other-tool']) {
    assert.equal(mainThreadDisallowedToolReason(name), undefined);
    assert.deepEqual(await listener({ name }, next), { kind: 'allow' });
  }
  assert.equal(nextCalls, 5);
  // A worker-only name DSH *does* resolve to a real definition (a host tool that shares the
  // name, e.g. tool-fs's `read`) is dispatched normally instead of being shadowed here.
  assert.deepEqual(await listener({ name: 'read', definition: { name: 'read' } }, next), { kind: 'allow' });
  assert.equal(nextCalls, 6);
  assert.equal(mainThreadDisallowedToolReason(undefined), undefined);
  assert.equal(mainThreadDisallowedToolReason(''), undefined);
});

test('flare-agent progressUpdates defaults to true and can be disabled via config', () => {
  assert.equal(AgentConfig({}).progressUpdates, true);

  const defaultLoaded = loadAgentPlugin();
  const defaultText = defaultLoaded.promptSections[0].text({ session: undefined });
  assert.ok(defaultText.includes('Progress updates:'));
  assert.ok(defaultText.includes('Between `scout`, `audit`, and `modify` dispatches'));
  assert.equal(defaultText, withProgressUpdates(DEFAULT_MAIN_SYSTEM_PROMPT));

  const enabledLoaded = loadAgentPlugin({ progressUpdates: true });
  const enabledText = enabledLoaded.promptSections[0].text({ session: undefined });
  assert.ok(enabledText.includes('Progress updates:'));
  assert.equal(enabledText, withProgressUpdates(DEFAULT_MAIN_SYSTEM_PROMPT));

  // Explicitly off: the block is omitted and the prompt is flare-code's verbatim.
  const disabledLoaded = loadAgentPlugin({ progressUpdates: false });
  const disabledText = disabledLoaded.promptSections[0].text({ session: undefined });
  assert.ok(!disabledText.includes('Progress updates:'));
  assert.equal(disabledText, DEFAULT_MAIN_SYSTEM_PROMPT);
});

test('scout/audit/modify task descriptions target <=400 chars under a 600-char hard cap', () => {
  const catalog = buildFlareCatalog({ supports_vision: false });
  for (const [name, key] of [['scout', 'question'], ['audit', 'question'], ['modify', 'task']]) {
    const tool = catalog.find(entry => entry.name === name);
    assert.ok(tool, `${name} must be in the catalog`);
    const schema = tool.parameters.properties[key];
    assert.equal(schema.maxLength, 600, `${name}.${key} keeps maxLength 600`);
    assert.equal(schema.minLength, 1, `${name}.${key} keeps minLength 1`);
    assert.match(schema.description, /target ≤400 chars/, `${name} names the 400-char working target`);
    assert.match(schema.description, /hard cap 600 — calls over 600 fail/, `${name} names the 600-char hard cap`);
    assert.match(schema.description, /never paste code blocks, diffs, or full specs/, `${name} forbids pasted payloads`);
  }
  const modify = catalog.find(entry => entry.name === 'modify').parameters.properties.task;
  // `modify` matches scout/audit: 1-2 short sentences, not a 2-4 sentence paragraph.
  assert.match(modify.description, /1-2 short sentences/);
  assert.doesNotMatch(modify.description, /2-4 short sentences/);
  assert.match(modify.description, /If a change needs more detail than 1-2 short sentences, split it into smaller sequential `modify` calls\./);
  // The registry's parameter description is the catalog's, verbatim (single source of truth).
  assert.equal(mainToolSpec('modify').parameterDescription, modify.description);
});

test('over-600 fork prompts report the exact length and overage delta', () => {
  assert.equal(parseAssignment('modify', { task: '  in range  ' }), 'in range');
  assert.equal(parseAssignment('scout', { question: 'x'.repeat(600) }).length, 600);
  assert.equal(parseAssignment('audit', { question: 'y'.repeat(600) }).length, 600);

  const expected = (subject, length, over) =>
    `${subject} is ${length} chars (${over} over the 600-char fork prompt limit); trim to <=400 chars or split into smaller sequential calls.`;
  assert.throws(
    () => parseAssignment('modify', { task: 'a'.repeat(601) }),
    error => error.message === expected('modify task', 601, 1),
  );
  assert.throws(
    () => parseAssignment('scout', { question: 'q'.repeat(617) }),
    error => error.message === expected('scout question', 617, 17),
  );
  assert.throws(
    () => parseAssignment('audit', { question: 'z'.repeat(900) }),
    error => error.message === expected('audit question', 900, 300),
  );
  // Trimmed length decides: 600 characters plus surrounding spaces is accepted.
  assert.equal(parseAssignment('modify', { task: `  ${'t'.repeat(600)}  ` }).length, 600);
  assert.throws(() => parseAssignment('modify', { task: '   ' }), /modify task must not be empty/);
  // `/btw` reports the same length/overage facts with its own recovery advice.
  assert.equal(
    forkPromptOverLimitMessage('btw question', 612, 'trim to <=400 chars'),
    'btw question is 612 chars (12 over the 600-char fork prompt limit); trim to <=400 chars.',
  );
});

test('fork prompt length is counted in Unicode code points, matching JSON schema maxLength', () => {
  // `'😀'.repeat(301)` is 602 UTF-16 code units but 301 code points — the unit JSON schema
  // `maxLength` counts — so it must be accepted, not rejected as an over-limit prompt.
  const emoji = '😀'.repeat(301);
  assert.equal(emoji.length, 602);
  assert.equal(parseAssignment('modify', { task: emoji }), emoji);
  assert.equal(parseAssignment('scout', { question: emoji }), emoji);
  assert.equal(parseAssignment('audit', { question: emoji }), emoji);
  // The exact boundary is 600 code points, however many UTF-16 units that takes.
  assert.equal(parseAssignment('modify', { task: '😀'.repeat(600) }).length, 1200);
  // Over the limit, the reported count and overage are code points as well.
  assert.throws(
    () => parseAssignment('scout', { question: '😀'.repeat(601) }),
    error => error.message === 'scout question is 601 chars (1 over the 600-char fork prompt limit); trim to <=400 chars or split into smaller sequential calls.',
  );
});
