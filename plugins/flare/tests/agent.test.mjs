import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  MAIN_ALLOWED_TOOLS,
  MAX_FORK_PROMPT_CHARS,
  SOFT_FORK_PROMPT_CHARS,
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
  forkPromptSoftNote,
  mainThreadDisallowedToolReason,
  parseAssignment,
} from '../agent.js';
import {
  DEFAULT_MAIN_SYSTEM_PROMPT,
  PROGRESS_UPDATES,
  composeSystemPrompt,
  defaultMainSystemPrompt,
  withProgressUpdates,
} from '../src/system-prompt.js';
import { makeWorkspace, releasing, requireOverlayShell } from './support/workspaces.mjs';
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
  assert.match(DEFAULT_MAIN_SYSTEM_PROMPT, /\(aim for <=400 chars; calls over 1200 are rejected\)/);
  assert.match(DEFAULT_MAIN_SYSTEM_PROMPT, /\*\*Scout budget:\*\* run at most one focused `scout`\/`audit` wave before dispatching `modify`/);
  assert.match(DEFAULT_MAIN_SYSTEM_PROMPT, /scouts\/audits have a 32-round cap/);
  assert.match(DEFAULT_MAIN_SYSTEM_PROMPT, /never launch a second scout wave over the same target/);
  assert.match(DEFAULT_MAIN_SYSTEM_PROMPT, /Keep each fork brief <=400 chars and never past the 1200-char hard cap/);
  assert.match(DEFAULT_MAIN_SYSTEM_PROMPT, /\*\*Checkpoint, don't marathon:\*\*/);
  assert.match(DEFAULT_MAIN_SYSTEM_PROMPT, /well under half its 128-round budget/);
  assert.match(DEFAULT_MAIN_SYSTEM_PROMPT, /one quick focused check \(not a full suite\)/);
  assert.match(DEFAULT_MAIN_SYSTEM_PROMPT, /applied partial changes from its round limit, continue from those files/);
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
  // The old FreeHand-specific "Before a lengthy operation" narration is gone.
  assert.doesNotMatch(PROGRESS_UPDATES, /Before a lengthy operation/);
  const prompt = withProgressUpdates(DEFAULT_MAIN_SYSTEM_PROMPT);
  assert.ok(prompt.includes('\n\nProgress updates:\n'));
  assert.ok(prompt.indexOf('Progress updates:') > prompt.indexOf('Core operating rules:'));
  assert.ok(prompt.indexOf('Progress updates:') < prompt.indexOf('\n\nSpecialists:'));
  assert.ok(prompt.endsWith('Call `finish(success, summary, pins)` alone to complete a workspace mission.'));
});

/** The `- …` bullets directly under a prompt header, in order. */
function sectionBullets(prompt, header) {
  const lines = prompt.split('\n');
  const start = lines.indexOf(header);
  assert.ok(start >= 0, `expected the prompt to carry the header: ${header}`);
  const bullets = [];
  for (let index = start + 1; index < lines.length && lines[index].startsWith('- '); index += 1) {
    bullets.push(lines[index]);
  }
  return bullets;
}

const WORKING_AGREEMENTS_BULLETS = [
  '- If a requested action fails, report the exact failure first, then diagnose within the stated scope. Ask before a workaround that replaces the inputs or outputs, changes what the result would mean, or exceeds that scope.',
  '- Never substitute a proxy run, reduced case, or nearby artifact for the evidence the request names; if a proxy would be useful, label it as a proxy and ask before treating it as the answer.',
  '- Ground causal claims in the source, runtime state, or logs you inspected rather than a plausible narrative, and check the surface that was named rather than a nearby clone, a stale document, or a similarly named script.',
  '- When a conclusion is challenged, re-check the evidence by reasoning over existing reports and separate what is observed, inferred, uncertain, and still worth testing.',
  '- A failed or cancelled `modify` leaves the workspace unchanged, so recover by re-dispatching it with a narrower objective or by reporting the blocker; do not go looking for partial edits in the tree.',
  '- Ask the user only when a decision changes the result and neither the request nor the repository settles it; otherwise take the reversible reading, say which assumption you took, and proceed.',
  '- Report what changed, where, and what was verified, including skipped or failed checks, rather than a summary of the activity. When asked for status or progress, show concrete state—files, commands, outputs, counts, blockers—not reassurance.',
  '- When blocked, state the requested action, the exact blocker, the evidence gathered, any state already changed, and the lowest-risk next option.',
];

