import { mkdtempSync, mkdirSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * What the (stubbed) commands saw: `dst` resolves `--repo`, `--add-dir` and `--max-tokens`
 * in `main` and hands them to the command, which merges `additionalWritableRoots` into the
 * overlay's sandbox policy and forwards `maxTokens` into `initialize`. Stubbing the
 * commands keeps the test hermetic: no `dsh` child is spawned.
 */
const captured = vi.hoisted(() => ({ probe: [] as Array<Record<string, any>>, raw: [] as Array<Record<string, any>> }))

vi.mock('../src/commands/probe.js', () => ({
  runProbe: async (options: Record<string, any>) => { captured.probe.push(options); return 0 },
}))
vi.mock('../src/commands/raw.js', () => ({
  runRaw: async (options: Record<string, any>) => { captured.raw.push(options); return 0 },
}))

import { main } from '../src/cli.js'
import { initializeParams } from '../src/dsh/connection.js'
import type { ModelRoute, ResolvedProfile } from '../src/types.js'

const ENV_KEYS = ['HOME', 'XDG_CONFIG_HOME', 'DSH_HOME', 'DSH_TUI_PROFILE'] as const
let saved: Record<string, string | undefined> = {}
let home = ''

beforeEach(() => {
  saved = {}
  for (const key of ENV_KEYS) saved[key] = process.env[key]
  home = mkdtempSync(join(tmpdir(), 'dsh-tui-wire-'))
  // A hermetic config home: `loadProfiles` sees only the built-in targets.
  process.env.HOME = home
  process.env.XDG_CONFIG_HOME = join(home, '.config')
  process.env.DSH_HOME = join(home, '.dsh')
  captured.probe.length = 0
  captured.raw.length = 0
})

afterEach(() => {
  for (const key of ENV_KEYS) {
    const value = saved[key]
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
})

describe('Wave 4A flag wiring (--repo, --add-dir, --max-tokens)', () => {
  it('forwards --repo as the profile cwd, --add-dir as additionalWritableRoots and --max-tokens into probe', async () => {
    const work = join(home, 'work')
    const extra = join(home, 'extra')
    mkdirSync(work)
    mkdirSync(extra)
    const code = await main(['probe', '--repo', work, '--add-dir', extra, '--add-dir', `${extra}/.`, '--max-tokens', '2048', '--json'])
    expect(code).toBe(0)
    expect(captured.probe).toHaveLength(1)
    const options = captured.probe[0]!
    expect(options.profile.cwd).toBe(realpathSync(work))
    // Repeated --add-dir values collapse to one canonical physical directory.
    expect(options.additionalWritableRoots).toEqual([realpathSync(extra)])
    expect(options.maxTokens).toBe(2048)
  })

  it('forwards the same options into raw and leaves them absent when not given', async () => {
    const work = join(home, 'work')
    const extra = join(home, 'extra')
    mkdirSync(work)
    mkdirSync(extra)
    const withFlags = await main(['raw', '--repo', work, '--add-dir', extra, '--max-tokens', '512', 'hello'])
    expect(withFlags).toBe(0)
    const rawOptions = captured.raw.at(-1)!
    expect(rawOptions.prompt).toBe('hello')
    expect(rawOptions.profile.cwd).toBe(realpathSync(work))
    expect(rawOptions.additionalWritableRoots).toEqual([realpathSync(extra)])
    expect(rawOptions.maxTokens).toBe(512)

    const plain = await main(['raw', 'hi'])
    expect(plain).toBe(0)
    const plainOptions = captured.raw.at(-1)!
    expect(plainOptions.prompt).toBe('hi')
    expect('additionalWritableRoots' in plainOptions).toBe(false)
    expect('maxTokens' in plainOptions).toBe(false)
  })

  it('keeps --repo as the update source URL for dst update', async () => {
    // `update --repo <url>` must not be validated as a directory: a plain file (never a
    // directory) would exit 2 under the alias rule, but update must receive it as its repo.
    const repoUrl = join(home, 'repo-url.txt')
    writeFileSync(repoUrl, 'not a directory\n')
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const code = await main(['update', '--repo', repoUrl, '--check', '--json'])
      const printed = [...error.mock.calls.flat(), ...log.mock.calls.flat()].join('\n')
      expect(code).not.toBe(2)
      expect(printed).not.toContain('does not exist or is not a directory')
    } finally {
      log.mockRestore()
      error.mockRestore()
    }
  })

  it('carries maxTokens into initialize params only when a budget was given', () => {
    const profile: ResolvedProfile = { name: 'flare', dshProfile: 'flare', dshHome: '/h/.dsh', cwd: '/work', patches: [], env: {} }
    const route: ModelRoute = { provider: 'flare', model: 'local-model', reasoningEffort: 'high' }
    expect(initializeParams(profile, route)).toEqual({
      cwd: '/work',
      provider: 'flare',
      model: 'local-model',
      reasoningEffort: 'high',
      approvalRequests: true,
      capabilities: { userQuestions: true },
    })
    expect(initializeParams(profile, route, { maxTokens: 4096 })).toEqual({
      cwd: '/work',
      provider: 'flare',
      model: 'local-model',
      reasoningEffort: 'high',
      maxTokens: 4096,
      approvalRequests: true,
      capabilities: { userQuestions: true },
    })
    // No effort and no budget: neither key is sent.
    const bare = initializeParams(profile, { provider: 'p', model: 'm' })
    expect('reasoningEffort' in bare).toBe(false)
    expect('maxTokens' in bare).toBe(false)
  })
})

describe('default profile resolution in the CLI (flag > DSH_TUI_PROFILE > config default > dsh-tui)', () => {
  /** Write one config.toml into this test's hermetic config home. */
  function writeConfig(body: string): void {
    const dir = join(home, '.config', 'dsh-tui')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'config.toml'), body)
  }

  it('passes the config default, DSH_TUI_PROFILE and -p through to the command in order', async () => {
    writeConfig('default = "flare"\n[profiles.quick]\ndshProfile = "custom"\nmodel = "fast"\n')
    delete process.env.DSH_TUI_PROFILE

    // 1. Config default when nothing overrides it.
    expect(await main(['probe', '--json'])).toBe(0)
    expect(captured.probe.at(-1)!.profile).toMatchObject({ name: 'flare', dshProfile: 'flare' })

    // 2. DSH_TUI_PROFILE beats the config default (and a custom profile carries its spec).
    process.env.DSH_TUI_PROFILE = 'quick'
    expect(await main(['probe', '--json'])).toBe(0)
    expect(captured.probe.at(-1)!.profile).toMatchObject({ name: 'quick', dshProfile: 'custom', model: 'fast' })

    // 3. -p beats DSH_TUI_PROFILE.
    expect(await main(['probe', '-p', 'dsh-tui', '--json'])).toBe(0)
    expect(captured.probe.at(-1)!.profile).toMatchObject({ name: 'dsh-tui', dshProfile: 'dsh-tui' })

    // A blank env var falls through to the config default again.
    process.env.DSH_TUI_PROFILE = '   '
    expect(await main(['probe', '--json'])).toBe(0)
    expect(captured.probe.at(-1)!.profile).toMatchObject({ name: 'flare', dshProfile: 'flare' })
  })

  it('falls back to dsh-tui when the config names no default and no env var is set', async () => {
    writeConfig('[profiles.quick]\ndshProfile = "custom"\n')
    delete process.env.DSH_TUI_PROFILE
    expect(await main(['probe', '--json'])).toBe(0)
    expect(captured.probe.at(-1)!.profile).toMatchObject({ name: 'dsh-tui', dshProfile: 'dsh-tui' })
  })
})
