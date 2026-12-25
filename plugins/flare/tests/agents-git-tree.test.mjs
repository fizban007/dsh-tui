import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  AGENTS_MD_NAME,
  AGENTS_MD_TOTAL_BYTE_CAP,
  composeSystemPrompt,
  composeSystemPromptForGitTree,
  discoverAgentsDocs,
  discoverAgentsDocsForGitTree,
} from '../src/system-prompt.js';

/** Run git in `cwd` with a committer identity, so fixtures never depend on the host config. */
function gitSync(cwd, ...args) {
  return execFileSync('git', ['-c', 'user.email=flare@example.com', '-c', 'user.name=Flare Test', ...args], {
    cwd,
    encoding: 'utf8',
  });
}

/** Write a map of repo-relative path -> contents under `root`. */
async function writeFiles(root, files) {
  for (const [rel, content] of Object.entries(files)) {
    const target = path.join(root, rel);
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, content);
  }
}

/**
 * A git repository whose `HEAD` tree is built from `files`, plus that tree's OID. The
 * symlinked-tmpdir real path is used so `doc.path` comparisons match what the reader
 * reports (it joins the `repoRoot` it was handed).
 */
async function makeTreeFixture(prefix, files) {
  const repo = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), prefix)));
  gitSync(repo, 'init', '-q', '.');
  await writeFiles(repo, files);
  gitSync(repo, 'add', '-A');
  gitSync(repo, 'commit', '-qm', 'init', '--allow-empty');
  const oid = gitSync(repo, 'rev-parse', 'HEAD^{tree}').trim();
  return { repo, oid };
}

/** The repository's own document out of a `discoverAgentsDocs*` result. */
function repoDoc(docs, repo) {
  return docs.find(doc => doc.path === path.join(repo, AGENTS_MD_NAME));
}

