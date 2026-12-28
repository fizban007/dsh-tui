import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * Captures the stubbed TUI and connection calls: a positional directory (`.`, `/path/to/dir`,
 * `./setup`, `dst tui .`) must reach `runTui` as the resolved profile cwd, and `dst tui .`
 * must set cwd rather than an initial prompt of `"."`.
 */
const capture = vi.hoisted(() => ({
  tui: [] as Array<Record<string, any>>,
  connect: [] as Array<Record<string, any>>,
  worktree: [] as Array<{ baseCwd: string; selection: Record<string, any> }>,
}))

vi.mock('../src/tui.js', () => ({
  runTui: async (options: Record<string, any>) => {
    capture.tui.push(options)
    return 0
  },
}))

vi.mock('../src/dsh/connection.js', () => ({
  connect: (options: Record<string, any>) => {
    capture.connect.push(options)
    return Promise.resolve({ close: async () => {} })
  },
}))

vi.mock('../src/core/worktree.js', () => ({
  WorktreeError: class WorktreeError extends Error {},
  resolveWorktree: async (baseCwd: string, selection: Record<string, any>) => {
    capture.worktree.push({ baseCwd, selection })
    return { path: baseCwd, branch: 'dst/generated', name: 'generated', repoRoot: baseCwd, reused: false }
  },
}))

import { main, parseCliArgs, resolveCwdFlag, resolveLaunchDirectory } from '../src/cli.js'

const ENV_KEYS = ['HOME', 'XDG_CONFIG_HOME', 'DSH_HOME', 'DSH_TUI_PROFILE', 'NODE_ENV'] as const
let savedEnv: Record<string, string | undefined> = {}
let root = ''
let originalCwd = ''
let restoreTty: (() => void) | undefined

/** Pretend stdin/stdout are a TTY, restoring the real values afterwards. */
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

beforeEach(() => {
  savedEnv = {}
  for (const key of ENV_KEYS) savedEnv[key] = process.env[key]
  originalCwd = process.cwd()
  root = mkdtempSync(join(tmpdir(), 'dsh-tui-launch-'))
  process.env.HOME = root
  process.env.XDG_CONFIG_HOME = join(root, '.config')
  process.env.DSH_HOME = join(root, '.dsh')
  delete process.env.DSH_TUI_PROFILE
  capture.tui.length = 0
  capture.connect.length = 0
  capture.worktree.length = 0
  restoreTty = stubTty()
})

