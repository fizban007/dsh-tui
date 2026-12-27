import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

/**
 * What the stubbed TUI module saw: the `NODE_ENV` in effect when it first loaded (which is
 * the moment the real `tui.js` module graph pulls in React and Ink) and at each call.
 */
const probe = vi.hoisted(() => ({
  moduleLoadEnv: undefined as string | undefined,
  moduleLoads: 0,
  runEnvs: [] as Array<string | undefined>,
  connects: 0,
  closed: 0,
}))

vi.mock('../src/tui.js', () => {
  probe.moduleLoadEnv = process.env.NODE_ENV
  probe.moduleLoads += 1
  return {
    runTui: async () => {
      probe.runEnvs.push(process.env.NODE_ENV)
      return 0
    },
  }
})

// `cli.ts` starts `connect()` in parallel with `import('./tui.js')` (v0.6.2 Pass 2 P2): a
// stand-in connection keeps these tests from spawning a real `dsh` child.
vi.mock('../src/dsh/connection.js', () => ({
  connect: async () => {
    probe.connects += 1
    return { close: async () => { probe.closed += 1 } }
  },
}))

import { main } from '../src/cli.js'

/** The environment `NODE_ENV` had before a test replaced or removed it. */
const originalNodeEnv = process.env.NODE_ENV

afterEach(() => {
  if (originalNodeEnv === undefined) delete process.env.NODE_ENV
  else process.env.NODE_ENV = originalNodeEnv
  vi.restoreAllMocks()
})

/** A scratch DSH_HOME so profile resolution never reads the developer's real profiles. */
function scratchHome(): string {
  return mkdtempSync(join(tmpdir(), 'dsh-tui-nodenv-'))
}

/**
 * Pretend stdin/stdout are a TTY for one test (the interactive path checks `isTTY` before it
 * starts `connect()` or imports the TUI graph, v0.6.2 Pass 2 P2), restoring the real values.
 */
function stubTty(): () => void {
  const undo: Array<() => void> = []
  for (const stream of [process.stdin, process.stdout] as unknown as Array<Record<string, unknown>>) {
    const had = Object.prototype.hasOwnProperty.call(stream, 'isTTY')
    const before = stream.isTTY
    Object.defineProperty(stream, 'isTTY', { value: true, configurable: true, writable: true })
    undo.push(() => {
      if (had) Object.defineProperty(stream, 'isTTY', { value: before, configurable: true, writable: true })
      else delete stream.isTTY
    })
  }
  return () => { for (const step of undo.reverse()) step() }
}

/** Run `main` with console output captured. */
async function runCli(argv: string[]): Promise<{ code: number; out: string; err: string }> {
  const log = vi.spyOn(console, 'log').mockImplementation(() => {})
  const error = vi.spyOn(console, 'error').mockImplementation(() => {})
  try {
    const code = await main(argv)
    return {
      code,
      out: log.mock.calls.flat().join('\n'),
      err: error.mock.calls.flat().join('\n'),
    }
  } finally {
    log.mockRestore()
    error.mockRestore()
  }
}

describe('NODE_ENV before React/Ink load (v0.5.6 Phase 1, deliverable 4)', () => {
  it('does not load the TUI module on import or for a non-TUI command', async () => {
    // `import { main } from '../src/cli.js'` above must not pull in `tui.js` (and with it
    // react/ink): the TUI module is imported dynamically on the one entry path that needs it.
    expect(probe.moduleLoads).toBe(0)
    delete process.env.NODE_ENV
    const version = await runCli(['--version'])
    expect(version.code).toBe(0)
    // `--version` reports the package's own version, so the expectation tracks a release
    // bump instead of pinning a stale literal.
    const released = (JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string }).version
    expect(version.out).toBe(released)
    // A non-TUI command leaves the caller's environment alone: it never needed React.
    expect(process.env.NODE_ENV).toBeUndefined()
    expect(probe.moduleLoads).toBe(0)
  })

  it('sets NODE_ENV=production before the TUI module loads when it is unset', async () => {
    delete process.env.NODE_ENV
    const home = scratchHome()
    const restoreTty = stubTty()
    try {
      const result = await runCli(['tui', '--profile', 'dsh-tui', '--dsh-home', home])
      expect(result.code).toBe(0)
      expect(probe.moduleLoads).toBe(1)
      // React and Ink read NODE_ENV the moment the TUI module graph imports them: the
      // production default has to be in place before that import, not after it.
      expect(probe.moduleLoadEnv).toBe('production')
      expect(probe.runEnvs).toEqual(['production'])
      expect(process.env.NODE_ENV).toBe('production')
      // The connection was started for the interactive path (parallel with the import).
      expect(probe.connects).toBe(1)
    } finally {
      restoreTty()
      rmSync(home, { recursive: true, force: true })
    }
  })

  it('leaves an explicit NODE_ENV set by the caller in place', async () => {
    process.env.NODE_ENV = 'development'
    const home = scratchHome()
    const restoreTty = stubTty()
    try {
      const result = await runCli(['tui', '--profile', 'dsh-tui', '--dsh-home', home])
      expect(result.code).toBe(0)
      expect(probe.runEnvs).toEqual(['production', 'development'])
      expect(process.env.NODE_ENV).toBe('development')
    } finally {
      restoreTty()
      rmSync(home, { recursive: true, force: true })
    }
  })

  it('exits 2 on a non-TTY interactive launch before loading the TUI graph or connecting', async () => {
    // v0.6.2 Pass 2 P2: the TTY guard moved ahead of `connect()` and `import('./tui.js')`, so
    // `echo hi | dst` neither spawns `dsh` nor pays for react/ink.
    const home = scratchHome()
    const before = { loads: probe.moduleLoads, connects: probe.connects }
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      delete (process.stdin as unknown as { isTTY?: boolean }).isTTY
      delete (process.stdout as unknown as { isTTY?: boolean }).isTTY
      const result = await runCli(['tui', '--profile', 'dsh-tui', '--dsh-home', home])
      expect(result.code).toBe(2)
      expect(result.err).toContain('needs a TTY')
      expect(probe.moduleLoads - before.loads).toBe(0)
      expect(probe.connects - before.connects).toBe(0)
    } finally {
      error.mockRestore()
      rmSync(home, { recursive: true, force: true })
    }
  })
})
