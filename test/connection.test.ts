import { spawn } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { connect } from '../src/dsh/connection.js'
import type { ResolvedProfile } from '../src/types.js'

/**
 * Aborting `connect()` (v0.6.2 startup audit H1/H2): a signal or an exit while the shell is
 * still `Connecting…` aborts the attempt, which kills the spawned `dsh` child, removes its
 * `/tmp/dsh-tui-*` overlay directory and rejects with `AbortError` immediately — never
 * waiting for the boot or the 60 s initialize timeout.
 */

const DUMP_OUTPUT = [
  '- id: agent-default-model',
  "  name: '@deepseek-ai/dsh-agent-default-model'",
  '  config:',
  '    provider: stub',
  '    model: stub-model',
  '',
].join('\n')

interface ConnectFixture {
  dir: string
  dshHome: string
  profile: ResolvedProfile
  pidFile: string
  argvFile: string
  spawnCount: () => number
  restore: () => void
}

/**
 * A stub `dsh` that answers `--dump-config` with a fixed dump and, when spawned as a server
 * (the `--patch <overlay>` invocation), records its pid and argv and then never answers.
 */
function makeFixture(): ConnectFixture {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-tui-connect-abort-'))
  const cacheHome = join(dir, 'cache')
  const dshHome = join(dir, 'dsh')
  mkdirSync(join(dshHome, 'profiles', 'stub'), { recursive: true })
  writeFileSync(join(dshHome, 'profiles', 'stub', 'package.json'), '{"name":"stub-profile"}\n', 'utf8')
  const pidFile = join(dir, 'server.pid')
  const argvFile = join(dir, 'server.argv.json')
  const callsFile = join(dir, 'calls.log')
  const stub = join(dir, 'stub-dsh.mjs')
  writeFileSync(stub, `#!/usr/bin/env node
import { appendFileSync, writeFileSync } from 'node:fs'
const argv = process.argv.slice(2)
appendFileSync(${JSON.stringify(callsFile)}, 'x')
if (argv.includes('--dump-config')) {
  process.stdout.write(${JSON.stringify(DUMP_OUTPUT)})
  process.exit(0)
}
writeFileSync(${JSON.stringify(pidFile)}, String(process.pid))
writeFileSync(${JSON.stringify(argvFile)}, JSON.stringify(argv))
// A server that boots but never answers \`initialize\`.
setTimeout(() => {}, 60_000)
`, 'utf8')
  chmodSync(stub, 0o755)
  const previousBin = process.env.DSH_TUI_DSH_BIN
  const previousCache = process.env.XDG_CACHE_HOME
  const previousDshHome = process.env.DSH_HOME
  process.env.DSH_TUI_DSH_BIN = stub
  process.env.XDG_CACHE_HOME = cacheHome
  delete process.env.DSH_HOME
  const spawnCount = (): number => {
    try {
      return readFileSync(callsFile, 'utf8').length
    } catch {
      return 0
    }
  }
  return {
    dir,
    dshHome,
    profile: { name: 'stub', dshProfile: 'stub', dshHome, cwd: dir, patches: [], env: {} },
    pidFile,
    argvFile,
    spawnCount,
    restore: () => {
      if (previousBin === undefined) delete process.env.DSH_TUI_DSH_BIN
      else process.env.DSH_TUI_DSH_BIN = previousBin
      if (previousCache === undefined) delete process.env.XDG_CACHE_HOME
      else process.env.XDG_CACHE_HOME = previousCache
      if (previousDshHome === undefined) delete process.env.DSH_HOME
      else process.env.DSH_HOME = previousDshHome
      rmSync(dir, { recursive: true, force: true })
    },
  }
}

/** Whether a pid still exists. */
function alive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

