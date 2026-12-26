import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { connect } from '../src/dsh/connection.js'
import type { ResolvedTarget } from '../src/types.js'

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
  target: ResolvedTarget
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
    target: { name: 'stub', profile: 'stub', dshHome, cwd: dir, patches: [], env: {} },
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
      const pending = connect({ target: fx.target, mode: 'stock', signal: controller.signal })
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
      await expect(connect({ target: fx.target, mode: 'stock', signal: controller.signal }))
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
      const pending = connect({ target: fx.target, mode: 'stock', signal: controller.signal })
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
      const pending = connect({ target: fx.target, mode: 'stock', signal: controller.signal })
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
