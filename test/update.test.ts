import { execFileSync, spawn } from 'node:child_process'
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ciBudget } from './support/timing.js'
import {
  DEFAULT_UPDATE_REPO,
  UpdateInputError,
  acquireUpdateLock,
  releaseUpdateLock,
  compareSemver,
  defaultRunner,
  detectInstallMode,
  detectInstallModeDetail,
  displayRepoUrl,
  gitSafetyArgs,
  isGitCheckout,
  parseBaseSemver,
  parseSemver,
  pickLatestSemverTag,
  resolveGitDir,
  resolveRepoUrl,
  runUpdate,
  runsDetached,
  type UpdateRunner,
  type UpdateRunnerResult,
} from '../src/commands/update.js'

const OK: UpdateRunnerResult = { ok: true, status: 0, stdout: '', stderr: '' }

const dirs: string[] = []

function temp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  dirs.push(dir)
  return dir
}

/**
 * `DSH_TUI_UPDATE_REPO` in the host environment must never influence a test: the suite runs
 * with it cleared, and restores whatever the caller had afterwards, so
 * `DSH_TUI_UPDATE_REPO=https://example.invalid/r.git npx vitest run test/update.test.ts`
 * passes exactly like a clean environment.
 */
let inheritedUpdateRepo: string | undefined

beforeEach(() => {
  inheritedUpdateRepo = process.env.DSH_TUI_UPDATE_REPO
  delete process.env.DSH_TUI_UPDATE_REPO
})

afterEach(() => {
  if (inheritedUpdateRepo === undefined) delete process.env.DSH_TUI_UPDATE_REPO
  else process.env.DSH_TUI_UPDATE_REPO = inheritedUpdateRepo
  inheritedUpdateRepo = undefined
  vi.restoreAllMocks()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

/** One recorded command invocation. */
interface Call {
  cmd: string
  args: string[]
  cwd?: string
  env?: NodeJS.ProcessEnv
}

type Rule = [prefix: string, patch: Partial<UpdateRunnerResult>]

/**
 * A scripted runner: `key` is `<cmd> <args...>`; the first rule whose key is a prefix of the
 * call matches, and every unmatched command succeeds silently. `onCall` runs after recording
 * (so a test can materialise the clone dir it was just asked to create).
 *
 * An unmatched `npm prefix -g` answers with the prefix that makes the call's `cwd` the
 * globally installed package (`<prefix>/lib/node_modules/dsh-tui` on POSIX): a temp
 * `globalRoot()` is then detected as the npm-global install, as it is in production. Tests
 * that want an `unsupported` verdict give `npm prefix -g` an explicit rule pointing at some
 * other prefix (or a failing one).
 */
function scripted(
  rules: Rule[] = [],
  onCall?: (call: Call) => void,
): { runner: UpdateRunner; calls: Call[] } {
  const calls: Call[] = []
  const runner: UpdateRunner = (cmd, args, opts) => {
    const call: Call = {
      cmd,
      args: [...args],
      ...(opts.cwd === undefined ? {} : { cwd: opts.cwd }),
      ...(opts.env === undefined ? {} : { env: opts.env }),
    }
    calls.push(call)
    onCall?.(call)
    const key = `${cmd} ${args.join(' ')}`
    for (const [prefix, patch] of rules) {
      if (key.startsWith(prefix)) return { ...OK, ...patch }
    }
    if (key === 'npm prefix -g' && opts.cwd !== undefined) {
      return { ...OK, stdout: `${globalPrefixFor(opts.cwd)}\n` }
    }
    return { ...OK }
  }
  return { runner, calls }
}

/**
 * A runner that behaves like the scripted one EXCEPT that `npm prefix -g` points somewhere
 * else entirely, so the package root is an `unsupported` install.
 */
function scriptedUnsupported(
  rules: Rule[] = [],
  onCall?: (call: Call) => void,
): { runner: UpdateRunner; calls: Call[] } {
  const other = temp('dsh-tui-other-prefix-')
  return scripted([['npm prefix -g', { stdout: `${other}\n` }], ...rules], onCall)
}

/**
 * The npm global prefix whose installed package is `root`
 * (`<prefix>/lib/node_modules/dsh-tui` on POSIX, `<prefix>/node_modules/dsh-tui` on
 * Windows), derived from a real `globalRoot()` path.
 */
function globalPrefixFor(root: string): string {
  const real = ((): string => {
    try {
      return realpathSync(root)
    } catch {
      return root
    }
  })()
  return process.platform === 'win32' ? dirname(dirname(real)) : dirname(dirname(dirname(real)))
}

/**
 * A package root that is NOT a linked git checkout: it sits exactly where an npm global
 * install puts the package (`<prefix>/lib/node_modules/dsh-tui` on POSIX), so the install
 * probe detects `global` mode when the scripted `npm prefix -g` answers with that prefix.
 */
function globalRoot(): string {
  const prefix = temp('dsh-tui-update-prefix-')
  const root = process.platform === 'win32'
    ? join(prefix, 'node_modules', 'dsh-tui')
    : join(prefix, 'lib', 'node_modules', 'dsh-tui')
  mkdirSync(root, { recursive: true })
  return root
}

/** A package root that IS a linked git checkout (`.git` present), with a package.json. */
function checkoutRoot(version = '0.5.0'): string {
  const root = temp('dsh-tui-update-checkout-')
  mkdirSync(join(root, '.git'))
  writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'dsh-tui', version }))
  return root
}

/** The commit a checkout test starts on, and the commit it moves to. */
const HEAD_COMMIT = 'abc123def4567890abc123def4567890abc123de'
const MOVED_COMMIT = '9999888877776666555544443333222211110000'

/** Make `<root>/dist` look like a working build, so a rollback can be judged usable. */
function touchDist(root: string): void {
  mkdirSync(join(root, 'dist'), { recursive: true })
  writeFileSync(join(root, 'dist', 'cli.js'), '// built\n')
}

/**
 * A scripted checkout runner whose git state behaves like a real repository:
 * - `--version` reports Git 2.39.2 by default (2.14+ has `--no-overwrite-ignore`), overridable
 *   through `gitVersion` so the Git < 2.14 refusal can be exercised;
 * - `symbolic-ref --quiet --short HEAD` reports the branch HEAD is on (detached → fails);
 * - `rev-parse HEAD` reports the current commit and `rev-parse --verify --quiet
 *   refs/heads/<branch>` the branch tip;
 * - a merge or detached checkout moves HEAD (a no-op merge leaves it where it was); the
 *   write-time-protected rollback commands (`git checkout --detach --no-overwrite-ignore
 *   --quiet <sha>`, `git checkout --no-overwrite-ignore --quiet <branch>`, a CAS `git
 *   update-ref` against the expected tip — failing when the branch moved — and `git
 *   symbolic-ref HEAD refs/heads/<branch>`) move state exactly as git would, so the
 *   rollback's own verification reads see real state;
 * - everything else comes from the `rules` (first matching prefix wins) or succeeds.
 */
