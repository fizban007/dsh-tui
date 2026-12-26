import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  DEFAULT_UPDATE_REPO,
  UpdateInputError,
  acquireUpdateLock,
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
  releaseUpdateLock,
  resolveGitDir,
  resolveRepoUrl,
  runUpdate,
  runsDetached,
  type UpdateRunner,
  type UpdateRunnerResult,
} from '../src/commands/update.js'

const OK: UpdateRunnerResult = { ok: true, status: 0, stdout: '', stderr: '' }
const HEAD_COMMIT = '1'.repeat(40)
const MOVED_COMMIT = '2'.repeat(40)

const dirs: string[] = []

function temp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  dirs.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

interface Call {
  cmd: string
  args: string[]
  cwd?: string
}

function collect(): { lines: string[]; errors: string[]; stdout: (line: string) => void; stderr: (line: string) => void } {
  const lines: string[] = []
  const errors: string[] = []
  return { lines, errors, stdout: (line: string) => { lines.push(line) }, stderr: (line: string) => { errors.push(line) } }
}

function lsRemoteOutput(...tags: string[]): string {
  return tags.map((tag, index) => `${String(index + 1).padStart(40, '0')}\trefs/tags/${tag}`).join('\n') + '\n'
}

/** A working `dist/` so a checkout update's backup/restore has something to protect. */
function touchDist(root: string, marker = 'old'): void {
  mkdirSync(join(root, 'dist'), { recursive: true })
  writeFileSync(join(root, 'dist', 'cli.js'), `// ${marker}\n`)
}

/** A linked checkout root: a `.git` directory plus a package.json. */
function checkoutRoot(version = '0.5.0'): string {
  const root = temp('dsh-tui-update-checkout-')
  mkdirSync(join(root, '.git'), { recursive: true })
  writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'dsh-tui', version }))
  touchDist(root)
  return root
}

/** A package root under an npm global prefix (`<prefix>/lib/node_modules/dsh-tui`). */
function globalRoot(version = '0.3.2'): { root: string; prefix: string } {
  const prefix = temp('dsh-tui-update-prefix-')
  const root = join(prefix, 'lib', 'node_modules', 'dsh-tui')
  mkdirSync(root, { recursive: true })
  writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'dsh-tui', version }))
  return { root, prefix }
}

/**
 * Scripted command runner modelling the git state a checkout update and its automatic
 * rollback read and change.
 */
function scripted(
  rules: Array<[string, Partial<UpdateRunnerResult>]> = [],
  options: {
    branch?: string | null
    head?: string
    moved?: string
    noopMerge?: boolean
    gitVersion?: string
    status?: string
    onCall?: (call: Call) => void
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
    const call: Call = { cmd, args: [...args], ...(opts.cwd === undefined ? {} : { cwd: opts.cwd }) }
    calls.push(call)
    options.onCall?.(call)
    const key = `${cmd} ${args.join(' ')}`
    let answer: UpdateRunnerResult | undefined
    for (const [prefix, patch] of rules) {
      if (key.startsWith(prefix)) { answer = { ...OK, ...patch }; break }
    }
    if (answer === undefined) answer = options.respond?.(key, call)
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
      answer = { ...OK, stdout: `${moved}\n` }
    }
    if (answer === undefined && key.startsWith('git rev-parse --verify --quiet refs/heads/')) {
      answer = { ...OK, stdout: `${branchHead}\n` }
    }
    if (answer === undefined && key === 'git status --porcelain') {
      answer = { ...OK, stdout: options.status ?? '' }
    }
    if (answer === undefined && key === 'git status --porcelain --untracked-files=no') {
      answer = { ...OK, stdout: '' }
    }
    if (answer === undefined && cmd === 'git' && args[0] === 'update-ref') {
      const at = args.indexOf('-m')
      const positional = args.slice(at >= 0 ? at + 2 : 1)
      const ref = positional[0] ?? ''
      const expected = positional[2]
      const name = ref.replace(/^refs\/heads\//, '')
      answer = name === branch && branch !== null && expected !== undefined && branchHead !== expected
        ? { ok: false, status: 1, stdout: '', stderr: 'fatal: cannot lock ref' }
        : { ...OK }
    }
    if (answer === undefined) answer = { ...OK }
    if (!(answer instanceof Promise) && answer.ok) {
      if (key === 'git merge --ff-only --no-overwrite-ignore FETCH_HEAD' && !options.noopMerge && onBranch !== null) {
        branchHead = moved
        currentHead = moved
      } else if (key.startsWith('git checkout --detach --no-overwrite-ignore --quiet ')) {
        const target = key.slice('git checkout --detach --no-overwrite-ignore --quiet '.length).trim()
        currentHead = target === 'FETCH_HEAD' ? moved : target
        onBranch = null
      } else if (key.startsWith('git checkout --no-overwrite-ignore --quiet ')) {
        const name = key.slice('git checkout --no-overwrite-ignore --quiet '.length).trim()
        onBranch = name
        currentHead = name === branch ? branchHead : head
      } else if (key.startsWith('git update-ref -m dst update rollback refs/heads/')) {
        const rest = key.slice('git update-ref -m dst update rollback refs/heads/'.length).split(' ')
        const target = rest[1]
        if (target !== undefined && target.length > 0) branchHead = target
      }
    }
    return answer
  }
  return { runner, calls }
}

/** Real-git fixture: a source repo with tags v0.5.2 and v0.6.0 and a linked checkout on main. */
function realFixture(hooks: {
  beforeOld?: (dir: string) => void
  beforeIncoming?: (dir: string) => void
} = {}): {
  source: string
  checkout: string
  previous: string
  env: NodeJS.ProcessEnv
  git: (args: string[], cwd?: string) => string
} {
  const home = temp('dsh-tui-update-home-')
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
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim()

  const source = temp('dsh-tui-update-source-')
  git(['init', '--quiet', '-b', 'main'], source)
  git(['config', 'user.email', 'test@example.invalid'], source)
  git(['config', 'user.name', 'test'], source)
  writeFileSync(join(source, 'package.json'), JSON.stringify({ name: 'dsh-tui', version: '0.5.2' }))
  writeFileSync(join(source, '.gitignore'), 'dist/\nnode_modules/\nb.txt\n')
  writeFileSync(join(source, 'notes.txt'), 'one\n')
  hooks.beforeOld?.(source)
  git(['add', '-A'], source)
  git(['commit', '-qm', 'v0.5.2'], source)
  git(['tag', 'v0.5.2'], source)

  const checkout = temp('dsh-tui-update-clone-')
  git(['clone', '--quiet', source, '.'], checkout)
  git(['config', 'user.email', 'test@example.invalid'], checkout)
  git(['config', 'user.name', 'test'], checkout)
  touchDist(checkout)
  const previous = git(['rev-parse', 'HEAD'], checkout)

  writeFileSync(join(source, 'package.json'), JSON.stringify({ name: 'dsh-tui', version: '0.6.0' }))
  writeFileSync(join(source, 'notes.txt'), 'two\n')
  hooks.beforeIncoming?.(source)
  git(['add', '-A'], source)
  git(['commit', '-qm', 'v0.6.0'], source)
  git(['tag', 'v0.6.0'], source)
  return { source, checkout, previous, env, git }
}

