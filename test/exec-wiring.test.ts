import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * What the stubbed `runExec` saw: `dst exec` resolves its prompt, images, timeout, permission
 * and directory flags in `main` and hands them to `runExec`. Stubbing `runExec` keeps the
 * test hermetic — no `dsh` child is spawned — while every helper and every exit-2 validation
 * stays the real implementation.
 */
const captured = vi.hoisted(() => ({ exec: [] as Array<Record<string, any>> }))

vi.mock('../src/commands/exec.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/commands/exec.js')>()
  return {
    ...actual,
    runExec: async (options: Record<string, any>) => {
      captured.exec.push(options)
      return 0
    },
  }
})

import { main } from '../src/cli.js'

const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d])

const ENV_KEYS = ['HOME', 'XDG_CONFIG_HOME', 'DSH_HOME', 'XDG_STATE_HOME'] as const
let saved: Record<string, string | undefined> = {}
let home = ''

beforeEach(() => {
  saved = {}
  for (const key of ENV_KEYS) saved[key] = process.env[key]
  home = mkdtempSync(join(tmpdir(), 'dsh-tui-exec-wire-'))
  // A hermetic config home: only the built-in profiles are visible.
  process.env.HOME = home
  process.env.XDG_CONFIG_HOME = join(home, '.config')
  process.env.DSH_HOME = join(home, '.dsh')
  captured.exec.length = 0
})

