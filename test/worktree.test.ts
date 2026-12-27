import { execFileSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, delimiter, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { extractWorktree, parseCliArgs } from '../src/cli.js'
import {
  WorktreeError,
  generateWorktreeName,
  resolveWorktree,
  validateWorktreeRef,
  validateWorktreeName,
  worktreeRepoSlug,
} from '../src/core/worktree.js'

const scratchDirs: string[] = []

function scratch(prefix = 'dsh-tui-wt-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  scratchDirs.push(dir)
  return dir
}

afterEach(() => {
  while (scratchDirs.length > 0) {
    const dir = scratchDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-C', cwd, ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim()
}

function initRepo(): { root: string; repo: string; state: string; env: NodeJS.ProcessEnv } {
  const root = scratch()
  const repo = join(root, 'repo')
  const state = join(root, 'state')
  mkdirSync(repo, { recursive: true })
  git(repo, 'init', '-q', '-b', 'main')
  writeFileSync(join(repo, 'README.md'), 'initial\n')
  git(repo, 'add', 'README.md')
  git(repo, 'commit', '-q', '-m', 'initial')
  return { root, repo, state, env: { ...process.env, XDG_STATE_HOME: state } }
}

describe('worktree name validation and generation (Piece #10)', () => {
  it('accepts concise safe names and rejects traversal, slashes, spaces and overlong names', () => {
    for (const name of ['a', 'wt-1', 'my_wt.2', 'A'.padEnd(64, 'a')]) {
      expect(validateWorktreeName(name)).toBe(name)
    }
    for (const bad of ['', ' ', '../x', 'a/b', '-bad', '.bad', 'a..b', 'a b', 'x'.repeat(65), 'bad\tname']) {
      expect(() => validateWorktreeName(bad), JSON.stringify(bad)).toThrow(WorktreeError)
    }
    expect(() => validateWorktreeName(undefined)).toThrow(WorktreeError)
    expect(() => validateWorktreeName(42)).toThrow(WorktreeError)
  })

  it('generates wt-<yyyymmdd-hhmmss>-<4hex> slugs', () => {
    expect(generateWorktreeName(new Date(Date.UTC(2025, 0, 2, 3, 4, 5)), 'ab12'))
      .toBe('wt-20250102-030405-ab12')
    const generated = generateWorktreeName()
    expect(generated).toMatch(/^wt-\d{8}-\d{6}-[0-9a-f]{4}$/)
    expect(validateWorktreeName(generated)).toBe(generated)
    expect(generateWorktreeName(new Date(), 'nothex')).toMatch(/^wt-\d{8}-\d{6}-[0-9a-f]{4}$/)
  })

  it('extracts -w/--worktree before parseArgs without stealing prompt text', () => {
    expect(extractWorktree(['-w'])).toEqual({ args: [], worktree: {} })
    expect(extractWorktree(['--worktree', 'ci'])).toEqual({ args: [], worktree: { name: 'ci' } })
    expect(extractWorktree(['--worktree=ci', 'probe'])).toEqual({ args: ['probe'], worktree: { name: 'ci' } })
    expect(extractWorktree(['-w=ci', 'probe'])).toEqual({ args: ['probe'], worktree: { name: 'ci' } })
    expect(extractWorktree(['-w', '--profile', 'flare'])).toEqual({ args: ['--profile', 'flare'], worktree: {} })
    expect(extractWorktree(['exec', '-w', 'ci', '--json', 'fix it']))
      .toEqual({ args: ['exec', '--json', 'fix it'], worktree: { name: 'ci' } })
    expect(extractWorktree(['exec', '-w', '--', 'fix', 'it']))
      .toEqual({ args: ['exec', '--', 'fix', 'it'], worktree: {} })
    expect(extractWorktree(['raw', 'explain', '-w', 'flag']))
      .toEqual({ args: ['raw', 'explain', '-w', 'flag'] })
    expect(extractWorktree(['--resume', 'abc123', '-w', 'ci']))
      .toEqual({ args: ['--resume', 'abc123'], worktree: { name: 'ci' } })
    expect(extractWorktree(['exec', '--max-turns', '2', '-w', 'ci', 'hi']))
      .toEqual({ args: ['exec', '--max-turns', '2', 'hi'], worktree: { name: 'ci' } })
  })
})

describe('resolveWorktree against real git repositories (Piece #10)', () => {
  it('rejects non-git directories and invalid explicit names cleanly', async () => {
    const { root, env } = initRepo()
    const plain = join(root, 'plain')
    mkdirSync(plain)
    await expect(resolveWorktree(plain, { name: 'ci' }, { env })).rejects.toThrow(WorktreeError)
    await expect(resolveWorktree(plain, { name: 'ci' }, { env })).rejects.toThrow(/not inside a git work tree/)
    await expect(resolveWorktree(plain, { name: 'bad/name' }, { env })).rejects.toThrow(/invalid worktree name/)
    expect(existsSync(join(root, 'state'))).toBe(false)
  })

  it('creates a worktree and branch under XDG_STATE_HOME, reuses it, and never deletes it', async () => {
    const { repo, state, env } = initRepo()
    const info = await resolveWorktree(repo, { name: 'ci-check' }, { env })
    const expectedPath = join(state, 'dsh-tui', 'worktrees', worktreeRepoSlug(repo), 'ci-check')
    expect(info).toMatchObject({
      name: 'ci-check',
      branch: 'dst/ci-check',
      reused: false,
      repoRoot: realpathSync(repo),
    })
    expect(realpathSync(info.path)).toBe(realpathSync(expectedPath))
    expect(existsSync(info.path)).toBe(true)
    expect(git(info.path, 'branch', '--show-current')).toBe('dst/ci-check')
    expect(git(info.path, 'rev-parse', '--show-toplevel')).toBe(realpathSync(info.path))

    // The worktree is a real linked checkout of the same repository.
    writeFileSync(join(info.path, 'agent-edit.txt'), 'work in progress\n')
    expect(git(repo, 'worktree', 'list', '--porcelain')).toContain(info.path)
    expect(git(repo, 'branch', '--list', 'dst/ci-check')).toContain('dst/ci-check')

    // A second invocation reuses the registered worktree and its unpublished edits.
    const again = await resolveWorktree(repo, { name: 'ci-check' }, { env })
    expect(again).toMatchObject({ path: info.path, branch: 'dst/ci-check', reused: true })
    expect(readFileSync(join(again.path, 'agent-edit.txt'), 'utf8')).toBe('work in progress\n')
    // No exit path in the wrapper deletes the directory.
    expect(existsSync(join(again.path, 'agent-edit.txt'))).toBe(true)
  })

  it('generates a unique slug when no name is given and retries a branch collision', async () => {
    const { repo, env } = initRepo()
    const now = new Date(Date.UTC(2025, 1, 3, 4, 5, 6))
    const generated = await resolveWorktree(repo, {}, { env, now, randomHex: () => 'abcd' })
    expect(generated.name).toBe('wt-20250203-040506-abcd')
    expect(generated.branch).toBe(`dst/${generated.name}`)
    expect(generated.reused).toBe(false)

    // Occupy the first generated name's branch: the wrapper retries with a fresh slug.
    const { repo: repo2, env: env2 } = initRepo()
    git(repo2, 'branch', 'dst/wt-20250203-040506-abcd')
    const retried = await resolveWorktree(repo2, {}, { env: env2, now, randomHex: () => 'abcd' })
    expect(retried.name).toMatch(/^wt-\d{8}-\d{6}-[0-9a-f]{4}$/)
    expect(retried.name).not.toBe('wt-20250203-040506-abcd')
    expect(retried.branch).toBe(`dst/${retried.name}`)
  })

  it('fails clearly on a branch collision or an unregistered existing directory without overwriting', async () => {
    const { repo, state, env } = initRepo()
    git(repo, 'branch', 'dst/taken')
    await expect(resolveWorktree(repo, { name: 'taken' }, { env }))
      .rejects.toThrow(/branch dst\/taken already exists/)
    expect(existsSync(join(state, 'dsh-tui', 'worktrees', worktreeRepoSlug(repo), 'taken'))).toBe(false)

    const existing = join(state, 'dsh-tui', 'worktrees', worktreeRepoSlug(repo), 'occupied')
    mkdirSync(existing, { recursive: true })
    writeFileSync(join(existing, 'marker.txt'), 'do not overwrite\n')
    await expect(resolveWorktree(repo, { name: 'occupied' }, { env }))
      .rejects.toThrow(/already exists but is not registered/)
    expect(readFileSync(join(existing, 'marker.txt'), 'utf8')).toBe('do not overwrite\n')
  })

  it('resolves the base repository from a subdirectory of the work tree', async () => {
    const { repo, env } = initRepo()
    const nested = join(repo, 'src', 'deep')
    mkdirSync(nested, { recursive: true })
    const info = await resolveWorktree(nested, { name: 'nested' }, { env })
    expect(info.repoRoot).toBe(realpathSync(repo))
    expect(basename(info.path)).toBe('nested')
    expect(git(info.path, 'branch', '--show-current')).toBe('dst/nested')
  })
})

describe('--worktree-ref start point (Piece #7)', () => {
  it('validates explicit refs strictly before touching git', async () => {
    for (const ref of ['main', 'v1.0.0', 'origin/feature', 'HEAD~1', '0123abcd']) {
      expect(validateWorktreeRef(ref)).toBe(ref)
    }
    for (const bad of ['', '   ', '--evil', '-bad', 'a b', 'a\0b', 'a\nb', 'tab\tref', undefined, 42]) {
      expect(() => validateWorktreeRef(bad), JSON.stringify(bad)).toThrow(WorktreeError)
    }
    const { root, env } = initRepo()
    const plain = join(root, 'plain')
    mkdirSync(plain)
    // The invalid ref is rejected before `git rev-parse` would report `not inside a work tree`.
    await expect(resolveWorktree(plain, { name: 'ci', ref: '--evil' }, { env }))
      .rejects.toThrow(/invalid worktree ref/)
    await expect(resolveWorktree(plain, { name: 'ci', ref: 'bad\0ref' }, { env }))
      .rejects.toThrow(/NUL byte is not allowed/)
    await expect(resolveWorktree(plain, { name: 'ci', ref: '' }, { env }))
      .rejects.toThrow(/worktree ref must not be empty/)
  })

  it('parses --worktree-ref with -w/--worktree through parseCliArgs', () => {
    expect(parseCliArgs(['-w', 'ci', '--worktree-ref', 'main']).worktree).toEqual({ name: 'ci', ref: 'main' })
    expect(parseCliArgs(['--worktree', 'ci', '--worktree-ref=origin/main']).worktree)
      .toEqual({ name: 'ci', ref: 'origin/main' })
    expect(parseCliArgs(['-w', '--worktree-ref', 'main']).worktree).toEqual({ ref: 'main' })
    const exec = parseCliArgs(['exec', '-w', 'ci', '--worktree-ref', 'main', 'fix', 'it'])
    expect(exec.positionals).toEqual(['exec', 'fix', 'it'])
    expect(exec.worktree).toEqual({ name: 'ci', ref: 'main' })
    expect(extractWorktree(['-w', 'ci', '--worktree-ref', 'main']))
      .toEqual({ args: ['--worktree-ref', 'main'], worktree: { name: 'ci' } })
  })

  it('creates a new worktree off a branch, tag or commit ref', async () => {
    for (const kind of ['branch', 'tag', 'commit'] as const) {
      const { repo, env } = initRepo()
      git(repo, 'checkout', '-q', '-b', 'feature')
      writeFileSync(join(repo, 'feature.txt'), 'feature work\n')
      git(repo, 'add', 'feature.txt')
      git(repo, 'commit', '-q', '-m', 'feature commit')
      const featureSha = git(repo, 'rev-parse', 'HEAD')
      git(repo, 'checkout', '-q', 'main')
      const mainSha = git(repo, 'rev-parse', 'HEAD')
      expect(featureSha).not.toBe(mainSha)
      let ref: string
      if (kind === 'branch') {
        ref = 'feature'
      } else if (kind === 'tag') {
        git(repo, 'tag', 'v-feature', featureSha)
        ref = 'v-feature'
      } else {
        ref = featureSha
      }
      const info = await resolveWorktree(repo, { name: `from-${kind}`, ref }, { env })
      expect(info).toMatchObject({ reused: false, startPoint: ref, ref })
      expect(git(info.path, 'rev-parse', 'HEAD')).toBe(featureSha)
      expect(git(info.path, 'rev-parse', 'HEAD')).not.toBe(mainSha)
      expect(git(info.path, 'branch', '--show-current')).toBe(`dst/from-${kind}`)
      expect(readFileSync(join(info.path, 'feature.txt'), 'utf8')).toBe('feature work\n')
    }

    // `startPoint` is accepted as an alias for `ref`.
    const { repo, env } = initRepo()
    git(repo, 'branch', 'feature')
    const alias = await resolveWorktree(repo, { name: 'alias', startPoint: 'feature' }, { env })
    expect(alias.startPoint).toBe('feature')
    expect(git(alias.path, 'branch', '--show-current')).toBe('dst/alias')
  })

  it('reuses an existing worktree without resetting its branch when --worktree-ref is given', async () => {
    const { repo, env } = initRepo()
    git(repo, 'checkout', '-q', '-b', 'feature')
    writeFileSync(join(repo, 'feature.txt'), 'feature\n')
    git(repo, 'add', 'feature.txt')
    git(repo, 'commit', '-q', '-m', 'feature commit')
    const featureSha = git(repo, 'rev-parse', 'HEAD')
    git(repo, 'checkout', '-q', 'main')
    const mainSha = git(repo, 'rev-parse', 'main')
    expect(featureSha).not.toBe(mainSha)

    const first = await resolveWorktree(repo, { name: 'keep', ref: 'feature' }, { env })
    expect(git(first.path, 'rev-parse', 'HEAD')).toBe(featureSha)
    writeFileSync(join(first.path, 'local.txt'), 'local edit\n')
    git(first.path, 'add', 'local.txt')
    git(first.path, 'commit', '-q', '-m', 'local commit')
    const localSha = git(first.path, 'rev-parse', 'HEAD')
    expect(localSha).not.toBe(mainSha)

    const again = await resolveWorktree(repo, { name: 'keep', ref: 'main' }, { env })
    expect(again).toMatchObject({ path: first.path, branch: 'dst/keep', reused: true, ignoredRef: 'main' })
    expect(again.startPoint).toBeUndefined()
    // The existing branch and its local commit were not reset to `main`.
    expect(git(again.path, 'rev-parse', 'HEAD')).toBe(localSha)
    expect(git(again.path, 'branch', '--show-current')).toBe('dst/keep')
    expect(readFileSync(join(again.path, 'local.txt'), 'utf8')).toBe('local edit\n')
  })

  it('refuses repo-local custom filters before worktree add while stock git-lfs stays allowed', async () => {
    const { root, repo, state, env } = initRepo()
    const marker = join(root, 'evil-smudge-ran')
    writeFileSync(join(repo, '.gitattributes'), 'payload.txt filter=evil\n')
    writeFileSync(join(repo, 'payload.txt'), 'payload\n')
    git(repo, 'add', '.gitattributes', 'payload.txt')
    git(repo, 'commit', '-q', '-m', 'attributes and payload')
    git(repo, 'config', 'filter.evil.smudge', `touch '${marker}' && cat`)

    await expect(resolveWorktree(repo, { name: 'evil-wt' }, { env })).rejects.toThrow(WorktreeError)
    await expect(resolveWorktree(repo, { name: 'evil-wt' }, { env }))
      .rejects.toThrow(/untrusted repo-local git filter \(filter\.evil\.smudge\)/)
    expect(existsSync(marker)).toBe(false)
    expect(existsSync(join(state, 'dsh-tui', 'worktrees', worktreeRepoSlug(repo), 'evil-wt'))).toBe(false)
    expect(git(repo, 'branch', '--list', 'dst/evil-wt')).toBe('')
    expect(git(repo, 'worktree', 'list', '--porcelain')).not.toContain('evil-wt')

    // Exact stock git-lfs commands (including the --skip-smudge variants) pass the same
    // guard. `required = false` lets checkout fall back to the raw blob when git-lfs is
    // absent (or the host cannot run its long-running filter-process protocol), so the test
    // succeeds identically whether or not git-lfs is installed on the host/CI runner.
    const lfs = initRepo()
    writeFileSync(join(lfs.repo, '.gitattributes'), 'payload.txt filter=lfs diff=lfs merge=lfs -text\n')
    writeFileSync(join(lfs.repo, 'payload.txt'), 'payload\n')
    git(lfs.repo, 'config', 'filter.lfs.clean', 'git-lfs clean -- %f')
    git(lfs.repo, 'config', 'filter.lfs.required', 'false')
    git(lfs.repo, 'add', '.gitattributes', 'payload.txt')
    git(lfs.repo, 'commit', '-q', '-m', 'lfs attributes and payload')
    for (const [name, smudge, process] of [
      ['lfs-wt', 'git-lfs smudge -- %f', 'git-lfs filter-process'],
      ['lfs-skip-wt', 'git-lfs smudge --skip -- %f', 'git-lfs filter-process --skip'],
    ] as const) {
      git(lfs.repo, 'config', 'filter.lfs.clean', 'git-lfs clean -- %f')
      git(lfs.repo, 'config', 'filter.lfs.smudge', smudge)
      git(lfs.repo, 'config', 'filter.lfs.process', process)
      git(lfs.repo, 'config', 'filter.lfs.required', 'false')
      const info = await resolveWorktree(lfs.repo, { name }, { env: lfs.env })
      expect(info).toMatchObject({ name, reused: false, branch: `dst/${name}` })
      expect(existsSync(info.path)).toBe(true)
      expect(git(info.path, 'branch', '--show-current')).toBe(`dst/${name}`)
    }
  })

  it('reports the failing git error instead of only the worktree progress line', async () => {
    const { root, repo, env } = initRepo()
    writeFileSync(join(repo, '.gitattributes'), 'payload.txt filter=lfs diff=lfs merge=lfs -text\n')
    writeFileSync(join(repo, 'payload.txt'), 'payload\n')
    git(repo, 'config', 'filter.lfs.clean', 'git-lfs clean -- %f')
    git(repo, 'config', 'filter.lfs.required', 'false')
    git(repo, 'add', '.gitattributes', 'payload.txt')
    git(repo, 'commit', '-q', '-m', 'lfs attributes and payload')
    git(repo, 'config', 'filter.lfs.smudge', 'git-lfs smudge -- %f')
    git(repo, 'config', 'filter.lfs.process', 'git-lfs filter-process')
    git(repo, 'config', 'filter.lfs.required', 'true')
    // A single-shot `cat` cannot speak git's long-running filter-process protocol, so
    // checkout fails after git has already printed `Preparing worktree (...)` to stderr.
    const shimDir = join(root, 'bin')
    mkdirSync(shimDir)
    writeFileSync(join(shimDir, 'git-lfs'), '#!/bin/sh\ncat\n', { encoding: 'utf8', mode: 0o755 })
    chmodSync(join(shimDir, 'git-lfs'), 0o755)
    const failingEnv = { ...env, PATH: `${shimDir}${delimiter}${env.PATH ?? ''}` }

    const failure = await resolveWorktree(repo, { name: 'broken-wt' }, { env: failingEnv })
      .then(() => undefined, (error: unknown) => error)
    expect(failure).toBeInstanceOf(WorktreeError)
    const message = (failure as Error).message
    expect(message).toMatch(/git worktree add failed/)
    expect(message).not.toContain('Preparing worktree')
    expect(message).toMatch(/filter-process|smudge filter lfs failed|filter 'lfs' failed/i)
  })
})
