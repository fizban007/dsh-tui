import { execFileSync } from 'node:child_process'
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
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
import { cleanGitEnv, listNeutralisableConfig, neutralConfigEntries } from '../src/state/checkpoints.js'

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

/** The NUL-terminated keys `listNeutralisableConfig` returned, sorted (no trimming). */
function listedKeys(stdout: string): string[] {
  return stdout.split('\0').filter(key => key.length > 0).sort()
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

  it('neutralises dotted driver names (filter "a.b" and diff "t.c"), never running them', async () => {
    const repo = gitRepo()
    const markers = tempDir('dsh-tui-gitdiff-dotted-markers-')
    const scripts = tempDir('dsh-tui-gitdiff-dotted-scripts-')
    const textconv = join(scripts, 'tc.sh')
    const clean = join(scripts, 'ab.sh')
    writeFileSync(textconv, `#!/bin/sh\ntouch '${join(markers, 'textconv')}'\ncat "$1"\n`, 'utf8')
    writeFileSync(clean, `#!/bin/sh\ntouch '${join(markers, 'clean')}'\ncat\n`, 'utf8')
    chmodSync(textconv, 0o700)
    chmodSync(clean, 0o700)

    writeFileSync(join(repo, '.gitattributes'), '*.ab filter=a.b\n*.tc diff=t.c\n', 'utf8')
    writeFileSync(join(repo, 'a.ab'), 'one\n', 'utf8')
    writeFileSync(join(repo, 'a.tc'), 'one\n', 'utf8')
    git(repo, 'add', '-A')
    git(repo, 'commit', '-qm', 'attributes')
    // `[filter "a.b"] clean = …` lists as `filter.a.b.clean` and `[diff "t.c"] textconv`
    // as `diff.t.c.textconv`: a `[^.]+` driver name in the neutraliser would skip both.
    git(repo, 'config', 'filter.a.b.clean', clean)
    git(repo, 'config', 'filter.a.b.smudge', clean)
    git(repo, 'config', 'diff.t.c.textconv', textconv)
    writeFileSync(join(repo, 'a.ab'), 'two\n', 'utf8')
    writeFileSync(join(repo, 'a.tc'), 'two\n', 'utf8')

    const res = okDiff(await readWorkingTreeDiff(repo))
    expect(readdirSync(markers)).toEqual([])
    expect(res.unstagedDiff).toContain('a.ab')
    expect(res.unstagedDiff).toContain('+two')
    expect(res.unstagedDiff).toContain('a.tc')
    expect(res.files.map(file => file.path)).toEqual(expect.arrayContaining(['a.ab', 'a.tc']))
  })

  it('neutralises an empty filter subsection ([filter ""] lists as filter..clean)', async () => {
    const repo = gitRepo()
    const markers = tempDir('dsh-tui-gitdiff-empty-markers-')
    const scripts = tempDir('dsh-tui-gitdiff-empty-scripts-')
    const clean = join(scripts, 'clean.sh')
    writeFileSync(clean, `#!/bin/sh\ntouch '${join(markers, 'clean')}'\ncat\n`, 'utf8')
    chmodSync(clean, 0o700)

    writeFileSync(join(repo, '.gitattributes'), 'f.txt filter=\n', 'utf8')
    writeFileSync(join(repo, 'f.txt'), 'one\n', 'utf8')
    git(repo, 'add', '-A')
    git(repo, 'commit', '-qm', 'attributes')
    // `[filter ""]` is valid git config (listed as `filter..clean`) and `.gitattributes`
    // selects it with an empty attribute value (`filter=`): a `.+` driver name in the
    // neutraliser would skip that driver and let it run.
    appendGitConfig(repo, `[filter ""]\n\tclean = ${clean}\n\trequired = true\n`)
    git(repo, 'config', 'filter..smudge', clean)
    writeFileSync(join(repo, 'f.txt'), 'two\n', 'utf8')

    const res = okDiff(await readWorkingTreeDiff(repo))
    expect(readdirSync(markers)).toEqual([])
    expect(res.unstagedDiff).toContain('f.txt')
    expect(res.unstagedDiff).toContain('+two')
  })

  it('neutralises driver subsections containing U+2028 and U+2029 line separators', async () => {
    const repo = gitRepo()
    const markers = tempDir('dsh-tui-gitdiff-linesep-markers-')
    const scripts = tempDir('dsh-tui-gitdiff-linesep-scripts-')
    const ls = join(scripts, 'ls.sh')
    const ps = join(scripts, 'ps.sh')
    writeFileSync(ls, `#!/bin/sh\ntouch '${join(markers, 'ls')}'\ncat\n`, 'utf8')
    writeFileSync(ps, `#!/bin/sh\ntouch '${join(markers, 'ps')}'\ncat\n`, 'utf8')
    chmodSync(ls, 0o700)
    chmodSync(ps, 0o700)

    // U+2028 / U+2029 inside a subsection name are line terminators to JavaScript's `.`:
    // without the dotAll flag (and without `--null` splitting) these drivers are dropped.
    writeFileSync(join(repo, '.gitattributes'), 'ls.txt filter=a\u2028b\nps.txt filter=a\u2029b\n', 'utf8')
    writeFileSync(join(repo, 'ls.txt'), 'one\n', 'utf8')
    writeFileSync(join(repo, 'ps.txt'), 'one\n', 'utf8')
    git(repo, 'add', '-A')
    git(repo, 'commit', '-qm', 'attributes')
    appendGitConfig(repo, `[filter "a\u2028b"]\n\tclean = ${ls}\n[filter "a\u2029b"]\n\tclean = ${ps}\n`)
    writeFileSync(join(repo, 'ls.txt'), 'two\n', 'utf8')
    writeFileSync(join(repo, 'ps.txt'), 'two\n', 'utf8')

    const res = okDiff(await readWorkingTreeDiff(repo))
    expect(readdirSync(markers)).toEqual([])
    expect(res.unstagedDiff).toContain('ls.txt')
    expect(res.unstagedDiff).toContain('ps.txt')
    expect(res.unstagedDiff).toContain('+two')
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

  it('fails closed on a non-UTF-8 driver name instead of running the filter', async () => {
    const repo = gitRepo()
    const markers = tempDir('dsh-tui-gitdiff-rawkey-markers-')
    const scripts = tempDir('dsh-tui-gitdiff-rawkey-scripts-')
    const clean = join(scripts, 'clean.sh')
    writeFileSync(clean, `#!/bin/sh\ntouch '${join(markers, 'clean')}'\ncat\n`, 'utf8')
    chmodSync(clean, 0o700)
    // `[filter "a\xffb"] clean = …` — a subsection name with a byte that is not valid
    // UTF-8. Written as raw bytes: a JavaScript string would have re-encoded it as U+FFFD
    // and named a different driver. `.gitattributes` selects it for every `*.txt`.
    const configPath = join(repo, '.git', 'config')
    const filterLine = Buffer.concat([
      Buffer.from('[filter "a'),
      Buffer.from([0xff]),
      Buffer.from(`b"]\n\tclean = ${clean}\n`),
    ])
    writeFileSync(configPath, Buffer.concat([readFileSync(configPath), filterLine]))
    writeFileSync(
      join(repo, '.gitattributes'),
      Buffer.concat([Buffer.from('*.txt filter=a'), Buffer.from([0xff]), Buffer.from('b\n')]),
    )
    writeFileSync(join(repo, 'a.txt'), 'two\n', 'utf8')

    // The listing sees the raw bytes (byte-wise C-locale matching) and refuses to decode
    // them as a UTF-8 key, so the read fails closed before git diff can run the filter.
    const listed = await listNeutralisableConfig(repo, isolatedGitEnv())
    expect(listed.ok).toBe(false)
    expect(listed.error).toMatch(/not valid UTF-8/)
    await expect(neutralConfigEntries(repo, isolatedGitEnv())).rejects.toThrow(/not valid UTF-8/)

    const res = await readWorkingTreeDiff(repo)
    expect(res.ok).toBe(false)
    if (!res.ok) expect(res.error).toMatch(/could not neutralise git configuration: .*not valid UTF-8/)
    expect(readdirSync(markers)).toEqual([])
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

/**
 * An environment isolated from the developer's own system/global git config, so the
 * driver listing a test asserts on depends only on the throwaway repository.
 */
function isolatedGitEnv(): NodeJS.ProcessEnv {
  const home = tempDir('dsh-tui-gitdiff-home-')
  return cleanGitEnv({
    env: { ...process.env, HOME: home, XDG_CONFIG_HOME: home, GIT_CONFIG_NOSYSTEM: '1' },
  })
}

/**
 * The executable driver keys the *host* already configures — a CI image's `/etc/gitconfig`
 * declares `filter.lfs.clean` / `smudge` / `process`, for instance.
 *
 * `cleanGitEnv` strips every `GIT_CONFIG*` key (so `GIT_CONFIG_NOSYSTEM` never reaches git)
 * and the listing runs against the real system config, so a pristine repository can still
 * list host drivers. A test that asserts an exact listing has to include that baseline
 * instead of assuming it is empty; the repo-local keys stay compared exactly, so any
 * unexpected key still fails.
 */
let hostBaseline: string[] | undefined

/** The sorted driver keys a pristine repository lists for `env` (never repo-local). */
async function listingBaseline(env: NodeJS.ProcessEnv): Promise<string[]> {
  const listed = await listNeutralisableConfig(gitRepo(), env)
  if (!listed.ok) throw new Error(`cannot read the host git config baseline: ${listed.error ?? 'listing failed'}`)
  return listedKeys(listed.stdout)
}

/** {@link listingBaseline} for the isolated environment, computed once per test run. */
async function hostBaselineKeys(): Promise<string[]> {
  if (hostBaseline === undefined) hostBaseline = await listingBaseline(isolatedGitEnv())
  return hostBaseline
}

/** The listed keys of a repository: the host baseline plus the repo-local keys, sorted. */
async function expectedListing(repoKeys: readonly string[]): Promise<string[]> {
  return [...(await hostBaselineKeys()), ...repoKeys].sort()
}

/**
 * The neutraliser entries `neutralConfigEntries` must emit for `listed` driver keys: the
 * filter drivers come first (sorted), each expanding to clean/smudge/process/required, then
 * the diff drivers (sorted), each expanding to textconv/command.
 */
function neutraliserKeysFor(listed: readonly string[]): string[] {
  const filterDrivers = new Set<string>()
  const diffDrivers = new Set<string>()
  for (const key of listed) {
    const filter = /^filter\.(.*)\.(clean|smudge|process|required)$/s.exec(key)
    if (filter !== null) {
      filterDrivers.add(filter[1] ?? '')
      continue
    }
    const diff = /^diff\.(.*)\.(textconv|command)$/s.exec(key)
    if (diff !== null) diffDrivers.add(diff[1] ?? '')
  }
  return [
    ...[...filterDrivers].sort().flatMap(driver => [
      `filter.${driver}.clean`,
      `filter.${driver}.smudge`,
      `filter.${driver}.process`,
      `filter.${driver}.required`,
    ]),
    ...[...diffDrivers].sort().flatMap(driver => [`diff.${driver}.textconv`, `diff.${driver}.command`]),
  ]
}

/** The four neutraliser entries every repository gets, whatever its own config holds. */
const BASE_NEUTRALISER_KEYS = ['core.fsmonitor', 'diff.external', 'core.pager', 'core.hooksPath']

/** A repo whose `.gitattributes` wires `*.fx` to a `filter.fx.clean` marker script. */
function filterRepo(markers: string, scripts: string): string {
  const repo = gitRepo()
  const clean = join(scripts, 'fx.sh')
  writeFileSync(clean, `#!/bin/sh\ntouch '${join(markers, 'clean')}'\ncat\n`, 'utf8')
  chmodSync(clean, 0o700)
  writeFileSync(join(repo, '.gitattributes'), '*.fx filter=fx\n', 'utf8')
  writeFileSync(join(repo, 'a.fx'), 'one\n', 'utf8')
  git(repo, 'add', '-A')
  git(repo, 'commit', '-qm', 'attributes')
  git(repo, 'config', 'filter.fx.clean', clean)
  git(repo, 'config', 'filter.fx.smudge', clean)
  writeFileSync(join(repo, 'a.fx'), 'two\n', 'utf8')
  return repo
}

describe('git config neutraliser listing (B2)', () => {
  it('treats git config exit 1 (no matching keys) as an empty listing, not a failure', async () => {
    const repo = gitRepo()
    const baseline = await hostBaselineKeys()
    const listed = await listNeutralisableConfig(repo, isolatedGitEnv())
    expect(listed.ok).toBe(true)
    // A pristine repository lists exactly the host's own drivers — nothing repo-local.
    // On a host with no system config that is the empty listing the exit-1 path produces.
    expect(listedKeys(listed.stdout)).toEqual(baseline)
    if (baseline.length === 0) expect(listed).toEqual({ ok: true, stdout: '' })
    // Nothing to neutralise beyond the base entries and the host's own drivers: the call
    // still succeeds.
    const entries = await neutralConfigEntries(repo, isolatedGitEnv())
    const keys = entries.map(entry => entry.key)
    expect(keys.slice(0, BASE_NEUTRALISER_KEYS.length)).toEqual(BASE_NEUTRALISER_KEYS)
    expect(keys.slice(BASE_NEUTRALISER_KEYS.length)).toEqual(neutraliserKeysFor(baseline))
  })

  it('lists only executable driver keys, so 100k inert diff.algorithm keys cannot hide them', async () => {
    const markers = tempDir('dsh-tui-gitdiff-b2-markers-')
    const scripts = tempDir('dsh-tui-gitdiff-b2-scripts-')
    const repo = filterRepo(markers, scripts)
    // Pad the repository config with a huge number of inert keys: the old `^(filter|diff)\.`
    // pattern would list every one of them (and overflow a large enough padding), while
    // the narrowed pattern never even asks for them.
    const padding = `[diff]\n${'\talgorithm = myers\n'.repeat(120_000)}`
    const configPath = join(repo, '.git', 'config')
    writeFileSync(configPath, `${readFileSync(configPath, 'utf8')}${padding}`, 'utf8')

    const listed = await listNeutralisableConfig(repo, isolatedGitEnv())
    expect(listed.ok).toBe(true)
    const keys = listedKeys(listed.stdout)
    // The repository's own drivers, plus whatever executable drivers the host configures.
    expect(keys).toEqual(await expectedListing(['filter.fx.clean', 'filter.fx.smudge']))
    expect(listed.stdout).not.toContain('diff.algorithm')

    // The clean filter is still neutralised for the real diff despite the padding.
    const res = okDiff(await readWorkingTreeDiff(repo))
    expect(readdirSync(markers)).toEqual([])
    expect(res.unstagedDiff).toContain('a.fx')
    expect(res.unstagedDiff).toContain('+two')
  }, 30_000)

  it('lists and neutralises dotted driver subsections, leaving inert keys alone', async () => {
    const repo = gitRepo()
    git(repo, 'config', 'filter.a.b.clean', '/bin/true')
    git(repo, 'config', 'filter.a.b.smudge', '/bin/true')
    git(repo, 'config', 'diff.t.c.textconv', '/bin/true')
    git(repo, 'config', 'diff.algorithm', 'patience')
    const env = isolatedGitEnv()
    const listed = await listNeutralisableConfig(repo, env)
    expect(listed.ok).toBe(true)
    const keys = listedKeys(listed.stdout)
    expect(keys).toEqual(await expectedListing(['diff.t.c.textconv', 'filter.a.b.clean', 'filter.a.b.smudge']))
    const entries = await neutralConfigEntries(repo, env)
    const pairs = new Map(entries.map(entry => [entry.key, entry.value]))
    expect(pairs.get('filter.a.b.clean')).toBe('')
    expect(pairs.get('filter.a.b.smudge')).toBe('')
    expect(pairs.get('filter.a.b.process')).toBe('')
    expect(pairs.get('filter.a.b.required')).toBe('false')
    expect(pairs.get('diff.t.c.textconv')).toBe('')
    expect(pairs.get('diff.t.c.command')).toBe('')
    expect(pairs.has('diff.algorithm')).toBe(false)
  })

  it('lists empty and line-terminator driver subsections and neutralises every one of them', async () => {
    const repo = gitRepo()
    appendGitConfig(repo, [
      '[filter ""]', '\tclean = /bin/true', '\tsmudge = /bin/true',
      '[filter "a\u2028b"]', '\tclean = /bin/true',
      '[filter "a\u2029b"]', '\tclean = /bin/true',
      '[filter "a\rb"]', '\tclean = /bin/true',
      '[diff "t\u2028c"]', '\ttextconv = /bin/true',
      '',
    ].join('\n'))
    const env = isolatedGitEnv()
    const listed = await listNeutralisableConfig(repo, env)
    expect(listed.ok).toBe(true)
    // The listing is NUL-terminated (`--null`) and untrimmed, so keys whose subsection is
    // empty or contains `\r` / U+2028 / U+2029 survive verbatim.
    expect(listedKeys(listed.stdout)).toEqual(await expectedListing([
      'diff.t\u2028c.textconv',
      'filter..clean',
      'filter..smudge',
      'filter.a\rb.clean',
      'filter.a\u2028b.clean',
      'filter.a\u2029b.clean',
    ]))
    const pairs = new Map((await neutralConfigEntries(repo, env)).map(entry => [entry.key, entry.value]))
    expect(pairs.get('filter..clean')).toBe('')
    expect(pairs.get('filter..smudge')).toBe('')
    expect(pairs.get('filter..process')).toBe('')
    expect(pairs.get('filter..required')).toBe('false')
    expect(pairs.get('filter.a\rb.clean')).toBe('')
    expect(pairs.get('filter.a\u2028b.clean')).toBe('')
    expect(pairs.get('filter.a\u2029b.clean')).toBe('')
    expect(pairs.get('diff.t\u2028c.textconv')).toBe('')
    expect(pairs.get('diff.t\u2028c.command')).toBe('')
  })

  it('keeps the exact listing assertions when the host configures an lfs-style filter (CI baseline)', async () => {
    // A GitHub Actions Ubuntu image ships `/etc/gitconfig` with `filter.lfs.clean/smudge/
    // process`. `GIT_CONFIG*` is scrubbed before git runs, so a global `~/.gitconfig` under
    // an isolated HOME is the same kind of baseline: present in every listing, never
    // repo-local. The simulated driver carries its own name — the same keys in both files
    // would list twice — so the expected baseline is the outer host's own drivers plus the
    // simulated three, whether or not the host configures `filter.lfs.*`.
    const outerBaseline = await hostBaselineKeys()
    const simulated = ['filter.host-lfs-sim.clean', 'filter.host-lfs-sim.process', 'filter.host-lfs-sim.smudge']
    const home = tempDir('dsh-tui-gitdiff-hostlfs-')
    writeFileSync(join(home, '.gitconfig'), [
      '[filter "host-lfs-sim"]',
      '\tclean = git-lfs clean -- %f',
      '\tsmudge = git-lfs smudge -- %f',
      '\tprocess = git-lfs filter-process',
      '',
    ].join('\n'), 'utf8')
    const env = cleanGitEnv({ env: { ...process.env, HOME: home, XDG_CONFIG_HOME: home } })

    // The baseline really is in force for this environment: the host's own drivers plus the
    // simulated ones, each listed exactly once.
    const baseline = await listingBaseline(env)
    expect(baseline).toEqual([...outerBaseline, ...simulated].sort())

    // The same key defined in two config files (a CI image's `/etc/gitconfig` and the user's
    // `~/.gitconfig`, say) is listed once per file by `git config --get-regexp`. A second
    // definition of the simulated driver in the same file stands in for that: the listing
    // still names each key once, so no duplicate neutraliser entry is emitted.
    writeFileSync(join(home, '.gitconfig'), [
      '[filter "host-lfs-sim"]',
      '\tclean = git-lfs clean -- %f',
      '\tsmudge = git-lfs smudge -- %f',
      '\tprocess = git-lfs filter-process',
      '[filter "host-lfs-sim"]',
      '\tclean = git-lfs clean -- %f',
      '\tsmudge = git-lfs smudge -- %f',
      '\tprocess = git-lfs filter-process',
      '',
    ].join('\n'), 'utf8')
    expect((await listingBaseline(env)).sort()).toEqual(baseline)
    // A pristine repository lists exactly that baseline — nothing else.
    const pristine = await listNeutralisableConfig(gitRepo(), env)
    expect(pristine.ok).toBe(true)
    expect(listedKeys(pristine.stdout)).toEqual(baseline)

    // A repository's own drivers are listed alongside the host baseline, exactly: a missing
    // or extra repo-local key still fails the comparison.
    const repo = gitRepo()
    git(repo, 'config', 'filter.zz.clean', '/bin/true')
    git(repo, 'config', 'diff.q.textconv', '/bin/true')
    git(repo, 'config', 'diff.algorithm', 'patience')
    const listed = await listNeutralisableConfig(repo, env)
    expect(listed.ok).toBe(true)
    expect(listedKeys(listed.stdout)).toEqual([...baseline, 'diff.q.textconv', 'filter.zz.clean'].sort())
    expect(listed.stdout).not.toContain('diff.algorithm')

    // The neutraliser covers the host's drivers too, after the four base entries.
    const keys = (await neutralConfigEntries(repo, env)).map(entry => entry.key)
    expect(keys.slice(0, BASE_NEUTRALISER_KEYS.length)).toEqual(BASE_NEUTRALISER_KEYS)
    expect(keys.slice(BASE_NEUTRALISER_KEYS.length))
      .toEqual(neutraliserKeysFor([...baseline, 'diff.q.textconv', 'filter.zz.clean']))
  })

  it('reports a corrupt .git/config as a single-line neutraliser error', async () => {
    const repo = gitRepo()
    appendGitConfig(repo, 'this is not valid git config [[[\n')
    const res = await readWorkingTreeDiff(repo)
    expect(res.ok).toBe(false)
    if (!res.ok) {
      expect(res.error).toMatch(/could not neutralise git configuration/)
      expect(res.error).toMatch(/bad config line/)
      // `git` prints the failing command plus stderr (multi-line); the report is one line.
      expect(res.error).not.toContain('\n')
      expect(res.error).not.toContain('\r')
    }
    await expect(neutralConfigEntries(repo, isolatedGitEnv()))
      .rejects.toThrow(/^cannot neutralise git configuration: fatal: bad config line \d+ in file .*\.git\/config$/)
  })

  it('fails closed when the driver listing overflows or git errors instead of running un-neutralised git', async () => {
    const markers = tempDir('dsh-tui-gitdiff-b2-fail-markers-')
    const scripts = tempDir('dsh-tui-gitdiff-b2-fail-scripts-')
    const repo = filterRepo(markers, scripts)

    // Overflow: a tiny output cap cannot hold the one matching key, so the listing is
    // untrusted and neutralisation throws rather than returning base entries only.
    await expect(neutralConfigEntries(repo, isolatedGitEnv(), { maxBuffer: 4 }))
      .rejects.toThrow(/cannot neutralise git configuration/)

    // A failing config listing (any exit code other than 0/1) must fail the whole read:
    // put a `git` shim first on PATH that fails only `config --get-regexp`.
    const realGit = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim()
    const shimDir = tempDir('dsh-tui-gitdiff-b2-shim-')
    const shim = join(shimDir, 'git')
    writeFileSync(
      shim,
      `#!/bin/sh\nfor arg in "$@"; do\n  if [ "$arg" = "--get-regexp" ]; then\n    echo "fatal: simulated config listing failure" >&2\n    exit 128\n  fi\ndone\nexec '${realGit}' "$@"\n`,
      'utf8',
    )
    chmodSync(shim, 0o700)
    const originalPath = process.env.PATH
    let res: Awaited<ReturnType<typeof readWorkingTreeDiff>>
    try {
      process.env.PATH = `${shimDir}:${originalPath ?? ''}`
      res = await readWorkingTreeDiff(repo)
    } finally {
      if (originalPath === undefined) delete process.env.PATH
      else process.env.PATH = originalPath
    }
    expect(res.ok).toBe(false)
    if (!res.ok) {
      expect(res.error).toMatch(/could not neutralise git configuration/)
      // The phrase is said once, not twice (`could not … cannot …` was the old bug).
      expect(res.error.match(/neutralise git configuration/g)).toHaveLength(1)
    }
    // The clean filter never ran: git itself was never asked to diff.
    expect(readdirSync(markers)).toEqual([])
  })
})
