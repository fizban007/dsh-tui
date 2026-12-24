import { describe, expect, it, vi } from 'vitest'
import { configOverridesFromFlags, extractResume, main } from '../src/cli.js'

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

describe('config override flags', () => {
  it('maps each flag onto its profile row config', () => {
    expect(configOverridesFromFlags({ 'allow-unsafe': true })).toEqual({ 'flare-agent': { allowUnsafe: true } })
    expect(configOverridesFromFlags({ 'no-agents-md': true })).toEqual({ 'flare-agent': { loadAgentsMd: false } })
    expect(configOverridesFromFlags({ 'progress-updates': true })).toEqual({ 'flare-agent': { progressUpdates: true } })
    expect(configOverridesFromFlags({ url: 'http://host:8001' })).toEqual({ 'llm-flare': { baseURL: 'http://host:8001' } })
  })
  it('combines flags into one bag, trimming the url', () => {
    expect(configOverridesFromFlags({ 'allow-unsafe': true, 'no-agents-md': true, 'progress-updates': true, url: ' http://host:8001 ' }))
      .toEqual({ 'flare-agent': { allowUnsafe: true, loadAgentsMd: false, progressUpdates: true }, 'llm-flare': { baseURL: 'http://host:8001' } })
  })
  it('yields undefined when nothing was asked for', () => {
    expect(configOverridesFromFlags({})).toBeUndefined()
    expect(configOverridesFromFlags({ 'allow-unsafe': false, 'no-agents-md': false, 'progress-updates': false })).toBeUndefined()
    expect(configOverridesFromFlags({ url: '   ' })).toBeUndefined()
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
      for (const flag of ['--allow-unsafe', '--no-agents-md', '--progress-updates', '--url <url>']) {
        expect(help).toContain(flag)
      }
    } finally {
      log.mockRestore()
    }
  })
})