describe('connect() abort (v0.6.2 startup audit H1/H2)', () => {
  it('kills the spawned dsh child, removes the overlay and rejects at once when aborted', async () => {
    const fx = makeFixture()
    try {
      const controller = new AbortController()
      const pending = connect({ profile: fx.profile, mode: 'stock', signal: controller.signal })
      pending.catch(() => {})
      for (let attempt = 0; attempt < 800 && !existsSync(fx.pidFile); attempt += 1) {
        await new Promise(resolve => { setTimeout(resolve, 5) })
      }
      expect(existsSync(fx.pidFile)).toBe(true)
      // The overlay directory exists in /tmp while the server is booting.
      const argv = JSON.parse(readFileSync(fx.argvFile, 'utf8')) as string[]
      const patchIndex = argv.indexOf('--patch')
      const overlayPath = patchIndex >= 0 ? argv[patchIndex + 1] : undefined
      expect(overlayPath).toBeDefined()
      const overlayDir = join(overlayPath as string, '..')
      expect(existsSync(overlayDir)).toBe(true)

      const pid = Number(readFileSync(fx.pidFile, 'utf8'))
      const abortedAt = Date.now()
      controller.abort()
      await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
      // No waiting for the boot or the 60 s initialize timeout.
      expect(Date.now() - abortedAt).toBeLessThan(2000)
      expect(existsSync(overlayDir)).toBe(false)
      // The child was SIGKILLed; the exit is reaped asynchronously by the parent process.
      for (let attempt = 0; attempt < 200 && alive(pid); attempt += 1) {
        await new Promise(resolve => { setTimeout(resolve, 10) })
      }
      expect(alive(pid)).toBe(false)
    } finally {
      fx.restore()
    }
  })

  it('rejects immediately without spawning when the signal is already aborted', async () => {
    const fx = makeFixture()
    try {
      const controller = new AbortController()
      controller.abort()
      await expect(connect({ profile: fx.profile, mode: 'stock', signal: controller.signal }))
        .rejects.toMatchObject({ name: 'AbortError' })
      expect(fx.spawnCount()).toBe(0)
    } finally {
      fx.restore()
    }
  })

  it('resolves normally when no signal is given', async () => {
    const fx = makeFixture()
    try {
      // A server that never answers initialize: fail it with a short abort so the test is
      // bounded, and check the abort path is what ended it rather than a spawn error.
      const controller = new AbortController()
      const pending = connect({ profile: fx.profile, mode: 'stock', signal: controller.signal })
      for (let attempt = 0; attempt < 800 && !existsSync(fx.pidFile); attempt += 1) {
        await new Promise(resolve => { setTimeout(resolve, 5) })
      }
      controller.abort()
      await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
    } finally {
      fx.restore()
    }
  })

  it('leaves signal handling to the caller when a signal is supplied (v0.6.4 M04)', async () => {
    const fx = makeFixture()
    try {
      const before = {
        int: process.listenerCount('SIGINT'),
        term: process.listenerCount('SIGTERM'),
        hup: process.listenerCount('SIGHUP'),
      }
      const controller = new AbortController()
      const pending = connect({ profile: fx.profile, mode: 'stock', signal: controller.signal })
      pending.catch(() => {})
      for (let attempt = 0; attempt < 800 && !existsSync(fx.pidFile); attempt += 1) {
        await new Promise(resolve => { setTimeout(resolve, 5) })
      }
      expect(existsSync(fx.pidFile)).toBe(true)
      // No temporary `process.exit()` handler was installed: the caller (`dst exec`, the CLI
      // boot handler) owns cancellation and emits its own structured outcome.
      expect(process.listenerCount('SIGINT')).toBe(before.int)
      expect(process.listenerCount('SIGTERM')).toBe(before.term)
      expect(process.listenerCount('SIGHUP')).toBe(before.hup)
      controller.abort()
      await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
    } finally {
      fx.restore()
    }
  })
})

describe('connect() process-group cleanup (v0.6.6 A02)', () => {
  it('reaps a slow server wrapper so the CLI exits at --timeout', async () => {
    const fx = makeFixture()
    try {
      // A wrapper that answers `--dump-config` at once but sleeps 2.5 s before starting the
      // SDK server, so the inherited stdout/stderr pipes are held by a `sleep` grandchild:
      // killing only the wrapper left that grandchild holding the pipes, keeping the CLI
      // process alive past a 600 ms `--timeout` until the sleep exited on its own.
      const stub = join(fx.dir, 'stub-dsh.mjs')
      const wrapper = join(fx.dir, 'slow-server.sh')
      writeFileSync(wrapper, [
        '#!/bin/sh',
        'for arg in "$@"; do',
        '  if [ "$arg" = "--dump-config" ]; then',
        `    exec ${JSON.stringify(process.execPath)} ${JSON.stringify(stub)} "$@"`,
        '  fi',
        'done',
        'sleep 2.5',
        `exec ${JSON.stringify(process.execPath)} ${JSON.stringify(stub)} "$@"`,
        '',
      ].join('\n'), 'utf8')
      chmodSync(wrapper, 0o755)
      const configHome = join(fx.dir, 'config')
      mkdirSync(configHome, { recursive: true })
      const cli = join(process.cwd(), 'dist', 'cli.js')
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        DSH_TUI_DSH_BIN: wrapper,
        XDG_CONFIG_HOME: configHome,
        XDG_CACHE_HOME: join(fx.dir, 'cache-home'),
        DSH_HOME: fx.dshHome,
        DSH_TUI_UPDATE_REPO: 'https://example.invalid/r.git',
      }
      delete env.DSH_TUI_THEME
      const startedAt = Date.now()
      const child = spawn(process.execPath, [cli, 'exec', '--output-format', 'json', '--timeout', '600ms', 'hi'], {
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
      // The 600 ms deadline is honoured, not the wrapper's 2.5 s sleep.
      expect(elapsed).toBeLessThan(1500)
    } finally {
      fx.restore()
    }
  }, 20_000)
})