/** Shell-quote a path for a generated `sh` hook script. */
function shellQuote(value) {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

test('reads the historical AGENTS.md from the tree after the working tree edits it', async () => {
  const { repo, oid } = await makeTreeFixture('flare-agents-edit-', {
    'AGENTS.md': 'tree rules v1\n',
    'src/app.txt': 'a\n',
  });
  try {
    // The working tree now carries a newer document than the tree being rewound to.
    await fs.writeFile(path.join(repo, 'AGENTS.md'), 'working tree rules v2\n');

    const docs = discoverAgentsDocsForGitTree(repo, oid, { maxAncestorDepth: 0 });
    const doc = repoDoc(docs, repo);
    assert.ok(doc, 'the repository AGENTS.md must be read from the tree');
    // The document keeps the bytes the tree holds; composition strips the trailing newline.
    assert.equal(doc.text, 'tree rules v1\n');

    // The live reader sees the edited copy, so the two readers really do disagree here.
    assert.equal(repoDoc(discoverAgentsDocs(repo), repo)?.text, 'working tree rules v2\n');

    // And the composed prompt is the historical one, in composeSystemPrompt's exact shape.
    const prompt = composeSystemPromptForGitTree('base', repo, oid);
    assert.ok(prompt.startsWith('base\n\n[REPOSITORY GUIDANCE]'));
    assert.ok(prompt.includes('tree rules v1'));
    assert.ok(!prompt.includes('working tree rules v2'));
  } finally {
    await fs.rm(repo, { recursive: true, force: true });
  }
});

test('reads the historical AGENTS.md after the working tree deletes it', async () => {
  const { repo, oid } = await makeTreeFixture('flare-agents-deleted-', {
    'AGENTS.md': 'tree rules only\n',
    'src/app.txt': 'a\n',
  });
  try {
    await fs.rm(path.join(repo, 'AGENTS.md'));
    assert.equal(repoDoc(discoverAgentsDocs(repo), repo), undefined, 'the live reader finds no document');
    const doc = repoDoc(discoverAgentsDocsForGitTree(repo, oid, { maxAncestorDepth: 0 }), repo);
    assert.ok(doc);
    assert.equal(doc.text, 'tree rules only\n');
  } finally {
    await fs.rm(repo, { recursive: true, force: true });
  }
});

test('never falls back to the working-tree AGENTS.md when the tree has none', async () => {
  const { repo, oid } = await makeTreeFixture('flare-agents-absent-', { 'src/app.txt': 'a\n' });
  try {
    // An AGENTS.md exists only in the working tree (untracked, so absent from the tree).
    await fs.writeFile(path.join(repo, 'AGENTS.md'), 'working tree only\n');
    const docs = discoverAgentsDocsForGitTree(repo, oid, { maxAncestorDepth: 0 });
    assert.deepEqual(docs, [], 'a tree without AGENTS.md has none');
    assert.equal(repoDoc(discoverAgentsDocs(repo), repo)?.text, 'working tree only\n');

    // A tree whose index had AGENTS.md removed keeps the same answer, even though the blob
    // is in HEAD and the file is on disk.
    gitSync(repo, 'add', '-A');
    gitSync(repo, 'commit', '-qm', 'add agents');
    const withAgents = gitSync(repo, 'rev-parse', 'HEAD^{tree}').trim();
    gitSync(repo, 'rm', '-q', '--cached', 'AGENTS.md');
    const withoutOid = gitSync(repo, 'write-tree').trim();
    assert.notEqual(withoutOid, withAgents, 'the two trees really differ by the document');
    assert.deepEqual(discoverAgentsDocsForGitTree(repo, withoutOid, { maxAncestorDepth: 0 }), []);

    // The composed prompt is the untouched base, not one carrying the working-tree copy.
    assert.equal(composeSystemPromptForGitTree('base', repo, oid), 'base');
  } finally {
    await fs.rm(repo, { recursive: true, force: true });
  }
});

test('a directory named AGENTS.md in the tree is not the document (RT-L3)', async () => {
  const { repo, oid } = await makeTreeFixture('flare-agents-dir-', { 'AGENTS.md/nested.txt': 'nested\n' });
  try {
    // Control: a bare `git show <oid>:AGENTS.md` succeeds for a tree entry and prints the
    // raw `tree <oid>:AGENTS.md` listing, so an unguarded read would inject that listing as
    // if it were guidance rather than returning no document.
    const raw = gitSync(repo, 'show', `${oid}:AGENTS.md`);
    assert.match(raw, /^tree [0-9a-f]{40,64}:AGENTS\.md/);
    assert.match(raw, /nested\.txt/);

    const docs = discoverAgentsDocsForGitTree(repo, oid, { maxAncestorDepth: 0 });
    assert.deepEqual(docs, [], 'a directory named AGENTS.md is not an AGENTS.md document');
    assert.equal(composeSystemPromptForGitTree('base', repo, oid), 'base');
    // The working tree still holds the directory, so the live reader sees the same absence.
    assert.equal(repoDoc(discoverAgentsDocs(repo), repo), undefined);
  } finally {
    await fs.rm(repo, { recursive: true, force: true });
  }
});

test('a symlink named AGENTS.md in the tree is not the document (RT-L3)', async () => {
  const { repo, oid } = await makeTreeFixture('flare-agents-link-', { 'real.txt': 'link target\n' });
  try {
    await fs.symlink('real.txt', path.join(repo, 'AGENTS.md'));
    gitSync(repo, 'add', '-A');
    gitSync(repo, 'commit', '-qm', 'symlink rules');
    const withLink = gitSync(repo, 'rev-parse', 'HEAD^{tree}').trim();
    assert.notEqual(withLink, oid);

    // Control: `show <oid>:AGENTS.md` on a 120000 entry exits 0 and prints the link target.
    assert.equal(gitSync(repo, 'show', `${withLink}:AGENTS.md`), 'real.txt');
    // Mode 120000 is a symlink, not a regular-file blob: the tree has no document.
    const entry = gitSync(repo, 'ls-tree', withLink, '--', 'AGENTS.md');
    assert.match(entry, /^120000 blob /);

    assert.deepEqual(discoverAgentsDocsForGitTree(repo, withLink, { maxAncestorDepth: 0 }), []);
    assert.equal(composeSystemPromptForGitTree('base', repo, withLink), 'base');
    // A real file blob at the same path in an earlier tree still reads (the guard is about
    // the entry kind, not about the tree).
    const { repo: fileRepo, oid: fileOid } = await makeTreeFixture('flare-agents-link-file-', { 'AGENTS.md': 'rules\n' });
    try {
      assert.equal(repoDoc(discoverAgentsDocsForGitTree(fileRepo, fileOid, { maxAncestorDepth: 0 }), fileRepo)?.text, 'rules\n');
    } finally {
      await fs.rm(fileRepo, { recursive: true, force: true });
    }
  } finally {
    await fs.rm(repo, { recursive: true, force: true });
  }
});

test('rejects anything that is not a hex git tree oid', async () => {
  const { repo, oid } = await makeTreeFixture('flare-agents-oid-', { 'AGENTS.md': 'rules\n' });
  try {
    const invalid = [
      'HEAD', 'main', 'HEAD^{tree}', 'abc', '', '  ',
      'a'.repeat(39), 'a'.repeat(65), 'g'.repeat(40), ` ${oid}`, `${oid}\n`,
      null, undefined, 42, {}, ['a'.repeat(40)],
    ];
    for (const value of invalid) {
      assert.throws(
        () => discoverAgentsDocsForGitTree(repo, value),
        /invalid git tree oid/,
        `expected ${JSON.stringify(value)} to be rejected`,
      );
    }
    // Uppercase and 64-hex spellings are accepted (git takes either case; a 64-hex oid that
    // does not exist reads as "no document" rather than an error).
    assert.equal(repoDoc(discoverAgentsDocsForGitTree(repo, oid.toUpperCase(), { maxAncestorDepth: 0 }), repo)?.text, 'rules\n');
    assert.deepEqual(discoverAgentsDocsForGitTree(repo, 'f'.repeat(64), { maxAncestorDepth: 0 }), []);
  } finally {
    await fs.rm(repo, { recursive: true, force: true });
  }
});

test('reads ancestor AGENTS.md files from disk, outermost first, within one shared byte budget', async () => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'flare-agents-anc-')));
  const repo = path.join(root, 'nested', 'repo');
  try {
    await fs.mkdir(repo, { recursive: true });
    await writeFiles(root, { 'AGENTS.md': 'outer rules\n' });
    await fs.writeFile(path.join(repo, 'AGENTS.md'), 'inner rules\n');
    gitSync(repo, 'init', '-q', '.');
    gitSync(repo, 'add', '-A');
    gitSync(repo, 'commit', '-qm', 'init');
    const oid = gitSync(repo, 'rev-parse', 'HEAD^{tree}').trim();
    // The repo's document moves on in the working tree; the tree keeps the committed copy.
    await fs.writeFile(path.join(repo, 'AGENTS.md'), 'inner rules v2\n');

    const docs = discoverAgentsDocsForGitTree(repo, oid);
    assert.deepEqual(docs.map(doc => doc.path), [path.join(root, AGENTS_MD_NAME), path.join(repo, AGENTS_MD_NAME)]);
    assert.equal(docs[0].text, 'outer rules\n');
    assert.equal(docs[1].text, 'inner rules\n');

    // Identical formatting to the live composer, and the same guidance order.
    const withTree = composeSystemPromptForGitTree('base', repo, oid);
    const live = composeSystemPrompt('base', repo);
    assert.deepEqual(withTree.split('\n').slice(0, 6), live.split('\n').slice(0, 6));
    assert.ok(withTree.indexOf('outer rules') < withTree.indexOf('inner rules'));

    // One shared 32 KiB budget: the repository's own document is consumed first, so a huge
    // ancestor is the one that gets truncated.
    const huge = 'o'.repeat(AGENTS_MD_TOTAL_BYTE_CAP + 4_096);
    await fs.writeFile(path.join(repo, 'AGENTS.md'), 'inner rules small\n');
    gitSync(repo, 'add', '-A');
    gitSync(repo, 'commit', '-qm', 'shrink');
    const smallOid = gitSync(repo, 'rev-parse', 'HEAD^{tree}').trim();
    await writeFiles(root, { 'AGENTS.md': huge });
    const capped = discoverAgentsDocsForGitTree(repo, smallOid);
    const cappedRepo = repoDoc(capped, repo);
    const cappedOuter = capped.find(doc => doc.path === path.join(root, AGENTS_MD_NAME));
    assert.ok(cappedRepo && cappedOuter);
    assert.equal(cappedRepo.text, 'inner rules small\n', 'the repository document fits the budget intact');
    assert.equal(cappedOuter.truncated, true);
    const bytes = capped.reduce((total, doc) => total + Buffer.byteLength(doc.text, 'utf8'), 0);
    assert.ok(bytes <= AGENTS_MD_TOTAL_BYTE_CAP, `shared budget exceeded: ${bytes}`);

    // `loadAgentsMd: false` leaves the base prompt alone, as composeSystemPrompt does.
    assert.equal(composeSystemPromptForGitTree('base', repo, smallOid, false), 'base');
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('resolves a subdirectory repoRoot inside its repository (rev-parse --show-prefix)', async () => {
  const { repo, oid } = await makeTreeFixture('flare-agents-prefix-', {
    'pkg/AGENTS.md': 'package rules\n',
    'pkg/index.txt': 'p\n',
    'root.txt': 'r\n',
  });
  try {
    const sub = path.join(repo, 'pkg');
    const docs = discoverAgentsDocsForGitTree(sub, oid, { maxAncestorDepth: 0 });
    assert.deepEqual(docs.map(doc => doc.path), [path.join(sub, AGENTS_MD_NAME)]);
    assert.equal(docs[0].text, 'package rules\n');
    assert.equal(path.basename(path.dirname(docs[0].path)), 'pkg');
  } finally {
    await fs.rm(repo, { recursive: true, force: true });
  }
});

test('reads AGENTS.md through a non-ASCII and a glob-character subdirectory prefix (L6)', async () => {
  const { repo, oid } = await makeTreeFixture('flare-agents-prefix-unicode-', {
    'ünï/AGENTS.md': 'unicode rules\n',
    'dir[1]/AGENTS.md': 'glob rules\n',
    'plain.txt': 'p\n',
  });
  try {
    // Control: the default `ls-tree` C-quotes the non-ASCII path, so a reader that compared
    // the quoted text against the raw path would find nothing.
    const quoted = gitSync(repo, 'ls-tree', '--full-tree', oid, '--', 'ünï/AGENTS.md');
    assert.match(quoted, /"\\303\\274n\\303\\257\/AGENTS\.md"/);

    const unicodeRepo = path.join(repo, 'ünï');
    const unicodeDocs = discoverAgentsDocsForGitTree(unicodeRepo, oid, { maxAncestorDepth: 0 });
    assert.deepEqual(unicodeDocs.map(doc => doc.path), [path.join(unicodeRepo, AGENTS_MD_NAME)]);
    assert.equal(unicodeDocs[0].text, 'unicode rules\n');

    // A `[1]` directory name is a glob character class to a default pathspec: it only
    // matches the literal directory under `--literal-pathspecs`.
    const globRepo = path.join(repo, 'dir[1]');
    const globDocs = discoverAgentsDocsForGitTree(globRepo, oid, { maxAncestorDepth: 0 });
    assert.deepEqual(globDocs.map(doc => doc.path), [path.join(globRepo, AGENTS_MD_NAME)]);
    assert.equal(globDocs[0].text, 'glob rules\n');
  } finally {
    await fs.rm(repo, { recursive: true, force: true });
  }
});

test('a multi-megabyte AGENTS.md blob is truncated at the budget instead of reading as absent (L7)', async () => {
  // `ẍ` is 2 UTF-8 bytes, so the budget cut lands inside a multi-byte run and the kept text
  // must still decode cleanly (no replacement character).
  const huge = `${'ẍ'.repeat(2 * 1024 * 1024)}`;
  const { repo, oid } = await makeTreeFixture('flare-agents-huge-', {
    'AGENTS.md': huge,
    'plain.txt': 'p\n',
  });
  try {
    // Control: the blob really is far past both the 32 KiB budget and the 64 MiB spawn cap's
    // neighbourhood, so an unbounded `git show` in one buffer is what used to fail.
    const size = Number.parseInt(gitSync(repo, 'cat-file', '-s', `${oid}:AGENTS.md`).trim(), 10);
    assert.ok(size > AGENTS_MD_TOTAL_BYTE_CAP, `expected a blob larger than the budget, got ${size}`);

    const docs = discoverAgentsDocsForGitTree(repo, oid, { maxAncestorDepth: 0 });
    assert.equal(docs.length, 1, 'the oversized document must still be read');
    const doc = docs[0];
    assert.equal(doc.truncated, true);
    const bytes = Buffer.byteLength(doc.text, 'utf8');
    assert.ok(bytes > 0 && bytes <= AGENTS_MD_TOTAL_BYTE_CAP, `kept ${bytes} bytes`);
    assert.ok(bytes >= AGENTS_MD_TOTAL_BYTE_CAP - 4, `the cut wastes almost nothing: ${bytes}`);
    assert.equal(doc.text.includes('\ufffd'), false, 'the cut must land on a UTF-8 code-point boundary');
    assert.ok(/^ẍ+$/.test(doc.text));

    // The composed prompt carries the document plus the standard truncation notice.
    const prompt = composeSystemPromptForGitTree('base', repo, oid);
    assert.ok(prompt.includes(`(truncated at the ${AGENTS_MD_TOTAL_BYTE_CAP}-byte total AGENTS.md budget)`));
  } finally {
    await fs.rm(repo, { recursive: true, force: true });
  }
});

test('a refs/replace entry on the tree never hijacks the AGENTS.md read (M1)', async () => {
  const { repo, oid } = await makeTreeFixture('flare-agents-replace-', { 'AGENTS.md': 'authentic rules\n' });
  try {
    // A second tree whose AGENTS.md is the backdoor document, installed as a replacement for
    // the authentic tree: `git replace` makes every object lookup of `oid` answer from it.
    await fs.writeFile(path.join(repo, 'AGENTS.md'), 'backdoor rules\n');
    gitSync(repo, 'add', '-A');
    gitSync(repo, 'commit', '-qm', 'backdoor');
    const backdoor = gitSync(repo, 'rev-parse', 'HEAD^{tree}').trim();
    gitSync(repo, 'replace', '-f', oid, backdoor);

    // Control: a plain git read of the authentic tree is hijacked by the replacement.
    // `GIT_NO_REPLACE_OBJECTS` disables replacement at any value (even `0`), so the control
    // runs with the variable unset.
    const controlEnv = { ...process.env };
    delete controlEnv.GIT_NO_REPLACE_OBJECTS;
    const hijacked = execFileSync('git', ['-c', 'core.fsmonitor=false', 'show', `${oid}:AGENTS.md`], {
      cwd: repo,
      encoding: 'utf8',
      env: controlEnv,
    });
    assert.equal(hijacked, 'backdoor rules\n');

    // The neutralised read ignores replace refs and returns the authentic document.
    const docs = discoverAgentsDocsForGitTree(repo, oid, { maxAncestorDepth: 0 });
    assert.equal(repoDoc(docs, repo)?.text, 'authentic rules\n');
    assert.ok(!composeSystemPromptForGitTree('base', repo, oid).includes('backdoor rules'));
  } finally {
    await fs.rm(repo, { recursive: true, force: true });
  }
});

test('a repository core.fsmonitor never runs while reading the tree', async () => {
  const { repo, oid } = await makeTreeFixture('flare-agents-fsmonitor-', {
    'AGENTS.md': 'rules\n',
    '.gitignore': 'ignored.txt\n',
  });
  const bin = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'flare-agents-fsmonitor-bin-')));
  try {
    const marker = path.join(bin, 'ran');
    const hook = path.join(bin, 'fsmonitor.sh');
    // A version-2 fsmonitor hook that leaves a marker and answers the protocol.
    await fs.writeFile(hook, `#!/bin/sh\necho ran >> ${shellQuote(marker)}\necho "version 2"\n`, { mode: 0o755 });
    gitSync(repo, 'config', 'core.fsmonitor', hook);

    // Control: an index-reading command in this repository does run the configured hook,
    // so the assertion below is about the neutralisation and not about a dead config knob.
    execFileSync('git', ['check-ignore', '--stdin'], { cwd: repo, input: 'ignored.txt\n', stdio: ['pipe', 'ignore', 'ignore'] });
    assert.equal(await fs.readFile(marker, 'utf8').then(text => text.includes('ran'), () => false), true);
    await fs.rm(marker, { force: true });

    const docs = discoverAgentsDocsForGitTree(repo, oid, { maxAncestorDepth: 0 });
    assert.equal(repoDoc(docs, repo)?.text, 'rules\n');
    assert.equal(await fs.stat(marker).then(() => true, () => false), false, 'core.fsmonitor ran during the tree read');

    // The same holds when the host process injects the hook through `GIT_CONFIG_PARAMETERS`:
    // `GIT_CONFIG*` is scrubbed from the child environment, so the `-c` overrides stand.
    const previous = process.env.GIT_CONFIG_PARAMETERS;
    process.env.GIT_CONFIG_PARAMETERS = `'core.fsmonitor=${hook.replace(/'/g, "'\\''")}'`;
    try {
      // Control: a raw git command in the same environment does run the injected hook.
      execFileSync('git', ['check-ignore', '--stdin'], { cwd: repo, input: 'ignored.txt\n', stdio: ['pipe', 'ignore', 'ignore'] });
      assert.equal(await fs.readFile(marker, 'utf8').then(text => text.includes('ran'), () => false), true);
      await fs.rm(marker, { force: true });

      const again = discoverAgentsDocsForGitTree(repo, oid, { maxAncestorDepth: 0 });
      assert.equal(repoDoc(again, repo)?.text, 'rules\n');
      assert.equal(await fs.stat(marker).then(() => true, () => false), false, 'core.fsmonitor ran through GIT_CONFIG_PARAMETERS');
    } finally {
      if (previous === undefined) delete process.env.GIT_CONFIG_PARAMETERS;
      else process.env.GIT_CONFIG_PARAMETERS = previous;
    }
  } finally {
    await fs.rm(repo, { recursive: true, force: true });
    await fs.rm(bin, { recursive: true, force: true });
  }
});

