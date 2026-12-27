import { spawn } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { appRunnerRows, availableNativeCommands, defaultRouteFromDump, parseDump, presetRegistryRowsWithoutPresets, profileDumpArgs, readProfileDump, readProfileDumpAsync, sdkServerRows } from '../src/dsh/profile.js'
import type { ResolvedProfile } from '../src/types.js'

const DUMP = `# == @deepseek-ai/dsh-base
- id: agent-default-model
  name: '@deepseek-ai/dsh-agent-default-model'
  config:
    provider: example-provider
    model: Example-Model
    reasoningEffort: xhigh
# == @deepseek-ai/dsh-headless, patched by profile
- id: agent-preset-registry
  name: '@deepseek-ai/dsh-agent-preset-registry'
  disabled: false
- id: headless-startup
  name: '@deepseek-ai/dsh-headless/startup'
- id: headless-runner
  name: '@deepseek-ai/dsh-headless'
  inject:
    - headlessStartup
  config:
    task: !!js ctx.headlessStartup.task
- id: flare-agent-default-model
  name: '@deepseek-ai/dsh-agent-default-model'
  config:
    provider: flare
    model: local-model
`

describe('parseDump', () => {
  it('reads rows, names, disabled flags and config scalars', () => {
    const rows = parseDump(DUMP)
    expect(rows.map(row => row.id)).toEqual(['agent-default-model', 'agent-preset-registry', 'headless-startup', 'headless-runner', 'flare-agent-default-model'])
    expect(rows.find(row => row.id === 'agent-default-model')?.config).toEqual({ provider: 'example-provider', model: 'Example-Model', reasoningEffort: 'xhigh' })
    expect(rows.find(row => row.id === 'agent-preset-registry')?.disabled).toBe(false)
    expect(rows.find(row => row.id === 'headless-runner')?.name).toBe('@deepseek-ai/dsh-headless')
  })
})

describe('defaultRouteFromDump', () => {
  it('uses the first enabled agent-default-model row', () => {
    expect(defaultRouteFromDump(parseDump(DUMP))).toEqual({ provider: 'example-provider', model: 'Example-Model', reasoningEffort: 'xhigh' })
    const disabled = DUMP.replace('- id: agent-default-model\n', '- id: agent-default-model\n  disabled: true\n')
    expect(defaultRouteFromDump(parseDump(disabled))).toEqual({ provider: 'flare', model: 'local-model' })
  })
})

describe('overlay disabling rules', () => {
  it('disables the headless runner but keeps the startup provider', () => {
    const rows = parseDump(DUMP)
    expect(appRunnerRows(rows).map(row => row.id)).toEqual(['headless-runner'])
  })
  it('disables a preset registry that defines no presets', () => {
    const rows = parseDump(DUMP)
    expect(presetRegistryRowsWithoutPresets(rows).map(row => row.id)).toEqual(['agent-preset-registry'])
    const withPreset = parseDump(DUMP + "- id: preset-standard\n  name: '@deepseek-ai/dsh-agent-preset'\n  disabled: false\n")
    expect(presetRegistryRowsWithoutPresets(withPreset)).toEqual([])
  })
  it('finds enabled stock sdk servers', () => {
    const rows = parseDump("- id: sdk-jsonrpc-server\n  name: '@deepseek-ai/dsh-sdk-jsonrpc-server'\n")
    expect(sdkServerRows(rows).map(row => row.id)).toEqual(['sdk-jsonrpc-server'])
  })
  it('offers only the native commands whose host row is enabled', () => {
    const profile = parseDump([
      "- id: plan-mode\n  name: '@deepseek-ai/dsh-plan-mode'\n  disabled: true",
      "- id: command-goal\n  name: '@deepseek-ai/dsh-command-goal'\n  disabled: true",
      "- id: command-compact\n  name: '@deepseek-ai/dsh-command-compact'",
      "- id: permission\n  name: '@deepseek-ai/dsh-permission-presets'\n  disabled: false",
    ].join('\n') + '\n')
    expect([...availableNativeCommands(profile)].sort()).toEqual(['/compact', '/permission'])
    // a profile with none of those rows serves none of those commands
    expect(availableNativeCommands(parseDump(DUMP)).size).toBe(0)
  })
  it('disables every app runner family, leaving startup rows and unrelated plugins alone', () => {
    const rows = parseDump([
      "- id: web-runtime\n  name: '@deepseek-ai/dsh-web-app'",
      "- id: webserver\n  name: '@deepseek-ai/dsh-host-webserver'",
      "- id: web-startup\n  name: '@deepseek-ai/dsh-web/startup'",
      "- id: acp-runner\n  name: '@deepseek-ai/dsh-acp'",
      "- id: headless-runner\n  name: '@deepseek-ai/dsh-headless'",
      "- id: headless-startup\n  name: '@deepseek-ai/dsh-headless/startup'",
      "- id: other\n  name: '@deepseek-ai/dsh-tool-plugin-manager'",
    ].join('\n') + '\n')
    expect(appRunnerRows(rows).map(row => row.id)).toEqual(['web-runtime', 'webserver', 'acp-runner', 'headless-runner'])
    expect(defaultRouteFromDump(rows)).toBeUndefined()
  })
})