afterEach(() => {
  for (const key of ENV_KEYS) {
    const value = saved[key]
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
})

describe('dst exec CLI wiring', () => {
  it('forwards the resolved prompt, images, session flags and exec options to runExec', async () => {
    const work = join(home, 'work')
    const extra = join(home, 'extra')
    mkdirSync(work)
    mkdirSync(extra)
    const png = join(home, 'shot.png')
    writeFileSync(png, PNG_BYTES)
    const code = await main([
      'exec',
      '--repo', work,
      '--image', png,
      '--resume', 'abc123',
      '--permission', 'read-only',
      '--timeout', '30s',
      '--yes',
      '--verbose',
      '--show-thinking',
      '--print-session-id',
      '--allow-denied',
      '--allow-truncated',
      '--add-dir', extra,
      '--max-tokens', '1024',
      'fix', 'the', 'bug',
    ])
    expect(code).toBe(0)
    expect(captured.exec).toHaveLength(1)
    const options = captured.exec[0]!
    expect(options.prompt).toBe('fix the bug')
    expect(options.profile.cwd).toBe(realpathSync(work))
    expect(options.explicitCwd).toBe(true)
    expect(options.resumeId).toBe('abc123')
    expect(options.permission).toBe('read-only')
    expect(options.timeoutMs).toBe(30_000)
    expect(options.yes).toBe(true)
    expect(options.verbose).toBe(true)
    expect(options.showThinking).toBe(true)
    expect(options.printSessionId).toBe(true)
    expect(options.allowDenied).toBe(true)
    expect(options.allowTruncated).toBe(true)
    expect(options.additionalWritableRoots).toEqual([realpathSync(extra)])
    expect(options.maxTokens).toBe(1024)
    expect(options.images).toEqual([
      { type: 'image', data: PNG_BYTES.toString('base64'), mimeType: 'image/png', name: 'shot.png' },
    ])
  })

  it('keeps --yes and --allow-unsafe distinct and omits absent flags', async () => {
    const work = join(home, 'work')
    mkdirSync(work)
    const code = await main(['exec', '--repo', work, '--allow-unsafe', 'hello'])
    expect(code).toBe(0)
    const options = captured.exec.at(-1)!
    expect(options.prompt).toBe('hello')
    expect(options.yes).toBe(false)
    expect(options.configOverrides['flare-agent'].allowUnsafe).toBe(true)
    // Absent flags are omitted, not set to undefined.
    for (const key of ['images', 'resumeId', 'continueLatest', 'permission', 'timeoutMs', 'verbose', 'showThinking', 'printSessionId', 'allowDenied', 'allowTruncated']) {
      expect(key in options, key).toBe(false)
    }
  })

  it('forwards -c/--continue as continueLatest', async () => {
    const work = join(home, 'work')
    mkdirSync(work)
    const code = await main(['exec', '-c', '--repo', work, 'next prompt'])
    expect(code).toBe(0)
    const options = captured.exec.at(-1)!
    expect(options.continueLatest).toBe(true)
    expect(options.prompt).toBe('next prompt')
    expect('resumeId' in options).toBe(false)
    expect(options.explicitCwd).toBe(true)
  })

  it('marks explicitCwd only when --cwd or --repo was passed (H04)', async () => {
    const work = join(home, 'work')
    mkdirSync(work)
    const defaulted = await main(['exec', 'hello'])
    expect(defaulted).toBe(0)
    // No --cwd/--repo: the profile defaulted to process.cwd(), so a resumed session keeps its
    // own directory and reports it instead of being moved.
    expect('explicitCwd' in captured.exec.at(-1)!).toBe(false)

    const withCwd = await main(['exec', '--cwd', work, '--resume', 'abc123', 'hello'])
    expect(withCwd).toBe(0)
    expect(captured.exec.at(-1)!.explicitCwd).toBe(true)
    expect(captured.exec.at(-1)!.profile.cwd).toBe(realpathSync(work))
  })

  it('exits 2 on every invalid exec input before runExec is reached', async () => {
    const work = join(home, 'work')
    mkdirSync(work)
    const liar = join(home, 'liar.png')
    writeFileSync(liar, '<html>not an image</html>')
    const empty = join(home, 'empty.txt')
    writeFileSync(empty, '   \n')
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const cases: Array<[string[], RegExp]> = [
        [['exec', '--repo', work, '--timeout', 'zero', 'hello'], /--timeout needs a duration/],
        [['exec', '--repo', work, '--image', liar, 'hello'], /magic bytes did not match/],
        [['exec', '--repo', work, '--image', join(home, 'missing.png'), 'hello'], /--image/],
        [['exec', '--repo', work, '--prompt-file', join(home, 'nope.txt')], /--prompt-file/],
        [['exec', '--repo', work, '--prompt-file', empty], /is empty/],
        [['exec', '--repo', work, '--prompt-file', empty, 'extra'], /either --prompt-file or positional/],
        [['exec', '--repo', work, '-c', '--resume', 'abc', 'hello'], /either -c\/--continue or --resume/],
        [['exec', '--repo', work, '--resume'], /exec --resume needs a session id/],
        [['exec', '--repo', work, '--permission', '', 'hello'], /--permission needs a preset name/],
        [['exec', '--repo', work, '--cwd', work, 'hello'], /choose either --cwd or --repo/],
        [['exec', '--repo', work, '--add-dir', join(home, 'missing-dir'), 'hello'], /does not exist or is not a directory/],
        [['exec', '--repo', work, '--max-tokens', '0', 'hello'], /--max-tokens needs a positive integer/],
      ]
      for (const [argv, pattern] of cases) {
        error.mockClear()
        const code = await main(argv)
        expect(code, argv.join(' ')).toBe(2)
        const printed = error.mock.calls.flat().map(String).join('\n')
        expect(printed, argv.join(' ')).toMatch(pattern)
      }
      expect(captured.exec).toHaveLength(0)
    } finally {
      error.mockRestore()
    }
  })

  it('lists dst exec in --help', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    try {
      expect(await main(['--help'])).toBe(0)
      const usage = log.mock.calls.flat().map(String).join('\n')
      expect(usage).toContain('dst exec [options] [prompt...]')
      expect(usage).toContain('--prompt-file <path>')
      expect(usage).toContain('--allow-denied')
      expect(usage).toContain('--timeout <duration>')
    } finally {
      log.mockRestore()
    }
  })
})

