import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import {
  MAX_MAX_TOKENS, configOverridesFromFlags, extractFork, extractResume, main, parseCliArgs, parseMaxTokens,
  resolveCwdFlag, resolveInitialPrompt,
} from '../src/cli.js'
import { completionScript } from '../src/commands/completions.js'

const probeCapture = vi.hoisted(() => ({ calls: [] as Array<Record<string, any>> }))
vi.mock('../src/commands/probe.js', () => ({
  runProbe: async (options: Record<string, any>) => {
    probeCapture.calls.push(options)
    return 0
  },
}))

describe('--resume argument parsing', () => {
  it('treats a bare --resume as a picker request', () => {
    expect(extractResume(['--resume'])).toEqual({ args: [], resumePicker: true })
    expect(extractResume(['--resume', '--profile', 'flare'])).toEqual({ args: ['--profile', 'flare'], resumePicker: true })
    expect(extractResume(['--resume='])).toEqual({ args: [], resumePicker: true })
  })
  it('keeps --resume <id> and --resume=<id> as direct session ids', () => {
    expect(extractResume(['--resume', 'abc123', '--cwd', '/x'])).toEqual({ args: ['--cwd', '/x'], resumeId: 'abc123', resumePicker: false })
    expect(extractResume(['--resume=abc123'])).toEqual({ args: [], resumeId: 'abc123', resumePicker: false })
  })
  it('leaves other arguments untouched', () => {
    expect(extractResume(['-c', '--profile', 'flare'])).toEqual({ args: ['-c', '--profile', 'flare'], resumePicker: false })
  })
  it('stops at -- so a prompt that mentions --resume stays prompt text', () => {
    expect(extractResume(['raw', '--', 'what', 'does', '--resume', 'do']))
      .toEqual({ args: ['raw', '--', 'what', 'does', '--resume', 'do'], resumePicker: false })
    // Flags before the sentinel still count.
    expect(extractResume(['--resume', 'abc123', 'raw', '--', '--resume']))
      .toEqual({ args: ['raw', '--', '--resume'], resumeId: 'abc123', resumePicker: false })
  })
  it('keeps a raw prompt that mentions --resume as prompt text', () => {
    // `raw`'s prompt starts at the first non-flag word after the subcommand: from there on
    // every token is prompt text, so `--resume` is the word the prompt asks about.
    expect(extractResume(['raw', 'explain', 'the', '--resume', 'flag']))
      .toEqual({ args: ['raw', 'explain', 'the', '--resume', 'flag'], resumePicker: false })
    // The same with the subcommand's own options in front of the prompt.
    expect(extractResume(['raw', '--json', 'explain', '--resume', 'flag']))
      .toEqual({ args: ['raw', '--json', 'explain', '--resume', 'flag'], resumePicker: false })
    // A leading flag's value is neither the subcommand nor the prompt: `--resume <id>` after
    // `-p flare` is still our flag.
    expect(extractResume(['-p', 'flare', '--resume', 'abc123']))
      .toEqual({ args: ['-p', 'flare'], resumeId: 'abc123', resumePicker: false })
  })
  it('never takes a subcommand as the --resume session id', () => {
    // `--resume raw hi` asks for the picker and leaves the subcommand and its prompt intact.
    expect(extractResume(['--resume', 'raw', 'hi'])).toEqual({ args: ['raw', 'hi'], resumePicker: true })
    expect(extractResume(['--resume', 'probe'])).toEqual({ args: ['probe'], resumePicker: true })
    expect(extractResume(['--resume', 'tui', '--inline'])).toEqual({ args: ['tui', '--inline'], resumePicker: true })
    expect(extractResume(['--resume', 'update'])).toEqual({ args: ['update'], resumePicker: true })
    expect(extractResume(['--resume', 'setup', '--only', 'flare'])).toEqual({ args: ['setup', '--only', 'flare'], resumePicker: true })
  })
  it('keeps dst tui --resume <id> as a direct resume with no initial prompt', () => {
    expect(extractResume(['tui', '--resume', 'abc123']))
      .toEqual({ args: ['tui'], resumeId: 'abc123', resumePicker: false })
    const parsed = parseCliArgs(['tui', '--resume', 'abc123'])
    expect(parsed.resume.resumeId).toBe('abc123')
    expect(parsed.resume.resumePicker).toBe(false)
    expect(parsed.positionals).toEqual(['tui'])
    const flagPrompt = typeof parsed.values['initial-prompt'] === 'string'
      ? parsed.values['initial-prompt']
      : undefined
    expect(resolveInitialPrompt('tui', parsed.positionals, flagPrompt)).toBeUndefined()
    expect(extractResume(['tui', '--resume=abc123']))
      .toEqual({ args: ['tui'], resumeId: 'abc123', resumePicker: false })
    expect(extractResume(['--resume', 'abc123', 'tui']))
      .toEqual({ args: ['tui'], resumeId: 'abc123', resumePicker: false })
  })
})