describe('parseDump config blocks', () => {
  it('keeps each row config block verbatim, nested values and typed scalars included', () => {
    const rows = parseDump([
      '- id: flare-agent',
      "  name: 'plugins/flare/agent.js'",
      '  disabled: false',
      '  config:',
      '    progressUpdates: false',
      '    roots:',
      '      - /a',
      '      - /b',
      '- id: headless-runner',
      "  name: '@deepseek-ai/dsh-headless'",
      '  config:',
      '    task: !!js ctx.headlessStartup.task',
      '  inject:',
      '    - headlessStartup',
    ].join('\n') + '\n')
    expect(rows.find(row => row.id === 'flare-agent')?.configBlock).toEqual([
      '    progressUpdates: false',
      '    roots:',
      '      - /a',
      '      - /b',
    ])
    // Fields that follow a config block (`inject:`) are not part of it.
    expect(rows.find(row => row.id === 'headless-runner')?.configBlock).toEqual([
      '    task: !!js ctx.headlessStartup.task',
    ])
    // A row without a config block carries an empty one.
    expect(parseDump("- id: bare\n  name: '@x/y'\n")[0]?.configBlock).toEqual([])
  })
})

describe('profileDumpArgs', () => {
  const base: ResolvedProfile = { name: 'flare', dshProfile: 'flare', dshHome: '/h', cwd: '/tmp', patches: [], env: {} }

  it('passes the user patches in order, before --dump-config', () => {
    const target = { ...base, patches: ['/patches/a.yml', '/patches/b.yml'] }
    expect(profileDumpArgs(target)).toEqual([
      '--profile', 'flare',
      '--patch', '/patches/a.yml',
      '--patch', '/patches/b.yml',
      '--dump-config',
    ])
    expect(profileDumpArgs(target, [])).toEqual(['--profile', 'flare', '--dump-config'])
  })
})

