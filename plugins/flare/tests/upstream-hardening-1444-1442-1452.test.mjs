import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {
  MAX_SYSTEMONE_RESPONSE_BYTES,
  SafetyScreener,
  containsGitComponent,
  isGitSegment,
} from '../src/safety.js';
import { canonicalizeExisting, writeEscapesRepo } from '../src/containment.js';
import {
  AGENTS_MD_TOTAL_BYTE_CAP,
  composeSystemPrompt,
  discoverAgentsDocs,
} from '../src/system-prompt.js';
import { LoopGuard } from '../src/loop-guard.js';
import { hydratePins } from '../src/worker.js';
import { makeWorkspace } from './support/workspaces.mjs';

function tempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function initGit(dir) {
  execFileSync('git', ['init', '-q'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['-C', dir, 'config', 'user.email', 'test@example.invalid'], { stdio: 'ignore' });
  execFileSync('git', ['-C', dir, 'config', 'user.name', 'Test'], { stdio: 'ignore' });
}

function listen(handler) {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const chunks = [];
      req.on('data', chunk => chunks.push(chunk));
      req.on('end', () => handler(req, res, Buffer.concat(chunks).toString('utf8')));
      res.on('error', () => { /* client cancelled an oversized streaming response */ });
    });
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      resolve({ server, baseURL: `http://127.0.0.1:${address.port}` });
    });
  });
}

// ---- #1444: AGENTS.md discovery hardening ------------------------------------------------

