import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  AUDIT_PARAMETER_DESCRIPTION,
  MODIFY_PARAMETER_DESCRIPTION,
  SCOUT_PARAMETER_DESCRIPTION,
  buildFlareCatalog,
} from '../src/catalog.js';
import {
  DEFAULT_MAIN_SYSTEM_PROMPT,
  PROGRESS_UPDATES,
  defaultMainSystemPrompt,
  withProgressUpdates,
} from '../src/system-prompt.js';
import {
  MAX_ROUNDS,
  MODIFY_HALF_BUDGET_NUDGE_ROUND,
  ROUND_LIMIT_NUDGE_ROUNDS,
  SCOUT_AUDIT_MAX_ROUNDS,
  runWorker,
  workerUserPrompt,
} from '../src/worker.js';
import { releasing } from './support/workspaces.mjs';

const CAPS = {
  strict_tools: true,
  speculative_grammar_delivery: false,
  supports_vision: false,
  max_model_len: 1_000_000,
};

test('trunk prompt and catalog descriptions carry scout-budget and checkpoint small-chunk rules', () => {
  for (const supportsVision of [false, true]) {
    const prompt = withProgressUpdates(defaultMainSystemPrompt(supportsVision));
    assert.match(prompt, /Shared context—never overexplain:[\s\S]*\(aim for <=400 chars; calls over 1200 are rejected\)/);
    assert.match(prompt, /\*\*Scout budget:\*\* run at most one focused `scout`\/`audit` wave before dispatching `modify`/);
    assert.match(prompt, /batch independent questions into that single parallel wave; scouts\/audits have a 32-round cap/);
    assert.match(prompt, /never launch a second scout wave over the same target and never use scouting to reverse-engineer the whole repository/);
    assert.match(prompt, /As soon as the target files and minimal plan are clear—even if details remain—dispatch `modify`/);
    assert.match(prompt, /Keep each fork brief <=400 chars and never past the 1200-char hard cap/);
    assert.match(prompt, /\*\*Checkpoint, don't marathon:\*\* each `modify` call must target one self-contained milestone, module, or fix/);
    assert.match(prompt, /one quick focused check \(not a full suite\) in a few minutes and well under half its 128-round budget/);
    assert.match(prompt, /Call `finish\(success: true, \.\.\.\)` as soon as that chunk passes so its overlay commits to the live repository/);
    assert.match(prompt, /never hold a multi-feature implementation or a long unverified run inside one worker/);
    assert.match(prompt, /applied partial changes from its round limit, continue from those files instead of redoing them, and if it rolls back/);
    assert.match(prompt, /if it rolls back, dispatch a narrower `modify`/);
    assert.match(prompt, /Prefer sequential small `modify` chunks/);
    assert.match(prompt, /Progress updates:/);
  }
  // Existing tested phrases survive the prompt tuning.
  assert.match(DEFAULT_MAIN_SYSTEM_PROMPT, /light self-contained `modify` units/);
  assert.match(DEFAULT_MAIN_SYSTEM_PROMPT, /Keep each `modify` call light and self-contained—one cohesive feature, fix, or small cluster of files/);
  assert.doesNotMatch(DEFAULT_MAIN_SYSTEM_PROMPT, /one deep pass in `modify`/);
  assert.equal(PROGRESS_UPDATES.split('\n').length, 5);
  assert.equal(PROGRESS_UPDATES.split('\n')[0], 'Progress updates:');

  for (const supportsVision of [false, true]) {
    const catalog = buildFlareCatalog({ supports_vision: supportsVision });
    const modify = catalog.find(tool => tool.name === 'modify');
    assert.match(modify.description, /\*\*Checkpoint, don't marathon:\*\* Keep each `modify` chunk small enough to implement and verify in a few minutes/);
    assert.match(modify.description, /target well under half its 128-round budget/);
    assert.match(modify.description, /call `finish\(success: true, \.\.\.\)` as soon as the chunk works so its overlay applies to the live repository before the next `modify` starts/);
    assert.match(modify.description, /never hold a multi-feature implementation or long full-suite run uncommitted inside one worker/);
    if (supportsVision) {
      assert.ok(modify.description.endsWith('Optional `image_pins` expand final artifacts visually.'));
    }
    const scout = catalog.find(tool => tool.name === 'scout');
    assert.match(scout.description, /\*\*Scout budget:\*\* one focused wave only \(target <=20 rounds; 32-round cap\)/);
    assert.match(scout.description, /never commission full reverse-engineering/);
    const audit = catalog.find(tool => tool.name === 'audit');
    assert.match(audit.description, /Keep audits bounded to the named files\/symbols\/stages \(target <=20 rounds; 32-round cap\)/);
    assert.match(audit.description, /never commission full reverse-engineering/);
  }
  assert.match(SCOUT_PARAMETER_DESCRIPTION, /Ask only for the minimal facts needed to unblock `modify`; never commission full reverse-engineering\./);
  assert.match(AUDIT_PARAMETER_DESCRIPTION, /Ask only for the minimal findings needed to unblock `modify`; never commission full reverse-engineering\./);
  assert.match(MODIFY_PARAMETER_DESCRIPTION, /Keep each task to one small verifiable milestone\./);
  assert.match(MODIFY_PARAMETER_DESCRIPTION, /target ≤400 chars; soft limit 600, hard cap 1200 — calls over 1200 fail/);
  assert.match(SCOUT_PARAMETER_DESCRIPTION, /target ≤400 chars; soft limit 600, hard cap 1200 — calls over 1200 fail/);
  assert.match(AUDIT_PARAMETER_DESCRIPTION, /target ≤400 chars; soft limit 600, hard cap 1200 — calls over 1200 fail/);
});

test('worker user prompts carry modify chunk discipline and scout/audit/btw budget guidance', () => {
  const nonVision = { supports_vision: false };
  const vision = { supports_vision: true };

  const modifyText = workerUserPrompt('modify', 'fix the module', nonVision);
  assert.match(modifyText, /^\[MODIFY — AUTONOMOUS BUILDER\]/);
  assert.match(modifyText, /Chunk discipline: implement one self-contained milestone or fix/);
  assert.match(modifyText, /run the fastest focused check that proves it/);
  assert.match(modifyText, /call `finish\(success: true, summary, pins\)` promptly so your overlay is applied/);
  assert.match(modifyText, /target under ~40 rounds and a few minutes/);
  assert.match(modifyText, /avoid long shell commands \(well under the 120s default unless the assignment requires it\)/);
  assert.match(modifyText, /never loop on the same failing check/);
  assert.match(modifyText, /pass ~60 rounds \(half the 128-round budget\)/);
  assert.match(modifyText, /stop at the first coherent verified state and call `finish` with what changed, what was verified, and what remains/);
  assert.match(modifyText, /Call `finish\(success: false, summary\)` only when no coherent working edit exists/);
  assert.match(modifyText, /`success: false` rolls back the overlay/);
  assert.ok(modifyText.includes('[YOUR MODIFY ASSIGNMENT]\nfix the module'));

  const modifyVision = workerUserPrompt('modify', 'fix the module', vision);
  assert.match(modifyVision, /call `finish\(success: true, summary, pins, image_pins\)` promptly so your overlay is applied/);
  assert.match(modifyVision, /Chunk discipline:/);

  const scout = workerUserPrompt('scout', 'where is the parser?', nonVision);
  assert.match(scout, /^\[SCOUT — SUB-MISSION\]/);
  assert.match(scout, /Scout budget: answer only the named sub-mission with targeted `read`\/`grep` and short `shell` commands/);
  assert.match(scout, /target <=20 rounds \(hard cap 32\) and a few minutes/);
  assert.match(scout, /do not launch a full reverse-engineering campaign or long-running experiments/);
  assert.match(scout, /If the question is still open when the budget is spent, call `finish` with the concrete findings and open questions rather than continuing/);
  assert.ok(scout.includes('[YOUR SCOUT SUB-MISSION]\nwhere is the parser?'));

  const audit = workerUserPrompt('audit', 'audit parser.rs', nonVision);
  assert.match(audit, /^\[AUDIT — READ-ONLY REVIEW SUB-MISSION\]/);
  assert.match(audit, /Keep the audit bounded: inspect only the named files\/symbols\/stages, target <=20 rounds \(hard cap 32\), and call `finish` as soon as the findings are complete/);

  for (const caps of [nonVision, vision]) {
    const btw = workerUserPrompt('btw', 'what is this file?', caps);
    assert.match(btw, /^\[SCOUT — \/btw SIDE QUESTION\]/);
    assert.match(btw, /Keep the side answer quick \(target <=20 rounds; hard cap 32\); do not chase unrelated details/);
  }
});

function freshReadsHarness(repo, count) {
  const starts = [];
  const files = Array.from({ length: count }, (_, index) => `f${index}.txt`);
  const client = {
    async *sessionTurn(start) {
      const index = starts.length;
      starts.push(start);
      const args = JSON.stringify({ path: files[Math.min(index, files.length - 1)] });
      yield {
        tool_call_delta: {
          call_index: 0,
          id: `call-${index}`,
          name: 'read',
          arguments_delta: args,
          completed: true,
          arguments_json: args,
        },
      };
      yield {
        completed: {
          continuation: { continuation_id: `cont-${index}` },
          finish_reason: 'tool_calls',
          prompt_tokens: 10,
          reused_tokens: 0,
          output_tokens: 2,
        },
      };
    },
    async deleteContinuation() {},
  };
  return {
    starts,
    files,
    service: {
      client,
      adapter: { async capabilities() { return CAPS; } },
    },
  };
}

async function makeFreshRepo(prefix, count) {
  const repo = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  for (let index = 0; index < count; index += 1) {
    await fs.writeFile(path.join(repo, `f${index}.txt`), `file ${index} line one\nfile ${index} line two\n`);
  }
  return repo;
}

test('round budget constants and scout/audit/btw default caps are 32 with no round-64 nudge', async () => {
  assert.equal(MAX_ROUNDS, 128);
  assert.equal(SCOUT_AUDIT_MAX_ROUNDS, 32);
  assert.equal(MODIFY_HALF_BUDGET_NUDGE_ROUND, 64);
  assert.equal(ROUND_LIMIT_NUDGE_ROUNDS, 2);

  for (const kind of ['scout', 'audit', 'btw']) {
    const repo = await makeFreshRepo(`flare-${kind}-cap32-`, 34);
    try {
      const harness = freshReadsHarness(repo, 34);
      const progress = [];
      const result = await runWorker({
        service: harness.service,
        kind,
        assignment: 'read the files',
        allTurnCalls: [{ id: `call-${kind}`, name: kind === 'btw' ? 'scout' : kind, arguments: '{}', continuationId: 'trunk-cont' }],
        activeCallId: `call-${kind}`,
        repoRoot: repo,
        signal: new AbortController().signal,
        onProgress: (event) => { progress.push(event); },
      });
      assert.equal(harness.starts.length, 32, `${kind}: default cap stops at 32 rounds`);
      assert.match(result, /^success: false\nSummary: worker reached 32-round limit without calling finish/, kind);
      const rounds = progress.filter(event => event.phase === 'round');
      assert.equal(rounds.length, 32, kind);
      assert.equal(rounds.at(-1)?.round, 32, kind);
      const nudges = progress.filter(event => event.phase === 'nudge');
      assert.equal(nudges.length, 1, `${kind}: only the final wrap-up nudge`);
      assert.equal(nudges[0]?.round, 30, kind);
      assert.equal(nudges[0]?.message, 'round limit — 2 rounds left, call finish now', kind);
      assert.equal(nudges.some(nudge => /half rounds used/.test(nudge.message)), false, kind);
    } finally {
      await fs.rm(repo, { recursive: true, force: true });
    }
  }
});

test('modify defaults to 128 rounds and gets one round-64 soft nudge plus the final wrap-up nudge', async () => {
  const repo = await makeFreshRepo('flare-modify-cap128-', 132);
  try {
    const harness = freshReadsHarness(repo, 132);
    const progress = [];
    const result = await runWorker({
      service: harness.service,
      kind: 'modify',
      assignment: 'change the files',
      allTurnCalls: [{ id: 'call-modify', name: 'modify', arguments: '{}', continuationId: 'trunk-cont' }],
      activeCallId: 'call-modify',
      repoRoot: repo,
      signal: new AbortController().signal,
      onModifyResult: releasing({ modified_paths: [], conflicts: [] }),
      onProgress: (event) => { progress.push(event); },
    });
    assert.equal(harness.starts.length, 128);
    assert.match(result, /^success: false\nSummary: worker reached 128-round limit without calling finish/);
    const nudges = progress.filter(event => event.phase === 'nudge');
    assert.deepEqual(
      nudges.map(event => [event.round, event.message]),
      [
        [64, 'round budget — half rounds used, finish a verified slice soon'],
        [126, 'round limit — 2 rounds left, call finish now'],
      ],
      'exactly one half-budget nudge at round 64 and one final wrap-up nudge at round 126',
    );
    // The soft nudge rides the next request's delta and asks for a verified checkpoint.
    const beforeNudge = JSON.stringify(harness.starts[63]?.delta_messages ?? []);
    assert.equal(beforeNudge.includes('half your round budget'), false);
    const afterHalfNudge = JSON.stringify(harness.starts[64]?.delta_messages ?? []);
    assert.match(afterHalfNudge, /half your round budget/);
    assert.match(afterHalfNudge, /stop expanding scope, verify the smallest coherent slice/);
    assert.match(afterHalfNudge, /finish\(success: true, summary, pins\)/);
    assert.match(afterHalfNudge, /overlay commits to the live repository/);
    assert.match(afterHalfNudge, /follow-up `modify` worker/);
    const afterFinalNudge = JSON.stringify(harness.starts[126]?.delta_messages ?? []);
    assert.match(afterFinalNudge, /2 rounds remain before this worker's round limit \(128 rounds\)/);
  } finally {
    await fs.rm(repo, { recursive: true, force: true });
  }
});

test('explicit maxRounds overrides the kind defaults cleanly', async () => {
  // scout override above 32: 36 rounds with the final nudge at round 34.
  const scoutRepo = await makeFreshRepo('flare-scout-override-', 38);
  try {
    const harness = freshReadsHarness(scoutRepo, 38);
    const progress = [];
    const result = await runWorker({
      service: harness.service,
      kind: 'scout',
      assignment: 'read the files',
      allTurnCalls: [{ id: 'call-scout', name: 'scout', arguments: '{}', continuationId: 'trunk-cont' }],
      activeCallId: 'call-scout',
      repoRoot: scoutRepo,
      signal: new AbortController().signal,
      maxRounds: 36,
      onProgress: (event) => { progress.push(event); },
    });
    assert.equal(harness.starts.length, 36);
    assert.match(result, /^success: false\nSummary: worker reached 36-round limit without calling finish/);
    assert.deepEqual(
      progress.filter(event => event.phase === 'nudge').map(event => [event.round, event.message]),
      [[34, 'round limit — 2 rounds left, call finish now']],
    );
  } finally {
    await fs.rm(scoutRepo, { recursive: true, force: true });
  }

  // modify override 64: half-budget nudge at round 32 and final wrap-up at round 62.
  const modifyRepo = await makeFreshRepo('flare-modify-override-', 66);
  try {
    const harness = freshReadsHarness(modifyRepo, 66);
    const progress = [];
    const result = await runWorker({
      service: harness.service,
      kind: 'modify',
      assignment: 'change the files',
      allTurnCalls: [{ id: 'call-modify', name: 'modify', arguments: '{}', continuationId: 'trunk-cont' }],
      activeCallId: 'call-modify',
      repoRoot: modifyRepo,
      signal: new AbortController().signal,
      maxRounds: 64,
      onModifyResult: releasing({ modified_paths: [], conflicts: [] }),
      onProgress: (event) => { progress.push(event); },
    });
    assert.equal(harness.starts.length, 64);
    assert.match(result, /^success: false\nSummary: worker reached 64-round limit without calling finish/);
    assert.deepEqual(
      progress.filter(event => event.phase === 'nudge').map(event => [event.round, event.message]),
      [
        [32, 'round budget — half rounds used, finish a verified slice soon'],
        [62, 'round limit — 2 rounds left, call finish now'],
      ],
    );
  } finally {
    await fs.rm(modifyRepo, { recursive: true, force: true });
  }
});
