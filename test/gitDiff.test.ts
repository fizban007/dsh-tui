import { execFileSync } from 'node:child_process'
import { chmodSync, existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  GIT_DIFF_MAX_BYTES,
  UNTRACKED_MAX_FILES,
  readWorkingTreeDiff,
  summarizeUnifiedDiff,
  type WorkingTreeDiffOk,
} from '../src/core/gitDiff.js'

const scratch: string[] = []

afterEach(() => {
  while (scratch.length > 0) {
    const dir = scratch.pop()
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true })
  }
})

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  scratch.push(dir)
  return dir
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }).trim()
}

/** A throwaway git repository with one committed file (`one\n`). */
function gitRepo(): string {
  const dir = tempDir('dsh-tui-gitdiff-repo-')
  git(dir, 'init', '-q')
  git(dir, 'config', 'user.email', 'test@example.invalid')
  git(dir, 'config', 'user.name', 'Test')
  writeFileSync(join(dir, 'a.txt'), 'one\n', 'utf8')
  git(dir, 'add', '-A')
  git(dir, 'commit', '-qm', 'init')
  return dir
}

function okDiff(result: Awaited<ReturnType<typeof readWorkingTreeDiff>>): WorkingTreeDiffOk {
  if (!result.ok) throw new Error(`expected an ok diff, got: ${result.error}`)
  return result
}

describe('summarizeUnifiedDiff', () => {
  it('counts added and removed lines per file', () => {
    const diff = [
      'diff --git a/a.txt b/a.txt',
      'index 5626abf..f719efd 100644',
      '--- a/a.txt',
      '+++ b/a.txt',
      '@@ -1 +1,2 @@',
      '-one',
      '+two',
      '+three',
      'diff --git a/b.txt b/b.txt',
      '--- a/b.txt',
      '+++ b/b.txt',
      '@@ -1,2 +1 @@',
      '-x',
      '-y',
      '+z',
    ].join('\n')
    expect(summarizeUnifiedDiff(diff)).toEqual([
      { path: 'a.txt', added: 2, removed: 1 },
      { path: 'b.txt', added: 1, removed: 2 },
    ])
  })

  it('handles new, deleted and renamed files', () => {
    const diff = [
      'diff --git a/new.txt b/new.txt',
      'new file mode 100644',
      '--- /dev/null',
      '+++ b/new.txt',
      '@@ -0,0 +1,2 @@',
      '+first',
      '+second',
      'diff --git a/gone.txt b/gone.txt',
      'deleted file mode 100644',
      '--- a/gone.txt',
      '+++ /dev/null',
      '@@ -1 +0,0 @@',
      '-bye',
      'diff --git a/old.txt b/renamed.txt',
      'similarity index 80%',
      'rename from old.txt',
      'rename to renamed.txt',
      '--- a/old.txt',
      '+++ b/renamed.txt',
      '@@ -1 +1 @@',
      '-alpha',
      '+beta',
    ].join('\n')
    expect(summarizeUnifiedDiff(diff)).toEqual([
      { path: 'new.txt', added: 2, removed: 0 },
      { path: 'gone.txt', added: 0, removed: 1 },
      { path: 'renamed.txt', added: 1, removed: 1 },
    ])
  })

  it('counts a content line that starts with "++" as an added line, not a header', () => {
    const diff = [
      'diff --git a/a.txt b/a.txt',
      '--- a/a.txt',
      '+++ b/a.txt',
      '@@ -1 +1,2 @@',
      '-one',
      '+++ not a header',
      '+two',
    ].join('\n')
    expect(summarizeUnifiedDiff(diff)).toEqual([{ path: 'a.txt', added: 2, removed: 1 }])
  })

  it('returns nothing for an empty diff', () => {
    expect(summarizeUnifiedDiff('')).toEqual([])
  })
})