function scriptedCheckout(
  rules: Rule[] = [],
  options: {
    branch?: string | null
    head?: string
    moved?: string
    noopMerge?: boolean
    /** The `git --version` answer the scripted git reports (default: Git 2.39.2). */
    gitVersion?: string
    onCall?: (call: Call) => void
    /** Per-call response for commands no rule matches (e.g. a build that fails once). */
    respond?: (key: string, call: Call) => UpdateRunnerResult | Promise<UpdateRunnerResult> | undefined
  } = {},
): { runner: UpdateRunner; calls: Call[] } {
  const head = options.head ?? HEAD_COMMIT
  const moved = options.moved ?? MOVED_COMMIT
  const branch = options.branch === undefined ? 'main' : options.branch
  let onBranch: string | null = branch
  let branchHead = head
  let currentHead = head
  const calls: Call[] = []
  const runner: UpdateRunner = (cmd, args, opts) => {
    const call: Call = {
      cmd,
      args: [...args],
      ...(opts.cwd === undefined ? {} : { cwd: opts.cwd }),
      ...(opts.env === undefined ? {} : { env: opts.env }),
    }
    calls.push(call)
    options.onCall?.(call)
    const key = `${cmd} ${args.join(' ')}`
    let answer: UpdateRunnerResult | undefined
    for (const [prefix, patch] of rules) {
      if (key.startsWith(prefix)) {
        answer = { ...OK, ...patch }
        break
      }
    }
    if (answer === undefined && key === 'git --version') {
      answer = { ...OK, stdout: `${options.gitVersion ?? 'git version 2.39.2'}\n` }
    }
    if (answer === undefined && key === 'git symbolic-ref --quiet --short HEAD') {
      answer = onBranch === null
        ? { ok: false, status: 1, stdout: '', stderr: '' }
        : { ...OK, stdout: `${onBranch}\n` }
    }
    if (answer === undefined && key === 'git rev-parse HEAD') answer = { ...OK, stdout: `${currentHead}\n` }
    if (answer === undefined && key === 'git rev-parse --verify --quiet FETCH_HEAD^{commit}') {
      // The forward target the update resolves BEFORE moving Git (v0.6.6 G12): the fetched
      // commit this scripted update is about to land on.
      answer = { ...OK, stdout: `${moved}\n` }
    }
    if (answer === undefined && key === 'git worktree list --porcelain') {
      // One worktree stanza for this checkout (its own branch, or detached): no OTHER
      // worktree occupies the branch unless a rule overrides this answer (v0.6.5 N10).
      const worktreePath = opts.cwd ?? ''
      answer = { ...OK, stdout: `worktree ${worktreePath}\nHEAD ${currentHead}\n${onBranch === null ? 'detached' : `branch refs/heads/${onBranch}`}\n\n` }
    }
    if (answer === undefined && key.startsWith('git rev-parse --verify --quiet refs/heads/')) {
      answer = { ...OK, stdout: `${branchHead}\n` }
    }
    if (answer === undefined && cmd === 'git' && args[0] === 'update-ref') {
      // The rollback's CAS branch move: `git update-ref -m <msg> refs/heads/<branch> <new>
      // <expected>`. It lands only while the branch tip is still the expected commit.
      const positional = args.slice(args.indexOf('-m') >= 0 ? args.indexOf('-m') + 2 : 1)
      const ref = positional[0] ?? ''
      const expected = positional[2]
      const name = ref.replace(/^refs\/heads\//, '')
      answer = name === branch && branch !== null && expected !== undefined && branchHead !== expected
        ? { ok: false, status: 1, stdout: '', stderr: 'fatal: cannot lock ref' }
        : { ...OK }
    }
    if (answer === undefined) answer = options.respond?.(key, call)
    if (answer === undefined) answer = { ...OK }
    // Model the git state changes of the commands the update and its rollback run.
    // (A `respond` hook may answer asynchronously; its state changes are modelled by the
    // hook itself — the default table below only covers synchronous answers.)
    if (!(answer instanceof Promise) && answer.ok) {
      if (key === 'git merge --ff-only --no-overwrite-ignore FETCH_HEAD' && !options.noopMerge && onBranch !== null) {
        branchHead = moved
        currentHead = moved
      } else if (key === 'git checkout --detach --no-overwrite-ignore FETCH_HEAD' && !options.noopMerge) {
        currentHead = moved
        onBranch = null
      } else if (key.startsWith('git checkout --quiet ')) {
        const name = key.slice('git checkout --quiet '.length).trim()
        onBranch = name
        currentHead = name === branch ? branchHead : head
      } else if (key.startsWith('git checkout --detach --quiet ')) {
        currentHead = key.slice('git checkout --detach --quiet '.length).trim()
        onBranch = null
      } else if (key.startsWith('git checkout --detach --no-overwrite-ignore --quiet ')) {
        currentHead = key.slice('git checkout --detach --no-overwrite-ignore --quiet '.length).trim()
        onBranch = null
      } else if (key.startsWith('git checkout --no-overwrite-ignore --quiet ')) {
        const name = key.slice('git checkout --no-overwrite-ignore --quiet '.length).trim()
        onBranch = name
        currentHead = name === branch ? branchHead : head
      } else if (key.startsWith('git update-ref -m dst update rollback revert refs/heads/')) {
        const rest = key.slice('git update-ref -m dst update rollback revert refs/heads/'.length).split(' ')
        const restored = rest[1]
        if (restored !== undefined && restored.length > 0) branchHead = restored
      } else if (key.startsWith('git update-ref -m dst update rollback refs/heads/')) {
        const rest = key.slice('git update-ref -m dst update rollback refs/heads/'.length).split(' ')
        const target = rest[1]
        if (target !== undefined && target.length > 0) branchHead = target
      } else if (key.startsWith('git symbolic-ref HEAD refs/heads/')) {
        onBranch = key.slice('git symbolic-ref HEAD refs/heads/'.length).trim()
      } else if (key.startsWith('git reset --keep ')) {
        const target = key.slice('git reset --keep '.length).trim()
        currentHead = target
        if (onBranch !== null) branchHead = target
      }
    }
    return answer
  }
  return { runner, calls }
}

function lsRemoteOutput(...tags: string[]): string {
  return tags.map((tag, index) => `${String(index + 1).padStart(40, '0')}\trefs/tags/${tag}`).join('\n') + '\n'
}

function collect(): { lines: string[]; errors: string[]; stdout: (line: string) => void; stderr: (line: string) => void } {
  const lines: string[] = []
  const errors: string[] = []
  return { lines, errors, stdout: line => { lines.push(line) }, stderr: line => { errors.push(line) } }
}

function callKey(call: Call): string {
  return `${call.cmd} ${call.args.join(' ')}`
}

/**
 * The rollback probe for the paths it would add from the previous commit (re-audit H06):
 * the rollback checks them against the working tree for untracked or ignored collisions
 * that `git status --untracked-files=no` cannot see.
 */
const ROLLBACK_INCOMING_PATHS = `git diff-tree -r --no-renames --name-only --diff-filter=A -z ${MOVED_COMMIT} ${HEAD_COMMIT}`

/**
 * The forward incoming-path probe (Round-3 R07): the paths the move from HEAD to the fetched
 * commit adds, checked against the working tree before any revision moves — the same guard
 * the rollback runs, so an ignored or untracked file the incoming release tracks is refused
 * instead of overwritten.
 */
const UPDATE_INCOMING_PATHS = `git diff-tree -r --no-renames --name-only --diff-filter=A -z ${HEAD_COMMIT} FETCH_HEAD`

/**
 * The git capability probe for `--no-overwrite-ignore` (Round-3 R07, v0.6.4 H15). The
 * scripted git answers Git 2.39.2 by default, so every rollback path is write-time protected;
 * a test exercises the Git < 2.14 refusal by passing `gitVersion: 'git version 2.13.7'`.
 */
const GIT_VERSION = 'git --version'

/**
 * The calls a write-time-protected branch rollback makes once the rollback's manifest diff
 * has run (v0.6.4 H15, v0.6.5 N10/N26/N27, v0.6.6 L03): the capability probe, step A's
 * detached checkout at the target, the occupancy check before and after the CAS
 * `git update-ref`, the branch-tip re-read before re-attaching, the protected `git checkout
 * --no-overwrite-ignore <branch>` re-attach (never `git symbolic-ref`), the rollback's own
 * post-move verification (HEAD, branch AND the live branch tip, so every present-tense
 * claim comes from one observation), the live settle read, and the updater's final read.
 */
function rollbackBranchMoveCalls(
  branch = 'main',
  target = HEAD_COMMIT,
  previous = MOVED_COMMIT,
): string[] {
  return [
    GIT_VERSION,
    `git checkout --detach --no-overwrite-ignore --quiet ${target}`,
    'git worktree list --porcelain',
    `git update-ref -m dst update rollback refs/heads/${branch} ${target} ${previous}`,
    'git worktree list --porcelain',
    `git rev-parse --verify --quiet refs/heads/${branch}`,
    `git checkout --no-overwrite-ignore --quiet ${branch}`,
    'git rev-parse HEAD',
    'git symbolic-ref --quiet --short HEAD',
    `git rev-parse --verify --quiet refs/heads/${branch}`,
    'git rev-parse HEAD',
    'git symbolic-ref --quiet --short HEAD',
    `git rev-parse --verify --quiet refs/heads/${branch}`,
    'git rev-parse HEAD',
    'git symbolic-ref --quiet --short HEAD',
  ]
}

/**
 * The calls a rollback makes when the branch never moved (a detached tag/ref update) and
 * the rollback re-attaches `HEAD` to it with one write-time-protected checkout (v0.6.5 N08,
 * N10): the capability probe, the live branch-tip read, the occupancy check, the protected
 * re-attach, the rollback's settle read and the updater's final read.
 */
function rollbackReattachCalls(branch = 'main'): string[] {
  return [
    GIT_VERSION,
    `git rev-parse --verify --quiet refs/heads/${branch}`,
    'git worktree list --porcelain',
    `git checkout --no-overwrite-ignore --quiet ${branch}`,
    'git rev-parse HEAD',
    'git symbolic-ref --quiet --short HEAD',
    `git rev-parse --verify --quiet refs/heads/${branch}`,
    'git rev-parse HEAD',
    'git symbolic-ref --quiet --short HEAD',
  ]
}

describe('semver and remote helpers', () => {
  it('parses stable v?X.Y.Z only', () => {
    expect(parseSemver('v0.4.0')).toEqual([0, 4, 0])
    expect(parseSemver('0.10.0')).toEqual([0, 10, 0])
    expect(parseSemver('  1.2.3  ')).toEqual([1, 2, 3])
    for (const bad of ['', 'latest', 'v0.4', '0.4', '0.4.0-rc.1', 'v0.4.0+build', '1.2.3.4', 'v-1.0.0', 'v1.2.x']) {
      expect(parseSemver(bad), bad).toBeUndefined()
    }
  })

  it('compares major, minor then patch', () => {
    expect(compareSemver([0, 9, 9], [0, 10, 0])).toBeLessThan(0)
    expect(compareSemver([0, 10, 0], [0, 9, 9])).toBeGreaterThan(0)
    expect(compareSemver([2, 0, 0], [1, 9, 9])).toBeGreaterThan(0)
    expect(compareSemver([0, 4, 0], [0, 4, 0])).toBe(0)
    expect(compareSemver([0, 4, 1], [0, 4, 0])).toBeGreaterThan(0)
  })

  it('picks the highest stable semver tag and ignores pre-releases and non-tags', () => {
    expect(pickLatestSemverTag(lsRemoteOutput('v0.2.1', 'v0.3.2', 'v0.4.0', 'v0.10.0'))).toEqual({
      tag: 'v0.10.0', version: '0.10.0',
    })
    const withNoise = [
      '1111111111111111111111111111111111111111\trefs/tags/v0.2.1',
      '2222222222222222222222222222222222222222\trefs/tags/v0.11.0-rc.1',
      '3333333333333333333333333333333333333333\trefs/heads/v9.9.9',
      '4444444444444444444444444444444444444444\trefs/tags/nightly',
      '5555555555555555555555555555555555555555\trefs/tags/v0.4.0',
      '',
    ].join('\n')
    expect(pickLatestSemverTag(withNoise)).toEqual({ tag: 'v0.4.0', version: '0.4.0' })
    expect(pickLatestSemverTag('')).toBeUndefined()
    expect(pickLatestSemverTag('1111\trefs/tags/nightly\n')).toBeUndefined()
    expect(pickLatestSemverTag('1111\trefs/tags/1.2.3\n')).toEqual({ tag: '1.2.3', version: '1.2.3' })
  })

  it('resolves the repository URL: --repo > DSH_TUI_UPDATE_REPO > package.json > default', () => {
    const empty = globalRoot()
    const withRepo = temp('dsh-tui-update-pkg-')
    writeFileSync(join(withRepo, 'package.json'), JSON.stringify({ repository: { type: 'git', url: 'git@example.com:pkg/repo.git' } }))
    const withString = temp('dsh-tui-update-pkg-')
    writeFileSync(join(withString, 'package.json'), JSON.stringify({ repository: 'git@example.com:string/repo.git' }))

    expect(resolveRepoUrl({ packageRoot: empty, env: {} })).toBe(DEFAULT_UPDATE_REPO)
    expect(resolveRepoUrl({ packageRoot: withRepo, env: {} })).toBe('git@example.com:pkg/repo.git')
    expect(resolveRepoUrl({ packageRoot: withString, env: {} })).toBe('git@example.com:string/repo.git')
    expect(resolveRepoUrl({
      packageRoot: withRepo,
      env: { DSH_TUI_UPDATE_REPO: 'git@example.com:env/repo.git' },
    })).toBe('git@example.com:env/repo.git')
    expect(resolveRepoUrl({
      repo: 'git@example.com:flag/repo.git',
      packageRoot: withRepo,
      env: { DSH_TUI_UPDATE_REPO: 'git@example.com:env/repo.git' },
    })).toBe('git@example.com:flag/repo.git')
    // Blank values fall through to the next candidate.
    expect(resolveRepoUrl({ repo: '   ', packageRoot: withRepo, env: { DSH_TUI_UPDATE_REPO: '  ' } }))
      .toBe('git@example.com:pkg/repo.git')
    // The default is an https clone URL: a default update needs no ssh key or agent.
    expect(DEFAULT_UPDATE_REPO).toBe('https://github.com/fizban007/dsh-tui.git')
    expect(DEFAULT_UPDATE_REPO.startsWith('https://')).toBe(true)
  })

  it('rejects credentialed or flag-like repository URLs without echoing the secret', () => {
    const empty = globalRoot()
    for (const repo of [
      'https://operator:pw-marker-999@example.com/repo.git',
      'http://user:pw-marker-999@example.com/',
    ]) {
      let caught: unknown
      try {
        resolveRepoUrl({ repo, packageRoot: empty, env: {} })
      } catch (error) {
        caught = error
      }
      expect(caught).toBeInstanceOf(UpdateInputError)
      const message = (caught as Error).message
      expect(message).toContain('must not embed credentials')
      expect(message).not.toContain('pw-marker-999')
      expect(message).not.toContain(repo)
    }
    // The same check applies to the env-provided URL.
    expect(() => resolveRepoUrl({
      packageRoot: empty,
      env: { DSH_TUI_UPDATE_REPO: 'https://u:pw-marker-999@example.com/repo.git' },
    })).toThrow(UpdateInputError)
    expect(() => resolveRepoUrl({ repo: '-evil', packageRoot: empty, env: {} })).toThrow(UpdateInputError)
    expect(() => resolveRepoUrl({ repo: '-evil', packageRoot: empty, env: {} }))
      .toThrow('must not start with "-"')
  })

  it('detects a linked git checkout by its .git entry', () => {
    expect(isGitCheckout(checkoutRoot())).toBe(true)
    expect(isGitCheckout(globalRoot())).toBe(false)
  })
})

describe('runUpdate: input validation', () => {
  it('exits 2 for a flag-like or blank --ref without running anything', async () => {
    const root = globalRoot()
    const { runner, calls } = scripted()
    const io = collect()
    expect(await runUpdate({ packageRoot: root, ref: '-foo', runner, stdout: io.stdout, stderr: io.stderr })).toBe(2)
    expect(io.errors).toEqual(['--ref must not start with "-"'])
    expect(calls).toHaveLength(0)

    const blank = collect()
    expect(await runUpdate({ packageRoot: root, ref: '   ', runner, stdout: blank.stdout, stderr: blank.stderr })).toBe(2)
    expect(blank.errors).toEqual(['--ref needs a value: dst update --ref <tag|branch>'])
    expect(calls).toHaveLength(0)
  })

  it('exits 2 for a credentialed --repo and never echoes the password', async () => {
    const root = globalRoot()
    const { runner, calls } = scripted()
    const io = collect()
    const code = await runUpdate({
      packageRoot: root,
      repo: 'https://operator:pw-marker-999@example.com/repo.git',
      runner,
      stdout: io.stdout,
      stderr: io.stderr,
    })
    expect(code).toBe(2)
    const printed = io.errors.join('\n')
    expect(printed).toContain('must not embed credentials')
    expect(printed).not.toContain('pw-marker-999')
    expect(calls).toHaveLength(0)
  })
})

describe('runUpdate: --check', () => {
  it('reports an available update in plain and JSON form without changing anything', async () => {
    const root = globalRoot()
    const { runner, calls } = scripted([
      ['git ls-remote', { stdout: lsRemoteOutput('v0.3.2', 'v0.4.0') }],
    ])
    const plain = collect()
    expect(await runUpdate({
      packageRoot: root, currentVersion: '0.3.2', check: true, runner, stdout: plain.stdout, stderr: plain.stderr,
    })).toBe(0)
    expect(plain.errors).toEqual([])
    expect(plain.lines).toEqual(['dst 0.3.2 -> 0.4.0 available (run `dst update`)'])
    // Only the install-mode probe and the tag listing ran: nothing was cloned, installed or built.
    expect(calls.map(callKey)).toEqual([
      'npm prefix -g',
      `git ls-remote --tags --refs ${DEFAULT_UPDATE_REPO}`,
    ])

    const json = collect()
    expect(await runUpdate({
      packageRoot: root, currentVersion: '0.3.2', check: true, json: true, runner, stdout: json.stdout, stderr: json.stderr,
    })).toBe(0)
    expect(JSON.parse(json.lines.join('\n'))).toEqual({
      mode: 'global',
      currentVersion: '0.3.2',
      targetRef: 'v0.4.0',
      targetVersion: '0.4.0',
      upToDate: false,
      repoUrl: DEFAULT_UPDATE_REPO,
    })
  })

  it('reports already up to date in plain and JSON form', async () => {
    const root = checkoutRoot()
    const { runner, calls } = scripted([
      ['git ls-remote', { stdout: lsRemoteOutput('v0.3.2', 'v0.4.0') }],
    ])
    const plain = collect()
    expect(await runUpdate({
      packageRoot: root, currentVersion: '0.4.0', check: true, runner, stdout: plain.stdout, stderr: plain.stderr,
    })).toBe(0)
    expect(plain.lines).toEqual(['dst 0.4.0 is up to date'])

    const json = collect()
    expect(await runUpdate({
      packageRoot: root, currentVersion: '0.4.0', check: true, json: true, runner, stdout: json.stdout, stderr: json.stderr,
    })).toBe(0)
    expect(JSON.parse(json.lines.join('\n'))).toEqual({
      mode: 'checkout',
      currentVersion: '0.4.0',
      targetRef: 'v0.4.0',
      targetVersion: '0.4.0',
      upToDate: true,
      repoUrl: DEFAULT_UPDATE_REPO,
    })
    expect(calls).toHaveLength(2)
  })

  it('tracks main when the remote has no stable tags yet', async () => {
    const root = globalRoot()
    const { runner } = scripted([['git ls-remote', { stdout: lsRemoteOutput('nightly') }]])
    const io = collect()
    expect(await runUpdate({
      packageRoot: root, currentVersion: '0.4.0', check: true, json: true, runner, stdout: io.stdout, stderr: io.stderr,
    })).toBe(0)
    expect(JSON.parse(io.lines.join('\n'))).toEqual({
      mode: 'global',
      currentVersion: '0.4.0',
      targetRef: 'main',
      upToDate: false,
      repoUrl: DEFAULT_UPDATE_REPO,
    })
  })

  it('surfaces a failing git ls-remote as exit 1', async () => {
    const root = globalRoot()
    const { runner } = scripted([['git ls-remote', { ok: false, status: 128, stderr: 'Could not resolve host' }]])
    const io = collect()
    expect(await runUpdate({
      packageRoot: root, currentVersion: '0.3.2', check: true, runner, stdout: io.stdout, stderr: io.stderr,
    })).toBe(1)
    expect(io.errors.join('\n')).toContain('update failed: git ls-remote')
    expect(io.errors.join('\n')).toContain('Could not resolve host')
  })
})

describe('runUpdate: already up to date', () => {
  it('short-circuits without cloning, unless --force or --ref is given', async () => {
    const root = globalRoot()
    const { runner, calls } = scripted(
      [
        ['git ls-remote', { stdout: lsRemoteOutput('v0.4.0') }],
        ['npm pack', { stdout: 'dsh-tui-0.4.0.tgz\n' }],
      ],
      call => {
        if (call.cmd === 'git' && call.args[0] === 'clone') {
          const cloneDir = call.args.at(-1) ?? ''
          mkdirSync(cloneDir, { recursive: true })
          writeFileSync(join(cloneDir, 'package.json'), JSON.stringify({ name: 'dsh-tui' }))
        }
      },
    )
    const io = collect()
    expect(await runUpdate({
      packageRoot: root, currentVersion: '0.4.0', runner, stdout: io.stdout, stderr: io.stderr,
    })).toBe(0)
    expect(io.lines).toEqual(['dst 0.4.0 is up to date'])
    // The install mode is probed (`npm prefix -g`) before any network call; nothing was cloned.
    expect(calls.map(callKey)).toEqual([
      'npm prefix -g',
      `git ls-remote --tags --refs ${DEFAULT_UPDATE_REPO}`,
    ])

    // `--force` updates anyway even though the versions match.
    const forced = collect()
    expect(await runUpdate({
      packageRoot: root, currentVersion: '0.4.0', force: true, runner, stdout: forced.stdout, stderr: forced.stderr,
    })).toBe(0)
    expect(calls.some(call => call.cmd === 'git' && call.args[0] === 'clone')).toBe(true)
    expect(forced.lines[0]).toBe('Updated dst: 0.4.0 -> 0.4.0')
  })
})

describe('runUpdate: global npm install mode', () => {
  const USER_ENV: NodeJS.ProcessEnv = {
    PATH: '/usr/bin',
    NPM_CONFIG_PREFIX: '/usr/local/npm-global',
    npm_config_prefix: '/usr/local/npm-global',
  }

  it('clones, installs, builds and packs in a temp dir, then installs the tarball globally', async () => {
    const root = globalRoot()
    let cloneDir = ''
    let tempDir = ''
    const { runner, calls } = scripted(
      [
        ['git ls-remote', { stdout: lsRemoteOutput('v0.3.2', 'v0.4.0') }],
        ['npm pack', { stdout: 'dsh-tui-0.4.0.tgz\n' }],
      ],
      call => {
        if (call.cmd === 'git' && call.args[0] === 'clone') {
          cloneDir = call.args.at(-1) ?? ''
          tempDir = join(cloneDir, '..')
          mkdirSync(cloneDir, { recursive: true })
          writeFileSync(join(cloneDir, 'package.json'), JSON.stringify({ name: 'dsh-tui', version: '0.4.1' }))
        }
      },
    )
    const io = collect()
    const code = await runUpdate({
      packageRoot: root, currentVersion: '0.3.2', env: USER_ENV, runner, stdout: io.stdout, stderr: io.stderr,
    })
    expect(code).toBe(0)
    expect(io.errors).toEqual([])
    expect(cloneDir.length).toBeGreaterThan(0)

    // Exact command sequence, in order.
    expect(calls.map(callKey)).toEqual([
      'npm prefix -g',
      `git ls-remote --tags --refs ${DEFAULT_UPDATE_REPO}`,
      `git clone --depth 1 --branch v0.4.0 -- ${DEFAULT_UPDATE_REPO} ${cloneDir}`,
      `npm install --include=dev --prefix ${cloneDir}`,
      'npm run build',
      'npm pack --ignore-scripts',
      `npm install -g --ignore-scripts ${join(cloneDir, 'dsh-tui-0.4.0.tgz')}`,
    ])
    const [, , clone, localInstall, build, pack, globalInstall] = calls
    // The clone creates the temp dir; the local steps run inside it.
    expect(clone?.cwd).toBeDefined()
    expect(localInstall?.cwd).toBe(cloneDir)
    expect(localInstall?.args).toEqual(['install', '--include=dev', '--prefix', cloneDir])
    expect(build?.cwd).toBe(cloneDir)
    expect(pack?.cwd).toBe(cloneDir)

    // Every local step has the npm prefix variables stripped so devDependencies land locally.
    for (const call of [localInstall, build, pack]) {
      expect(call?.env?.NPM_CONFIG_PREFIX).toBeUndefined()
      expect(call?.env?.npm_config_prefix).toBeUndefined()
      expect(call?.env?.PATH).toBe('/usr/bin')
    }
    // The global install keeps the user's own environment so it lands in their prefix.
    expect(globalInstall?.cwd).toBe(cloneDir)
    expect(globalInstall?.env?.NPM_CONFIG_PREFIX).toBe('/usr/local/npm-global')
    expect(globalInstall?.env?.npm_config_prefix).toBe('/usr/local/npm-global')

    // The new version comes from the clone's package.json.
    expect(io.lines).toEqual([
      'Updated dst: 0.3.2 -> 0.4.1',
      'Restart any running dst session to use the new version.',
    ])
    // The temp clone and its directory are gone afterwards.
    expect(tempDir.length).toBeGreaterThan(0)
    expect(existsSync(cloneDir)).toBe(false)
    expect(existsSync(tempDir)).toBe(false)
  })

  it('prints a JSON report when --json is given and falls back to the tag version when the clone version is missing', async () => {
    const root = globalRoot()
    const { runner } = scripted(
      [
        ['git ls-remote', { stdout: lsRemoteOutput('v0.4.0') }],
        ['npm pack', { stdout: 'dsh-tui-0.4.0.tgz\n' }],
      ],
      call => {
        if (call.cmd === 'git' && call.args[0] === 'clone') {
          const cloneDir = call.args.at(-1) ?? ''
          mkdirSync(cloneDir, { recursive: true })
          // The name must be dsh-tui (checked before packing); the version is absent, so the
          // report falls back to the tag version.
          writeFileSync(join(cloneDir, 'package.json'), JSON.stringify({ name: 'dsh-tui' }))
        }
      },
    )
    const io = collect()
    expect(await runUpdate({
      packageRoot: root,
      currentVersion: '0.3.2',
      json: true,
      repo: 'git@example.com:fork/dsh-tui.git',
      runner,
      stdout: io.stdout,
      stderr: io.stderr,
    })).toBe(0)
    expect(JSON.parse(io.lines.join('\n'))).toEqual({
      ok: true,
      mode: 'global',
      previousVersion: '0.3.2',
      version: '0.4.0',
      ref: 'v0.4.0',
      repoUrl: 'git@example.com:fork/dsh-tui.git',
      warning: 'using a non-default repository: git@example.com:fork/dsh-tui.git',
    })
    // The warning lives in the JSON report, never on stderr.
    expect(io.errors).toEqual([])
  })

  it('fails instead of falling back to an unfrozen pnpm install when the frozen install fails', async () => {
    const root = globalRoot()
    let cloneDir = ''
    const { runner, calls } = scripted(
      [
        ['git ls-remote', { stdout: lsRemoteOutput('v0.4.0') }],
        ['pnpm --version', { stdout: '10.0.0\n' }],
        ['pnpm install --frozen-lockfile', { ok: false, status: 1, stderr: 'lockfile out of date' }],
        ['npm pack', { stdout: 'dsh-tui-0.4.0.tgz\n' }],
      ],
      call => {
        if (call.cmd === 'git' && call.args[0] === 'clone') {
          cloneDir = call.args.at(-1) ?? ''
          mkdirSync(cloneDir, { recursive: true })
          writeFileSync(join(cloneDir, 'package.json'), JSON.stringify({ name: 'dsh-tui', version: '0.4.1' }))
          writeFileSync(join(cloneDir, 'pnpm-lock.yaml'), "lockfileVersion: '9.0'\n")
        }
      },
    )
    const io = collect()
    expect(await runUpdate({
      packageRoot: root, currentVersion: '0.3.2', env: {}, runner, stdout: io.stdout, stderr: io.stderr,
    })).toBe(1)
    expect(calls.map(callKey)).toEqual([
      'npm prefix -g',
      `git ls-remote --tags --refs ${DEFAULT_UPDATE_REPO}`,
      `git clone --depth 1 --branch v0.4.0 -- ${DEFAULT_UPDATE_REPO} ${cloneDir}`,
      'pnpm --version',
      'pnpm install --frozen-lockfile',
    ])
    expect(io.errors).toEqual(['update failed: pnpm install --frozen-lockfile failed: lockfile out of date'])
    // No unfrozen `pnpm install`, no build, no global install: the run stops at the failure.
    expect(calls.some(call => callKey(call) === 'pnpm install')).toBe(false)
    expect(calls.some(call => call.cmd === 'npm' && call.args[0] === 'install' && !call.args.includes('-g'))).toBe(false)
  })

  it('cleans up the temp clone when a step fails mid-way', async () => {
    const root = globalRoot()
    let cloneDir = ''
    let tempDir = ''
    const { runner, calls } = scripted(
      [
        ['git ls-remote', { stdout: lsRemoteOutput('v0.4.0') }],
        ['npm run build', { ok: false, status: 1, stderr: 'tsc failed' }],
      ],
      call => {
        if (call.cmd === 'git' && call.args[0] === 'clone') {
          cloneDir = call.args.at(-1) ?? ''
          tempDir = join(cloneDir, '..')
          mkdirSync(cloneDir, { recursive: true })
          writeFileSync(join(cloneDir, 'package.json'), JSON.stringify({ name: 'dsh-tui', version: '0.4.1' }))
        }
      },
    )
    const io = collect()
    expect(await runUpdate({
      packageRoot: root, currentVersion: '0.3.2', env: {}, runner, stdout: io.stdout, stderr: io.stderr,
    })).toBe(1)
    expect(io.errors).toEqual(['update failed: npm run build failed: tsc failed'])
    expect(io.lines).toEqual([])
    // The build failure stops the flow before packing or installing globally.
    expect(calls.some(call => call.cmd === 'npm' && call.args[0] === 'pack')).toBe(false)
    expect(calls.some(call => call.cmd === 'npm' && call.args[0] === 'install' && call.args.includes('-g'))).toBe(false)
    expect(tempDir.length).toBeGreaterThan(0)
    expect(existsSync(cloneDir)).toBe(false)
    expect(existsSync(tempDir)).toBe(false)
  })

  it('clones an explicit --ref without listing tags, and reports a failed clone', async () => {
    const root = globalRoot()
    const ok = scripted(
      [['npm pack', { stdout: 'dsh-tui-0.4.0.tgz\n' }]],
      call => {
        if (call.cmd === 'git' && call.args[0] === 'clone') {
          const cloneDir = call.args.at(-1) ?? ''
          mkdirSync(cloneDir, { recursive: true })
          writeFileSync(join(cloneDir, 'package.json'), JSON.stringify({ name: 'dsh-tui', version: '0.4.0' }))
        }
      },
    )
    const io = collect()
    expect(await runUpdate({
      packageRoot: root, currentVersion: '0.4.0', ref: 'v0.4.0', env: {}, runner: ok.runner, stdout: io.stdout, stderr: io.stderr,
    })).toBe(0)
    expect(ok.calls.some(call => call.cmd === 'git' && call.args[0] === 'ls-remote')).toBe(false)
    const cloneCall = ok.calls.find(call => call.cmd === 'git' && call.args[0] === 'clone')
    expect(cloneCall?.args.slice(0, 6)).toEqual(['clone', '--depth', '1', '--branch', 'v0.4.0', '--'])

    const failing = scripted([
      ['git clone', { ok: false, status: 128, stderr: 'fatal: Remote branch nope not found' }],
    ])
    const bad = collect()
    expect(await runUpdate({
      packageRoot: root, currentVersion: '0.4.0', ref: 'nope', env: {}, runner: failing.runner, stdout: bad.stdout, stderr: bad.stderr,
    })).toBe(1)
    expect(bad.errors[0]).toContain('update failed: git clone nope failed:')
    expect(bad.errors[0]).toContain('Remote branch nope not found')
  })
})

describe('runUpdate: linked git checkout mode', () => {
  const CHECKOUT_PREFIX = [
    'git status --porcelain',
    'git symbolic-ref --quiet --short HEAD',
    'git rev-parse HEAD',
  ]

  it('refuses a dirty working tree without fetching or building', async () => {
    const root = checkoutRoot()
    const { runner, calls } = scripted([
      ['git ls-remote', { stdout: lsRemoteOutput('v0.5.0') }],
      ['git status', { stdout: ' M src/cli.ts\n?? scratch.txt\n' }],
    ])
    const io = collect()
    expect(await runUpdate({
      packageRoot: root, currentVersion: '0.4.0', env: {}, runner, stdout: io.stdout, stderr: io.stderr,
    })).toBe(1)
    expect(io.errors).toEqual(['working tree has uncommitted changes; commit or stash them before updating'])
    expect(calls.map(callKey)).toEqual([
      `git ls-remote --tags --refs ${DEFAULT_UPDATE_REPO}`,
      'git status --porcelain',
    ])
  })

  it('fetches the exact release tag from the resolved repo and fast-forwards main to it, then installs and builds in place', async () => {
    const root = checkoutRoot('0.5.0')
    const env: NodeJS.ProcessEnv = { PATH: '/usr/bin', NPM_CONFIG_PREFIX: '/usr/local/npm-global' }
    const { runner, calls } = scriptedCheckout([
      ['git ls-remote', { stdout: lsRemoteOutput('v0.5.0') }],
    ])
    const io = collect()
    expect(await runUpdate({
      packageRoot: root, currentVersion: '0.4.0', env, runner, stdout: io.stdout, stderr: io.stderr,
    })).toBe(0)
    expect(io.errors).toEqual([])
    expect(io.lines).toEqual(['Updated dst (checkout): 0.4.0 -> 0.5.0'])
    expect(calls.map(callKey)).toEqual([
      `git ls-remote --tags --refs ${DEFAULT_UPDATE_REPO}`,
      ...CHECKOUT_PREFIX,
      // Fetched from the resolved repo (never a hardcoded `origin`) for the exact tag that
      // `"ref"` reports, then `main` is fast-forwarded to FETCH_HEAD.
      `git fetch --no-tags -- ${DEFAULT_UPDATE_REPO} v0.5.0`,
      UPDATE_INCOMING_PATHS,
      GIT_VERSION,
      'git rev-parse --verify --quiet FETCH_HEAD^{commit}',
      'git merge --ff-only --no-overwrite-ignore FETCH_HEAD',
      // Where HEAD ended up: `main` moved to the release commit.
      'git rev-parse HEAD',
      `npm install --include=dev --prefix ${root} --no-package-lock`,
      'npm run build',
    ])
    for (const call of calls.slice(1)) expect(call.cwd).toBe(root)
    // The local install and build never see a global npm prefix (the list above is
    // ls-remote, the three checkout probes, fetch, the R07 incoming-path probe, the git
    // capability probe, the FETCH_HEAD^{commit} probe (v0.6.6 G12), merge and the post-move
    // rev-parse before the local install).
    for (const call of calls.slice(10)) {
      expect(call.env?.NPM_CONFIG_PREFIX).toBeUndefined()
      expect(call.env?.PATH).toBe('/usr/bin')
    }
  })

  it('reports JSON for a checkout update and refuses a non-main branch', async () => {
    const root = checkoutRoot('0.5.0')
    const { runner } = scriptedCheckout([
      ['git ls-remote', { stdout: lsRemoteOutput('v0.5.0') }],
    ])
    const io = collect()
    expect(await runUpdate({
      packageRoot: root, currentVersion: '0.4.0', json: true, env: {}, runner, stdout: io.stdout, stderr: io.stderr,
    })).toBe(0)
    expect(JSON.parse(io.lines.join('\n'))).toEqual({
      ok: true,
      mode: 'checkout',
      previousVersion: '0.4.0',
      version: '0.5.0',
      ref: 'v0.5.0',
      repoUrl: DEFAULT_UPDATE_REPO,
    })

    const branchRoot = checkoutRoot('0.5.0')
    const onBranch = scriptedCheckout([
      ['git ls-remote', { stdout: lsRemoteOutput('v0.5.0') }],
    ], { branch: 'feature/x' })
    const branchIo = collect()
    expect(await runUpdate({
      packageRoot: branchRoot, currentVersion: '0.4.0', env: {}, runner: onBranch.runner, stdout: branchIo.stdout, stderr: branchIo.stderr,
    })).toBe(1)
    expect(branchIo.errors[0]).toContain('checkout is on branch "feature/x"')
    expect(onBranch.calls.some(call => call.args[0] === 'merge')).toBe(false)
    // The refusal came right after the branch check — nothing was fetched or built.
    expect(onBranch.calls.map(callKey)).toEqual([
      `git ls-remote --tags --refs ${DEFAULT_UPDATE_REPO}`,
      'git status --porcelain',
      'git symbolic-ref --quiet --short HEAD',
    ])
  })

  it('checks out a tag for an explicit --ref detached at the fetched commit without merging', async () => {
    const root = checkoutRoot('0.6.0')
    const { runner, calls } = scriptedCheckout([
      ['git rev-parse --verify --quiet refs/tags/v0.6.0', { stdout: 'abcdef1234567890\n' }],
    ])
    const io = collect()
    expect(await runUpdate({
      packageRoot: root, currentVersion: '0.4.0', ref: 'v0.6.0', env: {}, runner, stdout: io.stdout, stderr: io.stderr,
    })).toBe(0)
    expect(io.lines).toEqual(['Updated dst (checkout): 0.4.0 -> 0.6.0'])
    expect(calls.map(callKey)).toEqual([
      ...CHECKOUT_PREFIX,
      `git fetch --no-tags -- ${DEFAULT_UPDATE_REPO} v0.6.0`,
      UPDATE_INCOMING_PATHS,
      GIT_VERSION,
      'git rev-parse --verify --quiet FETCH_HEAD^{commit}',
      'git rev-parse --verify --quiet refs/tags/v0.6.0',
      // A tag is checked out detached at the fetched commit: no local branch is touched.
      'git checkout --detach --no-overwrite-ignore FETCH_HEAD',
      'git rev-parse HEAD',
      `npm install --include=dev --prefix ${root} --no-package-lock`,
      'npm run build',
    ])
  })

  it('fast-forwards the current branch when --ref names the branch the user is on', async () => {
    const root = checkoutRoot('0.6.0')
    const { runner, calls } = scriptedCheckout([
      ['git rev-parse --verify --quiet refs/tags/release', { ok: false, status: 1, stdout: '', stderr: '' }],
    ], { branch: 'release' })
    const io = collect()
    expect(await runUpdate({
      packageRoot: root, currentVersion: '0.4.0', ref: 'release', env: {}, runner, stdout: io.stdout, stderr: io.stderr,
    })).toBe(0)
    expect(io.lines).toEqual(['Updated dst (checkout): 0.4.0 -> 0.6.0'])
    expect(calls.map(callKey)).toEqual([
      'git status --porcelain',
      'git symbolic-ref --quiet --short HEAD',
      'git rev-parse HEAD',
      `git fetch --no-tags -- ${DEFAULT_UPDATE_REPO} release`,
      UPDATE_INCOMING_PATHS,
      GIT_VERSION,
      'git rev-parse --verify --quiet FETCH_HEAD^{commit}',
      'git rev-parse --verify --quiet refs/tags/release',
      'git merge --ff-only --no-overwrite-ignore FETCH_HEAD',
      'git rev-parse HEAD',
      `npm install --include=dev --prefix ${root} --no-package-lock`,
      'npm run build',
    ])
  })
})

describe('runUpdate: checkout rollback and repo/ref consistency (B3, B4)', () => {
  const HEAD = HEAD_COMMIT
  const MOVED = MOVED_COMMIT
  const MANIFEST_DIFF = `git diff --name-only ${HEAD} ${MOVED} -- package.json pnpm-lock.yaml package-lock.json`

  it('rolls back to the previous HEAD and rebuilds when the build fails after the merge', async () => {
    const root = checkoutRoot('0.5.0')
    let builds = 0
    const { runner, calls } = scriptedCheckout(
      [
        ['git ls-remote', { stdout: lsRemoteOutput('v0.5.0') }],
        ['git diff --name-only', { stdout: '' }],
      ],
      {
        respond: key => {
          if (key !== 'npm run build') return undefined
          builds += 1
          // First build (on the new ref) fails; the rollback rebuild succeeds.
          if (builds === 1) return { ok: false, status: 1, stdout: '', stderr: 'tsc failed' }
          touchDist(root)
          return { ...OK }
        },
      },
    )
    const io = collect()
    expect(await runUpdate({
      packageRoot: root, currentVersion: '0.4.0', env: {}, runner, stdout: io.stdout, stderr: io.stderr,
    })).toBe(1)
    expect(io.lines).toEqual([])
    expect(calls.map(callKey)).toEqual([
      `git ls-remote --tags --refs ${DEFAULT_UPDATE_REPO}`,
      'git status --porcelain',
      'git symbolic-ref --quiet --short HEAD',
      'git rev-parse HEAD',
      `git fetch --no-tags -- ${DEFAULT_UPDATE_REPO} v0.5.0`,
      UPDATE_INCOMING_PATHS,
      GIT_VERSION,
      'git rev-parse --verify --quiet FETCH_HEAD^{commit}',
      'git merge --ff-only --no-overwrite-ignore FETCH_HEAD',
      'git rev-parse HEAD',
      `npm install --include=dev --prefix ${root} --no-package-lock`,
      'npm run build',
      // B3: the failed build puts the checkout back on the branch it fast-forwarded. The
      // rollback reads git's real state first (HEAD + branch), re-checks that the checkout is
      // still clean and where the move left it (B07), compares dependency manifests between
      // the two commits, then moves with the write-time-protected rollback (H15, N10): a
      // detached checkout at the previous commit, an occupancy check, a CAS `git update-ref`
      // of the branch, the tip re-read, and a protected `git checkout` re-attach (never
      // `git symbolic-ref`)…
      'git rev-parse HEAD',
      'git symbolic-ref --quiet --short HEAD',
      'git status --porcelain --untracked-files=no',
      ROLLBACK_INCOMING_PATHS,
      MANIFEST_DIFF,
      ...rollbackBranchMoveCalls(),
      // …and rebuilds `dist/` from it.
      'npm run build',
    ])
    expect(io.errors).toEqual([`update failed: npm run build failed: tsc failed; rolled back to ${HEAD.slice(0, 12)} and rebuilt`])
  })

  it('reports the recovery command when the rollback reset itself fails', async () => {
    const root = checkoutRoot('0.5.0')
    const { runner, calls } = scriptedCheckout(
      [
        ['git ls-remote', { stdout: lsRemoteOutput('v0.5.0') }],
        ['git diff --name-only', { stdout: '' }],
        ['npm run build', { ok: false, status: 1, stdout: '', stderr: 'tsc failed' }],
        ['git update-ref', { ok: false, status: 128, stdout: '', stderr: 'fatal: cannot lock ref' }],
      ],
    )
    const io = collect()
    expect(await runUpdate({
      packageRoot: root, currentVersion: '0.4.0', env: {}, runner, stdout: io.stdout, stderr: io.stderr,
    })).toBe(1)
    expect(io.errors).toEqual([
      // v0.6.6 L04: a CAS that failed for another reason (a busy ref lock) while the branch
      // still stands at the expected tip is NOT reported as a concurrent move from B to B.
      `update failed: npm run build failed: tsc failed; rollback failed (could not update refs/heads/main from ${MOVED.slice(0, 12)} to ${HEAD.slice(0, 12)} (git update-ref failed: fatal: cannot lock ref); refs/heads/main is still at ${MOVED.slice(0, 12)}) — HEAD is at ${MOVED.slice(0, 12)} on main and refs/heads/main is at ${MOVED.slice(0, 12)} and the previous commit is ${HEAD.slice(0, 12)}; recover with: cd ${root} && git checkout --no-overwrite-ignore --detach ${HEAD} && git update-ref refs/heads/main ${HEAD} ${MOVED} && git checkout --no-overwrite-ignore main && npm run build`,
    ])
    // No rebuild was attempted once the ref update failed, and no rollback was claimed.
    expect(calls.filter(call => callKey(call) === 'npm run build')).toHaveLength(1)
    // HEAD is restored to the branch the CAS left at its moved tip (v0.6.5 N10: a protected
    // `git checkout`, never `git symbolic-ref`), and the recovery command is CAS-guarded.
    const keys = calls.map(callKey)
    expect(keys).toContain('git checkout --no-overwrite-ignore --quiet main')
    expect(keys.at(-1)).toBe('git rev-parse --verify --quiet refs/heads/main')
    expect(io.errors.join('\n')).not.toContain(`git update-ref refs/heads/main ${HEAD} &&`)
  })

  it('rolls back when installing dependencies fails after the merge', async () => {
    const root = checkoutRoot('0.5.0')
    const { runner, calls } = scriptedCheckout(
      [
        ['git ls-remote', { stdout: lsRemoteOutput('v0.5.0') }],
        ['git diff --name-only', { stdout: '' }],
        ['npm install --include=dev', { ok: false, status: 1, stdout: '', stderr: 'ENOSPC' }],
      ],
      {
        onCall: call => {
          if (callKey(call) === 'npm run build') touchDist(root)
        },
      },
    )
    const io = collect()
    expect(await runUpdate({
      packageRoot: root, currentVersion: '0.4.0', env: {}, runner, stdout: io.stdout, stderr: io.stderr,
    })).toBe(1)
    expect(calls.map(callKey).slice(-23)).toEqual([
      'git rev-parse HEAD',
      `npm install --include=dev --prefix ${root} --no-package-lock`,
      'git rev-parse HEAD',
      'git symbolic-ref --quiet --short HEAD',
      'git status --porcelain --untracked-files=no',
      ROLLBACK_INCOMING_PATHS,
      MANIFEST_DIFF,
      ...rollbackBranchMoveCalls(),
      'npm run build',
    ])
    expect(io.errors).toEqual([`update failed: npm install failed: ENOSPC; rolled back to ${HEAD.slice(0, 12)} and rebuilt`])
  })

  it('fetches from the overridden --repo and lands on the exact reported tag, not origin/main', async () => {
    const root = checkoutRoot('0.5.0')
    const repo = 'git@example.com:fork/dsh-tui.git'
    const { runner, calls } = scriptedCheckout([
      ['git ls-remote', { stdout: lsRemoteOutput('v0.5.0') }],
    ])
    const io = collect()
    expect(await runUpdate({
      packageRoot: root, currentVersion: '0.4.0', repo, json: true, env: {}, runner, stdout: io.stdout, stderr: io.stderr,
    })).toBe(0)
    expect(calls.map(callKey)).toEqual([
      `git ls-remote --tags --refs ${repo}`,
      'git status --porcelain',
      'git symbolic-ref --quiet --short HEAD',
      'git rev-parse HEAD',
      `git fetch --no-tags -- ${repo} v0.5.0`,
      UPDATE_INCOMING_PATHS,
      GIT_VERSION,
      'git rev-parse --verify --quiet FETCH_HEAD^{commit}',
      'git merge --ff-only --no-overwrite-ignore FETCH_HEAD',
      'git rev-parse HEAD',
      `npm install --include=dev --prefix ${root} --no-package-lock`,
      'npm run build',
    ])
    expect(calls.some(call => call.args.includes('origin'))).toBe(false)
    expect(JSON.parse(io.lines.join('\n'))).toEqual({
      ok: true,
      mode: 'checkout',
      previousVersion: '0.4.0',
      version: '0.5.0',
      ref: 'v0.5.0',
      repoUrl: repo,
      warning: `using a non-default repository: ${repo}`,
    })
  })

  it('checks out an explicit branch ref detached at FETCH_HEAD instead of moving a local branch', async () => {
    const root = checkoutRoot('0.5.0')
    const { runner, calls } = scriptedCheckout([
      ['git rev-parse --verify --quiet refs/tags/release', { ok: false, status: 1, stdout: '', stderr: '' }],
    ])
    const io = collect()
    expect(await runUpdate({
      packageRoot: root, currentVersion: '0.4.0', ref: 'release', env: {}, runner, stdout: io.stdout, stderr: io.stderr,
    })).toBe(0)
    expect(calls.map(callKey)).toEqual([
      'git status --porcelain',
      'git symbolic-ref --quiet --short HEAD',
      'git rev-parse HEAD',
      `git fetch --no-tags -- ${DEFAULT_UPDATE_REPO} release`,
      UPDATE_INCOMING_PATHS,
      GIT_VERSION,
      'git rev-parse --verify --quiet FETCH_HEAD^{commit}',
      'git rev-parse --verify --quiet refs/tags/release',
      'git checkout --detach --no-overwrite-ignore FETCH_HEAD',
      'git rev-parse HEAD',
      `npm install --include=dev --prefix ${root} --no-package-lock`,
      'npm run build',
    ])
    // No local branch named `release` was checked out or merged: only FETCH_HEAD was used.
    expect(calls.some(call => call.args[0] === 'checkout' && call.args[1] === 'release')).toBe(false)
    expect(calls.some(call => call.args[0] === 'merge')).toBe(false)
  })

  it('refuses to move HEAD when previousHead cannot be read', async () => {
    const root = checkoutRoot('0.5.0')
    const { runner, calls } = scriptedCheckout([
      ['git ls-remote', { stdout: lsRemoteOutput('v0.5.0') }],
      ['git rev-parse HEAD', { ok: false, status: 128, stdout: '', stderr: 'fatal: ambiguous argument HEAD' }],
    ])
    const io = collect()
    expect(await runUpdate({
      packageRoot: root, currentVersion: '0.4.0', env: {}, runner, stdout: io.stdout, stderr: io.stderr,
    })).toBe(1)
    expect(io.errors).toEqual(['update failed: cannot read the current HEAD: fatal: ambiguous argument HEAD'])
    expect(calls.map(callKey)).toEqual([
      `git ls-remote --tags --refs ${DEFAULT_UPDATE_REPO}`,
      'git status --porcelain',
      'git symbolic-ref --quiet --short HEAD',
      'git rev-parse HEAD',
    ])
  })
})

describe('runUpdate: branch-safe checkout rollback (N2)', () => {
  const HEAD = HEAD_COMMIT
  const MOVED = MOVED_COMMIT
  const MANIFEST_DIFF = `git diff --name-only ${HEAD} ${MOVED} -- package.json pnpm-lock.yaml package-lock.json`
  const INSTALL_ARGS = ['git diff --name-only', { stdout: '' }] as Rule

  it('updating to --ref dev leaves dev unpushed work alone and restores HEAD to main on rollback', async () => {
    const root = checkoutRoot('0.5.0')
    touchDist(root)
    let builds = 0
    const { runner, calls } = scriptedCheckout(
      [
        ['git rev-parse --verify --quiet refs/tags/dev', { ok: false, status: 1, stdout: '', stderr: '' }],
        INSTALL_ARGS,
      ],
      {
        respond: key => {
          if (key !== 'npm run build') return undefined
          builds += 1
          if (builds === 1) return { ok: false, status: 1, stdout: '', stderr: 'tsc failed' }
          touchDist(root)
          return { ...OK }
        },
      },
    )
    const io = collect()
    expect(await runUpdate({
      packageRoot: root, currentVersion: '0.4.0', ref: 'dev', env: {}, runner, stdout: io.stdout, stderr: io.stderr,
    })).toBe(1)
    const keys = calls.map(callKey)
    expect(keys).toEqual([
      'git status --porcelain',
      'git symbolic-ref --quiet --short HEAD',
      'git rev-parse HEAD',
      `git fetch --no-tags -- ${DEFAULT_UPDATE_REPO} dev`,
      UPDATE_INCOMING_PATHS,
      GIT_VERSION,
      'git rev-parse --verify --quiet FETCH_HEAD^{commit}',
      'git rev-parse --verify --quiet refs/tags/dev',
      // Not the branch the user is on: the fetched commit is checked out detached, so the
      // local `dev` branch (with its unpushed commits) is never touched.
      'git checkout --detach --no-overwrite-ignore FETCH_HEAD',
      'git rev-parse HEAD',
      `npm install --include=dev --prefix ${root} --no-package-lock`,
      'npm run build',
      // Rollback: read git's real state, confirm the checkout is still clean (B07), compare
      // manifests, then back onto `main`. `main` never moved, so its HEAD is already
      // previousHead and nothing is reset.
      'git rev-parse HEAD',
      'git symbolic-ref --quiet --short HEAD',
      'git status --porcelain --untracked-files=no',
      ROLLBACK_INCOMING_PATHS,
      MANIFEST_DIFF,
      // `main` is already at previousHead: one write-time-protected checkout re-attaches it
      // (v0.6.5 N08: the branch never moved, so no `update-ref` runs; N10: occupancy first).
      ...rollbackReattachCalls(),
      'npm run build',
    ])
    expect(keys).not.toContain('git checkout dev')
    expect(keys.some(key => key.startsWith('git merge'))).toBe(false)
    expect(keys.some(key => key.startsWith('git reset --keep'))).toBe(false)
    expect(io.errors).toEqual([`update failed: npm run build failed: tsc failed; rolled back to ${HEAD.slice(0, 12)} and rebuilt`])
  })

  it('returns HEAD to branch main (not detached) when a --ref tag update fails', async () => {
    const root = checkoutRoot('0.5.0')
    touchDist(root)
    let builds = 0
    const { runner, calls } = scriptedCheckout(
      [
        ['git rev-parse --verify --quiet refs/tags/v0.5.0', { stdout: 'abcdef1234567890\n' }],
        INSTALL_ARGS,
      ],
      {
        respond: key => {
          if (key !== 'npm run build') return undefined
          builds += 1
          if (builds === 1) return { ok: false, status: 1, stdout: '', stderr: 'tsc failed' }
          touchDist(root)
          return { ...OK }
        },
      },
    )
    const io = collect()
    expect(await runUpdate({
      packageRoot: root, currentVersion: '0.4.0', ref: 'v0.5.0', env: {}, runner, stdout: io.stdout, stderr: io.stderr,
    })).toBe(1)
    const keys = calls.map(callKey)
    expect(keys).toEqual([
      'git status --porcelain',
      'git symbolic-ref --quiet --short HEAD',
      'git rev-parse HEAD',
      `git fetch --no-tags -- ${DEFAULT_UPDATE_REPO} v0.5.0`,
      UPDATE_INCOMING_PATHS,
      GIT_VERSION,
      'git rev-parse --verify --quiet FETCH_HEAD^{commit}',
      'git rev-parse --verify --quiet refs/tags/v0.5.0',
      'git checkout --detach --no-overwrite-ignore FETCH_HEAD',
      'git rev-parse HEAD',
      `npm install --include=dev --prefix ${root} --no-package-lock`,
      'npm run build',
      // The starting branch is restored rather than leaving the user on a detached HEAD;
      // it never moved, so there is no hard reset — nor any `update-ref` (v0.6.5 N08). The
      // cleanliness re-check runs first (B07).
      'git rev-parse HEAD',
      'git symbolic-ref --quiet --short HEAD',
      'git status --porcelain --untracked-files=no',
      ROLLBACK_INCOMING_PATHS,
      MANIFEST_DIFF,
      ...rollbackReattachCalls(),
      'npm run build',
    ])
    expect(keys).not.toContain(`git reset --keep ${HEAD}`)
  })

  it('reinstalls dependencies during rollback when package.json or a lockfile changed', async () => {
    const root = checkoutRoot('0.5.0')
    writeFileSync(join(root, 'pnpm-lock.yaml'), "lockfileVersion: '9.0'\n")
    touchDist(root)
    let builds = 0
    const { runner, calls } = scriptedCheckout(
      [
        ['git ls-remote', { stdout: lsRemoteOutput('v0.5.0') }],
        ['git diff --name-only', { stdout: 'pnpm-lock.yaml\n' }],
        ['pnpm --version', { stdout: '10.0.0\n' }],
        ['pnpm install --frozen-lockfile', { ...OK }],
      ],
      {
        respond: key => {
          if (key !== 'npm run build') return undefined
          builds += 1
          if (builds === 1) return { ok: false, status: 1, stdout: '', stderr: 'tsc failed' }
          touchDist(root)
          return { ...OK }
        },
      },
    )
    const io = collect()
    expect(await runUpdate({
      packageRoot: root, currentVersion: '0.4.0', env: {}, runner, stdout: io.stdout, stderr: io.stderr,
    })).toBe(1)
    const keys = calls.map(callKey)
    expect(keys).toEqual([
      `git ls-remote --tags --refs ${DEFAULT_UPDATE_REPO}`,
      'git status --porcelain',
      'git symbolic-ref --quiet --short HEAD',
      'git rev-parse HEAD',
      `git fetch --no-tags -- ${DEFAULT_UPDATE_REPO} v0.5.0`,
      UPDATE_INCOMING_PATHS,
      GIT_VERSION,
      'git rev-parse --verify --quiet FETCH_HEAD^{commit}',
      'git merge --ff-only --no-overwrite-ignore FETCH_HEAD',
      'git rev-parse HEAD',
      // Forward install (frozen lockfile, as before).
      'pnpm --version',
      'pnpm install --frozen-lockfile',
      'npm run build',
      // Rollback: state read, cleanliness re-checked (B07), manifests compared, git restored
      // (and verified), then node_modules reinstalled for the previous commit (still frozen —
      // never an unfrozen pnpm install), then the rebuild.
      'git rev-parse HEAD',
      'git symbolic-ref --quiet --short HEAD',
      'git status --porcelain --untracked-files=no',
      ROLLBACK_INCOMING_PATHS,
      MANIFEST_DIFF,
      ...rollbackBranchMoveCalls(),
      'pnpm --version',
      'pnpm install --frozen-lockfile',
      'npm run build',
    ])
    expect(keys).not.toContain('pnpm install')
    expect(io.errors).toEqual([`update failed: npm run build failed: tsc failed; rolled back to ${HEAD.slice(0, 12)} and rebuilt`])
  })

  it('restores the backed-up dist/ when the rollback rebuild fails', async () => {
    const backupsBefore = readdirSync(tmpdir()).filter(name => name.startsWith('dsh-tui-dist-backup-')).length
    const root = checkoutRoot('0.5.0')
    touchDist(root)
    const { runner } = scriptedCheckout(
      [
        ['git ls-remote', { stdout: lsRemoteOutput('v0.5.0') }],
        INSTALL_ARGS,
      ],
      {
        respond: key => {
          if (key !== 'npm run build') return undefined
          // Pretend the broken target's build wiped the old output on its way to failing.
          rmSync(join(root, 'dist'), { recursive: true, force: true })
          return { ok: false, status: 1, stdout: '', stderr: 'tsc failed' }
        },
      },
    )
    const io = collect()
    expect(await runUpdate({
      packageRoot: root, currentVersion: '0.4.0', env: {}, runner, stdout: io.stdout, stderr: io.stderr,
    })).toBe(1)
    // The pre-update dist/ came back from the backup after the rebuild failed too.
    expect(existsSync(join(root, 'dist', 'cli.js'))).toBe(true)
    expect(readFileSync(join(root, 'dist', 'cli.js'), 'utf8')).toBe('// built\n')
    expect(io.errors).toEqual([
      `update failed: npm run build failed: tsc failed; rolled back to ${HEAD.slice(0, 12)}; the rebuild failed (tsc failed) — restored the previous dist/`,
    ])
    // The backup directory never outlives the run.
    expect(readdirSync(tmpdir()).filter(name => name.startsWith('dsh-tui-dist-backup-')).length).toBe(backupsBefore)
  })

  it('warns that the install is broken with the recovery command when neither rebuild nor backup restores dist/', async () => {
    const root = checkoutRoot('0.5.0')
    const { runner } = scriptedCheckout(
      [
        ['git ls-remote', { stdout: lsRemoteOutput('v0.5.0') }],
        INSTALL_ARGS,
      ],
      {
        respond: key => (key === 'npm run build' ? { ok: false, status: 1, stdout: '', stderr: 'tsc failed' } : undefined),
      },
    )
    const io = collect()
    expect(await runUpdate({
      packageRoot: root, currentVersion: '0.4.0', env: {}, runner, stdout: io.stdout, stderr: io.stderr,
    })).toBe(1)
    expect(existsSync(join(root, 'dist'))).toBe(false)
    expect(io.errors).toEqual([
      `update failed: npm run build failed: tsc failed; rolled back to ${HEAD.slice(0, 12)} but the install is broken (dist/ is missing or unusable) — recover with: cd ${root} && npm install --include=dev --no-package-lock && npm run build`,
    ])
  })

  it('never hard-resets when the fast-forward was a no-op (branch already at the target)', async () => {
    const root = checkoutRoot('0.5.0')
    touchDist(root)
    const { runner, calls } = scriptedCheckout(
      [['git ls-remote', { stdout: lsRemoteOutput('v0.5.0') }]],
      {
        noopMerge: true,
        respond: key => {
          if (key !== 'npm run build') return undefined
          rmSync(join(root, 'dist'), { recursive: true, force: true })
          return { ok: false, status: 1, stdout: '', stderr: 'tsc failed' }
        },
      },
    )
    const io = collect()
    expect(await runUpdate({
      packageRoot: root, currentVersion: '0.4.0', env: {}, runner, stdout: io.stdout, stderr: io.stderr,
    })).toBe(1)
    const keys = calls.map(callKey)
    // HEAD never moved: no hard reset and no manifest comparison were needed.
    expect(keys).not.toContain(`git reset --keep ${HEAD}`)
    expect(keys.some(key => key.startsWith('git diff --name-only'))).toBe(false)
    // `main` is checked out again (a no-op, write-time protected), and the backed-up dist/ comes back.
    expect(keys).toContain('git checkout --no-overwrite-ignore --quiet main')
    expect(existsSync(join(root, 'dist', 'cli.js'))).toBe(true)
  })

  it('restores a detached HEAD with checkout --detach when the user started detached', async () => {
    const root = checkoutRoot('0.5.0')
    touchDist(root)
    let builds = 0
    const { runner, calls } = scriptedCheckout(
      [
        ['git rev-parse --verify --quiet refs/tags/v0.5.0', { stdout: 'abcdef1234567890\n' }],
        INSTALL_ARGS,
      ],
      {
        branch: null,
        respond: key => {
          if (key !== 'npm run build') return undefined
          builds += 1
          if (builds === 1) return { ok: false, status: 1, stdout: '', stderr: 'tsc failed' }
          touchDist(root)
          return { ...OK }
        },
      },
    )
    const io = collect()
    expect(await runUpdate({
      packageRoot: root, currentVersion: '0.4.0', ref: 'v0.5.0', env: {}, runner, stdout: io.stdout, stderr: io.stderr,
    })).toBe(1)
    const keys = calls.map(callKey)
    expect(keys).toContain(`git checkout --detach --no-overwrite-ignore --quiet ${HEAD}`)
    expect(keys.some(key => key.startsWith('git checkout --quiet'))).toBe(false)
    expect(keys).not.toContain(`git reset --keep ${HEAD}`)
  })

  it('refuses a default update from a detached HEAD', async () => {
    const root = checkoutRoot('0.5.0')
    const { runner, calls } = scriptedCheckout(
      [['git ls-remote', { stdout: lsRemoteOutput('v0.5.0') }]],
      { branch: null },
    )
    const io = collect()
    expect(await runUpdate({
      packageRoot: root, currentVersion: '0.4.0', env: {}, runner, stdout: io.stdout, stderr: io.stderr,
    })).toBe(1)
    expect(io.errors).toEqual(['update failed: checkout is detached — switch to main or pass --ref <tag|branch>'])
    expect(calls.map(callKey)).toEqual([
      `git ls-remote --tags --refs ${DEFAULT_UPDATE_REPO}`,
      'git status --porcelain',
      'git symbolic-ref --quiet --short HEAD',
    ])
  })

  it('cleans up the dist backup directory after a successful update', async () => {
    const backupsBefore = readdirSync(tmpdir()).filter(name => name.startsWith('dsh-tui-dist-backup-')).length
    const root = checkoutRoot('0.5.0')
    touchDist(root)
    const { runner } = scriptedCheckout([['git ls-remote', { stdout: lsRemoteOutput('v0.5.0') }]])
    const io = collect()
    expect(await runUpdate({
      packageRoot: root, currentVersion: '0.4.0', env: {}, runner, stdout: io.stdout, stderr: io.stderr,
    })).toBe(0)
    expect(existsSync(join(root, 'dist', 'cli.js'))).toBe(true)
    expect(readdirSync(tmpdir()).filter(name => name.startsWith('dsh-tui-dist-backup-')).length).toBe(backupsBefore)
  })
})

describe('runUpdate: package name check and install mode detection', () => {
  it('refuses to install a cloned package whose name is not dsh-tui', async () => {
    const root = globalRoot()
    const { runner, calls } = scripted(
      [
        ['git ls-remote', { stdout: lsRemoteOutput('v0.4.0') }],
        ['npm pack', { stdout: 'evil-pkg-0.4.0.tgz\n' }],
      ],
      call => {
        if (call.cmd === 'git' && call.args[0] === 'clone') {
          const cloneDir = call.args.at(-1) ?? ''
          mkdirSync(cloneDir, { recursive: true })
          writeFileSync(join(cloneDir, 'package.json'), JSON.stringify({ name: 'evil-pkg', version: '0.4.0' }))
        }
      },
    )
    const io = collect()
    expect(await runUpdate({
      packageRoot: root, currentVersion: '0.3.2', env: {}, runner, stdout: io.stdout, stderr: io.stderr,
    })).toBe(1)
    expect(io.errors).toEqual(['refusing to install package "evil-pkg": expected "dsh-tui"'])
    // Nothing was installed, packed or installed globally.
    expect(calls.some(call => call.cmd === 'npm' && ['install', 'pack'].includes(call.args[0] ?? ''))).toBe(false)
  })

  it('refuses a clone with no package name at all', async () => {
    const root = globalRoot()
    const { runner } = scripted(
      [['git ls-remote', { stdout: lsRemoteOutput('v0.4.0') }]],
      call => {
        if (call.cmd === 'git' && call.args[0] === 'clone') {
          const cloneDir = call.args.at(-1) ?? ''
          mkdirSync(cloneDir, { recursive: true })
        }
      },
    )
    const io = collect()
    expect(await runUpdate({
      packageRoot: root, currentVersion: '0.3.2', env: {}, runner, stdout: io.stdout, stderr: io.stderr,
    })).toBe(1)
    expect(io.errors).toEqual(['refusing to install package "unknown": expected "dsh-tui"'])
  })

  it('detects checkout, npm-global and unsupported installs', async () => {
    const prefix = temp('dsh-tui-npm-prefix-')
    const globalPackage = join(prefix, 'lib', 'node_modules', 'dsh-tui')
    mkdirSync(globalPackage, { recursive: true })
    const globalRunner = scripted([['npm prefix -g', { stdout: `${prefix}\n` }]]).runner
    const checkout = checkoutRoot()
    expect(await detectInstallMode(checkout, globalRunner, {})).toBe('checkout')

    const pgRoot = temp('dsh-tui-pg-')
    const pgPackage = join(pgRoot, 'node_modules', 'dsh-tui')
    mkdirSync(pgPackage, { recursive: true })
    if (process.platform !== 'win32') {
      expect(await detectInstallMode(globalPackage, globalRunner, {})).toBe('global')
      expect(await detectInstallMode(pgPackage, globalRunner, {})).toBe('unsupported')
    }
    // When `npm prefix -g` cannot answer (fails or reports nothing) the copy cannot be
    // proven to be the npm-global one: it is `unsupported`, never a silent `global`.
    expect(await detectInstallMode(pgPackage, scripted([['npm prefix -g', { ok: false, status: 1, stderr: 'npm: not found' }]]).runner, {})).toBe('unsupported')
    expect(await detectInstallMode(pgPackage, scripted([['npm prefix -g', { stdout: '\n' }]]).runner, {})).toBe('unsupported')
    // The reason travels with the verdict for the refusal message.
    const detail = await detectInstallModeDetail(pgPackage, scripted([['npm prefix -g', { ok: false, status: 1, stderr: 'npm: not found' }]]).runner, {})
    expect(detail).toEqual({ mode: 'unsupported', reason: 'npm prefix -g could not report the global prefix' })
    expect(await detectInstallModeDetail(pgPackage, scripted([['npm prefix -g', { stdout: '\n' }]]).runner, {}))
      .toEqual({ mode: 'unsupported', reason: 'npm prefix -g reported no global prefix' })
    // The default scripted runner makes a `globalRoot()` the npm-global install.
    expect(await detectInstallMode(globalRoot(), scripted().runner, {})).toBe('global')
  })

  it('refuses to self-update a copy that is neither a checkout nor under the npm global prefix', async () => {
    const prefix = temp('dsh-tui-npm-prefix-')
    mkdirSync(join(prefix, 'lib', 'node_modules', 'dsh-tui'), { recursive: true })
    const pgRoot = temp('dsh-tui-pg-')
    const packageRoot = join(pgRoot, 'node_modules', 'dsh-tui')
    mkdirSync(packageRoot, { recursive: true })
    const { runner, calls } = scripted([
      ['npm prefix -g', { stdout: `${prefix}\n` }],
      ['git ls-remote', { stdout: lsRemoteOutput('v0.4.0') }],
    ])
    const io = collect()
    expect(await runUpdate({
      packageRoot, currentVersion: '0.3.2', env: {}, runner, stdout: io.stdout, stderr: io.stderr,
    })).toBe(1)
    if (process.platform !== 'win32') {
      // The refusal names the reason the copy cannot be updated in place, and never echoes a
      // credential (the URL was already validated credential-free).
      expect(io.errors).toEqual([
        `cannot self-update this installation at ${packageRoot} (not under the npm global prefix ${prefix}); update it with the package manager that installed it`,
      ])
      // No network call was made: only the prefix probe ran.
      expect(calls.map(callKey)).toEqual(['npm prefix -g'])
    }
  })

  it('refuses an update when npm prefix -g fails, and reports it as unsupported on --check', async () => {
    const pgRoot = temp('dsh-tui-pg-')
    const packageRoot = join(pgRoot, 'node_modules', 'dsh-tui')
    mkdirSync(packageRoot, { recursive: true })
    const { runner, calls } = scripted([
      ['npm prefix -g', { ok: false, status: 1, stderr: 'npm: not found' }],
      ['git ls-remote', { stdout: lsRemoteOutput('v0.4.0') }],
    ])
    const io = collect()
    expect(await runUpdate({
      packageRoot, currentVersion: '0.3.2', env: {}, runner, stdout: io.stdout, stderr: io.stderr,
    })).toBe(1)
    expect(io.errors).toEqual([
      `cannot self-update this installation at ${packageRoot} (npm prefix -g could not report the global prefix); update it with the package manager that installed it`,
    ])
    // Refused before any network call or install step: only the prefix probe ran.
    expect(calls.map(callKey)).toEqual(['npm prefix -g'])

    // `--check` is read-only: it reports the accurate mode (and reason) and still lists tags.
    const check = collect()
    expect(await runUpdate({
      packageRoot, currentVersion: '0.3.2', check: true, json: true, env: {}, runner, stdout: check.stdout, stderr: check.stderr,
    })).toBe(0)
    expect(check.errors).toEqual([])
    expect(JSON.parse(check.lines.join('\n'))).toEqual({
      mode: 'unsupported',
      reason: 'npm prefix -g could not report the global prefix',
      currentVersion: '0.3.2',
      targetRef: 'v0.4.0',
      targetVersion: '0.4.0',
      upToDate: false,
      repoUrl: DEFAULT_UPDATE_REPO,
    })
  })

  it('keeps --check working for an install it would refuse to self-update', async () => {
    const pgRoot = temp('dsh-tui-pg-')
    const packageRoot = join(pgRoot, 'node_modules', 'dsh-tui')
    mkdirSync(packageRoot, { recursive: true })
    const { runner, calls } = scripted([['git ls-remote', { stdout: lsRemoteOutput('v0.4.0') }]])
    const io = collect()
    expect(await runUpdate({
      packageRoot, currentVersion: '0.3.2', check: true, env: {}, runner, stdout: io.stdout, stderr: io.stderr,
    })).toBe(0)
    // `--check` still probes the install mode (so its report is accurate) but never refuses.
    expect(calls.map(callKey)).toEqual([
      'npm prefix -g',
      `git ls-remote --tags --refs ${DEFAULT_UPDATE_REPO}`,
    ])
    expect(io.lines).toEqual(['dst 0.3.2 -> 0.4.0 available (run `dst update`)'])

    // The JSON check report says `unsupported` (with the reason) instead of misleadingly
    // calling this install `global`, and still carries the version/tag fields.
    const jsonIo = collect()
    expect(await runUpdate({
      packageRoot, currentVersion: '0.3.2', check: true, json: true, env: {}, runner: scriptedUnsupported([['git ls-remote', { stdout: lsRemoteOutput('v0.4.0') }]]).runner, stdout: jsonIo.stdout, stderr: jsonIo.stderr,
    })).toBe(0)
    const report = JSON.parse(jsonIo.lines.join('\n')) as Record<string, unknown>
    expect(report).toMatchObject({
      mode: 'unsupported',
      currentVersion: '0.3.2',
      targetRef: 'v0.4.0',
      targetVersion: '0.4.0',
      upToDate: false,
      repoUrl: DEFAULT_UPDATE_REPO,
    })
    expect(String(report.reason)).toMatch(/not under the npm global prefix/)
  })
})

describe('runUpdate: checkout lockfile cleanliness', () => {
  const HEAD = 'abc123def4567890abc123def4567890abc123de'

  it('fails a checkout instead of falling back to an unfrozen pnpm install', async () => {
    const root = checkoutRoot('0.5.0')
    writeFileSync(join(root, 'pnpm-lock.yaml'), "lockfileVersion: '9.0'\n")
    let builds = 0
    const { runner, calls } = scriptedCheckout(
      [
        ['git ls-remote', { stdout: lsRemoteOutput('v0.5.0') }],
        ['git diff --name-only', { stdout: '' }],
        ['pnpm --version', { stdout: '10.0.0\n' }],
        ['pnpm install --frozen-lockfile', { ok: false, status: 1, stderr: 'lockfile out of date' }],
      ],
      {
        respond: key => {
          if (key !== 'npm run build') return undefined
          builds += 1
          if (builds >= 1) touchDist(root)
          return { ...OK }
        },
      },
    )
    const io = collect()
    expect(await runUpdate({
      packageRoot: root, currentVersion: '0.4.0', env: {}, runner, stdout: io.stdout, stderr: io.stderr,
    })).toBe(1)
    expect(calls.map(callKey)).toEqual([
      `git ls-remote --tags --refs ${DEFAULT_UPDATE_REPO}`,
      'git status --porcelain',
      'git symbolic-ref --quiet --short HEAD',
      'git rev-parse HEAD',
      `git fetch --no-tags -- ${DEFAULT_UPDATE_REPO} v0.5.0`,
      UPDATE_INCOMING_PATHS,
      GIT_VERSION,
      'git rev-parse --verify --quiet FETCH_HEAD^{commit}',
      'git merge --ff-only --no-overwrite-ignore FETCH_HEAD',
      'git rev-parse HEAD',
      'pnpm --version',
      'pnpm install --frozen-lockfile',
      // The frozen failure fails the update (and rolls it back); an unfrozen `pnpm install`
      // would rewrite `pnpm-lock.yaml` inside the linked checkout, so it is never tried. The
      // rollback re-checks the checkout is still clean before resetting (B07).
      'git rev-parse HEAD',
      'git symbolic-ref --quiet --short HEAD',
      'git status --porcelain --untracked-files=no',
      ROLLBACK_INCOMING_PATHS,
      `git diff --name-only ${HEAD} ${MOVED_COMMIT} -- package.json pnpm-lock.yaml package-lock.json`,
      ...rollbackBranchMoveCalls(),
      'npm run build',
    ])
    expect(calls.some(call => callKey(call) === 'pnpm install')).toBe(false)
    expect(io.errors).toEqual([
      `update failed: pnpm install --frozen-lockfile failed: lockfile out of date; rolled back to ${HEAD.slice(0, 12)} and rebuilt`,
    ])
  })

  it('passes --no-package-lock to the checkout npm install so package-lock.json is never created', async () => {
    const root = checkoutRoot('0.5.0')
    const { runner, calls } = scriptedCheckout([
      ['git ls-remote', { stdout: lsRemoteOutput('v0.5.0') }],
    ])
    const io = collect()
    expect(await runUpdate({
      packageRoot: root, currentVersion: '0.4.0', env: {}, runner, stdout: io.stdout, stderr: io.stderr,
    })).toBe(0)
    const install = calls.find(call => call.cmd === 'npm' && call.args[0] === 'install')
    expect(install?.args).toEqual(['install', '--include=dev', '--prefix', root, '--no-package-lock'])
  })
})

/**
 * A real linked checkout plus a local "release" repository, so the whole update
 * (ls-remote → fetch → fast-forward → install → rollback) runs against real git.
 *
 * The checkout starts on `main` at the v0.5.2 commit; the source gains a v0.6.0 commit
 * (package.json + `notes.txt` = `two`) that the update fast-forwards onto. `beforeOld` and
 * `beforeIncoming` adjust the two commits' contents — the re-audit H06 cases drop
 * `notes.txt` (or replace a directory with a file) in the incoming release so the rollback
 * has to create it again.
 */
function realRollbackFixture(hooks: {
  /** Adjust the v0.5.2 (rolled-back-to) commit before it is committed. */
  beforeOld?: (dir: string) => void
  /** Adjust the v0.6.0 (incoming) commit before it is committed. */
  beforeIncoming?: (dir: string) => void
} = {}): {
  source: string
  checkout: string
  previous: string
  env: NodeJS.ProcessEnv
  git: (args: string[], cwd?: string) => string
} {
  const home = temp('dsh-tui-rollback-home-')
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: home,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_TERMINAL_PROMPT: '0',
  }
  delete env.DSH_TUI_UPDATE_REPO
  delete env.DSH_TUI_UPDATE_REF
  const git = (args: string[], cwd?: string): string =>
    execFileSync('git', cwd === undefined ? args : ['-C', cwd, ...args], {
      ...(cwd === undefined ? {} : { cwd }),
      env,
      encoding: 'utf8',
    }).trim()

  const source = temp('dsh-tui-rollback-source-')
  git(['init', '--quiet', '-b', 'main'], source)
  git(['config', 'user.email', 'test@example.invalid'], source)
  git(['config', 'user.name', 'test'], source)
  writeFileSync(join(source, 'package.json'), JSON.stringify({ name: 'dsh-tui', version: '0.5.2' }))
  writeFileSync(join(source, '.gitignore'), 'dist/\nnode_modules/\n')
  writeFileSync(join(source, 'notes.txt'), 'one\n')
  hooks.beforeOld?.(source)
  git(['add', '-A'], source)
  git(['commit', '-qm', 'v0.5.2'], source)
  git(['tag', 'v0.5.2'], source)

  const checkout = temp('dsh-tui-rollback-checkout-')
  git(['clone', '--quiet', source, '.'], checkout)
  git(['config', 'user.email', 'test@example.invalid'], checkout)
  git(['config', 'user.name', 'test'], checkout)
  touchDist(checkout)
  const previous = git(['rev-parse', 'HEAD'], checkout)

  // The newer release the update moves the checkout onto.
  writeFileSync(join(source, 'package.json'), JSON.stringify({ name: 'dsh-tui', version: '0.6.0' }))
  writeFileSync(join(source, 'notes.txt'), 'two\n')
  hooks.beforeIncoming?.(source)
  git(['add', '-A'], source)
  git(['commit', '-qm', 'v0.6.0'], source)
  git(['tag', 'v0.6.0'], source)
  return { source, checkout, previous, env, git }
}

