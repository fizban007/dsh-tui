import { mkdtempSync, mkdirSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * What actually got loaded, per module: each `vi.mock` factory records the first import of
 * its module and then returns the real implementation, so these probes measure the live
 * module graph a CLI invocation walks, not a guess from the source text.
 */
const loads = vi.hoisted(() => ({
  marked: 0,
  lines: 0,
  markdown: 0,
  resolve: 0,
  flareIndex: 0,
  dstIndex: 0,
  probe: 0,
  raw: 0,
  setup: 0,
  update: 0,
}))

vi.mock('marked', async (importOriginal) => {
  loads.marked += 1
  return await importOriginal<typeof import('marked')>()
})
vi.mock('../src/ui/lines.js', async (importOriginal) => {
  loads.lines += 1
  return await importOriginal<typeof import('../src/ui/lines.js')>()
})
vi.mock('../src/ui/markdown.js', async (importOriginal) => {
  loads.markdown += 1
  return await importOriginal<typeof import('../src/ui/markdown.js')>()
})
vi.mock('../src/profiles/resolve.js', async (importOriginal) => {
  loads.resolve += 1
  return await importOriginal<typeof import('../src/profiles/resolve.js')>()
})
vi.mock('../src/profiles/flare/index.js', async (importOriginal) => {
  loads.flareIndex += 1
  return await importOriginal<typeof import('../src/profiles/flare/index.js')>()
})
vi.mock('../src/profiles/dst/index.js', async (importOriginal) => {
  loads.dstIndex += 1
  return await importOriginal<typeof import('../src/profiles/dst/index.js')>()
})
vi.mock('../src/commands/probe.js', async (importOriginal) => {
  loads.probe += 1
  return await importOriginal<typeof import('../src/commands/probe.js')>()
})
vi.mock('../src/commands/raw.js', async (importOriginal) => {
  loads.raw += 1
  return await importOriginal<typeof import('../src/commands/raw.js')>()
})
vi.mock('../src/commands/setup.js', async (importOriginal) => {
  loads.setup += 1
  return await importOriginal<typeof import('../src/commands/setup.js')>()
})
vi.mock('../src/commands/update.js', async (importOriginal) => {
  loads.update += 1
  return await importOriginal<typeof import('../src/commands/update.js')>()
})
vi.mock('../src/commands/exec.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/commands/exec.js')>()
  return { ...actual, runExec: async () => 0 }
})

import { main } from '../src/cli.js'

function cliSource(): string {
  return readFileSync(fileURLToPath(new URL('../src/cli.ts', import.meta.url)), 'utf8')
}

/** Top-level static (non-type, non-dynamic) import specifiers of one source file. */
function staticImports(source: string): string[] {
  const withoutComments = source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .split('\n')
    .map(line => line.replace(/(^|[^:])\/\/.*$/, '$1'))
    .join('\n')
  const out: string[] = []
  for (const match of withoutComments.matchAll(/^\s*import\s+(type\s+)?[^;]*?from\s*['"]([^'"]+)['"]/gm)) {
    if (match[1] === undefined) out.push(match[2] ?? '')
  }
  return out
}

const ENV_KEYS = ['HOME', 'XDG_CONFIG_HOME', 'DSH_HOME'] as const
let saved: Record<string, string | undefined> = {}
let home = ''

beforeEach(() => {
  saved = {}
  for (const key of ENV_KEYS) saved[key] = process.env[key]
  home = mkdtempSync(join(tmpdir(), 'dsh-tui-lazy-'))
  process.env.HOME = home
  process.env.XDG_CONFIG_HOME = join(home, '.config')
  process.env.DSH_HOME = join(home, '.dsh')
})