/** Real git through `defaultRunner`; npm/pnpm are scripted. */
function realGitRunner(
  env: NodeJS.ProcessEnv,
  onNpm: (cmd: string, args: string[]) => UpdateRunnerResult,
): { runner: UpdateRunner; calls: string[] } {
  const calls: string[] = []
  const runner: UpdateRunner = (cmd, args, opts) => {
    calls.push(`${cmd} ${args.join(' ')}`)
    if (cmd === 'npm' || cmd === 'pnpm') return onNpm(cmd, args)
    return defaultRunner(cmd, args, { ...opts, env })
  }
  return { runner, calls }
}

describe('semver and tag selection', () => {
  it('parses stable v?X.Y.Z only, and prerelease bases separately', () => {
    expect(parseSemver('v0.4.0')).toEqual([0, 4, 0])
    expect(parseSemver('0.10.0')).toEqual([0, 10, 0])
    expect(parseSemver('  1.2.3  ')).toEqual([1, 2, 3])
    for (const bad of ['', 'latest', 'v0.4', '0.4', '0.4.0-rc.1', 'v0.4.0+build', '1.2.3.4', 'v-1.0.0']) {
      expect(parseSemver(bad), bad).toBeUndefined()
    }
    expect(parseBaseSemver('0.6.0-rc.1')).toEqual([0, 6, 0])
    expect(parseBaseSemver('0.6.0')).toEqual([0, 6, 0])
    expect(parseBaseSemver('not-a-version')).toBeUndefined()
  })

  it('compares major, minor then patch', () => {
    expect(compareSemver([0, 9, 9], [0, 10, 0])).toBeLessThan(0)
    expect(compareSemver([0, 10, 0], [0, 9, 9])).toBeGreaterThan(0)
    expect(compareSemver([2, 0, 0], [1, 9, 9])).toBeGreaterThan(0)
    expect(compareSemver([0, 4, 0], [0, 4, 0])).toBe(0)
  })

  it('picks the highest stable semver tag and ignores pre-releases and non-tags', () => {
    expect(pickLatestSemverTag(lsRemoteOutput('v0.2.1', 'v0.3.2', 'v0.4.0', 'v0.10.0'))).toEqual({
      tag: 'v0.10.0', version: '0.10.0',
    })
    const noisy = [
      '1111111111111111111111111111111111111111\trefs/tags/v0.2.1',
      '2222222222222222222222222222222222222222\trefs/tags/v0.11.0-rc.1',
      '3333333333333333333333333333333333333333\trefs/tags/nightly',
      '4444444444444444444444444444444444444444\trefs/heads/v9.9.9',
      '',
    ].join('\n')
    expect(pickLatestSemverTag(noisy)).toEqual({ tag: 'v0.2.1', version: '0.2.1' })
    expect(pickLatestSemverTag('')).toBeUndefined()
  })
})

describe('repository URL and input safety', () => {
  it('resolves the repository URL: --repo > DSH_TUI_UPDATE_REPO > package.json > default', () => {
    const empty = temp('dsh-tui-update-empty-')
    writeFileSync(join(empty, 'package.json'), JSON.stringify({ name: 'x' }))
    expect(resolveRepoUrl({ packageRoot: empty, env: {} })).toBe(DEFAULT_UPDATE_REPO)
    writeFileSync(join(empty, 'package.json'), JSON.stringify({ repository: { url: 'https://example.invalid/pkg.git' } }))
    expect(resolveRepoUrl({ packageRoot: empty, env: {} })).toBe('https://example.invalid/pkg.git')
    expect(resolveRepoUrl({ packageRoot: empty, env: { DSH_TUI_UPDATE_REPO: 'https://env.invalid/r.git' } }))
      .toBe('https://env.invalid/r.git')
    expect(resolveRepoUrl({ packageRoot: empty, repo: 'git@example.com:me/r.git', env: { DSH_TUI_UPDATE_REPO: 'https://env.invalid/r.git' } }))
      .toBe('git@example.com:me/r.git')
  })

  it('rejects credentialed, ext::, flag-like and whitespace URLs without echoing secrets', () => {
    const root = temp('dsh-tui-update-url-')
    const bad = [
      'https://user:secret-marker@host/repo.git',
      'git+https://token-marker@host/repo.git',
      'https:user:pass-marker@host/repo.git',
      'ssh://user:pw-marker@host/repo.git',
      'ext::sh -c touch% /tmp/pwned',
      '--upload-pack=evil',
      'https://host/repo with space.git',
    ]
    for (const repo of bad) {
      let error: unknown
      try { resolveRepoUrl({ repo, packageRoot: root, env: {} }) } catch (caught) { error = caught }
      expect(error, repo).toBeInstanceOf(UpdateInputError)
      expect(String(error), repo).not.toContain('marker')
    }
  })

  it('redacts repository credentials for display while keeping a passwordless ssh user', () => {
    expect(displayRepoUrl('https://user:secret@host/r.git')).not.toContain('secret')
    expect(displayRepoUrl('git+https://token@host/r.git')).not.toContain('token')
    expect(displayRepoUrl('git@github.com:x/y.git')).toBe('git@github.com:x/y.git')
    expect(displayRepoUrl('ssh://git@github.com/x/y.git')).toBe('ssh://git@github.com/x/y.git')
  })

  it('exits 2 for a credentialed --repo or blank/flag-like --ref, plain and JSON, without echoing secrets', async () => {
    const { root, prefix } = globalRoot()
    const plain = scripted([['npm prefix -g', { stdout: `${prefix}\n` }], ['git ls-remote', { stdout: lsRemoteOutput('v0.4.0') }]])
    const io = collect()
    expect(await runUpdate({
      packageRoot: root, currentVersion: '0.3.2', repo: 'https://user:pw-marker-9@host/r.git', env: {},
      runner: plain.runner, stdout: io.stdout, stderr: io.stderr,
    })).toBe(2)
    expect(io.errors.join('\n')).toContain('must not embed credentials')
    expect(io.errors.join('\n')).not.toContain('pw-marker-9')

    const jsonIo = collect()
    expect(await runUpdate({
      packageRoot: root, currentVersion: '0.3.2', repo: 'https://user:pw-marker-9@host/r.git', json: true, env: {},
      runner: scripted().runner, stdout: jsonIo.stdout, stderr: jsonIo.stderr,
    })).toBe(2)
    expect(JSON.parse(jsonIo.lines.join('\n'))).toMatchObject({ ok: false })
    expect(jsonIo.lines.join('\n')).not.toContain('pw-marker-9')

    for (const ref of ['-bad', '   ', '+forced']) {
      const refIo = collect()
      expect(await runUpdate({
        packageRoot: root, currentVersion: '0.3.2', ref, env: {}, runner: scripted().runner,
        stdout: refIo.stdout, stderr: refIo.stderr,
      }), ref).toBe(2)
    }
  })
})