const USER_FACING_PROSE_BULLETS = [
  "- Write every sentence so it stands without the conversation: give an object's semantic role and durable identifier (path, schema, revision) on first reference, explain a concept before the identifier, and describe the system as it exists rather than how it got there.",
  '- Never use lifecycle labels (`new`, `old`, `current`, `phase 2`) or false definite references (`the capture`, `this approach`) as identities unless that exact object was introduced locally.',
  '- State evidence as conditions, measurement, result, and conclusion. Documentation is a present-state specification, not a changelog; chronology belongs only in documents that are explicitly historical.',
  '- Comments, commit messages, PR text, and artifacts written for the user state behavior, invariants, technical reason, compatibility impact, and validation — never the sequence of attempts (brief inter-dispatch progress updates are exempt).',
  "- These rules govern every sentence written for the user: chat answers, status and blocked reports, generated artifacts, documentation, comments, commit messages, and PR text. A specialist's brief or report back to the parent agent is not user-facing, inherits the parent's context, and follows the shared-context rule instead.",
];

const IMAGES_BULLET = '- Images: this core accepts images, so give `scout`, `audit`, or `modify` the path of a screenshot, rendered artifact, or other image when the question or the result is visual. `scout` and `audit` inspect images and may return image pins; `modify` may finish with `image_pins` for images you must see directly.';