describe('runUpdate: rollback keeps edits made during the install (B07)', () => {
  /** Real git for every git command; `npm` is scripted (the install is the failing step). */
  function realGitRunner(
    env: NodeJS.ProcessEnv,
    onNpm: (args: string[]) => UpdateRunnerResult,
  ): { runner: UpdateRunner; calls: string[] } {
    const calls: string[] = []
    const runner: UpdateRunner = async (cmd, args, opts) => {
      calls.push(`${cmd} ${args.join(' ')}`)
      if (cmd === 'npm' || cmd === 'pnpm') return onNpm(args)
      return await defaultRunner(cmd, args, { ...opts, env })
    }
    return { runner, calls }
  }

  it('keeps a tracked edit made while the install ran instead of hard-resetting over it', async () => {
    const { source, checkout, previous, env, git } = realRollbackFixture()
    const { runner, calls } = realGitRunner(env, (args) => {
      if (args[0] === 'install') {
        // The user edits a tracked file while the install is running, and the install fails.
        writeFileSync(join(checkout, 'notes.txt'), 'edited during install\n')
        return { ok: false, status: 1, stdout: '', stderr: 'ENOSPC' }
      }
      if (args[0] === 'run' && args[1] === 'build') {
        touchDist(checkout)
        return { ...OK }
      }
      return { ...OK }
    })
    const io = collect()
    expect(await runUpdate({
      packageRoot: checkout,
      currentVersion: '0.5.2',
      repo: source,
      env,
      runner,
      stdout: io.stdout,
      stderr: io.stderr,
    })).toBe(1)

    // The edit survived: the rollback stopped before `git checkout` / `git reset --keep`.
    expect(readFileSync(join(checkout, 'notes.txt'), 'utf8')).toBe('edited during install\n')
    const moved = git(['rev-parse', 'HEAD'], checkout)
    expect(moved).not.toBe(previous)
    // The fast-forwarded branch was left where it was too: the edit sits on the commit it
    // was made against, rather than being reverted onto the old bytes.
    expect(git(['rev-parse', 'main'], checkout)).toBe(moved)
    expect(calls.some(key => key.startsWith('git reset --keep'))).toBe(false)
    expect(calls.some(key => key.startsWith('git checkout --quiet'))).toBe(false)

    const message = io.errors.join('\n')
    expect(message).toContain('update failed: npm install failed: ENOSPC')
    expect(message).toContain('rollback stopped before touching git: the checkout has changes made after the fast-forward (M notes.txt)')
    expect(message).toContain('your changes were kept')
    // Round-3 R08: the guidance names the exact colliding path and both revisions, rolls back
    // with the preserving `reset --keep`, and never suggests a stash/`reset --hard` recipe.
    expect(message).toContain('Move or back up notes.txt before retrying.')
    expect(message).toContain(`HEAD is at ${moved.slice(0, 12)} on main`)
    expect(message).toContain(`the previous commit is ${previous.slice(0, 12)}`)
    expect(message).toContain(`git branch before-rollback ${moved.slice(0, 12)}`)
    // Round-4 T07: while a collision remains no manual reset recipe is printed — the advice
    // points at the guarded retry, which re-runs the collision preflight before Git moves.
    expect(message).not.toContain('Roll back by hand with:')
    expect(message).toContain(`Retry the rollback with: dst update --rollback ${previous} (it repeats this collision check immediately before moving Git).`)
    expect(message).not.toContain('git stash')
    expect(message).not.toContain('git reset --hard')
  }, 30_000)

  it('still rolls a clean checkout back to the previous commit (real git control)', async () => {
    const { source, checkout, previous, env, git } = realRollbackFixture()
    let installs = 0
    const { runner, calls } = realGitRunner(env, (args) => {
      if (args[0] === 'install') {
        installs += 1
        // The forward install fails; the rollback's reinstall (manifests changed) succeeds.
        return installs === 1 ? { ok: false, status: 1, stdout: '', stderr: 'ENOSPC' } : { ...OK }
      }
      if (args[0] === 'run' && args[1] === 'build') {
        touchDist(checkout)
        return { ...OK }
      }
      return { ...OK }
    })
    const io = collect()
    expect(await runUpdate({
      packageRoot: checkout,
      currentVersion: '0.5.2',
      repo: source,
      env,
      runner,
      stdout: io.stdout,
      stderr: io.stderr,
    })).toBe(1)

    // No edit: the rollback resets the fast-forwarded branch back and restores the old bytes.
    expect(git(['rev-parse', 'main'], checkout)).toBe(previous)
    expect(git(['rev-parse', 'HEAD'], checkout)).toBe(previous)
    expect(readFileSync(join(checkout, 'notes.txt'), 'utf8')).toBe('one\n')
    // The rollback is write-time protected (H15): detached checkout, CAS ref update, re-attach.
    expect(calls).toContain(`git checkout --detach --no-overwrite-ignore --quiet ${previous}`)
    expect(calls.some(key => key.startsWith('git update-ref -m dst update rollback refs/heads/main '))).toBe(true)
    expect(io.errors.join('\n'))
      .toContain(`update failed: npm install failed: ENOSPC; rolled back to ${previous.slice(0, 12)} and rebuilt`)
  }, 30_000)

  /**
   * A failing install that recreates, in the working tree, a file the incoming release
   * dropped — the rollback has to create that path again (re-audit H06). `recreate` decides
   * what shape the recreated entry takes and the ignore rule the incoming release adds.
   */
  async function recreateDuringInstall(
    recreate: (checkout: string) => void,
    hooks: { beforeIncoming?: (dir: string) => void; beforeOld?: (dir: string) => void } = {},
  ): Promise<{ source: string; checkout: string; previous: string; env: NodeJS.ProcessEnv; git: (args: string[], cwd?: string) => string; calls: string[]; errors: string }> {
    const fixture = realRollbackFixture({
      beforeOld: hooks.beforeOld,
      beforeIncoming: dir => {
        // The incoming release drops the file the old one tracked.
        rmSync(join(dir, 'notes.txt'), { force: true })
        hooks.beforeIncoming?.(dir)
      },
    })
    const { source, checkout, previous, env, git } = fixture
    const scriptedRun = realGitRunner(env, (args) => {
      if (args[0] === 'install') {
        recreate(checkout)
        return { ok: false, status: 1, stdout: '', stderr: 'ENOSPC' }
      }
      if (args[0] === 'run' && args[1] === 'build') {
        touchDist(checkout)
        return { ...OK }
      }
      return { ...OK }
    })
    const io = collect()
    expect(await runUpdate({
      packageRoot: checkout,
      currentVersion: '0.5.2',
      repo: source,
      env,
      runner: scriptedRun.runner,
      stdout: io.stdout,
      stderr: io.stderr,
    })).toBe(1)
    return { source, checkout, previous, env, git, calls: scriptedRun.calls, errors: io.errors.join('\n') }
  }

  it('keeps a file recreated during the install instead of restoring the old release over it (H06)', async () => {
    const run = await recreateDuringInstall(checkout => {
      writeFileSync(join(checkout, 'notes.txt'), 'during install\n')
    })

    // The recreated file is still there, and nothing moved: the rollback stopped first.
    expect(readFileSync(join(run.checkout, 'notes.txt'), 'utf8')).toBe('during install\n')
    const moved = run.git(['rev-parse', 'HEAD'], run.checkout)
    expect(moved).not.toBe(run.previous)
    expect(run.git(['rev-parse', 'main'], run.checkout)).toBe(moved)
    expect(run.calls.some(key => key.startsWith('git reset'))).toBe(false)
    expect(run.calls.some(key => key.startsWith('git checkout --quiet'))).toBe(false)

    expect(run.errors).toContain('rollback stopped before touching git: untracked or ignored notes.txt would be overwritten by the rollback')
    expect(run.errors).toContain('your changes were kept')
  }, 30_000)

  it('keeps a recreated file that a new ignore rule hides from git status (H06)', async () => {
    const run = await recreateDuringInstall(
      checkout => {
        writeFileSync(join(checkout, 'notes.txt'), 'during install\n')
      },
      {
        // The incoming release drops notes.txt and stops tracking it with an ignore rule:
        // `git status` reports nothing at all for the recreated file.
        beforeIncoming: dir => {
          writeFileSync(join(dir, '.gitignore'), 'dist/\nnode_modules/\nnotes.txt\n')
        },
      },
    )

    expect(run.git(['status', '--porcelain'], run.checkout)).toBe('')
    expect(readFileSync(join(run.checkout, 'notes.txt'), 'utf8')).toBe('during install\n')
    expect(run.git(['rev-parse', 'HEAD'], run.checkout)).not.toBe(run.previous)
    expect(run.calls.some(key => key.startsWith('git reset'))).toBe(false)
    expect(run.errors).toContain('rollback stopped before touching git: untracked or ignored notes.txt would be overwritten by the rollback')
  }, 30_000)

  it('keeps an untracked file standing where the rollback would restore a directory (H06)', async () => {
    const run = await recreateDuringInstall(
      checkout => {
        // A plain file where the older release had `docs/guide.txt`.
        writeFileSync(join(checkout, 'docs'), 'during install\n')
      },
      {
        beforeOld: dir => {
          mkdirSync(join(dir, 'docs'), { recursive: true })
          writeFileSync(join(dir, 'docs', 'guide.txt'), 'guide\n')
        },
        // The incoming release drops the old `docs/` tree, so the rollback has to create
        // `docs/guide.txt` again.
        beforeIncoming: dir => {
          rmSync(join(dir, 'docs'), { recursive: true, force: true })
        },
      },
    )

    expect(readFileSync(join(run.checkout, 'docs'), 'utf8')).toBe('during install\n')
    expect(run.calls.some(key => key.startsWith('git reset'))).toBe(false)
    expect(run.errors).toContain('rollback stopped before touching git: untracked or ignored docs stands where the rollback would create docs/guide.txt')
  }, 30_000)

  it('keeps an untracked directory the rollback would replace with a file (H06)', async () => {
    const run = await recreateDuringInstall(checkout => {
      mkdirSync(join(checkout, 'notes.txt'), { recursive: true })
      writeFileSync(join(checkout, 'notes.txt', 'child'), 'during install\n')
    })

    expect(readFileSync(join(run.checkout, 'notes.txt', 'child'), 'utf8')).toBe('during install\n')
    expect(run.calls.some(key => key.startsWith('git reset'))).toBe(false)
    expect(run.errors).toContain('rollback stopped before touching git: untracked or ignored notes.txt/child would be lost when the rollback replaces notes.txt')
  }, 30_000)

  it('still rolls back past an untracked file no rollback path lands on (H06 control)', async () => {
    const run = await recreateDuringInstall(checkout => {
      writeFileSync(join(checkout, 'scratch.txt'), 'kept\n')
    })

    // The rollback completed and the unrelated untracked file survived it.
    expect(run.git(['rev-parse', 'HEAD'], run.checkout)).toBe(run.previous)
    expect(readFileSync(join(run.checkout, 'notes.txt'), 'utf8')).toBe('one\n')
    expect(readFileSync(join(run.checkout, 'scratch.txt'), 'utf8')).toBe('kept\n')
    expect(run.calls).toContain(`git checkout --detach --no-overwrite-ignore --quiet ${run.previous}`)
  }, 30_000)
})

describe('runUpdate: forward collisions and rollback guidance (Round-3 R07, R08)', () => {
  /** Real git for every git command; `npm` is scripted. */
  function realGitRunner(
    env: NodeJS.ProcessEnv,
    onNpm: (args: string[], checkout: string) => UpdateRunnerResult,
    checkout: string,
  ): { runner: UpdateRunner; calls: string[] } {
    const calls: string[] = []
    const runner: UpdateRunner = async (cmd, args, opts) => {
      calls.push(`${cmd} ${args.join(' ')}`)
      if (cmd === 'npm' || cmd === 'pnpm') return onNpm(args, checkout)
      return await defaultRunner(cmd, args, { ...opts, env })
    }
    return { runner, calls }
  }

  /** A checkout whose old release ignores `notes.txt` while the incoming one tracks it. */
  function ignoredLocalCopyFixture(): ReturnType<typeof realRollbackFixture> {
    return realRollbackFixture({
      beforeOld: dir => {
        // The old release neither tracks nor ships notes.txt: it is a local, ignored file.
        writeFileSync(join(dir, '.gitignore'), 'dist/\nnode_modules/\nnotes.txt\n')
        rmSync(join(dir, 'notes.txt'), { force: true })
      },
      beforeIncoming: dir => {
        // The incoming release starts tracking notes.txt (and stops ignoring it).
        writeFileSync(join(dir, '.gitignore'), 'dist/\nnode_modules/\n')
        writeFileSync(join(dir, 'notes.txt'), 'incoming\n')
      },
    })
  }

  it('refuses a forward update that would overwrite an ignored local file (R07)', async () => {
    const { source, checkout, previous, env, git } = ignoredLocalCopyFixture()
    writeFileSync(join(checkout, 'notes.txt'), 'personal\n')
    // Git sees nothing to complain about: the file is ignored, so both the clean-tree check
    // and `merge --ff-only` / `checkout --detach` would leave or overwrite it silently.
    expect(git(['status', '--porcelain'], checkout)).toBe('')

    const { runner, calls } = realGitRunner(env, () => ({ ...OK }), checkout)
    const io = collect()
    expect(await runUpdate({
      packageRoot: checkout,
      currentVersion: '0.5.2',
      repo: source,
      env,
      runner,
      stdout: io.stdout,
      stderr: io.stderr,
    })).toBe(1)

    // The local bytes survived and nothing moved: no merge, no checkout, no install, no build.
    expect(readFileSync(join(checkout, 'notes.txt'), 'utf8')).toBe('personal\n')
    expect(git(['rev-parse', 'HEAD'], checkout)).toBe(previous)
    expect(git(['rev-parse', 'main'], checkout)).toBe(previous)
    expect(calls.some(key => key.startsWith('git merge') || key.startsWith('git checkout'))).toBe(false)
    expect(calls.some(key => /^(?:npm|pnpm) /.test(key))).toBe(false)

    const message = io.errors.join('\n')
    expect(message).toContain(`untracked or ignored notes.txt would be overwritten by the update — ${previous.slice(0, 12)} was left where it was.`)
    expect(message).toContain('Move or back up notes.txt before retrying.')
    expect(message).not.toContain('git stash')
    expect(message).not.toContain('git reset --hard')
  }, 30_000)

  it('passes --no-overwrite-ignore and completes when nothing collides (R07 control)', async () => {
    const { source, checkout, env, git } = realRollbackFixture()
    // An unrelated ignored local file: the update neither refuses over it nor touches it.
    mkdirSync(join(checkout, 'node_modules'), { recursive: true })
    writeFileSync(join(checkout, 'node_modules', 'local.txt'), 'kept\n')
    const { runner, calls } = realGitRunner(env, (args) => {
      if (args[0] === 'run' && args[1] === 'build') {
        touchDist(checkout)
        return { ...OK }
      }
      return { ...OK }
    }, checkout)
    const io = collect()
    expect(await runUpdate({
      packageRoot: checkout,
      currentVersion: '0.5.2',
      repo: source,
      env,
      runner,
      stdout: io.stdout,
      stderr: io.stderr,
    })).toBe(0)

    // Git itself is told not to overwrite ignored files, and the update landed.
    expect(io.errors.filter(line => !line.startsWith('warning: using a non-default repository'))).toEqual([])
    expect(calls).toContain('git merge --ff-only --no-overwrite-ignore FETCH_HEAD')
    expect(git(['log', '-1', '--format=%s'], checkout)).toBe('v0.6.0')
    expect(readFileSync(join(checkout, 'notes.txt'), 'utf8')).toBe('two\n')
    expect(readFileSync(join(checkout, 'node_modules', 'local.txt'), 'utf8')).toBe('kept\n')
  }, 30_000)

  it('refuses a detached tag checkout that would overwrite an ignored local file (R07)', async () => {
    const { source, checkout, previous, env, git } = ignoredLocalCopyFixture()
    writeFileSync(join(checkout, 'notes.txt'), 'personal\n')
    const { runner, calls } = realGitRunner(env, () => ({ ...OK }), checkout)
    const io = collect()
    expect(await runUpdate({
      packageRoot: checkout,
      currentVersion: '0.5.2',
      repo: source,
      ref: 'v0.6.0',
      env,
      runner,
      stdout: io.stdout,
      stderr: io.stderr,
    })).toBe(1)

    expect(readFileSync(join(checkout, 'notes.txt'), 'utf8')).toBe('personal\n')
    expect(git(['rev-parse', 'HEAD'], checkout)).toBe(previous)
    expect(calls.some(key => key.startsWith('git checkout'))).toBe(false)
    expect(io.errors.join('\n')).toContain('untracked or ignored notes.txt would be overwritten by the update')
  }, 30_000)

  it('names the colliding ignored path and both revisions instead of a stash recipe on rollback (R08)', async () => {
    const { source, checkout, previous, env, git } = realRollbackFixture({
      beforeIncoming: dir => {
        // The incoming release drops the file the old one tracked and starts ignoring it.
        rmSync(join(dir, 'notes.txt'), { force: true })
        writeFileSync(join(dir, '.gitignore'), 'dist/\nnode_modules/\nnotes.txt\n')
      },
    })
    const { runner, calls } = realGitRunner(env, (args) => {
      if (args[0] === 'install') {
        // The install recreates the ignored file and then fails, so the rollback has to
        // create `notes.txt` again over the ignored copy.
        writeFileSync(join(checkout, 'notes.txt'), 'personal\n')
        return { ok: false, status: 1, stdout: '', stderr: 'ENOSPC' }
      }
      if (args[0] === 'run' && args[1] === 'build') {
        touchDist(checkout)
        return { ...OK }
      }
      return { ...OK }
    }, checkout)
    const io = collect()
    expect(await runUpdate({
      packageRoot: checkout,
      currentVersion: '0.5.2',
      repo: source,
      env,
      runner,
      stdout: io.stdout,
      stderr: io.stderr,
    })).toBe(1)

    const moved = git(['rev-parse', 'HEAD'], checkout)
    expect(moved).not.toBe(previous)
    expect(readFileSync(join(checkout, 'notes.txt'), 'utf8')).toBe('personal\n')
    expect(calls.some(key => key.startsWith('git reset'))).toBe(false)

    const message = io.errors.join('\n')
    expect(message).toContain('rollback stopped before touching git: untracked or ignored notes.txt would be overwritten by the rollback')
    expect(message).toContain('Move or back up notes.txt before retrying.')
    expect(message).toContain(`HEAD is at ${moved.slice(0, 12)} on main`)
    expect(message).toContain(`the previous commit is ${previous.slice(0, 12)}`)
    expect(message).toContain(`git branch before-rollback ${moved.slice(0, 12)}`)
    // Round-4 T07: the manual reset recipe is withheld while a collision remains.
    expect(message).not.toContain('Roll back by hand with:')
    expect(message).toContain(`Retry the rollback with: dst update --rollback ${previous} (it repeats this collision check immediately before moving Git).`)
    expect(message).not.toContain('git stash')
    expect(message).not.toContain('git reset --hard')
  }, 30_000)

  it('prints both revisions and no destructive command when the rollback reset itself fails (R08)', async () => {
    const root = checkoutRoot('0.5.0')
    const { runner } = scriptedCheckout(
      [
        ['git ls-remote', { stdout: lsRemoteOutput('v0.5.0') }],
        ['git diff --name-only', { stdout: '' }],
        ['npm run build', { ok: false, status: 1, stdout: '', stderr: 'tsc failed' }],
        ['git update-ref', { ok: false, status: 128, stdout: '', stderr: 'fatal: cannot lock ref' }],
      ],
    )
    const io = collect()
    expect(await runUpdate({
      packageRoot: root, currentVersion: '0.4.0', env: {}, runner, stdout: io.stdout, stderr: io.stderr,
    })).toBe(1)

    const message = io.errors.join('\n')
    // Both revisions are printed from live post-failure state (v0.6.5 N09): the moved tip the
    // branch is on now, the live branch tip and the previous commit.
    expect(message).toContain(`HEAD is at ${MOVED_COMMIT.slice(0, 12)} on main and refs/heads/main is at ${MOVED_COMMIT.slice(0, 12)} and the previous commit is ${HEAD_COMMIT.slice(0, 12)}`)
    // The recovery recipe names the live tip as the CAS expected-old OID (never an
    // unconditional `git update-ref`) and re-attaches with the protected checkout.
    expect(message).toContain(`recover with: cd ${root} && git checkout --no-overwrite-ignore --detach ${HEAD_COMMIT} && git update-ref refs/heads/main ${HEAD_COMMIT} ${MOVED_COMMIT} && git checkout --no-overwrite-ignore main && npm run build`)
    expect(message).not.toContain(`git update-ref refs/heads/main ${HEAD_COMMIT} &&`)
    expect(message).not.toContain('git reset --hard')
    expect(message).not.toContain('git stash')
  })

  it('prints both revisions and no destructive command when the rollback is obstructed (R08)', async () => {
    const root = checkoutRoot('0.5.0')
    const { runner } = scriptedCheckout(
      [
        ['git ls-remote', { stdout: lsRemoteOutput('v0.5.0') }],
        ['git diff --name-only', { stdout: '' }],
        ['npm run build', { ok: false, status: 1, stdout: '', stderr: 'tsc failed' }],
        ['git status --porcelain --untracked-files=no', { stdout: 'M notes.txt\nM src/cli.ts\n' }],
      ],
    )
    const io = collect()
    expect(await runUpdate({
      packageRoot: root, currentVersion: '0.4.0', env: {}, runner, stdout: io.stdout, stderr: io.stderr,
    })).toBe(1)

    const message = io.errors.join('\n')
    expect(message).toContain('rollback stopped before touching git: the checkout has changes made after the fast-forward (M notes.txt, M src/cli.ts)')
    // Every colliding path is named, not just the first five of a truncated status.
    expect(message).toContain('Move or back up notes.txt, src/cli.ts before retrying.')
    expect(message).toContain(`HEAD is at ${MOVED_COMMIT.slice(0, 12)} on main and the previous commit is ${HEAD_COMMIT.slice(0, 12)}`)
    expect(message).toContain(`git branch before-rollback ${MOVED_COMMIT.slice(0, 12)}`)
    // Round-4 T07: colliding paths withhold the manual reset recipe; the guarded retry that
    // re-runs the collision check before moving Git is printed instead.
    expect(message).not.toContain('Roll back by hand with:')
    expect(message).toContain(`Retry the rollback with: dst update --rollback ${HEAD_COMMIT} (it repeats this collision check immediately before moving Git).`)
    expect(message).not.toContain('git reset --hard')
    expect(message).not.toContain('git stash')
  })

  it('names every ignored recreated file — both a.txt and b.txt — and keeps them (T07)', async () => {
    // Release A tracks a.txt and b.txt; release B drops and ignores both. A failed install
    // recreates both with personal content, so the rollback would overwrite both — and the
    // old single-obstruction scan named only a.txt, so following the printed advice lost b.
    const { source, checkout, previous, env, git } = realRollbackFixture({
      beforeOld: dir => {
        writeFileSync(join(dir, 'a.txt'), 'a old\n')
        writeFileSync(join(dir, 'b.txt'), 'b old\n')
      },
      beforeIncoming: dir => {
        rmSync(join(dir, 'a.txt'), { force: true })
        rmSync(join(dir, 'b.txt'), { force: true })
        writeFileSync(join(dir, '.gitignore'), 'dist/\nnode_modules/\na.txt\nb.txt\n')
      },
    })
    const { runner, calls } = realGitRunner(env, (args) => {
      if (args[0] === 'install') {
        writeFileSync(join(checkout, 'a.txt'), 'personal a\n')
        writeFileSync(join(checkout, 'b.txt'), 'personal b\n')
        return { ok: false, status: 1, stdout: '', stderr: 'ENOSPC' }
      }
      if (args[0] === 'run' && args[1] === 'build') {
        touchDist(checkout)
        return { ...OK }
      }
      return { ...OK }
    }, checkout)
    const io = collect()
    expect(await runUpdate({
      packageRoot: checkout,
      currentVersion: '0.5.2',
      repo: source,
      env,
      runner,
      stdout: io.stdout,
      stderr: io.stderr,
    })).toBe(1)

    // Neither ignored file was touched and nothing was reset.
    expect(readFileSync(join(checkout, 'a.txt'), 'utf8')).toBe('personal a\n')
    expect(readFileSync(join(checkout, 'b.txt'), 'utf8')).toBe('personal b\n')
    const moved = git(['rev-parse', 'HEAD'], checkout)
    expect(moved).not.toBe(previous)
    expect(git(['rev-parse', 'main'], checkout)).toBe(moved)
    expect(calls.some(key => key.startsWith('git reset'))).toBe(false)
    expect(calls.some(key => key.startsWith('git checkout'))).toBe(false)

    // Both colliding paths are named in the guidance, and no manual reset recipe is printed
    // while a collision remains: the guarded retry is offered instead.
    const message = io.errors.join('\n')
    expect(message).toContain('untracked or ignored a.txt would be overwritten by the rollback')
    expect(message).toContain('untracked or ignored b.txt would be overwritten by the rollback')
    expect(message).toContain('Move or back up a.txt, b.txt before retrying.')
    expect(message).not.toContain('Roll back by hand with:')
    expect(message).toContain(`Retry the rollback with: dst update --rollback ${previous} (it repeats this collision check immediately before moving Git).`)
    expect(message).not.toContain('git stash')
    expect(message).not.toContain('git reset --hard')

    // The guarded retry re-runs the collision preflight before moving Git: with the files
    // still in place it refuses again, naming both, and leaves everything where it was.
    const retryBlocked = realGitRunner(env, () => ({ ...OK }), checkout)
    const blockedIo = collect()
    expect(await runUpdate({
      packageRoot: checkout,
      currentVersion: '0.5.2',
      repo: source,
      env,
      runner: retryBlocked.runner,
      stdout: blockedIo.stdout,
      stderr: blockedIo.stderr,
      rollback: previous,
    })).toBe(1)
    const blocked = blockedIo.errors.join('\n')
    expect(blocked).toContain('untracked or ignored a.txt would be overwritten by the rollback')
    expect(blocked).toContain('untracked or ignored b.txt would be overwritten by the rollback')
    expect(blocked).toContain('Move or back up a.txt, b.txt before retrying.')
    expect(blocked).toContain(`${moved.slice(0, 12)} was left where it was.`)
    expect(readFileSync(join(checkout, 'a.txt'), 'utf8')).toBe('personal a\n')
    expect(readFileSync(join(checkout, 'b.txt'), 'utf8')).toBe('personal b\n')
    expect(git(['rev-parse', 'HEAD'], checkout)).toBe(moved)
    expect(retryBlocked.calls.some(key => key.startsWith('git reset') || key.startsWith('git checkout'))).toBe(false)

    // With both files moved out of the way the same guarded retry lands: the branch is reset
    // back to the previous commit with --keep, the recreated contents survive aside, and the
    // old release's files are back.
    renameSync(join(checkout, 'a.txt'), join(checkout, 'a.saved'))
    renameSync(join(checkout, 'b.txt'), join(checkout, 'b.saved'))
    const retryOk = realGitRunner(env, (args) => {
      if (args[0] === 'run' && args[1] === 'build') {
        touchDist(checkout)
        return { ...OK }
      }
      return { ...OK }
    }, checkout)
    const okIo = collect()
    expect(await runUpdate({
      packageRoot: checkout,
      currentVersion: '0.5.2',
      repo: source,
      env,
      runner: retryOk.runner,
      stdout: okIo.stdout,
      stderr: okIo.stderr,
      rollback: previous,
    })).toBe(0)
    expect(git(['rev-parse', 'HEAD'], checkout)).toBe(previous)
    expect(git(['rev-parse', 'main'], checkout)).toBe(previous)
    expect(readFileSync(join(checkout, 'notes.txt'), 'utf8')).toBe('one\n')
    expect(readFileSync(join(checkout, 'a.txt'), 'utf8')).toBe('a old\n')
    expect(readFileSync(join(checkout, 'b.txt'), 'utf8')).toBe('b old\n')
    expect(readFileSync(join(checkout, 'a.saved'), 'utf8')).toBe('personal a\n')
    expect(readFileSync(join(checkout, 'b.saved'), 'utf8')).toBe('personal b\n')
    expect(okIo.lines.join('\n')).toContain(`Rolled back dst (checkout) to ${previous.slice(0, 12)}`)
    expect(retryOk.calls).toContain(`git checkout --detach --no-overwrite-ignore --quiet ${previous}`)
    expect(okIo.errors.filter(line => !line.startsWith('warning: using a non-default repository'))).toEqual([])
  }, 30_000)
})