describe('install mode detection and git helpers', () => {
  it('detects checkout, global and unsupported installs with their reasons', async () => {
    const checkout = checkoutRoot()
    expect(isGitCheckout(checkout)).toBe(true)
    expect(await detectInstallMode(checkout, scripted().runner, {})).toBe('checkout')
    expect(resolveGitDir(checkout)).toBe(join(checkout, '.git'))

    const { root, prefix } = globalRoot()
    const npm = scripted([['npm prefix -g', { stdout: `${prefix}\n` }]])
    expect(await detectInstallMode(root, npm.runner, {})).toBe('global')

    const stray = temp('dsh-tui-update-stray-')
    writeFileSync(join(stray, 'package.json'), JSON.stringify({ name: 'dsh-tui', version: '0.3.2' }))
    const detail = await detectInstallModeDetail(stray, npm.runner, {})
    expect(detail.mode).toBe('unsupported')
    expect(detail.reason).toContain('not under the npm global prefix')

    const failing = scripted([['npm prefix -g', { ok: false, status: 1, stderr: 'npm missing' }]])
    expect((await detectInstallModeDetail(stray, failing.runner, {})).reason).toContain('could not report')
  })

  it('refuses to self-update an unsupported install but still answers --check', async () => {
    const stray = temp('dsh-tui-update-unsupported-')
    writeFileSync(join(stray, 'package.json'), JSON.stringify({ name: 'dsh-tui', version: '0.3.2' }))
    const { prefix } = globalRoot()
    const runner = scripted([
      ['npm prefix -g', { stdout: `${prefix}\n` }],
      ['git ls-remote', { stdout: lsRemoteOutput('v0.4.0') }],
    ])
    const io = collect()
    expect(await runUpdate({
      packageRoot: stray, currentVersion: '0.3.2', env: {}, runner: runner.runner, stdout: io.stdout, stderr: io.stderr,
    })).toBe(1)
    expect(io.errors.join('\n')).toContain('cannot self-update this installation')
    expect(runner.calls.some(call => call.cmd === 'git')).toBe(false)

    const checkIo = collect()
    expect(await runUpdate({
      packageRoot: stray, currentVersion: '0.3.2', check: true, json: true, env: {}, runner: runner.runner,
      stdout: checkIo.stdout, stderr: checkIo.stderr,
    })).toBe(0)
    expect(JSON.parse(checkIo.lines.join('\n'))).toMatchObject({ mode: 'unsupported', upToDate: false })
  })

  it('prepends core.fsmonitor=false and blocks ext:: on network git commands', () => {
    expect(gitSafetyArgs('git', ['fetch', 'origin'])).toEqual(['-c', 'core.fsmonitor=false', '-c', 'protocol.ext.allow=never'])
    expect(gitSafetyArgs('git', ['status'])).toEqual(['-c', 'core.fsmonitor=false'])
    expect(gitSafetyArgs('npm', ['install'])).toEqual([])
    expect(runsDetached('npm', ['install'])).toBe(true)
    expect(runsDetached('git', ['ls-remote', 'origin'])).toBe(false)
    expect(runsDetached('git', ['status'])).toBe(true)
  })
})

describe('update lock', () => {
  it('creates a private O_EXCL lock and refuses a live holder by PID', () => {
    const dir = temp('dsh-tui-lock-')
    const first = acquireUpdateLock(dir)
    expect(first.ok).toBe(true)
    if (!first.ok) return
    const lockPath = join(dir, 'dsh-tui-update.lock')
    expect(first.path).toBe(lockPath)
    expect(statSync(lockPath).mode & 0o777).toBe(0o600)
    expect(readFileSync(lockPath, 'utf8')).toBe(`${process.pid}\n${first.token}\n`)

    const second = acquireUpdateLock(dir)
    expect(second.ok).toBe(false)
    if (!second.ok) expect(second.error).toContain(`PID ${process.pid}`)

    releaseUpdateLock(first)
    expect(existsSync(lockPath)).toBe(false)
  })

  it('reclaims a stale lock from a dead PID and treats corrupt content as stale', () => {
    const dir = temp('dsh-tui-lock-stale-')
    const lockPath = join(dir, 'dsh-tui-update.lock')
    // A PID that cannot exist: forks the current pid by a large offset and, if that happens
    // to be alive, we still fail cleanly rather than falsely pass.
    const deadPid = 2_147_480_000
    writeFileSync(lockPath, `${deadPid}\nabc\n`)
    const reclaimed = acquireUpdateLock(dir)
    expect(reclaimed.ok).toBe(true)
    if (reclaimed.ok) expect(readFileSync(lockPath, 'utf8')).toBe(`${process.pid}\n${reclaimed.token}\n`)
    if (reclaimed.ok) releaseUpdateLock(reclaimed)

    writeFileSync(lockPath, 'not-a-pid\n')
    const corrupt = acquireUpdateLock(dir)
    expect(corrupt.ok).toBe(true)
    if (corrupt.ok) releaseUpdateLock(corrupt)
  })

  it('leaves a freshly created empty lock file alone but reclaims an old or corrupt one', () => {
    const dir = temp('dsh-tui-lock-empty-')
    const lockPath = join(dir, 'dsh-tui-update.lock')
    // `writeFileSync(..., { flag: 'wx' })` opens then writes: a concurrent reader can see an
    // empty file that is a live holder, so a fresh empty lock must not be reclaimed.
    writeFileSync(lockPath, '', { flag: 'wx', mode: 0o600 })
    const fresh = acquireUpdateLock(dir)
    expect(fresh.ok).toBe(false)
    if (!fresh.ok) expect(fresh.error).toContain('Another update holds')
    expect(existsSync(lockPath)).toBe(true)

    // An empty lock older than the freshness window is stale and reclaims.
    const old = new Date(Date.now() - 10_000)
    utimesSync(lockPath, old, old)
    const reclaimed = acquireUpdateLock(dir)
    expect(reclaimed.ok).toBe(true)
    if (reclaimed.ok) releaseUpdateLock(reclaimed)
  })

  it('never releases a lock holding another process token', () => {
    const dir = temp('dsh-tui-lock-token-')
    const lockPath = join(dir, 'dsh-tui-update.lock')
    const held = acquireUpdateLock(dir)
    expect(held.ok).toBe(true)
    if (!held.ok) return
    releaseUpdateLock({ path: lockPath, token: 'someone-elses-token' })
    expect(existsSync(lockPath)).toBe(true)
    releaseUpdateLock(held)
    expect(existsSync(lockPath)).toBe(false)
  })

  it('holds the checkout lock during the run and releases it afterwards', async () => {
    const root = checkoutRoot('0.5.0')
    const lockPath = join(root, '.git', 'dsh-tui-update.lock')
    let heldDuringFetch = false
    const { runner } = scripted([
      ['git ls-remote', { stdout: lsRemoteOutput('v0.6.0') }],
      ['git fetch', { ok: false, status: 1, stderr: 'fatal: network down' }],
    ], {
      onCall: call => {
        if (call.cmd === 'git' && call.args[0] === 'fetch') heldDuringFetch = existsSync(lockPath)
      },
    })
    const io = collect()
    expect(await runUpdate({
      packageRoot: root, currentVersion: '0.5.0', env: {}, runner, stdout: io.stdout, stderr: io.stderr,
    })).toBe(1)
    expect(heldDuringFetch).toBe(true)
    expect(existsSync(lockPath)).toBe(false)
  })
})