describe('--fork argument parsing and validation', () => {
  it('treats a bare --fork as forking the newest session in cwd', () => {
    expect(extractFork(['--fork'])).toEqual({ args: [], forkRequested: true })
    expect(extractFork(['--fork', '--profile', 'flare'])).toEqual({ args: ['--profile', 'flare'], forkRequested: true })
    expect(extractFork(['--fork='])).toEqual({ args: [], forkRequested: true })
    expect(parseCliArgs(['--fork']).fork).toEqual({})
    expect(parseCliArgs(['--fork=']).fork).toEqual({})
  })

  it('keeps --fork <id> and --fork=<id> as the session to fork', () => {
    expect(extractFork(['--fork', 'abc123', '--cwd', '/x']))
      .toEqual({ args: ['--cwd', '/x'], forkRequested: true, forkTarget: 'abc123' })
    expect(extractFork(['--fork=abc123'])).toEqual({ args: [], forkRequested: true, forkTarget: 'abc123' })
    expect(parseCliArgs(['--fork', 'abc123']).fork).toEqual({ target: 'abc123' })
    expect(parseCliArgs(['--fork=abc123']).fork).toEqual({ target: 'abc123' })
    // Never takes a subcommand as the fork target.
    expect(extractFork(['--fork', 'probe'])).toEqual({ args: ['probe'], forkRequested: true })
    expect(extractFork(['--fork', 'raw', 'hi'])).toEqual({ args: ['raw', 'hi'], forkRequested: true })
  })

  it('combines with --resume and leaves raw prompts containing --fork as text', () => {
    expect(extractFork(['--fork', '--resume', 'abc123'])).toEqual({ args: ['--resume', 'abc123'], forkRequested: true })
    const combined = parseCliArgs(['--resume', 'abc123', '--fork'])
    expect(combined.resume).toEqual({ args: [], resumeId: 'abc123', resumePicker: false })
    expect(combined.fork).toEqual({})
    const same = parseCliArgs(['--fork', 'abc123', '--resume', 'abc123'])
    expect(same.fork).toEqual({ target: 'abc123' })
    expect(same.resume.resumeId).toBe('abc123')
    expect(parseCliArgs(['--fork', '--resume', 'abc123']).fork).toEqual({})
    expect(parseCliArgs(['--fork', '--resume', 'abc123']).resume.resumeId).toBe('abc123')
    // Raw prompt text stays literal after the first prompt word and after `--`.
    expect(parseCliArgs(['raw', 'explain', '--fork']).positionals).toEqual(['raw', 'explain', '--fork'])
    expect(parseCliArgs(['raw', 'explain', '--fork']).fork).toBeUndefined()
    expect(parseCliArgs(['--', '--fork']).positionals).toEqual(['--fork'])
    expect(extractFork(['--', '--fork'])).toEqual({ args: ['--', '--fork'], forkRequested: false })
  })

  it('rejects conflicting --fork/--resume/--continue combinations and non-TUI commands with exit 2', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const different = await main(['--fork', 'one-session', '--resume', 'other-session'])
      expect(different).toBe(2)
      expect(error.mock.calls.flat().join('\n')).toContain('conflicts with --resume')

      error.mockClear()
      const continueConflict = await main(['--fork', 'one-session', '--continue'])
      expect(continueConflict).toBe(2)
      expect(error.mock.calls.flat().join('\n')).toContain('choose either -c/--continue or --fork <id-or-title>')

      error.mockClear()
      const pickerConflict = await main(['--resume', '--fork'])
      expect(pickerConflict).toBe(2)
      expect(error.mock.calls.flat().join('\n')).toContain('cannot be combined with bare --resume')

      error.mockClear()
      const nonTui = await main(['--fork', 'probe'])
      expect(nonTui).toBe(2)
      expect(error.mock.calls.flat().join('\n')).toContain('--fork is supported only for the interactive UI')
    } finally {
      error.mockRestore()
    }
  })
})

describe('dst update CLI wiring', () => {
  /** Run `main` with console.log/error captured into strings. */
  async function run(argv: string[]): Promise<{ code: number; out: string; err: string }> {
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

  it('advertises update and its options in --help', async () => {
    const { code, out } = await run(['--help'])
    expect(code).toBe(0)
    expect(out).toContain('dst update [options]')
    expect(out).toContain('--check')
    expect(out).toContain('--ref <tag|branch>')
    expect(out).toContain('--repo <url>')
    expect(out).not.toContain('--rollback')
  })

  it('keeps --ref and --repo values attached to their flags, not positionals', () => {
    // `--ref v0.4.0` must not be read as a word after the subcommand.
    expect(extractResume(['update', '--ref', 'v0.4.0'])).toEqual({ args: ['update', '--ref', 'v0.4.0'], resumePicker: false })
    expect(extractResume(['update', '--repo', 'git@github.com:x/y.git', '--check']))
      .toEqual({ args: ['update', '--repo', 'git@github.com:x/y.git', '--check'], resumePicker: false })
    expect(parseCliArgs(['update', '--check', '--json']).values).toMatchObject({ check: true, json: true })
  })

  it('rejects a flag-like --ref with exit 2', async () => {
    // `--ref -bad` is ambiguous to parseArgs: reported cleanly, never handed to git.
    const spaced = await run(['update', '--ref', '-bad'])
    expect(spaced.code).toBe(2)
    expect(spaced.err).toContain('--ref')
    // The `--ref=-bad` form parses, and the update command itself refuses the leading dash.
    const joined = await run(['update', '--ref=-bad'])
    expect(joined.code).toBe(2)
    expect(joined.err).toContain('must not start with "-"')
  })

  it('rejects a credentialed --repo without echoing it', async () => {
    const { code, err } = await run(['update', '--repo', 'https://user:pw-marker-777@host/repo.git', '--check'])
    expect(code).toBe(2)
    expect(err).toContain('must not embed credentials')
    expect(err).not.toContain('pw-marker-777')
  })

  it('keeps --check and --json as update flags and rejects the removed rollback flags', async () => {
    expect(extractResume(['update', '--check', '--json']))
      .toEqual({ args: ['update', '--check', '--json'], resumePicker: false })
    const removed = await run(['update', '--rollback', 'abc123def456'])
    expect(removed.code).toBe(2)
    expect(removed.err).toContain('--rollback')
  })
})

describe('CLI argument errors', () => {
  it('reports an unknown flag cleanly and exits 2 instead of throwing', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      await expect(main(['--definitely-not-a-flag'])).resolves.toBe(2)
      const printed = error.mock.calls.flat().join('\n')
      expect(printed).toContain('--definitely-not-a-flag')
      expect(printed).toContain('Usage:')
    } finally {
      error.mockRestore()
    }
  })
})

describe('config override flags', () => {
  it('maps each flag onto its profile row config', () => {
    expect(configOverridesFromFlags({ 'allow-unsafe': true })).toEqual({ 'flare-agent': { allowUnsafe: true } })
    expect(configOverridesFromFlags({ 'no-agents-md': true })).toEqual({ 'flare-agent': { loadAgentsMd: false } })
    expect(configOverridesFromFlags({ url: 'http://host:8001' })).toEqual({ 'llm-flare': { baseURL: 'http://host:8001' } })
  })
  it('combines flags into one bag, trimming the url', () => {
    expect(configOverridesFromFlags({ 'allow-unsafe': true, 'no-agents-md': true, url: ' http://host:8001 ' }))
      .toEqual({ 'flare-agent': { allowUnsafe: true, loadAgentsMd: false }, 'llm-flare': { baseURL: 'http://host:8001' } })
  })
  it('yields undefined when nothing was asked for', () => {
    expect(configOverridesFromFlags({})).toBeUndefined()
    expect(configOverridesFromFlags({ 'allow-unsafe': false, 'no-agents-md': false })).toBeUndefined()
    expect(configOverridesFromFlags({ url: '   ' })).toBeUndefined()
  })
  it('rejects the removed --progress-updates flag with exit 2', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      await expect(main(['--progress-updates'])).resolves.toBe(2)
      expect(error.mock.calls.flat().join('\n')).toContain('--progress-updates')
    } finally {
      error.mockRestore()
    }
  })
  it('rejects an empty --url', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      expect(await main(['--url='])).toBe(2)
      expect(error.mock.calls.flat().join('\n')).toContain('--url needs a value')
    } finally {
      error.mockRestore()
    }
  })
  it('rejects a --url that embeds credentials, without echoing it', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      expect(await main(['--url', 'http://operator:pw-marker-999@host:8001'])).toBe(2)
      const printed = error.mock.calls.flat().join('\n')
      expect(printed).toContain('must not embed credentials')
      expect(printed).not.toContain('pw-marker-999')
    } finally {
      error.mockRestore()
    }
  })
})