describe('runUpdate: moved-checkout guidance and runnable rollback advice (Round-5 U05, U19)', () => {
  /** Real git for every git command; `npm` is scripted. */
  function realGitRunner(
    env: NodeJS.ProcessEnv,
    onNpm: (args: string[]) => UpdateRunnerResult,
  ): { runner: UpdateRunner; calls: string[] } {
    const calls: string[] = []
    const runner: UpdateRunner = async (cmd, args, opts) => {
      calls.push(`${cmd} ${args.join(' ')}`)
      if (cmd === 'npm' || cmd === 'pnpm') return onNpm(args)
      return await defaultRunner(cmd, args, { ...opts, env })
    }
    return { runner, calls }
  }

  /**
   * Release A tracks `a.txt` and `b.txt`; release B drops and ignores both, so a rollback has
   * to create them again over the ignored copies a failed install leaves behind.
   */
  function ignoredPairFixture(): ReturnType<typeof realRollbackFixture> {
    return realRollbackFixture({
      beforeOld: dir => {
        writeFileSync(join(dir, 'a.txt'), 'a old\n')
        writeFileSync(join(dir, 'b.txt'), 'b old\n')
      },
      beforeIncoming: dir => {
        rmSync(join(dir, 'a.txt'), { force: true })
        rmSync(join(dir, 'b.txt'), { force: true })
        writeFileSync(join(dir, '.gitignore'), 'dist/\nnode_modules/\na.txt\nb.txt\n')
      },
    })
  }

  it('treats a user commit made during the install as an incomplete scan and names both collisions (U05)', async () => {
    const { source, checkout, previous, env, git } = ignoredPairFixture()
    let wip = ''
    const { runner, calls } = realGitRunner(env, (args) => {
      if (args[0] === 'install') {
        // The editor saves both ignored files and commits on the branch while the install
        // runs: HEAD is no longer the commit this update moved to.
        writeFileSync(join(checkout, 'a.txt'), 'personal a\n')
        writeFileSync(join(checkout, 'b.txt'), 'personal b\n')
        git(['commit', '--quiet', '--allow-empty', '-m', 'wip'], checkout)
        wip = git(['rev-parse', 'HEAD'], checkout)
        return { ok: false, status: 1, stdout: '', stderr: 'ENOSPC' }
      }
      return { ...OK }
    })
    const io = collect()
    expect(await runUpdate({
      packageRoot: checkout,
      currentVersion: '0.5.2',
      repo: source,
      env,
      runner,
      stdout: io.stdout,
      stderr: io.stderr,
    })).toBe(1)

    expect(wip.length).toBeGreaterThan(0)
    expect(wip).not.toBe(previous)
    // Neither file was lost and nothing was reset or checked out.
    expect(readFileSync(join(checkout, 'a.txt'), 'utf8')).toBe('personal a\n')
    expect(readFileSync(join(checkout, 'b.txt'), 'utf8')).toBe('personal b\n')
    expect(git(['rev-parse', 'HEAD'], checkout)).toBe(wip)
    expect(calls.some(key => key.startsWith('git reset') || key.startsWith('git checkout --quiet'))).toBe(false)

    const message = io.errors.join('\n')
    // The moved HEAD is reported, and the incoming scan still ran from where HEAD is now, so
    // both ignored collisions are named rather than replaced by the HEAD mismatch.
    expect(message).toContain(`HEAD is now at ${wip.slice(0, 12)} instead of`)
    expect(message).toContain('untracked or ignored a.txt would be overwritten by the rollback')
    expect(message).toContain('untracked or ignored b.txt would be overwritten by the rollback')
    expect(message).toContain('Move or back up a.txt, b.txt before retrying.')
    expect(message).toContain(`HEAD is at ${wip.slice(0, 12)} on main and the previous commit is ${previous.slice(0, 12)}`)
    expect(message).toContain(`git branch before-rollback ${wip.slice(0, 12)}`)
    // An incomplete scan never prints the unguarded hand-run reset recipe: the guarded retry
    // is offered instead, and it re-runs the collision preflight before moving Git.
    expect(message).not.toContain('Roll back by hand with:')
    expect(message).toContain(`Retry the rollback with: dst update --rollback ${previous} (it repeats this collision check immediately before moving Git).`)
    expect(message).not.toContain('git reset --hard')
    expect(message).not.toContain('git stash')

    // The guarded retry refuses again, naming both paths and leaving HEAD where it is.
    const blocked = realGitRunner(env, () => ({ ...OK }))
    const blockedIo = collect()
    expect(await runUpdate({
      packageRoot: checkout,
      currentVersion: '0.5.2',
      repo: source,
      env,
      runner: blocked.runner,
      stdout: blockedIo.stdout,
      stderr: blockedIo.stderr,
      rollback: previous,
    })).toBe(1)
    const retryMessage = blockedIo.errors.join('\n')
    expect(retryMessage).toContain('untracked or ignored a.txt would be overwritten by the rollback')
    expect(retryMessage).toContain('untracked or ignored b.txt would be overwritten by the rollback')
    expect(retryMessage).toContain(`Move or back up a.txt, b.txt before retrying.`)
    expect(git(['rev-parse', 'HEAD'], checkout)).toBe(wip)
    expect(blocked.calls.some(key => key.startsWith('git reset') || key.startsWith('git checkout'))).toBe(false)
    expect(readFileSync(join(checkout, 'a.txt'), 'utf8')).toBe('personal a\n')
    expect(readFileSync(join(checkout, 'b.txt'), 'utf8')).toBe('personal b\n')
  }, 30_000)

  it('reports a branch switched during the install as an incomplete scan naming the intended branch (U05)', async () => {
    const { source, checkout, previous, env, git } = ignoredPairFixture()
    let switched = ''
    const { runner, calls } = realGitRunner(env, (args) => {
      if (args[0] === 'install') {
        writeFileSync(join(checkout, 'a.txt'), 'personal a\n')
        writeFileSync(join(checkout, 'b.txt'), 'personal b\n')
        // A second branch created at the moved commit: the checkout is no longer on the
        // branch this update fast-forwarded.
        git(['checkout', '--quiet', '-b', 'other'], checkout)
        switched = git(['rev-parse', '--abbrev-ref', 'HEAD'], checkout)
        return { ok: false, status: 1, stdout: '', stderr: 'ENOSPC' }
      }
      return { ...OK }
    })
    const io = collect()
    expect(await runUpdate({
      packageRoot: checkout,
      currentVersion: '0.5.2',
      repo: source,
      env,
      runner,
      stdout: io.stdout,
      stderr: io.stderr,
    })).toBe(1)

    expect(switched).toBe('other')
    expect(git(['rev-parse', '--abbrev-ref', 'HEAD'], checkout)).toBe('other')
    expect(calls.some(key => key.startsWith('git reset') || key.startsWith('git checkout --quiet'))).toBe(false)
    expect(readFileSync(join(checkout, 'a.txt'), 'utf8')).toBe('personal a\n')
    expect(readFileSync(join(checkout, 'b.txt'), 'utf8')).toBe('personal b\n')

    const message = io.errors.join('\n')
    expect(message).toContain('the checkout moved to branch other instead of branch main')
    expect(message).toContain('untracked or ignored a.txt would be overwritten by the rollback')
    expect(message).toContain('untracked or ignored b.txt would be overwritten by the rollback')
    expect(message).toContain('Move or back up a.txt, b.txt before retrying.')
    // The branch the rollback restores and both revisions are named.
    expect(message).toContain(`(the rollback restores branch main)`)
    expect(message).toContain(`the previous commit is ${previous.slice(0, 12)}`)
    expect(message).not.toContain('Roll back by hand with:')
    expect(message).toContain(`Retry the rollback with: dst update --rollback ${previous}`)
    expect(message).not.toContain('git reset --hard')
    expect(message).not.toContain('git stash')
  }, 30_000)

  it('restores the previous dist/ before printing the rollback guidance (U19)', async () => {
    const { source, checkout, previous, env, git } = realRollbackFixture({
      beforeIncoming: dir => {
        // The incoming release drops the file the old one tracked and starts ignoring it, so
        // a recreated copy is a rollback collision `git status` cannot see.
        rmSync(join(dir, 'notes.txt'), { force: true })
        writeFileSync(join(dir, '.gitignore'), 'dist/\nnode_modules/\nnotes.txt\n')
      },
    })
    // The linked checkout ships a working build before the update starts.
    expect(readFileSync(join(checkout, 'dist', 'cli.js'), 'utf8')).toBe('// built\n')
    const { runner, calls } = realGitRunner(env, (args) => {
      if (args[0] === 'run' && args[1] === 'build') {
        // The forward build cleans dist/ (as `npm run clean` does) and then fails, while the
        // working tree gains the ignored file the rollback would overwrite.
        rmSync(join(checkout, 'dist'), { recursive: true, force: true })
        writeFileSync(join(checkout, 'notes.txt'), 'personal\n')
        return { ok: false, status: 1, stdout: '', stderr: 'tsc failed' }
      }
      return { ...OK }
    })
    const io = collect()
    expect(await runUpdate({
      packageRoot: checkout,
      currentVersion: '0.5.2',
      repo: source,
      env,
      runner,
      stdout: io.stdout,
      stderr: io.stderr,
    })).toBe(1)

    // The rollback stopped on the collision before rebuilding, yet the pre-update build is
    // back: `dst` / `dsh-tui` run from `dist/cli.js`, so the advised retry can execute.
    expect(calls.some(key => key.startsWith('git reset'))).toBe(false)
    expect(existsSync(join(checkout, 'dist', 'cli.js'))).toBe(true)
    expect(readFileSync(join(checkout, 'dist', 'cli.js'), 'utf8')).toBe('// built\n')
    expect(readFileSync(join(checkout, 'notes.txt'), 'utf8')).toBe('personal\n')
    expect(git(['rev-parse', 'HEAD'], checkout)).not.toBe(previous)

    const message = io.errors.join('\n')
    expect(message).toContain('rollback stopped before touching git: untracked or ignored notes.txt would be overwritten by the rollback')
    expect(message).toContain('Restored the previous dist/ so dst stays runnable.')
    expect(message).toContain(`Retry the rollback with: dst update --rollback ${previous}`)
    expect(message).not.toContain('git reset --hard')
    expect(message).not.toContain('git stash')
  }, 30_000)
})

describe('runUpdate: SIGINT/SIGTERM handling', () => {
  it('installs SIGINT/SIGTERM handlers for the run, detaches them, and aborts the global flow on a signal', async () => {
    const baselineInt = new Set(process.listeners('SIGINT'))
    const baselineTerm = new Set(process.listeners('SIGTERM'))
    const baselineIntCount = process.listenerCount('SIGINT')
    const baselineTermCount = process.listenerCount('SIGTERM')

    // First run: handlers are present while the clone exists and gone afterwards.
    const root = globalRoot()
    let duringInt = 0
    let duringTerm = 0
    let cloneDir = ''
    let tempDir = ''
    const first = scripted(
      [
        ['git ls-remote', { stdout: lsRemoteOutput('v0.4.0') }],
        ['npm pack', { ok: false, status: 1, stdout: '', stderr: 'pack failed' }],
      ],
      call => {
        if (call.cmd === 'git' && call.args[0] === 'clone') {
          cloneDir = call.args.at(-1) ?? ''
          tempDir = join(cloneDir, '..')
          mkdirSync(cloneDir, { recursive: true })
          writeFileSync(join(cloneDir, 'package.json'), JSON.stringify({ name: 'dsh-tui', version: '0.4.1' }))
        }
        duringInt = process.listenerCount('SIGINT')
        duringTerm = process.listenerCount('SIGTERM')
      },
    )
    const io = collect()
    expect(await runUpdate({
      packageRoot: root, currentVersion: '0.3.2', env: {}, runner: first.runner, stdout: io.stdout, stderr: io.stderr,
    })).toBe(1)
    expect(duringInt).toBe(baselineIntCount + 1)
    expect(duringTerm).toBe(baselineTermCount + 1)
    expect(process.listenerCount('SIGINT')).toBe(baselineIntCount)
    expect(process.listenerCount('SIGTERM')).toBe(baselineTermCount)
    expect(tempDir.length).toBeGreaterThan(0)
    expect(existsSync(tempDir)).toBe(false)

    // Second run: invoking the installed SIGINT handler as Ctrl-C would aborts the run —
    // nothing more is installed, the temp dir goes, "Updated" is never printed, and the
    // exit code is the shell's SIGINT status (130) rather than a silent success.
    const root2 = globalRoot()
    let cloneDir2 = ''
    let tempDir2 = ''
    const second = scripted(
      [
        ['git ls-remote', { stdout: lsRemoteOutput('v0.4.0') }],
        ['npm pack', { stdout: 'dsh-tui-0.4.0.tgz\n' }],
      ],
      call => {
        if (call.cmd === 'git' && call.args[0] === 'clone') {
          cloneDir2 = call.args.at(-1) ?? ''
          tempDir2 = join(cloneDir2, '..')
          mkdirSync(cloneDir2, { recursive: true })
          writeFileSync(join(cloneDir2, 'package.json'), JSON.stringify({ name: 'dsh-tui', version: '0.4.1' }))
        }
        if (call.cmd === 'npm' && call.args[0] === 'pack') {
          const handler = process.listeners('SIGINT').find(listener => !baselineInt.has(listener))
          expect(handler).toBeDefined()
          ;(handler as () => void)()
        }
      },
    )
    const io2 = collect()
    expect(await runUpdate({
      packageRoot: root2, currentVersion: '0.3.2', env: {}, runner: second.runner, stdout: io2.stdout, stderr: io2.stderr,
    })).toBe(130)
    expect(io2.lines).toEqual([])
    expect(io2.errors).toEqual(['update interrupted (SIGINT)'])
    // Nothing was installed globally after the signal, and the temp clone is gone.
    expect(second.calls.some(call => call.cmd === 'npm' && call.args[0] === 'install' && call.args.includes('-g'))).toBe(false)
    expect(tempDir2.length).toBeGreaterThan(0)
    expect(existsSync(tempDir2)).toBe(false)
    // The handlers were detached even though the run was interrupted.
    expect(process.listeners('SIGINT').every(listener => baselineInt.has(listener))).toBe(true)
    expect(process.listeners('SIGTERM').every(listener => baselineTerm.has(listener))).toBe(true)
  })

  it('aborts a checkout build on SIGINT delivered to this process and rolls the checkout back', async () => {
    const HEAD = HEAD_COMMIT
    const root = checkoutRoot('0.5.0')
    const calls: Call[] = []
    let buildCalls = 0
    /** Where HEAD points and where `refs/heads/main` points; `detached` until re-attached. */
    let headCommit = HEAD
    let branchTip = HEAD
    let detached = false
    const runner: UpdateRunner = (cmd, args, opts) => {
      calls.push({ cmd, args: [...args], ...(opts.cwd === undefined ? {} : { cwd: opts.cwd }) })
      const key = `${cmd} ${args.join(' ')}`
      if (key.startsWith('git ls-remote')) return { ...OK, stdout: lsRemoteOutput('v0.5.0') }
      if (key === 'git --version') return { ...OK, stdout: 'git version 2.39.2\n' }
      if (key === 'git symbolic-ref --quiet --short HEAD') {
        return detached ? { ok: false, status: 1, stdout: '', stderr: '' } : { ...OK, stdout: 'main\n' }
      }
      if (key === 'git rev-parse HEAD') return { ...OK, stdout: `${headCommit}\n` }
      if (key === 'git rev-parse --verify --quiet refs/heads/main') return { ...OK, stdout: `${branchTip}\n` }
      if (key === 'git merge --ff-only --no-overwrite-ignore FETCH_HEAD') {
        branchTip = MOVED_COMMIT
        headCommit = MOVED_COMMIT
        return { ...OK }
      }
      if (key === `git checkout --detach --no-overwrite-ignore --quiet ${HEAD}`) {
        headCommit = HEAD
        detached = true
        return { ...OK }
      }
      if (key === 'git checkout --no-overwrite-ignore --quiet main') {
        headCommit = branchTip
        detached = false
        return { ...OK }
      }
      if (key.startsWith('git update-ref -m dst update rollback refs/heads/main ')) {
        const target = args[args.length - 2]
        if (args[args.length - 1] !== branchTip || target === undefined) {
          return { ok: false, status: 1, stdout: '', stderr: 'fatal: cannot lock ref' }
        }
        branchTip = target
        return { ...OK }
      }
      if (key === 'git symbolic-ref HEAD refs/heads/main') {
        detached = false
        return { ...OK }
      }
      if (key === `git reset --keep ${HEAD}`) {
        headCommit = HEAD
        branchTip = HEAD
        return { ...OK }
      }
      if (key === 'npm run build') {
        buildCalls += 1
        if (buildCalls === 1) {
          // The async child is still running when SIGINT reaches this process alone; the
          // abort signal is what stops it and lets the call settle.
          return new Promise<UpdateRunnerResult>((resolve) => {
            process.kill(process.pid, 'SIGINT')
            opts.signal?.addEventListener('abort', () => {
              resolve({ ok: false, status: null, stdout: '', stderr: '', error: 'interrupted' })
            }, { once: true })
          })
        }
        touchDist(root)
      }
      return { ...OK }
    }
    const io = collect()
    expect(await runUpdate({
      packageRoot: root, currentVersion: '0.4.0', env: {}, runner, stdout: io.stdout, stderr: io.stderr,
    })).toBe(130)
    // No success was reported; the rollback ran with the plain runner and rebuilt dist.
    expect(io.lines).toEqual([])
    expect(io.errors).toEqual([`update interrupted (SIGINT); rolled back to ${HEAD.slice(0, 12)} and rebuilt`])
    const keys = calls.map(callKey)
    // The rollback ran with the plain runner: detached checkout at previousHead, CAS branch
    // update and a protected `git checkout` re-attach (v0.6.5 N10, never `git symbolic-ref`),
    // verified back at previousHead, then rebuilt.
    expect(keys).toContain(`git checkout --detach --no-overwrite-ignore --quiet ${HEAD}`)
    expect(keys).toContain(`git update-ref -m dst update rollback refs/heads/main ${HEAD} ${MOVED_COMMIT}`)
    expect(keys).toContain('git checkout --no-overwrite-ignore --quiet main')
    expect(keys).not.toContain('git symbolic-ref HEAD refs/heads/main')
    expect(keys.at(-1)).toBe('npm run build')
  })

  it('aborts a global install on SIGTERM delivered to this process, cleans up and never reports Updated', async () => {
    const root = globalRoot()
    const calls: Call[] = []
    let cloneDir = ''
    let tempDir = ''
    const runner: UpdateRunner = (cmd, args, opts) => {
      calls.push({ cmd, args: [...args], ...(opts.cwd === undefined ? {} : { cwd: opts.cwd }) })
      const key = `${cmd} ${args.join(' ')}`
      if (key === 'npm prefix -g') return { ...OK, stdout: `${globalPrefixFor(root)}\n` }
      if (key.startsWith('git ls-remote')) return { ...OK, stdout: lsRemoteOutput('v0.4.0') }
      if (key.startsWith('git clone')) {
        cloneDir = args.at(-1) ?? ''
        tempDir = join(cloneDir, '..')
        mkdirSync(cloneDir, { recursive: true })
        writeFileSync(join(cloneDir, 'package.json'), JSON.stringify({ name: 'dsh-tui', version: '0.4.1' }))
        return { ...OK }
      }
      if (key.startsWith('npm pack')) return { ...OK, stdout: 'dsh-tui-0.4.0.tgz\n' }
      if (key.startsWith('npm install -g')) {
        return new Promise<UpdateRunnerResult>((resolve) => {
          process.kill(process.pid, 'SIGTERM')
          opts.signal?.addEventListener('abort', () => {
            resolve({ ok: false, status: null, stdout: '', stderr: '', error: 'interrupted' })
          }, { once: true })
        })
      }
      return { ...OK }
    }
    const io = collect()
    expect(await runUpdate({
      packageRoot: root, currentVersion: '0.3.2', env: {}, runner, stdout: io.stdout, stderr: io.stderr,
    })).toBe(143)
    expect(io.lines).toEqual([])
    expect(io.errors).toEqual(['update interrupted (SIGTERM)'])
    expect(tempDir.length).toBeGreaterThan(0)
    expect(existsSync(cloneDir)).toBe(false)
    expect(existsSync(tempDir)).toBe(false)
  })
})

describe('runUpdate: prerelease current versions', () => {
  it('parses the major.minor.patch base of a prerelease version', () => {
    expect(parseBaseSemver('0.6.0-rc.1')).toEqual([0, 6, 0])
    expect(parseBaseSemver('v0.6.0-rc.1')).toEqual([0, 6, 0])
    expect(parseBaseSemver('0.6.0+build.5')).toEqual([0, 6, 0])
    expect(parseBaseSemver('0.6.0')).toEqual([0, 6, 0])
    for (const bad of ['', 'latest', '0.6', '0.6.0rc1', 'v-1.0.0']) {
      expect(parseBaseSemver(bad), bad).toBeUndefined()
    }
  })

  it('never downgrades a prerelease to an older stable release, but offers the stable of its own base', async () => {
    const root = globalRoot()
    const { runner, calls } = scripted([['git ls-remote', { stdout: lsRemoteOutput('v0.5.0') }]])
    const plain = collect()
    expect(await runUpdate({
      packageRoot: root, currentVersion: '0.6.0-rc.1', check: true, runner, stdout: plain.stdout, stderr: plain.stderr,
    })).toBe(0)
    expect(plain.lines).toEqual(['dst 0.6.0-rc.1 is up to date'])

    const json = collect()
    expect(await runUpdate({
      packageRoot: root, currentVersion: '0.6.0-rc.1', check: true, json: true, runner, stdout: json.stdout, stderr: json.stderr,
    })).toBe(0)
    expect(JSON.parse(json.lines.join('\n'))).toMatchObject({ upToDate: true, targetRef: 'v0.5.0' })

    // A real update short-circuits too: nothing is cloned.
    const shortCircuit = collect()
    expect(await runUpdate({
      packageRoot: root, currentVersion: '0.6.0-rc.1', runner, stdout: shortCircuit.stdout, stderr: shortCircuit.stderr,
    })).toBe(0)
    expect(shortCircuit.lines).toEqual(['dst 0.6.0-rc.1 is up to date'])
    expect(calls.some(call => call.cmd === 'git' && call.args[0] === 'clone')).toBe(false)

    // The stable release of the same base (`0.6.0`) IS an upgrade over `0.6.0-rc.1`.
    const newer = scripted([['git ls-remote', { stdout: lsRemoteOutput('v0.6.0') }]])
    const offered = collect()
    expect(await runUpdate({
      packageRoot: root, currentVersion: '0.6.0-rc.1', check: true, runner: newer.runner, stdout: offered.stdout, stderr: offered.stderr,
    })).toBe(0)
    expect(offered.lines).toEqual(['dst 0.6.0-rc.1 -> 0.6.0 available (run `dst update`)'])
  })
})

describe('runUpdate: credential checks across URL schemes and --json failures', () => {
  it('rejects credentials in any scheme:// segment, including git remote helpers and git+ shorthands', () => {
    const empty = globalRoot()
    for (const repo of [
      'https::https://ghp_SECRET@host/repo.git',
      'ssh://user:pw-marker-999@host/repo.git',
      'https://token-marker-999@host/repo.git',
      // npm's `git+` shorthands wrap the same schemes: `git+https://TOKEN@host` carries a
      // token exactly like the bare https URL, and `git+ssh://user:pass@host` a password.
      'git+https://ghp_SECRET@github.com/org/repo.git',
      'git+ssh://user:SECRET@host/repo.git',
      'GIT+HTTPS://token-marker-999@github.com/org/repo.git',
    ]) {
      let caught: unknown
      try {
        resolveRepoUrl({ repo, packageRoot: empty, env: {} })
      } catch (error) {
        caught = error
      }
      expect(caught, repo).toBeInstanceOf(UpdateInputError)
      const message = (caught as Error).message
      expect(message).toContain('must not embed credentials')
      expect(message).not.toContain('ghp_SECRET')
      expect(message).not.toContain('pw-marker-999')
      expect(message).not.toContain('token-marker-999')
      expect(message).not.toContain(repo)
    }
    // Normal ssh forms stay allowed: scp-like, the ssh:// `git@` user, and an `@` that sits
    // in the URL path rather than in the userinfo.
    expect(resolveRepoUrl({ repo: 'git@github.com:fizban007/dsh-tui.git', packageRoot: empty, env: {} }))
      .toBe('git@github.com:fizban007/dsh-tui.git')
    expect(resolveRepoUrl({ repo: 'ssh://git@github.com/fizban007/dsh-tui.git', packageRoot: empty, env: {} }))
      .toBe('ssh://git@github.com/fizban007/dsh-tui.git')
    expect(resolveRepoUrl({ repo: 'https://example.com/~user@host/repo.git', packageRoot: empty, env: {} }))
      .toBe('https://example.com/~user@host/repo.git')
    // A `git+` URL without credentials is an ordinary repository URL.
    expect(resolveRepoUrl({ repo: 'git+ssh://git@github.com/fizban007/dsh-tui.git', packageRoot: empty, env: {} }))
      .toBe('git+ssh://git@github.com/fizban007/dsh-tui.git')
    expect(resolveRepoUrl({ repo: 'git+https://github.com/fizban007/dsh-tui.git', packageRoot: empty, env: {} }))
      .toBe('git+https://github.com/fizban007/dsh-tui.git')
  })

  it('exits 2 for a git+ credential URL, plain and JSON, without echoing the token anywhere', async () => {
    const root = globalRoot()
    for (const [repo, secret] of [
      ['git+https://SECRET_TOKEN@github.com/org/repo.git', 'SECRET_TOKEN'],
      ['git+ssh://user:SECRET@host/repo.git', 'SECRET'],
    ] as const) {
      const { runner, calls } = scripted()
      const io = collect()
      expect(await runUpdate({
        packageRoot: root, repo, runner, stdout: io.stdout, stderr: io.stderr,
      })).toBe(2)
      const printed = io.errors.join('\n')
      expect(printed).toContain('must not embed credentials')
      expect(printed).not.toContain(secret)
      expect(io.lines.join('\n')).not.toContain(secret)
      expect(calls).toHaveLength(0)

      const jsonIo = collect()
      expect(await runUpdate({
        packageRoot: root, repo, json: true, runner, stdout: jsonIo.stdout, stderr: jsonIo.stderr,
      })).toBe(2)
      expect(jsonIo.errors).toEqual([])
      const parsed = JSON.parse(jsonIo.lines.join('\n')) as { ok: boolean; error: string }
      expect(parsed.ok).toBe(false)
      expect(JSON.stringify(parsed)).not.toContain(secret)
    }
  })

  it('warns about an explicit non-default --repo on stderr in text mode, and never for the default', async () => {
    const root = globalRoot()
    const repo = 'git@example.com:fork/dsh-tui.git'
    const { runner } = scripted([['git ls-remote', { stdout: lsRemoteOutput('v0.4.0') }]])
    const io = collect()
    expect(await runUpdate({
      packageRoot: root, currentVersion: '0.3.2', check: true, repo, runner, stdout: io.stdout, stderr: io.stderr,
    })).toBe(0)
    expect(io.errors).toEqual([`warning: using a non-default repository: ${repo}`])
    expect(io.lines).toEqual(['dst 0.3.2 -> 0.4.0 available (run `dst update`)'])

    // The default repository (or no `--repo` at all) is not a warning.
    const quiet = collect()
    expect(await runUpdate({
      packageRoot: root, currentVersion: '0.3.2', check: true, repo: DEFAULT_UPDATE_REPO, runner, stdout: quiet.stdout, stderr: quiet.stderr,
    })).toBe(0)
    expect(quiet.errors).toEqual([])
    const quietAbsent = collect()
    expect(await runUpdate({
      packageRoot: root, currentVersion: '0.3.2', check: true, runner, stdout: quietAbsent.stdout, stderr: quietAbsent.stderr,
    })).toBe(0)
    expect(quietAbsent.errors).toEqual([])

    // In JSON mode there is no stderr line: the check report carries the warning field.
    const json = collect()
    expect(await runUpdate({
      packageRoot: root, currentVersion: '0.3.2', check: true, json: true, repo, runner, stdout: json.stdout, stderr: json.stderr,
    })).toBe(0)
    expect(json.errors).toEqual([])
    expect(JSON.parse(json.lines.join('\n'))).toMatchObject({
      mode: 'global',
      warning: `using a non-default repository: ${repo}`,
      repoUrl: repo,
    })
  })

  it('exits 2 for a remote-helper credential URL without echoing the secret, plain and JSON', async () => {
    const root = globalRoot()
    const { runner, calls } = scripted()
    const io = collect()
    const code = await runUpdate({
      packageRoot: root,
      repo: 'https::https://ghp_SECRET@host/repo.git',
      runner,
      stdout: io.stdout,
      stderr: io.stderr,
    })
    expect(code).toBe(2)
    expect(io.errors.join('\n')).toContain('must not embed credentials')
    expect(io.errors.join('\n')).not.toContain('ghp_SECRET')
    expect(calls).toHaveLength(0)

    const jsonIo = collect()
    expect(await runUpdate({
      packageRoot: root,
      repo: 'https::https://ghp_SECRET@host/repo.git',
      json: true,
      runner,
      stdout: jsonIo.stdout,
      stderr: jsonIo.stderr,
    })).toBe(2)
    expect(jsonIo.errors).toEqual([])
    const parsed = JSON.parse(jsonIo.lines.join('\n')) as { ok: boolean; error: string }
    expect(parsed.ok).toBe(false)
    expect(parsed.error).toContain('must not embed credentials')
    expect(JSON.stringify(parsed)).not.toContain('ghp_SECRET')
  })

  it('emits { ok: false, error } as JSON when --json is given and a step fails', async () => {
    const root = globalRoot()
    const { runner } = scripted([['git ls-remote', { ok: false, status: 128, stderr: 'Could not resolve host' }]])
    const io = collect()
    expect(await runUpdate({
      packageRoot: root, currentVersion: '0.3.2', json: true, runner, stdout: io.stdout, stderr: io.stderr,
    })).toBe(1)
    // The failure is machine-readable on stdout, never human text the JSON consumer cannot parse.
    expect(io.errors).toEqual([])
    expect(JSON.parse(io.lines.join('\n'))).toEqual({
      ok: false,
      error: `git ls-remote ${DEFAULT_UPDATE_REPO} failed: Could not resolve host`,
    })
  })

  it('says there are no release tags instead of calling main a newer version', async () => {
    const root = globalRoot()
    const { runner } = scripted([['git ls-remote', { stdout: lsRemoteOutput('nightly') }]])
    const io = collect()
    expect(await runUpdate({
      packageRoot: root, currentVersion: '0.4.0', check: true, runner, stdout: io.stdout, stderr: io.stderr,
    })).toBe(0)
    expect(io.lines).toEqual(['no release tags found; will track main'])
  })
  it('rejects credentials hidden before a fragment or query, and repeated git+ prefixes, without echoing them', async () => {
    const empty = globalRoot()
    const rejected = [
      // The credential sits before a fragment/query that itself carries a scheme: only
      // scanning EVERY `://` occurrence finds it.
      'https://SECRET_TOKEN@evil.com/r.git#http://x',
      'https://SECRET_TOKEN@evil.com/r.git?next=https://ok',
      // npm git shorthand with more than one `git+` prefix.
      'git+git+https://SECRET_TOKEN@evil.com/r.git',
      'git+git+ssh://user:SECRET@evil.com/r.git',
    ] as const
    for (const repo of rejected) {
      let caught: unknown
      try {
        resolveRepoUrl({ repo, packageRoot: empty, env: {} })
      } catch (error) {
        caught = error
      }
      expect(caught, repo).toBeInstanceOf(UpdateInputError)
      expect((caught as Error).message).toContain('must not embed credentials')
      expect((caught as Error).message).not.toContain('SECRET')
      expect((caught as Error).message).not.toContain(repo)

      const { runner, calls } = scripted()
      const io = collect()
      expect(await runUpdate({
        packageRoot: empty, repo, runner, stdout: io.stdout, stderr: io.stderr,
      })).toBe(2)
      expect(calls).toHaveLength(0)
      expect(io.errors.join('\n')).toContain('must not embed credentials')
      expect(io.errors.join('\n')).not.toContain('SECRET')

      const jsonIo = collect()
      expect(await runUpdate({
        packageRoot: empty, repo, json: true, runner, stdout: jsonIo.stdout, stderr: jsonIo.stderr,
      })).toBe(2)
      const printed = jsonIo.lines.join('\n')
      expect(printed).not.toContain('SECRET')
      expect(JSON.parse(printed).ok).toBe(false)
    }
    // Benign URLs that merely contain a second scheme in a fragment/query stay allowed, as
    // do repeated `git+` prefixes without any credential.
    expect(resolveRepoUrl({ repo: 'https://evil.com/r.git#http://x', packageRoot: empty, env: {} }))
      .toBe('https://evil.com/r.git#http://x')
    expect(resolveRepoUrl({ repo: 'https://evil.com/r.git?next=https://ok', packageRoot: empty, env: {} }))
      .toBe('https://evil.com/r.git?next=https://ok')
    expect(resolveRepoUrl({ repo: 'git+git+https://github.com/org/repo.git', packageRoot: empty, env: {} }))
      .toBe('git+git+https://github.com/org/repo.git')
  })

  it('rejects a multi-@ userinfo (ssh and git+ shorthands) without echoing the password', async () => {
    const empty = globalRoot()
    for (const repo of [
      // `user@foo:SECRET_PASS@evil.com` is one userinfo ending at the LAST `@` of the authority:
      // stopping at the first `@` saw no `:` in `user` and accepted the URL.
      'ssh://user@foo:SECRET_PASS@evil.com/r.git',
      'git+ssh://user@foo:SECRET_PASS@evil.com/r.git',
      'GIT+SSH://user@foo:SECRET_PASS@evil.com/r.git',
    ]) {
      let caught: unknown
      try {
        resolveRepoUrl({ repo, packageRoot: empty, env: {} })
      } catch (error) {
        caught = error
      }
      expect(caught, repo).toBeInstanceOf(UpdateInputError)
      const message = (caught as Error).message
      expect(message).toContain('must not embed credentials')
      expect(message).not.toContain('SECRET_PASS')
      expect(message).not.toContain(repo)

      const { runner, calls } = scripted()
      const io = collect()
      expect(await runUpdate({
        packageRoot: empty, repo, runner, stdout: io.stdout, stderr: io.stderr,
      })).toBe(2)
      expect(calls).toHaveLength(0)
      expect(io.errors.join('\n')).toContain('must not embed credentials')
      expect(io.errors.join('\n')).not.toContain('SECRET_PASS')

      const jsonIo = collect()
      expect(await runUpdate({
        packageRoot: empty, repo, json: true, runner, stdout: jsonIo.stdout, stderr: jsonIo.stderr,
      })).toBe(2)
      const printed = jsonIo.lines.join('\n')
      expect(printed).not.toContain('SECRET_PASS')
      expect(JSON.parse(printed).ok).toBe(false)
    }
    // The ordinary single-`@` ssh user (and a `user@host` in a path) stay allowed.
    expect(resolveRepoUrl({ repo: 'ssh://git@github.com/fizban007/dsh-tui.git', packageRoot: empty, env: {} }))
      .toBe('ssh://git@github.com/fizban007/dsh-tui.git')
    expect(resolveRepoUrl({ repo: 'https://example.com/~user@host/repo.git', packageRoot: empty, env: {} }))
      .toBe('https://example.com/~user@host/repo.git')
  })

  it('keeps a passwordless ssh user readable while redacting real credentials in warnings and JSON reports', async () => {
    const root = globalRoot()
    // `ssh://git@host` is a legitimate repository URL (a user name, no password), so it is
    // accepted — and it stays readable wherever the URL is printed: redacting the user name
    // would name a repository nobody can recognise. Real credentials (a `user:pass@`, any
    // HTTP(S) userinfo, a sensitive query value) are still redacted; see the `displayRepoUrl`
    // tests below for the full matrix.
    const repo = 'ssh://git@example.com/fork/dsh-tui.git'
    const { runner } = scripted([['git ls-remote', { stdout: lsRemoteOutput('v0.4.0') }]])
    const io = collect()
    expect(await runUpdate({
      packageRoot: root, currentVersion: '0.3.2', check: true, repo, runner, stdout: io.stdout, stderr: io.stderr,
    })).toBe(0)
    expect(io.errors).toEqual(['warning: using a non-default repository: ssh://git@example.com/fork/dsh-tui.git'])

    const json = collect()
    expect(await runUpdate({
      packageRoot: root, currentVersion: '0.3.2', check: true, json: true, repo, runner, stdout: json.stdout, stderr: json.stderr,
    })).toBe(0)
    const report = JSON.parse(json.lines.join('\n')) as { repoUrl: string; warning: string }
    expect(report.repoUrl).toBe('ssh://git@example.com/fork/dsh-tui.git')
    expect(report.warning).toBe('using a non-default repository: ssh://git@example.com/fork/dsh-tui.git')
  })

  it('rejects loose-scheme HTTP(S) credential URLs (no literal //) without echoing the secret', async () => {
    const empty = globalRoot()
    // WHATWG `new URL` accepts an http(s) authority with zero or backslash separators
    // (`https:user:pass@host`, `https:/\user:pass@host`, `https:\\user:pass@host`); none of
    // those carries a `://` for the scheme scan to find, yet each still sends a credential.
    const rejected = [
      'https:/\\user:SECRET@host/repo.git',
      'https:\\\\user:SECRET@host/repo.git',
      'https:user:SECRET@host/repo.git',
      'git+https:/\\user:SECRET@host/repo.git',
      'git+https:user:SECRET@host/repo.git',
      'GIT+HTTPS:\\\\user:SECRET@host/repo.git',
    ] as const
    for (const repo of rejected) {
      let caught: unknown
      try {
        resolveRepoUrl({ repo, packageRoot: empty, env: {} })
      } catch (error) {
        caught = error
      }
      expect(caught, repo).toBeInstanceOf(UpdateInputError)
      const message = (caught as Error).message
      expect(message).toContain('must not embed credentials')
      expect(message).not.toContain('SECRET')
      expect(message).not.toContain(repo)

      const { runner, calls } = scripted()
      const io = collect()
      expect(await runUpdate({
        packageRoot: empty, repo, runner, stdout: io.stdout, stderr: io.stderr,
      })).toBe(2)
      expect(calls).toHaveLength(0)
      expect(io.errors.join('\n')).toContain('must not embed credentials')
      expect(io.errors.join('\n')).not.toContain('SECRET')

      const jsonIo = collect()
      expect(await runUpdate({
        packageRoot: empty, repo, json: true, runner, stdout: jsonIo.stdout, stderr: jsonIo.stderr,
      })).toBe(2)
      expect(calls).toHaveLength(0)
      const printed = jsonIo.lines.join('\n')
      expect(printed).not.toContain('SECRET')
      expect(JSON.parse(printed).ok).toBe(false)
    }
    // Passwordless ssh and scp-like remotes stay allowed, as do plain http(s) URLs with no
    // userinfo (and an `@` in the path).
    for (const allowed of [
      'ssh://git@github.com/fizban007/dsh-tui.git',
      'git@github.com:fizban007/dsh-tui.git',
      'git+https://github.com/fizban007/dsh-tui.git',
      'https://example.com/fizban007/dsh-tui.git',
      'https://example.com/~user@host/repo.git',
    ]) {
      expect(resolveRepoUrl({ repo: allowed, packageRoot: empty, env: {} }), allowed).toBe(allowed)
    }
  })

  it('scans a pathological repeated "+" repository token in linear time (ReDoS regression)', async () => {
    // `LOOSE_HTTP_CREDENTIALS` must keep `+` out of its inner scheme class: with
    // `(?:[a-z][a-z0-9+.-]*\+)*` every `+` in a non-matching token like `a+a+a+…@` could be
    // consumed either inside the class or as the `git+` prefix separator, so the scan
    // backtracked exponentially (7.8 s for 30 repeats). `'a+'.repeat(30) + '@'` carries no
    // credential, so validation accepts it; the scripted runner makes the rest of the run
    // local, leaving the credential scan as the only measurable cost.
    const token = 'a+'.repeat(30) + '@'
    const root = globalRoot()
    const { runner, calls } = scripted()
    const io = collect()
    const startedAt = performance.now()
    const code = await runUpdate({
      packageRoot: root, repo: token, check: true, json: true, runner, stdout: io.stdout, stderr: io.stderr,
    })
    const elapsed = performance.now() - startedAt
    expect(code).toBe(0)
    // Linear scan: the nested-quantifier version took seconds, so either budget still fails loudly.
    expect(elapsed).toBeLessThan(ciBudget(50, 250))
    const report = JSON.parse(io.lines.join('\n')) as { repoUrl: string; warning?: string }
    expect(report.repoUrl).toBe(token)
    expect(calls.some(call => call.cmd === 'git' && call.args[0] === 'ls-remote')).toBe(true)
  })

  it('still strips repeated git+ prefixes around a loose-scheme credential URL', () => {
    // The `+`-free inner class must not weaken the rule: any number of `git+` prefixes in
    // front of a loose `https:` userinfo is still a credential.
    for (const repo of [
      'git+https:user:SECRET@host/repo.git',
      'git+git+https:user:SECRET@host/repo.git',
      'git+git+git+https:/\\user:SECRET@host/repo.git',
    ]) {
      let caught: unknown
      try {
        resolveRepoUrl({ repo, packageRoot: globalRoot(), env: {} })
      } catch (error) {
        caught = error
      }
      expect(caught, repo).toBeInstanceOf(UpdateInputError)
      expect((caught as Error).message).toContain('must not embed credentials')
    }
  })
})

