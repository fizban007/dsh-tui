import { PassThrough } from 'node:stream'
import { describe, expect, it } from 'vitest'
import {
  THEME_PREFERENCES,
  detectTheme,
  envThemeOverride,
  isLightRgb,
  parseOsc11Color,
  probeTerminalTheme,
  resolveTheme,
} from '../src/ui/theme.js'

interface FakeStdin extends NodeJS.ReadStream { isRaw: boolean; rawCalls: boolean[] }

/** A TTY-ish stdin whose raw mode and data listener state can be inspected. */
function fakeStdin(isTTY = true): FakeStdin {
  const stream = new PassThrough() as unknown as FakeStdin
  stream.isTTY = isTTY
  stream.isRaw = false
  stream.rawCalls = []
  stream.setRawMode = function setRawMode(mode: boolean) {
    this.rawCalls.push(mode)
    this.isRaw = mode
    return this
  }
  return stream
}

function fakeStdout(isTTY = true): { stream: NodeJS.WriteStream; written: string[] } {
  const written: string[] = []
  const stream = {
    isTTY,
    columns: 100,
    rows: 30,
    write(chunk: string) {
      written.push(String(chunk))
      return true
    },
  } as unknown as NodeJS.WriteStream
  return { stream, written }
}

const sleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms))

describe('parseOsc11Color', () => {
  it('scales 1, 2, 3 and 4 hex digits per channel to 0-255', () => {
    expect(parseOsc11Color('\x1b]11;rgb:f/0/8\x07')).toEqual({ r: 255, g: 0, b: 136 })
    expect(parseOsc11Color('\x1b]11;rgb:ff/00/80\x07')).toEqual({ r: 255, g: 0, b: 128 })
    expect(parseOsc11Color('\x1b]11;rgb:fff/000/fff\x07')).toEqual({ r: 255, g: 0, b: 255 })
    expect(parseOsc11Color('\x1b]11;rgb:ffff/0000/8080\x07')).toEqual({ r: 255, g: 0, b: 128 })
    expect(parseOsc11Color('\x1b]11;rgb:1a1a/2b2b/3c3c\x07')).toEqual({ r: 26, g: 43, b: 60 })
  })

  it('accepts BEL and ST terminators and mixed-case hex', () => {
    expect(parseOsc11Color('\x1b]11;rgb:FFFF/FFFF/FFFF\x07')).toEqual({ r: 255, g: 255, b: 255 })
    expect(parseOsc11Color('\x1b]11;rgb:f/f/f\x1b\\')).toEqual({ r: 255, g: 255, b: 255 })
    expect(parseOsc11Color('junk\x1b]11;rgb:0/0/0\x07trailing')).toEqual({ r: 0, g: 0, b: 0 })
    expect(parseOsc11Color('\x1b]11;rgb:Af/Af/Af\x1b\\')).toEqual({ r: 175, g: 175, b: 175 })
  })

  it('rejects incomplete, over-long and foreign replies', () => {
    expect(parseOsc11Color('\x1b]11;rgb:ffff/ffff/ffff')).toBeUndefined()
    expect(parseOsc11Color('\x1b]11;rgb:ffff/ffff')).toBeUndefined()
    expect(parseOsc11Color('\x1b]11;rgb:fffff/0/0\x07')).toBeUndefined()
    expect(parseOsc11Color('\x1b]11;rgb:gg/0/0\x07')).toBeUndefined()
    expect(parseOsc11Color('\x1b]10;rgb:ffff/ffff/ffff\x07')).toBeUndefined()
    expect(parseOsc11Color('rgb:ffff/ffff/ffff\x07')).toBeUndefined()
    expect(parseOsc11Color('')).toBeUndefined()
  })
})