test('AGENTS.md symlinks outside the worktree, into .git, or outside the owning directory are refused', () => {
  const root = tempDir('flare-agents-symlink-');
  try {
    const repo = path.join(root, 'repo');
    fs.mkdirSync(repo);
    initGit(repo);
    const outside = path.join(root, 'secret.txt');
    fs.writeFileSync(outside, 'OUTSIDE SECRET');
    const guidance = path.join(repo, 'AGENTS.md');

    // In-repo AGENTS.md symlink escaping to an arbitrary file outside the worktree.
    fs.symlinkSync(outside, guidance);
    assert.deepEqual(discoverAgentsDocs(repo), []);
    assert.equal(composeSystemPrompt('base', repo), 'base');

    // In-repo AGENTS.md symlink escaping through a directory link.
    const outsideDir = path.join(root, 'outside-dir');
    fs.mkdirSync(outsideDir);
    fs.writeFileSync(path.join(outsideDir, 'rules.md'), 'ESCAPED RULES');
    fs.symlinkSync(outsideDir, path.join(repo, 'escape-dir'));
    fs.rmSync(guidance);
    fs.symlinkSync('escape-dir/rules.md', guidance);
    assert.deepEqual(discoverAgentsDocs(repo), []);

    // In-repo AGENTS.md symlink into `.git` metadata (or an alias) is rejected at any depth.
    fs.mkdirSync(path.join(repo, '.git', 'custom'), { recursive: true });
    fs.writeFileSync(path.join(repo, '.git', 'custom', 'rules.md'), 'GIT METADATA SECRET');
    fs.rmSync(guidance);
    fs.symlinkSync('.git/custom/rules.md', guidance);
    assert.deepEqual(discoverAgentsDocs(repo), []);
    fs.rmSync(guidance);
    fs.symlinkSync('.GIT/custom/rules.md', guidance);
    assert.deepEqual(discoverAgentsDocs(repo), []);

    // A symlink that stays inside the worktree is allowed.
    fs.rmSync(guidance);
    fs.writeFileSync(path.join(repo, 'rules.md'), 'INTERNAL RULES');
    fs.symlinkSync('rules.md', guidance);
    const docs = discoverAgentsDocs(repo);
    assert.equal(docs.length, 1);
    assert.equal(docs[0].path, guidance);
    assert.equal(docs[0].text, 'INTERNAL RULES');
    assert.match(composeSystemPrompt('base', repo), /INTERNAL RULES/);
    assert.doesNotMatch(composeSystemPrompt('base', repo), /OUTSIDE SECRET|GIT METADATA SECRET/);

    // Aliases in a subdirectory deduplicate to the innermost displayed path.
    const sub = path.join(repo, 'sub');
    fs.mkdirSync(sub);
    fs.writeFileSync(path.join(repo, 'AGENTS.md'), 'ROOT RULES');
    fs.symlinkSync('../AGENTS.md', path.join(sub, 'AGENTS.md'));
    const nested = discoverAgentsDocs(sub);
    assert.equal(nested.length, 1);
    assert.equal(nested[0].path, path.join(sub, 'AGENTS.md'));
    assert.equal(nested[0].text, 'ROOT RULES');

    // Outside a Git worktree, each ancestor's symlink must stay inside that owning directory.
    const plain = path.join(root, 'plain-repo');
    fs.mkdirSync(plain);
    fs.symlinkSync(outside, path.join(plain, 'AGENTS.md'));
    assert.deepEqual(discoverAgentsDocs(plain), []);
    fs.rmSync(path.join(plain, 'AGENTS.md'));
    fs.writeFileSync(path.join(plain, 'local.md'), 'LOCAL RULES');
    fs.symlinkSync('local.md', path.join(plain, 'AGENTS.md'));
    assert.equal(discoverAgentsDocs(plain)[0]?.text, 'LOCAL RULES');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('AGENTS.md FIFOs and other non-regular files are skipped without blocking startup', () => {
  const root = tempDir('flare-agents-fifo-');
  try {
    fs.writeFileSync(path.join(root, 'AGENTS.md'), 'OUTER GUIDANCE');
    const repo = path.join(root, 'repo');
    fs.mkdirSync(repo);
    execFileSync('mkfifo', [path.join(repo, 'AGENTS.md')]);

    const docs = discoverAgentsDocs(repo);
    assert.deepEqual(docs.map(doc => [doc.path, doc.text]), [
      [path.join(root, 'AGENTS.md'), 'OUTER GUIDANCE'],
    ]);
    const prompt = composeSystemPrompt('base', repo);
    assert.match(prompt, /OUTER GUIDANCE/);
    assert.equal(prompt.includes(path.join(repo, 'AGENTS.md')), false);

    // A directory named AGENTS.md is ignored as well.
    fs.rmSync(path.join(repo, 'AGENTS.md'));
    fs.mkdirSync(path.join(repo, 'AGENTS.md'));
    fs.writeFileSync(path.join(repo, 'AGENTS.md', 'rules.md'), 'not guidance');
    assert.deepEqual(discoverAgentsDocs(repo).map(doc => doc.path), [path.join(root, 'AGENTS.md')]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('oversized AGENTS.md reads are bounded at the shared 32 KiB budget', () => {
  const root = tempDir('flare-agents-oversized-');
  try {
    const repo = path.join(root, 'repo');
    fs.mkdirSync(repo);
    const guidance = path.join(repo, 'AGENTS.md');

    fs.writeFileSync(guidance, 'x'.repeat(AGENTS_MD_TOTAL_BYTE_CAP));
    let docs = discoverAgentsDocs(repo);
    assert.equal(docs.length, 1);
    assert.equal(docs[0].truncated, false);
    assert.equal(docs[0].text.length, AGENTS_MD_TOTAL_BYTE_CAP);

    fs.writeFileSync(guidance, 'y'.repeat(AGENTS_MD_TOTAL_BYTE_CAP + 1));
    docs = discoverAgentsDocs(repo);
    assert.equal(docs[0].truncated, true);
    assert.equal(docs[0].text, 'y'.repeat(AGENTS_MD_TOTAL_BYTE_CAP));

    // A sparse multi-megabyte guidance file must not be buffered whole before slicing.
    fs.rmSync(guidance);
    fs.writeFileSync(guidance, '');
    fs.truncateSync(guidance, 64 * 1024 * 1024);
    docs = discoverAgentsDocs(repo);
    assert.equal(docs.length, 1);
    assert.equal(docs[0].truncated, true);
    assert.ok(Buffer.byteLength(docs[0].text, 'utf8') <= AGENTS_MD_TOTAL_BYTE_CAP);
    assert.match(composeSystemPrompt('base', repo), /truncated at the 32768-byte total AGENTS\.md budget/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('system prompt discovery reads the live working tree, so a restored AGENTS.md is seen on rewind', () => {
  const root = tempDir('flare-agents-live-');
  try {
    const repo = path.join(root, 'repo');
    fs.mkdirSync(repo);
    const guidance = path.join(repo, 'AGENTS.md');
    fs.writeFileSync(guidance, 'turn one guidance');
    assert.match(composeSystemPrompt('base', repo), /turn one guidance/);

    // Later turn changes the guidance; the next prompt construction sees the new file.
    fs.writeFileSync(guidance, 'turn two guidance');
    assert.match(composeSystemPrompt('base', repo), /turn two guidance/);
    assert.doesNotMatch(composeSystemPrompt('base', repo), /turn one guidance/);

    // `/rewind` restores the worktree before entering the child session; the live discovery
    // callback then starts from the restored file without any tree-OID cache of its own.
    fs.writeFileSync(guidance, 'turn one guidance');
    const rewound = composeSystemPrompt('base', repo);
    assert.match(rewound, /turn one guidance/);
    assert.doesNotMatch(rewound, /turn two guidance/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// ---- #1442: safety, containment and .git aliases -----------------------------------------

test('SystemOne screener fails closed on invalid thresholds without contacting the server', async () => {
  let requests = 0;
  const { server, baseURL } = await listen((req, res) => {
    requests += 1;
    res.setHeader('Content-Type', 'application/json');
    res.end('{"answers":{"safe":{"type":"noul","noul":0.99}}}');
  });
  try {
    const action = { kind: 'shell_command', command: 'cargo test', cwd: '.', repo_root: '/repo' };
    const caps = { allow_logprobs: true, model_id: 'test-model' };
    for (const bad of [0, -0.5, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, 1.5, '0.85', null]) {
      const verdict = await new SafetyScreener({ baseURL, threshold: bad }).screen(action, caps);
      assert.equal(verdict.verdict, 'requires_approval', `threshold ${String(bad)} must fail closed`);
      assert.equal(verdict.probability, undefined);
      assert.match(verdict.reason, /invalid SystemOne automatic approval threshold/);
    }
    assert.equal(requests, 0, 'an invalid threshold never reaches /v1/systemone');
  } finally {
    server.closeAllConnections?.();
    server.close();
  }
});

test('SystemOne screener accepts a bounded body and fails closed above 64 KiB', async () => {
  assert.equal(MAX_SYSTEMONE_RESPONSE_BYTES, 64 * 1024);
  let oversized = false;
  const { server, baseURL } = await listen((req, res) => {
    const valid = '{"answers":{"safe":{"type":"noul","noul":0.99}}}';
    if (!oversized) {
      const padding = ' '.repeat(60 * 1024 - Buffer.byteLength(valid));
      res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(valid) + padding.length });
      res.end(valid + padding);
      return;
    }
    // Chunked response without Content-Length: the streaming reader itself must cap it.
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.write(valid);
    for (let index = 0; index < 12; index += 1) res.write(' '.repeat(8192));
    res.end();
  });
  try {
    const action = { kind: 'shell_command', command: 'cargo test', cwd: '.', repo_root: '/repo' };
    const caps = { allow_logprobs: true, model_id: 'test-model' };
    const screener = new SafetyScreener({ baseURL, apiKey: 'secret', threshold: 0.85 });
    const accepted = await screener.screen(action, caps);
    assert.equal(accepted.verdict, 'safe');
    assert.equal(accepted.probability, 0.99);

    oversized = true;
    const rejected = await screener.screen(action, caps);
    assert.equal(rejected.verdict, 'requires_approval');
    assert.equal(rejected.probability, undefined);
    assert.match(rejected.reason, /failed closed|exceeds/i);
  } finally {
    server.closeAllConnections?.();
    server.close();
  }
});

test('.git alias detection covers trailing dots/spaces, NTFS ADS and the git~1 short alias', async () => {
  for (const bad of [
    '.git', '.GIT', '.git.', '.git ', '.git.:stream', '.git:stream', '.GIT:stream',
    'git~1', 'git~1.', 'GIT~1', 'git~1:stream', 'git~1 ',
  ]) {
    assert.equal(isGitSegment(bad), true, `${bad} is a git alias`);
  }
  for (const good of ['.gitignore', '.github', 'target', 'legacy', 'git', 'git~2', 'my.git']) {
    assert.equal(isGitSegment(good), false, `${good} is not a git segment`);
  }
  assert.equal(containsGitComponent('src/.git./config'), true);
  assert.equal(containsGitComponent('src\\git~1\\hooks\\pre-commit'), true);
  assert.equal(containsGitComponent('git~1./config'), true);
  assert.equal(containsGitComponent('src/.git:stream/config'), true);
  assert.equal(containsGitComponent('.github/workflows/ci.yml'), false);

  const repo = tempDir('flare-git-alias-ws-');
  try {
    initGit(repo);
    fs.mkdirSync(path.join(repo, '.git.'), { recursive: true });
    fs.writeFileSync(path.join(repo, '.git.', 'config'), 'ALIAS SECRET');
    fs.mkdirSync(path.join(repo, 'git~1'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'git~1', 'config'), 'SHORT ALIAS SECRET');
    fs.mkdirSync(path.join(repo, '.git:stream'), { recursive: true });
    fs.writeFileSync(path.join(repo, '.git:stream', 'config'), 'ADS SECRET');
    const workspace = makeWorkspace(repo);
    for (const blocked of ['.git./config', 'git~1/config', '.git:stream/config', '.GIT:stream/config']) {
      assert.throws(() => workspace.resolveTarget(blocked), /\.git|internals/i, blocked);
      const grep = await workspace.grep({ pattern: 'SECRET', path: blocked });
      assert.equal(grep.isError, true, `grep path ${blocked} must be refused`);
      assert.match(grep.content, /\.git|outside the repository/);
      const read = await workspace.read(blocked);
      assert.equal(read.isError, true, `read path ${blocked} must be refused`);
      const write = await workspace.write(blocked, 'write');
      assert.equal(write.isError, true, `write path ${blocked} must be refused`);
    }
    const pins = await hydratePins(repo, [
      { path: '.git./config', start_line: 1, end_line: 1, note: 'alias' },
      { path: 'git~1/config', start_line: 1, end_line: 1, note: 'short alias' },
      { path: '.git:stream/config', start_line: 1, end_line: 1, note: 'ads' },
    ]);
    assert.deepEqual(pins, { pins: [], dropped: 3 });
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('containment fails closed on ENAMETOOLONG and EACCES instead of treating them as missing', () => {
  const repo = tempDir('flare-containment-errors-');
  try {
    const longName = 'a'.repeat(300);
    assert.throws(
      () => canonicalizeExisting(path.join(repo, longName)),
      (error) => error?.code === 'ENAMETOOLONG',
    );
    assert.equal(writeEscapesRepo(repo, longName, true), true);
    assert.equal(writeEscapesRepo(repo, `${longName}/file.txt`, true), true);

    const locked = path.join(repo, 'locked');
    fs.mkdirSync(locked);
    fs.chmodSync(locked, 0o000);
    try {
      if (typeof process.geteuid === 'function' && process.geteuid() !== 0) {
        assert.throws(
          () => canonicalizeExisting(path.join(locked, 'escape')),
          (error) => error?.code === 'EACCES',
        );
        assert.equal(writeEscapesRepo(repo, 'locked/escape', true), true);
      } else {
        const descriptor = Object.getOwnPropertyDescriptor(fs, 'lstatSync');
        const original = fs.lstatSync;
        fs.lstatSync = function lstatWithEacces(target, ...args) {
          if (String(target).includes('locked')) {
            const error = Object.assign(new Error('permission denied'), { code: 'EACCES' });
            throw error;
          }
          return original.call(this, target, ...args);
        };
        try {
          assert.throws(
            () => canonicalizeExisting(path.join(locked, 'escape')),
            (error) => error?.code === 'EACCES',
          );
          assert.equal(writeEscapesRepo(repo, 'locked/escape', true), true);
        } finally {
          if (descriptor !== undefined) Object.defineProperty(fs, 'lstatSync', descriptor);
        }
      }
    } finally {
      fs.chmodSync(locked, 0o700);
    }
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

// ---- #1452: loop-guard n-gram diversity and low-novelty prefix trim ----------------------

const LOW_NOVELTY_MIN_CHARS = 12 * 1024;
const LOW_NOVELTY_WINDOW_WORDS = 300;
const LOOP_WORDS = ['only', 'after', 'backup', 'verification', 'wait', 'check', 'again', 'hmm'];

function buildLowNoveltyLoop(prefix, separator) {
  let text = `${prefix}${separator}`;
  let state = 1;
  while (text.length < LOW_NOVELTY_MIN_CHARS) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    text += `${LOOP_WORDS[(state >>> 29) & 7]} `;
  }
  return text;
}

test('n-gram cycle detection requires at least 4 distinct alphanumeric characters', () => {
  for (const fill of [
    '[0, 0, 0, 0, 0, 0, 0, 0, 0],\n'.repeat(9),
    '- '.repeat(96),
    '| --- '.repeat(48),
    'a B c A '.repeat(24),
    'a a a a b b b b c c c c a a a a '.repeat(5),
  ]) {
    const textGuard = new LoopGuard();
    const reasoningGuard = new LoopGuard();
    assert.equal(textGuard.pushText(fill), undefined, `low-diversity text fill: ${JSON.stringify(fill.slice(0, 40))}`);
    assert.equal(reasoningGuard.pushReasoning(fill), undefined, `low-diversity reasoning fill: ${JSON.stringify(fill.slice(0, 40))}`);
  }

  const cycle = 'we need to test the code and see if it can read the file on disk';
  let prose = '';
  for (let index = 0; index < 5; index += 1) prose += `${cycle} ${index} `;
  const textHit = new LoopGuard().pushText(prose);
  assert.match(textHit?.reason ?? '', /n-gram/);
  const reasoningHit = new LoopGuard().pushReasoning(prose);
  assert.match(reasoningHit?.reason ?? '', /n-gram/);

  const runaway = '0 '.repeat(1024);
  assert.match(new LoopGuard().pushText(runaway)?.reason ?? '', /substring/);
  assert.match(new LoopGuard().pushReasoning(runaway)?.reason ?? '', /substring/);
});

test('low-novelty prefix trimming excludes loop vocabulary and preserves clean sentences', () => {
  const basePrefix = 'Verified the parser accepts \u03bb identifiers.\n';
  let text = `${basePrefix}(WAIT!)\t`;
  let state = 1;
  let insertedStray = false;
  while (text.length < LOW_NOVELTY_MIN_CHARS) {
    if (!insertedStray && text.length + 256 >= LOW_NOVELTY_MIN_CHARS) {
      text += 'identifiers ';
      insertedStray = true;
    }
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    text += `${LOOP_WORDS[(state >>> 29) & 7]} `;
  }
  const baseHit = new LoopGuard().pushReasoning(text);
  assert.match(baseHit?.reason ?? '', /low-novelty/);
  assert.equal(baseHit?.preLoopPrefix, basePrefix.trimEnd());

  for (const [prefix, separator] of [
    ['I verified that the original rows were restored in the dry run. Deploy only after backup verification.', '\n'],
    ['I verified that the original rows were restored in the dry run. Deploy only after backup verification.', ' '],
    ['Check e.g. only after backup verification.', '\n'],
    ['I verified that the original rows were restored in the dry run. Deploy once safe (i.e. only after backup verification).', '\n'],
    ['I verified that the original rows were restored in the dry run. Deploy the migration\nonly after backup verification.', '\n'],
    ['Step 2: deploy only after backup verification', '\n'],
    ['Snapshot verified. Restore the database to version 2.', ' '],
    ['Snapshot verified. Upgrade to 1.2.', ' '],
    ['1. only after backup verification.', ' '],
  ]) {
    const hit = new LoopGuard().pushReasoning(buildLowNoveltyLoop(prefix, separator));
    assert.match(hit?.reason ?? '', /low-novelty/, JSON.stringify(prefix));
    assert.equal(hit?.preLoopPrefix, prefix, `clean prefix preserved for ${JSON.stringify(prefix)}`);
  }

  const paragraphPrefix = 'Step 2: deploy only after backup verification';
  const paragraphLoop = `${paragraphPrefix}\n\nwait check again. ${buildLowNoveltyLoop('', '')}`;
  const paragraphHit = new LoopGuard().pushReasoning(paragraphLoop);
  assert.match(paragraphHit?.reason ?? '', /low-novelty/);
  assert.equal(paragraphHit?.preLoopPrefix, paragraphPrefix);
});

test('low-novelty detection window straddling a clean sentence never returns a truncated instruction', () => {
  let longClean = '';
  for (let index = 0; index < 400; index += 1) {
    longClean += `Verified migration step ${index} against archive snapshot_${index}. `;
  }
  const priorComplete = longClean.trimEnd();
  for (const [straddling, tailWordsInWindow] of [
    ['Deploy only after backup verification.\n', 3],
    ['Deploy the migration\nonly after backup verification.\n', 3],
    ['Deploy the migration\nonly after backup\nverification.\n', 1],
    ['Deploy the migration\nonly after the operator confirms backup verification.\n', 2],
  ]) {
    let text = `${longClean}${straddling}`;
    let state = 3;
    for (let index = 0; index < LOW_NOVELTY_WINDOW_WORDS - tailWordsInWindow; index += 1) {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      text += `${LOOP_WORDS[(state >>> 29) & 7]} `;
    }
    const hit = new LoopGuard().pushReasoning(text);
    assert.match(hit?.reason ?? '', /low-novelty/);
    assert.equal(hit?.preLoopPrefix, priorComplete);
  }
});

test('long unbroken tokens stream as one logical word and shared-prefix URLs do not false-positive', () => {
  for (const delta of ['========', '=\u{1d11e}\u{1d11e}']) {
    const guard = new LoopGuard();
    for (let index = 0; index < 512; index += 1) {
      assert.equal(guard.pushText(delta), undefined);
    }
    assert.equal(guard.pushText(' '), undefined);
  }
  const longToken = `Checked the parser.\n${'='.repeat(256 * (LOW_NOVELTY_WINDOW_WORDS + 10))}`;
  assert.equal(new LoopGuard().pushReasoning(longToken), undefined);

  const boilerplate = 'This test completed successfully and wrote its detailed diagnostic report for inspection at the URL';
  const sharedPrefix = `https://reports.example.test/${'segment/'.repeat(28)}artifacts/`;
  const healthy = new LoopGuard();
  for (let index = 1; index <= 5; index += 1) {
    assert.equal(healthy.pushText(`${boilerplate} ${sharedPrefix}case-${index}\n`), undefined);
  }
  const cycleGuard = new LoopGuard();
  let cycleHit;
  for (const label of ['alpha', 'beta', 'gamma', 'delta', 'epsilon']) {
    cycleHit ??= cycleGuard.pushText(`${boilerplate} ${sharedPrefix}case-1 (${label})\n`);
  }
  assert.match(cycleHit?.reason ?? '', /n-gram/);
});