describe('runUpdate: interrupt-time rollback and rollback reinstall failures (M3, L3)', () => {

  const HEAD = HEAD_COMMIT
  const MOVED = MOVED_COMMIT

  /**
   * A checkout runner modelling git's branch/HEAD state across the update and its rollback.
   * `onMerge` runs inside the merge command (so a test can deliver a signal at that exact
   * moment); `onAfterMove` runs inside the post-merge `rev-parse HEAD` read (the `afterMove`
   * probe); `mergeMoves: false` models an interrupted merge that never moved HEAD;
   * `stubbornReset` makes the protected detached checkout claim success without moving HEAD back.
   */
  function statefulCheckout(options: {
    root: string
    onMerge?: () => Promise<void> | void
    onAfterMove?: () => Promise<void> | void
    mergeMoves?: boolean
    buildFails?: boolean
    /** Replaces the `npm run build` response (e.g. a build interrupted mid-clean). */
    onBuild?: () => Promise<UpdateRunnerResult> | UpdateRunnerResult
    /** The write-time-protected detached checkout claims success without moving HEAD. */
    stubbornReset?: boolean
    lockfile?: boolean
    reinstallFails?: boolean
  }): { runner: UpdateRunner; calls: Call[] } {
    const calls: Call[] = []
    /** Where HEAD points (the commit). */
    let headCommit = HEAD
    /** Where `refs/heads/main` points. */
    let branchTip = HEAD
    /** Whether HEAD is detached (between the protected checkout and symbolic-ref re-attach). */
    let detached = false
    let revParses = 0
    let frozenInstalls = 0
    const runner: UpdateRunner = (cmd, args) => {
      calls.push({ cmd, args: [...args] })
      const key = `${cmd} ${args.join(' ')}`
      if (key.startsWith('git ls-remote')) return { ...OK, stdout: lsRemoteOutput('v0.5.0') }
      if (key === 'git --version') return { ...OK, stdout: 'git version 2.39.2\n' }
      if (key === 'git status --porcelain') return { ...OK, stdout: '' }
      if (key === 'git symbolic-ref --quiet --short HEAD') {
        return detached ? { ok: false, status: 1, stdout: '', stderr: '' } : { ...OK, stdout: 'main\n' }
      }
      if (key === 'git rev-parse HEAD') {
        revParses += 1
        const headOut = `${headCommit}\n`
        // The second read is the post-move check right after the merge/checkout.
        if (revParses === 2 && options.onAfterMove !== undefined) {
          const hook = options.onAfterMove
          return Promise.resolve(hook()).then(() => ({ ...OK, stdout: headOut }))
        }
        return { ...OK, stdout: headOut }
      }
      if (key === 'git merge --ff-only --no-overwrite-ignore FETCH_HEAD' || key === 'git merge --ff-only FETCH_HEAD') {
        const moves = options.mergeMoves !== false
        if (options.onMerge !== undefined) {
          const hook = options.onMerge
          return Promise.resolve(hook()).then(() => {
            if (moves) {
              branchTip = MOVED
              headCommit = MOVED
            }
            return { ...OK }
          })
        }
        if (moves) {
          branchTip = MOVED
          headCommit = MOVED
        }
        return { ...OK }
      }
      if (key === `git checkout --detach --no-overwrite-ignore --quiet ${HEAD}`) {
        if (options.stubbornReset !== true) headCommit = HEAD
        detached = true
        return { ...OK }
      }
      if (key === 'git checkout --no-overwrite-ignore --quiet main') {
        // `stubbornReset` models a re-attach that claims success while leaving HEAD where it
        // was (v0.6.5 N26: the verification must catch it instead of claiming a rollback).
        if (options.stubbornReset !== true) {
          detached = false
          headCommit = branchTip
        }
        return { ...OK }
      }
      if (key === `git rev-parse --verify --quiet refs/heads/main`) {
        return { ...OK, stdout: `${branchTip}\n` }
      }
      if (key.startsWith('git update-ref -m dst update rollback refs/heads/main ')) {
        const target = args[args.length - 2]
        const expected = args[args.length - 1]
        if (expected !== branchTip || target === undefined) {
          return { ok: false, status: 1, stdout: '', stderr: 'fatal: cannot lock ref' }
        }
        branchTip = target
        return { ...OK }
      }
      if (key === 'git symbolic-ref HEAD refs/heads/main') {
        detached = false
        return { ...OK }
      }
      if (key === 'git checkout --quiet main') {
        detached = false
        headCommit = branchTip
        return { ...OK }
      }
      if (key === `git reset --keep ${HEAD}`) {
        if (options.stubbornReset !== true) {
          headCommit = HEAD
          branchTip = HEAD
        }
        return { ...OK }
      }
      if (key.startsWith('git diff --name-only')) {
        return { ...OK, stdout: options.lockfile === true ? 'pnpm-lock.yaml\n' : '' }
      }
      if (key === 'pnpm --version') return { ...OK, stdout: '10.0.0\n' }
      if (key === 'pnpm install --frozen-lockfile') {
        frozenInstalls += 1
        if (options.reinstallFails === true && frozenInstalls > 1) {
          return { ok: false, status: 1, stdout: '', stderr: 'lockfile broken' }
        }
        return { ...OK }
      }
      if (key === 'npm run build') {
        if (options.onBuild !== undefined) return options.onBuild()
        if (options.buildFails === true) {
          // The broken target's build wiped the old output on its way to failing.
          rmSync(join(options.root, 'dist'), { recursive: true, force: true })
          return { ok: false, status: 1, stdout: '', stderr: 'tsc failed' }
        }
        touchDist(options.root)
        return { ...OK }
      }
      return { ...OK }
    }
    return { runner, calls }
  }

  it('rolls a moved branch back when SIGINT arrives as the merge finishes', async () => {
    const root = checkoutRoot('0.5.0')
    touchDist(root)
    const { runner, calls } = statefulCheckout({
      root,
      onMerge: () => new Promise<void>(resolve => {
        process.kill(process.pid, 'SIGINT')
        setTimeout(resolve, 20)
      }),
    })
    const io = collect()
    expect(await runUpdate({
      packageRoot: root, currentVersion: '0.4.0', env: {}, runner, stdout: io.stdout, stderr: io.stderr,
    })).toBe(130)
    expect(io.lines).toEqual([])
    // Round 3: the install and build never ran, so node_modules and dist/ still belong to
    // the commit being restored — the rollback puts the git state back and stops there.
    expect(io.errors).toEqual([`update interrupted (SIGINT); rolled back to ${HEAD.slice(0, 12)}; dependencies and build untouched`])
    const keys = calls.map(callKey)
    expect(keys).toContain(`git checkout --detach --no-overwrite-ignore --quiet ${HEAD}`)
    expect(keys).toContain(`git update-ref -m dst update rollback refs/heads/main ${HEAD} ${MOVED}`)
    expect(keys).toContain('git checkout --no-overwrite-ignore --quiet main')
    expect(keys).not.toContain('git symbolic-ref HEAD refs/heads/main')
    // No reinstall and no rebuild: nothing in the working tree was touched by this run.
    expect(keys.filter(key => key === 'npm run build')).toHaveLength(0)
    expect(keys.filter(key => /^(?:npm|pnpm) /.test(key))).toHaveLength(0)
    expect(keys.filter(key => key.startsWith('git diff --name-only'))).toHaveLength(0)
  })

  it('rolls back when SIGINT arrives at the post-merge HEAD read (afterMove)', async () => {
    const root = checkoutRoot('0.5.0')
    touchDist(root)
    const { runner, calls } = statefulCheckout({
      root,
      onAfterMove: () => new Promise<void>(resolve => {
        process.kill(process.pid, 'SIGINT')
        setTimeout(resolve, 20)
      }),
    })
    const io = collect()
    expect(await runUpdate({
      packageRoot: root, currentVersion: '0.4.0', env: {}, runner, stdout: io.stdout, stderr: io.stderr,
    })).toBe(130)
    expect(io.lines).toEqual([])
    expect(io.errors).toEqual([`update interrupted (SIGINT); rolled back to ${HEAD.slice(0, 12)}; dependencies and build untouched`])
    const keys = calls.map(callKey)
    expect(keys).toContain(`git update-ref -m dst update rollback refs/heads/main ${HEAD} ${MOVED}`)
    // Neither the forward install/build nor a rollback rebuild ran: `dist/` was never
    // touched and already belongs to the commit that was restored.
    expect(keys.filter(key => key === 'npm run build')).toHaveLength(0)
    expect(keys.filter(key => /^(?:npm|pnpm) install/.test(key))).toHaveLength(0)
    expect(existsSync(join(root, 'dist', 'cli.js'))).toBe(true)
  })

  it('does not claim a rollback or rebuild when SIGINT interrupts the merge before HEAD moves', async () => {
    const root = checkoutRoot('0.5.0')
    touchDist(root)
    const { runner, calls } = statefulCheckout({
      root,
      mergeMoves: false,
      onMerge: () => new Promise<void>(resolve => {
        process.kill(process.pid, 'SIGINT')
        setTimeout(resolve, 20)
      }),
    })
    const io = collect()
    expect(await runUpdate({
      packageRoot: root, currentVersion: '0.4.0', env: {}, runner, stdout: io.stdout, stderr: io.stderr,
    })).toBe(130)
    expect(io.errors).toEqual(['update interrupted (SIGINT)'])
    const keys = calls.map(callKey)
    expect(keys).not.toContain(`git reset --keep ${HEAD}`)
    expect(keys).not.toContain('npm run build')
    expect(existsSync(join(root, 'dist', 'cli.js'))).toBe(true)
  })

  it('restores the backed-up dist/ when an up-to-date checkout is interrupted mid-build', async () => {
    // Already at the target: the fast-forward is a no-op, so git never moves. The build still
    // runs, `npm run clean` removes `dist/` before compiling, and Ctrl-C lands in that window:
    // the checkout has nothing to reset, but its working `dist/` must come back all the same.
    const root = checkoutRoot('0.5.0')
    touchDist(root)
    expect(readFileSync(join(root, 'dist', 'cli.js'), 'utf8')).toBe('// built\n')
    const { runner, calls } = statefulCheckout({
      root,
      mergeMoves: false,
      onBuild: () => new Promise<UpdateRunnerResult>(resolve => {
        rmSync(join(root, 'dist'), { recursive: true, force: true })
        process.kill(process.pid, 'SIGINT')
        setTimeout(() => resolve({ ok: false, status: null, stdout: '', stderr: '', error: 'interrupted' }), 20)
      }),
    })
    const io = collect()
    expect(await runUpdate({
      packageRoot: root, currentVersion: '0.4.0', env: {}, runner, stdout: io.stdout, stderr: io.stderr,
    })).toBe(130)
    expect(io.lines).toEqual([])
    expect(io.errors).toEqual(['update interrupted (SIGINT)'])
    // No git reset and no rollback rebuild ran: only the pre-update backup was put back, so
    // the install is still runnable instead of losing `dist/` with the temp backup.
    const keys = calls.map(callKey)
    expect(keys).not.toContain(`git reset --keep ${HEAD}`)
    expect(keys.filter(key => key === 'npm run build')).toHaveLength(1)
    expect(readFileSync(join(root, 'dist', 'cli.js'), 'utf8')).toBe('// built\n')
  })

  it('never claims a rollback when the reset did not actually restore previousHead', async () => {
    const root = checkoutRoot('0.5.0')
    const { runner, calls } = statefulCheckout({ root, buildFails: true, stubbornReset: true })
    const io = collect()
    expect(await runUpdate({
      packageRoot: root, currentVersion: '0.4.0', env: {}, runner, stdout: io.stdout, stderr: io.stderr,
    })).toBe(1)
    // The verification caught the re-attach that claimed success while leaving HEAD where it
    // was (v0.6.5 N26): the live post-failure HEAD is reported, both completed mutations are
    // named, and a HEAD left off the target is flagged diverged (v0.6.5 Piece 7 review) so
    // the guidance asks for reconciliation and names the guarded retry — no unconditional
    // update-ref.
    expect(io.errors).toEqual([
      // v0.6.6 L03: the present-tense claim comes from one final observation (the branch is at
      // the target because the live tip said so; HEAD stayed detached because it said that),
      // and the retry names `--branch main` because the checkout was left detached (A09).
      `update failed: npm run build failed: tsc failed; rollback failed (after rollback refs/heads/main is at ${HEAD.slice(0, 12)} and re-attaching HEAD to main did not land (HEAD is at ${MOVED.slice(0, 12)} (detached HEAD))) — HEAD is at ${MOVED.slice(0, 12)} (detached HEAD) and the previous commit is ${HEAD.slice(0, 12)}; HEAD is currently detached while refs/heads/main is at ${HEAD.slice(0, 12)}. branch main and HEAD must be reconciled before rolling back (inspect with git log, preserve the moved tip with git branch before-rollback ${HEAD.slice(0, 12)}), then retry: dst update --rollback ${HEAD} --branch main`,
    ])
    expect(io.errors.join('\n')).not.toContain('rolled back to')
    expect(io.errors.join('\n')).not.toContain('git update-ref')
    expect(calls.map(callKey)).toContain(`git update-ref -m dst update rollback refs/heads/main ${HEAD} ${MOVED}`)
  })

  it('restores the backed-up dist/ when the rollback reinstall fails', async () => {
    const root = checkoutRoot('0.5.0')
    writeFileSync(join(root, 'pnpm-lock.yaml'), "lockfileVersion: '9.0'\n")
    touchDist(root)
    const { runner } = statefulCheckout({ root, buildFails: true, lockfile: true, reinstallFails: true })
    const io = collect()
    expect(await runUpdate({
      packageRoot: root, currentVersion: '0.4.0', env: {}, runner, stdout: io.stdout, stderr: io.stderr,
    })).toBe(1)
    expect(existsSync(join(root, 'dist', 'cli.js'))).toBe(true)
    expect(io.errors).toEqual([
      `update failed: npm run build failed: tsc failed; rolled back to ${HEAD.slice(0, 12)} but reinstalling dependencies failed (pnpm install --frozen-lockfile failed: lockfile broken) — restored the previous dist/; recover with: cd ${root} && pnpm install --frozen-lockfile && npm run build`,
    ])
  })

  it('names the missing dist/ and the recovery command when the rollback reinstall fails with no backup', async () => {
    const root = checkoutRoot('0.5.0')
    writeFileSync(join(root, 'pnpm-lock.yaml'), "lockfileVersion: '9.0'\n")
    // No dist/ before the update: there is nothing to restore from a backup.
    const { runner } = statefulCheckout({ root, buildFails: true, lockfile: true, reinstallFails: true })
    const io = collect()
    expect(await runUpdate({
      packageRoot: root, currentVersion: '0.4.0', env: {}, runner, stdout: io.stdout, stderr: io.stderr,
    })).toBe(1)
    expect(existsSync(join(root, 'dist'))).toBe(false)
    expect(io.errors).toEqual([
      `update failed: npm run build failed: tsc failed; rolled back to ${HEAD.slice(0, 12)} but reinstalling dependencies failed (pnpm install --frozen-lockfile failed: lockfile broken) and dist/ is missing or unusable — recover with: cd ${root} && pnpm install --frozen-lockfile && npm run build`,
    ])
  })
})

describe('runUpdate: default async runner (real subprocesses)', () => {
  it('lists release tags from a local repository through the spawned runner', async () => {
    const repo = temp('dsh-tui-update-local-repo-')
    execFileSync('git', ['init', '-q', repo])
    execFileSync('git', ['-C', repo, 'config', 'user.email', 'test@example.com'])
    execFileSync('git', ['-C', repo, 'config', 'user.name', 'test'])
    writeFileSync(join(repo, 'a.txt'), 'x\n')
    execFileSync('git', ['-C', repo, 'add', '-A'])
    execFileSync('git', ['-C', repo, 'commit', '-qm', 'one'])
    execFileSync('git', ['-C', repo, 'tag', 'v0.9.0'])
    const root = globalRoot()
    const io = collect()
    expect(await runUpdate({
      packageRoot: root, currentVersion: '0.4.0', check: true, env: process.env, repo, stdout: io.stdout, stderr: io.stderr,
    })).toBe(0)
    expect(io.lines).toEqual(['dst 0.4.0 -> 0.9.0 available (run `dst update`)'])
  })

  it.skipIf(process.platform === 'win32')('kills a slow child on SIGINT delivered to this process alone and returns 130', async () => {
    const bin = temp('dsh-tui-update-bin-')
    const shim = join(bin, 'git')
    writeFileSync(shim, '#!/bin/sh\nsleep 10\n')
    chmodSync(shim, 0o755)
    const root = globalRoot()
    const repo = temp('dsh-tui-update-repo-')
    const errors: string[] = []
    const started = Date.now()
    const promise = runUpdate({
      packageRoot: root,
      currentVersion: '0.4.0',
      check: true,
      env: { ...process.env, PATH: `${bin}:${process.env.PATH ?? ''}` },
      repo,
      stdout: () => {},
      stderr: line => { errors.push(line) },
    })
    setTimeout(() => { process.kill(process.pid, 'SIGINT') }, 150)
    expect(await promise).toBe(130)
    // The explicit non-default `--repo` warns first; the signal then ends the run.
    expect(errors).toEqual([
      `warning: using a non-default repository: ${repo}`,
      'update interrupted (SIGINT)',
    ])
    // The sleeping child was killed on abort rather than waited out.
    expect(Date.now() - started).toBeLessThan(5_000)
  }, 20_000)
})

describe('runUpdate: SIGHUP, rollback failures and child process groups (M3, M4, M5, M6)', () => {
  const HEAD = HEAD_COMMIT
  const MOVED = MOVED_COMMIT

  it('traps SIGHUP with exit 129, cleans the temp clone and reports JSON under --json (M3)', async () => {
    const baselineHup = new Set(process.listeners('SIGHUP'))
    for (const json of [false, true]) {
      const root = globalRoot()
      let tmpDir = ''
      const io = collect()
      const code = await runUpdate({
        packageRoot: root,
        currentVersion: '0.4.0',
        env: {},
        ...(json ? { json: true } : {}),
        runner: (cmd, args) => {
          if (cmd === 'npm' && args[0] === 'prefix') return { ...OK, stdout: `${globalPrefixFor(root)}\n` }
          if (cmd === 'git' && args[0] === 'ls-remote') return { ...OK, stdout: lsRemoteOutput('v0.5.0') }
          if (cmd === 'git' && args[0] === 'clone') {
            tmpDir = dirname(args.at(-1) ?? '')
            // The clone (like a Ctrl-C) is interrupted by SIGHUP: a closed terminal must be
            // treated exactly like SIGINT/SIGTERM — cleanup, no "Updated", exit 129.
            return new Promise<UpdateRunnerResult>(resolve => {
              process.kill(process.pid, 'SIGHUP')
              setTimeout(() => { resolve({ ...OK }) }, 20)
            })
          }
          return { ...OK }
        },
        stdout: io.stdout,
        stderr: io.stderr,
      })
      expect(code, `json=${String(json)}`).toBe(129)
      if (json) {
        expect(io.lines).toEqual([JSON.stringify({ ok: false, error: 'update interrupted (SIGHUP)' }, null, 2)])
        expect(io.errors).toEqual([])
      } else {
        expect(io.lines).toEqual([])
        expect(io.errors).toEqual(['update interrupted (SIGHUP)'])
      }
      // The temp clone is gone and the SIGHUP handler was detached again.
      expect(tmpDir.length).toBeGreaterThan(0)
      expect(existsSync(tmpDir)).toBe(false)
      expect(process.listeners('SIGHUP').every(listener => baselineHup.has(listener))).toBe(true)
    }
  })

  it('rolls a checkout back when SIGHUP lands during the build (M3)', async () => {
    const root = checkoutRoot('0.5.0')
    touchDist(root)
    let signalled = false
    const { runner, calls } = scriptedCheckout([['git ls-remote', { stdout: lsRemoteOutput('v0.5.0') }]], {
      root,
      respond: key => {
        if (key !== 'npm run build') return undefined
        if (signalled) {
          touchDist(root)
          return { ...OK }
        }
        signalled = true
        return new Promise<UpdateRunnerResult>(resolve => {
          process.kill(process.pid, 'SIGHUP')
          setTimeout(() => { resolve({ ok: false, status: null, stdout: '', stderr: '', error: 'interrupted' }) }, 20)
        })
      },
    })
    const io = collect()
    expect(await runUpdate({
      packageRoot: root, currentVersion: '0.4.0', env: {}, runner, stdout: io.stdout, stderr: io.stderr,
    })).toBe(129)
    expect(io.lines).toEqual([])
    expect(io.errors).toEqual([`update interrupted (SIGHUP); rolled back to ${HEAD.slice(0, 12)} and rebuilt`])
    const keys = calls.map(callKey)
    expect(keys).toContain(`git checkout --detach --no-overwrite-ignore --quiet ${HEAD}`)
    expect(keys).toContain(`git update-ref -m dst update rollback refs/heads/main ${HEAD} ${MOVED}`)
    expect(readFileSync(join(root, 'dist', 'cli.js'), 'utf8')).toBe('// built\n')
  })

  it('keeps a rollback failure and its recovery command when a signal lands during the rollback (M5)', async () => {
    // No dist/ before the update: there is no backup to restore, so only the rollback's own
    // failure message (and recovery command) can tell the user their install is broken.
    const root = checkoutRoot('0.5.0')
    let builds = 0
    const { runner } = scriptedCheckout([['git ls-remote', { stdout: lsRemoteOutput('v0.5.0') }]], {
      root,
      respond: key => {
        if (key !== 'npm run build') return undefined
        builds += 1
        if (builds === 1) return { ok: false, status: 1, stdout: '', stderr: 'tsc failed' }
        // The rollback rebuild fails too, and a signal lands while it runs.
        return new Promise<UpdateRunnerResult>(resolve => {
          process.kill(process.pid, 'SIGINT')
          setTimeout(() => { resolve({ ok: false, status: 1, stdout: '', stderr: 'tsc failed' }) }, 20)
        })
      },
    })
    const io = collect()
    expect(await runUpdate({
      packageRoot: root, currentVersion: '0.4.0', env: {}, runner, stdout: io.stdout, stderr: io.stderr,
    })).toBe(130)
    expect(io.lines).toEqual([])
    // The recovery command survives the late signal instead of being flattened into a bare
    // "update interrupted (SIGINT)".
    expect(io.errors).toEqual([
      `update interrupted (SIGINT) during rollback: npm run build failed: tsc failed; rolled back to ${HEAD.slice(0, 12)} but the install is broken (dist/ is missing or unusable) — recover with: cd ${root} && npm install --include=dev --no-package-lock && npm run build`,
    ])
  })

  it('detaches local children but keeps network git in the parent session (M4)', () => {
    if (process.platform === 'win32') {
      // Windows has no session/process-group split: nothing is spawned detached.
      expect(runsDetached('npm', ['install'])).toBe(false)
      expect(runsDetached('git', ['fetch', '--', 'r', 'main'])).toBe(false)
      return
    }
    // Network git keeps the parent's session so SSH passphrase / host-key prompts can open
    // /dev/tty instead of hanging on a pipe.
    expect(runsDetached('git', ['ls-remote', '--tags', '--refs', 'https://example.invalid/r.git'])).toBe(false)
    expect(runsDetached('git', ['fetch', '--tags', '--', 'https://example.invalid/r.git', 'v0.5.0'])).toBe(false)
    expect(runsDetached('git', ['clone', '--depth', '1', '--branch', 'v0.5.0', '--', 'https://example.invalid/r.git', '/tmp/x'])).toBe(false)
    expect(runsDetached('/usr/bin/git', ['fetch', '--', 'r', 'main'])).toBe(false)
    // Local git work and package-manager children run in their own process group, so an
    // abort's group kill reaches the whole tree they spawn.
    expect(runsDetached('git', ['merge', '--ff-only', 'FETCH_HEAD'])).toBe(true)
    expect(runsDetached('git', ['checkout', '--detach', 'FETCH_HEAD'])).toBe(true)
    expect(runsDetached('npm', ['install', '--include=dev', '--prefix', '/tmp/x'])).toBe(true)
    expect(runsDetached('pnpm', ['install', '--frozen-lockfile'])).toBe(true)
  })

  it.skipIf(process.platform === 'win32')('spawns network git in the parent session and local children in their own (M4)', async () => {
    const bin = temp('dsh-tui-update-m4-bin-')
    const log = join(temp('dsh-tui-update-m4-log-'), 'calls.txt')
    const git = join(bin, 'git')
    // `defaultRunner` prepends `-c key=value` safety pairs, so the subcommand is the first
    // positional argument — and a network command also carries `-c protocol.ext.allow=never`
    // (the `ext` column below).
    writeFileSync(git, [
      '#!/bin/sh',
      'sub=""',
      'ext="no"',
      'while [ $# -gt 0 ]; do',
      '  arg="$1"',
      '  shift',
      '  case "$arg" in',
      '    -c)',
      '      if [ $# -gt 0 ]; then',
      '        cfg="$1"',
      '        shift',
      '        if [ "$cfg" = "protocol.ext.allow=never" ]; then ext="yes"; fi',
      '      fi',
      '      ;;',
      '    -*) ;;',
      '    *) sub="$arg"; break ;;',
      '  esac',
      'done',
      `echo "git $sub $ext $(ps -o sid= -p $$ | tr -d ' ') $$" >> '${log}'`,
      'case "$sub" in',
      "  ls-remote) printf '1111111111111111111111111111111111111111\\trefs/tags/v0.5.0\\n' ;;",
      "  symbolic-ref) printf 'main\\n' ;;",
      "  rev-parse) printf 'abc123def4567890abc123def4567890abc123de\\n' ;;",
      'esac',
      'exit 0',
      '',
    ].join('\n'), 'utf8')
    chmodSync(git, 0o755)
    const npmShim = join(bin, 'npm')
    writeFileSync(npmShim, [
      '#!/bin/sh',
      `echo "npm $1 - $(ps -o sid= -p $$ | tr -d ' ') $$" >> '${log}'`,
      'exit 0',
      '',
    ].join('\n'), 'utf8')
    chmodSync(npmShim, 0o755)
    const root = checkoutRoot('0.5.0')
    touchDist(root)
    const io = collect()
    const env = { ...process.env, PATH: `${bin}:${process.env.PATH ?? ''}` }
    expect(await runUpdate({
      packageRoot: root, currentVersion: '0.4.0', env, stdout: io.stdout, stderr: io.stderr,
    })).toBe(0)
    const rows = readFileSync(log, 'utf8').trim().split('\n').map(line => line.split(' '))
    expect(rows.length).toBeGreaterThan(0)
    // A detached child leads its own session (sid === pid); an attached one shares the
    // parent's session (sid !== pid). Columns: cmd, subcommand, ext-flag, sid, pid.
    const detached = (row: string[]): boolean => row[3] === row[4]
    const byCommand = (cmd: string, sub: string): string[][] =>
      rows.filter(row => row[0] === cmd && row[1] === sub)
    for (const row of [...byCommand('git', 'ls-remote'), ...byCommand('git', 'fetch'), ...byCommand('git', 'clone')]) {
      expect(detached(row), 'network git must keep the controlling terminal').toBe(false)
      expect(row[2], 'network git must forbid the ext:: transport').toBe('yes')
    }
    expect(byCommand('git', 'ls-remote').length).toBeGreaterThan(0)
    expect(byCommand('git', 'fetch').length).toBeGreaterThan(0)
    expect(byCommand('git', 'merge').every(detached)).toBe(true)
    expect(byCommand('git', 'merge').length).toBeGreaterThan(0)
    // Local git does not carry the network-only `ext::` flag.
    expect(byCommand('git', 'merge').every(row => row[2] === 'no')).toBe(true)
    expect(byCommand('npm', 'install').every(detached)).toBe(true)
    expect(byCommand('npm', 'install').length).toBeGreaterThan(0)
    expect(byCommand('npm', 'run').every(detached)).toBe(true)
    expect(byCommand('npm', 'run').length).toBeGreaterThan(0)
  }, 20_000)

  it('runs the merge move on the non-abortable runner and rolls back once it completes (M6)', async () => {
    const root = checkoutRoot('0.5.0')
    touchDist(root)
    const calls: Call[] = []
    const signalOn = new Map<string, boolean>()
    let moved = false
    const runner: UpdateRunner = (cmd, args, opts) => {
      calls.push({ cmd, args: [...args] })
      const key = `${cmd} ${args.join(' ')}`
      signalOn.set(key, opts.signal !== undefined)
      if (key.startsWith('git ls-remote')) return { ...OK, stdout: lsRemoteOutput('v0.5.0') }
      if (key === 'git --version') return { ...OK, stdout: 'git version 2.39.2\n' }
      if (key === 'git status --porcelain') return { ...OK, stdout: '' }
      if (key === 'git symbolic-ref --quiet --short HEAD') return { ...OK, stdout: 'main\n' }
      if (key === 'git rev-parse HEAD') return { ...OK, stdout: `${moved ? MOVED : HEAD}\n` }
      if (key === 'git rev-parse --verify --quiet refs/heads/main') {
        return { ...OK, stdout: `${moved ? MOVED : HEAD}\n` }
      }
      if (key === 'git merge --ff-only --no-overwrite-ignore FETCH_HEAD') {
        // The merge itself completes (it is not abortable) and the signal lands meanwhile.
        return new Promise<UpdateRunnerResult>(resolve => {
          process.kill(process.pid, 'SIGINT')
          setTimeout(() => {
            moved = true
            resolve({ ...OK })
          }, 20)
        })
      }
      if (key === `git checkout --detach --no-overwrite-ignore --quiet ${HEAD}`) {
        moved = false
        return { ...OK }
      }
      if (key.startsWith('git update-ref -m dst update rollback refs/heads/main ')) {
        return { ...OK }
      }
      if (key === 'git symbolic-ref HEAD refs/heads/main') return { ...OK }
      if (key === 'git checkout --no-overwrite-ignore --quiet main') return { ...OK }
      if (key === `git reset --keep ${HEAD}`) {
        moved = false
        return { ...OK }
      }
      if (key === 'git checkout --quiet main') return { ...OK }
      if (key === 'npm run build') {
        touchDist(root)
        return { ...OK }
      }
      return { ...OK }
    }
    const io = collect()
    expect(await runUpdate({
      packageRoot: root, currentVersion: '0.4.0', env: {}, runner, stdout: io.stdout, stderr: io.stderr,
    })).toBe(130)
    expect(io.lines).toEqual([])
    expect(io.errors).toEqual([`update interrupted (SIGINT); rolled back to ${HEAD.slice(0, 12)}; dependencies and build untouched`])
    // The merge is a short local git operation: no abort signal is handed to it, so it
    // cannot be torn in half — the interrupt is noticed right after and rolled back.
    expect(signalOn.get('git merge --ff-only --no-overwrite-ignore FETCH_HEAD')).toBe(false)
    // The network fetch stays abortable so Ctrl-C during a slow fetch ends the run at once.
    expect(signalOn.get(`git fetch --no-tags -- ${DEFAULT_UPDATE_REPO} v0.5.0`)).toBe(true)
    const keys = calls.map(callKey)
    expect(keys).toContain(`git checkout --detach --no-overwrite-ignore --quiet ${HEAD}`)
    expect(keys).toContain(`git update-ref -m dst update rollback refs/heads/main ${HEAD} ${MOVED}`)
    // The interrupt landed before the install/build: only git is restored, no rebuild runs.
    expect(keys.filter(key => /^(?:npm|pnpm) /.test(key))).toEqual([])
  })

  it('stops before the move when a signal lands during the fetch (M6)', async () => {
    const root = checkoutRoot('0.5.0')
    touchDist(root)
    const calls: Call[] = []
    const runner: UpdateRunner = (cmd, args) => {
      calls.push({ cmd, args: [...args] })
      const key = `${cmd} ${args.join(' ')}`
      if (key.startsWith('git ls-remote')) return { ...OK, stdout: lsRemoteOutput('v0.5.0') }
      if (key === 'git status --porcelain') return { ...OK, stdout: '' }
      if (key === 'git symbolic-ref --quiet --short HEAD') return { ...OK, stdout: 'main\n' }
      if (key === 'git rev-parse HEAD') return { ...OK, stdout: `${HEAD}\n` }
      if (key.startsWith('git fetch ')) {
        return new Promise<UpdateRunnerResult>(resolve => {
          process.kill(process.pid, 'SIGINT')
          setTimeout(() => { resolve({ ...OK }) }, 20)
        })
      }
      return { ...OK }
    }
    const io = collect()
    expect(await runUpdate({
      packageRoot: root, currentVersion: '0.4.0', env: {}, runner, stdout: io.stdout, stderr: io.stderr,
    })).toBe(130)
    expect(io.lines).toEqual([])
    expect(io.errors).toEqual(['update interrupted (SIGINT)'])
    const keys = calls.map(callKey)
    expect(keys.some(key => key.startsWith('git merge'))).toBe(false)
    expect(keys.some(key => key.startsWith('git checkout --detach'))).toBe(false)
    expect(keys).not.toContain(`git reset --keep ${HEAD}`)
    expect(keys).not.toContain('npm run build')
    expect(readFileSync(join(root, 'dist', 'cli.js'), 'utf8')).toBe('// built\n')
  })
})

