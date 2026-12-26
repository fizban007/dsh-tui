import { mkdtempSync, mkdirSync, realpathSync, writeFileSync } from 'node:fs'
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

const ENV_KEYS = ['HOME', 'XDG_CONFIG_HOME', 'DSH_HOME'] as const
let saved: Record<string, string | undefined> = {}
let home = ''

beforeEach(() => {
  saved = {}
  for (const key of ENV_KEYS) saved[key] = process.env[key]
  home = mkdtempSync(join(tmpdir(), 'dsh-tui-exec-wire-'))
  // A hermetic config home: only the built-in targets are visible.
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
    expect(options.target.cwd).toBe(realpathSync(work))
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