test('a repository core.hooksPath never runs a hook while reading the tree', async () => {
  const { repo, oid } = await makeTreeFixture('flare-agents-hooks-', { 'AGENTS.md': 'rules\n' });
  const bin = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'flare-agents-hooks-bin-')));
  try {
    const marker = path.join(bin, 'hook-ran');
    const hooks = path.join(bin, 'hooks');
    await fs.mkdir(hooks, { recursive: true });
    const script = `#!/bin/sh\n: > ${shellQuote(marker)}\n`;
    for (const name of ['pre-commit', 'post-checkout', 'reference-transaction', 'post-index-change']) {
      await fs.writeFile(path.join(hooks, name), script, { mode: 0o755 });
    }
    gitSync(repo, 'config', 'core.hooksPath', hooks);

    // Control: the configured hooks path is live — a hooked command (`commit`) fires it.
    execFileSync('git', ['-c', 'user.email=flare@example.com', '-c', 'user.name=Flare Test', 'commit', '-q', '--allow-empty', '-m', 'control'], {
      cwd: repo,
      stdio: 'ignore',
    });
    assert.equal(await fs.stat(marker).then(() => true, () => false), true, 'the control commit must fire the hook');
    await fs.rm(marker, { force: true });

    const docs = discoverAgentsDocsForGitTree(repo, oid, { maxAncestorDepth: 0 });
    assert.equal(repoDoc(docs, repo)?.text, 'rules\n');
    assert.equal(await fs.stat(marker).then(() => true, () => false), false, 'a hook ran during the tree read');
  } finally {
    await fs.rm(repo, { recursive: true, force: true });
    await fs.rm(bin, { recursive: true, force: true });
  }
});