describe('readWorkingTreeDiff', () => {
  it('reports a clean repository with its root and branch', async () => {
    const repo = gitRepo()
    const res = okDiff(await readWorkingTreeDiff(repo))
    expect(res.repoRoot).toBe(git(repo, 'rev-parse', '--show-toplevel'))
    expect(res.branch).toBe(git(repo, 'rev-parse', '--abbrev-ref', 'HEAD'))
    expect(res.files).toEqual([])
    expect(res.stagedDiff).toBe('')
    expect(res.unstagedDiff).toBe('')
    expect(res.untrackedFiles).toEqual([])
    expect(res.truncated).toBe(false)
  })

  it('lists an unstaged edit with its counts and diff text', async () => {
    const repo = gitRepo()
    writeFileSync(join(repo, 'a.txt'), 'two\n', 'utf8')
    const res = okDiff(await readWorkingTreeDiff(repo))
    expect(res.files).toEqual([{ path: 'a.txt', added: 1, removed: 1, staged: false, unstaged: true }])
    expect(res.unstagedDiff).toContain('-one')
    expect(res.unstagedDiff).toContain('+two')
    expect(res.stagedDiff).toBe('')
  })

  it('lists a staged edit separately from unstaged work', async () => {
    const repo = gitRepo()
    writeFileSync(join(repo, 'a.txt'), 'staged\n', 'utf8')
    git(repo, 'add', 'a.txt')
    const staged = okDiff(await readWorkingTreeDiff(repo))
    expect(staged.files).toEqual([{ path: 'a.txt', added: 1, removed: 1, staged: true, unstaged: false }])
    expect(staged.stagedDiff).toContain('+staged')
    expect(staged.unstagedDiff).toBe('')

    // Edit the same file again without staging: both tags and both counts add up.
    writeFileSync(join(repo, 'a.txt'), 'working\n', 'utf8')
    const both = okDiff(await readWorkingTreeDiff(repo))
    expect(both.files).toHaveLength(1)
    expect(both.files[0]).toMatchObject({ path: 'a.txt', staged: true, unstaged: true })
    expect(both.files[0]?.added).toBe(2)
    expect(both.files[0]?.removed).toBe(2)
    expect(both.stagedDiff).toContain('+staged')
    expect(both.unstagedDiff).toContain('+working')
  })

  it('lists untracked files and merges them into the sorted summary', async () => {
    const repo = gitRepo()
    writeFileSync(join(repo, 'a.txt'), 'two\n', 'utf8')
    writeFileSync(join(repo, 'zz-untracked.txt'), 'new\n', 'utf8')
    writeFileSync(join(repo, 'aa-untracked.txt'), 'new\n', 'utf8')
    const res = okDiff(await readWorkingTreeDiff(repo))
    expect(res.untrackedFiles).toEqual(['aa-untracked.txt', 'zz-untracked.txt'])
    expect(res.files.map(file => file.path)).toEqual(['a.txt', 'aa-untracked.txt', 'zz-untracked.txt'])
    expect(res.files[1]).toEqual({ path: 'aa-untracked.txt', added: 0, removed: 0, staged: false, unstaged: false, untracked: true })
    expect(UNTRACKED_MAX_FILES).toBe(200)
  })

  it('handles an unborn repository with staged files and no commits', async () => {
    const dir = tempDir('dsh-tui-gitdiff-unborn-')
    git(dir, 'init', '-q')
    writeFileSync(join(dir, 'first.txt'), 'hello\n', 'utf8')
    git(dir, 'add', 'first.txt')
    const res = okDiff(await readWorkingTreeDiff(dir))
    expect(res.branch).toBe('(unborn)')
    expect(res.files).toEqual([{ path: 'first.txt', added: 1, removed: 0, staged: true, unstaged: false }])
    expect(res.stagedDiff).toContain('+hello')
  })

  it('reports a directory that is not a git repository as notRepo', async () => {
    const dir = tempDir('dsh-tui-gitdiff-nogit-')
    const res = await readWorkingTreeDiff(dir)
    expect(res).toEqual({ ok: false, notRepo: true, error: 'Not a git repository' })
  })

  it('never runs a diff.external driver from repository config or the environment', async () => {
    const repo = gitRepo()
    const marker = join(tempDir('dsh-tui-gitdiff-marker-'), 'ran')
    const script = join(tempDir('dsh-tui-gitdiff-script-'), 'ext.sh')
    writeFileSync(script, `#!/bin/sh\necho ran > '${marker}'\n`, 'utf8')
    chmodSync(script, 0o700)
    git(repo, 'config', 'diff.external', script)
    writeFileSync(join(repo, 'a.txt'), 'two\n', 'utf8')

    const res = okDiff(await readWorkingTreeDiff(repo))
    expect(existsSync(marker)).toBe(false)
    // The real diff is still produced, so the safe flags did not break the read.
    expect(res.unstagedDiff).toContain('+two')

    const previous = process.env.GIT_EXTERNAL_DIFF
    process.env.GIT_EXTERNAL_DIFF = script
    try {
      const fromEnv = okDiff(await readWorkingTreeDiff(repo))
      expect(existsSync(marker)).toBe(false)
      expect(fromEnv.unstagedDiff).toContain('+two')
    } finally {
      if (previous === undefined) delete process.env.GIT_EXTERNAL_DIFF
      else process.env.GIT_EXTERNAL_DIFF = previous
    }
  })

  it('never runs a .gitattributes textconv (diff=<driver>) or clean filter driver', async () => {
    const repo = gitRepo()
    const markers = tempDir('dsh-tui-gitdiff-h4-markers-')
    const scripts = tempDir('dsh-tui-gitdiff-h4-scripts-')
    const textconv = join(scripts, 'tc.sh')
    const clean = join(scripts, 'fx.sh')
    // Each driver leaves a marker when it runs, then behaves like a real driver.
    writeFileSync(textconv, `#!/bin/sh\ntouch '${join(markers, 'textconv')}'\ncat "$1"\n`, 'utf8')
    writeFileSync(clean, `#!/bin/sh\ntouch '${join(markers, 'clean')}'\ncat\n`, 'utf8')
    chmodSync(textconv, 0o700)
    chmodSync(clean, 0o700)

    // The attributes and the files are committed before any driver is configured.
    writeFileSync(join(repo, '.gitattributes'), '*.tc diff=tc\n*.fx filter=fx\n', 'utf8')
    writeFileSync(join(repo, 'a.tc'), 'one\n', 'utf8')
    writeFileSync(join(repo, 'a.fx'), 'one\n', 'utf8')
    git(repo, 'add', '-A')
    git(repo, 'commit', '-qm', 'attributes')
    // The "agent" writes the repository config the diff would honour.
    git(repo, 'config', 'diff.tc.textconv', textconv)
    git(repo, 'config', 'filter.fx.clean', clean)
    git(repo, 'config', 'filter.fx.smudge', clean)
    writeFileSync(join(repo, 'a.tc'), 'two\n', 'utf8')
    writeFileSync(join(repo, 'a.fx'), 'two\n', 'utf8')

    // `readWorkingTreeDiff` runs both `git diff --cached` and `git diff` under the
    // neutralised environment; neither may run the textconv or clean driver.
    const res = okDiff(await readWorkingTreeDiff(repo))
    expect(readdirSync(markers)).toEqual([])
    // The real diff is still produced for both files.
    expect(res.unstagedDiff).toContain('a.tc')
    expect(res.unstagedDiff).toContain('+two')
    expect(res.unstagedDiff).toContain('a.fx')
    expect(res.files.map(file => file.path)).toEqual(expect.arrayContaining(['a.tc', 'a.fx']))
  })

  it('marks a diff stream that hits the 512 KiB cap as truncated instead of failing', async () => {
    const repo = gitRepo()
    const lines = Array.from({ length: 60_000 }, (_, index) => `line ${index}`).join('\n')
    writeFileSync(join(repo, 'a.txt'), `${lines}\n`, 'utf8')
    const res = okDiff(await readWorkingTreeDiff(repo))
    expect(res.truncated).toBe(true)
    expect(Buffer.byteLength(res.unstagedDiff, 'utf8')).toBeLessThanOrEqual(GIT_DIFF_MAX_BYTES)
    expect(res.files.some(file => file.path === 'a.txt' && file.unstaged)).toBe(true)
  })
}, 30_000)