describe('runUpdate: --ref validation, checkout lock, ext:: block and describeFailure (zero-bug A)', () => {
  describe('--ref is a single tag or branch, never a refspec', () => {
    const badRefs = [
      '+refs/tags/v0.6.0:refs/heads/feature', // a forced refspec
      'v0.6.0:refs/heads/feature', // a refspec
      '+v0.6.0', // a leading + (forced update)
      'v0.*', // a glob
      'v0.4.0..v0.5.0', // a range
      'v0.5.0 dev', // whitespace
      'v0.5.0\tdev',
      'v0.5.0\x01', // a control character
    ]

    it('refuses refspec, glob, range, whitespace and control values with exit 2 before running anything', async () => {
      for (const ref of badRefs) {
        const root = checkoutRoot('0.5.0')
        const { runner, calls } = scriptedCheckout([])
        const io = collect()
        expect(await runUpdate({
          packageRoot: root, currentVersion: '0.4.0', ref, env: {}, runner, stdout: io.stdout, stderr: io.stderr,
        }), ref).toBe(2)
        expect(io.errors, ref).toEqual([expect.stringMatching(/^--ref must /)])
        // Bad input is refused before any command runs (no ls-remote, no status).
        expect(calls, ref).toEqual([])
      }
    })

    it('reports the refusal as JSON too and never echoes the value', async () => {
      const root = checkoutRoot('0.5.0')
      const { runner, calls } = scriptedCheckout([])
      const io = collect()
      expect(await runUpdate({
        packageRoot: root, currentVersion: '0.4.0', ref: 'v0.6.0:refs/heads/secret-branch', json: true, env: {}, runner,
        stdout: io.stdout, stderr: io.stderr,
      })).toBe(2)
      const parsed = JSON.parse(io.lines.join('\n')) as { ok: boolean; error: string }
      expect(parsed.ok).toBe(false)
      expect(parsed.error).toMatch(/^--ref must name a single tag or branch/)
      expect(parsed.error).not.toContain('secret-branch')
      expect(calls).toEqual([])
    })

    it('still accepts a plain tag or branch name', async () => {
      const tagRoot = checkoutRoot('0.6.0')
      const tag = scriptedCheckout([
        ['git rev-parse --verify --quiet refs/tags/v0.6.0', { stdout: 'abcdef1234567890\n' }],
      ])
      const tagIo = collect()
      expect(await runUpdate({
        packageRoot: tagRoot, currentVersion: '0.4.0', ref: 'v0.6.0', env: {}, runner: tag.runner,
        stdout: tagIo.stdout, stderr: tagIo.stderr,
      })).toBe(0)
      const branchRoot = checkoutRoot('0.6.0')
      const branch = scriptedCheckout([
        ['git rev-parse --verify --quiet refs/tags/release', { ok: false, status: 1, stdout: '', stderr: '' }],
      ], { branch: 'release' })
      const branchIo = collect()
      expect(await runUpdate({
        packageRoot: branchRoot, currentVersion: '0.4.0', ref: 'release', env: {}, runner: branch.runner,
        stdout: branchIo.stdout, stderr: branchIo.stderr,
      })).toBe(0)
    })
  })

  describe('per-checkout update lock', () => {
    const LOCK_NAME = 'dsh-tui-update.lock'

    it('resolves a worktree-style .git file to its target git dir', () => {
      const dirRoot = temp('dsh-tui-gitdir-dir-')
      mkdirSync(join(dirRoot, '.git'))
      expect(resolveGitDir(dirRoot)).toBe(join(dirRoot, '.git'))
      const fileRoot = temp('dsh-tui-gitdir-file-')
      const real = temp('dsh-tui-gitdir-real-')
      writeFileSync(join(fileRoot, '.git'), `gitdir: ${real}\n`)
      expect(resolveGitDir(fileRoot)).toBe(real)
    })

    /** The exact bytes an update lock holds: this pid on line 1, a UUID token on line 2. */
    const LOCK_CONTENT = new RegExp(`^${process.pid}\\n[0-9a-f]{8}-[0-9a-f-]{27}\\n$`)

    it('creates the lock atomically as 0600 with this pid and refuses a second holder', () => {
      const gitDir = temp('dsh-tui-lock-')
      const first = acquireUpdateLock(gitDir)
      expect(first.ok).toBe(true)
      const path = join(gitDir, LOCK_NAME)
      const content = readFileSync(path, 'utf8')
      // `<pid>\n<unique token>\n`: the token makes a release content-matched (see below).
      expect(content).toMatch(LOCK_CONTENT)
      expect(statSync(path).mode & 0o777).toBe(0o600)
      // Neither the atomic install's temp file nor the `.break` helper is left behind.
      expect(readdirSync(gitDir)).toEqual([LOCK_NAME])
      // A second acquire while this process lives is refused, naming the holder pid and the
      // exact lock file to remove by hand if the pid was reused.
      const second = acquireUpdateLock(gitDir)
      expect(second.ok).toBe(false)
      if (!second.ok) {
        expect(second.error).toBe(`Another update (PID ${process.pid}) holds ${path}; if stale after PID reuse, remove ${path}`)
      }
      // The live lock is untouched by the refused attempt.
      expect(readFileSync(path, 'utf8')).toBe(content)
    })

    it('replaces a stale lock whose pid is gone (legacy bare-pid and corrupt content alike)', () => {
      // Spawn a child that exits at once: its pid is certainly no longer alive.
      const dead = execFileSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], { encoding: 'utf8' }).trim()
      // Legacy bare-pid lock.
      const gitDir = temp('dsh-tui-lock-stale-')
      writeFileSync(join(gitDir, LOCK_NAME), `${dead}\n`)
      const lock = acquireUpdateLock(gitDir)
      expect(lock.ok).toBe(true)
      expect(readFileSync(join(gitDir, LOCK_NAME), 'utf8')).toMatch(LOCK_CONTENT)
      expect(readdirSync(gitDir)).toEqual([LOCK_NAME])
      // Current format whose pid is dead.
      const tokenDir = temp('dsh-tui-lock-stale-token-')
      writeFileSync(join(tokenDir, LOCK_NAME), `${dead}\n11111111-2222-3333-4444-555555555555\n`)
      expect(acquireUpdateLock(tokenDir).ok).toBe(true)
      expect(readFileSync(join(tokenDir, LOCK_NAME), 'utf8')).toMatch(LOCK_CONTENT)
      // Corrupt / empty content is stale too, never a wedge.
      const corruptDir = temp('dsh-tui-lock-corrupt-')
      writeFileSync(join(corruptDir, LOCK_NAME), 'not-a-pid\n')
      expect(acquireUpdateLock(corruptDir).ok).toBe(true)
      expect(readFileSync(join(corruptDir, LOCK_NAME), 'utf8')).toMatch(LOCK_CONTENT)
      writeFileSync(join(corruptDir, LOCK_NAME), '')
      expect(acquireUpdateLock(corruptDir).ok).toBe(true)
      expect(readdirSync(corruptDir)).toEqual([LOCK_NAME])
    })

    it('reports a directory at the lock path instead of blaming another update', () => {
      const gitDir = temp('dsh-tui-lock-dir-')
      const path = join(gitDir, LOCK_NAME)
      mkdirSync(path)
      writeFileSync(join(path, 'keep'), 'x')
      const lock = acquireUpdateLock(gitDir)
      expect(lock.ok).toBe(false)
      if (!lock.ok) expect(lock.error).toBe(`Update lock path is a directory: ${path}`)
      // The directory and its content are left exactly as they are.
      expect(readFileSync(join(path, 'keep'), 'utf8')).toBe('x')
      expect(readdirSync(gitDir)).toEqual([LOCK_NAME])
    })

    it('reports a symlink at the lock path as a symlink, not as a directory', () => {
      const gitDir = temp('dsh-tui-lock-link-')
      const path = join(gitDir, LOCK_NAME)
      const target = join(temp('dsh-tui-lock-link-target-'), 'elsewhere')
      writeFileSync(target, 'not a lock\n')
      symlinkSync(target, path)
      const lock = acquireUpdateLock(gitDir)
      expect(lock.ok).toBe(false)
      if (!lock.ok) expect(lock.error).toBe(`Update lock path is a symlink: ${path}`)
      // Neither the link nor its target was touched.
      expect(lstatSync(path).isSymbolicLink()).toBe(true)
      expect(readFileSync(target, 'utf8')).toBe('not a lock\n')
    })

    it('clears a dead breaker\'s .break helper but never unlinks a live lock (L2)', () => {
      const dead = execFileSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], { encoding: 'utf8' }).trim()
      // A stale lock plus a `.break` left by a breaker that died before unlinking it.
      const gitDir = temp('dsh-tui-lock-dead-break-')
      const path = join(gitDir, LOCK_NAME)
      const breakPath = `${path}.break`
      writeFileSync(path, `${dead}\nlegacy-stale\n`)
      writeFileSync(breakPath, `${dead}\nbreaker-token\n`)
      const lock = acquireUpdateLock(gitDir)
      expect(lock.ok).toBe(true)
      expect(readFileSync(path, 'utf8')).toMatch(LOCK_CONTENT)
      // The dead helper is gone; only the live lock remains.
      expect(readdirSync(gitDir)).toEqual([LOCK_NAME])

      // A live lock next to a dead `.break` is refused before the helper is even considered:
      // nothing is unlinked, and the lock's exact bytes are untouched.
      const liveDir = temp('dsh-tui-lock-dead-break-live-')
      const livePath = join(liveDir, LOCK_NAME)
      const liveBreak = `${livePath}.break`
      const held = `${process.pid}\nlive-holder-token\n`
      writeFileSync(livePath, held)
      writeFileSync(liveBreak, `${dead}\nbreaker-token\n`)
      const refused = acquireUpdateLock(liveDir)
      expect(refused.ok).toBe(false)
      if (!refused.ok) {
        expect(refused.error).toBe(`Another update (PID ${process.pid}) holds ${livePath}; if stale after PID reuse, remove ${livePath}`)
      }
      expect(readFileSync(livePath, 'utf8')).toBe(held)
      expect(readFileSync(liveBreak, 'utf8')).toBe(`${dead}\nbreaker-token\n`)
    })

    it('refuses to steal a .break helper held by a live breaker, however old it is (L2)', () => {
      // Staleness of `.break` is judged by its recorded PID, not by its mtime: a breaker that
      // is suspended (or on an NFS share with skewed clocks) keeps the helper, and the second
      // updater reports it instead of deleting a lock the first one is about to install.
      const dead = execFileSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], { encoding: 'utf8' }).trim()
      const gitDir = temp('dsh-tui-lock-live-break-')
      const path = join(gitDir, LOCK_NAME)
      const breakPath = `${path}.break`
      const stale = `${dead}\nlegacy-stale\n`
      const helper = `${process.pid}\nlive-breaker\n`
      writeFileSync(path, stale)
      writeFileSync(breakPath, helper)
      // An hour-old helper lock: the old mtime rule would have deleted it immediately.
      const hourAgo = new Date(Date.now() - 3_600_000)
      utimesSync(breakPath, hourAgo, hourAgo)
      const lock = acquireUpdateLock(gitDir)
      expect(lock.ok).toBe(false)
      if (!lock.ok) {
        expect(lock.error).toBe(
          `Another update (PID ${process.pid}) is clearing the stale update lock ${path}; if it is stuck, remove ${breakPath} and ${path}`,
        )
      }
      // The live breaker's helper and the stale lock it is about to replace are both intact.
      expect(readFileSync(breakPath, 'utf8')).toBe(helper)
      expect(readFileSync(path, 'utf8')).toBe(stale)
    }, 20_000)

    it('fails clearly when the .break helper path is a directory (L2)', () => {
      const dead = execFileSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], { encoding: 'utf8' }).trim()
      const gitDir = temp('dsh-tui-lock-break-dir-')
      const path = join(gitDir, LOCK_NAME)
      const breakPath = `${path}.break`
      writeFileSync(path, `${dead}\nlegacy-stale\n`)
      mkdirSync(breakPath)
      const lock = acquireUpdateLock(gitDir)
      expect(lock.ok).toBe(false)
      if (!lock.ok) expect(lock.error).toBe(`Update lock helper path is a directory: ${breakPath}`)
      // No spin, and the directory is left exactly as it was.
      expect(lstatSync(breakPath).isDirectory()).toBe(true)
    })

    it('sweeps temp files left by a dead updater but keeps a live run\'s (L2)', () => {
      const dead = execFileSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], { encoding: 'utf8' }).trim()
      const gitDir = temp('dsh-tui-lock-tmp-sweep-')
      const deadTmp = join(gitDir, `${LOCK_NAME}.tmp.${dead}.11111111-2222-3333-4444-555555555555`)
      const deadBreakTmp = join(gitDir, `${LOCK_NAME}.break.tmp.${dead}.66666666-7777-8888-9999-000000000000`)
      const liveTmp = join(gitDir, `${LOCK_NAME}.tmp.${process.pid}.aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee`)
      writeFileSync(deadTmp, 'abandoned\n')
      writeFileSync(deadBreakTmp, 'abandoned helper\n')
      writeFileSync(liveTmp, 'a live run is between write and link\n')
      const lock = acquireUpdateLock(gitDir)
      expect(lock.ok).toBe(true)
      expect(existsSync(deadTmp)).toBe(false)
      expect(existsSync(deadBreakTmp)).toBe(false)
      // The live run's temp file is untouched: deleting it would fail its install.
      expect(existsSync(liveTmp)).toBe(true)
    })

    it('releases the lock only while it still holds this run\'s exact pid and token', () => {
      const gitDir = temp('dsh-tui-lock-release-')
      const path = join(gitDir, LOCK_NAME)
      const handle = acquireUpdateLock(gitDir)
      expect(handle.ok).toBe(true)
      if (!handle.ok) return
      // Another run took the lock over after ours was broken stale: our release must leave
      // the new holder's lock in place.
      writeFileSync(path, `${process.pid}\nother-run-token\n`)
      releaseUpdateLock(handle)
      expect(readFileSync(path, 'utf8')).toBe(`${process.pid}\nother-run-token\n`)
      // Same pid, different token: still not ours to remove.
      writeFileSync(path, `${process.pid}\n${handle.token}-replaced\n`)
      releaseUpdateLock(handle)
      expect(readFileSync(path, 'utf8')).toBe(`${process.pid}\n${handle.token}-replaced\n`)
      // Our exact bytes: now it goes.
      writeFileSync(path, `${process.pid}\n${handle.token}\n`)
      releaseUpdateLock(handle)
      expect(existsSync(path)).toBe(false)
      // Releasing an already-released (or missing) lock is a quiet no-op.
      releaseUpdateLock(handle)
    })

    it('refuses a second update while a live lock is held, without touching git', async () => {
      const root = checkoutRoot('0.5.0')
      const lockPath = join(root, '.git', LOCK_NAME)
      const held = `${process.pid}\nlegacy-live-lock\n`
      writeFileSync(lockPath, held)
      const { runner, calls } = scriptedCheckout([['git ls-remote', { stdout: lsRemoteOutput('v0.5.0') }]])
      const io = collect()
      expect(await runUpdate({
        packageRoot: root, currentVersion: '0.4.0', env: {}, runner, stdout: io.stdout, stderr: io.stderr,
      })).toBe(1)
      // Refused before any git command — not even the network ls-remote runs.
      expect(calls).toEqual([])
      expect(io.errors).toEqual([
        `update failed: Another update (PID ${process.pid}) holds ${lockPath}; if stale after PID reuse, remove ${lockPath}`,
      ])
      // The other update's lock is left alone.
      expect(readFileSync(lockPath, 'utf8')).toBe(held)
    })

    it('elects exactly one winner when six processes race for the same stale lock (40 trials)', async () => {
      // Two updaters that both see a dead-PID lock used to `rm` it and write their own
      // `O_EXCL` file: the first one's fresh lock was deleted by the second, so BOTH reported
      // success and two updates ran against one checkout. Each trial starts six real
      // processes (real distinct pids, which worker threads cannot give) on one dead-PID lock
      // at the same wall-clock instant and counts how many believe they hold it.
      const dead = execFileSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], { encoding: 'utf8' }).trim()
      const moduleUrl = pathToFileURL(join(dirname(fileURLToPath(import.meta.url)), '..', 'src', 'commands', 'update.ts')).href
      const probeDir = temp('dsh-tui-lock-race-')
      const script = join(probeDir, 'race.mjs')
      writeFileSync(script, [
        `import { acquireUpdateLock } from ${JSON.stringify(moduleUrl)}`,
        'const [, , gitDir, startAtRaw] = process.argv',
        'const startAt = Number(startAtRaw)',
        'while (Date.now() < startAt) { /* line up on the shared start instant */ }',
        'const result = acquireUpdateLock(gitDir)',
        'process.stdout.write(`${JSON.stringify({ ...result, pid: process.pid })}\\n`)',
        // Stay alive until the parent closes stdin: a winner that exits at once leaves a
        // dead PID in the lock, which a sibling would (correctly) treat as stale.
        'process.stdin.resume()',
        'process.stdin.on("close", () => process.exit(0))',
        '',
      ].join('\n'))
      const tsxLoader = pathToFileURL(createRequire(import.meta.url).resolve('tsx/esm')).href
      type RaceChild = { ok: boolean; pid: number; token?: string; error?: string }
      const raceChild = (
        gitDir: string,
        startAt: number,
      ): Promise<{ outcome: RaceChild; child: ReturnType<typeof spawn> }> =>
        new Promise((resolvePromise, rejectPromise) => {
          const child = spawn(process.execPath, ['--import', tsxLoader, script, gitDir, String(startAt)], {
            stdio: ['pipe', 'pipe', 'pipe'],
          })
          let out = ''
          let errText = ''
          let reported = false
          child.stdout?.on('data', chunk => {
            out += chunk
            if (reported || !out.includes('\n')) return
            reported = true
            try {
              resolvePromise({ outcome: JSON.parse(out) as RaceChild, child })
            } catch {
              rejectPromise(new Error(`race child produced an unreadable result: ${JSON.stringify(out)}`))
            }
          })
          child.stderr?.on('data', chunk => { errText += chunk })
          child.on('error', rejectPromise)
          child.on('close', () => {
            if (reported) return
            rejectPromise(new Error(`race child produced no result: out=${JSON.stringify(out)} err=${JSON.stringify(errText)}`))
          })
        })
      const trials = 40
      for (let trial = 0; trial < trials; trial += 1) {
        const gitDir = join(probeDir, `trial-${trial}`)
        mkdirSync(gitDir)
        const lockPath = join(gitDir, LOCK_NAME)
        writeFileSync(lockPath, `${dead}\nlegacy-dead-pid\n`)
        const startAt = Date.now() + 200
        const started = await Promise.all(Array.from({ length: 6 }, () => raceChild(gitDir, startAt)))
        const outcomes = started.map(entry => entry.outcome)
        const winners = outcomes.filter(outcome => outcome.ok)
        expect(winners.length, `trial ${trial}: ${JSON.stringify(outcomes)}`).toBe(1)
        const winner = winners[0]
        if (winner === undefined) return
        // The winner's exact bytes are the lock (nobody unlinked them), no `.break`/`.tmp`
        // leftovers remain, and every loser named the lock file it was refused by.
        expect(readFileSync(lockPath, 'utf8')).toBe(`${winner.pid}\n${winner.token}\n`)
        expect(readdirSync(gitDir)).toEqual([LOCK_NAME])
        for (const loser of outcomes.filter(outcome => !outcome.ok)) {
          expect(loser.error, `trial ${trial}`).toContain(lockPath)
        }
        // Let the children exit only now, once the trial is over.
        await Promise.all(started.map(({ child }) => new Promise<void>(resolvePromise => {
          child.on('close', () => resolvePromise())
          child.stdin?.end()
        })))
        rmSync(lockPath)
      }
    }, 180_000)

    it('recovers from a stale lock and releases its own lock on success and on failure', async () => {
      const dead = execFileSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], { encoding: 'utf8' }).trim()
      // Success after a stale lock: the update runs and the lock is gone afterwards.
      const root = checkoutRoot('0.5.0')
      const lockPath = join(root, '.git', LOCK_NAME)
      writeFileSync(lockPath, `${dead}\n`)
      let heldDuringBuild = ''
      const ok = scriptedCheckout([['git ls-remote', { stdout: lsRemoteOutput('v0.5.0') }]], {
        respond: key => {
          if (key === 'npm run build') heldDuringBuild = existsSync(lockPath) ? readFileSync(lockPath, 'utf8') : 'missing'
          return undefined
        },
      })
      const io = collect()
      expect(await runUpdate({
        packageRoot: root, currentVersion: '0.4.0', env: {}, runner: ok.runner, stdout: io.stdout, stderr: io.stderr,
      })).toBe(0)
      expect(heldDuringBuild).toMatch(LOCK_CONTENT)
      expect(existsSync(lockPath)).toBe(false)

      // Failure: the lock is released after a failing build too.
      const failRoot = checkoutRoot('0.5.0')
      const failLock = join(failRoot, '.git', LOCK_NAME)
      const bad = scriptedCheckout(
        [
          ['git ls-remote', { stdout: lsRemoteOutput('v0.5.0') }],
          ['git diff --name-only', { stdout: '' }],
        ],
        { respond: key => (key === 'npm run build' ? { ok: false, status: 1, stdout: '', stderr: 'tsc failed' } : undefined) },
      )
      const failIo = collect()
      expect(await runUpdate({
        packageRoot: failRoot, currentVersion: '0.4.0', env: {}, runner: bad.runner, stdout: failIo.stdout, stderr: failIo.stderr,
      })).toBe(1)
      expect(existsSync(failLock)).toBe(false)

      // Interrupt: a signal mid-build still releases the lock (the finally in runUpdate).
      const sigRoot = checkoutRoot('0.5.0')
      const sigLock = join(sigRoot, '.git', LOCK_NAME)
      const sig = scriptedCheckout([['git ls-remote', { stdout: lsRemoteOutput('v0.5.0') }]], {
        respond: key => {
          if (key !== 'npm run build') return undefined
          return new Promise<UpdateRunnerResult>(resolve => {
            process.kill(process.pid, 'SIGINT')
            setTimeout(() => { resolve({ ...OK }) }, 20)
          })
        },
      })
      const sigIo = collect()
      expect(await runUpdate({
        packageRoot: sigRoot, currentVersion: '0.4.0', env: {}, runner: sig.runner, stdout: sigIo.stdout, stderr: sigIo.stderr,
      })).toBe(130)
      expect(existsSync(sigLock)).toBe(false)
    }, 20_000)

    it('takes no lock for --check or for the global flow', async () => {
      const root = checkoutRoot('0.5.0')
      const { runner, calls } = scriptedCheckout([['git ls-remote', { stdout: lsRemoteOutput('v0.5.0') }]])
      const io = collect()
      expect(await runUpdate({
        packageRoot: root, currentVersion: '0.4.0', check: true, env: {}, runner, stdout: io.stdout, stderr: io.stderr,
      })).toBe(0)
      expect(calls.map(callKey)).toEqual([`git ls-remote --tags --refs ${DEFAULT_UPDATE_REPO}`])
      expect(existsSync(join(root, '.git', LOCK_NAME))).toBe(false)

      // A global install has no checkout to protect: a stray checkout lock file in some
      // unrelated directory must not block it (and none is created).
      const globalDir = globalRoot()
      const { runner: globalRunner } = scripted(
        [
          ['git ls-remote', { stdout: lsRemoteOutput('v0.4.0') }],
          ['npm pack', { stdout: 'dsh-tui-0.4.0.tgz\n' }],
        ],
        call => {
          if (call.cmd === 'git' && call.args[0] === 'clone') {
            const cloneDir = call.args.at(-1) ?? ''
            mkdirSync(cloneDir, { recursive: true })
            writeFileSync(join(cloneDir, 'package.json'), JSON.stringify({ name: 'dsh-tui', version: '0.4.0' }))
          }
        },
      )
      const globalIo = collect()
      expect(await runUpdate({
        packageRoot: globalDir, currentVersion: '0.3.2', env: {}, runner: globalRunner,
        stdout: globalIo.stdout, stderr: globalIo.stderr,
      })).toBe(0)
      expect(existsSync(join(globalDir, '.git'))).toBe(false)
    }, 20_000)
  })

  describe('ext:: transport and git safety flags', () => {
    it('refuses an ext:: repository URL outright, before any command runs', async () => {
      const root = checkoutRoot('0.5.0')
      const { runner, calls } = scriptedCheckout([])
      for (const repo of ['ext::sh -c "touch /tmp/pwned"', 'ext::/bin/sh', 'EXT::sh -c id']) {
        const io = collect()
        expect(await runUpdate({
          packageRoot: root, currentVersion: '0.4.0', repo, env: {}, runner, stdout: io.stdout, stderr: io.stderr,
        }), repo).toBe(2)
        expect(io.errors[0], repo).toContain('must not use the ext:: transport')
      }
      expect(calls).toEqual([])
      expect(() => resolveRepoUrl({ repo: 'ext::sh -c id', packageRoot: root, env: {} })).toThrow(UpdateInputError)
    })

    it('adds -c protocol.ext.allow=never to every network git command only', () => {
      const network = ['-c', 'core.fsmonitor=false', '-c', 'protocol.ext.allow=never']
      expect(gitSafetyArgs('git', ['ls-remote', '--tags', '--refs', 'https://example.invalid/r.git'])).toEqual(network)
      expect(gitSafetyArgs('git', ['fetch', '--no-tags', '--', 'https://example.invalid/r.git', 'v0.5.0'])).toEqual(network)
      expect(gitSafetyArgs('git', ['clone', '--depth', '1', '--branch', 'v0.5.0', '--', 'r', '/tmp/x'])).toEqual(network)
      expect(gitSafetyArgs('/usr/bin/git', ['fetch', '--', 'r', 'main'])).toEqual(network)
      // Local git work carries only the fsmonitor guard; npm/pnpm carry nothing.
      expect(gitSafetyArgs('git', ['merge', '--ff-only', 'FETCH_HEAD'])).toEqual(['-c', 'core.fsmonitor=false'])
      expect(gitSafetyArgs('git', ['status', '--porcelain'])).toEqual(['-c', 'core.fsmonitor=false'])
      expect(gitSafetyArgs('npm', ['install'])).toEqual([])
      expect(gitSafetyArgs('pnpm', ['install', '--frozen-lockfile'])).toEqual([])
    })
  })

  describe('targeted fetch without --tags', () => {
    it('fetches only the exact target ref so a divergent local tag cannot abort it', async () => {
      const root = checkoutRoot('0.5.0')
      const { runner, calls } = scriptedCheckout([['git ls-remote', { stdout: lsRemoteOutput('v0.5.0') }]])
      const io = collect()
      expect(await runUpdate({
        packageRoot: root, currentVersion: '0.4.0', env: {}, runner, stdout: io.stdout, stderr: io.stderr,
      })).toBe(0)
      const fetch = calls.find(call => call.cmd === 'git' && call.args[0] === 'fetch')
      expect(fetch?.args).toEqual(['fetch', '--no-tags', '--', DEFAULT_UPDATE_REPO, 'v0.5.0'])
      expect(fetch?.args).not.toContain('--tags')
    })

    it.skipIf(process.platform === 'win32')('real git: --no-tags still fetches the tag while --tags aborts on a clobbered local tag', async () => {
      const home = temp('dsh-tui-fetch-home-')
      const env = { ...process.env, HOME: home, GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0' }
      const git = (cwd: string, args: string[]): string =>
        execFileSync('git', args, { cwd, env, encoding: 'utf8' })
      const remote = temp('dsh-tui-fetch-remote-')
      git(remote, ['init', '--quiet', '-b', 'main'])
      git(remote, ['config', 'user.email', 'test@example.invalid'])
      git(remote, ['config', 'user.name', 'test'])
      writeFileSync(join(remote, 'file.txt'), 'one\n')
      git(remote, ['add', '-A'])
      git(remote, ['commit', '-qm', 'one'])
      git(remote, ['tag', 'v0.5.0'])

      const local = temp('dsh-tui-fetch-local-')
      git(local, ['clone', '--quiet', remote, '.'])
      git(local, ['config', 'user.email', 'test@example.invalid'])
      git(local, ['config', 'user.name', 'test'])
      // A local commit plus a local tag with the same name but another target: a divergent tag.
      git(local, ['commit', '--quiet', '--allow-empty', '-m', 'local'])
      git(local, ['tag', '-f', 'v0.5.0'])

      // The exact command `update` issues succeeds: the requested ref is fetched into
      // FETCH_HEAD without touching the divergent local tag.
      const targeted = await defaultRunner('git', ['fetch', '--no-tags', '--', remote, 'v0.5.0'], { cwd: local, env })
      expect(targeted.ok, targeted.stderr).toBe(true)
      // Control: the old `--tags` form aborts on the clobbered tag — the bug this avoids.
      const legacy = await defaultRunner('git', ['fetch', '--tags', '--', remote, 'v0.5.0'], { cwd: local, env })
      expect(legacy.ok).toBe(false)
      expect(legacy.stderr).toMatch(/clobber|rejected/i)
    }, 20_000)
  })

  describe('describeFailure prefers the real diagnostic', () => {
    it('reports the fatal: line instead of cloning chatter', async () => {
      const root = globalRoot()
      const { runner } = scripted([
        ['git ls-remote', { stdout: lsRemoteOutput('v0.4.0') }],
        ['git clone', {
          ok: false, status: 128, stdout: '',
          stderr: "Cloning into 'repo'...\nFrom https://example.invalid/r.git\nhint: try something else\nfatal: repository 'https://example.invalid/r.git' not found\n",
        }],
      ])
      const io = collect()
      expect(await runUpdate({
        packageRoot: root, currentVersion: '0.3.2', env: {}, runner, stdout: io.stdout, stderr: io.stderr,
      })).toBe(1)
      expect(io.errors).toEqual([
        "update failed: git clone v0.4.0 failed: fatal: repository 'https://example.invalid/r.git' not found",
      ])
    })

    it('prefers an error: line over noise, and skips hint/warning/progress lines without a fatal line', async () => {
      const root = globalRoot()
      const withError = scripted([
        ['git ls-remote', { stdout: lsRemoteOutput('v0.4.0') }],
        ['git clone', {
          ok: false, status: 128, stdout: '',
          stderr: "Cloning into 'repo'...\nwarning: retrying after transient error\nremote: internal\nError: could not read from remote repository\n",
        }],
      ])
      const io = collect()
      expect(await runUpdate({
        packageRoot: root, currentVersion: '0.3.2', env: {}, runner: withError.runner, stdout: io.stdout, stderr: io.stderr,
      })).toBe(1)
      expect(io.errors).toEqual(['update failed: git clone v0.4.0 failed: Error: could not read from remote repository'])

      const noisy = scripted([
        ['git ls-remote', { stdout: lsRemoteOutput('v0.4.0') }],
        ['git clone', {
          ok: false, status: 128, stdout: '',
          stderr: "Cloning into 'repo'...\nFrom https://example.invalid/r.git\nhint: some advice\nRPC failed; curl 56\n",
        }],
      ])
      const noisyIo = collect()
      expect(await runUpdate({
        packageRoot: root, currentVersion: '0.3.2', env: {}, runner: noisy.runner, stdout: noisyIo.stdout, stderr: noisyIo.stderr,
      })).toBe(1)
      expect(noisyIo.errors).toEqual(['update failed: git clone v0.4.0 failed: RPC failed; curl 56'])
    })
  })
})