describe('--check and already up to date', () => {
  it('reports an available update in plain and JSON form without changing anything', async () => {
    const root = checkoutRoot('0.5.0')
    const { runner, calls } = scripted([['git ls-remote', { stdout: lsRemoteOutput('v0.6.0') }]])
    const io = collect()
    expect(await runUpdate({
      packageRoot: root, currentVersion: '0.5.0', check: true, env: {}, runner, stdout: io.stdout, stderr: io.stderr,
    })).toBe(0)
    expect(io.lines.join('\n')).toContain('dst 0.5.0 -> 0.6.0 available')
    expect(calls.some(call => call.args[0] === 'fetch')).toBe(false)

    const jsonIo = collect()
    expect(await runUpdate({
      packageRoot: root, currentVersion: '0.5.0', check: true, json: true, env: {}, runner, stdout: jsonIo.stdout, stderr: jsonIo.stderr,
    })).toBe(0)
    expect(JSON.parse(jsonIo.lines.join('\n'))).toMatchObject({
      mode: 'checkout', currentVersion: '0.5.0', targetRef: 'v0.6.0', targetVersion: '0.6.0', upToDate: false,
      repoUrl: DEFAULT_UPDATE_REPO,
    })
  })

  it('reports already up to date and short-circuits unless --force or --ref is given', async () => {
    const root = checkoutRoot('0.6.0')
    const { runner, calls } = scripted([['git ls-remote', { stdout: lsRemoteOutput('v0.6.0') }]])
    const io = collect()
    expect(await runUpdate({
      packageRoot: root, currentVersion: '0.6.0', env: {}, runner, stdout: io.stdout, stderr: io.stderr,
    })).toBe(0)
    expect(io.lines.join('\n')).toContain('dst 0.6.0 is up to date')
    expect(calls.some(call => call.args[0] === 'fetch')).toBe(false)
    expect(calls.some(call => call.cmd === 'npm')).toBe(false)
  })

  it('tracks main when the remote has no stable tags and surfaces ls-remote failures', async () => {
    const root = checkoutRoot('0.5.0')
    const noTags = scripted([['git ls-remote', { stdout: '' }]])
    const checkIo = collect()
    expect(await runUpdate({
      packageRoot: root, currentVersion: '0.5.0', check: true, env: {}, runner: noTags.runner,
      stdout: checkIo.stdout, stderr: checkIo.stderr,
    })).toBe(0)
    expect(checkIo.lines.join('\n')).toContain('no release tags found; will track main')

    const failing = scripted([['git ls-remote', { ok: false, status: 128, stderr: 'fatal: unable to access' }]])
    const failIo = collect()
    expect(await runUpdate({
      packageRoot: root, currentVersion: '0.5.0', env: {}, runner: failing.runner, stdout: failIo.stdout, stderr: failIo.stderr,
    })).toBe(1)
    expect(failIo.errors.join('\n')).toContain('git ls-remote')
    expect(failIo.errors.join('\n')).toContain('fatal: unable to access')
  })

  it('never downgrades a prerelease to an older stable, but offers the stable of its own base', async () => {
    const root = checkoutRoot('0.6.0-rc.1')
    const older = scripted([['git ls-remote', { stdout: lsRemoteOutput('v0.5.2') }]])
    const io = collect()
    expect(await runUpdate({
      packageRoot: root, currentVersion: '0.6.0-rc.1', env: {}, runner: older.runner, stdout: io.stdout, stderr: io.stderr,
    })).toBe(0)
    expect(io.lines.join('\n')).toContain('up to date')

    const sameBase = scripted([['git ls-remote', { stdout: lsRemoteOutput('v0.6.0') }]])
    const io2 = collect()
    expect(await runUpdate({
      packageRoot: root, currentVersion: '0.6.0-rc.1', check: true, env: {}, runner: sameBase.runner,
      stdout: io2.stdout, stderr: io2.stderr,
    })).toBe(0)
    expect(io2.lines.join('\n')).toContain('dst 0.6.0-rc.1 -> 0.6.0 available')
  })

  it('warns about an explicit non-default --repo on stderr, never for the default', async () => {
    const root = checkoutRoot('0.5.0')
    const custom = scripted([['git ls-remote', { stdout: lsRemoteOutput('v0.6.0') }]])
    const io = collect()
    expect(await runUpdate({
      packageRoot: root, currentVersion: '0.5.0', check: true, repo: 'https://example.invalid/fork.git',
      env: {}, runner: custom.runner, stdout: io.stdout, stderr: io.stderr,
    })).toBe(0)
    expect(io.errors.join('\n')).toContain('using a non-default repository: https://example.invalid/fork.git')
  })
})

describe('global npm install mode', () => {
  it('clones, installs, builds and packs in a temp dir, then installs the tarball globally', async () => {
    const { root, prefix } = globalRoot()
    let tempDir = ''
    const { runner, calls } = scripted([
      ['npm prefix -g', { stdout: `${prefix}\n` }],
      ['git ls-remote', { stdout: lsRemoteOutput('v0.4.0') }],
      ['npm pack', { stdout: 'dsh-tui-0.4.0.tgz\n' }],
    ], {
      onCall: call => {
        if (call.cmd === 'git' && call.args[0] === 'clone') {
          const cloneDir = call.args.at(-1) ?? ''
          tempDir = join(cloneDir, '..')
          mkdirSync(cloneDir, { recursive: true })
          writeFileSync(join(cloneDir, 'package.json'), JSON.stringify({ name: 'dsh-tui', version: '0.4.0' }))
        }
      },
    })
    const io = collect()
    expect(await runUpdate({
      packageRoot: root, currentVersion: '0.3.2', env: {}, runner, stdout: io.stdout, stderr: io.stderr,
    })).toBe(0)
    expect(io.lines.join('\n')).toContain('Updated dst: 0.3.2 -> 0.4.0')
    expect(io.lines.join('\n')).toContain('Restart any running dst session')
    const keys = calls.map(call => `${call.cmd} ${call.args.join(' ')}`)
    expect(keys.some(key => key.startsWith('npm install --include=dev --prefix '))).toBe(true)
    expect(keys.some(key => key.startsWith('npm run build'))).toBe(true)
    expect(keys.some(key => key.startsWith('npm install -g --ignore-scripts'))).toBe(true)
    expect(tempDir.length).toBeGreaterThan(0)
    expect(existsSync(tempDir)).toBe(false)
  })

  it('prefers a frozen pnpm install when a lockfile exists and fails without falling back', async () => {
    const { root, prefix } = globalRoot()
    const frozen = scripted([
      ['npm prefix -g', { stdout: `${prefix}\n` }],
      ['git ls-remote', { stdout: lsRemoteOutput('v0.4.0') }],
      ['pnpm --version', { stdout: '9.0.0\n' }],
      ['pnpm install --frozen-lockfile', { ok: false, status: 1, stderr: 'frozen lockfile mismatch' }],
    ], {
      onCall: call => {
        if (call.cmd === 'git' && call.args[0] === 'clone') {
          const cloneDir = call.args.at(-1) ?? ''
          mkdirSync(cloneDir, { recursive: true })
          writeFileSync(join(cloneDir, 'package.json'), JSON.stringify({ name: 'dsh-tui', version: '0.4.0' }))
          writeFileSync(join(cloneDir, 'pnpm-lock.yaml'), 'lockfileVersion: 9\n')
        }
      },
    })
    const io = collect()
    expect(await runUpdate({
      packageRoot: root, currentVersion: '0.3.2', env: {}, runner: frozen.runner, stdout: io.stdout, stderr: io.stderr,
    })).toBe(1)
    expect(io.errors.join('\n')).toContain('pnpm install --frozen-lockfile failed')
    expect(frozen.calls.some(call => call.cmd === 'npm' && call.args[0] === 'install')).toBe(false)
  })

  it('prints a JSON report and refuses a cloned package not named dsh-tui', async () => {
    const { root, prefix } = globalRoot()
    const jsonRun = scripted([
      ['npm prefix -g', { stdout: `${prefix}\n` }],
      ['git ls-remote', { stdout: lsRemoteOutput('v0.4.0') }],
      ['npm pack', { stdout: 'dsh-tui-0.4.0.tgz\n' }],
    ], {
      onCall: call => {
        if (call.cmd === 'git' && call.args[0] === 'clone') {
          const cloneDir = call.args.at(-1) ?? ''
          mkdirSync(cloneDir, { recursive: true })
          writeFileSync(join(cloneDir, 'package.json'), JSON.stringify({ name: 'dsh-tui', version: '0.4.0' }))
        }
      },
    })
    const io = collect()
    expect(await runUpdate({
      packageRoot: root, currentVersion: '0.3.2', json: true, env: {}, runner: jsonRun.runner,
      stdout: io.stdout, stderr: io.stderr,
    })).toBe(0)
    expect(JSON.parse(io.lines.join('\n'))).toMatchObject({
      ok: true, mode: 'global', previousVersion: '0.3.2', version: '0.4.0', ref: 'v0.4.0',
    })

    const wrongName = scripted([
      ['npm prefix -g', { stdout: `${prefix}\n` }],
      ['git ls-remote', { stdout: lsRemoteOutput('v0.4.0') }],
    ], {
      onCall: call => {
        if (call.cmd === 'git' && call.args[0] === 'clone') {
          const cloneDir = call.args.at(-1) ?? ''
          mkdirSync(cloneDir, { recursive: true })
          writeFileSync(join(cloneDir, 'package.json'), JSON.stringify({ name: 'not-dsh-tui', version: '0.4.0' }))
        }
      },
    })
    const wrongIo = collect()
    expect(await runUpdate({
      packageRoot: root, currentVersion: '0.3.2', env: {}, runner: wrongName.runner, stdout: wrongIo.stdout, stderr: wrongIo.stderr,
    })).toBe(1)
    expect(wrongIo.errors.join('\n')).toContain('refusing to install package "not-dsh-tui"')
  })

  it('cleans the temp clone and reports the failed step when a step fails mid-way', async () => {
    const { root, prefix } = globalRoot()
    let tempDir = ''
    const { runner } = scripted([
      ['npm prefix -g', { stdout: `${prefix}\n` }],
      ['git ls-remote', { stdout: lsRemoteOutput('v0.4.0') }],
      ['npm pack', { ok: false, status: 1, stderr: 'pack exploded' }],
    ], {
      onCall: call => {
        if (call.cmd === 'git' && call.args[0] === 'clone') {
          const cloneDir = call.args.at(-1) ?? ''
          tempDir = join(cloneDir, '..')
          mkdirSync(cloneDir, { recursive: true })
          writeFileSync(join(cloneDir, 'package.json'), JSON.stringify({ name: 'dsh-tui', version: '0.4.0' }))
        }
      },
    })
    const io = collect()
    expect(await runUpdate({
      packageRoot: root, currentVersion: '0.3.2', env: {}, runner, stdout: io.stdout, stderr: io.stderr,
    })).toBe(1)
    expect(io.errors.join('\n')).toContain('npm pack failed: pack exploded')
    expect(io.lines).toEqual([])
    expect(tempDir.length).toBeGreaterThan(0)
    expect(existsSync(tempDir)).toBe(false)
  })
})