describe('dst exec --output-format CLI wiring (Wave 4B)', () => {
  /** Capture stdout writes for the structured-output assertions. */
  function captureStdout(): { out: () => string; restore: () => void } {
    const chunks: string[] = []
    const spy = vi.spyOn(process.stdout, 'write').mockImplementation(((chunk: string | Uint8Array) => {
      chunks.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'))
      return true
    }) as unknown as typeof process.stdout.write)
    return { out: () => chunks.join(''), restore: () => { spy.mockRestore() } }
  }

  it('resolves --output-format, the --json alias and --include-deltas into runExec options', async () => {
    const work = join(home, 'work')
    mkdirSync(work)
    const run = async (argv: string[]): Promise<Record<string, any>> => {
      captured.exec.length = 0
      expect(await main(argv)).toBe(0)
      return captured.exec.at(-1)!
    }
    expect((await run(['exec', '--repo', work, 'hello'])).outputFormat).toBe('text')
    expect((await run(['exec', '--repo', work, '--output-format', 'json', 'hello'])).outputFormat).toBe('json')
    expect((await run(['exec', '--repo', work, '--output-format', 'ndjson', 'hello'])).outputFormat).toBe('ndjson')
    const alias = await run(['exec', '--repo', work, '--json', 'hello'])
    expect(alias.outputFormat).toBe('ndjson')
    expect('includeDeltas' in alias).toBe(false)
    const both = await run(['exec', '--repo', work, '--json', '--include-deltas', 'hello'])
    expect(both.outputFormat).toBe('ndjson')
    expect(both.includeDeltas).toBe(true)
    const plain = await run(['exec', '--repo', work, '--include-deltas', '--output-format', 'ndjson', 'hello'])
    expect(plain.includeDeltas).toBe(true)
  })

  it('rejects conflicting or unknown formats with exit 2 and a structured error when JSON is on', async () => {
    const work = join(home, 'work')
    mkdirSync(work)
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    const stdout = captureStdout()
    try {
      const cases: Array<[string[], RegExp, boolean]> = [
        [['exec', '--repo', work, '--json', '--output-format', 'text', 'hello'], /--json selects ndjson output/, true],
        [['exec', '--repo', work, '--json', '--output-format', 'json', 'hello'], /--json selects ndjson output/, true],
        [['exec', '--repo', work, '--output-format', 'yaml', 'hello'], /--output-format needs text, json or ndjson/, false],
        [['exec', '--repo', work, '--include-deltas', 'hello'], /--include-deltas needs --output-format ndjson/, false],
        [['exec', '--repo', work, '--output-format', 'json', '--include-deltas', 'hello'], /--include-deltas needs --output-format ndjson/, true],
      ]
      for (const [argv, pattern, expectsJson] of cases) {
        error.mockClear()
        const before = stdout.out().length
        const code = await main(argv)
        expect(code, argv.join(' ')).toBe(2)
        const printed = error.mock.calls.flat().map(String).join('\n')
        expect(printed, argv.join(' ')).toMatch(pattern)
        const extra = stdout.out().slice(before)
        if (expectsJson) {
          const record = JSON.parse(extra.trim()) as Record<string, any>
          expect(record, argv.join(' ')).toMatchObject({ type: 'error', version: 1, code: 'usage', exitCode: 2 })
          expect(String(record.message), argv.join(' ')).toMatch(pattern)
        } else {
          expect(extra, argv.join(' ')).toBe('')
        }
      }
      expect(captured.exec).toHaveLength(0)
    } finally {
      stdout.restore()
      error.mockRestore()
    }
  })

  it('writes a structured error object on input failures when --json or --output-format json is selected', async () => {
    const work = join(home, 'work')
    mkdirSync(work)
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    const stdout = captureStdout()
    try {
      const cases: Array<[string[], RegExp]> = [
        [['exec', '--repo', work, '--json', '--prompt-file', join(home, 'nope.txt')], /--prompt-file/],
        [['exec', '--repo', work, '--json', '--timeout', 'zero', 'hello'], /--timeout needs a duration/],
        [['exec', '--repo', work, '--output-format', 'json', '--image', join(home, 'missing.png'), 'hello'], /--image/],
        [['exec', '--repo', work, '--json', '--add-dir', join(home, 'no-dir'), 'hello'], /does not exist or is not a directory/],
      ]
      for (const [argv, pattern] of cases) {
        error.mockClear()
        const before = stdout.out().length
        const code = await main(argv)
        expect(code, argv.join(' ')).toBe(2)
        const record = JSON.parse(stdout.out().slice(before).trim()) as Record<string, any>
        expect(record, argv.join(' ')).toMatchObject({ type: 'error', version: 1, code: 'usage', exitCode: 2 })
        expect(String(record.message), argv.join(' ')).toMatch(pattern)
      }
      // Text mode keeps stdout empty on a usage error.
      const textBefore = stdout.out().length
      expect(await main(['exec', '--repo', work, '--timeout', 'zero', 'hello'])).toBe(2)
      expect(stdout.out().slice(textBefore)).toBe('')
      expect(captured.exec).toHaveLength(0)
    } finally {
      stdout.restore()
      error.mockRestore()
    }
  })

  it('writes a structured error object when argv parsing fails on an exec --json call', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    const stdout = captureStdout()
    try {
      const code = await main(['exec', '--json', '--definitely-not-a-flag'])
      expect(code).toBe(2)
      const record = JSON.parse(stdout.out().trim()) as Record<string, any>
      expect(record).toMatchObject({ type: 'error', version: 1, code: 'usage', exitCode: 2 })
      expect(String(record.message)).toMatch(/--definitely-not-a-flag|Unknown option/i)
    } finally {
      stdout.restore()
      error.mockRestore()
    }
  })

  it('does not write an exec-shaped JSON error when another command merely mentions exec (L1)', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    const stdout = captureStdout()
    try {
      // The first positional is `raw`: the word `exec` in its prompt is not the subcommand.
      const code = await main(['raw', '--json', '--definitely-not-a-flag', 'explain', 'exec'])
      expect(code).toBe(2)
      expect(stdout.out()).toBe('')
      expect(error.mock.calls.flat().map(String).join('\n')).toMatch(/--definitely-not-a-flag|Unknown option/i)
      // A value-taking flag before the subcommand is skipped, not read as the subcommand.
      const second = await main(['--repo', 'exec', 'raw', '--json', '--definitely-not-a-flag', 'explain'])
      expect(second).toBe(2)
      expect(stdout.out()).toBe('')
    } finally {
      stdout.restore()
      error.mockRestore()
    }
  })

  it('documents the output formats in --help', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    try {
      expect(await main(['--help'])).toBe(0)
      const usage = log.mock.calls.flat().map(String).join('\n')
      expect(usage).toContain('--output-format <text|json|ndjson>')
      expect(usage).toContain('--include-deltas')
      expect(usage).toContain('alias for --output-format ndjson')
    } finally {
      log.mockRestore()
    }
  })
})