afterEach(() => {
  for (const key of ENV_KEYS) {
    const value = saved[key]
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  vi.restoreAllMocks()
})

describe('lazy CLI subcommand imports (v0.6.2 Pass 1, P3)', () => {
  it('keeps the top-level import block of src/cli.ts free of subcommands, TUI and profiles', () => {
    const specifiers = staticImports(cliSource())
    for (const forbidden of ['./commands/', './tui.js', './ui/', './profiles/', 'marked', 'ink', 'react']) {
      expect(specifiers.filter(specifier => specifier.includes(forbidden)), `static import of ${forbidden}`).toEqual([])
    }
  })

  it('loads no subcommand, TUI renderer or profile module for --version and help', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    expect(await main(['--version'])).toBe(0)
    expect(await main(['--help'])).toBe(0)
    expect(await main(['help'])).toBe(0)
    expect(log).toHaveBeenCalled()
    expect(loads).toEqual({
      marked: 0, lines: 0, markdown: 0, resolve: 0, flareIndex: 0, dstIndex: 0,
      probe: 0, raw: 0, setup: 0, update: 0,
    })
  })

  it('loads only the setup module when validating its own flags', async () => {
    // An invalid --only is rejected from the setup module's own list without loading any
    // other subcommand.
    const before = { ...loads }
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    expect(await main(['setup', '--only', 'nope'])).toBe(2)
    expect(err).toHaveBeenCalled()
    expect(loads.setup - before.setup).toBe(1)
    expect(loads.probe - before.probe).toBe(0)
    expect(loads.raw - before.raw).toBe(0)
    expect(loads.lines - before.lines).toBe(0)
    expect(loads.marked - before.marked).toBe(0)
  })

  it('runs dst exec without loading marked, ui/lines.ts, ui/markdown.ts or the full profile registry', async () => {
    const work = join(home, 'work')
    mkdirSync(work)
    const before = { ...loads }
    expect(await main(['exec', '--repo', work, '--json', 'hello'])).toBe(0)
    expect(loads.marked - before.marked, 'marked (the Markdown lexer) is TUI-only').toBe(0)
    expect(loads.lines - before.lines, 'ui/lines.ts is TUI-only').toBe(0)
    expect(loads.markdown - before.markdown, 'ui/markdown.ts is TUI-only').toBe(0)
    expect(loads.resolve - before.resolve, 'profiles/resolve.ts loads both profile indexes').toBe(0)
    expect(loads.flareIndex - before.flareIndex).toBe(0)
    expect(loads.dstIndex - before.dstIndex).toBe(0)
    // The subcommands that were not asked for stayed unloaded. (`commands/raw.js` is
    // backend-only and shares the finish-reason helpers exec imports, so it may load.)
    expect(loads.probe - before.probe).toBe(0)
    expect(loads.setup - before.setup).toBe(0)
    expect(loads.update - before.update).toBe(0)
  })

  it('resolves exec event translators by the same capability-first rule as resolveProfile', async () => {
    const { createExecEventsForProfile } = await import('../src/profiles/exec-resolve.js')
    const { resolveProfile } = await import('../src/profiles/resolve.js')
    const rows = (id: string, disabled = false) => [{ id, name: id, disabled, config: {} }]
    const cases: Array<Parameters<typeof resolveProfile>[0]> = [
      { bridgeMethods: ['session/cancel', 'flare/btw'] },
      { bridgeMethods: ['session/cancel', 'flare/allow-session'], profile: 'dst' },
      { bridgeMethods: ['session/cancel'], rows: rows('flare-agent') },
      { bridgeMethods: [], rows: rows('flare-agent', true) },
      { bridgeMethods: [], rows: rows('session-title') },
      { profile: 'flare' },
      { profile: 'custom' },
      {},
    ]
    for (const input of cases) {
      const expected = resolveProfile(input).id
      const translator = createExecEventsForProfile(input)
      const flareEvent = translator.notification?.('dsh-tui/worker-progress', {
        sessionId: 's', callId: 'c1', kind: 'scout', phase: 'start',
      })
      const dstEvent = translator.notification?.('dsh-tui/subagent-progress', {
        sessionId: 's', childId: 'k1', runId: 'r1', phase: 'start',
      })
      // Only the resolved profile's own notification channel is translated.
      expect(flareEvent !== undefined, `${JSON.stringify(input)} flare channel`).toBe(expected === 'flare')
      expect(dstEvent !== undefined, `${JSON.stringify(input)} dst channel`).toBe(expected === 'dst')
    }
    expect(createExecEventsForProfile({ profile: 'flare' }).notification?.('dsh-tui/worker-progress', {
      sessionId: 's', callId: 'c2', kind: 'modify', phase: 'start',
    })).toEqual([{ type: 'fork_started', forkId: 'c2', kind: 'modify' }])
    expect(createExecEventsForProfile({ bridgeMethods: ['session/cancel'] }).notification?.('dsh-tui/subagent-progress', {
      sessionId: 's', childId: 'k2', runId: 'r2', phase: 'start',
    })).toEqual([{ type: 'subagent_started', childId: 'k2', runId: 'r2' }])
  })
})