describe('linked checkout mode (scripted)', () => {
  it('refuses a dirty tree without fetching and refuses non-main branches without --ref', async () => {
    const root = checkoutRoot()
    const dirty = scripted([['git ls-remote', { stdout: lsRemoteOutput('v0.6.0') }]], { status: ' M notes.txt\n' })
    const io = collect()
    expect(await runUpdate({
      packageRoot: root, currentVersion: '0.5.0', env: {}, runner: dirty.runner, stdout: io.stdout, stderr: io.stderr,
    })).toBe(1)
    expect(io.errors.join('\n')).toContain('working tree has uncommitted changes')
    expect(dirty.calls.some(call => call.args[0] === 'fetch')).toBe(false)

    const dev = scripted([['git ls-remote', { stdout: lsRemoteOutput('v0.6.0') }]], { branch: 'dev' })
    const devIo = collect()
    expect(await runUpdate({
      packageRoot: root, currentVersion: '0.5.0', env: {}, runner: dev.runner, stdout: devIo.stdout, stderr: devIo.stderr,
    })).toBe(1)
    expect(devIo.errors.join('\n')).toContain('checkout is on branch "dev"')

    const detached = scripted([['git ls-remote', { stdout: lsRemoteOutput('v0.6.0') }]], { branch: null })
    const detIo = collect()
    expect(await runUpdate({
      packageRoot: root, currentVersion: '0.5.0', env: {}, runner: detached.runner, stdout: detIo.stdout, stderr: detIo.stderr,
    })).toBe(1)
    expect(detIo.errors.join('\n')).toContain('checkout is detached')
  })

  it('fast-forwards main to the latest tag with --no-overwrite-ignore, installs and builds', async () => {
    const root = checkoutRoot('0.5.0')
    const { runner, calls } = scripted([['git ls-remote', { stdout: lsRemoteOutput('v0.6.0') }]], {
      onCall: call => {
        // The fast-forward lands the new release's package.json in the checkout.
        if (call.cmd === 'git' && call.args[0] === 'merge') {
          writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'dsh-tui', version: '0.6.0' }))
        }
      },
    })
    const io = collect()
    expect(await runUpdate({
      packageRoot: root, currentVersion: '0.5.0', env: {}, runner, stdout: io.stdout, stderr: io.stderr,
    })).toBe(0)
    expect(io.lines.join('\n')).toContain('Updated dst (checkout): 0.5.0 -> 0.6.0')
    const keys = calls.map(call => `${call.cmd} ${call.args.join(' ')}`)
    expect(keys).toContain('git fetch --no-tags -- https://github.com/fizban007/dsh-tui.git v0.6.0')
    expect(keys).toContain('git merge --ff-only --no-overwrite-ignore FETCH_HEAD')
    expect(keys.some(key => key.startsWith('npm install --include=dev --prefix') && key.includes('--no-package-lock'))).toBe(true)
    expect(keys.some(key => key === 'npm run build')).toBe(true)
  })

  it('checks out an explicit tag detached and reports JSON for a checkout update', async () => {
    const root = checkoutRoot('0.5.0')
    const { runner, calls } = scripted([], {
      onCall: call => {
        if (call.cmd === 'git' && call.args.includes('--detach') && call.args.at(-1) === 'FETCH_HEAD') {
          writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'dsh-tui', version: '0.6.0' }))
        }
      },
      respond: key => key.startsWith('git rev-parse --verify --quiet refs/tags/v0.6.0')
        ? { ...OK, stdout: `${MOVED_COMMIT}\n` }
        : undefined,
    })
    const io = collect()
    expect(await runUpdate({
      packageRoot: root, currentVersion: '0.5.0', ref: 'v0.6.0', json: true, env: {}, runner,
      stdout: io.stdout, stderr: io.stderr,
    })).toBe(0)
    const keys = calls.map(call => `${call.cmd} ${call.args.join(' ')}`)
    expect(keys).toContain('git checkout --detach --no-overwrite-ignore --quiet FETCH_HEAD')
    expect(keys).not.toContain('git merge --ff-only --no-overwrite-ignore FETCH_HEAD')
    expect(JSON.parse(io.lines.join('\n'))).toMatchObject({
      ok: true, mode: 'checkout', previousVersion: '0.5.0', version: '0.6.0', ref: 'v0.6.0',
    })
  })

  it('fast-forwards the current branch when --ref names the branch the user is on', async () => {
    const root = checkoutRoot('0.5.0')
    const { runner, calls } = scripted([])
    const io = collect()
    expect(await runUpdate({
      packageRoot: root, currentVersion: '0.5.0', ref: 'main', env: {}, runner, stdout: io.stdout, stderr: io.stderr,
    })).toBe(0)
    expect(calls.map(call => `${call.cmd} ${call.args.join(' ')}`)).toContain('git merge --ff-only --no-overwrite-ignore FETCH_HEAD')
  })

  it('refuses before moving on a Git older than 2.14', async () => {
    const root = checkoutRoot('0.5.0')
    const { runner, calls } = scripted([['git ls-remote', { stdout: lsRemoteOutput('v0.6.0') }]], {
      gitVersion: 'git version 2.13.7',
    })
    const io = collect()
    expect(await runUpdate({
      packageRoot: root, currentVersion: '0.5.0', env: {}, runner, stdout: io.stdout, stderr: io.stderr,
    })).toBe(1)
    expect(io.errors.join('\n')).toContain('safe update needs Git 2.14+')
    const keys = calls.map(call => `${call.cmd} ${call.args.join(' ')}`)
    expect(keys.some(key => key.startsWith('git merge') || key.startsWith('git checkout'))).toBe(false)
  })

  it('rolls back a failed build: detaches, CAS-updates main back, reattaches, rebuilds and restores dist', async () => {
    const root = checkoutRoot('0.5.0')
    let buildCalls = 0
    const { runner, calls } = scripted([['git ls-remote', { stdout: lsRemoteOutput('v0.6.0') }]], {
      respond: key => {
        if (key === 'npm run build') {
          buildCalls += 1
          if (buildCalls === 1) return { ok: false, status: 1, stdout: '', stderr: 'build exploded' }
          touchDist(root, 'rebuilt')
          return { ...OK }
        }
        return undefined
      },
    })
    const io = collect()
    expect(await runUpdate({
      packageRoot: root, currentVersion: '0.5.0', env: {}, runner, stdout: io.stdout, stderr: io.stderr,
    })).toBe(1)
    const message = io.errors.join('\n')
    expect(message).toContain('update failed: npm run build failed: build exploded')
    expect(message).toContain('rolled back to 111111111111 and rebuilt')
    const keys = calls.map(call => `${call.cmd} ${call.args.join(' ')}`)
    expect(keys).toContain(`git update-ref -m dst update rollback refs/heads/main ${HEAD_COMMIT} ${MOVED_COMMIT}`)
    expect(keys).toContain('git checkout --no-overwrite-ignore --quiet main')
    expect(buildCalls).toBe(2)
  })

  it('reinstalls dependencies during rollback when a manifest changed and restores the dist backup when the rebuild fails', async () => {
    const root = checkoutRoot('0.5.0')
    let installs = 0
    let builds = 0
    const { runner } = scripted([['git ls-remote', { stdout: lsRemoteOutput('v0.6.0') }]], {
      respond: key => {
        if (key === 'npm install --include=dev --prefix') return undefined
        if (key.startsWith('npm install --include=dev --prefix')) {
          installs += 1
          return { ...OK }
        }
        if (key === 'npm run build') {
          builds += 1
          return { ok: false, status: 1, stdout: '', stderr: 'always broken' }
        }
        if (key.startsWith('git diff --name-only')) return { ...OK, stdout: 'package.json\n' }
        return undefined
      },
    })
    const io = collect()
    expect(await runUpdate({
      packageRoot: root, currentVersion: '0.5.0', env: {}, runner, stdout: io.stdout, stderr: io.stderr,
    })).toBe(1)
    expect(installs).toBe(2)
    expect(builds).toBe(2)
    const message = io.errors.join('\n')
    expect(message).toContain('the rebuild failed (always broken) — restored the previous dist/')
    expect(readFileSync(join(root, 'dist', 'cli.js'), 'utf8')).toBe('// old\n')
  })

  it('stops before touching Git when a tracked edit appears during the build and keeps it', async () => {
    const root = checkoutRoot('0.5.0')
    const { runner, calls } = scripted([['git ls-remote', { stdout: lsRemoteOutput('v0.6.0') }]], {
      respond: key => {
        if (key === 'git status --porcelain --untracked-files=no') return { ...OK, stdout: ' M notes.txt\n' }
        if (key === 'npm run build') return { ok: false, status: 1, stdout: '', stderr: 'build exploded' }
        return undefined
      },
    })
    const io = collect()
    expect(await runUpdate({
      packageRoot: root, currentVersion: '0.5.0', env: {}, runner, stdout: io.stdout, stderr: io.stderr,
    })).toBe(1)
    const message = io.errors.join('\n')
    expect(message).toContain('rollback stopped before touching git')
    expect(message).toContain('M notes.txt')
    expect(message).toContain('your changes were kept')
    expect(message).toContain(`the previous commit is ${HEAD_COMMIT.slice(0, 12)}`)
    expect(message).toContain('git checkout --no-overwrite-ignore main && npm run build')
    const keys = calls.map(call => `${call.cmd} ${call.args.join(' ')}`)
    expect(keys.some(key => key.startsWith('git checkout') || key.startsWith('git update-ref'))).toBe(false)
  })

  it('never moves a branch this update did not move when a detached tag update fails', async () => {
    const root = checkoutRoot('0.5.0')
    const { runner, calls } = scripted([], {
      respond: key => {
        if (key.startsWith('git rev-parse --verify --quiet refs/tags/v0.6.0')) return { ...OK, stdout: `${MOVED_COMMIT}\n` }
        if (key === 'npm run build') return { ok: false, status: 1, stdout: '', stderr: 'build exploded' }
        if (key === 'git checkout --no-overwrite-ignore --quiet main') return { ...OK }
        return undefined
      },
    })
    const baselineTip = HEAD_COMMIT
    const io = collect()
    expect(await runUpdate({
      packageRoot: root, currentVersion: '0.5.0', ref: 'v0.6.0', env: {}, runner,
      stdout: io.stdout, stderr: io.stderr,
    })).toBe(1)
    const keys = calls.map(call => `${call.cmd} ${call.args.join(' ')}`)
    // Detached update never CAS-updates the branch; it only reattaches after verifying the tip.
    expect(keys.some(key => key.startsWith('git update-ref -m dst update rollback'))).toBe(false)
    expect(io.errors.join('\n')).toContain('rolled back to')
    void baselineTip
  })

  it('does not rewrite the branch when the fast-forward was a no-op', async () => {
    const root = checkoutRoot('0.5.0')
    const { runner, calls } = scripted([['git ls-remote', { stdout: lsRemoteOutput('v0.6.0') }]], {
      head: MOVED_COMMIT,
      respond: key => {
        if (key === 'npm run build') return { ok: false, status: 1, stdout: '', stderr: 'build exploded' }
        return undefined
      },
    })
    const io = collect()
    expect(await runUpdate({
      packageRoot: root, currentVersion: '0.5.0', env: {}, runner, stdout: io.stdout, stderr: io.stderr,
    })).toBe(1)
    const keys = calls.map(call => `${call.cmd} ${call.args.join(' ')}`)
    expect(keys.some(key => key.startsWith('git update-ref -m dst update rollback'))).toBe(false)
    expect(io.errors.join('\n')).toContain('the checkout was already at')
  })

  it('installs SIGINT/SIGTERM handlers, aborts on a signal, rolls back and exits 130', async () => {
    const baselineInt = new Set(process.listeners('SIGINT'))
    const baselineTerm = new Set(process.listeners('SIGTERM'))
    const root = checkoutRoot('0.5.0')
    const { runner } = scripted([['git ls-remote', { stdout: lsRemoteOutput('v0.6.0') }]], {
      respond: key => {
        if (key === 'npm run build') {
          const handler = process.listeners('SIGINT').find(listener => !baselineInt.has(listener))
          expect(handler).toBeDefined()
          ;(handler as () => void)()
          return { ...OK }
        }
        return undefined
      },
    })
    const io = collect()
    expect(await runUpdate({
      packageRoot: root, currentVersion: '0.5.0', env: {}, runner, stdout: io.stdout, stderr: io.stderr,
    })).toBe(130)
    expect(io.errors.join('\n')).toContain('update interrupted (SIGINT)')
    expect(io.errors.join('\n')).toContain('rolled back to 111111111111')
    expect(process.listeners('SIGINT').every(listener => baselineInt.has(listener))).toBe(true)
    expect(process.listeners('SIGTERM').every(listener => baselineTerm.has(listener))).toBe(true)
  })

  it('aborts a global install on SIGTERM, cleans the temp dir and never reports Updated', async () => {
    const baselineTerm = new Set(process.listeners('SIGTERM'))
    const { root, prefix } = globalRoot()
    let tempDir = ''
    const { runner, calls } = scripted([
      ['npm prefix -g', { stdout: `${prefix}\n` }],
      ['git ls-remote', { stdout: lsRemoteOutput('v0.4.0') }],
    ], {
      onCall: call => {
        if (call.cmd === 'git' && call.args[0] === 'clone') {
          const cloneDir = call.args.at(-1) ?? ''
          tempDir = join(cloneDir, '..')
          mkdirSync(cloneDir, { recursive: true })
          writeFileSync(join(cloneDir, 'package.json'), JSON.stringify({ name: 'dsh-tui', version: '0.4.0' }))
        }
      },
      respond: key => {
        if (key.startsWith('npm pack')) {
          const handler = process.listeners('SIGTERM').find(listener => !baselineTerm.has(listener))
          expect(handler).toBeDefined()
          ;(handler as () => void)()
          return { ...OK, stdout: 'dsh-tui-0.4.0.tgz\n' }
        }
        return undefined
      },
    })
    const io = collect()
    expect(await runUpdate({
      packageRoot: root, currentVersion: '0.3.2', env: {}, runner, stdout: io.stdout, stderr: io.stderr,
    })).toBe(143)
    expect(io.lines).toEqual([])
    expect(io.errors).toEqual(['update interrupted (SIGTERM)'])
    expect(calls.some(call => call.cmd === 'npm' && call.args[0] === 'install' && call.args.includes('-g'))).toBe(false)
    expect(tempDir.length).toBeGreaterThan(0)
    expect(existsSync(tempDir)).toBe(false)
    expect(process.listeners('SIGTERM').every(listener => baselineTerm.has(listener))).toBe(true)
  })

  it('emits { ok: false, error } as JSON when --json is given and a step fails', async () => {
    const root = checkoutRoot('0.5.0')
    const { runner } = scripted([['git ls-remote', { stdout: lsRemoteOutput('v0.6.0') }]], {
      respond: key => key === 'npm run build'
        ? { ok: false, status: 1, stdout: '', stderr: 'build exploded' }
        : undefined,
    })
    const io = collect()
    expect(await runUpdate({
      packageRoot: root, currentVersion: '0.5.0', json: true, env: {}, runner, stdout: io.stdout, stderr: io.stderr,
    })).toBe(1)
    expect(JSON.parse(io.lines.join('\n'))).toMatchObject({ ok: false })
    expect(JSON.parse(io.lines.join('\n')).error).toContain('build exploded')
    expect(io.errors).toEqual([])
  })
})