describe('CLI help', () => {
  it('advertises -p/--profile and not --target', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    try {
      expect(await main(['--help'])).toBe(0)
      const help = log.mock.calls.flat().join('\n')
      expect(help).toContain('-p, --profile <name>')
      // The default-profile precedence is documented where the flag is: flag, env, config
      // `default`, built-in fallback.
      expect(help).toContain('$DSH_TUI_PROFILE')
      expect(help).toContain('config default')
      expect(help).not.toContain('--target')
      expect(help).not.toMatch(/\btarget\b/i)
      expect(help).not.toContain('--progress-updates')
      for (const flag of ['--allow-unsafe', '--no-agents-md', '--url <url>']) {
        expect(help).toContain(flag)
      }
    } finally {
      log.mockRestore()
    }
  })
})

describe('raw prompt and trailing flags', () => {
  /** The prompt `main` would send: everything after the `raw` subcommand, joined. */
  const promptOf = (positionals: string[]): string => positionals.slice(1).join(' ')

  it('parses a known flag after the raw prompt and keeps the prompt text', () => {
    // A scripted invocation: `--json` after the prompt is our flag, not a word of the prompt.
    const parsed = parseCliArgs(['raw', 'hi', '--json'])
    expect(parsed.values.json).toBe(true)
    expect(parsed.positionals).toEqual(['raw', 'hi'])
    expect(promptOf(parsed.positionals)).toBe('hi')
  })

  it('parses --yes after a quoted prompt', () => {
    const parsed = parseCliArgs(['raw', 'fix it', '--yes'])
    expect(parsed.values.yes).toBe(true)
    expect(parsed.positionals).toEqual(['raw', 'fix it'])
    expect(promptOf(parsed.positionals)).toBe('fix it')
  })

  it('parses --allow-truncated before or after the raw prompt', () => {
    const after = parseCliArgs(['raw', 'fix it', '--allow-truncated'])
    expect(after.values['allow-truncated']).toBe(true)
    expect(after.positionals).toEqual(['raw', 'fix it'])
    expect(promptOf(after.positionals)).toBe('fix it')
    const before = parseCliArgs(['raw', '--allow-truncated', 'fix it'])
    expect(before.values['allow-truncated']).toBe(true)
    expect(promptOf(before.positionals)).toBe('fix it')
    // Off by default: a truncated answer is a failure for shell automation.
    expect(parseCliArgs(['raw', 'fix it']).values['allow-truncated']).toBe(false)
  })

  it('parses a value flag after the raw prompt and takes its value', () => {
    const parsed = parseCliArgs(['raw', 'hi', '--cwd', '/work'])
    expect(parsed.values.cwd).toBe('/work')
    expect(parsed.positionals).toEqual(['raw', 'hi'])
    expect(promptOf(parsed.positionals)).toBe('hi')
  })

  it('keeps a flag-shaped word in a raw prompt literal', () => {
    // `--resume` here is the word the prompt asks about: no resume id, no picker, and the
    // whole sentence reaches the prompt.
    const parsed = parseCliArgs(['raw', 'explain', 'the', '--resume', 'flag'])
    expect(parsed.positionals).toEqual(['raw', 'explain', 'the', '--resume', 'flag'])
    expect(promptOf(parsed.positionals)).toBe('explain the --resume flag')
    expect(parsed.resume.resumeId).toBeUndefined()
    expect(parsed.resume.resumePicker).toBe(false)
    // The same with the subcommand's own options in front of the prompt.
    const withFlag = parseCliArgs(['raw', '--json', 'explain', '--resume', 'flag'])
    expect(withFlag.values.json).toBe(true)
    expect(promptOf(withFlag.positionals)).toBe('explain --resume flag')
    expect(withFlag.resume.resumePicker).toBe(false)
  })

  it('treats everything after the -- sentinel as literal prompt text', () => {
    const parsed = parseCliArgs(['raw', '--', 'hi', '--json'])
    expect(parsed.values.json).toBe(false)
    expect(parsed.positionals).toEqual(['raw', 'hi', '--json'])
    expect(promptOf(parsed.positionals)).toBe('hi --json')
  })

  it('keeps the resume picker and the raw subcommand together for --resume raw hi', () => {
    const parsed = parseCliArgs(['--resume', 'raw', 'hi'])
    expect(parsed.resume.resumePicker).toBe(true)
    expect(parsed.resume.resumeId).toBeUndefined()
    expect(parsed.positionals).toEqual(['raw', 'hi'])
    expect(promptOf(parsed.positionals)).toBe('hi')
    // And with a trailing flag the picker still parses the flag.
    const withFlag = parseCliArgs(['--resume', 'raw', 'hi', '--json'])
    expect(withFlag.resume.resumePicker).toBe(true)
    expect(withFlag.values.json).toBe(true)
    expect(promptOf(withFlag.positionals)).toBe('hi')
  })
})

