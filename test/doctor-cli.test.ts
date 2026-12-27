import { describe, expect, it, vi } from 'vitest'

const captured = vi.hoisted(() => ({ doctor: [] as Array<Record<string, unknown>> }))

vi.mock('../src/commands/doctor.js', () => ({
  runDoctor: async (options: Record<string, unknown>) => {
    captured.doctor.push(options)
    return 0
  },
}))

import { main } from '../src/cli.js'

describe('dst doctor CLI wiring', () => {
  it('forwards --json and --dsh-home without resolving a profile or needing a TTY', async () => {
    captured.doctor.length = 0
    const code = await main(['doctor', '--json', '--dsh-home', '~/custom-dsh'])
    expect(code).toBe(0)
    expect(captured.doctor).toEqual([{ json: true, dshHome: '~/custom-dsh' }])

    expect(await main(['doctor'])).toBe(0)
    expect(captured.doctor.at(-1)).toEqual({ json: false })
  })

  it('documents dst doctor and resume-by-title in --help', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    try {
      expect(await main(['--help'])).toBe(0)
      const help = log.mock.calls.flat().join('\n')
      expect(help).toContain('dst doctor [--json]')
      expect(help).toContain('--resume [id|title]')
      expect(help).toContain('Doctor options (dst doctor):')
      expect(help).toContain('--resume <id|title>')
    } finally {
      log.mockRestore()
    }
  })
})