describe('runUpdate: no-op move rollback, timeout and quoted recovery (zero-bug A)', () => {
  it('skips the clean+rebuild when a failed move changed nothing and dist/ is intact', async () => {
    const root = checkoutRoot('0.5.0')
    touchDist(root)
    const { runner, calls } = scriptedCheckout(
      [['git ls-remote', { stdout: lsRemoteOutput('v0.5.0') }]],
      {
        respond: key => (key === 'git merge --ff-only --no-overwrite-ignore FETCH_HEAD'
          ? { ok: false, status: 1, stdout: '', stderr: 'fatal: Not possible to fast-forward, aborting.\n' }
          : undefined),
      },
    )
    const io = collect()
    expect(await runUpdate({
      packageRoot: root, currentVersion: '0.4.0', env: {}, runner, stdout: io.stdout, stderr: io.stderr,
    })).toBe(1)
    const keys = calls.map(callKey)
    // The fast-forward was refused before anything moved: HEAD and branch are unchanged and
    // `dist/` is still the pre-update build, so there is nothing to reset and no reason to
    // run `npm run clean && npm run build` during rollback.
    expect(keys.some(key => key.startsWith('git reset --keep'))).toBe(false)
    expect(keys.filter(key => key === 'npm run build')).toEqual([])
    expect(io.errors).toEqual([
      `update failed: cannot fast-forward main to v0.5.0: fatal: Not possible to fast-forward, aborting.; the checkout was already at ${HEAD_COMMIT.slice(0, 12)}`,
    ])
    expect(existsSync(join(root, 'dist', 'cli.js'))).toBe(true)
  })

  it('shell-quotes a package root with spaces in the recovery command', async () => {
    if (process.platform === 'win32') return
    const outer = temp('dsh-tui-update-space-')
    const root = join(outer, 'my dsh tui')
    mkdirSync(join(root, '.git'), { recursive: true })
    writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'dsh-tui', version: '0.5.0' }))
    const { runner } = scriptedCheckout(
      [['git ls-remote', { stdout: lsRemoteOutput('v0.5.0') }]],
      {
        respond: key => (key === 'npm run build'
          ? { ok: false, status: 1, stdout: '', stderr: 'tsc failed' }
          : undefined),
      },
    )
    const io = collect()
    expect(await runUpdate({
      packageRoot: root, currentVersion: '0.4.0', env: {}, runner, stdout: io.stdout, stderr: io.stderr,
    })).toBe(1)
    // Both builds failed and there was no backup dist/ to restore: the message must name the
    // broken install and print a recovery command that still works for a path with spaces.
    expect(io.errors).toEqual([
      `update failed: npm run build failed: tsc failed; rolled back to ${HEAD_COMMIT.slice(0, 12)} but the install is broken (dist/ is missing or unusable) — recover with: cd '${root}' && npm install --include=dev --no-package-lock && npm run build`,
    ])
  })

  it('uses a 300 s default child timeout (a slow clone/install/build is not killed at 120 s)', async () => {
    const delays: number[] = []
    const spy = vi.spyOn(globalThis, 'setTimeout').mockImplementation(((fn: (...args: unknown[]) => void, ms?: number, ...rest: unknown[]) => {
      delays.push(typeof ms === 'number' ? ms : 0)
      // Never fire the timer: only the requested delay matters here.
      void fn
      void rest
      return { unref: () => {}, ref: () => {} } as unknown as ReturnType<typeof setTimeout>
    }) as typeof setTimeout)
    try {
      const result = await defaultRunner('sh', ['-c', 'true'], {})
      expect(result.ok).toBe(true)
    } finally {
      spy.mockRestore()
    }
    expect(delays).toContain(300_000)
    expect(delays).not.toContain(120_000)
  })
})