describe('dst exec native structured output CLI wiring (Wave 4B)', () => {
  function captureStdout(): { out: () => string; restore: () => void } {
    const chunks: string[] = []
    const spy = vi.spyOn(process.stdout, 'write').mockImplementation(((chunk: string | Uint8Array) => {
      chunks.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'))
      return true
    }) as unknown as typeof process.stdout.write)
    return { out: () => chunks.join(''), restore: () => { spy.mockRestore() } }
  }

  it('forwards --output-json, --output-schema and --output-lark as the resolved answerFormat', async () => {
    const work = join(home, 'work')
    mkdirSync(work)
    const schemaPath = join(home, 'schema.json')
    writeFileSync(schemaPath, '{"type":"object","properties":{"answer":{"type":"string"}}}\n')
    const larkPath = join(home, 'answer.lark')
    writeFileSync(larkPath, 'start: /[a-z]+/\n')
    const run = async (argv: string[]): Promise<Record<string, any>> => {
      captured.exec.length = 0
      expect(await main(argv)).toBe(0)
      return captured.exec.at(-1)!
    }

    // None of the flags: no answerFormat key at all.
    const plain = await run(['exec', '--repo', work, 'hello'])
    expect('answerFormat' in plain).toBe(false)

    const json = await run(['exec', '--repo', work, '--output-json', 'hello'])
    expect(json.answerFormat).toEqual({ kind: 'json_object' })

    const schema = await run(['exec', '--repo', work, '--output-schema', schemaPath, 'hello'])
    expect(schema.answerFormat).toEqual({
      kind: 'json_schema',
      schema: '{"type":"object","properties":{"answer":{"type":"string"}}}',
    })

    const lark = await run(['exec', '--repo', work, '--output-lark', larkPath, 'hello'])
    expect(lark.answerFormat).toEqual({ kind: 'lark', grammar: 'start: /[a-z]+/\n' })
  })

  it('rejects invalid structured-output flags with exit 2 before runExec, with a JSON error when structured stdout is on', async () => {
    const work = join(home, 'work')
    mkdirSync(work)
    const schemaPath = join(home, 'schema.json')
    writeFileSync(schemaPath, '{"type":"object"}')
    const badJson = join(home, 'bad.json')
    writeFileSync(badJson, '{not json')
    const arraySchema = join(home, 'array.json')
    writeFileSync(arraySchema, '[1,2]')
    const blank = join(home, 'blank.json')
    writeFileSync(blank, '  \n')
    const larkPath = join(home, 'answer.lark')
    writeFileSync(larkPath, 'start: "x"\n')
    const huge = join(home, 'huge.json')
    writeFileSync(huge, '{"type":"object"}')
    // Just over the 256 KiB cap.
    writeFileSync(huge, `{"pad":"${'x'.repeat(262_144)}"}`)
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    const stdout = captureStdout()
    try {
      const cases: Array<[string[], RegExp]> = [
        [['exec', '--repo', work, '--output-json', '--output-schema', schemaPath, 'hello'], /choose only one of --output-json/],
        [['exec', '--repo', work, '--output-json', '--output-lark', larkPath, 'hello'], /choose only one of --output-json/],
        [['exec', '--repo', work, '--output-schema', schemaPath, '--output-lark', larkPath, 'hello'], /choose only one of --output-json/],
        // `--output-schema -` beside a stdin prompt (`-`, or piped stdin with no words).
        [['exec', '--repo', work, '--output-schema', '-', '-'], /--output-schema - reads stdin/],
        [['exec', '--repo', work, '--output-schema', badJson, 'hello'], /--output-schema must be valid JSON/],
        [['exec', '--repo', work, '--output-schema', arraySchema, 'hello'], /--output-schema must be a JSON object/],
        [['exec', '--repo', work, '--output-schema', blank, 'hello'], /--output-schema .* is empty/],
        [['exec', '--repo', work, '--output-schema', join(home, 'missing.json'), 'hello'], /--output-schema/],
        [['exec', '--repo', work, '--output-schema', huge, 'hello'], /--output-schema .* is \d+ bytes \(limit 262144\)/],
        [['exec', '--repo', work, '--output-lark', join(home, 'missing.lark'), 'hello'], /--output-lark/],
        [['exec', '--repo', work, '--output-lark', blank, 'hello'], /--output-lark .* is empty/],
      ]
      for (const [argv, pattern] of cases) {
        error.mockClear()
        const before = stdout.out().length
        const code = await main(argv)
        expect(code, argv.join(' ')).toBe(2)
        const printed = error.mock.calls.flat().map(String).join('\n')
        expect(printed, argv.join(' ')).toMatch(pattern)
        // Text mode keeps stdout empty on a usage error.
        expect(stdout.out().slice(before), argv.join(' ')).toBe('')
      }
      // With `--json` (ndjson) selected the same usage errors still emit a structured error.
      for (const [argv, pattern] of [
        [['exec', '--repo', work, '--json', '--output-json', '--output-schema', schemaPath, 'hello'], /choose only one of/],
        [['exec', '--repo', work, '--json', '--output-schema', badJson, 'hello'], /--output-schema must be valid JSON/],
      ] as Array<[string[], RegExp]>) {
        error.mockClear()
        const before = stdout.out().length
        const code = await main(argv)
        expect(code, argv.join(' ')).toBe(2)
        const record = JSON.parse(stdout.out().slice(before).trim()) as Record<string, any>
        expect(record, argv.join(' ')).toMatchObject({ type: 'error', version: 1, code: 'usage', exitCode: 2 })
        expect(String(record.message), argv.join(' ')).toMatch(pattern)
      }
      expect(captured.exec).toHaveLength(0)
    } finally {
      stdout.restore()
      error.mockRestore()
    }
  })

  it('documents the structured-output flags in --help', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    try {
      expect(await main(['--help'])).toBe(0)
      const usage = log.mock.calls.flat().map(String).join('\n')
      expect(usage).toContain('--output-json')
      expect(usage).toContain('--output-schema <path|->')
      expect(usage).toContain('--output-lark <path>')
    } finally {
      log.mockRestore()
    }
  })
})


