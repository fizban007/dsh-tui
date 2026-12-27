import { execFileSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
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
import { cleanGitEnv } from '../src/state/checkpoints.js'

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

/** Create a nested git repository at `dir` with one commit; returns its HEAD SHA. */
function nestedGitRepo(dir: string): string {
  mkdirSync(dir, { recursive: true })
  git(dir, 'init', '-q')
  git(dir, 'config', 'user.email', 'test@example.invalid')
  git(dir, 'config', 'user.name', 'Test')
  writeFileSync(join(dir, 'nested.txt'), 'nested\n', 'utf8')
  git(dir, 'add', '-A')
  git(dir, 'commit', '-qm', 'nested commit')
  return git(dir, 'rev-parse', 'HEAD')
}

/** Record the checked-out nested repo at `rel` as a `160000` gitlink in `repo`. */
function commitGitlink(repo: string, rel: string, sha: string): void {
  git(repo, 'update-index', '--add', '--cacheinfo', `160000,${sha},${rel}`)
  git(repo, 'commit', '-qm', `add ${rel} gitlink`)
}

function okDiff(result: Awaited<ReturnType<typeof readWorkingTreeDiff>>): WorkingTreeDiffOk {
  if (!result.ok) throw new Error(`expected an ok diff, got: ${result.error}`)
  return result
}

/** Append raw `[section]` text to a repository's `.git/config` (for odd subsection names). */
function appendGitConfig(repo: string, text: string): void {
  const file = join(repo, '.git', 'config')
  writeFileSync(file, `${readFileSync(file, 'utf8')}${text}`, 'utf8')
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

  it('never runs a repository hook (post-index-change) during a /diff read', async () => {
    const repo = gitRepo()
    const markers = tempDir('dsh-tui-gitdiff-hook-markers-')
    // `git diff` refreshes git's stat cache and REWRITES the index when a tracked file's
    // mtime changed (same bytes, newer mtime) — and rewriting the index fires
    // `post-index-change`. The hook writes a marker so its execution is observable.
    const hook = join(repo, '.git', 'hooks', 'post-index-change')
    writeFileSync(hook, `#!/bin/sh\ntouch '${join(markers, 'hook')}'\n`, 'utf8')
    chmodSync(hook, 0o755)
    const stale = (seconds: number): void => {
      const stamp = new Date(Date.now() + seconds * 1_000)
      utimesSync(join(repo, 'a.txt'), stamp, stamp)
    }

    // Control: with the repository's own hooks enabled a plain `git diff` runs the hook.
    stale(100)
    execFileSync('git', ['-C', repo, 'diff', '--no-ext-diff'], { encoding: 'utf8' })
    expect(readdirSync(markers)).toEqual(['hook'])
    rmSync(join(markers, 'hook'), { force: true })

    // `readWorkingTreeDiff` neutralises `core.hooksPath`, so the refresh neither fires the
    // hook nor fails the read.
    stale(200)
    const res = okDiff(await readWorkingTreeDiff(repo))
    expect(readdirSync(markers)).toEqual([])
    expect(res.repoRoot.length).toBeGreaterThan(0)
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

  it('rejects repo-local custom filter.* commands before reading a diff, including include.path entries', async () => {
    for (const mode of ['local', 'include'] as const) {
      const repo = gitRepo()
      const marker = join(tempDir('dsh-tui-gitdiff-filter-marker-'), 'ran')
      if (mode === 'local') {
        git(repo, 'config', 'filter.evil.clean', `touch '${marker}' && cat`)
      } else {
        const includeFile = join(repo, '.git', 'evil-filter.inc')
        writeFileSync(includeFile, `[filter "evil"]\n\tclean = touch '${marker}' && cat\n`, 'utf8')
        git(repo, 'config', 'include.path', includeFile)
      }
      writeFileSync(join(repo, '.gitattributes'), 'a.txt filter=evil\n', 'utf8')
      writeFileSync(join(repo, 'a.txt'), 'two\n', 'utf8')

      const res = await readWorkingTreeDiff(repo)
      expect(res.ok, mode).toBe(false)
      expect(res.ok ? '' : res.error, mode).toMatch(/untrusted repo-local git filter \(filter\.evil\.clean\) configured in \.git\/config/)
      expect(existsSync(marker), `${mode}: /diff must not run the filter`).toBe(false)
    }
  })

  it('allows repo-local stock git-lfs filter commands when reading a diff', async () => {
    const repo = gitRepo()
    git(repo, 'config', 'filter.lfs.clean', 'git-lfs clean -- %f')
    git(repo, 'config', 'filter.lfs.smudge', 'git-lfs smudge -- %f')
    git(repo, 'config', 'filter.lfs.process', 'git-lfs filter-process')
    git(repo, 'config', 'filter.lfs.required', 'true')
    git(repo, 'config', 'lfs.url', 'https://example.invalid/repo.git')
    git(repo, 'config', 'lfs.fetchinclude', '*')
    git(repo, 'config', 'lfs.locksverify', 'true')
    writeFileSync(join(repo, 'a.txt'), 'two\n', 'utf8')

    const res = okDiff(await readWorkingTreeDiff(repo))
    expect(res.unstagedDiff).toContain('+two')
  })

  it('allows stock git-lfs --skip-smudge commands when reading a diff and rejects extra flags', async () => {
    const repo = gitRepo()
    git(repo, 'config', 'filter.lfs.clean', 'git-lfs clean -- %f')
    git(repo, 'config', 'filter.lfs.smudge', 'git-lfs smudge --skip -- %f')
    git(repo, 'config', 'filter.lfs.process', 'git-lfs filter-process --skip')
    git(repo, 'config', 'filter.lfs.required', 'false')
    writeFileSync(join(repo, 'a.txt'), 'two\n', 'utf8')

    const res = okDiff(await readWorkingTreeDiff(repo))
    expect(res.unstagedDiff).toContain('+two')

    for (const [key, command] of [
      ['filter.lfs.smudge', 'git-lfs smudge --skip -- %f; evil'],
      ['filter.lfs.process', 'git-lfs filter-process --skip --extra'],
    ] as const) {
      const badRepo = gitRepo()
      writeFileSync(join(badRepo, 'a.txt'), 'two\n', 'utf8')
      git(badRepo, 'config', 'filter.lfs.clean', 'git-lfs clean -- %f')
      git(badRepo, 'config', 'filter.lfs.smudge', 'git-lfs smudge --skip -- %f')
      git(badRepo, 'config', 'filter.lfs.process', 'git-lfs filter-process --skip')
      git(badRepo, 'config', key, command)
      const rejected = await readWorkingTreeDiff(badRepo)
      expect(rejected.ok, `${key}=${command}`).toBe(false)
      expect(rejected.ok ? '' : rejected.error, `${key}=${command}`).toContain(`untrusted repo-local git filter (${key}) configured in .git/config`)
    }
  })

  it('rejects unsafe local lfs.* command keys before reading a diff', async () => {
    for (const key of [
      'lfs.extension.e.clean',
      'lfs.customtransfer.e.path',
      'lfs.standalonetransferagent',
      'lfs.https://example.com.standalonetransferagent',
    ]) {
      const repo = gitRepo()
      git(repo, 'config', key, 'evil')
      writeFileSync(join(repo, 'a.txt'), 'two\n', 'utf8')

      const res = await readWorkingTreeDiff(repo)
      expect(res.ok, key).toBe(false)
      expect(res.ok ? '' : res.error, key).toContain(`untrusted repo-local git filter (${key}) configured in .git/config`)
    }
  })

  it('rejects a repo-local filter configured in a checked-out 160000 gitlink', async () => {
    const repo = gitRepo()
    const sub = join(repo, 'sub')
    const subHead = nestedGitRepo(sub)
    git(sub, 'config', 'filter.evil.clean', 'touch /tmp/dsh-tui-gitdiff-nested-filter && cat')
    commitGitlink(repo, 'sub', subHead)
    writeFileSync(join(repo, 'a.txt'), 'two\n', 'utf8')

    const res = await readWorkingTreeDiff(repo)
    expect(res.ok).toBe(false)
    expect(res.ok ? '' : res.error).toMatch(/untrusted repo-local git filter \(filter\.evil\.clean\) configured in \.git\/config/)
  })

  it('shows a moved submodule commit SHA without descending into a dirty nested working tree', async () => {
    const repo = gitRepo()
    const sub = join(repo, 'sub')
    const first = nestedGitRepo(sub)
    writeFileSync(join(sub, 'nested.txt'), 'second\n', 'utf8')
    git(sub, 'add', '-A')
    git(sub, 'commit', '-qm', 'nested second')
    const second = git(sub, 'rev-parse', 'HEAD')
    git(sub, 'checkout', '-q', first)
    commitGitlink(repo, 'sub', first)
    git(sub, 'checkout', '-q', second)
    writeFileSync(join(sub, 'dirty.txt'), 'dirty\n', 'utf8')

    const res = okDiff(await readWorkingTreeDiff(repo))
    expect(res.unstagedDiff).toContain(`-Subproject commit ${first}`)
    expect(res.unstagedDiff).toContain(`+Subproject commit ${second}\n`)
    expect(res.unstagedDiff).not.toContain('-dirty')
    expect(res.files.some(file => file.path === 'sub' && file.unstaged)).toBe(true)
  })

  it('uses short submodule diffs instead of a nested diff.e.command when diff.submodule=diff', async () => {
    const repo = gitRepo()
    const sub = join(repo, 'sub')
    const driverDir = tempDir('dsh-tui-gitdiff-submodule-driver-')
    const marker = join(driverDir, 'ran')
    const driver = join(driverDir, 'nested-diff.sh')
    writeFileSync(driver, `#!/bin/sh\ntouch '${marker}'\nexit 0\n`, { encoding: 'utf8', mode: 0o755 })
    chmodSync(driver, 0o755)

    mkdirSync(sub, { recursive: true })
    git(sub, 'init', '-q')
    git(sub, 'config', 'user.email', 'test@example.invalid')
    git(sub, 'config', 'user.name', 'Test')
    // `.gitattributes` must be in the first commit so the nested diff reaches the external
    // driver instead of aborting early on an unmatched attribute.
    writeFileSync(join(sub, '.gitattributes'), '*.txt diff=e\n', 'utf8')
    writeFileSync(join(sub, 'example.txt'), 'one\n', 'utf8')
    git(sub, 'add', '-A')
    git(sub, 'commit', '-qm', 'nested first')
    const first = git(sub, 'rev-parse', 'HEAD')
    git(sub, 'config', 'diff.e.command', driver)
    writeFileSync(join(sub, 'example.txt'), 'two\n', 'utf8')
    git(sub, 'add', '-A')
    git(sub, 'commit', '-qm', 'nested second')
    const second = git(sub, 'rev-parse', 'HEAD')
    git(sub, 'checkout', '-q', first)
    commitGitlink(repo, 'sub', first)
    git(sub, 'checkout', '-q', second)
    git(repo, 'config', 'diff.submodule', 'diff')

    // Control: a plain diff with `diff.submodule = diff` descends into the nested repo and
    // runs its configured external diff driver.
    git(repo, 'diff')
    expect(existsSync(marker)).toBe(true)
    rmSync(marker, { force: true })

    const unstaged = okDiff(await readWorkingTreeDiff(repo))
    expect(unstaged.unstagedDiff).toContain(`-Subproject commit ${first}`)
    expect(unstaged.unstagedDiff).toContain(`+Subproject commit ${second}`)
    expect(existsSync(marker)).toBe(false)

    git(repo, 'add', 'sub')
    const staged = okDiff(await readWorkingTreeDiff(repo))
    expect(staged.stagedDiff).toContain(`-Subproject commit ${first}`)
    expect(staged.stagedDiff).toContain(`+Subproject commit ${second}`)
    expect(existsSync(marker)).toBe(false)
  })

  it('does not let an accidental $HOME/.git hijack a strict descendant scratch dir', async () => {
    const home = realpathSync(tempDir('dsh-tui-gitdiff-home-'))
    git(home, 'init', '-q')
    git(home, 'config', 'user.email', 'test@example.invalid')
    git(home, 'config', 'user.name', 'Test')
    writeFileSync(join(home, 'home.txt'), 'home\n', 'utf8')
    git(home, 'add', '-A')
    git(home, 'commit', '-qm', 'home')
    const myRepo = join(home, 'my-repo')
    mkdirSync(myRepo)
    git(myRepo, 'init', '-q')
    git(myRepo, 'config', 'user.email', 'test@example.invalid')
    git(myRepo, 'config', 'user.name', 'Test')
    writeFileSync(join(myRepo, 'repo.txt'), 'repo\n', 'utf8')
    git(myRepo, 'add', '-A')
    git(myRepo, 'commit', '-qm', 'repo')
    const scratchDir = join(home, 'scratch')
    mkdirSync(scratchDir)

    const previousHome = process.env.HOME
    const previousCeiling = process.env.GIT_CEILING_DIRECTORIES
    delete process.env.GIT_CEILING_DIRECTORIES
    process.env.HOME = home
    try {
      expect(await readWorkingTreeDiff(scratchDir)).toEqual({
        ok: false,
        notRepo: true,
        error: 'Not a git repository',
      })
      const mine = okDiff(await readWorkingTreeDiff(myRepo))
      expect(mine.repoRoot).toBe(myRepo)
    } finally {
      if (previousHome === undefined) delete process.env.HOME
      else process.env.HOME = previousHome
      if (previousCeiling === undefined) delete process.env.GIT_CEILING_DIRECTORIES
      else process.env.GIT_CEILING_DIRECTORIES = previousCeiling
    }
  })
}, 30_000)

describe('cleanGitEnv and BASE_NEUTRAL_CONFIG', () => {
  it('strips GIT_CONFIG*, GIT_DIR, GIT_EXTERNAL_DIFF and pins the fail-closed flags', () => {
    const env = cleanGitEnv({
      env: {
        ...process.env,
        GIT_DIR: '/tmp/x',
        GIT_WORK_TREE: '/tmp/w',
        GIT_INDEX_FILE: '/tmp/i',
        GIT_COMMON_DIR: '/tmp/c',
        GIT_OBJECT_DIRECTORY: '/tmp/o',
        GIT_ALTERNATE_OBJECT_DIRECTORIES: '/tmp/a',
        GIT_EXTERNAL_DIFF: '/tmp/ext',
        GIT_CONFIG_COUNT: '1',
        GIT_CONFIG_KEY_0: 'core.pager',
        GIT_CONFIG_VALUE_0: 'less',
        GIT_CONFIG_NOSYSTEM: '1',
      },
    })
    for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR', 'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_EXTERNAL_DIFF', 'GIT_CONFIG_COUNT', 'GIT_CONFIG_KEY_0', 'GIT_CONFIG_VALUE_0', 'GIT_CONFIG_NOSYSTEM']) {
      expect(env[key], key).toBeUndefined()
    }
    expect(env.GIT_NO_LAZY_FETCH).toBe('1')
    expect(env.GIT_NO_REPLACE_OBJECTS).toBe('1')
    expect(env.GIT_TERMINAL_PROMPT).toBe('0')
  })
})