describe('runUpdate: Round 3 hardening (M2 error redaction, URL whitespace, local paths, protocol allow-list, ssh display)', () => {
  const SECRET = 'SECRETQ123'

  it('keeps passwordless ssh:// userinfo readable while redacting real credentials (displayRepoUrl)', () => {
    // A user name with no password is not a secret and names the repository: `ssh://git@host`
    // is the ordinary ssh clone URL and must stay recognisable in warnings and JSON reports.
    expect(displayRepoUrl('ssh://git@github.com/fizban007/dsh-tui.git')).toBe('ssh://git@github.com/fizban007/dsh-tui.git')
    expect(displayRepoUrl('git+ssh://git@github.com/fizban007/dsh-tui.git')).toBe('git+ssh://git@github.com/fizban007/dsh-tui.git')
    expect(displayRepoUrl('ssh://git@github.com:2222/fizban007/dsh-tui.git')).toBe('ssh://git@github.com:2222/fizban007/dsh-tui.git')
    expect(displayRepoUrl(DEFAULT_UPDATE_REPO)).toBe(DEFAULT_UPDATE_REPO)
    // A `user:pass@` on any scheme, any HTTP(S) userinfo (a token) and every sensitive query
    // value are still redacted.
    expect(displayRepoUrl('ssh://user:pass@host/r.git')).toBe('ssh://[redacted]@host/r.git')
    expect(displayRepoUrl('ssh://user@foo:SECRET_PASS@evil.com/r.git')).toBe('ssh://[redacted]@evil.com/r.git')
    expect(displayRepoUrl('https://TOKEN@host/r.git')).toBe('https://[redacted]@host/r.git')
    expect(displayRepoUrl('https:user:SECRET@host/r.git')).toBe('https:[redacted]@host/r.git')
    expect(displayRepoUrl('ssh://git@host/r.git?access_token=abc&x=1')).toBe('ssh://git@host/r.git?access_token=[redacted]&x=1')
    expect(displayRepoUrl('https://TOKEN@host/r.git?token=abc')).toBe('https://[redacted]@host/r.git?token=[redacted]')
  })

  it('prints local filesystem repository paths verbatim instead of redacting them (R7-L1)', () => {
    // A local path is not a URL: `hasEmbeddedUrlCredentials` skips it, so `displayRepoUrl`
    // must skip it too. Otherwise `/tmp/…/https:foo@/repo` — an ordinary directory whose
    // name happens to look like a loose-scheme credential — would be mangled into
    // `https:[redacted]@` in warnings and JSON reports, hiding the repository it names.
    const dir = temp('dsh-tui-display-path-')
    try {
      const absolute = join(dir, 'https:foo@', 'repo')
      mkdirSync(absolute, { recursive: true })
      // Existing absolute directory with a credential-shaped name, and the bare prefixes that
      // are paths even when they do not exist yet.
      expect(displayRepoUrl(absolute)).toBe(absolute)
      expect(displayRepoUrl('/tmp/https:foo@/repo')).toBe('/tmp/https:foo@/repo')
      expect(displayRepoUrl('./https:user:pass@/repo')).toBe('./https:user:pass@/repo')
      expect(displayRepoUrl('../https:user:pass@/repo')).toBe('../https:user:pass@/repo')
      expect(displayRepoUrl('~/https:user:pass@/repo')).toBe('~/https:user:pass@/repo')
      expect(displayRepoUrl(`  ${absolute}  `)).toBe(`  ${absolute}  `)
      // A real credentialed URL is still a URL and still redacted: an existing directory
      // called `https:TOKEN@host` must not shield `https://TOKEN@host/r.git`.
      expect(displayRepoUrl('https://TOKEN@host/r.git')).toBe('https://[redacted]@host/r.git')
      expect(displayRepoUrl(`https://TOKEN@host/r.git?access_token=${SECRET}`)).toBe('https://[redacted]@host/r.git?access_token=[redacted]')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('redacts query tokens and userinfo in git error text in --check, checkout and global mode (M2)', async () => {
    const gitUrl = `https://h.invalid/r.git?access_token=${SECRET}&x=1/`
    const stderr = `fatal: unable to access '${gitUrl}': Could not resolve host: h.invalid\n`

    // --check (ls-remote), plain and --json.
    {
      const { runner } = scripted([['git ls-remote', { ok: false, status: 128, stdout: '', stderr }]])
      for (const json of [false, true]) {
        const io = collect()
        expect(await runUpdate({
          packageRoot: globalRoot(), currentVersion: '0.3.2', check: true, json, runner, stdout: io.stdout, stderr: io.stderr,
        })).toBe(1)
        const printed = [...io.lines, ...io.errors].join('\n')
        expect(printed).not.toContain(SECRET)
        expect(printed).toContain('r.git?access_token=[redacted]&x=1/')
      }
    }

    // checkout mode: the fetch failure.
    {
      const { runner } = scriptedCheckout([['git fetch', { ok: false, status: 128, stdout: '', stderr }]])
      const io = collect()
      expect(await runUpdate({
        packageRoot: checkoutRoot('0.5.0'), currentVersion: '0.4.0', env: {}, runner, stdout: io.stdout, stderr: io.stderr,
      })).toBe(1)
      const printed = io.errors.join('\n')
      expect(printed).not.toContain(SECRET)
      expect(printed).toContain('r.git?access_token=[redacted]&x=1/')
    }

    // global mode: the clone failure, and git's own userinfo in the echoed URL.
    {
      const userinfo = `https://operator:SECRET_PASS9@h.invalid/r.git?access_token=${SECRET}&x=1/`
      const { runner } = scripted([
        ['git ls-remote', { stdout: lsRemoteOutput('v0.4.0') }],
        ['git clone', { ok: false, status: 128, stdout: '', stderr: `fatal: unable to access '${userinfo}': Could not resolve host: h.invalid\n` }],
      ])
      for (const json of [false, true]) {
        const io = collect()
        expect(await runUpdate({
          packageRoot: globalRoot(), currentVersion: '0.3.2', json, env: {}, runner, stdout: io.stdout, stderr: io.stderr,
        })).toBe(1)
        const printed = [...io.lines, ...io.errors].join('\n')
        expect(printed).not.toContain(SECRET)
        expect(printed).not.toContain('SECRET_PASS9')
        expect(printed).toContain('https://[redacted]@h.invalid/r.git?access_token=[redacted]&x=1/')
      }
    }
  })

  it('rejects repository URLs with embedded whitespace or control characters without echoing them', async () => {
    const empty = globalRoot()
    const injected = [
      'https://u:SE\tCRET@host/repo.git',
      'https://u:SE\nCRET@host/repo.git',
      'https://u:SE\rCRET@host/repo.git',
      'https:\t//u:SECRET@host/repo.git',
      'ht\ttps://u:SECRET@host/repo.git',
      'https://u:SE\u0000CRET@host/repo.git',
      'https://u:SE\u007fCRET@host/repo.git',
    ]
    for (const repo of injected) {
      let caught: unknown
      try {
        resolveRepoUrl({ repo, packageRoot: empty, env: {} })
      } catch (error) {
        caught = error
      }
      expect(caught, JSON.stringify(repo)).toBeInstanceOf(UpdateInputError)
      const message = (caught as Error).message
      expect(message, JSON.stringify(repo)).toContain('whitespace or control characters')
      expect(message, JSON.stringify(repo)).not.toContain('CRET')
      expect(message, JSON.stringify(repo)).not.toContain('SECRET')
    }
    // The env candidate goes through the same validator, and `update` exits 2 without
    // running a single command.
    expect(() => resolveRepoUrl({
      packageRoot: empty, env: { DSH_TUI_UPDATE_REPO: 'https://u:SE\nCRET@host/repo.git' },
    })).toThrow(UpdateInputError)
    const { runner, calls } = scripted()
    const io = collect()
    expect(await runUpdate({
      packageRoot: empty, repo: 'https://u:SE\tCRET@host/repo.git', runner, stdout: io.stdout, stderr: io.stderr,
    })).toBe(2)
    expect(io.errors.join('\n')).not.toContain('CRET')
    expect(calls).toHaveLength(0)
  })

  it('treats a local filesystem path as a path, not a credentialed URL', () => {
    const empty = globalRoot()
    const dir = temp('dsh-tui-update-paths-')
    // `/tmp/…/https:foo@/repo` contains an `https:foo@` fragment but is a directory on disk.
    const weird = join(dir, 'https:foo@')
    mkdirSync(join(weird, 'repo'), { recursive: true })
    for (const repo of [
      join(weird, 'repo'),
      '/tmp/https:foo@/repo',
      './https:foo@/repo',
      '../https:foo@/repo',
      '../https:user:pass@/repo',
      '~/https:foo@/repo',
    ]) {
      expect(resolveRepoUrl({ repo, packageRoot: empty, env: {} }), repo).toBe(repo)
    }
    // A real credential URL is still refused after the path exception.
    expect(() => resolveRepoUrl({ repo: 'https://u:SECRET@host/repo.git', packageRoot: empty, env: {} }))
      .toThrow('must not embed credentials')
  })

  it('never treats a scheme-prefixed value as a local path, even when a directory of that name exists (L1)', async () => {
    // `mkdir -p 'https:/TOKSECRET@h.invalid/r.git'` used to make the value "an existing
    // directory", which skipped `hasEmbeddedUrlCredentials` — so `--repo
    // https://TOKSECRET@h.invalid/r.git` (or even the relative `https:…` spelling) sailed
    // past the credential rejection. A URL scheme is never a filesystem path.
    const empty = globalRoot()
    const dir = temp('dsh-tui-update-scheme-cwd-')
    const cwd = process.cwd()
    mkdirSync(join(dir, 'https:', 'TOKSECRET@h.invalid'), { recursive: true })
    mkdirSync(join(dir, 'https:/TOKSECRET@h.invalid/r.git'), { recursive: true })
    mkdirSync(join(dir, 'fakehelper::x'), { recursive: true })
    try {
      process.chdir(dir)
      for (const repo of [
        'https://TOKSECRET@h.invalid/r.git',
        'https:/TOKSECRET@h.invalid/r.git',
        'https:foo@/repo',
        'https:user:TOKSECRET@h.invalid/r.git',
      ]) {
        let caught: unknown
        try {
          resolveRepoUrl({ repo, packageRoot: empty, env: {} })
        } catch (error) {
          caught = error
        }
        expect(caught, repo).toBeInstanceOf(UpdateInputError)
        expect((caught as Error).message, repo).toContain('must not embed credentials')
        expect((caught as Error).message, repo).not.toContain('TOKSECRET')
      }
      // And through `runUpdate`: exit 2, nothing run, nothing leaked.
      const { runner, calls } = scripted()
      const io = collect()
      expect(await runUpdate({
        packageRoot: empty, repo: 'https://TOKSECRET@h.invalid/r.git', runner, stdout: io.stdout, stderr: io.stderr,
      })).toBe(2)
      expect(calls).toHaveLength(0)
      expect([...io.lines, ...io.errors].join('\n')).not.toContain('TOKSECRET')
      // A `helper::` transport is not a path either, but it is a legitimate remote helper —
      // no credential, so it passes validation.
      expect(resolveRepoUrl({ repo: 'fakehelper::x', packageRoot: empty, env: {} })).toBe('fakehelper::x')
    } finally {
      process.chdir(cwd)
    }
  })

  it('allows plain ASCII spaces in a verified local filesystem path but nowhere else (L5)', async () => {
    const empty = globalRoot()
    const root = temp('dsh-tui-update-space-')
    const spaced = join(root, 'My Repos', 'dsh-tui')
    mkdirSync(spaced, { recursive: true })
    // A real local directory with a space in its name is a path git can clone from.
    expect(resolveRepoUrl({ repo: spaced, packageRoot: empty, env: {} })).toBe(spaced)
    expect(displayRepoUrl(spaced)).toBe(spaced)
    // A relative existing directory with a space is a path too.
    const cwd = process.cwd()
    try {
      process.chdir(root)
      expect(resolveRepoUrl({ repo: 'My Repos/dsh-tui', packageRoot: empty, env: {} })).toBe('My Repos/dsh-tui')
      expect(resolveRepoUrl({ repo: './My Repos', packageRoot: empty, env: {} })).toBe('./My Repos')
      // A space in a URL — or in anything that is not a verified path — is still refused.
      for (const repo of [
        'https://host/a b/repo.git',
        'https://host/My Repos/dsh-tui',
        'fakehelper::a b',
        'not-a-path with space',
        'file:///tmp/My Repos',
        'https://My Repos.corp/r.git',
      ]) {
        expect(() => resolveRepoUrl({ repo, packageRoot: empty, env: {} }), repo).toThrow(UpdateInputError)
        expect(() => resolveRepoUrl({ repo, packageRoot: empty, env: {} }), repo).toThrow('whitespace or control characters')
      }
      // Every other whitespace/control character is refused even inside a real path (leading
      // and trailing whitespace is trimmed by `resolveRepoUrl` before validation, so the
      // characters are injected into the middle of the path).
      for (const ch of ['\t', '\n', '\r', '\u000b', '\u000c', '\u00a0', '\u2028', '\u0000', '\u007f']) {
        const repo = spaced.replace(' ', ch)
        expect(() => resolveRepoUrl({ repo, packageRoot: empty, env: {} }), JSON.stringify(repo)).toThrow('whitespace or control characters')
      }
    } finally {
      process.chdir(cwd)
    }
  })

  it.skipIf(process.platform === 'win32')('strips only ext from GIT_ALLOW_PROTOCOL and keeps custom remote helpers working (L4)', async () => {
    // `GIT_ALLOW_PROTOCOL` is git's allow-list of transports. Pinning our own list
    // (`file:git:ssh:http:https`) blocked legitimate remote helpers (`codecommit::`,
    // `gcrypt::`, `persistent-https`, custom `helper::`), so the runner only strips `ext`
    // — the one transport that runs a local command — and leaves the variable unset when
    // nothing else remains. `-c protocol.ext.allow=never` still blocks `ext::` on its own.
    const bin = temp('dsh-tui-update-allow-bin-')
    const shim = join(bin, 'git')
    writeFileSync(shim, '#!/bin/sh\nprintf "PROTO=<%s>\\n" "$GIT_ALLOW_PROTOCOL"\nprintf "PROMPT=<%s>\\n" "$GIT_TERMINAL_PROMPT"\nprintf "ARGS=<%s>\\n" "$*"\n')
    chmodSync(shim, 0o755)
    const cleanEnv = { ...process.env }
    delete cleanEnv.GIT_ALLOW_PROTOCOL
    const runShim = async (allowProtocol: string | undefined, url = 'https://example.invalid/r.git'): Promise<string[]> => {
      const env: NodeJS.ProcessEnv = { ...cleanEnv, PATH: `${bin}:${process.env.PATH ?? ''}` }
      if (allowProtocol !== undefined) env.GIT_ALLOW_PROTOCOL = allowProtocol
      const result = await defaultRunner('git', ['ls-remote', '--tags', '--refs', url], { cwd: bin, env })
      expect(result.ok, result.stderr).toBe(true)
      return result.stdout.trim().split('\n')
    }
    // `ext` is stripped, everything else the user allowed survives — `ext::` cannot be
    // re-enabled through the environment, and the `-c protocol.ext.allow=never` flag is on
    // the network command either way.
    const stripped = await runShim('ext:file:fakehelper')
    expect(stripped[0]).toBe('PROTO=<file:fakehelper>')
    expect(stripped[1]).toBe('PROMPT=<0>')
    expect(stripped[2]).toContain('protocol.ext.allow=never')
    expect((await runShim('file:EXT:git'))[0]).toBe('PROTO=<file:git>')
    // A list of nothing but `ext`, or no list at all, leaves the variable unset — so a
    // custom helper transport (`fakehelper::x`, `codecommit::…`) is never blocked by a
    // hardcoded allow-list.
    expect((await runShim('ext'))[0]).toBe('PROTO=<>')
    expect((await runShim(undefined))[0]).toBe('PROTO=<>')
    expect((await runShim('ext', 'fakehelper::repo'))[0]).toBe('PROTO=<>')
    expect((await runShim('ext:file', 'fakehelper::repo'))[0]).toBe('PROTO=<file>')
    // And the validator accepts a helper URL without mistaking it for a local path.
    expect(resolveRepoUrl({ repo: 'fakehelper::repo', packageRoot: globalRoot(), env: {} })).toBe('fakehelper::repo')
    expect(resolveRepoUrl({ repo: 'codecommit::us-east-1://repo', packageRoot: globalRoot(), env: {} })).toBe('codecommit::us-east-1://repo')
    expect(() => resolveRepoUrl({ repo: 'ext::sh -c id', packageRoot: globalRoot(), env: {} })).toThrow('ext:: transport')
  })
})

describe('runUpdate: write-time protected rollback (v0.6.4 H15)', () => {
  /**
   * Release A (v0.5.2) tracks `a.txt` and `b.txt`; release B (v0.6.0) drops both and ignores
   * them — so a rollback back to A has to create two paths that are ignored in B.
   */
  function h15Fixture(): ReturnType<typeof realRollbackFixture> {
    return realRollbackFixture({
      beforeOld: dir => {
        writeFileSync(join(dir, 'a.txt'), 'a old\n')
        writeFileSync(join(dir, 'b.txt'), 'b old\n')
      },
      beforeIncoming: dir => {
        rmSync(join(dir, 'a.txt'), { force: true })
        rmSync(join(dir, 'b.txt'), { force: true })
        writeFileSync(join(dir, '.gitignore'), 'dist/\nnode_modules/\na.txt\nb.txt\n')
      },
    })
  }

  /** Land the checkout on release B with a scripted npm and real git. */
  async function advanceToIncoming(checkout: string, source: string, env: NodeJS.ProcessEnv): Promise<void> {
    const runner: UpdateRunner = async (cmd, args, opts) => {
      if (cmd === 'npm' || cmd === 'pnpm') {
        if (args[0] === 'run' && args[1] === 'build') touchDist(checkout)
        return { ...OK }
      }
      return await defaultRunner(cmd, args, { ...opts, env })
    }
    const io = collect()
    const code = await runUpdate({
      packageRoot: checkout, currentVersion: '0.5.2', repo: source, env, runner,
      stdout: io.stdout, stderr: io.stderr,
    })
    expect(code, io.errors.join('\n')).toBe(0)
  }

  it('refuses a rollback when an ignored file appears during the git --version probe (H15 repro)', async () => {
    const { source, checkout, previous, env, git } = h15Fixture()
    await advanceToIncoming(checkout, source, env)
    const moved = git(['rev-parse', 'HEAD'], checkout)
    expect(moved).not.toBe(previous)

    // The guarded rollback scans incoming paths, then probes `git --version` before moving.
    // Recreate `b.txt` inside that probe: the scan already passed, the write is not.
    let versionCalls = 0
    const runner: UpdateRunner = async (cmd, args, opts) => {
      if (cmd === 'git' && args[0] === '--version') {
        versionCalls += 1
        writeFileSync(join(checkout, 'b.txt'), 'personalNEW\n')
      }
      if (cmd === 'npm' || cmd === 'pnpm') {
        if (args[0] === 'run' && args[1] === 'build') touchDist(checkout)
        return { ...OK }
      }
      return await defaultRunner(cmd, args, { ...opts, env })
    }
    const io = collect()
    expect(await runUpdate({
      packageRoot: checkout, currentVersion: '0.6.0', repo: source, env, runner,
      stdout: io.stdout, stderr: io.stderr, rollback: previous,
    })).toBe(1)
    expect(versionCalls).toBeGreaterThan(0)
    // Git's own `--no-overwrite-ignore` refused the checkout: the file, HEAD and the branch
    // are exactly where they were, and release A's `a.txt` was not created.
    expect(readFileSync(join(checkout, 'b.txt'), 'utf8')).toBe('personalNEW\n')
    expect(git(['rev-parse', 'HEAD'], checkout)).toBe(moved)
    expect(git(['rev-parse', 'main'], checkout)).toBe(moved)
    expect(existsSync(join(checkout, 'a.txt'))).toBe(false)
    const message = io.errors.join('\n')
    expect(message).toContain(`cannot roll back to ${previous.slice(0, 12)}`)
    expect(message).toContain('--no-overwrite-ignore')
  }, 30_000)

  it('refuses the automatic rollback when an ignored file appears after its collision scan (H15)', async () => {
    const { source, checkout, previous, env, git } = h15Fixture()
    let versionCalls = 0
    let builds = 0
    const runner: UpdateRunner = async (cmd, args, opts) => {
      if (cmd === 'git' && args[0] === '--version') {
        versionCalls += 1
        // The first probe protects the forward merge; the second protects the rollback,
        // which runs after its own incoming-path scan.
        if (versionCalls === 2) writeFileSync(join(checkout, 'b.txt'), 'personalNEW\n')
      }
      if (cmd === 'npm' || cmd === 'pnpm') {
        if (args[0] === 'run' && args[1] === 'build') {
          builds += 1
          if (builds === 1) return { ok: false, status: 1, stdout: '', stderr: 'tsc failed' }
          touchDist(checkout)
        }
        return { ...OK }
      }
      return await defaultRunner(cmd, args, { ...opts, env })
    }
    const io = collect()
    expect(await runUpdate({
      packageRoot: checkout, currentVersion: '0.5.2', repo: source, env, runner,
      stdout: io.stdout, stderr: io.stderr,
    })).toBe(1)
    expect(versionCalls).toBe(2)
    const moved = git(['rev-parse', 'main'], checkout)
    expect(moved).not.toBe(previous)
    // The ignored file appeared between the scan and git's worktree write: git refused, so
    // the file and the moved checkout both survive intact.
    expect(readFileSync(join(checkout, 'b.txt'), 'utf8')).toBe('personalNEW\n')
    expect(git(['rev-parse', 'HEAD'], checkout)).toBe(moved)
    expect(existsSync(join(checkout, 'a.txt'))).toBe(false)
    const message = io.errors.join('\n')
    expect(message).toContain('rollback failed')
    expect(message).toContain('--no-overwrite-ignore')
  }, 30_000)

  it('refuses a rollback before touching git on Git older than 2.14 (H15)', async () => {
    const { source, checkout, previous, env, git } = h15Fixture()
    await advanceToIncoming(checkout, source, env)
    const moved = git(['rev-parse', 'main'], checkout)
    expect(moved).not.toBe(previous)

    const calls: string[] = []
    const runner: UpdateRunner = async (cmd, args, opts) => {
      const key = `${cmd} ${args.join(' ')}`
      calls.push(key)
      if (cmd === 'git' && args[0] === '--version') return { ...OK, stdout: 'git version 2.13.7\n' }
      if (cmd === 'npm' || cmd === 'pnpm') return { ...OK }
      return await defaultRunner(cmd, args, { ...opts, env })
    }
    const io = collect()
    expect(await runUpdate({
      packageRoot: checkout, currentVersion: '0.6.0', repo: source, env, runner,
      stdout: io.stdout, stderr: io.stderr, rollback: previous,
    })).toBe(1)

    // No write-time protection is available, so the rollback refuses before any git write.
    expect(calls.some(key => key.startsWith('git checkout') || key.startsWith('git update-ref')
      || key.startsWith('git symbolic-ref HEAD'))).toBe(false)
    expect(git(['rev-parse', 'HEAD'], checkout)).toBe(moved)
    expect(git(['rev-parse', 'main'], checkout)).toBe(moved)
    expect(existsSync(join(checkout, 'a.txt'))).toBe(false)
    const message = io.errors.join('\n')
    expect(message).toContain('Git 2.14+')
    expect(message).toContain('--no-overwrite-ignore')
  }, 30_000)

  it('keeps a branch tip that moved concurrently between the checkout and the CAS ref update (H15)', async () => {
    const { source, checkout, previous, env, git } = realRollbackFixture()
    await advanceToIncoming(checkout, source, env)
    const moved = git(['rev-parse', 'main'], checkout)
    expect(moved).not.toBe(previous)
    // A commit the branch is advanced onto between step A (detached checkout) and step B.
    const concurrent = git(['commit-tree', `${moved}^{tree}`, '-p', moved, '-m', 'concurrent commit'], checkout)

    let injected = false
    const calls: string[] = []
    const runner: UpdateRunner = async (cmd, args, opts) => {
      const key = `${cmd} ${args.join(' ')}`
      calls.push(key)
      if (cmd === 'npm' || cmd === 'pnpm') {
        if (args[0] === 'run' && args[1] === 'build') touchDist(checkout)
        return { ...OK }
      }
      const result = await defaultRunner(cmd, args, { ...opts, env })
      if (!injected && key === `git checkout --detach --no-overwrite-ignore --quiet ${previous}` && result.ok) {
        injected = true
        git(['update-ref', 'refs/heads/main', concurrent], checkout)
      }
      return result
    }
    const io = collect()
    expect(await runUpdate({
      packageRoot: checkout, currentVersion: '0.6.0', repo: source, env, runner,
      stdout: io.stdout, stderr: io.stderr, rollback: previous,
    })).toBe(1)
    expect(injected).toBe(true)
    expect(calls).toContain(`git update-ref -m dst update rollback refs/heads/main ${previous} ${moved}`)
    // The CAS failed: the branch keeps the commit the user landed concurrently and HEAD is
    // put back on it instead of being stranded detached at the rolled-back commit.
    expect(git(['rev-parse', 'refs/heads/main'], checkout)).toBe(concurrent)
    expect(git(['rev-parse', 'HEAD'], checkout)).toBe(concurrent)
    expect(git(['symbolic-ref', '--short', 'HEAD'], checkout)).toBe('main')
    const message = io.errors.join('\n')
    expect(message).toContain(`branch main moved concurrently away from ${moved.slice(0, 12)}`)
    expect(message).toContain('git update-ref failed')
  }, 30_000)

  it('moves a branch back cleanly on an uncontested rollback, keeping the old tip in the reflog (H15 control)', async () => {
    const { source, checkout, previous, env, git } = realRollbackFixture()
    await advanceToIncoming(checkout, source, env)
    const moved = git(['rev-parse', 'main'], checkout)
    expect(moved).not.toBe(previous)

    const calls: string[] = []
    const runner: UpdateRunner = async (cmd, args, opts) => {
      calls.push(`${cmd} ${args.join(' ')}`)
      if (cmd === 'npm' || cmd === 'pnpm') {
        if (args[0] === 'run' && args[1] === 'build') {
          rmSync(join(checkout, 'dist'), { recursive: true, force: true })
          touchDist(checkout)
        }
        return { ...OK }
      }
      return await defaultRunner(cmd, args, { ...opts, env })
    }
    const io = collect()
    expect(await runUpdate({
      packageRoot: checkout, currentVersion: '0.6.0', repo: source, env, runner,
      stdout: io.stdout, stderr: io.stderr, rollback: previous,
    })).toBe(0)
    expect(io.errors.filter(line => !line.startsWith('warning: using a non-default repository'))).toEqual([])
    expect(io.lines.join('\n')).toContain(`Rolled back dst (checkout) to ${previous.slice(0, 12)}`)

    // The branch and HEAD both moved back to A and HEAD is attached to `main` again.
    expect(git(['rev-parse', 'HEAD'], checkout)).toBe(previous)
    expect(git(['rev-parse', 'refs/heads/main'], checkout)).toBe(previous)
    expect(git(['symbolic-ref', '--short', 'HEAD'], checkout)).toBe('main')
    // The update-ref moved the branch atomically and Git appended to the reflog, keeping
    // the tip the branch was on before.
    const reflog = git(['reflog', 'main', '--format=%H %gs'], checkout)
    expect(reflog).toContain(`${moved} `)
    expect(reflog).toContain('dst update rollback')
    // The old release's content and a working dist/ are back.
    expect(readFileSync(join(checkout, 'notes.txt'), 'utf8')).toBe('one\n')
    expect(existsSync(join(checkout, 'dist', 'cli.js'))).toBe(true)
    // The worktree moved detached first, then the branch ref, then HEAD re-attached through
    // a protected `git checkout` (v0.6.5 N10: never `git symbolic-ref`) after an occupancy
    // check and a live branch-tip re-read (N27).
    expect(calls).toContain(`git checkout --detach --no-overwrite-ignore --quiet ${previous}`)
    expect(calls).toContain(`git update-ref -m dst update rollback refs/heads/main ${previous} ${moved}`)
    expect(calls).toContain('git worktree list --porcelain')
    expect(calls).toContain(`git checkout --no-overwrite-ignore --quiet main`)
    expect(calls).not.toContain('git symbolic-ref HEAD refs/heads/main')
  }, 30_000)
})

describe('runUpdate: rollback phase, occupancy and tip verification (v0.6.5 N08, N09, N10, N26, N27)', () => {
  /** Land the checkout on release B with a scripted npm and real git. */
  async function advanceToIncoming(checkout: string, source: string, env: NodeJS.ProcessEnv): Promise<void> {
    const runner: UpdateRunner = async (cmd, args, opts) => {
      if (cmd === 'npm' || cmd === 'pnpm') {
        if (args[0] === 'run' && args[1] === 'build') touchDist(checkout)
        return { ...OK }
      }
      return await defaultRunner(cmd, args, { ...opts, env })
    }
    const io = collect()
    const code = await runUpdate({
      packageRoot: checkout, currentVersion: '0.5.2', repo: source, env, runner,
      stdout: io.stdout, stderr: io.stderr,
    })
    expect(code, io.errors.join('\n')).toBe(0)
  }

  it('a detached tag update rollback never moves the branch the user committed to (N08)', async () => {
    const { source, checkout, previous, env, git } = realRollbackFixture()
    let userCommit = ''
    let forwardHead = ''
    const runner: UpdateRunner = async (cmd, args, opts) => {
      if (cmd === 'npm' || cmd === 'pnpm') {
        if (args[0] === 'run' && args[1] === 'build') {
          // The user commits to `main` while the detached tag update runs its build. This
          // update checked out the tag detached: it never moved `main`, so its automatic
          // rollback must never reset `main` back to `previous`.
          const tip = git(['rev-parse', 'refs/heads/main'], checkout)
          userCommit = git(['commit-tree', `${tip}^{tree}`, '-p', tip, '-m', 'user commit'], checkout)
          git(['update-ref', 'refs/heads/main', userCommit], checkout)
          forwardHead = git(['rev-parse', 'HEAD'], checkout)
          return { ok: false, status: 1, stdout: '', stderr: 'tsc failed' }
        }
        return { ...OK }
      }
      return await defaultRunner(cmd, args, { ...opts, env })
    }
    const io = collect()
    expect(await runUpdate({
      packageRoot: checkout, currentVersion: '0.5.2', repo: source, ref: 'v0.6.0', env, runner,
      stdout: io.stdout, stderr: io.stderr,
    })).toBe(1)
    expect(userCommit).not.toBe('')
    expect(forwardHead).not.toBe(previous)
    // `main` stays on the user's commit and the checkout stays detached on the tag commit —
    // the rollback did not move a branch this update never updated.
    expect(git(['rev-parse', 'refs/heads/main'], checkout)).toBe(userCommit)
    expect(git(['rev-parse', 'HEAD'], checkout)).toBe(forwardHead)
    // Detached: `rev-parse --abbrev-ref HEAD` reports the literal `HEAD`.
    expect(git(['rev-parse', '--abbrev-ref', 'HEAD'], checkout)).toBe('HEAD')
    const message = io.errors.join('\n')
    expect(message).toContain('left untouched')
    expect(message).toContain(`refs/heads/main is at ${userCommit.slice(0, 12)}`)
    expect(message).toContain(`git branch before-rollback ${userCommit.slice(0, 12)}`)
    expect(message).toContain(`dst update --rollback ${previous}`)
    // No unconditional `git update-ref` anywhere in the recovery guidance.
    expect(message).not.toContain('git update-ref')
  }, 30_000)

  it('a branch that moves after the rollback detached checkout fails the CAS and reports live tips (N09)', async () => {
    const { source, checkout, previous, env, git } = realRollbackFixture()
    await advanceToIncoming(checkout, source, env)
    const moved = git(['rev-parse', 'main'], checkout)
    const concurrent = git(['commit-tree', `${moved}^{tree}`, '-p', moved, '-m', 'concurrent commit'], checkout)
    let injected = false
    const runner: UpdateRunner = async (cmd, args, opts) => {
      if (cmd === 'npm' || cmd === 'pnpm') {
        if (args[0] === 'run' && args[1] === 'build') touchDist(checkout)
        return { ...OK }
      }
      const result = await defaultRunner(cmd, args, { ...opts, env })
      if (!injected && cmd === 'git' && args.join(' ') === `checkout --detach --no-overwrite-ignore --quiet ${previous}` && result.ok) {
        // The user advances `main` between the detached checkout and the CAS ref update.
        injected = true
        git(['update-ref', 'refs/heads/main', concurrent], checkout)
      }
      return result
    }
    const io = collect()
    expect(await runUpdate({
      packageRoot: checkout, currentVersion: '0.6.0', repo: source, env, runner,
      stdout: io.stdout, stderr: io.stderr, rollback: previous,
    })).toBe(1)
    expect(injected).toBe(true)
    // The branch keeps the user's commit and HEAD is put back on it.
    expect(git(['rev-parse', 'refs/heads/main'], checkout)).toBe(concurrent)
    expect(git(['rev-parse', 'HEAD'], checkout)).toBe(concurrent)
    const message = io.errors.join('\n')
    // Live post-failure state, not the stale pre-race HEAD (which was `moved`).
    expect(message).toContain(`HEAD is now at ${concurrent.slice(0, 12)} on main`)
    expect(message).toContain(`refs/heads/main is at ${concurrent.slice(0, 12)}`)
    expect(message).not.toContain(`HEAD is now at ${moved.slice(0, 12)}`)
    // No `git update-ref` recipe is printed (only the CAS failure's own description of the
    // command that rejected the move).
    expect(message).not.toContain('git update-ref refs/heads/')
  }, 30_000)

  it('refuses to move or re-attach a branch another worktree acquired during the rollback (N10)', async () => {
    const { source, checkout, previous, env, git } = realRollbackFixture()
    await advanceToIncoming(checkout, source, env)
    const moved = git(['rev-parse', 'main'], checkout)
    const other = join(temp('dsh-tui-rollback-other-'), 'wt')
    let injected = false
    const runner: UpdateRunner = async (cmd, args, opts) => {
      if (cmd === 'npm' || cmd === 'pnpm') {
        if (args[0] === 'run' && args[1] === 'build') touchDist(checkout)
        return { ...OK }
      }
      const result = await defaultRunner(cmd, args, { ...opts, env })
      if (!injected && cmd === 'git' && args.join(' ') === `checkout --detach --no-overwrite-ignore --quiet ${previous}` && result.ok) {
        // Another worktree checks out `main` right after the rollback detached this one.
        injected = true
        git(['worktree', 'add', other, 'main'], checkout)
      }
      return result
    }
    const io = collect()
    expect(await runUpdate({
      packageRoot: checkout, currentVersion: '0.6.0', repo: source, env, runner,
      stdout: io.stdout, stderr: io.stderr, rollback: previous,
    })).toBe(1)
    expect(injected).toBe(true)
    // The other worktree is untouched and clean; `main` was not moved out from under it, and
    // this checkout is NOT also attached to `main`.
    expect(git(['rev-parse', 'HEAD'], other)).toBe(moved)
    expect(git(['status', '--porcelain'], other)).toBe('')
    expect(git(['rev-parse', 'refs/heads/main'], checkout)).toBe(moved)
    expect(git(['rev-parse', 'HEAD'], checkout)).toBe(previous)
    // Detached: `rev-parse --abbrev-ref HEAD` reports the literal `HEAD`.
    expect(git(['rev-parse', '--abbrev-ref', 'HEAD'], checkout)).toBe('HEAD')
    const message = io.errors.join('\n')
    expect(message).toContain('another worktree')
    expect(message).toContain(other)
    // Occupied branch: the guidance switches/detaches the branch in the other worktree first
    // and retries the guarded rollback — never a `git update-ref` or a `git checkout` of the
    // branch another worktree holds (v0.6.5 Piece 7 review).
    expect(message).toContain('switch or detach main in that worktree first')
    expect(message).toContain(`dst update --rollback ${previous}`)
    expect(message).not.toContain('git update-ref')
    expect(message).not.toContain('git checkout --no-overwrite-ignore')
  }, 30_000)

  it('fails closed when git worktree list cannot report occupancy (N10 review)', async () => {
    const { source, checkout, previous, env, git } = realRollbackFixture()
    await advanceToIncoming(checkout, source, env)
    const moved = git(['rev-parse', 'main'], checkout)
    const runner: UpdateRunner = async (cmd, args, opts) => {
      if (cmd === 'npm' || cmd === 'pnpm') {
        if (args[0] === 'run' && args[1] === 'build') touchDist(checkout)
        return { ...OK }
      }
      if (cmd === 'git' && args.join(' ') === 'worktree list --porcelain') {
        return { ok: false, status: 128, stdout: '', stderr: 'fatal: worktree list failed' }
      }
      return await defaultRunner(cmd, args, { ...opts, env })
    }
    const io = collect()
    expect(await runUpdate({
      packageRoot: checkout, currentVersion: '0.6.0', repo: source, env, runner,
      stdout: io.stdout, stderr: io.stderr, rollback: previous,
    })).toBe(1)
    // The probe failed closed before the CAS: the branch tip was never moved and the
    // checkout is still detached at the rollback target.
    expect(git(['rev-parse', 'refs/heads/main'], checkout)).toBe(moved)
    expect(git(['rev-parse', 'HEAD'], checkout)).toBe(previous)
    const message = io.errors.join('\n')
    expect(message).toContain('cannot verify worktree occupancy for branch main')
    expect(message).toContain('git worktree list failed')
  }, 30_000)

  it('reports completed mutations and a guarded repair when reattaching HEAD fails (N26)', async () => {
    const { source, checkout, previous, env, git } = realRollbackFixture()
    await advanceToIncoming(checkout, source, env)
    const runner: UpdateRunner = async (cmd, args, opts) => {
      if (cmd === 'npm' || cmd === 'pnpm') {
        if (args[0] === 'run' && args[1] === 'build') touchDist(checkout)
        return { ...OK }
      }
      // The final reattachment runs into a busy `.git/HEAD.lock` (another git process).
      if (cmd === 'git' && args.join(' ') === 'checkout --no-overwrite-ignore --quiet main') {
        return { ok: false, status: 128, stdout: '', stderr: 'fatal: Unable to create .git/HEAD.lock: File exists' }
      }
      return await defaultRunner(cmd, args, { ...opts, env })
    }
    const io = collect()
    expect(await runUpdate({
      packageRoot: checkout, currentVersion: '0.6.0', repo: source, env, runner,
      stdout: io.stdout, stderr: io.stderr, rollback: previous,
    })).toBe(1)
    // Both completed mutations are real: the worktree moved detached to A and `main` was
    // already moved to A; only the reattachment failed.
    expect(git(['rev-parse', 'HEAD'], checkout)).toBe(previous)
    // Detached: `rev-parse --abbrev-ref HEAD` reports the literal `HEAD`.
    expect(git(['rev-parse', '--abbrev-ref', 'HEAD'], checkout)).toBe('HEAD')
    expect(git(['rev-parse', 'refs/heads/main'], checkout)).toBe(previous)
    const message = io.errors.join('\n')
    expect(message).toContain(`worktree detached at ${previous.slice(0, 12)} and refs/heads/main already moved to ${previous.slice(0, 12)}`)
    expect(message).toContain('re-attaching HEAD to branch main failed')
    expect(message).toContain('still needs rebuilding')
    // The guarded repair command is printed ONCE — by the caller's guidance, never also
    // duplicated inside the phase summary (v0.6.5 Piece 7 review).
    expect(message.split('git checkout --no-overwrite-ignore main && npm run build')).toHaveLength(2)
    expect(message.split('git checkout --no-overwrite-ignore main')).toHaveLength(2)
    // The guarded repair never prints an unconditional `git update-ref`.
    expect(message).not.toContain('git update-ref')
  }, 30_000)

  it('keeps HEAD detached with a clean index when the branch moves after the CAS (N27)', async () => {
    const { source, checkout, previous, env, git } = realRollbackFixture()
    await advanceToIncoming(checkout, source, env)
    const moved = git(['rev-parse', 'main'], checkout)
    let injected = false
    const runner: UpdateRunner = async (cmd, args, opts) => {
      if (cmd === 'npm' || cmd === 'pnpm') {
        if (args[0] === 'run' && args[1] === 'build') touchDist(checkout)
        return { ...OK }
      }
      const result = await defaultRunner(cmd, args, { ...opts, env })
      if (!injected && cmd === 'git'
        && args.join(' ') === `update-ref -m dst update rollback refs/heads/main ${previous} ${moved}`
        && result.ok) {
        // The branch moves back to B between the CAS ref update and the reattachment.
        injected = true
        git(['update-ref', 'refs/heads/main', moved], checkout)
      }
      return result
    }
    const io = collect()
    expect(await runUpdate({
      packageRoot: checkout, currentVersion: '0.6.0', repo: source, env, runner,
      stdout: io.stdout, stderr: io.stderr, rollback: previous,
    })).toBe(1)
    expect(injected).toBe(true)
    // HEAD stays consistently detached at A: no staged diff against the moved branch, and
    // `main` keeps the commit it moved to.
    expect(git(['rev-parse', 'HEAD'], checkout)).toBe(previous)
    // Detached: `rev-parse --abbrev-ref HEAD` reports the literal `HEAD`.
    expect(git(['rev-parse', '--abbrev-ref', 'HEAD'], checkout)).toBe('HEAD')
    expect(git(['rev-parse', 'refs/heads/main'], checkout)).toBe(moved)
    expect(git(['status', '--porcelain'], checkout)).toBe('')
    const message = io.errors.join('\n')
    expect(message).toContain(`HEAD is now at ${previous.slice(0, 12)} (detached HEAD)`)
    expect(message).toContain(`refs/heads/main is at ${moved.slice(0, 12)}`)
    expect(message).toContain('reconciled')
    // The preserved tip is the moved branch tip (B), and the guarded retry targets the
    // rollback target (A) — never `currentHead` (v0.6.5 Piece 7 review).
    expect(message).toContain(`git branch before-rollback ${moved.slice(0, 12)}`)
    expect(message).not.toContain(`git branch before-rollback ${previous.slice(0, 12)}`)
    expect(message).toContain(`dst update --rollback ${previous}`)
    expect(message).not.toContain(`dst update --rollback ${moved}`)
    expect(message).not.toContain('git update-ref')
  }, 30_000)
})

describe('runUpdate: forward-commit verification, ownership and rollback retries (v0.6.6 G12, G13, G14, A09, L03, L04)', () => {
  /** Land the checkout on release B with a scripted npm and real git. */
  async function advanceToIncoming(checkout: string, source: string, env: NodeJS.ProcessEnv): Promise<void> {
    const runner: UpdateRunner = async (cmd, args, opts) => {
      if (cmd === 'npm' || cmd === 'pnpm') {
        if (args[0] === 'run' && args[1] === 'build') touchDist(checkout)
        return { ...OK }
      }
      return await defaultRunner(cmd, args, { ...opts, env })
    }
    const io = collect()
    const code = await runUpdate({
      packageRoot: checkout, currentVersion: '0.5.2', repo: source, env, runner,
      stdout: io.stdout, stderr: io.stderr,
    })
    expect(code, io.errors.join('\n')).toBe(0)
  }

  it('a personal commit landed right after the fast-forward stops the rollback instead of being rewritten (G12)', async () => {
    const { source, checkout, previous, env, git } = realRollbackFixture()
    let userCommit = ''
    const runner: UpdateRunner = async (cmd, args, opts) => {
      if (cmd === 'npm' || cmd === 'pnpm') {
        if (args[0] === 'run' && args[1] === 'build') return { ok: false, status: 1, stdout: '', stderr: 'tsc failed' }
        return { ...OK }
      }
      const result = await defaultRunner(cmd, args, { ...opts, env })
      if (userCommit === '' && cmd === 'git' && args.join(' ') === 'merge --ff-only --no-overwrite-ignore FETCH_HEAD' && result.ok) {
        // The user commits on `main` in the instant between the fast-forward and the update's
        // post-move HEAD probe. The update's expected forward commit is the fetched one
        // (resolved before Git moved, G12), so the failed build's rollback sees an
        // unexpected HEAD, refuses before touching Git, and preserves the personal commit.
        const tip = git(['rev-parse', 'HEAD'], checkout)
        userCommit = git(['commit-tree', `${tip}^{tree}`, '-p', tip, '-m', 'personal commit'], checkout)
        git(['update-ref', 'refs/heads/main', userCommit], checkout)
      }
      return result
    }
    const io = collect()
    expect(await runUpdate({
      packageRoot: checkout, currentVersion: '0.5.2', repo: source, env, runner,
      stdout: io.stdout, stderr: io.stderr,
    })).toBe(1)
    expect(userCommit).not.toBe('')
    expect(previous).not.toBe('')
    // The personal commit survives on `main`; nothing was rolled back and no ref moved.
    expect(git(['rev-parse', 'refs/heads/main'], checkout)).toBe(userCommit)
    expect(git(['rev-parse', 'HEAD'], checkout)).toBe(userCommit)
    expect(git(['symbolic-ref', '--short', 'HEAD'], checkout)).toBe('main')
    const message = io.errors.join('\n')
    expect(message).toContain('rollback stopped before touching git')
    expect(message).toContain(`HEAD is at ${userCommit.slice(0, 12)}`)
    expect(message).not.toContain('git update-ref')
  }, 30_000)

  it('another worktree opening the branch after the CAS keeps the branch at the target without reverting it (G13)', async () => {
    const { source, checkout, previous, env, git } = realRollbackFixture()
    await advanceToIncoming(checkout, source, env)
    const moved = git(['rev-parse', 'main'], checkout)
    const other = join(temp('dsh-tui-rollback-other-'), 'wt')
    let injected = false
    const runner: UpdateRunner = async (cmd, args, opts) => {
      if (cmd === 'npm' || cmd === 'pnpm') {
        if (args[0] === 'run' && args[1] === 'build') touchDist(checkout)
        return { ...OK }
      }
      const result = await defaultRunner(cmd, args, { ...opts, env })
      if (!injected && cmd === 'git'
        && args.join(' ') === `update-ref -m dst update rollback refs/heads/main ${previous} ${moved}`
        && result.ok) {
        // Another worktree checks out `main` right after the CAS moved it to A: its index and
        // worktree are clean at A, so reverting the branch to B would leave it dirty.
        injected = true
        git(['worktree', 'add', other, 'main'], checkout)
      }
      return result
    }
    const io = collect()
    expect(await runUpdate({
      packageRoot: checkout, currentVersion: '0.6.0', repo: source, env, runner,
      stdout: io.stdout, stderr: io.stderr, rollback: previous,
    })).toBe(1)
    expect(injected).toBe(true)
    // No revert: `main` stays at the target, the other worktree is clean there, and this
    // checkout stays detached at the target.
    expect(git(['rev-parse', 'refs/heads/main'], checkout)).toBe(previous)
    expect(git(['rev-parse', 'HEAD'], other)).toBe(previous)
    expect(git(['status', '--porcelain'], other)).toBe('')
    expect(git(['rev-parse', 'HEAD'], checkout)).toBe(previous)
    expect(git(['rev-parse', '--abbrev-ref', 'HEAD'], checkout)).toBe('HEAD')
    expect(git(['reflog', 'main', '--format=%gs'], checkout)).not.toContain('dst update rollback revert')
    const message = io.errors.join('\n')
    expect(message).toContain('another worktree')
    expect(message).toContain(other)
    expect(message).toContain('not reverted')
    expect(message).toContain(`dst update --rollback ${previous} --branch main`)
    expect(message).not.toContain('git update-ref')
  }, 30_000)

  it('fails closed with unknown worktree occupancy and prints no git recipe (G14)', async () => {
    const { source, checkout, previous, env, git } = realRollbackFixture()
    await advanceToIncoming(checkout, source, env)
    const moved = git(['rev-parse', 'main'], checkout)
    let detached = false
    const runner: UpdateRunner = async (cmd, args, opts) => {
      if (cmd === 'npm' || cmd === 'pnpm') {
        if (args[0] === 'run' && args[1] === 'build') touchDist(checkout)
        return { ...OK }
      }
      if (cmd === 'git' && args.join(' ') === 'worktree list --porcelain' && detached) {
        return { ok: false, status: 128, stdout: '', stderr: 'fatal: worktree list failed' }
      }
      const result = await defaultRunner(cmd, args, { ...opts, env })
      if (cmd === 'git' && args.join(' ') === `checkout --detach --no-overwrite-ignore --quiet ${previous}` && result.ok) {
        detached = true
      }
      return result
    }
    const io = collect()
    expect(await runUpdate({
      packageRoot: checkout, currentVersion: '0.6.0', repo: source, env, runner,
      stdout: io.stdout, stderr: io.stderr, rollback: previous,
    })).toBe(1)
    expect(detached).toBe(true)
    // The failed occupancy probe refused the ref move: `main` stays at B and HEAD is detached
    // at A. The guidance names the failed probe and prints no Git recipe at all.
    expect(git(['rev-parse', 'refs/heads/main'], checkout)).toBe(moved)
    expect(git(['rev-parse', 'HEAD'], checkout)).toBe(previous)
    const message = io.errors.join('\n')
    expect(message).toContain('could not be verified')
    expect(message).toContain('check git worktree list first')
    expect(message).toContain(`dst update --rollback ${previous} --branch main --expected-tip ${moved}`)
    expect(message).not.toContain('git update-ref')
    expect(message).not.toContain('git checkout --no-overwrite-ignore')
  }, 30_000)

  it('a --branch/--expected-tip retry finishes a rollback the detached checkout could not re-attach (A09)', async () => {
    const { source, checkout, previous, env, git } = realRollbackFixture()
    await advanceToIncoming(checkout, source, env)
    const moved = git(['rev-parse', 'main'], checkout)
    // Reproduce the state a stopped N10 rollback leaves behind: this checkout detached at A,
    // `main` still at B and held by a second worktree.
    git(['checkout', '--quiet', '--detach', previous], checkout)
    const other = join(temp('dsh-tui-rollback-other-'), 'wt')
    git(['worktree', 'add', other, 'main'], checkout)
    expect(git(['rev-parse', 'HEAD'], checkout)).toBe(previous)
    expect(git(['rev-parse', '--abbrev-ref', 'HEAD'], checkout)).toBe('HEAD')
    expect(git(['rev-parse', 'refs/heads/main'], checkout)).toBe(moved)
    // The user detaches the branch in that worktree, then runs the printed retry command.
    git(['checkout', '--quiet', '--detach', moved], other)

    const runner: UpdateRunner = async (cmd, args, opts) => {
      if (cmd === 'npm' || cmd === 'pnpm') {
        if (args[0] === 'run' && args[1] === 'build') touchDist(checkout)
        return { ...OK }
      }
      return await defaultRunner(cmd, args, { ...opts, env })
    }
    const io = collect()
    expect(await runUpdate({
      packageRoot: checkout, currentVersion: '0.6.0', repo: source, env, runner,
      stdout: io.stdout, stderr: io.stderr,
      rollback: previous, branch: 'main', expectedTip: moved,
    })).toBe(0)
    expect(io.errors.filter(line => !line.startsWith('warning: using a non-default repository'))).toEqual([])
    expect(io.lines.join('\n')).toContain(`Rolled back dst (checkout) to ${previous.slice(0, 12)}`)
    // HEAD is attached to `main` again, both at the rollback target.
    expect(git(['rev-parse', 'HEAD'], checkout)).toBe(previous)
    expect(git(['rev-parse', 'refs/heads/main'], checkout)).toBe(previous)
    expect(git(['symbolic-ref', '--short', 'HEAD'], checkout)).toBe('main')
    expect(git(['status', '--porcelain'], checkout)).toBe('')
  }, 30_000)

  it('reports one consistent final observation when the branch moves to C after the pre-attach check (L03)', async () => {
    const { source, checkout, previous, env, git } = realRollbackFixture()
    await advanceToIncoming(checkout, source, env)
    const moved = git(['rev-parse', 'main'], checkout)
    let raced = ''
    let sawUpdate = false
    const runner: UpdateRunner = async (cmd, args, opts) => {
      if (cmd === 'npm' || cmd === 'pnpm') {
        if (args[0] === 'run' && args[1] === 'build') touchDist(checkout)
        return { ...OK }
      }
      const key = args.join(' ')
      const result = await defaultRunner(cmd, args, { ...opts, env })
      if (cmd === 'git' && result.ok
        && key === `update-ref -m dst update rollback refs/heads/main ${previous} ${moved}`) {
        sawUpdate = true
      }
      if (sawUpdate && raced === '' && cmd === 'git' && result.ok
        && key === 'rev-parse --verify --quiet refs/heads/main') {
        // A concurrent commit moves `main` to C between the pre-attach tip check and the
        // checkout: the checkout attaches HEAD to the moved branch, so the rollback's single
        // final observation sees HEAD on `main` at C — and every present-tense claim says so.
        raced = git(['commit-tree', `${previous}^{tree}`, '-p', previous, '-m', 'concurrent C'], checkout)
        git(['update-ref', 'refs/heads/main', raced], checkout)
      }
      return result
    }
    const io = collect()
    expect(await runUpdate({
      packageRoot: checkout, currentVersion: '0.6.0', repo: source, env, runner,
      stdout: io.stdout, stderr: io.stderr, rollback: previous,
    })).toBe(1)
    expect(raced).not.toBe('')
    expect(git(['rev-parse', 'HEAD'], checkout)).toBe(raced)
    expect(git(['symbolic-ref', '--short', 'HEAD'], checkout)).toBe('main')
    expect(git(['rev-parse', 'refs/heads/main'], checkout)).toBe(raced)
    expect(git(['status', '--porcelain'], checkout)).toBe('')
    const message = io.errors.join('\n')
    // One observation: `main` is at C (historical rollback to A) and HEAD is at C on `main`.
    expect(message).toContain(`refs/heads/main had been rolled back to ${previous.slice(0, 12)}, but is now at ${raced.slice(0, 12)}`)
    expect(message).toContain(`HEAD is at ${raced.slice(0, 12)} on main`)
    expect(message).not.toContain('re-attaching HEAD to main did not land')
    expect(message).toContain(`git branch before-rollback ${raced.slice(0, 12)}`)
    expect(message).not.toContain('git update-ref')
  }, 30_000)

  it('a busy ref lock with an unchanged tip is not reported as a concurrent move (L04)', async () => {
    const { source, checkout, previous, env, git } = realRollbackFixture()
    await advanceToIncoming(checkout, source, env)
    const moved = git(['rev-parse', 'main'], checkout)
    let locked = false
    const runner: UpdateRunner = async (cmd, args, opts) => {
      if (cmd === 'npm' || cmd === 'pnpm') {
        if (args[0] === 'run' && args[1] === 'build') touchDist(checkout)
        return { ...OK }
      }
      if (cmd === 'git' && args.join(' ') === `update-ref -m dst update rollback refs/heads/main ${previous} ${moved}`) {
        // A foreign ref lock refuses the CAS while `main` still stands at the expected tip.
        locked = true
        return { ok: false, status: 128, stdout: '', stderr: 'fatal: cannot lock ref' }
      }
      return await defaultRunner(cmd, args, { ...opts, env })
    }
    const io = collect()
    expect(await runUpdate({
      packageRoot: checkout, currentVersion: '0.6.0', repo: source, env, runner,
      stdout: io.stdout, stderr: io.stderr, rollback: previous,
    })).toBe(1)
    expect(locked).toBe(true)
    // `main` never moved: it is still at B, and HEAD was restored to `main` at B.
    expect(git(['rev-parse', 'refs/heads/main'], checkout)).toBe(moved)
    expect(git(['rev-parse', 'HEAD'], checkout)).toBe(moved)
    expect(git(['symbolic-ref', '--short', 'HEAD'], checkout)).toBe('main')
    const message = io.errors.join('\n')
    expect(message).toContain(`could not update refs/heads/main from ${moved.slice(0, 12)} to ${previous.slice(0, 12)}`)
    expect(message).toContain('git update-ref failed')
    expect(message).toContain(`refs/heads/main is still at ${moved.slice(0, 12)}`)
    expect(message).not.toContain('moved concurrently')
    // The hand-run recipe is CAS-guarded against the live tip (never unconditional).
    expect(message).toContain(`git update-ref refs/heads/main ${previous} ${moved}`)
    expect(message).not.toContain(`git update-ref refs/heads/main ${previous} &&`)
  }, 30_000)
})

describe('runUpdate: Round 3 hardening (git-only rollback, branch quoting, descendant cleanup)', () => {
  const HEAD = HEAD_COMMIT
  const MOVED = MOVED_COMMIT

  it('restores only the git state when a signal lands before install/build, even with a manifest change', async () => {
    // Interrupt after the move but before the install ever ran. `node_modules` and `dist/`
    // still belong to the commit being restored, so the rollback must put the git state
    // back and stop — no reinstall, no rebuild. A non-empty manifest diff and an available
    // pnpm make it obvious the old code would have reinstalled and rebuilt here.
    const root = checkoutRoot('0.5.0')
    writeFileSync(join(root, 'pnpm-lock.yaml'), 'lockfileVersion: 9\n')
    touchDist(root)
    const calls: Call[] = []
    let moved = false
    const runner: UpdateRunner = (cmd, args, opts) => {
      calls.push({ cmd, args: [...args], ...(opts.cwd === undefined ? {} : { cwd: opts.cwd }) })
      const key = `${cmd} ${args.join(' ')}`
      if (key.startsWith('git ls-remote')) return { ...OK, stdout: lsRemoteOutput('v0.5.0') }
      if (key === 'git --version') return { ...OK, stdout: 'git version 2.39.2\n' }
      if (key === 'git status --porcelain') return { ...OK, stdout: '' }
      if (key === 'git symbolic-ref --quiet --short HEAD') return { ...OK, stdout: 'main\n' }
      if (key === 'git rev-parse HEAD') return { ...OK, stdout: `${moved ? MOVED : HEAD}\n` }
      if (key === 'git rev-parse --verify --quiet refs/heads/main') {
        return { ...OK, stdout: `${moved ? MOVED : HEAD}\n` }
      }
      if (key === 'git merge --ff-only --no-overwrite-ignore FETCH_HEAD') {
        // The merge itself completes on the non-abortable runner while the signal lands.
        return new Promise<UpdateRunnerResult>(resolve => {
          process.kill(process.pid, 'SIGINT')
          setTimeout(() => {
            moved = true
            resolve({ ...OK })
          }, 20)
        })
      }
      if (key === `git checkout --detach --no-overwrite-ignore --quiet ${HEAD}`) {
        moved = false
        return { ...OK }
      }
      if (key.startsWith('git update-ref -m dst update rollback refs/heads/main ')) {
        return { ...OK }
      }
      if (key === 'git symbolic-ref HEAD refs/heads/main') return { ...OK }
      if (key === 'git checkout --no-overwrite-ignore --quiet main') return { ...OK }
      if (key === `git reset --keep ${HEAD}`) {
        moved = false
        return { ...OK }
      }
      if (key === 'git checkout --quiet main') return { ...OK }
      if (key.startsWith('git diff --name-only')) return { ...OK, stdout: 'pnpm-lock.yaml\n' }
      if (key === 'pnpm --version') return { ...OK, stdout: '10.0.0\n' }
      return { ...OK }
    }
    const io = collect()
    expect(await runUpdate({
      packageRoot: root, currentVersion: '0.4.0', env: {}, runner, stdout: io.stdout, stderr: io.stderr,
    })).toBe(130)
    expect(io.lines).toEqual([])
    expect(io.errors).toEqual([
      `update interrupted (SIGINT); rolled back to ${HEAD.slice(0, 12)}; dependencies and build untouched`,
    ])
    const keys = calls.map(callKey)
    expect(keys).toContain(`git checkout --detach --no-overwrite-ignore --quiet ${HEAD}`)
    expect(keys).toContain(`git update-ref -m dst update rollback refs/heads/main ${HEAD} ${MOVED}`)
    // Not a single package-manager command ran, and not even the manifest diff that would
    // have decided whether to reinstall: git was the only thing the run changed.
    expect(keys.filter(key => /^(?:npm|pnpm) /.test(key))).toEqual([])
    expect(keys.filter(key => key.startsWith('git diff --name-only'))).toEqual([])
    expect(existsSync(join(root, 'dist', 'cli.js'))).toBe(true)
  })

  it('still reinstalls and rebuilds when the signal lands after the install started', async () => {
    // Control for the rule above: the forward install did run, so `node_modules` may be
    // half-written and the rollback must reinstall (the manifests changed) and rebuild
    // instead of trusting it.
    const root = checkoutRoot('0.5.0')
    writeFileSync(join(root, 'pnpm-lock.yaml'), 'lockfileVersion: 9\n')
    touchDist(root)
    let installs = 0
    const { runner, calls } = scriptedCheckout(
      [
        ['git ls-remote', { stdout: lsRemoteOutput('v0.5.0') }],
        ['git diff --name-only', { stdout: 'pnpm-lock.yaml\n' }],
        ['pnpm --version', { stdout: '10.0.0\n' }],
      ],
      {
        respond: key => {
          if (key !== 'pnpm install --frozen-lockfile') return undefined
          installs += 1
          if (installs > 1) return { ...OK }
          // The forward install is still running when SIGINT reaches this process alone.
          return new Promise<UpdateRunnerResult>(resolve => {
            process.kill(process.pid, 'SIGINT')
            setTimeout(() => resolve({ ok: false, status: null, stdout: '', stderr: '', error: 'interrupted' }), 20)
          })
        },
      },
    )
    const io = collect()
    expect(await runUpdate({
      packageRoot: root, currentVersion: '0.4.0', env: {}, runner, stdout: io.stdout, stderr: io.stderr,
    })).toBe(130)
    expect(io.errors).toEqual([`update interrupted (SIGINT); rolled back to ${HEAD.slice(0, 12)} and rebuilt`])
    const keys = calls.map(callKey)
    expect(keys.filter(key => key === 'pnpm install --frozen-lockfile')).toHaveLength(2)
    expect(keys.filter(key => key.startsWith('git diff --name-only'))).toHaveLength(1)
    expect(keys.at(-1)).toBe('npm run build')
  })

  it('shell-quotes the branch name in the rollback recovery command', async () => {
    if (process.platform === 'win32') return
    // `;`, `$`, `(` and `)` are all legal in a git ref name: pasted into a shell unquoted,
    // the recovery command would run `id` instead of checking the branch out.
    const branch = 'wip;$(id)'
    const root = checkoutRoot('0.5.0')
    touchDist(root)
    const { runner } = scriptedCheckout(
      [
        ['git ls-remote', { stdout: lsRemoteOutput('v0.5.0') }],
        ['git update-ref', { ok: false, status: 128, stdout: '', stderr: 'fatal: cannot lock ref' }],
        ['npm run build', { ok: false, status: 1, stdout: '', stderr: 'tsc failed' }],
      ],
      { branch },
    )
    const io = collect()
    expect(await runUpdate({
      packageRoot: root, currentVersion: '0.4.0', ref: branch, env: {}, runner, stdout: io.stdout, stderr: io.stderr,
    })).toBe(1)
    // Round-5 U19: the pre-update build goes back before the recovery command is printed.
    // v0.6.5 N09: the printed `git update-ref` carries the live tip as its expected-old OID
    // (never an unconditional ref move) and re-attaches with the protected checkout.
    expect(io.errors).toEqual([
      // v0.6.6 L04: the ref lock kept the branch at the expected tip, so the failure says so
      // instead of claiming a concurrent move from B to B.
      `update failed: npm run build failed: tsc failed; rollback failed (could not update refs/heads/${branch} from ${MOVED.slice(0, 12)} to ${HEAD.slice(0, 12)} (git update-ref failed: fatal: cannot lock ref); refs/heads/${branch} is still at ${MOVED.slice(0, 12)}) — HEAD is at ${MOVED.slice(0, 12)} on ${branch} and refs/heads/${branch} is at ${MOVED.slice(0, 12)} and the previous commit is ${HEAD.slice(0, 12)}; recover with: cd ${root} && git checkout --no-overwrite-ignore --detach ${HEAD} && git update-ref refs/heads/'${branch}' ${HEAD} ${MOVED} && git checkout --no-overwrite-ignore '${branch}' && npm run build Restored the previous dist/ so dst stays runnable.`,
    ])
    // The unquoted command form is not what was printed: the recovery command can be pasted
    // verbatim, and the printed `git update-ref` is CAS-guarded with the live tip.
    expect(io.errors.join('\n')).not.toContain(`git update-ref refs/heads/${branch} `)
    expect(io.errors.join('\n')).toContain(`git update-ref refs/heads/'${branch}' ${HEAD} ${MOVED}`)
    expect(io.errors.join('\n')).not.toContain(`git update-ref refs/heads/'${branch}' ${HEAD} &&`)
  })

  it.skipIf(process.platform === 'win32')('kills a prompt-blocked child of an aborted non-detached git child', async () => {
    // A network git (`fetch`) is not detached — it keeps our process group so `ssh` can open
    // /dev/tty — so aborting it signals the git PID alone. Its own child is the `ssh` sitting
    // on a passphrase prompt: it must be signalled too, and killed off with SIGKILL even
    // after git exited and the descendant was re-parented to init.
    const bin = temp('dsh-tui-update-descendant-bin-')
    const shim = join(bin, 'git')
    const pidFile = join(bin, 'descendant.pid')
    const readyFile = join(bin, 'descendant.ready')
    // The descendant ignores SIGTERM and would keep running for 30 s: only the SIGKILL
    // escalation removes it, and the bounded loop keeps a broken build from leaking forever.
    writeFileSync(shim, [
      '#!/bin/sh',
      `sh -c 'trap "" TERM; echo ready > "${readyFile}"; i=0; while [ $i -lt 30 ]; do sleep 1; i=$((i+1)); done' &`,
      `echo $! > '${pidFile}'`,
      'wait',
      '',
    ].join('\n'))
    chmodSync(shim, 0o755)
    const env = { ...process.env, PATH: `${bin}:${process.env.PATH ?? ''}` }
    const controller = new AbortController()
    const pending = defaultRunner('git', ['fetch', '--no-tags', '--', 'https://example.invalid/r.git', 'v0.5.0'], {
      cwd: bin, env, signal: controller.signal, timeoutMs: 30_000,
    })
    const waitFor = async (path: string): Promise<boolean> => {
      const deadline = Date.now() + 10_000
      while (!existsSync(path) && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 20))
      return existsSync(path)
    }
    expect(await waitFor(pidFile)).toBe(true)
    expect(await waitFor(readyFile)).toBe(true)
    const descendant = Number.parseInt(readFileSync(pidFile, 'utf8').trim(), 10)
    expect(Number.isSafeInteger(descendant) && descendant > 0).toBe(true)
    const alive = (): boolean => {
      try {
        process.kill(descendant, 0)
        return true
      } catch {
        return false
      }
    }
    expect(alive()).toBe(true)
    controller.abort()
    const result = await pending
    expect(result.ok).toBe(false)
    expect(result.error).toBe('interrupted')
    // The helper ignored SIGTERM, so the kill grace runs its course and the synchronous
    // SIGKILL sweep happens BEFORE this call settles: the SIGKILL is already delivered when
    // the promise resolves, so the re-parented ssh can never outlive the aborted update.
    // (`process.kill(pid, 0)` still succeeds while init has not reaped the killed zombie, so
    // allow a short moment for it to disappear from the process table.)
    const goneBy = Date.now() + 1_000
    while (alive() && Date.now() < goneBy) await new Promise(resolve => setTimeout(resolve, 10))
    expect(alive()).toBe(false)
  }, 30_000)

  it.skipIf(process.platform === 'win32')('drops an already-exited descendant so an abort settles without waiting out the kill grace', async () => {
    // The shim's child is a well-behaved helper: it exits on SIGTERM within a few tens of
    // milliseconds. Once it is gone the remembered PID is dropped from the sweep (a dead PID
    // may already belong to an unrelated process), so the abort settles as soon as it exits
    // instead of waiting out RUNNER_KILL_GRACE_MS for a SIGKILL sweep.
    const bin = temp('dsh-tui-update-pruned-descendant-bin-')
    const shim = join(bin, 'git')
    const pidFile = join(bin, 'descendant.pid')
    const readyFile = join(bin, 'descendant.ready')
    const helperScript = join(bin, 'helper.sh')
    // The helper exists long enough to be tracked, then leaves on SIGTERM (no trap-and-ignore):
    // its PID is dropped from the sweep the moment it is gone.
    writeFileSync(helperScript, '#!/bin/sh\ntrap "exit 0" TERM\n: > "$1"\nwhile :; do sleep 0.05; done\n')
    writeFileSync(shim, [
      '#!/bin/sh',
      `sh '${helperScript}' '${readyFile}' &`,
      `echo $! > '${pidFile}'`,
      'wait',
      '',
    ].join('\n'))
    chmodSync(shim, 0o755)
    const env = { ...process.env, PATH: `${bin}:${process.env.PATH ?? ''}` }
    const controller = new AbortController()
    const pending = defaultRunner('git', ['fetch', '--no-tags', '--', 'https://example.invalid/r.git', 'v0.5.0'], {
      cwd: bin, env, signal: controller.signal, timeoutMs: 30_000,
    })
    const waitFor = async (path: string): Promise<boolean> => {
      const deadline = Date.now() + 10_000
      while (!existsSync(path) && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 20))
      return existsSync(path)
    }
    expect(await waitFor(pidFile)).toBe(true)
    expect(await waitFor(readyFile)).toBe(true)
    const descendant = Number.parseInt(readFileSync(pidFile, 'utf8').trim(), 10)
    expect(Number.isSafeInteger(descendant) && descendant > 0).toBe(true)
    const startedAbort = Date.now()
    controller.abort()
    const result = await pending
    const elapsed = Date.now() - startedAbort
    expect(result.ok).toBe(false)
    expect(result.error).toBe('interrupted')
    // The kill grace is 1.5 s: settling well inside it proves the exited helper was pruned
    // rather than waited on for a full-grace SIGKILL sweep.
    expect(elapsed).toBeLessThan(1_000)
    // And it really is gone — no orphaned helper left behind.
    let aliveDescendant = false
    try {
      process.kill(descendant, 0)
      aliveDescendant = true
    } catch {
      aliveDescendant = false
    }
    expect(aliveDescendant).toBe(false)
  }, 30_000)
})
