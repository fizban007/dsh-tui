import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { extractWorktree } from '../src/cli.js'
import {
  WorktreeError,
  generateWorktreeName,
  resolveWorktree,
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
