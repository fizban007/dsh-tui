import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  DEFAULT_UPDATE_REPO,
  UpdateInputError,
  compareSemver,
  isGitCheckout,
  parseSemver,
  pickLatestSemverTag,
  resolveRepoUrl,
  runUpdate,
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

afterEach(() => {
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
    return { ...OK }
  }
  return { runner, calls }
}

/** A package root that is NOT a linked git checkout (global npm install mode). */
function globalRoot(): string {
  return temp('dsh-tui-update-pkg-')
}

/** A package root that IS a linked git checkout (`.git` present), with a package.json. */
function checkoutRoot(version = '0.5.0'): string {
  const root = temp('dsh-tui-update-checkout-')
  mkdirSync(join(root, '.git'))
  writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'dsh-tui', version }))
  return root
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
    expect(blank.errors).toEqual(['--ref needs a value: dsh-tui update --ref <tag|branch>'])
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
    expect(plain.lines).toEqual(['dsh-tui 0.3.2 -> 0.4.0 available (run `dsh-tui update`)'])
    // Only the tag listing ran: nothing was cloned, installed or built.
    expect(calls.map(callKey)).toEqual([`git ls-remote --tags --refs ${DEFAULT_UPDATE_REPO}`])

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
    expect(plain.lines).toEqual(['dsh-tui 0.4.0 is up to date'])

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
    const { runner, calls } = scripted([
      ['git ls-remote', { stdout: lsRemoteOutput('v0.4.0') }],
      ['npm pack', { stdout: 'dsh-tui-0.4.0.tgz\n' }],
    ])
    const io = collect()
    expect(await runUpdate({
      packageRoot: root, currentVersion: '0.4.0', runner, stdout: io.stdout, stderr: io.stderr,
    })).toBe(0)
    expect(io.lines).toEqual(['dsh-tui 0.4.0 is up to date'])
    expect(calls.map(callKey)).toEqual([`git ls-remote --tags --refs ${DEFAULT_UPDATE_REPO}`])

    // `--force` updates anyway even though the versions match.
    const forced = collect()
    expect(await runUpdate({
      packageRoot: root, currentVersion: '0.4.0', force: true, runner, stdout: forced.stdout, stderr: forced.stderr,
    })).toBe(0)
    expect(calls.some(call => call.cmd === 'git' && call.args[0] === 'clone')).toBe(true)
    expect(forced.lines[0]).toBe('Updated dsh-tui: 0.4.0 -> 0.4.0')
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
      `git ls-remote --tags --refs ${DEFAULT_UPDATE_REPO}`,
      `git clone --depth 1 --branch v0.4.0 -- ${DEFAULT_UPDATE_REPO} ${cloneDir}`,
      `npm install --include=dev --prefix ${cloneDir}`,
      'npm run build',
      'npm pack --ignore-scripts',
      `npm install -g --ignore-scripts ${join(cloneDir, 'dsh-tui-0.4.0.tgz')}`,
    ])
    const [, clone, localInstall, build, pack, globalInstall] = calls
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
      'Updated dsh-tui: 0.3.2 -> 0.4.1',
      'Restart any running dsh-tui session to use the new version.',
    ])
    // The temp clone and its directory are gone afterwards.
    expect(tempDir.length).toBeGreaterThan(0)
    expect(existsSync(cloneDir)).toBe(false)
    expect(existsSync(tempDir)).toBe(false)
  })

  it('prints a JSON report when --json is given and falls back to the tag version when the clone has no package.json', async () => {
    const root = globalRoot()
    const { runner } = scripted([
      ['git ls-remote', { stdout: lsRemoteOutput('v0.4.0') }],
      ['npm pack', { stdout: 'dsh-tui-0.4.0.tgz\n' }],
    ])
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
    })
  })

  it('uses pnpm when the clone has a lockfile, falling back to a plain pnpm install', async () => {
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
          writeFileSync(join(cloneDir, 'pnpm-lock.yaml'), "lockfileVersion: '9.0'\n")
        }
      },
    )
    const io = collect()
    expect(await runUpdate({
      packageRoot: root, currentVersion: '0.3.2', env: {}, runner, stdout: io.stdout, stderr: io.stderr,
    })).toBe(0)
    expect(calls.map(callKey)).toEqual([
      `git ls-remote --tags --refs ${DEFAULT_UPDATE_REPO}`,
      `git clone --depth 1 --branch v0.4.0 -- ${DEFAULT_UPDATE_REPO} ${cloneDir}`,
      'pnpm --version',
      'pnpm install --frozen-lockfile',
      'pnpm install',
      'npm run build',
      'npm pack --ignore-scripts',
      `npm install -g --ignore-scripts ${join(cloneDir, 'dsh-tui-0.4.0.tgz')}`,
    ])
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
    const ok = scripted([
      ['npm pack', { stdout: 'dsh-tui-0.4.0.tgz\n' }],
    ])
    const io = collect()
    expect(await runUpdate({
      packageRoot: root, currentVersion: '0.4.0', ref: 'v0.4.0', env: {}, runner: ok.runner, stdout: io.stdout, stderr: io.stderr,
    })).toBe(0)
    expect(ok.calls.some(call => call.cmd === 'git' && call.args[0] === 'ls-remote')).toBe(false)
    expect(ok.calls[0]?.args.slice(0, 6)).toEqual(['clone', '--depth', '1', '--branch', 'v0.4.0', '--'])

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

  it('fetches, fast-forwards main, installs and builds in place on a clean tree', async () => {
    const root = checkoutRoot('0.5.0')
    const env: NodeJS.ProcessEnv = { PATH: '/usr/bin', NPM_CONFIG_PREFIX: '/usr/local/npm-global' }
    const { runner, calls } = scripted([
      ['git ls-remote', { stdout: lsRemoteOutput('v0.5.0') }],
      ['git status', { stdout: '' }],
      ['git rev-parse --abbrev-ref HEAD', { stdout: 'main\n' }],
    ])
    const io = collect()
    expect(await runUpdate({
      packageRoot: root, currentVersion: '0.4.0', env, runner, stdout: io.stdout, stderr: io.stderr,
    })).toBe(0)
    expect(io.errors).toEqual([])
    expect(io.lines).toEqual(['Updated dsh-tui (checkout): 0.4.0 -> 0.5.0'])
    expect(calls.map(callKey)).toEqual([
      `git ls-remote --tags --refs ${DEFAULT_UPDATE_REPO}`,
      'git status --porcelain',
      'git fetch origin --tags',
      'git rev-parse --abbrev-ref HEAD',
      'git merge --ff-only origin/main',
      `npm install --include=dev --prefix ${root}`,
      'npm run build',
    ])
    for (const call of calls.slice(1)) expect(call.cwd).toBe(root)
    // The local install and build never see a global npm prefix.
    for (const call of calls.slice(5)) {
      expect(call.env?.NPM_CONFIG_PREFIX).toBeUndefined()
      expect(call.env?.PATH).toBe('/usr/bin')
    }
  })

  it('reports JSON for a checkout update and refuses a non-main branch', async () => {
    const root = checkoutRoot('0.5.0')
    const { runner } = scripted([
      ['git ls-remote', { stdout: lsRemoteOutput('v0.5.0') }],
      ['git status', { stdout: '' }],
      ['git rev-parse --abbrev-ref HEAD', { stdout: 'main\n' }],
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
    const onBranch = scripted([
      ['git ls-remote', { stdout: lsRemoteOutput('v0.5.0') }],
      ['git status', { stdout: '' }],
      ['git rev-parse --abbrev-ref HEAD', { stdout: 'feature/x\n' }],
    ])
    const branchIo = collect()
    expect(await runUpdate({
      packageRoot: branchRoot, currentVersion: '0.4.0', env: {}, runner: onBranch.runner, stdout: branchIo.stdout, stderr: branchIo.stderr,
    })).toBe(1)
    expect(branchIo.errors[0]).toContain('checkout is on branch "feature/x"')
    expect(onBranch.calls.some(call => call.args[0] === 'merge')).toBe(false)
  })

  it('checks out a tag for an explicit --ref without merging', async () => {
    const root = checkoutRoot('0.6.0')
    const { runner, calls } = scripted([
      ['git status', { stdout: '' }],
      ['git rev-parse --verify --quiet refs/tags/v0.6.0', { stdout: 'abcdef1234567890\n' }],
    ])
    const io = collect()
    expect(await runUpdate({
      packageRoot: root, currentVersion: '0.4.0', ref: 'v0.6.0', env: {}, runner, stdout: io.stdout, stderr: io.stderr,
    })).toBe(0)
    expect(io.lines).toEqual(['Updated dsh-tui (checkout): 0.4.0 -> 0.6.0'])
    expect(calls.map(callKey)).toEqual([
      'git status --porcelain',
      'git fetch origin --tags',
      'git rev-parse --verify --quiet refs/tags/v0.6.0',
      'git checkout v0.6.0',
      `npm install --include=dev --prefix ${root}`,
      'npm run build',
    ])
  })
})