describe('readProfileDump', () => {
  it('hands the target patches to `dsh --dump-config` and parses what it prints', () => {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-tui-profile-'))
    const stub = join(dir, 'stub-dsh.mjs')
    writeFileSync(stub, `#!/usr/bin/env node
process.stdout.write('# args: ' + process.argv.slice(2).join(' ') + '\\n')
process.stdout.write([
  '- id: agent-default-model',
  "  name: '@deepseek-ai/dsh-agent-default-model'",
  '  config:',
  '    provider: stub',
  '    model: stub-model',
  '',
].join('\\n'))
`, 'utf8')
    chmodSync(stub, 0o755)
    const previous = process.env.DSH_TUI_DSH_BIN
    process.env.DSH_TUI_DSH_BIN = stub
    try {
      const target: ResolvedProfile = {
        name: 'stub', dshProfile: 'stub', dshHome: dir, cwd: dir,
        patches: ['/patches/route.yml'], env: {},
      }
      const dump = readProfileDump(target)
      expect(dump.raw).toContain('--profile stub --patch /patches/route.yml --dump-config')
      expect(dump.rows.find(row => row.id === 'agent-default-model')?.config).toEqual({ provider: 'stub', model: 'stub-model' })
      expect(defaultRouteFromDump(dump.rows)).toEqual({ provider: 'stub', model: 'stub-model' })
    } finally {
      if (previous === undefined) delete process.env.DSH_TUI_DSH_BIN
      else process.env.DSH_TUI_DSH_BIN = previous
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('redacts credential values out of dsh stderr when --dump-config fails (Wave B2)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-tui-profile-redact-'))
    const stub = join(dir, 'stub-dsh.mjs')
    writeFileSync(stub, `#!/usr/bin/env node
process.stderr.write('route failed for ' + (process.env.FLARE_API_KEY ?? '') + ' using Authorization: Bearer tok-leak-9876\\n')
process.exit(1)
`, 'utf8')
    chmodSync(stub, 0o755)
    const previous = process.env.DSH_TUI_DSH_BIN
    process.env.DSH_TUI_DSH_BIN = stub
    try {
      const target: ResolvedProfile = {
        name: 'stub', dshProfile: 'stub', dshHome: dir, cwd: dir,
        patches: [], env: { FLARE_API_KEY: 'super-secret-marker-9876' },
      }
      let message = ''
      try {
        readProfileDump(target)
      } catch (error) {
        message = error instanceof Error ? error.message : String(error)
      }
      expect(message).toContain('exited 1')
      expect(message).toContain('route failed for [redacted]')
      expect(message).not.toContain('super-secret-marker-9876')
      expect(message).not.toContain('tok-leak-9876')
    } finally {
      if (previous === undefined) delete process.env.DSH_TUI_DSH_BIN
      else process.env.DSH_TUI_DSH_BIN = previous
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('profile-dump cache (v0.6.2 Pass 1, P1)', () => {
  const DUMP_OUTPUT = [
    '- id: agent-default-model',
    "  name: '@deepseek-ai/dsh-agent-default-model'",
    '  config:',
    '    provider: stub',
    '    model: stub-model',
    '',
  ].join('\n')

  /** A stub `dsh` that records every invocation so a cache hit is observable. */
  function makeFixture(): {
    dir: string
    cacheHome: string
    dshHome: string
    profileDir: string
    patch: string
    restore: () => void
  } {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-tui-dumpcache-'))
    const cacheHome = join(dir, 'cache')
    const dshHome = join(dir, 'dsh')
    const profileDir = join(dshHome, 'profiles', 'stub')
    mkdirSync(profileDir, { recursive: true })
    writeFileSync(join(profileDir, 'package.json'), '{"name":"stub-profile"}\n', 'utf8')
    writeFileSync(join(profileDir, 'cordis.patch.yml'), '- id: stub\n  disabled: true\n', 'utf8')
    const patch = join(dir, 'route.yml')
    writeFileSync(patch, '- id: agent-default-model\n', 'utf8')
    const calls = join(dir, 'calls.log')
    const stub = join(dir, 'stub-dsh.mjs')
    writeFileSync(stub, `#!/usr/bin/env node
import { appendFileSync } from 'node:fs'
appendFileSync(${JSON.stringify(calls)}, 'x')
process.stdout.write(${JSON.stringify(DUMP_OUTPUT)})
`, 'utf8')
    chmodSync(stub, 0o755)
    const previousBin = process.env.DSH_TUI_DSH_BIN
    const previousCache = process.env.XDG_CACHE_HOME
    const previousDsh = process.env.DSH_HOME
    process.env.DSH_TUI_DSH_BIN = stub
    process.env.XDG_CACHE_HOME = cacheHome
    delete process.env.DSH_HOME
    return {
      dir,
      cacheHome,
      dshHome,
      profileDir,
      patch,
      restore: () => {
        if (previousBin === undefined) delete process.env.DSH_TUI_DSH_BIN
        else process.env.DSH_TUI_DSH_BIN = previousBin
        if (previousCache === undefined) delete process.env.XDG_CACHE_HOME
        else process.env.XDG_CACHE_HOME = previousCache
        if (previousDsh === undefined) delete process.env.DSH_HOME
        else process.env.DSH_HOME = previousDsh
        rmSync(dir, { recursive: true, force: true })
      },
    }
  }

  /** How many times the stub `dsh` ran for the current fixture. */
  function spawnCount(dir: string): number {
    try {
      return readFileSync(join(dir, 'calls.log'), 'utf8').length
    } catch {
      return 0
    }
  }

  function cacheFiles(cacheHome: string): string[] {
    try {
      return readdirSync(join(cacheHome, 'dsh-tui', 'profile-dump-cache')).filter(name => name.endsWith('.json'))
    } catch {
      return []
    }
  }

  it('serves a repeated read from the cache without spawning dsh again', () => {
    const fx = makeFixture()
    try {
      const target: ResolvedProfile = {
        name: 'stub', dshProfile: 'stub', dshHome: fx.dshHome, cwd: fx.dir, patches: [fx.patch], env: {},
      }
      const first = readProfileDump(target)
      expect(spawnCount(fx.dir)).toBe(1)
      expect(defaultRouteFromDump(first.rows)).toEqual({ provider: 'stub', model: 'stub-model' })
      const second = readProfileDump(target)
      expect(spawnCount(fx.dir)).toBe(1)
      expect(second.raw).toBe(first.raw)
      expect(second.rows).toEqual(first.rows)
      // One private cache entry was written for the target identity.
      expect(cacheFiles(fx.cacheHome)).toHaveLength(1)
    } finally {
      fx.restore()
    }
  })

  it('invalidates the cache when a file under the profile changes', () => {
    const fx = makeFixture()
    try {
      const target: ResolvedProfile = {
        name: 'stub', dshProfile: 'stub', dshHome: fx.dshHome, cwd: fx.dir, patches: [fx.patch], env: {},
      }
      readProfileDump(target)
      expect(spawnCount(fx.dir)).toBe(1)
      // A different size changes the file stamp even if the mtime granularity were coarse.
      writeFileSync(join(fx.profileDir, 'cordis.patch.yml'), '- id: stub\n  disabled: false\n# edited\n', 'utf8')
      readProfileDump(target)
      expect(spawnCount(fx.dir)).toBe(2)
    } finally {
      fx.restore()
    }
  })

  it('invalidates the cache when a target patch file changes', () => {
    const fx = makeFixture()
    try {
      const target: ResolvedProfile = {
        name: 'stub', dshProfile: 'stub', dshHome: fx.dshHome, cwd: fx.dir, patches: [fx.patch], env: {},
      }
      readProfileDump(target)
      expect(spawnCount(fx.dir)).toBe(1)
      writeFileSync(fx.patch, '- id: agent-default-model\n  config:\n    model: other-model\n', 'utf8')
      readProfileDump(target)
      expect(spawnCount(fx.dir)).toBe(2)
    } finally {
      fx.restore()
    }
  })

  it('ignores a corrupt cache entry and rewrites it', () => {
    const fx = makeFixture()
    try {
      const target: ResolvedProfile = {
        name: 'stub', dshProfile: 'stub', dshHome: fx.dshHome, cwd: fx.dir, patches: [fx.patch], env: {},
      }
      readProfileDump(target)
      expect(spawnCount(fx.dir)).toBe(1)
      for (const name of cacheFiles(fx.cacheHome)) {
        writeFileSync(join(fx.cacheHome, 'dsh-tui', 'profile-dump-cache', name), '{ not json', 'utf8')
      }
      const dump = readProfileDump(target)
      expect(spawnCount(fx.dir)).toBe(2)
      expect(defaultRouteFromDump(dump.rows)).toEqual({ provider: 'stub', model: 'stub-model' })
      for (const name of cacheFiles(fx.cacheHome)) {
        expect(() => JSON.parse(readFileSync(join(fx.cacheHome, 'dsh-tui', 'profile-dump-cache', name), 'utf8'))).not.toThrow()
      }
    } finally {
      fx.restore()
    }
  })

  it('falls back to running dsh when the cache directory cannot be created', () => {
    const fx = makeFixture()
    try {
      // A regular file where the cache directory's parent should be makes mkdir fail.
      mkdirSync(join(fx.cacheHome, 'dsh-tui'), { recursive: true })
      writeFileSync(join(fx.cacheHome, 'dsh-tui', 'profile-dump-cache'), 'not a directory', 'utf8')
      const target: ResolvedProfile = {
        name: 'stub', dshProfile: 'stub', dshHome: fx.dshHome, cwd: fx.dir, patches: [], env: {},
      }
      const first = readProfileDump(target)
      const second = readProfileDump(target)
      expect(spawnCount(fx.dir)).toBe(2)
      expect(first.raw).toBe(DUMP_OUTPUT)
      expect(second.raw).toBe(DUMP_OUTPUT)
    } finally {
      fx.restore()
    }
  })

  it('runs the dump asynchronously and shares the same cache with the sync path', async () => {
    const fx = makeFixture()
    try {
      const target: ResolvedProfile = {
        name: 'stub', dshProfile: 'stub', dshHome: fx.dshHome, cwd: fx.dir, patches: [fx.patch], env: {},
      }
      const dump = await readProfileDumpAsync(target)
      expect(spawnCount(fx.dir)).toBe(1)
      expect(defaultRouteFromDump(dump.rows)).toEqual({ provider: 'stub', model: 'stub-model' })
      // A second async read is a cache hit, and so is the synchronous reader.
      await readProfileDumpAsync(target)
      readProfileDump(target)
      expect(spawnCount(fx.dir)).toBe(1)
    } finally {
      fx.restore()
    }
  })

  it('reports a failing asynchronous dump the same way as the synchronous one', async () => {
    const fx = makeFixture()
    try {
      const stub = join(fx.dir, 'failing-dsh.mjs')
      writeFileSync(stub, `#!/usr/bin/env node
process.stderr.write('profile "stub" does not exist\\n')
process.exit(1)
`, 'utf8')
      chmodSync(stub, 0o755)
      process.env.DSH_TUI_DSH_BIN = stub
      const target: ResolvedProfile = {
        name: 'stub', dshProfile: 'stub', dshHome: fx.dshHome, cwd: fx.dir, patches: [], env: {},
      }
      await expect(readProfileDumpAsync(target)).rejects.toThrow(/does not exist in .*\/profiles/)
    } finally {
      fx.restore()
    }
  })

  it('aborts an in-flight asynchronous dump at once and kills its dsh child (startup audit H1)', async () => {
    const fx = makeFixture()
    try {
      const sleepStub = join(fx.dir, 'sleep-dsh.mjs')
      const pidFile = join(fx.dir, 'child.pid')
      writeFileSync(sleepStub, `#!/usr/bin/env node
import { writeFileSync } from 'node:fs'
writeFileSync(${JSON.stringify(pidFile)}, String(process.pid))
setTimeout(() => {}, 60_000)
`, 'utf8')
      chmodSync(sleepStub, 0o755)
      process.env.DSH_TUI_DSH_BIN = sleepStub
      const target: ResolvedProfile = {
        name: 'stub', dshProfile: 'stub', dshHome: fx.dshHome, cwd: fx.dir, patches: [fx.patch], env: {},
      }
      const controller = new AbortController()
      const pending = readProfileDumpAsync(target, controller.signal)
      pending.catch(() => {})
      for (let attempt = 0; attempt < 600 && !existsSync(pidFile); attempt += 1) {
        await new Promise(resolve => { setTimeout(resolve, 5) })
      }
      expect(existsSync(pidFile)).toBe(true)
      const abortedAt = Date.now()
      controller.abort()
      await expect(pending).rejects.toThrow(/aborted/)
      // No waiting for the dump's 30 s timeout or a graceful child exit.
      expect(Date.now() - abortedAt).toBeLessThan(2000)
      // The spawned `dsh --dump-config` child was killed.
      const pid = Number(readFileSync(pidFile, 'utf8'))
      let alive = true
      for (let attempt = 0; attempt < 200 && alive; attempt += 1) {
        await new Promise(resolve => { setTimeout(resolve, 10) })
        try {
          process.kill(pid, 0)
        } catch {
          alive = false
        }
      }
      expect(alive).toBe(false)
      // An aborted dump never writes a cache entry.
      expect(cacheFiles(fx.cacheHome)).toHaveLength(0)
    } finally {
      fx.restore()
    }
  })

  it('reaps the whole --dump-config process tree so the CLI exits at --timeout (v0.6.5 Residual M04)', async () => {
    const fx = makeFixture()
    try {
      // A shell wrapper whose grandchild `sleep 3` inherits the dump's stdout/stderr pipes:
      // killing only the wrapper left `sleep` holding the pipes open, so the CLI process
      // stayed alive ~3 s past a 400 ms `--timeout` deadline.
      const wrapper = join(fx.dir, 'slow-dsh.sh')
      writeFileSync(wrapper, `#!/bin/sh\nsleep 3\nexec ${JSON.stringify(join(fx.dir, 'stub-dsh.mjs'))} "$@"\n`, 'utf8')
      chmodSync(wrapper, 0o755)
      const configHome = join(fx.dir, 'config')
      mkdirSync(configHome, { recursive: true })
      const cli = join(process.cwd(), 'dist', 'cli.js')
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        DSH_TUI_DSH_BIN: wrapper,
        XDG_CONFIG_HOME: configHome,
        XDG_CACHE_HOME: fx.cacheHome,
        DSH_HOME: fx.dshHome,
        DSH_TUI_UPDATE_REPO: 'https://example.invalid/r.git',
      }
      delete env.DSH_TUI_THEME
      const startedAt = Date.now()
      const child = spawn(process.execPath, [cli, 'exec', '--output-format', 'json', '--timeout', '400ms', 'hi'], {
        cwd: fx.dir,
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
      })
      let out = ''
      child.stdout.on('data', (chunk: Buffer) => { out += chunk.toString('utf8') })
      const code = await new Promise<number | null>((resolveExit, rejectExit) => {
        child.on('error', rejectExit)
        child.on('close', exitCode => resolveExit(exitCode))
      })
      const elapsed = Date.now() - startedAt
      expect(code).toBe(124)
      const record = JSON.parse(out.trim()) as Record<string, any>
      expect(record.type).toBe('error')
      expect(record.exitCode).toBe(124)
      expect(record.code).toBe('timeout')
      // The 400 ms deadline is honoured, not the wrapper's 3 s `sleep`.
      expect(elapsed).toBeLessThan(1500)
    } finally {
      fx.restore()
    }
  }, 20_000)

  /**
   * Replace the fixture's stub `dsh` with one that behaves like dsh 0.3.0-rc.5: every run
   * rewrites the profile's generated `cordis.yml` (with `content`) and pushes the profile
   * directory's mtime forward, while still logging the invocation.
   */
  function useRewritingStub(fx: { dir: string; profileDir: string }, content: string): void {
    const stub = join(fx.dir, 'rewriting-dsh.mjs')
    const cordis = join(fx.profileDir, 'cordis.yml')
    const calls = join(fx.dir, 'calls.log')
    writeFileSync(stub, `#!/usr/bin/env node
import { appendFileSync, utimesSync, writeFileSync } from 'node:fs'
appendFileSync(${JSON.stringify(calls)}, 'x')
writeFileSync(${JSON.stringify(cordis)}, ${JSON.stringify(content)})
const future = new Date(Date.now() + 5000)
utimesSync(${JSON.stringify(fx.profileDir)}, future, future)
process.stdout.write(${JSON.stringify(DUMP_OUTPUT)})
`, 'utf8')
    chmodSync(stub, 0o755)
    process.env.DSH_TUI_DSH_BIN = stub
  }

  it('reuses the cache when dsh rewrites cordis.yml and the profile dir mtime with identical bytes (M06)', async () => {
    const fx = makeFixture()
    try {
      useRewritingStub(fx, '- id: stub\n  disabled: true\n')
      const target: ResolvedProfile = {
        name: 'stub', dshProfile: 'stub', dshHome: fx.dshHome, cwd: fx.dir, patches: [fx.patch], env: {},
      }
      const dirMtimeBefore = statSync(fx.profileDir).mtimeMs
      // Run 1 spawns and normalizes nothing: the bytes stay identical. Runs 2-4 must all be
      // cache hits even though every run bumped cordis.yml's and the profile dir's mtime.
      for (let index = 0; index < 4; index += 1) {
        const dump = await readProfileDumpAsync(target)
        expect(defaultRouteFromDump(dump.rows)).toEqual({ provider: 'stub', model: 'stub-model' })
      }
      expect(spawnCount(fx.dir)).toBe(1)
      expect(statSync(fx.profileDir).mtimeMs).toBeGreaterThan(dirMtimeBefore)
    } finally {
      fx.restore()
    }
  })

  it('stores the entry under the post-dump fingerprint when the first run normalizes cordis.yml (M06)', async () => {
    const fx = makeFixture()
    try {
      // The first boot rewrites cordis.yml to its normalized form; later runs rewrite the
      // same bytes. The cache entry must be keyed on the post-dump inputs, so run 2 hits.
      writeFileSync(join(fx.profileDir, 'cordis.yml'), '- id: stub\n  disabled:   true\n', 'utf8')
      useRewritingStub(fx, '- id: stub\n  disabled: true\n')
      const target: ResolvedProfile = {
        name: 'stub', dshProfile: 'stub', dshHome: fx.dshHome, cwd: fx.dir, patches: [fx.patch], env: {},
      }
      for (let index = 0; index < 4; index += 1) await readProfileDumpAsync(target)
      expect(spawnCount(fx.dir)).toBe(1)
      expect(readFileSync(join(fx.profileDir, 'cordis.yml'), 'utf8')).toBe('- id: stub\n  disabled: true\n')
    } finally {
      fx.restore()
    }
  })

  it('invalidates the cache on a same-size byte edit of cordis.patch.yml (M06)', () => {
    const fx = makeFixture()
    try {
      const target: ResolvedProfile = {
        name: 'stub', dshProfile: 'stub', dshHome: fx.dshHome, cwd: fx.dir, patches: [fx.patch], env: {},
      }
      readProfileDump(target)
      expect(spawnCount(fx.dir)).toBe(1)
      // Same byte length, written in the same millisecond: only a content hash sees it.
      writeFileSync(join(fx.profileDir, 'cordis.patch.yml'), '- id: stub\n  disabled: TRUE\n', 'utf8')
      readProfileDump(target)
      expect(spawnCount(fx.dir)).toBe(2)
    } finally {
      fx.restore()
    }
  })

  it('invalidates the cache on a same-size byte edit of a user --patch (M06)', () => {
    const fx = makeFixture()
    try {
      const target: ResolvedProfile = {
        name: 'stub', dshProfile: 'stub', dshHome: fx.dshHome, cwd: fx.dir, patches: [fx.patch], env: {},
      }
      readProfileDump(target)
      expect(spawnCount(fx.dir)).toBe(1)
      writeFileSync(fx.patch, '- id: agent-default-modeL\n', 'utf8')
      readProfileDump(target)
      expect(spawnCount(fx.dir)).toBe(2)
    } finally {
      fx.restore()
    }
  })

  it('skips writing the cache when a user patch changes while the dump is running (M06)', () => {
    const fx = makeFixture()
    try {
      const stub = join(fx.dir, 'mid-dump-dsh.mjs')
      writeFileSync(stub, `#!/usr/bin/env node
import { appendFileSync } from 'node:fs'
appendFileSync(${JSON.stringify(join(fx.dir, 'calls.log'))}, 'x')
appendFileSync(${JSON.stringify(fx.patch)}, '# edited mid-dump\\n')
process.stdout.write(${JSON.stringify(DUMP_OUTPUT)})
`, 'utf8')
      chmodSync(stub, 0o755)
      process.env.DSH_TUI_DSH_BIN = stub
      const target: ResolvedProfile = {
        name: 'stub', dshProfile: 'stub', dshHome: fx.dshHome, cwd: fx.dir, patches: [fx.patch], env: {},
      }
      readProfileDump(target)
      expect(spawnCount(fx.dir)).toBe(1)
      // The rows describe a patch the user already changed, so nothing is stored: the next
      // read must spawn again instead of trusting a stale entry.
      expect(cacheFiles(fx.cacheHome)).toHaveLength(0)
      readProfileDump(target)
      expect(spawnCount(fx.dir)).toBe(2)
    } finally {
      fx.restore()
    }
  })
})