describe('isLightRgb', () => {
  it('uses Rec. 601 luma with a threshold of 140', () => {
    expect(isLightRgb({ r: 0, g: 0, b: 0 })).toBe(false)
    expect(isLightRgb({ r: 255, g: 255, b: 255 })).toBe(true)
    // Luma 140 exactly is still dark; one step brighter is light.
    expect(0.299 * 140 + 0.587 * 140 + 0.114 * 140).toBeCloseTo(140, 5)
    expect(isLightRgb({ r: 140, g: 140, b: 140 })).toBe(false)
    expect(isLightRgb({ r: 141, g: 141, b: 141 })).toBe(true)
    // Channel weighting: green is brighter than red is brighter than blue.
    expect(isLightRgb({ r: 0, g: 239, b: 0 })).toBe(true)
    expect(isLightRgb({ r: 0, g: 238, b: 0 })).toBe(false)
    expect(isLightRgb({ r: 255, g: 0, b: 0 })).toBe(false)
    expect(isLightRgb({ r: 0, g: 0, b: 255 })).toBe(false)
    expect(isLightRgb({ r: 250, g: 250, b: 250 })).toBe(true)
    expect(isLightRgb({ r: 30, g: 30, b: 30 })).toBe(false)
  })
})

describe('probeTerminalTheme', () => {
  const env = { TERM: 'xterm-256color' } as NodeJS.ProcessEnv

  it('returns undefined immediately when stdin or stdout is not a TTY', async () => {
    const { stream: stdout, written } = fakeStdout()
    expect(await probeTerminalTheme({ stdin: fakeStdin(false), stdout, timeoutMs: 20, env })).toBeUndefined()
    expect(written).toEqual([])
    const stdin = fakeStdin()
    const { stream: notATty, written: written2 } = fakeStdout(false)
    expect(await probeTerminalTheme({ stdin, stdout: notATty, timeoutMs: 20, env })).toBeUndefined()
    expect(stdin.rawCalls).toEqual([])
    expect(written2).toEqual([])
  })

  it('returns undefined immediately for TERM=dumb', async () => {
    const { stream: stdout, written } = fakeStdout()
    const stdin = fakeStdin()
    expect(await probeTerminalTheme({ stdin, stdout, timeoutMs: 20, env: { TERM: 'dumb' } })).toBeUndefined()
    expect(written).toEqual([])
    expect(stdin.rawCalls).toEqual([])
  })

  it('queries OSC 11, maps a light reply, and restores raw mode', async () => {
    const stdin = fakeStdin()
    const { stream: stdout, written } = fakeStdout()
    const pending = probeTerminalTheme({ stdin, stdout, timeoutMs: 200, env })
    expect(written).toEqual(['\x1b]11;?\x07'])
    expect(stdin.isRaw).toBe(true)
    stdin.emit('data', Buffer.from('\x1b]11;rgb:ffff/ffff/ffff\x07'))
    expect(await pending).toBe('light')
    expect(stdin.isRaw).toBe(false)
    expect(stdin.rawCalls).toEqual([true, false])
    expect(stdin.listenerCount('data')).toBe(0)
  })

  it('maps a dark reply to dark and handles a reply split across chunks', async () => {
    const stdin = fakeStdin()
    const { stream: stdout } = fakeStdout()
    const pending = probeTerminalTheme({ stdin, stdout, timeoutMs: 200, env })
    stdin.emit('data', Buffer.from('\x1b]11;rgb:1e1e/1e1e'))
    await sleep(5)
    stdin.emit('data', Buffer.from('/1e1e\x1b\\'))
    expect(await pending).toBe('dark')
    expect(stdin.listenerCount('data')).toBe(0)
  })

  it('leaves pre-existing raw mode on, and times out as undefined', async () => {
    const stdin = fakeStdin()
    stdin.isRaw = true
    const { stream: stdout } = fakeStdout()
    const started = Date.now()
    expect(await probeTerminalTheme({ stdin, stdout, timeoutMs: 30, env })).toBeUndefined()
    expect(Date.now() - started).toBeGreaterThanOrEqual(20)
    // Raw mode was already on, so the probe never touched it.
    expect(stdin.rawCalls).toEqual([])
    expect(stdin.isRaw).toBe(true)
    expect(stdin.listenerCount('data')).toBe(0)
  })

  it('ignores unrelated output until the OSC 11 reply arrives', async () => {
    const stdin = fakeStdin()
    const { stream: stdout } = fakeStdout()
    const pending = probeTerminalTheme({ stdin, stdout, timeoutMs: 200, env })
    stdin.emit('data', Buffer.from('\x1b[?25l\x1b]11;rgb:'))
    stdin.emit('data', Buffer.from('00/00/00\x07'))
    expect(await pending).toBe('dark')
  })

  it('never throws when raw mode is unavailable or errors', async () => {
    const stdin = new PassThrough() as unknown as NodeJS.ReadStream
    ;(stdin as { isTTY?: boolean }).isTTY = true
    Object.assign(stdin, { setRawMode: () => { throw new Error('no raw mode here') } })
    const { stream: stdout } = fakeStdout()
    expect(await probeTerminalTheme({ stdin, stdout, timeoutMs: 20, env })).toBeUndefined()
  })
})