describe('linked checkout mode (real git)', () => {
  it('fast-forwards main to the fetched tag, builds in place and cleans the dist backup', async () => {
    const { source, checkout, previous, env, git } = realFixture()
    const { runner } = realGitRunner(env, (cmd, args) => {
      if (cmd === 'npm' && args[0] === 'run' && args[1] === 'build') { touchDist(checkout, 'new'); return { ...OK } }
      return { ...OK }
    })
    const backupsBefore = new Set(readdirSync(tmpdir()).filter(name => name.startsWith('dsh-tui-dist-backup-')))
    const io = collect()
    expect(await runUpdate({
      packageRoot: checkout, currentVersion: '0.5.2', repo: source, env, runner, stdout: io.stdout, stderr: io.stderr,
    })).toBe(0)
    expect(io.lines.join('\n')).toContain('Updated dst (checkout): 0.5.2 -> 0.6.0')
    expect(git(['rev-parse', 'HEAD'], checkout)).not.toBe(previous)
    expect(git(['symbolic-ref', '--short', 'HEAD'], checkout)).toBe('main')
    expect(readFileSync(join(checkout, 'notes.txt'), 'utf8')).toBe('two\n')
    expect(readFileSync(join(checkout, 'dist', 'cli.js'), 'utf8')).toBe('// new\n')
    const backupsAfter = readdirSync(tmpdir()).filter(name => name.startsWith('dsh-tui-dist-backup-') && !backupsBefore.has(name))
    expect(backupsAfter).toEqual([])
  }, 30_000)

  it('refuses a dirty real working tree without fetching', async () => {
    const { source, checkout, previous, env, git } = realFixture()
    writeFileSync(join(checkout, 'notes.txt'), 'dirty\n')
    const { runner, calls } = realGitRunner(env, () => ({ ...OK }))
    const io = collect()
    expect(await runUpdate({
      packageRoot: checkout, currentVersion: '0.5.2', repo: source, env, runner, stdout: io.stdout, stderr: io.stderr,
    })).toBe(1)
    expect(io.errors.join('\n')).toContain('working tree has uncommitted changes')
    expect(calls.some(key => key.startsWith('git fetch'))).toBe(false)
    expect(git(['rev-parse', 'HEAD'], checkout)).toBe(previous)
  }, 30_000)

  it('refuses a forward move that would overwrite an ignored local file (--no-overwrite-ignore)', async () => {
    const { source, checkout, previous, env, git } = realFixture()
    // Release v0.6.1 tracks b.txt, which the checkout holds as an ignored local file.
    writeFileSync(join(source, 'b.txt'), 'incoming\n')
    git(['add', '-f', 'b.txt'], source)
    git(['commit', '-qm', 'v0.6.1'], source)
    git(['tag', 'v0.6.1'], source)
    writeFileSync(join(checkout, 'b.txt'), 'local personal\n')

    const { runner, calls } = realGitRunner(env, () => ({ ...OK }))
    const io = collect()
    expect(await runUpdate({
      packageRoot: checkout, currentVersion: '0.5.2', repo: source, env, runner, stdout: io.stdout, stderr: io.stderr,
    })).toBe(1)
    const message = io.errors.join('\n')
    expect(message).toContain('cannot fast-forward')
    expect(message).toContain(`the checkout was already at ${previous.slice(0, 12)}`)
    expect(calls).toContain('git merge --ff-only --no-overwrite-ignore FETCH_HEAD')
    expect(git(['rev-parse', 'HEAD'], checkout)).toBe(previous)
    expect(readFileSync(join(checkout, 'b.txt'), 'utf8')).toBe('local personal\n')
  }, 30_000)

  it('rolls back a failed build: main returns to the previous commit, HEAD re-attaches and dist is rebuilt', async () => {
    const { source, checkout, previous, env, git } = realFixture()
    let builds = 0
    const { runner, calls } = realGitRunner(env, (cmd, args) => {
      if (cmd === 'npm' && args[0] === 'run' && args[1] === 'build') {
        builds += 1
        if (builds === 1) return { ok: false, status: 1, stdout: '', stderr: 'tsc exploded' }
        touchDist(checkout, 'rebuilt')
        return { ...OK }
      }
      return { ...OK }
    })
    const io = collect()
    expect(await runUpdate({
      packageRoot: checkout, currentVersion: '0.5.2', repo: source, env, runner, stdout: io.stdout, stderr: io.stderr,
    })).toBe(1)
    expect(git(['rev-parse', 'HEAD'], checkout)).toBe(previous)
    expect(git(['symbolic-ref', '--short', 'HEAD'], checkout)).toBe('main')
    expect(git(['rev-parse', 'refs/heads/main'], checkout)).toBe(previous)
    expect(readFileSync(join(checkout, 'notes.txt'), 'utf8')).toBe('one\n')
    expect(readFileSync(join(checkout, 'dist', 'cli.js'), 'utf8')).toBe('// rebuilt\n')
    const message = io.errors.join('\n')
    expect(message).toContain(`rolled back to ${previous.slice(0, 12)} and rebuilt`)
    expect(calls.some(key => key.startsWith('git update-ref -m dst update rollback refs/heads/main'))).toBe(true)
    expect(builds).toBe(2)
  }, 30_000)

  it('stops rollback before touching git when the user commits on main during a failing build', async () => {
    const { source, checkout, previous, env, git } = realFixture()
    let userCommit = ''
    const { runner } = realGitRunner(env, (cmd, args) => {
      if (cmd === 'npm' && args[0] === 'run' && args[1] === 'build') {
        writeFileSync(join(checkout, 'user.txt'), 'personal work\n')
        git(['add', 'user.txt'], checkout)
        git(['commit', '-qm', 'user commit'], checkout)
        userCommit = git(['rev-parse', 'HEAD'], checkout)
        return { ok: false, status: 1, stdout: '', stderr: 'tsc exploded' }
      }
      return { ...OK }
    })
    const io = collect()
    expect(await runUpdate({
      packageRoot: checkout, currentVersion: '0.5.2', repo: source, env, runner, stdout: io.stdout, stderr: io.stderr,
    })).toBe(1)
    const message = io.errors.join('\n')
    expect(message).toContain('rollback stopped before touching git')
    expect(message).toContain('your changes were kept')
    expect(message).toContain(`HEAD is at ${userCommit.slice(0, 12)} on main`)
    expect(message).toContain(`the previous commit is ${previous.slice(0, 12)}`)
    // The recovery recipe must never reset a branch the user advanced onto their own commit.
    expect(message).not.toContain('git update-ref')
    expect(message).toContain(`git checkout --no-overwrite-ignore --detach ${previous}`)
    expect(git(['rev-parse', 'refs/heads/main'], checkout)).toBe(userCommit)
    expect(git(['rev-parse', 'HEAD'], checkout)).toBe(userCommit)
  }, 30_000)

  it('leaves a branch this update never moved untouched when a detached tag rollback finds it advanced', async () => {
    const { source, checkout, previous, env, git } = realFixture()
    const tagCommit = git(['rev-parse', 'v0.6.0'], source)
    let userCommit = ''
    const { runner, calls } = realGitRunner(env, (cmd, args) => {
      if (cmd === 'npm' && args[0] === 'run' && args[1] === 'build') {
        // The user commits on main while the checkout is detached at the tag.
        git(['symbolic-ref', 'HEAD', 'refs/heads/main'], checkout)
        writeFileSync(join(checkout, 'user.txt'), 'personal work\n')
        git(['add', 'user.txt'], checkout)
        git(['commit', '-qm', 'user commit'], checkout)
        userCommit = git(['rev-parse', 'HEAD'], checkout)
        git(['checkout', '--detach', tagCommit], checkout)
        return { ok: false, status: 1, stdout: '', stderr: 'tsc exploded' }
      }
      return { ...OK }
    })
    const io = collect()
    expect(await runUpdate({
      packageRoot: checkout, currentVersion: '0.5.2', repo: source, ref: 'v0.6.0', env, runner,
      stdout: io.stdout, stderr: io.stderr,
    })).toBe(1)
    const message = io.errors.join('\n')
    expect(message).toContain(`branch main is at ${userCommit.slice(0, 12)} instead of ${previous.slice(0, 12)}`)
    expect(message).toContain('left untouched')
    // `main` was never moved by this update, so the recovery recipe only detaches: the
    // command it prints must never reset `main` off the user's commit.
    expect(message).not.toContain('git update-ref')
    expect(message).toContain(`git checkout --no-overwrite-ignore --detach ${previous}`)
    expect(git(['rev-parse', 'refs/heads/main'], checkout)).toBe(userCommit)
    expect(git(['rev-parse', 'HEAD'], checkout)).toBe(tagCommit)
    expect(calls.some(key => key.startsWith('git update-ref -m dst update rollback'))).toBe(false)
  }, 30_000)

  it('detaches for an explicit tag ref and reports JSON on failure', async () => {
    const { source, checkout, previous, env, git } = realFixture()
    const tagCommit = git(['rev-parse', 'v0.6.0'], source)
    const { runner } = realGitRunner(env, (cmd, args) => {
      if (cmd === 'npm' && args[0] === 'run' && args[1] === 'build') {
        return { ok: false, status: 1, stdout: '', stderr: 'tsc exploded' }
      }
      return { ...OK }
    })
    const io = collect()
    expect(await runUpdate({
      packageRoot: checkout, currentVersion: '0.5.2', repo: source, ref: 'v0.6.0', json: true, env, runner,
      stdout: io.stdout, stderr: io.stderr,
    })).toBe(1)
    const report = JSON.parse(io.lines.join('\n')) as Record<string, unknown>
    expect(report.ok).toBe(false)
    expect(String(report.error)).toContain('tsc exploded')
    // The rollback re-attached main (it had not moved), back at the previous commit.
    expect(git(['symbolic-ref', '--short', 'HEAD'], checkout)).toBe('main')
    expect(git(['rev-parse', 'HEAD'], checkout)).toBe(previous)
    void tagCommit
  }, 30_000)

  it('prints a CAS update-ref recipe only while the branch still stands at the commit this update moved it to', async () => {
    const { source, checkout, previous, env, git } = realFixture()
    const movedTo = git(['rev-parse', 'HEAD'], source)
    // The rollback's own detached checkout fails while `main` is still at `movedTo`, so the
    // failure report carries a recovery recipe and the branch was NOT moved by the rollback.
    const runner: UpdateRunner = (cmd, args, opts) => {
      if (cmd === 'npm' && args[0] === 'run' && args[1] === 'build') {
        return { ok: false, status: 1, stdout: '', stderr: 'tsc exploded' }
      }
      if (cmd === 'git' && args[0] === 'checkout' && args.includes('--detach') && args.includes(previous)) {
        return { ok: false, status: 1, stdout: '', stderr: 'ignored file in the way' }
      }
      return defaultRunner(cmd, args, { ...opts, env })
    }
    const io = collect()
    expect(await runUpdate({
      packageRoot: checkout, currentVersion: '0.5.2', repo: source, env, runner, stdout: io.stdout, stderr: io.stderr,
    })).toBe(1)
    const message = io.errors.join('\n')
    expect(message).toContain('rollback failed')
    // The branch is still at the commit the update advanced it to, so the recipe may reset
    // it back with the CAS-guarded `git update-ref refs/heads/main <previous> <movedTo>`.
    expect(message).toContain(`git update-ref refs/heads/main ${previous} ${movedTo}`)
    expect(git(['rev-parse', 'refs/heads/main'], checkout)).toBe(movedTo)
    expect(git(['rev-parse', 'HEAD'], checkout)).toBe(movedTo)
  }, 30_000)
})