describe('--add-dir, --max-tokens and --repo flags (Wave 4A)', () => {
  /** Run `main` with console output captured into strings. */
  async function run(argv: string[]): Promise<{ code: number; out: string; err: string }> {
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

  it('parses repeatable --add-dir values and keeps them attached to their flag', () => {
    const parsed = parseCliArgs(['--add-dir', '/a', '--add-dir=/b', 'probe'])
    expect(parsed.values['add-dir']).toEqual(['/a', '/b'])
    expect(parsed.positionals).toEqual(['probe'])
    // A value-taking flag's argument is never read as the subcommand or a prompt word.
    expect(parseCliArgs(['raw', '--add-dir', '/a', 'hi']).positionals).toEqual(['raw', 'hi'])
    expect(parseCliArgs(['raw', 'hi', '--add-dir', '/a']).positionals).toEqual(['raw', 'hi'])
    expect(parseCliArgs(['raw', '--add-dir', '/a', 'hi']).values['add-dir']).toEqual(['/a'])
  })

  it('parses --max-tokens as a value flag and validates it as a positive integer', () => {
    const parsed = parseCliArgs(['--max-tokens', '4096', 'probe'])
    expect(parsed.values['max-tokens']).toBe('4096')
    expect(parsed.positionals).toEqual(['probe'])
    expect(parseMaxTokens('4096')).toBe(4096)
    expect(parseMaxTokens(' 1 ')).toBe(1)
    for (const bad of ['0', '-5', '1.5', 'abc', '', '99999999999999999999']) {
      expect(() => parseMaxTokens(bad), bad).toThrow(/--max-tokens needs a positive integer/)
    }
  })

  it('caps --max-tokens at the uint32 ceiling (v0.6.4 L05)', () => {
    // The Helios `max_output_tokens` wire field is uint32: 4294967296 would wrap to 0.
    expect(MAX_MAX_TOKENS).toBe(4_294_967_295)
    expect(parseMaxTokens(String(MAX_MAX_TOKENS))).toBe(4_294_967_295)
    expect(parseMaxTokens('4096')).toBe(4096)
    for (const over of ['4294967296', '6000000000', '9007199254740991']) {
      expect(() => parseMaxTokens(over), over).toThrow(/--max-tokens must be at most 4294967295 \(uint32; got \d+\)/)
    }
  })

  it('keeps --repo and --cwd values attached to their flags', () => {
    const parsed = parseCliArgs(['probe', '--repo', '/work', '--profile', 'flare'])
    expect(parsed.values.repo).toBe('/work')
    expect(parsed.values.profile).toBe('flare')
    expect(parsed.positionals).toEqual(['probe'])
    // `raw --repo /work hi`: the directory is not the prompt word.
    expect(parseCliArgs(['raw', '--repo', '/work', 'hi']).positionals).toEqual(['raw', 'hi'])
  })

  it('exits 2 for a bad --max-tokens before anything spawns', async () => {
    for (const value of ['0', 'abc', '1.5', '0x10']) {
      const bad = await run(['--max-tokens', value, 'probe'])
      expect(bad.code, value).toBe(2)
      expect(bad.err).toContain('--max-tokens needs a positive integer')
    }
    // `--max-tokens -3` is refused by the option parser itself (a flag-like value), also exit 2.
    const dashed = await run(['--max-tokens', '-3', 'probe'])
    expect(dashed.code).toBe(2)
    expect(dashed.err).toContain('--max-tokens')
    // Above the uint32 wire ceiling: exit 2 before `dsh` spawns (v0.6.4 L05).
    const over = await run(['--max-tokens', '4294967296', 'probe'])
    expect(over.code).toBe(2)
    expect(over.err).toContain('--max-tokens must be at most 4294967295')
  })

  it('exits 2 for a missing or non-directory --add-dir before anything spawns', async () => {
    const root = mkdtempSync(join(tmpdir(), 'dsh-tui-cli-adddir-'))
    const file = join(root, 'file.txt')
    writeFileSync(file, 'x\n')
    const missing = await run(['--add-dir', join(root, 'missing'), 'probe'])
    expect(missing.code).toBe(2)
    expect(missing.err).toContain('--add-dir')
    expect(missing.err).toContain('does not exist or is not a directory')
    const notDir = await run(['--add-dir', file, 'probe'])
    expect(notDir.code).toBe(2)
    expect(notDir.err).toContain('does not exist or is not a directory')
    const blank = await run(['--add-dir', '  ', 'probe'])
    expect(blank.code).toBe(2)
    expect(blank.err).toContain('--add-dir needs a directory path')
  })

  it('resolves --repo as a --cwd alias and refuses a conflicting or invalid pair', () => {
    const root = mkdtempSync(join(tmpdir(), 'dsh-tui-cli-repo-'))
    const work = join(root, 'work')
    mkdirSync(work)
    expect(resolveCwdFlag({ repo: work }, 'probe')).toBe(work)
    expect(resolveCwdFlag({ cwd: work }, 'probe')).toBe(work)
    expect(resolveCwdFlag({}, 'probe')).toBeUndefined()
    // `dst update --repo <url>` keeps the flag as its update URL, never a directory.
    expect(resolveCwdFlag({ repo: 'https://example.invalid/r.git' }, 'update')).toBeUndefined()
    expect(() => resolveCwdFlag({ cwd: work, repo: work }, 'probe')).toThrow(/choose either --cwd or --repo/)
    expect(() => resolveCwdFlag({ repo: root }, 'probe')).not.toThrow()
    expect(() => resolveCwdFlag({ repo: join(root, 'missing') }, 'probe')).toThrow(/--repo .* does not exist or is not a directory/)
    expect(() => resolveCwdFlag({ repo: work, cwd: work }, 'exec')).toThrow(/choose either --cwd or --repo/)
  })

  it('exits 2 on conflicting --cwd and --repo, and on a bad --repo directory', async () => {
    const root = mkdtempSync(join(tmpdir(), 'dsh-tui-cli-repo-bad-'))
    const work = join(root, 'work')
    mkdirSync(work)
    const conflict = await run(['--cwd', work, '--repo', work, 'probe'])
    expect(conflict.code).toBe(2)
    expect(conflict.err).toContain('choose either --cwd or --repo')
    const missing = await run(['--repo', join(root, 'missing'), 'probe'])
    expect(missing.code).toBe(2)
    expect(missing.err).toContain('--repo')
    expect(missing.err).toContain('does not exist or is not a directory')
  })

  it('advertises the new flags in --help', async () => {
    const help = await run(['--help'])
    expect(help.code).toBe(0)
    expect(help.out).toContain('--repo <dir>')
    expect(help.out).toContain('--add-dir <dir>')
    expect(help.out).toContain('--max-tokens <n>')
  })
})

describe('CLI error redaction (v0.6.4 M07)', () => {
  /** Run `main` with console.error and stdout captured, under an optional env overlay. */
  async function runCaptured(
    argv: string[],
    env: Record<string, string | undefined> = {},
  ): Promise<{ code: number; err: string; out: string }> {
    const saved: Array<[string, string | undefined]> = []
    for (const [key, value] of Object.entries(env)) {
      saved.push([key, process.env[key]])
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    const chunks: string[] = []
    const write = vi.spyOn(process.stdout, 'write').mockImplementation(((chunk: string | Uint8Array) => {
      chunks.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'))
      return true
    }) as unknown as typeof process.stdout.write)
    try {
      const code = await main(argv)
      return { code, err: error.mock.calls.flat().join('\n'), out: chunks.join('') }
    } finally {
      error.mockRestore()
      write.mockRestore()
      for (const [key, value] of saved.reverse()) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
    }
  }

  const SECRET = 'TESTSECRET0123456789'
  const ENV = { TEST_API_KEY: SECRET }

  it('redacts an inherited env secret from a rejected --timeout on stderr AND stdout JSON', async () => {
    // Codex repro: stderr used to print the rejected flag value verbatim while stdout JSON
    // was already redacted.
    const result = await runCaptured(['exec', '--json', '--timeout', SECRET, 'hi'], ENV)
    expect(result.code).toBe(2)
    expect(result.err).toContain('[redacted]')
    expect(result.err).not.toContain(SECRET)
    expect(result.out).toContain('[redacted]')
    expect(result.out).not.toContain(SECRET)
    const record = JSON.parse(result.out.trim()) as { type: string; code: string; exitCode: number; message: string }
    expect(record.type).toBe('error')
    expect(record.code).toBe('usage')
    expect(record.exitCode).toBe(2)
    expect(record.message).toContain('[redacted]')
    expect(record.message).not.toContain(SECRET)
  })

  it('redacts a parseCliArgs failure on both streams', async () => {
    // Node's parseArgs echoes an unknown long flag whole: the secret would reach stderr
    // (and the exec JSON error on stdout) verbatim without redaction.
    const result = await runCaptured(['exec', '--json', `--${SECRET}`], ENV)
    expect(result.code).toBe(2)
    expect(result.err).toContain('Unknown option')
    expect(result.err).toContain('[redacted]')
    expect(result.err).not.toContain(SECRET)
    expect(result.out).toContain('[redacted]')
    expect(result.out).not.toContain(SECRET)
    // A `--bogus=<secret>` token is reported by flag name only, and still never leaks.
    const named = await runCaptured(['exec', '--json', `--bogus=${SECRET}`], ENV)
    expect(named.code).toBe(2)
    expect(named.err).toContain('--bogus')
    expect(named.err).not.toContain(SECRET)
    expect(named.out).not.toContain(SECRET)
    // Without a JSON format request the failure is stderr-only, still redacted.
    const textOnly = await runCaptured([`--${SECRET}`], ENV)
    expect(textOnly.code).toBe(2)
    expect(textOnly.err).toContain('[redacted]')
    expect(textOnly.err).not.toContain(SECRET)
  })

  it('redacts an unknown command carrying a secret', async () => {
    const result = await runCaptured([SECRET], ENV)
    expect(result.code).toBe(2)
    expect(result.err).toContain('unknown command')
    expect(result.err).toContain('[redacted]')
    expect(result.err).not.toContain(SECRET)
  })

  it('redacts a setup --only profile carrying a secret', async () => {
    const result = await runCaptured(['setup', '--only', SECRET], ENV)
    expect(result.code).toBe(2)
    expect(result.err).toContain('unknown --only profile')
    expect(result.err).toContain('[redacted]')
    expect(result.err).not.toContain(SECRET)
  })

  it('redacts a secret configured in the resolved profile env after resolveProfile', async () => {
    // A `[profiles.*.env]` secret lives only in config.toml, not in process.env: it joins
    // the redaction list once `resolveProfile` succeeds, before the exec validation runs.
    const root = mkdtempSync(join(tmpdir(), 'dsh-tui-cli-env-'))
    const xdg = join(root, 'xdg')
    mkdirSync(join(xdg, 'dsh-tui'), { recursive: true })
    const profileSecret = 'TARGETSECRET9876543210'
    writeFileSync(
      join(xdg, 'dsh-tui', 'config.toml'),
      `[profiles.secret-profile]\ndshProfile = "dsh-tui"\nenv = { TARGET_API_KEY = "${profileSecret}" }\n`,
    )
    const result = await runCaptured(
      ['-p', 'secret-profile', 'exec', '--json', '--timeout', profileSecret, 'hi'],
      { XDG_CONFIG_HOME: xdg },
    )
    expect(result.code).toBe(2)
    expect(result.err).toContain('[redacted]')
    expect(result.err).not.toContain(profileSecret)
    expect(result.out).toContain('[redacted]')
    expect(result.out).not.toContain(profileSecret)
    const record = JSON.parse(result.out.trim()) as { message: string; code: string }
    expect(record.code).toBe('usage')
    expect(record.message).not.toContain(profileSecret)
  })
})

describe('dst exec argument parsing', () => {
  it('parses the exec option table: repeatable --image, --prompt-file, --timeout, --permission and the exec booleans', () => {
    const parsed = parseCliArgs([
      'exec', '--image', 'a.png', '--image', 'b.jpg', '--prompt-file', 'p.txt', '--timeout', '2m',
      '--permission', 'read-only', '--yes', '--allow-denied', '--allow-truncated', '--verbose',
      '--show-thinking', '--print-session-id', '-c',
    ])
    expect(parsed.positionals).toEqual(['exec'])
    expect(parsed.values.image).toEqual(['a.png', 'b.jpg'])
    expect(parsed.values['prompt-file']).toBe('p.txt')
    expect(parsed.values.timeout).toBe('2m')
    expect(parsed.values.permission).toBe('read-only')
    expect(parsed.values.yes).toBe(true)
    expect(parsed.values['allow-denied']).toBe(true)
    expect(parsed.values['allow-truncated']).toBe(true)
    expect(parsed.values.verbose).toBe(true)
    expect(parsed.values['show-thinking']).toBe(true)
    expect(parsed.values['print-session-id']).toBe(true)
    expect(parsed.values.continue).toBe(true)
  })

  it('keeps exec prompt words whole: a flag-shaped word after the prompt is prompt text', () => {
    // The prompt region starts at the first non-flag word; from there only KNOWN flags are
    // still parsed (`--verbose`, `--yes`), while unknown words — and even `--resume`, which
    // extractResume already stopped scanning for — stay prompt text.
    const parsed = parseCliArgs(['exec', 'explain', 'the', '--resume', 'flag', '--verbose'])
    expect(parsed.positionals).toEqual(['exec', 'explain', 'the', '--resume', 'flag'])
    expect(parsed.values.verbose).toBe(true)
    expect(parsed.resume.resumeId).toBeUndefined()
  })

  it('extracts --resume <id> before the exec prompt and stops scanning at the prompt', () => {
    expect(extractResume(['exec', '--resume', 'abc123', 'hello']))
      .toEqual({ args: ['exec', 'hello'], resumeId: 'abc123', resumePicker: false })
    expect(extractResume(['exec', 'hello', '--resume', 'abc123']))
      .toEqual({ args: ['exec', 'hello', '--resume', 'abc123'], resumePicker: false })
    // The `-` stdin marker starts the prompt region too.
    expect(extractResume(['exec', '-', '--resume', 'abc123']))
      .toEqual({ args: ['exec', '-', '--resume', 'abc123'], resumePicker: false })
    // A bare `--resume` is still the picker request (exec turns that into exit 2).
    expect(extractResume(['exec', '--resume'])).toEqual({ args: ['exec'], resumePicker: true })
  })

  it('parses the native structured-output flags: --output-json, --output-schema and --output-lark', () => {
    const parsed = parseCliArgs([
      'exec', '--output-json', '--output-schema', 'schema.json', '--output-lark', 'answer.lark', 'hello',
    ])
    expect(parsed.positionals).toEqual(['exec', 'hello'])
    expect(parsed.values['output-json']).toBe(true)
    expect(parsed.values['output-schema']).toBe('schema.json')
    expect(parsed.values['output-lark']).toBe('answer.lark')
    // `-` is a value for `--output-schema` (read the schema from stdin), and the prompt word
    // after it stays positional.
    const stdinSchema = parseCliArgs(['exec', '--output-schema', '-', 'hello'])
    expect(stdinSchema.positionals).toEqual(['exec', 'hello'])
    expect(stdinSchema.values['output-schema']).toBe('-')
    // Known flags stay flags even after the prompt words (`exec` keeps them parsed like
    // `--verbose`/`--yes`), while an unknown flag-shaped word stays prompt text.
    const afterPrompt = parseCliArgs(['exec', 'explain', 'the', '--output-json', '--not-a-flag'])
    expect(afterPrompt.positionals).toEqual(['exec', 'explain', 'the', '--not-a-flag'])
    expect(afterPrompt.values['output-json']).toBe(true)
    // `--output-schema` after the prompt keeps its value attached like any VALUE_FLAG.
    const schemaAfterPrompt = parseCliArgs(['exec', 'explain', '--output-schema', 's.json'])
    expect(schemaAfterPrompt.positionals).toEqual(['exec', 'explain'])
    expect(schemaAfterPrompt.values['output-schema']).toBe('s.json')
    // Defaults: no structured-output flag selected.
    const bare = parseCliArgs(['exec', 'hello'])
    expect(bare.values['output-json']).toBe(false)
    expect(bare.values['output-schema']).toBeUndefined()
    expect(bare.values['output-lark']).toBeUndefined()
  })
})

/** Run `main` with console.log/error captured into strings. */
async function runCli(argv: string[]): Promise<{ code: number; out: string; err: string }> {
  const log = vi.spyOn(console, 'log').mockImplementation(() => {})
  const error = vi.spyOn(console, 'error').mockImplementation(() => {})
  const chunks: string[] = []
  const write = vi.spyOn(process.stdout, 'write').mockImplementation(((chunk: string | Uint8Array) => {
    chunks.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'))
    return true
  }) as unknown as typeof process.stdout.write)
  try {
    const code = await main(argv)
    return {
      code,
      out: [...log.mock.calls.flat().map(String), ...chunks].join('\n'),
      err: error.mock.calls.flat().join('\n'),
    }
  } finally {
    write.mockRestore()
    log.mockRestore()
    error.mockRestore()
  }
}

describe('--worktree-ref CLI wiring (Piece #7)', () => {
  function git(cwd: string, ...args: string[]): string {
    return execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-C', cwd, ...args], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim()
  }

  it('rejects --worktree-ref without -w/--worktree and rejects invalid refs before git', async () => {
    const noWorktree = await runCli(['--worktree-ref', 'main'])
    expect(noWorktree.code).toBe(2)
    expect(noWorktree.err).toContain('--worktree-ref requires -w/--worktree')
    const probeNoWorktree = await runCli(['probe', '--worktree-ref', 'main'])
    expect(probeNoWorktree.code).toBe(2)
    expect(probeNoWorktree.err).toContain('--worktree-ref requires -w/--worktree')

    for (const [argv, pattern] of [
      [['-w', 'ci', '--worktree-ref='], /worktree ref must not be empty/],
      [['-w', 'ci', '--worktree-ref=--evil'], /invalid worktree ref .*must not start with "-"/],
      [['-w', 'ci', '--worktree-ref=-bad'], /invalid worktree ref .*must not start with "-"/],
      [['-w', 'ci', '--worktree-ref=bad\0ref'], /NUL byte is not allowed/],
    ] as Array<[string[], RegExp]>) {
      const result = await runCli(argv)
      expect(result.code, argv.join(' ')).toBe(2)
      expect(result.err, argv.join(' ')).toMatch(pattern)
    }
    const unsupported = await runCli(['setup', '-w', 'ci', '--worktree-ref', 'main'])
    expect(unsupported.code).toBe(2)
    expect(unsupported.err).toContain('supported only for the interactive UI')
  })

  it('creates a worktree off a real branch ref through the CLI and ignores the ref on reuse', async () => {
    const root = mkdtempSync(join(tmpdir(), 'dsh-tui-cli-wtref-'))
    const keys = ['HOME', 'XDG_CONFIG_HOME', 'XDG_STATE_HOME', 'DSH_HOME', 'DSH_TUI_PROFILE'] as const
    const saved = keys.map(key => [key, process.env[key]] as const)
    try {
      process.env.HOME = root
      process.env.XDG_CONFIG_HOME = join(root, 'config')
      process.env.XDG_STATE_HOME = join(root, 'state')
      process.env.DSH_HOME = join(root, 'dsh')
      delete process.env.DSH_TUI_PROFILE
      const repo = join(root, 'repo')
      mkdirSync(repo, { recursive: true })
      git(repo, 'init', '-q', '-b', 'main')
      writeFileSync(join(repo, 'README.md'), 'initial\n')
      git(repo, 'add', 'README.md')
      git(repo, 'commit', '-q', '-m', 'initial')
      git(repo, 'checkout', '-q', '-b', 'feature')
      writeFileSync(join(repo, 'feature.txt'), 'feature\n')
      git(repo, 'add', 'feature.txt')
      git(repo, 'commit', '-q', '-m', 'feature')
      const featureSha = git(repo, 'rev-parse', 'HEAD')
      git(repo, 'checkout', '-q', 'main')
      const mainSha = git(repo, 'rev-parse', 'main')
      expect(featureSha).not.toBe(mainSha)

      probeCapture.calls.length = 0
      const first = await runCli(['probe', '--repo', repo, '-w', 'ci', '--worktree-ref', 'feature', '--json'])
      expect(first.code).toBe(0)
      const expected = join(root, 'state', 'dsh-tui', 'worktrees', 'repo', 'ci')
      expect(existsSync(expected)).toBe(true)
      expect(realpathSync(probeCapture.calls.at(-1)!.profile.cwd)).toBe(realpathSync(expected))
      expect(git(expected, 'rev-parse', 'HEAD')).toBe(featureSha)
      expect(git(expected, 'branch', '--show-current')).toBe('dst/ci')

      // Local work on the worktree branch survives a reuse that passes a different ref.
      writeFileSync(join(expected, 'local.txt'), 'local\n')
      git(expected, 'add', 'local.txt')
      git(expected, 'commit', '-q', '-m', 'local')
      const localSha = git(expected, 'rev-parse', 'HEAD')
      probeCapture.calls.length = 0
      const second = await runCli(['probe', '--repo', repo, '-w', 'ci', '--worktree-ref', 'main'])
      expect(second.code).toBe(0)
      expect(realpathSync(probeCapture.calls.at(-1)!.profile.cwd)).toBe(realpathSync(expected))
      expect(git(expected, 'rev-parse', 'HEAD')).toBe(localSha)
      expect(git(expected, 'rev-parse', 'HEAD')).not.toBe(mainSha)
    } finally {
      for (const [key, value] of saved) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('creates worktrees off a real tag or commit ref through the CLI', async () => {
    const root = mkdtempSync(join(tmpdir(), 'dsh-tui-cli-wtrefs-'))
    const keys = ['HOME', 'XDG_CONFIG_HOME', 'XDG_STATE_HOME', 'DSH_HOME', 'DSH_TUI_PROFILE'] as const
    const saved = keys.map(key => [key, process.env[key]] as const)
    try {
      process.env.HOME = root
      process.env.XDG_CONFIG_HOME = join(root, 'config')
      process.env.XDG_STATE_HOME = join(root, 'state')
      process.env.DSH_HOME = join(root, 'dsh')
      delete process.env.DSH_TUI_PROFILE
      const repo = join(root, 'repo')
      mkdirSync(repo, { recursive: true })
      git(repo, 'init', '-q', '-b', 'main')
      writeFileSync(join(repo, 'README.md'), 'initial\n')
      git(repo, 'add', 'README.md')
      git(repo, 'commit', '-q', '-m', 'initial')
      writeFileSync(join(repo, 'second.txt'), 'second\n')
      git(repo, 'add', 'second.txt')
      git(repo, 'commit', '-q', '-m', 'second')
      const secondSha = git(repo, 'rev-parse', 'HEAD')
      git(repo, 'tag', 'v-second', secondSha)
      git(repo, 'checkout', '-q', '-b', 'feature')
      writeFileSync(join(repo, 'feature.txt'), 'feature\n')
      git(repo, 'add', 'feature.txt')
      git(repo, 'commit', '-q', '-m', 'feature')
      const featureSha = git(repo, 'rev-parse', 'HEAD')
      git(repo, 'checkout', '-q', 'main')

      for (const [name, ref, expectedSha] of [
        ['from-tag', 'v-second', secondSha],
        ['from-commit', secondSha.slice(0, 12), secondSha],
        ['from-feature', 'feature', featureSha],
      ] as const) {
        probeCapture.calls.length = 0
        const result = await runCli(['probe', '--repo', repo, '-w', name, '--worktree-ref', ref])
        expect(result.code, `${name} ${ref}`).toBe(0)
        const tree = join(root, 'state', 'dsh-tui', 'worktrees', 'repo', name)
        expect(git(tree, 'rev-parse', 'HEAD'), `${name} ${ref}`).toBe(expectedSha)
        expect(git(tree, 'branch', '--show-current'), `${name} ${ref}`).toBe(`dst/${name}`)
      }
    } finally {
      for (const [key, value] of saved) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
      rmSync(root, { recursive: true, force: true })
    }
  })
})

describe('interactive initial prompt (Piece #7)', () => {
  it('resolves -i/--initial-prompt and positional tui prompts, rejecting conflicts and blanks', () => {
    expect(resolveInitialPrompt('tui', parseCliArgs(['tui', 'fix', 'the', 'failing', 'tests']).positionals, undefined))
      .toBe('fix the failing tests')
    expect(resolveInitialPrompt('tui', parseCliArgs(['tui', '--', 'fix', 'the failing tests']).positionals, undefined))
      .toBe('fix the failing tests')
    expect(resolveInitialPrompt('tui', [], 'continue the refactor')).toBe('continue the refactor')
    expect(parseCliArgs(['-i', 'hello', '--resume', 'abc']).values['initial-prompt']).toBe('hello')
    expect(parseCliArgs(['--initial-prompt', 'hello', '--resume', 'abc']).resume.resumeId).toBe('abc')
    expect(() => resolveInitialPrompt('tui', ['tui', 'positional'], 'flag prompt'))
      .toThrow(/choose either -i\/--initial-prompt/)
    expect(() => resolveInitialPrompt('exec', ['exec'], 'flag prompt'))
      .toThrow(/supported only for the interactive UI/)
    expect(() => resolveInitialPrompt('tui', ['tui'], '   ')).toThrow(/needs a non-empty prompt/)
    expect(() => resolveInitialPrompt('tui', ['tui', '   '], undefined)).toThrow(/needs a non-empty prompt/)
  })

  it('rejects -i/--initial-prompt on every non-TUI subcommand with exit 2', async () => {
    for (const argv of [
      ['exec', '-i', 'hi'],
      ['exec', '--json', '-i', 'hi'],
      ['probe', '--initial-prompt', 'hi'],
      ['raw', '-i', 'hi'],
      ['setup', '-i', 'hi'],
      ['update', '-i', 'hi'],
      ['doctor', '-i', 'hi'],
      ['completions', '-i', 'hi'],
    ]) {
      const result = await runCli(argv)
      expect(result.code, argv.join(' ')).toBe(2)
      expect(result.err, argv.join(' ')).toContain('-i/--initial-prompt is supported only for the interactive UI')
    }
  })

  it('keeps bare unknown subcommands rejected while accepting tui prompts and rejecting the both form', async () => {
    const typo = await runCli(['tpo'])
    expect(typo.code).toBe(2)
    expect(typo.err).toContain('unknown command "tpo"')

    // A valid initial prompt reaches the TTY check (exit 2 in a non-TTY test environment)
    // instead of being rejected as an unknown command.
    const positional = await runCli(['tui', '--', 'fix', 'the failing tests'])
    expect(positional.code).toBe(2)
    expect(positional.err).toContain('needs a TTY')
    expect(positional.err).not.toContain('unknown command')
    const words = await runCli(['tui', 'fix', 'the', 'failing', 'tests'])
    expect(words.code).toBe(2)
    expect(words.err).toContain('needs a TTY')
    expect(words.err).not.toContain('unknown command')

    const both = await runCli(['tui', '-i', 'flag', 'positional'])
    expect(both.code).toBe(2)
    expect(both.err).toContain('choose either -i/--initial-prompt')
    const bothReversed = await runCli(['-i', 'flag', 'tui', 'positional'])
    expect(bothReversed.code).toBe(2)
    expect(bothReversed.err).toContain('choose either -i/--initial-prompt')
  })

  it('rejects bare --resume combined with -i or a positional tui prompt with exit 2', async () => {
    const message = '-i/--initial-prompt cannot be combined with bare --resume; pass --resume <id-or-title> -i <prompt>'
    for (const argv of [
      ['--resume', '-i', 'continue'],
      ['tui', '--resume', '--', 'prompt'],
      ['--resume', 'tui', 'prompt'],
      ['tui', 'prompt', '--resume'],
    ]) {
      const result = await runCli(argv)
      expect(result.code, argv.join(' ')).toBe(2)
      expect(result.err, argv.join(' ')).toContain(message)
      expect(result.err, argv.join(' ')).not.toContain('needs a TTY')
    }
    // A direct resume id with an initial prompt is still allowed and reaches the TTY check.
    const direct = await runCli(['--resume', 'abc123', '-i', 'continue'])
    expect(direct.code).toBe(2)
    expect(direct.err).toContain('needs a TTY')
    const directTui = await runCli(['tui', '--resume', 'abc123'])
    expect(directTui.code).toBe(2)
    expect(directTui.err).toContain('needs a TTY')
    expect(directTui.err).not.toContain('cannot be combined with bare --resume')
  })
})

describe('CLI ergonomics aliases (Piece #7)', () => {
  it('accepts -m/--model, -e/--effort and --fullscreen, rejecting --inline with --fullscreen', async () => {
    const parsed = parseCliArgs(['-m', 'fast', '-e', 'high', '--fullscreen', 'probe'])
    expect(parsed.values).toMatchObject({ model: 'fast', effort: 'high', fullscreen: true })
    expect(parsed.positionals).toEqual(['probe'])
    // Short value flags before an exec prompt keep their values attached.
    const exec = parseCliArgs(['exec', '-m', 'fast', '-e', 'high', 'fix', 'it'])
    expect(exec.positionals).toEqual(['exec', 'fix', 'it'])
    expect(exec.values).toMatchObject({ model: 'fast', effort: 'high' })

    const conflict = await runCli(['--inline', '--fullscreen'])
    expect(conflict.code).toBe(2)
    expect(conflict.err).toContain('choose either --inline or --fullscreen')
  })
})

describe('dst completions CLI (Piece #7)', () => {
  async function runCompletionsCli(argv: string[]): Promise<{ code: number; out: string; err: string }> {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    const chunks: string[] = []
    const write = vi.spyOn(process.stdout, 'write').mockImplementation(((chunk: string | Uint8Array) => {
      chunks.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'))
      return true
    }) as unknown as typeof process.stdout.write)
    try {
      const code = await main(argv)
      return { code, out: chunks.join(''), err: error.mock.calls.flat().join('\n') }
    } finally {
      write.mockRestore()
      error.mockRestore()
    }
  }

  it('emits the bash, zsh and fish scripts for dst completions <shell>', async () => {
    for (const shell of ['bash', 'zsh', 'fish'] as const) {
      const result = await runCompletionsCli(['completions', shell])
      expect(result.code, shell).toBe(0)
      expect(result.out, shell).toBe(completionScript(shell))
      expect(result.err, shell).toBe('')
    }
    const upper = await runCompletionsCli(['completions', 'BASH'])
    expect(upper.code).toBe(0)
    expect(upper.out).toBe(completionScript('bash'))
  })

  it('exits 2 with usage on a missing, unsupported or extra shell argument', async () => {
    const missing = await runCompletionsCli(['completions'])
    expect(missing.code).toBe(2)
    expect(missing.err).toContain('completions needs a shell')
    expect(missing.err).toContain('Usage: dst completions <bash|zsh|fish>')
    const unsupported = await runCompletionsCli(['completions', 'powershell'])
    expect(unsupported.code).toBe(2)
    expect(unsupported.err).toContain('unsupported shell')
    expect(unsupported.err).toContain('Usage: dst completions <bash|zsh|fish>')
    const extra = await runCompletionsCli(['completions', 'bash', 'zsh'])
    expect(extra.code).toBe(2)
    expect(extra.err).toContain('completions takes one shell')
  })

  it('documents completions and the ergonomics flags in --help', async () => {
    const help = await runCli(['--help'])
    expect(help.code).toBe(0)
    for (const needle of [
      'dst completions <bash|zsh|fish>',
      'dst [dir]',
      'dst tui [--] <prompt...>',
      '-i, --initial-prompt <prompt>',
      '--worktree-ref <ref>',
      '-m, --model <name>',
      '-e, --effort <name>',
      '--fullscreen',
    ]) {
      expect(help.out, needle).toContain(needle)
    }
  })
})