test('defaultMainSystemPrompt advertises view_image and images only on a vision core', () => {
  // The non-vision prompt is the historical default, byte for byte.
  assert.equal(DEFAULT_MAIN_SYSTEM_PROMPT, defaultMainSystemPrompt(false));
  assert.equal(defaultMainSystemPrompt(), DEFAULT_MAIN_SYSTEM_PROMPT);

  const nonVision = defaultMainSystemPrompt(false);
  const vision = defaultMainSystemPrompt(true);

  // `grep` is callable in every worker kind on both cores.
  for (const [label, prompt] of [['non-vision', nonVision], ['vision', vision]]) {
    assert.ok(
      vision === prompt
        ? prompt.includes('(`read`, `grep`, `view_image`, `shell`, `finish`)')
        : prompt.includes('(`read`, `grep`, `shell`, `finish`)'),
      `${label}: scout/audit list names grep`,
    );
    assert.ok(
      prompt.includes('(`read`, `grep`, `edit`, `write`, `shell`, `finish`)')
        || prompt.includes('(`read`, `grep`, `view_image`, `edit`, `write`, `shell`, `finish`)'),
      `${label}: modify list names grep`,
    );
    assert.match(prompt, /On the main thread, ONLY `scout`, `audit`, and `modify` are callable \(`read`, `grep`, `edit`, `write`, `shell`, and `finish` are NOT available/);
  }

  // Text-only core: no view_image, no image pins, no Images bullet.
  assert.ok(!nonVision.includes('view_image'));
  assert.ok(!nonVision.includes('image_pins'));
  assert.ok(!nonVision.includes('- Images:'));
  // A vision core names view_image in all three specialist lists plus the Images bullet.
  assert.equal(
    vision.split('\n').filter(line => line.includes('(`read`, `grep`, `view_image`, `shell`, `finish`)')).length,
    2,
    'scout and audit both advertise view_image on a vision core',
  );
  assert.equal(
    vision.split('\n').filter(line => line.includes('(`read`, `grep`, `view_image`, `edit`, `write`, `shell`, `finish`)')).length,
    1,
    'modify advertises view_image on a vision core',
  );
  assert.deepEqual(sectionBullets(vision, 'Specialists:').filter(bullet => bullet.startsWith('- Images:')), [IMAGES_BULLET]);

  // The two prompts differ only by the three tool lists and the Images bullet.
  const visionWithoutImages = vision.split('\n').filter(line => line !== IMAGES_BULLET);
  const nonVisionLines = nonVision.split('\n');
  assert.equal(visionWithoutImages.length, nonVisionLines.length);
  const changed = visionWithoutImages
    .map((line, index) => (line === nonVisionLines[index] ? undefined : index))
    .filter(index => index !== undefined);
  assert.equal(changed.length, 3, 'exactly the scout/audit/modify lines differ');
  for (const index of changed) {
    assert.match(nonVisionLines[index], /^- `(scout|audit|modify)\(/);
    assert.ok(!nonVisionLines[index].includes('view_image'));
    assert.ok(visionWithoutImages[index].includes('`view_image`'));
  }
});

test('the prompt carries all 8 Working agreements and all 5 User-facing prose rules verbatim', () => {
  for (const supportsVision of [false, true]) {
    const prompt = defaultMainSystemPrompt(supportsVision);
    const label = supportsVision ? 'vision' : 'non-vision';
    assert.deepEqual(sectionBullets(prompt, 'Working agreements with the user:'), WORKING_AGREEMENTS_BULLETS, `${label}: working agreements`);
    assert.equal(WORKING_AGREEMENTS_BULLETS.length, 8);
    assert.deepEqual(sectionBullets(prompt, 'User-facing prose:'), USER_FACING_PROSE_BULLETS, `${label}: user-facing prose`);
    assert.equal(USER_FACING_PROSE_BULLETS.length, 5);
    // Ordering: specialists (and the optional Images bullet) → working agreements → prose → finish.
    const specialists = prompt.indexOf('\n\nSpecialists:');
    const prose = prompt.indexOf('\n\nWorking agreements with the user:');
    const finish = prompt.indexOf('Call `finish(success, summary, pins)` alone to complete a workspace mission.');
    assert.ok(specialists > 0 && specialists < prose, `${label}: Specialists precedes the working agreements`);
    assert.ok(prompt.indexOf('User-facing prose:') > prose, `${label}: prose follows the working agreements`);
    assert.ok(prompt.indexOf('User-facing prose:') < finish, `${label}: prose precedes the closing finish line`);
    if (supportsVision) assert.ok(prompt.indexOf('- Images:') < prose, 'the Images bullet closes Specialists');
  }
});

test('withProgressUpdates keeps its placement on both prompt variants', () => {
  for (const supportsVision of [false, true]) {
    const prompt = withProgressUpdates(defaultMainSystemPrompt(supportsVision));
    const label = supportsVision ? 'vision' : 'non-vision';
    assert.ok(prompt.includes('\n\nProgress updates:\n'), `${label}: progress block inserted`);
    assert.ok(prompt.indexOf('Progress updates:') > prompt.indexOf('Core operating rules:'), `${label}: after the core rules`);
    assert.ok(prompt.indexOf('Progress updates:') < prompt.indexOf('\n\nSpecialists:'), `${label}: before Specialists`);
    assert.match(prompt, /a reply without a tool call ends your turn\.\n\nSpecialists:/, `${label}: caveat ends the block`);
    assert.deepEqual(sectionBullets(prompt, 'Working agreements with the user:'), WORKING_AGREEMENTS_BULLETS, `${label}: agreements intact`);
    assert.deepEqual(sectionBullets(prompt, 'User-facing prose:'), USER_FACING_PROSE_BULLETS, `${label}: prose intact`);
    assert.ok(prompt.endsWith('Call `finish(success, summary, pins)` alone to complete a workspace mission.'), `${label}: finish line last`);
  }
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
  assert.equal(scout.parameters.properties.question.maxLength, 1200);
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

test('overlay workspace isolates edits and applies successful work', async (t) => {
  const repo = await fs.mkdtemp(path.join(os.tmpdir(), 'flare-repo-'));
  await fs.writeFile(path.join(repo, 'a.txt'), 'alpha\nbeta\n');
  const workspace = makeWorkspace(repo, { readOnly: false });
  if (!(await requireOverlayShell(t, workspace))) {
    await fs.rm(repo, { recursive: true, force: true });
    return;
  }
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

test('a tracked file named like an ignored directory keeps its change', async (t) => {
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
  if (!(await requireOverlayShell(t, deleting))) {
    await fs.rm(repo, { recursive: true, force: true });
    return;
  }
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

test('applying a workspace leaves existing git objects alone and tolerates read-only internals', async (t) => {
  const repo = await makeGitRepo('flare-apply-gitobjects-', 'node_modules/\n');
  await fs.writeFile(path.join(repo, 'app.js'), 'one\n');
  gitSync(repo, 'add', '-A');
  gitSync(repo, 'commit', '-qm', 'init');

  const workspace = makeWorkspace(repo);
  if (!(await requireOverlayShell(t, workspace))) {
    await fs.rm(repo, { recursive: true, force: true });
    return;
  }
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

    // Stage an ignored leaf whose copy must fail: a working-tree write failure still
    // propagates loudly.
    await workspace.write('node_modules/fresh.js', 'new\n');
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

/**
 * Run agent.js against a fake ctx and capture what it registers.
 *
 * `services` stands in for `ctx.get(name)`: a name → service map, or a raw getter function
 * (to exercise a service lookup that throws while the endpoint is still connecting).
 */
function loadAgentPlugin(configOverrides = {}, services = {}) {
  const tools = new Map();
  const handlers = new Map();
  const promptSections = [];
  const get = typeof services === 'function' ? services : name => services[name];
  const ctx = {
    get,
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
  assert.match(modify.description, /\*\*Checkpoint, don't marathon:\*\* Keep each `modify` chunk small enough to implement and verify in a few minutes/);
  assert.match(modify.description, /well under half its 128-round budget/);
  assert.match(modify.description, /call `finish\(success: true, \.\.\.\)` as soon as the chunk works/);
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
  assert.match(modify.description, /\*\*Checkpoint, don't marathon:\*\*/);
  assert.match(modify.description, /well under half its 128-round budget/);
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

test('trunk system prompt follows the cached Flare capabilities, text-only by default', () => {
  const nonVision = withProgressUpdates(defaultMainSystemPrompt(false));
  const vision = withProgressUpdates(defaultMainSystemPrompt(true));

  // No flare service at all (tests, an unconnected profile) reads as a text-only core, and
  // a service lookup that starts throwing after the plugin applied must not take the
  // prompt down with it.
  assert.equal(loadAgentPlugin().promptSections[0].text({ session: undefined }), nonVision);
  let connected = true;
  const { promptSections: throwingSections } = loadAgentPlugin({}, (name) => {
    if (name === 'flare' && !connected) throw new Error('flare not connected');
    return undefined;
  });
  connected = false;
  assert.equal(throwingSections[0].text({ session: undefined }), nonVision);
  // An empty cache (before the first capability probe answers) is text-only too.
  assert.equal(loadAgentPlugin({}, { flare: { cachedCapabilities: undefined } }).promptSections[0].text({ session: undefined }), nonVision);
  assert.equal(loadAgentPlugin({}, { flare: { cachedCapabilities: { supports_vision: false } } }).promptSections[0].text({ session: undefined }), nonVision);

  const visionText = loadAgentPlugin({}, { flare: { cachedCapabilities: { supports_vision: true } } })
    .promptSections[0].text({ session: undefined });
  assert.equal(visionText, vision);
  assert.ok(visionText.includes('`view_image`'));
  assert.ok(visionText.includes(IMAGES_BULLET));
  // The adapter cache is the same seam when the service getter is absent (older bridge).
  assert.equal(
    loadAgentPlugin({}, { flare: { adapter: { capabilitiesCache: { at: 1, value: { supports_vision: true } } } } })
      .promptSections[0].text({ session: undefined }),
    vision,
  );
  // An explicit config.systemPrompt override still wins on a vision core.
  const overridden = loadAgentPlugin({ systemPrompt: 'custom prompt' }, { flare: { cachedCapabilities: { supports_vision: true } } })
    .promptSections[0].text({ session: undefined });
  assert.ok(overridden.startsWith('custom prompt'));
  assert.ok(!overridden.includes('view_image'));
  assert.ok(overridden.includes('Progress updates:'));
});

test('a /servers endpoint switch updates the trunk prompt on the next step', () => {
  // `commitBaseURL` replaces the adapter's capability cache when a switch commits, so the
  // section's lazy text callback must re-read it instead of freezing the first answer.
  const adapter = { capabilitiesCache: { at: 1, value: { supports_vision: true } } };
  const { promptSections } = loadAgentPlugin({}, { flare: { adapter } });
  const section = promptSections[0];
  assert.ok(section.text({ session: undefined }).includes(IMAGES_BULLET));

  // Switch to a text-only server: the cache is replaced, the prompt drops view_image.
  adapter.capabilitiesCache = { at: 2, value: { supports_vision: false } };
  const textOnly = section.text({ session: undefined });
  assert.equal(textOnly, withProgressUpdates(defaultMainSystemPrompt(false)));
  assert.ok(!textOnly.includes('view_image'));

  // …and back to a vision server.
  adapter.capabilitiesCache = { at: 3, value: { supports_vision: true } };
  assert.ok(section.text({ session: undefined }).includes(IMAGES_BULLET));

  // Same behaviour through the service getter the profile exposes.
  const flare = { cachedCapabilities: { supports_vision: false } };
  const viaService = loadAgentPlugin({}, { flare }).promptSections[0];
  assert.ok(!viaService.text({ session: undefined }).includes('view_image'));
  flare.cachedCapabilities = { supports_vision: true };
  assert.ok(viaService.text({ session: undefined }).includes(IMAGES_BULLET));
});

/**
 * A stand-in for the Flare service's capability surface: `adapter.capabilities(signal)`
 * fills `adapter.capabilitiesCache` the way `FlareAdapter.capabilities()` does, and the
 * service exposes the same `cachedCapabilities` getter `plugins/flare/index.js` provides.
 */
function capabilityService(probe) {
  const adapter = { capabilitiesCache: undefined };
  adapter.capabilities = probe;
  return {
    adapter,
    get cachedCapabilities() { return adapter.capabilitiesCache?.value; },
  };
}

const preStepPayload = (signal = { aborted: false }) => ({ agent: {}, signal });
const requestPayload = () => ({ agent: { session: { id: 's1' } } });

test('a cold capability cache is hydrated before the first step is assembled (L14)', async () => {
  const vision = withProgressUpdates(defaultMainSystemPrompt(true));
  const nonVision = withProgressUpdates(defaultMainSystemPrompt(false));
  const probes = [];
  const service = capabilityService(async function capabilities(signal) {
    probes.push(signal);
    service.adapter.capabilitiesCache = { at: Date.now(), value: { supports_vision: true } };
    return service.adapter.capabilitiesCache.value;
  });
  const { handlers, promptSections } = loadAgentPlugin({}, { flare: service });
  const section = promptSections[0];
  // Before any step runs the cache is empty, so the synchronous section reads text-only.
  assert.equal(section.text({ session: undefined }), nonVision);

  const preStep = handlers.get('agent/pre-step') ?? [];
  assert.equal(preStep.length, 1, 'one pre-step listener hydrates the trunk capabilities');
  const decision = { kind: 'continue' };
  let nextCalls = 0;
  const next = async () => { nextCalls += 1; return decision; };
  // The probe is awaited before `next()`, so the step that follows assembles a warm prompt.
  assert.equal(await preStep[0].handler(preStepPayload(), next), decision);
  assert.equal(nextCalls, 1);
  assert.equal(probes.length, 1, 'the cold cache triggers one probe');
  assert.equal(section.text({ session: undefined }), vision);
  assert.ok(section.text({ session: undefined }).includes(IMAGES_BULLET));

  // A warm cache is never re-probed: the check is what keeps a step off the network.
  assert.equal(await preStep[0].handler(preStepPayload(), next), decision);
  assert.equal(probes.length, 1);
  assert.equal(nextCalls, 2);

  // The request middleware hydrates too, so a host that skips pre-step still warms the cache.
  const requestProbes = [];
  const requestService = capabilityService(async () => {
    requestProbes.push(1);
    requestService.adapter.capabilitiesCache = { at: Date.now(), value: { supports_vision: true } };
  });
  const requestLoaded = loadAgentPlugin({}, { flare: requestService });
  const request = requestLoaded.handlers.get('agent/request') ?? [];
  assert.equal(request.length, 1);
  assert.equal(await request[0].handler(requestPayload(), next), decision);
  assert.equal(requestProbes.length, 1);
  assert.equal(requestLoaded.promptSections[0].text({ session: undefined }), vision);
});

test('capability hydration never blocks or breaks a step when the probe is aborted or fails (L14)', async () => {
  const nonVision = withProgressUpdates(defaultMainSystemPrompt(false));
  const decision = { kind: 'continue' };
  const runPreStep = async (services, payload = preStepPayload()) => {
    const { handlers, promptSections } = loadAgentPlugin({}, services);
    const [{ handler }] = handlers.get('agent/pre-step') ?? [];
    let nextCalls = 0;
    const result = await handler(payload, async () => { nextCalls += 1; return decision; });
    return { result, nextCalls, text: promptSections[0].text({ session: undefined }) };
  };

  // A probe that hangs up with an error leaves the text-only prompt and still calls next().
  let failingProbes = 0;
  const failing = capabilityService(async () => { failingProbes += 1; throw new Error('offline'); });
  const failed = await runPreStep({ flare: failing });
  assert.equal(failed.result, decision);
  assert.equal(failed.nextCalls, 1);
  assert.equal(failingProbes, 1);
  assert.equal(failed.text, nonVision);

  // An aborted step skips the probe entirely.
  let abortedProbes = 0;
  const aborted = capabilityService(async () => { abortedProbes += 1; });
  const abortedRun = await runPreStep({ flare: aborted }, preStepPayload({ aborted: true }));
  assert.equal(abortedRun.result, decision);
  assert.equal(abortedRun.nextCalls, 1);
  assert.equal(abortedProbes, 0);
  assert.equal(abortedRun.text, nonVision);

  // No flare service, a service without an adapter, and an adapter without a probe all pass
  // straight through to `next()`.
  for (const services of [{}, { flare: {} }, { flare: { adapter: {} } }]) {
    const plain = await runPreStep(services);
    assert.equal(plain.result, decision);
    assert.equal(plain.nextCalls, 1);
    assert.equal(plain.text, nonVision);
  }
  // A `ctx.get('flare')` that starts throwing after the plugin applied is swallowed the same way.
  let connected = true;
  const throwing = loadAgentPlugin({}, (name) => {
    if (name === 'flare' && !connected) throw new Error('flare not connected');
    return undefined;
  });
  connected = false;
  const [{ handler: throwingHandler }] = throwing.handlers.get('agent/pre-step') ?? [];
  assert.equal(await throwingHandler(preStepPayload(), async () => decision), decision);
  assert.equal(throwing.promptSections[0].text({ session: undefined }), nonVision);
});

test('capability hydration honours the 30 s TTL and backs off a failing endpoint for 10 s (L9)', async () => {
  const decision = { kind: 'continue' };
  const next = async () => decision;
  const probes = [];
  const service = capabilityService(async () => {
    probes.push(Date.now());
    service.adapter.capabilitiesCache = { at: Date.now(), value: { supports_vision: true } };
  });
  const { handlers } = loadAgentPlugin({}, { flare: service });
  const [{ handler }] = handlers.get('agent/pre-step') ?? [];

  // A cached answer older than the adapter's 30 s TTL is refreshed, not trusted forever.
  service.adapter.capabilitiesCache = { at: Date.now() - 60_000, value: { supports_vision: false } };
  assert.equal(await handler(preStepPayload(), next), decision);
  assert.equal(probes.length, 1, 'a stale cache triggers one probe');
  assert.equal(service.adapter.capabilitiesCache.value.supports_vision, true);
  // Fresh again: the next step stays off the network.
  assert.equal(await handler(preStepPayload(), next), decision);
  assert.equal(probes.length, 1);

  // A failing endpoint is probed once, then backed off instead of costing the probe timeout
  // twice per step.
  let failing = 0;
  const broken = capabilityService(async () => { failing += 1; throw new Error('offline'); });
  const brokenLoaded = loadAgentPlugin({}, { flare: broken });
  const [{ handler: brokenPreStep }] = brokenLoaded.handlers.get('agent/pre-step') ?? [];
  assert.equal(await brokenPreStep(preStepPayload(), next), decision);
  assert.equal(failing, 1);
  assert.equal(await brokenPreStep(preStepPayload(), next), decision);
  assert.equal(await brokenPreStep(preStepPayload(), next), decision);
  assert.equal(failing, 1, 'the failed probe is not repeated inside the negative-cache window');
  assert.equal(brokenLoaded.promptSections[0].text({ session: undefined }), withProgressUpdates(defaultMainSystemPrompt(false)));

  // A `/servers` switch bumps the adapter's endpoint generation: the backoff is dropped and
  // the new endpoint is probed at once.
  let switched = 0;
  const switchable = capabilityService(async () => {
    switched += 1;
    if (switched === 1) throw new Error('offline');
    switchable.adapter.capabilitiesCache = { at: Date.now(), value: { supports_vision: true } };
  });
  switchable.adapter.endpointGen = 0;
  const switchedLoaded = loadAgentPlugin({}, { flare: switchable });
  const [{ handler: switchedPreStep }] = switchedLoaded.handlers.get('agent/pre-step') ?? [];
  assert.equal(await switchedPreStep(preStepPayload(), next), decision);
  assert.equal(switched, 1);
  assert.equal(await switchedPreStep(preStepPayload(), next), decision);
  assert.equal(switched, 1, 'still backed off on the same endpoint');
  switchable.adapter.endpointGen = 1;
  assert.equal(await switchedPreStep(preStepPayload(), next), decision);
  assert.equal(switched, 2, 'an endpoint change clears the backoff');
  assert.equal(switchedLoaded.promptSections[0].text({ session: undefined }), withProgressUpdates(defaultMainSystemPrompt(true)));
});

test('working agreement 4 and user-facing prose 4 carry their concise carve-outs (L15)', () => {
  for (const supportsVision of [false, true]) {
    const prompt = defaultMainSystemPrompt(supportsVision);
    // Working agreement 4: a challenged conclusion is re-checked over existing reports.
    assert.ok(prompt.includes('- When a conclusion is challenged, re-check the evidence by reasoning over existing reports and separate what is observed, inferred, uncertain, and still worth testing.'));
    // User-facing prose 4: the sequence-of-attempts rule exempts inter-dispatch progress updates.
    assert.ok(prompt.includes('— never the sequence of attempts (brief inter-dispatch progress updates are exempt).'));
    // Both carve-outs REPLACE the old wording rather than repeating it.
    assert.doesNotMatch(prompt, /re-check the evidence and separate what is observed/);
    assert.doesNotMatch(prompt, /never the sequence of attempts\.$/m);
  }
});

test('scout/audit/modify task descriptions target <=400 chars under a 1200-char hard cap', () => {
  const catalog = buildFlareCatalog({ supports_vision: false });
  for (const [name, key] of [['scout', 'question'], ['audit', 'question'], ['modify', 'task']]) {
    const tool = catalog.find(entry => entry.name === name);
    assert.ok(tool, `${name} must be in the catalog`);
    const schema = tool.parameters.properties[key];
    assert.equal(schema.maxLength, 1200, `${name}.${key} keeps the 1200-char hard cap in schema maxLength`);
    assert.equal(schema.maxLength, MAX_FORK_PROMPT_CHARS, `${name}.${key} stays consistent with the runtime hard cap`);
    assert.equal(schema.minLength, 1, `${name}.${key} keeps minLength 1`);
    assert.match(schema.description, /target ≤400 chars/, `${name} names the 400-char working target`);
    assert.match(schema.description, /soft limit 600, hard cap 1200 — calls over 1200 fail/, `${name} names the 600 soft and 1200 hard limits`);
    assert.match(schema.description, /never paste code blocks, diffs, or full specs/, `${name} forbids pasted payloads`);
  }
  const modify = catalog.find(entry => entry.name === 'modify').parameters.properties.task;
  // `modify` matches scout/audit: 1-2 short sentences, not a 2-4 sentence paragraph.
  assert.match(modify.description, /1-2 short sentences/);
  assert.doesNotMatch(modify.description, /2-4 short sentences/);
  assert.match(modify.description, /If a change needs more detail than 1-2 short sentences, split it into smaller sequential `modify` calls\./);
  assert.match(modify.description, /Keep each task to one small verifiable milestone\./);
  const scoutQuestion = catalog.find(entry => entry.name === 'scout').parameters.properties.question;
  const auditQuestion = catalog.find(entry => entry.name === 'audit').parameters.properties.question;
  assert.match(scoutQuestion.description, /Ask only for the minimal facts needed to unblock `modify`; never commission full reverse-engineering\./);
  assert.match(auditQuestion.description, /Ask only for the minimal findings needed to unblock `modify`; never commission full reverse-engineering\./);
  // The registry's parameter description is the catalog's, verbatim (single source of truth).
  assert.equal(mainToolSpec('modify').parameterDescription, modify.description);
});

test('fork prompt limits are a soft 600 and a hard 1200 code points with exact overage reporting', () => {
  assert.equal(SOFT_FORK_PROMPT_CHARS, 600);
  assert.equal(MAX_FORK_PROMPT_CHARS, 1200);
  assert.equal(parseAssignment('modify', { task: '  in range  ' }), 'in range');

  // The soft limit never rejects: 600 and every length up to the 1200 hard cap pass validation.
  for (const length of [400, 600, 601, 900, 1200]) {
    assert.equal(parseAssignment('scout', { question: 'x'.repeat(length) }).length, length, `scout @${length}`);
    assert.equal(parseAssignment('audit', { question: 'y'.repeat(length) }).length, length, `audit @${length}`);
    assert.equal(parseAssignment('modify', { task: 'z'.repeat(length) }).length, length, `modify @${length}`);
  }

  // Over the hard cap: the exact code-point count, the exact overage past 1200, the working
  // target, and what to do about it.
  const expected = (subject, length, over) =>
    `${subject} is ${length} chars (${over} over the 1200-char hard limit; target <=400 chars); trim or split into smaller sequential calls.`;
  assert.throws(
    () => parseAssignment('modify', { task: 'a'.repeat(1201) }),
    error => error.message === expected('modify task', 1201, 1),
  );
  assert.throws(
    () => parseAssignment('scout', { question: 'q'.repeat(1217) }),
    error => error.message === expected('scout question', 1217, 17),
  );
  assert.throws(
    () => parseAssignment('audit', { question: 'z'.repeat(1300) }),
    error => error.message === expected('audit question', 1300, 100),
  );
  // Trimmed length decides: 1200 characters plus surrounding spaces is accepted.
  assert.equal(parseAssignment('modify', { task: `  ${'t'.repeat(1200)}  ` }).length, 1200);
  assert.throws(() => parseAssignment('modify', { task: '   ' }), /modify task must not be empty/);
  // The rejection reports numbers only: the prompt text is never echoed.
  assert.throws(
    () => parseAssignment('scout', { question: `SECRET_PROMPT ${'s'.repeat(1200)}` }),
    error => !error.message.includes('SECRET_PROMPT'),
  );
  // `/btw` shares the same hard cap and the same default recovery advice.
  assert.equal(
    forkPromptOverLimitMessage('btw question', 1212),
    'btw question is 1212 chars (12 over the 1200-char hard limit; target <=400 chars); trim or split into smaller sequential calls.',
  );
});

test('a 601-1200 code point fork prompt runs and carries the one-line soft reminder', () => {
  // Inside the soft limit there is no note at all.
  assert.equal(forkPromptSoftNote('scout', 400), '');
  assert.equal(forkPromptSoftNote('audit', 600), '');
  assert.equal(forkPromptSoftNote('modify', 600), '');

  // 601..1200: the reminder names the kind, the parameter and the exact code-point count.
  for (const [kind, param] of [['scout', 'question'], ['audit', 'question'], ['modify', 'task']]) {
    for (const length of [601, 900, 1200]) {
      assert.equal(
        forkPromptSoftNote(kind, length),
        `\n\n[Note: ${kind} ${param} was ${length} chars (over the 600-char soft limit); aim for <=400 chars next time since specialists inherit your full conversation.]`,
        `${kind} @${length}`,
      );
    }
  }
});

test('fork prompt length is counted in Unicode code points, matching JSON schema maxLength', () => {
  // `'😀'.repeat(301)` is 602 UTF-16 code units but 301 code points — the unit JSON schema
  // `maxLength` and both fork limits count — so it is well inside every limit.
  const emoji = '😀'.repeat(301);
  assert.equal(emoji.length, 602);
  assert.equal(parseAssignment('modify', { task: emoji }), emoji);
  assert.equal(parseAssignment('scout', { question: emoji }), emoji);
  assert.equal(parseAssignment('audit', { question: emoji }), emoji);
  // 600 emoji are 1200 UTF-16 units and exactly 600 code points: at the soft limit, no note,
  // and accepted by the hard cap.
  assert.equal(parseAssignment('modify', { task: '😀'.repeat(600) }).length, 1200);
  assert.equal(forkPromptSoftNote('modify', 600), '');
  // 601 emoji are 1202 UTF-16 units but 601 code points: over the soft limit (a note) and
  // inside the hard cap (it runs).
  assert.equal('😀'.repeat(601).length, 1202);
  assert.equal(parseAssignment('scout', { question: '😀'.repeat(601) }).length, 1202);
  assert.equal(
    forkPromptSoftNote('scout', 601),
    '\n\n[Note: scout question was 601 chars (over the 600-char soft limit); aim for <=400 chars next time since specialists inherit your full conversation.]',
  );
  // 1201 emoji are 2402 UTF-16 units: 1201 code points, one over the hard cap.
  const tooLong = '😀'.repeat(1201);
  assert.equal(tooLong.length, 2402);
  assert.throws(
    () => parseAssignment('scout', { question: tooLong }),
    error => error.message === 'scout question is 1201 chars (1 over the 1200-char hard limit; target <=400 chars); trim or split into smaller sequential calls.',
  );
});

test('finish.image_pins admits real image blocks via ctx.attachments and renders them on the main thread', async () => {
  const repo = await fs.mkdtemp(path.join(os.tmpdir(), 'flare-image-pins-'));
  try {
    // 1x1 valid PNG bytes.
    const pngBytes = Buffer.from(
      '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
      'hex',
    );
    await fs.writeFile(path.join(repo, 'shot.png'), pngBytes);

    const saved = [];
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
            arguments_json: JSON.stringify({
              success: true,
              summary: 'Captured screenshot',
              pins: [],
              image_pins: [{ path: 'shot.png', note: 'final view' }],
            }),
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
    const attachments = {
      async saveImage({ data, mediaType, name }) {
        saved.push({ bytes: data.length, mediaType, name });
        return { attachmentId: 'att-1', mediaType, bytes: data.length, width: 1, height: 1, name };
      },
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
      id: 'sess-img',
      header: { cwd: repo },
      deriveMessages: () => [{
        role: 'assistant',
        source: { replayState: { response: { continuationId: 'trunk-1', baseURL: 'http://127.0.0.1:8001' } } },
        content: [{ type: 'tool-call', id: 'c1', name: 'scout', arguments: '{"question":"check shot"}' }],
      }],
    };
    const agent = { session, model: { current: () => ({ provider: 'flare', model: 'local-model' }) } };
    const scoutTool = tools.get('scout');
    const result = await scoutTool.execute({ question: 'check shot' }, { agent, callId: 'c1' });

    assert.equal(typeof result, 'object');
    assert.match(result.text, /Captured screenshot/);
    assert.match(result.text, /\[image 1\] shot\.png/);
    assert.equal(saved.length, 1);
    assert.deepEqual(saved[0], { bytes: pngBytes.length, mediaType: 'image/png', name: 'shot.png' });
    const rendered = scoutTool.output.render({ question: 'check shot' }, result);
    assert.equal(rendered.length, 2);
    assert.equal(rendered[0].type, 'text');
    assert.deepEqual(rendered[1], {
      type: 'image',
      attachment: { attachmentId: 'att-1', mediaType: 'image/png', bytes: pngBytes.length, width: 1, height: 1, name: 'shot.png' },
    });
  } finally {
    await fs.rm(repo, { recursive: true, force: true });
  }
});

test('modify refuses at pre-flight when session sandboxPolicy is read-only', async () => {
  const tools = new Map();
  let turnCalled = false;
  const flare = {
    client: {
      baseURL: 'http://127.0.0.1:8001',
      async *sessionTurn() { turnCalled = true; },
    },
    configuredBaseURL: 'http://127.0.0.1:8001',
    adapter: { async capabilities() { return {}; } },
    emitWorkerProgress() {},
  };
  const ctx = {
    get(service) {
      if (service === 'flare') return flare;
      if (service === 'sandboxPolicy') return { resolve: () => ({ mode: 'read-only' }) };
      return undefined;
    },
    on() { return () => {}; },
    systemPrompt: { section() {} },
    tools: { register(def) { tools.set(def.name, def); } },
  };
  applyAgent(ctx, AgentConfig({ safetyEnabled: false }));
  const agent = {
    session: { id: 'sess-ro', header: { cwd: process.cwd() }, deriveMessages: () => [] },
    model: { current: () => ({ provider: 'flare', model: 'local-model' }) },
  };
  await assert.rejects(
    () => tools.get('modify').execute({ task: 'edit a.txt' }, { agent, callId: 'm1' }),
    /modify is disabled while the session permission preset is read-only/,
  );
  assert.equal(turnCalled, false);
});
