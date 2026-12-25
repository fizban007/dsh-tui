import { describe, expect, it, vi } from 'vitest'
import { configOverridesFromFlags, extractResume, main, parseCliArgs } from '../src/cli.js'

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
    expect(out).toContain('--rollback <rev>')
  })

  it('keeps a --rollback value attached to its flag and refuses a flag-like one (T07)', async () => {
    expect(parseCliArgs(['update', '--rollback', 'abc123def456']).values).toMatchObject({ rollback: 'abc123def456' })
    expect(extractResume(['update', '--rollback', 'abc123def456']))
      .toEqual({ args: ['update', '--rollback', 'abc123def456'], resumePicker: false })
    const joined = await run(['update', '--rollback=-bad'])
    expect(joined.code).toBe(2)
    expect(joined.err).toContain('must not start with "-"')
    const both = await run(['update', '--rollback', 'abc123', '--check'])
    expect(both.code).toBe(2)
    expect(both.err).toContain('choose either --check or --rollback')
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
      expect(help).not.toContain('--target')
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