describe('envThemeOverride', () => {
  it('reads DSH_TUI_THEME case-insensitively and ignores anything else', () => {
    expect(envThemeOverride({ DSH_TUI_THEME: 'dark' } as NodeJS.ProcessEnv)).toBe('dark')
    expect(envThemeOverride({ DSH_TUI_THEME: 'LIGHT' } as NodeJS.ProcessEnv)).toBe('light')
    expect(envThemeOverride({ DSH_TUI_THEME: ' Auto ' } as NodeJS.ProcessEnv)).toBe('auto')
    expect(envThemeOverride({ DSH_TUI_THEME: 'solarized' } as NodeJS.ProcessEnv)).toBeUndefined()
    expect(envThemeOverride({ DSH_TUI_THEME: '' } as NodeJS.ProcessEnv)).toBeUndefined()
    expect(envThemeOverride({} as NodeJS.ProcessEnv)).toBeUndefined()
  })
})

describe('resolveTheme', () => {
  it('prefers the env override over a saved preference', () => {
    const env = { DSH_TUI_THEME: 'light' } as NodeJS.ProcessEnv
    expect(resolveTheme('dark', 'dark', env)).toEqual({ preference: 'light', resolved: 'light', source: 'env' })
    expect(resolveTheme(undefined, 'light', env)).toEqual({ preference: 'light', resolved: 'light', source: 'env' })
  })

  it('lets an env `auto` re-resolve against the detected background', () => {
    const env = { DSH_TUI_THEME: 'auto' } as NodeJS.ProcessEnv
    expect(resolveTheme('dark', 'light', env)).toEqual({ preference: 'auto', resolved: 'light', source: 'env' })
    expect(resolveTheme('dark', undefined, { ...env, COLORFGBG: '0;15' } as NodeJS.ProcessEnv))
      .toEqual({ preference: 'auto', resolved: 'light', source: 'env' })
    expect(resolveTheme('dark', undefined, { ...env, COLORFGBG: '15;0' } as NodeJS.ProcessEnv))
      .toEqual({ preference: 'auto', resolved: 'dark', source: 'env' })
  })

  it('uses the saved preference when the env override is absent or invalid', () => {
    const env = { DSH_TUI_THEME: 'bogus', COLORFGBG: '15;0' } as NodeJS.ProcessEnv
    expect(resolveTheme('light', 'dark', env)).toEqual({ preference: 'light', resolved: 'light', source: 'saved' })
    expect(resolveTheme('dark', 'light', env)).toEqual({ preference: 'dark', resolved: 'dark', source: 'saved' })
    expect(resolveTheme('auto', 'light', env)).toEqual({ preference: 'auto', resolved: 'light', source: 'auto' })
  })

  it('defaults to auto, falling back from the probe to detectTheme', () => {
    const env = { COLORFGBG: '15;15' } as NodeJS.ProcessEnv
    expect(resolveTheme(undefined, undefined, env)).toEqual({ preference: 'auto', resolved: 'light', source: 'auto' })
    expect(resolveTheme(undefined, 'dark', env)).toEqual({ preference: 'auto', resolved: 'dark', source: 'auto' })
    expect(resolveTheme(undefined, undefined, {} as NodeJS.ProcessEnv))
      .toEqual({ preference: 'auto', resolved: 'dark', source: 'auto' })
    // The COLORFGBG fallback is unchanged.
    expect(detectTheme({ COLORFGBG: '0;15' } as NodeJS.ProcessEnv)).toBe('light')
    expect(detectTheme({ COLORFGBG: '0;7' } as NodeJS.ProcessEnv)).toBe('light')
    expect(detectTheme({} as NodeJS.ProcessEnv)).toBe('dark')
  })

  it('lists the preferences in cycling order', () => {
    expect([...THEME_PREFERENCES]).toEqual(['auto', 'dark', 'light'])
  })
})
