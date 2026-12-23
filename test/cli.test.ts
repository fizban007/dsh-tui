import { describe, expect, it, vi } from 'vitest'
import { extractResume, main } from '../src/cli.js'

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
})

describe('CLI help', () => {
  it('advertises -p/--profile and not --target', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    try {
      expect(await main(['--help'])).toBe(0)
      const help = log.mock.calls.flat().join('\n')
      expect(help).toContain('-p, --profile <name>')
      expect(help).not.toContain('--target')
    } finally {
      log.mockRestore()
    }
  })
})