afterEach(() => {
  restoreTty?.()
  process.chdir(originalCwd)
  for (const key of ENV_KEYS) {
    const value = savedEnv[key]
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  rmSync(root, { recursive: true, force: true })
  vi.restoreAllMocks()
})

/** Run `main` with console output captured into strings. */
async function runCli(argv: string[]): Promise<{ code: number; out: string; err: string }> {
  const log = vi.spyOn(console, 'log').mockImplementation(() => {})
  const error = vi.spyOn(console, 'error').mockImplementation(() => {})
  try {
    const code = await main(argv)
    return { code, out: log.mock.calls.flat().join('\n'), err: error.mock.calls.flat().join('\n') }
  } finally {
    log.mockRestore()
    error.mockRestore()
  }
}

describe('positional launch directory helpers', () => {
  it('accepts . and existing directories (including symlinks) and rejects subcommand names and missing paths', () => {
    const dir = join(root, 'real')
    mkdirSync(dir)
    const link = join(root, 'link')
    symlinkSync(dir, link, 'dir')
    const file = join(root, 'file.txt')
    writeFileSync(file, 'x\n')
    expect(resolveLaunchDirectory('.')).toBe(resolve('.'))
    expect(resolveLaunchDirectory(dir)).toBe(resolve(dir))
    expect(resolveLaunchDirectory(link)).toBe(resolve(link))
    expect(resolveLaunchDirectory(file)).toBeUndefined()
    expect(resolveLaunchDirectory(join(root, 'missing'))).toBeUndefined()
    expect(resolveLaunchDirectory('')).toBeUndefined()
    // A bare known subcommand is never a directory argument; a path-qualified form is.
    const setupDir = join(root, 'setup')
    mkdirSync(setupDir)
    process.chdir(root)
    expect(resolveLaunchDirectory('setup')).toBeUndefined()
    expect(resolveLaunchDirectory('help')).toBeUndefined()
    expect(resolveLaunchDirectory('./setup')).toBe(resolve(setupDir))
    expect(resolveLaunchDirectory(join(root, 'setup'))).toBe(resolve(setupDir))
  })

  it('tracks `tui` positionals after the -- sentinel as literal prompt text', () => {
    expect(parseCliArgs(['tui', '.']).literalPositionals).toEqual([])
    expect(parseCliArgs(['tui', '--', '.']).literalPositionals).toEqual(['.'])
    expect(parseCliArgs(['tui', '--resume', 'abc', '.']).literalPositionals).toEqual([])
    expect(parseCliArgs(['tui', '--resume', 'abc', '--', '.']).literalPositionals).toEqual(['.'])
    expect(parseCliArgs(['tui', '--resume', 'abc', '--', '.']).resume.resumeId).toBe('abc')
    expect(parseCliArgs(['tui', '--', 'fix', 'it']).literalPositionals).toEqual(['fix', 'it'])
  })

  it('resolves the positional directory and explicit --cwd/--repo precedence', () => {
    const a = join(root, 'a')
    const b = join(root, 'b')
    mkdirSync(a)
    mkdirSync(b)
    expect(resolveCwdFlag({ directory: a }, 'tui')).toBe(resolve(a))
    expect(() => resolveCwdFlag({ cwd: a, directory: b }, 'tui'))
      .toThrow(/choose either --cwd\/--repo or a positional directory/)
    expect(resolveCwdFlag({ cwd: a, directory: b, directoryIsDot: true }, 'tui')).toBe(a)
    expect(resolveCwdFlag({ cwd: a, directory: a }, 'tui')).toBe(a)
    expect(resolveCwdFlag({ repo: a, directory: b, directoryIsDot: true }, 'tui')).toBe(resolve(a))
  })

  it('keeps `.` positional after optional-value flags while explicit = forms stay values', () => {
    const resume = parseCliArgs(['--resume', '.'])
    expect(resume.resume.resumeId).toBeUndefined()
    expect(resume.resume.resumePicker).toBe(true)
    expect(resume.positionals).toEqual(['.'])

    const fork = parseCliArgs(['--fork', '.'])
    expect(fork.fork).toEqual({})
    expect(fork.positionals).toEqual(['.'])

    const worktree = parseCliArgs(['-w', '.'])
    expect(worktree.worktree).toEqual({})
    expect(worktree.positionals).toEqual(['.'])

    const tuiResume = parseCliArgs(['tui', '--resume', '.'])
    expect(tuiResume.resume.resumeId).toBeUndefined()
    expect(tuiResume.resume.resumePicker).toBe(true)
    expect(tuiResume.positionals).toEqual(['tui', '.'])

    const resumeWithId = parseCliArgs(['--resume', 'abc123', '.'])
    expect(resumeWithId.resume.resumeId).toBe('abc123')
    expect(resumeWithId.positionals).toEqual(['.'])

    // Explicit `=` forms stay flag values untouched.
    expect(parseCliArgs(['--resume=.']).resume.resumeId).toBe('.')
    expect(parseCliArgs(['--fork=.']).fork).toEqual({ target: '.' })
    expect(parseCliArgs(['--worktree=.']).worktree).toEqual({ name: '.' })
  })
})

describe('positional directory launch (Orca appends `.`)', () => {
  it('launches the TUI in cwd for `dst .` and `dsh-tui .`', async () => {
    // Both package.json bins point at the same CLI entry (`dist/cli.js`), so each spelling
    // reaches `main` with the positional `.`.
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as {
      bin: Record<string, string>
    }
    expect(pkg.bin).toEqual({ dst: 'dist/cli.js', 'dsh-tui': 'dist/cli.js' })
    const result = await runCli(['.'])
    expect(result.code).toBe(0)
    expect(result.err).toBe('')
    const tui = capture.tui.at(-1)!
    expect(tui.profile.cwd).toBe(resolve('.'))
    expect(capture.connect.at(-1)!.profile.cwd).toBe(resolve('.'))
    expect('initialPrompt' in tui).toBe(false)
  })

  it('sets cwd for an existing directory and for `./<subcommand-named-dir>`', async () => {
    const work = join(root, 'work')
    mkdirSync(work)
    const absolute = await runCli([work])
    expect(absolute.code).toBe(0)
    expect(capture.tui.at(-1)!.profile.cwd).toBe(resolve(work))

    const setupDir = join(root, 'setup')
    mkdirSync(setupDir)
    process.chdir(root)
    const relative = await runCli(['./setup'])
    expect(relative.code).toBe(0)
    expect(capture.tui.at(-1)!.profile.cwd).toBe(resolve(setupDir))
  })

  it('combines a positional directory with --profile, --resume and -i', async () => {
    process.chdir(root)
    const flare = await runCli(['--profile', 'flare', '.'])
    expect(flare.code).toBe(0)
    expect(capture.tui.at(-1)!.profile).toMatchObject({ name: 'flare', cwd: resolve('.') })

    const resume = await runCli(['.', '--resume', 'abc123'])
    expect(resume.code).toBe(0)
    expect(capture.tui.at(-1)!.profile.cwd).toBe(resolve('.'))
    expect(capture.tui.at(-1)!.resumeSessionId).toBe('abc123')

    const prompt = await runCli(['-i', 'hi', '.'])
    expect(prompt.code).toBe(0)
    expect(capture.tui.at(-1)!.profile.cwd).toBe(resolve('.'))
    expect(capture.tui.at(-1)!.initialPrompt).toBe('hi')
  })

  it('keeps `.` as the launch directory after --resume, --fork, -w and tui --resume', async () => {
    process.chdir(root)
    const resume = await runCli(['--resume', '.'])
    expect(resume.code).toBe(0)
    expect(capture.tui.at(-1)!.profile.cwd).toBe(resolve(root))
    expect('resumeSessionId' in capture.tui.at(-1)!).toBe(false)
    expect(capture.tui.at(-1)!.resumePicker).toBe(true)

    const fork = await runCli(['--fork', '.'])
    expect(fork.code).toBe(0)
    expect(capture.tui.at(-1)!.profile.cwd).toBe(resolve(root))
    expect(capture.tui.at(-1)!.fork).toEqual({})

    const tuiResume = await runCli(['tui', '--resume', '.'])
    expect(tuiResume.code).toBe(0)
    expect(capture.tui.at(-1)!.profile.cwd).toBe(resolve(root))
    expect('resumeSessionId' in capture.tui.at(-1)!).toBe(false)
    expect(capture.tui.at(-1)!.resumePicker).toBe(true)
    expect('initialPrompt' in capture.tui.at(-1)!).toBe(false)

    const worktree = await runCli(['-w', '.'])
    expect(worktree.code).toBe(0)
    expect(capture.worktree).toHaveLength(1)
    expect(capture.worktree[0]!.baseCwd).toBe(resolve(root))
    expect(capture.worktree[0]!.selection.name).toBeUndefined()
    expect(capture.tui.at(-1)!.profile.cwd).toBe(resolve(root))

    const resumeWithId = await runCli(['--resume', 'abc123', '.'])
    expect(resumeWithId.code).toBe(0)
    expect(capture.tui.at(-1)!.profile.cwd).toBe(resolve(root))
    expect(capture.tui.at(-1)!.resumeSessionId).toBe('abc123')
    expect(capture.tui.at(-1)!.resumePicker).toBeUndefined()
  })

  it('keeps an explicit --cwd/--repo over `.` and rejects a conflicting positional directory', async () => {
    const explicit = join(root, 'explicit')
    const other = join(root, 'other')
    mkdirSync(explicit)
    mkdirSync(other)
    process.chdir(root)

    const withCwd = await runCli(['--cwd', explicit, '.'])
    expect(withCwd.code).toBe(0)
    expect(capture.tui.at(-1)!.profile.cwd).toBe(resolve(explicit))

    const withRepo = await runCli(['--repo', explicit, '.'])
    expect(withRepo.code).toBe(0)
    expect(capture.tui.at(-1)!.profile.cwd).toBe(resolve(explicit))

    const withTui = await runCli(['tui', '--cwd', explicit, '.'])
    expect(withTui.code).toBe(0)
    expect(capture.tui.at(-1)!.profile.cwd).toBe(resolve(explicit))

    const conflict = await runCli(['--cwd', explicit, other])
    expect(conflict.code).toBe(2)
    expect(conflict.err).toContain('choose either --cwd/--repo or a positional directory')
    expect(capture.tui).toHaveLength(3)
  })

  it('treats `dst tui .` as cwd while tui prompts, --resume and `dst tui -- .` stay intact', async () => {
    process.chdir(root)
    const dotted = await runCli(['tui', '.'])
    expect(dotted.code).toBe(0)
    expect(capture.tui.at(-1)!.profile.cwd).toBe(resolve(root))
    expect('initialPrompt' in capture.tui.at(-1)!).toBe(false)

    const withFlag = await runCli(['tui', '-i', 'hi', '.'])
    expect(withFlag.code).toBe(0)
    expect(capture.tui.at(-1)!.profile.cwd).toBe(resolve(root))
    expect(capture.tui.at(-1)!.initialPrompt).toBe('hi')

    const hello = await runCli(['tui', 'hello'])
    expect(hello.code).toBe(0)
    expect(capture.tui.at(-1)!.initialPrompt).toBe('hello')

    const resume = await runCli(['tui', '--resume', 'abc123'])
    expect(resume.code).toBe(0)
    expect(capture.tui.at(-1)!.resumeSessionId).toBe('abc123')
    expect('initialPrompt' in capture.tui.at(-1)!).toBe(false)

    const literal = await runCli(['tui', '--', '.'])
    expect(literal.code).toBe(0)
    expect(capture.tui.at(-1)!.initialPrompt).toBe('.')
    expect(capture.tui.at(-1)!.profile.cwd).toBe(resolve(root))
  })

  it('still rejects unknown commands, missing paths and files', async () => {
    const missing = join(root, 'nonexistent-dir')
    const file = join(root, 'file.txt')
    writeFileSync(file, 'x\n')
    for (const [argv, needle] of [
      [['setp'], 'unknown command "setp"'],
      [['foo'], 'unknown command "foo"'],
      [[missing], `unknown command "${missing}"`],
      [[file], `unknown command "${file}"`],
    ] as const) {
      const result = await runCli([...argv])
      expect(result.code, argv.join(' ')).toBe(2)
      expect(result.err, argv.join(' ')).toContain(needle)
    }
    expect(capture.tui).toHaveLength(0)
    expect(capture.connect).toHaveLength(0)
  })

  it('lets known subcommands win over same-named directories in cwd', async () => {
    mkdirSync(join(root, 'setup'))
    mkdirSync(join(root, 'tui'))
    process.chdir(root)
    // `setup` runs the subcommand (its --only validator rejects "nope"), not a launch in ./setup.
    const setup = await runCli(['setup', '--only', 'nope'])
    expect(setup.code).toBe(2)
    expect(setup.err).toContain('unknown --only profile')
    expect(setup.err).not.toContain('unknown command')
    expect(capture.tui).toHaveLength(0)
    // Bare `tui` is the subcommand (default cwd), not a launch in ./tui.
    const tui = await runCli(['tui'])
    expect(tui.code).toBe(0)
    expect(capture.tui.at(-1)!.profile.cwd).toBe(resolve(root))
  })
})