describe('dst exec CI guardrails and worktree CLI wiring (Piece #10)', () => {
  function initRepoAt(dir: string): void {
    mkdirSync(dir, { recursive: true })
    const git = (...args: string[]): void => {
      execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-C', dir, ...args], {
        encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
      })
    }
    git('init', '-q', '-b', 'main')
    writeFileSync(join(dir, 'README.md'), 'initial\n')
    git('add', 'README.md')
    git('commit', '-q', '-m', 'initial')
  }

  it('forwards --max-turns and normalized --tools/--disallowed-tools to runExec', async () => {
    const work = join(home, 'work')
    mkdirSync(work)
    const code = await main([
      'exec', '--repo', work,
      '--max-turns', '4',
      '--tools', 'read, write', '--tools', 'scout',
      '--disallowed-tools', 'modify,write',
      'hello',
    ])
    expect(code).toBe(0)
    const options = captured.exec.at(-1)!
    expect(options.prompt).toBe('hello')
    expect(options.maxTurns).toBe(4)
    expect(options.tools).toEqual(['read', 'write', 'scout'])
    expect(options.disallowedTools).toEqual(['modify', 'write'])
    expect(options.profile.cwd).toBe(realpathSync(work))
  })

  it('rejects bad --max-turns and tool-filter specs with exit 2 before runExec', async () => {
    const work = join(home, 'work')
    mkdirSync(work)
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const cases: Array<[string[], RegExp]> = [
        [['exec', '--repo', work, '--max-turns', '0', 'hello'], /--max-turns needs a positive integer/],
        [['exec', '--repo', work, '--max-turns=-1', 'hello'], /--max-turns needs a positive integer/],
        [['exec', '--repo', work, '--max-turns', '1.5', 'hello'], /--max-turns needs a positive integer/],
        [['exec', '--repo', work, '--max-turns', 'abc', 'hello'], /--max-turns needs a positive integer/],
        [['exec', '--repo', work, '--max-turns', 'hello'], /--max-turns needs a positive integer/],
        [['exec', '--repo', work, '--tools', '', 'hello'], /--tools contains an empty tool name/],
        [['exec', '--repo', work, '--tools', 'scout,', 'hello'], /--tools contains an empty tool name/],
        [['exec', '--repo', work, '--tools', 'scout,,audit', 'hello'], /--tools contains an empty tool name/],
        [['exec', '--repo', work, '--tools', 'bad tool', 'hello'], /--tools has an invalid tool name/],
        [['exec', '--repo', work, '--disallowed-tools', ',', 'hello'], /--disallowed-tools contains an empty tool name/],
        [['exec', '--repo', work, '--tools', 'scout', '--disallowed-tools', 'scout', 'hello'], /contradictory tool filter/],
        [['exec', '--repo', work, '--tools', 'scout,audit', '--disallowed-tools', 'scout,audit', 'hello'], /contradictory tool filter/],
      ]
      for (const [argv, pattern] of cases) {
        error.mockClear()
        captured.exec.length = 0
        const code = await main(argv)
        expect(code, argv.join(' ')).toBe(2)
        expect(error.mock.calls.flat().map(String).join('\n'), argv.join(' ')).toMatch(pattern)
        expect(captured.exec, argv.join(' ')).toHaveLength(0)
      }
    } finally {
      error.mockRestore()
    }
  })

  it('resolves -w/--worktree into the profile cwd, reports it to runExec, reuses it and keeps it', async () => {
    const repo = join(home, 'repo')
    const state = join(home, 'state')
    process.env.XDG_STATE_HOME = state
    initRepoAt(repo)
    const first = await main(['exec', '--repo', repo, '-w', 'ci', 'hello'])
    expect(first).toBe(0)
    const opts = captured.exec.at(-1)!
    const expected = join(state, 'dsh-tui', 'worktrees', 'repo', 'ci')
    expect(opts.worktree).toMatchObject({ name: 'ci', branch: 'dst/ci', reused: false })
    expect(realpathSync(opts.worktree.path)).toBe(realpathSync(expected))
    expect(realpathSync(opts.profile.cwd)).toBe(realpathSync(expected))
    expect(opts.explicitCwd).toBe(true)
    expect(existsSync(expected)).toBe(true)
    writeFileSync(join(expected, 'agent-edit.txt'), 'persisted\n')

    // Second invocation reuses the registered worktree; the edit survives.
    const second = await main(['exec', '--repo', repo, '--worktree', 'ci', 'again'])
    expect(second).toBe(0)
    const opts2 = captured.exec.at(-1)!
    expect(opts2.worktree).toMatchObject({ path: opts.worktree.path, branch: 'dst/ci', reused: true })
    expect(readFileSync(join(expected, 'agent-edit.txt'), 'utf8')).toBe('persisted\n')
    // The CLI never deletes the worktree after the run returns.
    expect(existsSync(expected)).toBe(true)
    const porcelain = execFileSync('git', ['-C', repo, 'worktree', 'list', '--porcelain'], { encoding: 'utf8' })
    expect(porcelain).toContain(expected)
  })

  it('generates a unique worktree slug for a bare -w and rejects non-git/invalid selections with exit 2', async () => {
    const repo = join(home, 'repo')
    const state = join(home, 'state')
    process.env.XDG_STATE_HOME = state
    initRepoAt(repo)
    const generated = await main(['exec', '--repo', repo, '-w', '--json', 'hello'])
    expect(generated).toBe(0)
    const opts = captured.exec.at(-1)!
    expect(opts.worktree.name).toMatch(/^wt-\d{8}-\d{6}-[0-9a-f]{4}$/)
    expect(opts.worktree.branch).toBe(`dst/${opts.worktree.name}`)
    expect(opts.worktree.reused).toBe(false)
    expect(existsSync(opts.worktree.path)).toBe(true)

    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const plain = join(home, 'plain')
      mkdirSync(plain)
      captured.exec.length = 0
      expect(await main(['exec', '--repo', plain, '-w', 'ci', 'hello'])).toBe(2)
      expect(error.mock.calls.flat().map(String).join('\n')).toMatch(/not inside a git work tree/)
      error.mockClear()
      expect(await main(['exec', '--repo', repo, '-w', 'bad/name', 'hello'])).toBe(2)
      expect(error.mock.calls.flat().map(String).join('\n')).toMatch(/invalid worktree name/)
      error.mockClear()
      expect(await main(['setup', '-w', 'ci'])).toBe(2)
      expect(error.mock.calls.flat().map(String).join('\n')).toMatch(/supported only for the interactive UI/)
      expect(captured.exec).toHaveLength(0)
    } finally {
      error.mockRestore()
    }
  })

  it('documents --max-turns, --tools, --disallowed-tools and -w in --help', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    try {
      expect(await main(['--help'])).toBe(0)
      const usage = log.mock.calls.flat().map(String).join('\n')
      expect(usage).toContain('--max-turns <n>')
      expect(usage).toContain('--tools <list>')
      expect(usage).toContain('--disallowed-tools <list>')
      expect(usage).toContain('-w, --worktree [name]')
      expect(usage).toContain('status max_turns')
    } finally {
      log.mockRestore()
    }
  })
})
