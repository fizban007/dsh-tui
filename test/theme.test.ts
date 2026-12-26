import { PassThrough } from 'node:stream'
import { describe, expect, it } from 'vitest'
import {
  BANNER_STYLES,
  BRANCH,
  BUILTIN_THEMES,
  CLOSE,
  DENSITY_STYLES,
  FOOTER_STYLES,
  FREEHAND_RAIL,
  INDENT,
  PIPE,
  LOGO_GRADIENT_STOPS,
  PALETTES,
  PALETTE_TOKEN_KEYS,
  SPINELESS_RAIL,
  THEME_PREFERENCES,
  TIMELINE_RAIL_MODES,
  TURN_RAIL_STYLES,
  WHITE,
  blend,
  createTurnRail,
  findTheme,
  isDark,
  isHexColor,
  logoRowSpans,
  logoRows,
  detectTheme,
  envThemeOverride,
  isLightRgb,
  paletteTokensValid,
  parseOsc11Color,
  probeTerminalTheme,
  railOf,
  ramp,
  resolveTheme,
  resolveThemeEntry,
  shimmerColors,
  spectrum,
  tint,
  turnRailById,
  type Palette,
  type ProbeSignalTarget,
  type ThemeMeta,
} from '../src/ui/theme.js'
import { cellWidth, type RenderedLine, type Span } from '../src/ui/text.js'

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

  it('accepts the urxvt rgba: form and ignores the alpha channel', () => {
    expect(parseOsc11Color('\x1b]11;rgba:ffff/ffff/ffff/ffff\x07')).toEqual({ r: 255, g: 255, b: 255 })
    expect(parseOsc11Color('\x1b]11;rgba:0000/0000/0000/8080\x1b\\')).toEqual({ r: 0, g: 0, b: 0 })
    expect(parseOsc11Color('\x1b]11;rgba:f/0/8/a\x07')).toEqual({ r: 255, g: 0, b: 136 })
    // The alpha value never changes the colour: only the RGB channels are read.
    expect(parseOsc11Color('\x1b]11;rgba:1a1a/2b2b/3c3c/0000\x07')).toEqual({ r: 26, g: 43, b: 60 })
    // An rgba reply still needs its terminator.
    expect(parseOsc11Color('\x1b]11;rgba:ffff/ffff/ffff/ffff')).toBeUndefined()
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

  it('queries OSC 11 with a DA1 sentinel, maps a light reply, and restores raw mode', async () => {
    const stdin = fakeStdin()
    const { stream: stdout, written } = fakeStdout()
    const pending = probeTerminalTheme({ stdin, stdout, timeoutMs: 200, env })
    expect(written).toEqual(['\x1b]11;?\x07\x1b[c'])
    expect(stdin.isRaw).toBe(true)
    stdin.emit('data', Buffer.from('\x1b]11;rgb:ffff/ffff/ffff\x07'))
    // The terminal's answer to the DA1 sentinel follows the OSC 11 reply.
    stdin.emit('data', Buffer.from('\x1b[?1;2;4c'))
    expect(await pending).toBe('light')
    expect(stdin.isRaw).toBe(false)
    expect(stdin.rawCalls).toEqual([true, false])
    expect(stdin.listenerCount('data')).toBe(0)
  })

  it('keeps raw mode until the trailing DA1 reply lands, then strips both replies', async () => {
    const stdin = fakeStdin()
    const { stream: stdout } = fakeStdout()
    const pending = probeTerminalTheme({ stdin, stdout, timeoutMs: 1_000, env })
    // The OSC 11 reply arrives first: the probe records the theme but must keep owning the
    // terminal, because the DA1 reply to the sentinel is still in flight — restoring cooked
    // mode now lets the tty echo `\x1b[?1;2;4c` onto the screen at launch.
    stdin.emit('data', Buffer.from('a\x1b]11;rgb:ffff/ffff/ffff\x07'))
    await sleep(10)
    expect(stdin.isRaw).toBe(true)
    expect(stdin.listenerCount('data')).toBe(1)
    expect(stdin.rawCalls).toEqual([true])
    let resolved = false
    void pending.then(() => { resolved = true })
    await sleep(10)
    expect(resolved).toBe(false)
    // Keys typed between the two replies are kept, not lost or echoed.
    stdin.emit('data', Buffer.from('b'))
    // The DA1 reply settles the probe with the OSC 11 theme and hands the tty back.
    stdin.emit('data', Buffer.from('\x1b[?1;2;4c'))
    expect(await pending).toBe('light')
    expect(stdin.isRaw).toBe(false)
    expect(stdin.rawCalls).toEqual([true, false])
    expect(stdin.listenerCount('data')).toBe(0)
    // Both terminal replies are stripped; only the typed keys come back.
    expect(String(stdin.read() ?? '')).toBe('ab')
  })

  it('maps a urxvt rgba: reply to its theme and strips the whole reply', async () => {
    const stdin = fakeStdin()
    const { stream: stdout } = fakeStdout()
    const pending = probeTerminalTheme({ stdin, stdout, timeoutMs: 500, env })
    stdin.emit('data', Buffer.from('x\x1b]11;rgba:ffff/ffff/ffff/ffff\x07\x1b[?1;2;4c'))
    expect(await pending).toBe('light')
    expect(stdin.isRaw).toBe(false)
    expect(String(stdin.read() ?? '')).toBe('x')
  })

  it('decodes a multi-byte UTF-8 key split across data chunks without replacement characters', async () => {
    const stdin = fakeStdin()
    const { stream: stdout } = fakeStdout()
    const pending = probeTerminalTheme({ stdin, stdout, timeoutMs: 30, env })
    // `é` is two UTF-8 bytes (0xC3 0xA9); a chunk boundary can split them. Decoding each
    // chunk on its own would yield two U+FFFD replacement characters.
    const bytes = Buffer.from('é\x1b]11;rgb:0000/0000/0000\x07', 'utf8')
    stdin.emit('data', bytes.subarray(0, 1))
    stdin.emit('data', bytes.subarray(1))
    expect(await pending).toBe('dark')
    const leftover = String(stdin.read() ?? '')
    expect(leftover).toBe('é')
    expect(leftover).not.toContain('\uFFFD')
  })

  it('hands an incomplete trailing UTF-8 sequence back as raw bytes, never U+FFFD', async () => {
    const stdin = fakeStdin()
    const { stream: stdout } = fakeStdout()
    const pending = probeTerminalTheme({ stdin, stdout, timeoutMs: 30, env })
    // The first two bytes of a 4-byte emoji (😀 = F0 9F 98 80) arrived just as the probe's
    // timeout cut it off mid-character. Flushing a StringDecoder here would emit U+FFFD, and
    // unshifting that would inject a replacement character the user never typed: the raw
    // bytes are handed back instead, for the composer to complete.
    stdin.emit('data', Buffer.from([0xf0, 0x9f]))
    expect(await pending).toBeUndefined()
    expect(stdin.isRaw).toBe(false)
    expect(stdin.listenerCount('data')).toBe(0)
    const raw = stdin.read()
    expect(Buffer.isBuffer(raw)).toBe(true)
    expect((raw as Buffer).equals(Buffer.from([0xf0, 0x9f]))).toBe(true)
    expect((raw as Buffer).includes(Buffer.from('\uFFFD', 'utf8'))).toBe(false)
  })

  it('still decodes a complete multi-byte character split across chunks byte by byte', async () => {
    const stdin = fakeStdin()
    const { stream: stdout } = fakeStdout()
    const pending = probeTerminalTheme({ stdin, stdout, timeoutMs: 30, env })
    // The same emoji, this time completed before the timeout: each byte arrives in its own
    // chunk, and the reassembled character must come back intact with no replacement marks.
    const bytes = Buffer.from('😀\x1b]11;rgb:0000/0000/0000\x07', 'utf8')
    stdin.emit('data', bytes.subarray(0, 1))
    stdin.emit('data', bytes.subarray(1, 2))
    stdin.emit('data', bytes.subarray(2, 3))
    stdin.emit('data', bytes.subarray(3))
    expect(await pending).toBe('dark')
    const leftover = String(stdin.read() ?? '')
    expect(leftover).toBe('😀')
    expect(leftover).not.toContain('\uFFFD')
  })

  it('returns the OSC 11 theme at the timeout when no DA1 reply ever arrives', async () => {
    const stdin = fakeStdin()
    const { stream: stdout } = fakeStdout()
    const pending = probeTerminalTheme({ stdin, stdout, timeoutMs: 30, env })
    stdin.emit('data', Buffer.from('k\x1b]11;rgb:0000/0000/0000\x07'))
    expect(await pending).toBe('dark')
    expect(stdin.isRaw).toBe(false)
    expect(stdin.rawCalls).toEqual([true, false])
    expect(stdin.listenerCount('data')).toBe(0)
    expect(String(stdin.read() ?? '')).toBe('k')
  })

  it('strips a truncated OSC 11 reply whose split ST terminator never arrived', async () => {
    const stdin = fakeStdin()
    const { stream: stdout } = fakeStdout()
    const pending = probeTerminalTheme({ stdin, stdout, timeoutMs: 30, env })
    // The terminal started replying right at the timeout: the colour payload arrived but the
    // ST terminator (`\x1b\\`) was cut after its ESC. None of it may reach the composer.
    stdin.emit('data', Buffer.from('ok\x1b]11;rgb:ffff/ffff/ffff\x1b'))
    expect(await pending).toBeUndefined()
    expect(stdin.isRaw).toBe(false)
    expect(stdin.listenerCount('data')).toBe(0)
    expect(String(stdin.read() ?? '')).toBe('ok')
  })

  it('strips a truncated OSC 11 introducer tail but keeps a real Esc keystroke', async () => {
    const stdin = fakeStdin()
    const { stream: stdout } = fakeStdout()
    const pending = probeTerminalTheme({ stdin, stdout, timeoutMs: 30, env })
    stdin.emit('data', Buffer.from('ok\x1b]1'))
    expect(await pending).toBeUndefined()
    expect(String(stdin.read() ?? '')).toBe('ok')

    // A lone ESC at the end is a real Esc keypress, not half a reply: it is kept.
    const escStdin = fakeStdin()
    const { stream: escStdout } = fakeStdout()
    const escPending = probeTerminalTheme({ stdin: escStdin, stdout: escStdout, timeoutMs: 30, env })
    escStdin.emit('data', Buffer.from('ok\x1b'))
    expect(await escPending).toBeUndefined()
    expect(String(escStdin.read() ?? '')).toBe('ok\x1b')
  })

  it('settles fast when a terminal answers DA1 but ignores OSC 11', async () => {
    const stdin = fakeStdin()
    const { stream: stdout } = fakeStdout()
    const started = Date.now()
    const pending = probeTerminalTheme({ stdin, stdout, timeoutMs: 5_000, env })
    stdin.emit('data', Buffer.from('\x1b[?62;1;2;6;9;15;18;21;22c'))
    expect(await pending).toBeUndefined()
    // DA1 answered: the probe did not wait out the 5 s timeout.
    expect(Date.now() - started).toBeLessThan(1_000)
    expect(stdin.isRaw).toBe(false)
    expect(stdin.rawCalls).toEqual([true, false])
    expect(stdin.listenerCount('data')).toBe(0)
  })

  it('unshifts keys typed during the probe and leaves terminal replies out', async () => {
    const stdin = fakeStdin()
    const { stream: stdout } = fakeStdout()
    const pending = probeTerminalTheme({ stdin, stdout, timeoutMs: 500, env })
    stdin.emit('data', Buffer.from('ab\x1b]11;rgb:0000/0000/0000\x07cd\x1b[?1;2c'))
    expect(await pending).toBe('dark')
    const leftover = String(stdin.read() ?? '')
    expect(leftover).toBe('abcd')
    expect(leftover).not.toContain('\x1b')
  })

  it('keeps a typed key that arrived alongside a DA1 reply', async () => {
    const stdin = fakeStdin()
    const { stream: stdout } = fakeStdout()
    const pending = probeTerminalTheme({ stdin, stdout, timeoutMs: 500, env })
    stdin.emit('data', Buffer.from('x\x1b[?1;2c'))
    expect(await pending).toBeUndefined()
    // A DA1-only answer settles undefined; the typed key is preserved, the reply is not.
    expect(String(stdin.read() ?? '')).toBe('x')
  })

  it('restores raw mode and re-raises when a signal lands during the probe', () => {
    const stdin = fakeStdin()
    const { stream: stdout } = fakeStdout()
    const handlers = new Map<NodeJS.Signals, () => void>()
    const raised: NodeJS.Signals[] = []
    const signalTarget: ProbeSignalTarget = {
      on: (signal, listener) => { handlers.set(signal, listener) },
      off: (signal, listener) => {
        if (handlers.get(signal) === listener) handlers.delete(signal)
      },
      raise: (signal) => { raised.push(signal) },
    }
    const pending = probeTerminalTheme({ stdin, stdout, timeoutMs: 5_000, env, signalTarget })
    expect(stdin.isRaw).toBe(true)
    expect(handlers.size).toBe(3)
    handlers.get('SIGINT')?.()
    expect(stdin.isRaw).toBe(false)
    expect(stdin.rawCalls).toEqual([true, false])
    expect(handlers.size).toBe(0)
    expect(raised).toEqual(['SIGINT'])
    // The probe never resolves once the signal handler has taken over the exit path.
    expect(stdin.listenerCount('data')).toBe(0)
    void pending
  })

  it('detaches its temporary signal handlers once the probe settles', async () => {
    const stdin = fakeStdin()
    const { stream: stdout } = fakeStdout()
    const live = new Set<NodeJS.Signals>()
    const signalTarget: ProbeSignalTarget = {
      on: (signal) => { live.add(signal) },
      off: (signal) => { live.delete(signal) },
      raise: () => {},
    }
    const pending = probeTerminalTheme({ stdin, stdout, timeoutMs: 200, env, signalTarget })
    expect(live.size).toBe(3)
    stdin.emit('data', Buffer.from('\x1b]11;rgb:ffff/ffff/ffff\x07\x1b[?1;2;4c'))
    expect(await pending).toBe('light')
    expect(live.size).toBe(0)
  })

  it('maps a dark reply to dark and handles a reply split across chunks', async () => {
    const stdin = fakeStdin()
    const { stream: stdout } = fakeStdout()
    const pending = probeTerminalTheme({ stdin, stdout, timeoutMs: 200, env })
    stdin.emit('data', Buffer.from('\x1b]11;rgb:1e1e/1e1e'))
    await sleep(5)
    stdin.emit('data', Buffer.from('/1e1e\x1b\\'))
    stdin.emit('data', Buffer.from('\x1b[?1;2;4c'))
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
    stdin.emit('data', Buffer.from('\x1b[?1;2;4c'))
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

  it('accepts every curated theme, alias and custom registry entry, returning the canonical id', () => {
    // Curated built-ins and their fuzzy spellings.
    expect(envThemeOverride({ DSH_TUI_THEME: 'tokyo-night' } as NodeJS.ProcessEnv)).toBe('tokyo-night')
    expect(envThemeOverride({ DSH_TUI_THEME: 'TOKYO_NIGHT' } as NodeJS.ProcessEnv)).toBe('tokyo-night')
    expect(envThemeOverride({ DSH_TUI_THEME: 'Catppuccin Mocha' } as NodeJS.ProcessEnv)).toBe('catppuccin-mocha')
    // Documented alias normalises to the palette id.
    expect(envThemeOverride({ DSH_TUI_THEME: 'terminal' } as NodeJS.ProcessEnv)).toBe('ansi')
    expect(envThemeOverride({ DSH_TUI_THEME: 'ANSI' } as NodeJS.ProcessEnv)).toBe('ansi')
    // A value nothing in the registry names stays ignored.
    expect(envThemeOverride({ DSH_TUI_THEME: 'bogus-theme' } as NodeJS.ProcessEnv)).toBeUndefined()
    // Custom config.toml themes are only selectable when the caller passes their registry.
    const custom: ThemeMeta[] = [
      ...BUILTIN_THEMES,
      { id: 'my-custom', name: 'My Custom', description: 'test theme', polarity: 'dark', palette: PALETTES.dark },
    ]
    expect(envThemeOverride({ DSH_TUI_THEME: 'my-custom' } as NodeJS.ProcessEnv, custom)).toBe('my-custom')
    expect(envThemeOverride({ DSH_TUI_THEME: 'my-custom' } as NodeJS.ProcessEnv)).toBeUndefined()
    // Every curated id round-trips through the default registry.
    for (const theme of BUILTIN_THEMES) {
      expect(envThemeOverride({ DSH_TUI_THEME: theme.id } as NodeJS.ProcessEnv)).toBe(theme.id)
    }
  })
})

describe('terminal-native ANSI palette (H2)', () => {
  it('keeps intra-line word backgrounds empty so word diffs are never green-on-green or red-on-red', () => {
    const ansi = findTheme('ansi')
    expect(ansi).toBeDefined()
    const palette = ansi!.palette
    expect(palette.add_word_bg).toBe('')
    expect(palette.del_word_bg).toBe('')
    expect(palette.add_word_bg).not.toBe(palette.add)
    expect(palette.del_word_bg).not.toBe(palette.del)
    expect(palette.add).toBe('green')
    expect(palette.del).toBe('red')
    // The palette is still a valid ANSI token set (empty defaults included).
    expect(paletteTokensValid(palette, true)).toBe(true)
  })
})

describe('findTheme id precedence (L2)', () => {
  it('scans every theme id before falling back to display names', () => {
    const registry: ThemeMeta[] = [
      { id: 'alpha', name: 'beta', description: 'names a later id', polarity: 'dark', palette: PALETTES.dark },
      { id: 'beta', name: 'Beta Theme', description: 'the real beta', polarity: 'light', palette: PALETTES.light },
    ]
    // The earlier entry's display name must not shadow the later entry's exact id.
    expect(findTheme('beta', registry)?.id).toBe('beta')
    // Display names still resolve once no id matches.
    expect(findTheme('Beta Theme', registry)?.id).toBe('beta')
    expect(findTheme('beta theme', registry)?.id).toBe('beta')
    // Built-in display-name and alias lookups are unchanged.
    expect(findTheme('Catppuccin Mocha')?.id).toBe('catppuccin-mocha')
    expect(findTheme('terminal')?.id).toBe('ansi')
    expect(findTheme('solarized')?.id).toBeUndefined()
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

/** Every text slot of a rail, in declaration order. */
function railTexts(rail: typeof FREEHAND_RAIL): string[] {
  return [
    rail.branchText, rail.barText, rail.subrowText, rail.deepSubrowText,
    rail.bodyIndentText, rail.idleLeadText, rail.spacerText, rail.footerText,
  ]
}

describe('turn rail (TurnRail contract)', () => {
  it('builds the FreeHand rail from the legacy spine constants', () => {
    // The default rail is byte-for-byte the geometry the renderers hardcoded before: the
    // legacy exports stay in place and the rail is built from them.
    expect(FREEHAND_RAIL.id).toBe('freehand')
    expect(FREEHAND_RAIL.hasSpine).toBe(true)
    expect(FREEHAND_RAIL.branchText).toBe(BRANCH)
    expect(FREEHAND_RAIL.barText).toBe(' │  ')
    expect(FREEHAND_RAIL.subrowText).toBe(INDENT)
    expect(FREEHAND_RAIL.deepSubrowText).toBe(' │      ')
    expect(FREEHAND_RAIL.bodyIndentText).toBe('      ')
    expect(FREEHAND_RAIL.idleLeadText).toBe('  ')
    expect(FREEHAND_RAIL.spacerText).toBe(PIPE)
    expect(FREEHAND_RAIL.footerText).toBe(CLOSE)
    // Widths are the exact decor values a row built from each slot carries.
    expect(FREEHAND_RAIL.branchWidth).toBe(4)
    expect(FREEHAND_RAIL.barWidth).toBe(4)
    expect(FREEHAND_RAIL.subrowWidth).toBe(6)
    expect(FREEHAND_RAIL.deepSubrowWidth).toBe(8)
    expect(FREEHAND_RAIL.bodyIndentWidth).toBe(6)
    expect(FREEHAND_RAIL.idleLeadWidth).toBe(2)
    expect(FREEHAND_RAIL.spacerWidth).toBe(2)
    expect(FREEHAND_RAIL.footerWidth).toBe(4)
    // The invariant first and continuation rows of a markdown block rely on.
    expect(FREEHAND_RAIL.branchWidth).toBe(FREEHAND_RAIL.barWidth)
  })

  it('decorates every spine span with the rule color and keeps plain-space slots uncolored', () => {
    for (const spans of [
      FREEHAND_RAIL.branch(), FREEHAND_RAIL.bar(), FREEHAND_RAIL.subrow(),
      FREEHAND_RAIL.deepSubrow(), FREEHAND_RAIL.footer(),
    ]) {
      expect(spans).toHaveLength(1)
      expect(spans[0]?.color).toBe('rule')
    }
    // The thought body indent is plain spaces: no color, and a background band or dim flag
    // still rides through.
    expect(FREEHAND_RAIL.bodyIndent()).toEqual([{ text: '      ' }])
    expect(FREEHAND_RAIL.bodyIndent({ dim: true })).toEqual([{ text: '      ', dim: true }])
    expect(FREEHAND_RAIL.subrow({ dim: true, bg: '#26262B' }))
      .toEqual([{ text: INDENT, color: 'rule', dim: true, bg: '#26262B' }])
    expect(FREEHAND_RAIL.branch({ dim: true }))
      .toEqual([{ text: BRANCH, color: 'rule', dim: true }])
  })

  it('switches the lead, card margin and spacer on whether a turn is open', () => {
    // Inside a turn the lead is the colored bar; outside it is the idle margin, uncolored.
    expect(FREEHAND_RAIL.lead(true)).toEqual([{ text: ' │  ', color: 'rule' }])
    expect(FREEHAND_RAIL.lead(false)).toEqual([{ text: '  ' }])
    expect(FREEHAND_RAIL.lead(true, { dim: true })).toEqual([{ text: ' │  ', color: 'rule', dim: true }])
    // `/btw` cards take the same margin as raw text (their card frame draws its own box).
    expect(FREEHAND_RAIL.cardLead(true)).toBe(' │  ')
    expect(FREEHAND_RAIL.cardLead(false)).toBe('    ')
    // The spacer row is the bare pipe inside a turn and a blank row outside it.
    expect(FREEHAND_RAIL.spacer(true)).toEqual({ spans: [{ text: ' │', color: 'rule' }], decor: 2 })
    expect(FREEHAND_RAIL.spacer()).toEqual({ spans: [{ text: ' │', color: 'rule' }], decor: 2 })
    expect(FREEHAND_RAIL.spacer(false)).toEqual({ spans: [] })
    // A wrapped turn-end receipt continues under the footer arm's own width.
    expect(FREEHAND_RAIL.footerRest()).toEqual([{ text: '    ' }])
  })

  it('draws the spineless rail with spaces alone and no spine glyphs anywhere', () => {
    expect(SPINELESS_RAIL.id).toBe('spineless')
    expect(SPINELESS_RAIL.hasSpine).toBe(false)
    for (const text of railTexts(SPINELESS_RAIL)) {
      expect(text.includes('│'), text).toBe(false)
      expect(text.includes('├'), text).toBe(false)
      expect(text.includes('╰'), text).toBe(false)
      expect(text.includes('─'), text).toBe(false)
    }
    expect(SPINELESS_RAIL.branchWidth).toBe(2)
    expect(SPINELESS_RAIL.barWidth).toBe(2)
    expect(SPINELESS_RAIL.subrowWidth).toBe(4)
    expect(SPINELESS_RAIL.deepSubrowWidth).toBe(6)
    expect(SPINELESS_RAIL.bodyIndentWidth).toBe(4)
    expect(SPINELESS_RAIL.idleLeadWidth).toBe(2)
    expect(SPINELESS_RAIL.spacerWidth).toBe(0)
    expect(SPINELESS_RAIL.footerWidth).toBe(2)
    expect(SPINELESS_RAIL.branchWidth).toBe(SPINELESS_RAIL.barWidth)
    // No spine color, and a spineless spacer is always a blank row — inside a turn too.
    for (const spans of [
      SPINELESS_RAIL.branch(), SPINELESS_RAIL.bar(), SPINELESS_RAIL.subrow(),
      SPINELESS_RAIL.deepSubrow(), SPINELESS_RAIL.footer(),
    ]) {
      expect(spans[0]?.color).toBeUndefined()
    }
    expect(SPINELESS_RAIL.spacer(true)).toEqual({ spans: [] })
    expect(SPINELESS_RAIL.spacer(false)).toEqual({ spans: [] })
    expect(SPINELESS_RAIL.cardLead(true)).toBe('  ')
    expect(SPINELESS_RAIL.cardLead(false)).toBe('  ')
    expect(SPINELESS_RAIL.footerRest()).toEqual([{ text: '  ' }])
  })

  it('never emits zero-width spans from a builder whose slot text is empty', () => {
    const flush = createTurnRail({
      id: 'flush', hasSpine: false, branch: '', bar: '', subrow: '', deepSubrow: '',
      bodyIndent: '', idleLead: '', spacer: '', footer: '',
    })
    const builders: Array<Span[]> = [
      flush.branch(), flush.bar(), flush.subrow(), flush.deepSubrow(),
      flush.bodyIndent(), flush.lead(true), flush.lead(false), flush.footer(), flush.footerRest(),
    ]
    for (const spans of builders) expect(spans).toEqual([])
    expect(flush.branchWidth).toBe(0)
    expect(flush.barWidth).toBe(0)
    expect(flush.spacerWidth).toBe(0)
    expect(flush.branchWidth).toBe(flush.barWidth)
    expect(flush.cardLead(true)).toBe('')
    expect(flush.spacer(true)).toEqual({ spans: [] })
    // A custom rail's bootstrapping keeps its own id and spine flag.
    expect(flush.id).toBe('flush')
    expect(flush.hasSpine).toBe(false)
  })

  it('resolves railOf to the FreeHand default unless a source names its own', () => {
    expect(railOf()).toBe(FREEHAND_RAIL)
    expect(railOf({})).toBe(FREEHAND_RAIL)
    expect(railOf({ rail: undefined })).toBe(FREEHAND_RAIL)
    expect(railOf({ rail: SPINELESS_RAIL })).toBe(SPINELESS_RAIL)
  })

  it('keeps every rail slot measurable by cellWidth', () => {
    for (const rail of [FREEHAND_RAIL, SPINELESS_RAIL]) {
      expect(rail.branchWidth).toBe(cellWidth(rail.branchText))
      expect(rail.barWidth).toBe(cellWidth(rail.barText))
      expect(rail.subrowWidth).toBe(cellWidth(rail.subrowText))
      expect(rail.deepSubrowWidth).toBe(cellWidth(rail.deepSubrowText))
      expect(rail.bodyIndentWidth).toBe(cellWidth(rail.bodyIndentText))
      expect(rail.idleLeadWidth).toBe(cellWidth(rail.idleLeadText))
      expect(rail.spacerWidth).toBe(cellWidth(rail.spacerText))
      expect(rail.footerWidth).toBe(cellWidth(rail.footerText))
      // The spacer row's decor matches its rendered width (or is absent on a blank row).
      const row: RenderedLine = rail.spacer(true)
      if (row.decor !== undefined) expect(row.decor).toBe(cellWidth(row.spans.map(span => span.text).join('')))
    }
  })
})

describe('logoRowSpans (P6 coalesced wordmark)', () => {
  const dark = PALETTES.dark

  it('draws one span per gradient band and reproduces the row text', () => {
    const rows = logoRows(dark)
    for (const cells of rows) {
      const spans = logoRowSpans(cells)
      expect(spans).toHaveLength(LOGO_GRADIENT_STOPS)
      expect(spans.map(span => span.text).join('')).toBe(cells.map(cell => cell.ch).join(''))
      // Every band carries a colour and neighbouring spans differ (no two bands share one).
      expect(spans.every(span => typeof span.color === 'string' && span.color.length === 7)).toBe(true)
      for (let index = 1; index < spans.length; index += 1) {
        expect(spans[index]?.color).not.toBe(spans[index - 1]?.color)
      }
    }
  })

  it('honours a custom stop count and leaves uncoloured padding uncoloured', () => {
    // Six columns, three stops: each band is one quantized colour, and a band whose cells
    // are all uncoloured padding becomes one uncoloured run.
    const cells = [
      { ch: 'a', color: dark.s1 }, { ch: 'b', color: dark.s1 },
      { ch: 'c', color: dark.s2 }, { ch: 'd', color: dark.s2 },
      { ch: ' ', color: undefined }, { ch: ' ', color: undefined },
    ]
    const spans = logoRowSpans(cells, 3)
    expect(spans).toEqual([
      { text: 'ab', color: dark.s1 },
      { text: 'cd', color: dark.s2 },
      { text: '  ' },
    ])
    // A band with no coloured cell (a short row's trailing padding) collapses to a single
    // uncoloured run beside the coloured bands.
    const padding = logoRowSpans([
      { ch: 'x', color: dark.s3 }, { ch: 'y', color: dark.s3 },
      { ch: ' ', color: undefined }, { ch: ' ', color: undefined },
    ], 2)
    expect(padding).toEqual([{ text: 'xy', color: dark.s3 }, { text: '  ' }])
    // An empty row draws nothing.
    expect(logoRowSpans([])).toEqual([])
  })
})

describe('curated theme catalog (v0.6.3)', () => {
  const EXPECTED_IDS = [
    'dark', 'light', 'flare', 'tokyo-night', 'catppuccin-mocha', 'catppuccin-latte', 'gruvbox-dark',
    'dracula', 'nord', 'rose-pine', 'solarized-dark', 'solarized-light', 'monokai', 'ansi',
  ]

  /** Every palette token a hex-math helper must never turn into `NaN`. */
  const hexMathOutputs = (p: Palette): string[] => {
    const outputs: string[] = [
      blend(p.text, p.accent, 0.5),
      blend(p.dim, WHITE, 0.3),
      blend(p.dim, p.accent, 0.9),
      tint(p.dim, p.accent, 0.35),
      tint(p.dim, p.accent, 1),
      ramp(spectrum(p), 0.15),
      ramp(spectrum(p), 0.5),
      ramp(spectrum(p), 0.93),
      ...shimmerColors(8, 1.25, p),
    ]
    for (const row of logoRows(p)) {
      for (const cell of row) if (cell.color !== undefined) outputs.push(cell.color)
    }
    return outputs
  }

  it('ships the 14 curated palettes with unique ids and valid tokens', () => {
    expect(BUILTIN_THEMES).toHaveLength(14)
    expect(BUILTIN_THEMES.map(theme => theme.id)).toEqual(EXPECTED_IDS)
    expect(new Set(BUILTIN_THEMES.map(theme => theme.id)).size).toBe(14)
    for (const theme of BUILTIN_THEMES) {
      expect(typeof theme.name).toBe('string')
      expect(theme.name.length).toBeGreaterThan(0)
      expect(typeof theme.description).toBe('string')
      expect(theme.description.length).toBeGreaterThan(0)
      expect(['dark', 'light', 'adaptive']).toContain(theme.polarity)
      expect(PALETTE_TOKEN_KEYS).toHaveLength(26)
      // Every one of the 26 tokens is present and legal for the palette's kind.
      expect(paletteTokensValid(theme.palette, theme.ansi === true), theme.id).toBe(true)
      for (const key of PALETTE_TOKEN_KEYS) {
        expect(typeof theme.palette[key], `${theme.id}.${key}`).toBe('string')
        if (theme.ansi === true) expect(theme.palette[key], `${theme.id}.${key}`).not.toMatch(/#|NaN/)
        else expect(isHexColor(theme.palette[key]), `${theme.id}.${key}=${theme.palette[key]}`).toBe(true)
      }
    }
    // Only the terminal-native palette carries `ansi: true`, and it uses named colours plus
    // the empty terminal-default token.
    const ansi = BUILTIN_THEMES.find(theme => theme.id === 'ansi')
    expect(ansi?.ansi).toBe(true)
    expect(ansi?.polarity).toBe('adaptive')
    expect(ansi?.palette.text).toBe('')
    expect(ansi?.palette.accent).toBe('magenta')
    expect(ansi?.palette.code).toBe('cyan')
    expect(ansi?.palette.ok).toBe('green')
    expect(ansi?.palette.warn).toBe('yellow')
    expect(ansi?.palette.err).toBe('red')
    expect(ansi?.palette.dim).toBe('gray')
    expect(BUILTIN_THEMES.filter(theme => theme.ansi === true)).toHaveLength(1)
  })

  it('keeps PALETTES.dark and PALETTES.light byte-for-byte unchanged', () => {
    expect(PALETTES.dark).toEqual({
      accent: '#A48BFF', text: '#F5F5F2', dim: '#9C9CA1', rule: '#55555C', ok: '#5CC98B',
      err: '#FF6B6B', warn: '#F2B84B', code: '#8FB6FF', shell: '#FF4D8D', str: '#9AD9AE', num: '#EDC27A',
      add_bg: '#14361F', del_bg: '#451A20', add_word_bg: '#235C36', del_word_bg: '#732A35',
      add: '#7EE2A8', del: '#FFA8B4', band: '#26262B',
      s1: '#FFC42E', s2: '#FF8A2A', s3: '#FF4A4A', s4: '#FF4D8D',
      s5: '#D43DD0', s6: '#7A4DFF', s7: '#3A78FF', s8: '#22C3F3',
    })
    expect(PALETTES.light).toEqual({
      accent: '#6B3FF2', text: '#0B0B0C', dim: '#66666B', rule: '#B4B4AE', ok: '#1A7F37',
      err: '#CF222E', warn: '#8F5F00', code: '#2A5FD1', shell: '#D92A5E', str: '#22723F', num: '#8A5300',
      add_bg: '#DCF3E0', del_bg: '#FBE2E0', add_word_bg: '#AEE5BA', del_word_bg: '#F4B8B4',
      add: '#1A7F37', del: '#CF222E', band: '#E9E9E4',
      s1: '#D49400', s2: '#E86A0C', s3: '#EC3B3B', s4: '#EC3A7C',
      s5: '#C232BE', s6: '#6B3FF2', s7: '#2F6BF0', s8: '#0FA3D6',
    })
    // The catalog reuses those very objects for its `dark` and `light` entries.
    expect(findTheme('dark')?.palette).toBe(PALETTES.dark)
    expect(findTheme('light')?.palette).toBe(PALETTES.light)
    expect(findTheme('dark')?.polarity).toBe('dark')
    expect(findTheme('light')?.polarity).toBe('light')
  })

  it('never emits NaN from hex-math helpers on any palette, including the ANSI theme', () => {
    for (const theme of BUILTIN_THEMES) {
      const outputs = hexMathOutputs(theme.palette)
      for (const colour of outputs) {
        expect(typeof colour, theme.id).toBe('string')
        expect(colour, theme.id).not.toContain('NaN')
        expect(colour.length, `${theme.id}: ${JSON.stringify(colour)}`).toBeGreaterThan(0)
      }
      const dark = isDark(theme.palette)
      expect(typeof dark, theme.id).toBe('boolean')
    }
    // Direct calls with bare ANSI names and the empty terminal-default token stay clean.
    expect(blend('gray', 'magenta', 0.5)).toBe('gray')
    expect(blend('', WHITE, 0.5)).toBe(WHITE)
    expect(tint('gray', 'magenta', 0.2)).toBe('gray')
    expect(tint('gray', 'magenta', 0.8)).toBe('magenta')
    expect(ramp(['red', 'yellow', 'green'], 0.5)).toMatch(/^(red|yellow|green)$/)
    expect(ramp([], 0.5)).toBe('#000000')
    expect(isHexColor('#A48BFF')).toBe(true)
    expect(isHexColor('magenta')).toBe(false)
    expect(isHexColor('')).toBe(false)
  })

  it('grades an ANSI (adaptive) palette by the terminal background', () => {
    const ansi = BUILTIN_THEMES.find(theme => theme.id === 'ansi')!
    const previous = process.env.COLORFGBG
    try {
      delete process.env.COLORFGBG
      expect(isDark(ansi.palette)).toBe(true)
      process.env.COLORFGBG = '0;15'
      expect(isDark(ansi.palette)).toBe(false)
      process.env.COLORFGBG = '15;0'
      expect(isDark(ansi.palette)).toBe(true)
    } finally {
      if (previous === undefined) delete process.env.COLORFGBG
      else process.env.COLORFGBG = previous
    }
    // A fixed-polarity dark palette is dark regardless of the terminal, and a light one light.
    process.env.COLORFGBG = '0;15'
    try {
      expect(isDark(PALETTES.dark)).toBe(true)
      expect(isDark(PALETTES.light)).toBe(false)
    } finally {
      if (previous === undefined) delete process.env.COLORFGBG
      else process.env.COLORFGBG = previous
    }
  })

  it('rejects a palette with a malformed token', () => {
    const broken: Palette = { ...PALETTES.dark, accent: '#12345' }
    expect(paletteTokensValid(broken)).toBe(false)
    const ansiBroken: Palette = { ...PALETTES.dark, accent: 'chartreuse' }
    expect(paletteTokensValid(ansiBroken, true)).toBe(false)
    expect(paletteTokensValid(PALETTES.dark)).toBe(true)
  })

  it('finds themes fuzzily by id, display name and the terminal alias', () => {
    expect(findTheme('tokyo_night')?.id).toBe('tokyo-night')
    expect(findTheme('Tokyo-Night')?.id).toBe('tokyo-night')
    expect(findTheme('TokyoNight')?.id).toBe('tokyo-night')
    expect(findTheme('"Catppuccin Mocha"')?.id).toBe('catppuccin-mocha')
    expect(findTheme('catppuccin_latte')?.id).toBe('catppuccin-latte')
    expect(findTheme('gruvboxdark')?.id).toBe('gruvbox-dark')
    expect(findTheme('  Rose Pine ')?.id).toBe('rose-pine')
    expect(findTheme('monokai')?.id).toBe('monokai')
    // `terminal` is the documented alias for the terminal-native ANSI palette.
    expect(findTheme('terminal')?.id).toBe('ansi')
    expect(findTheme('TERMINAL')?.id).toBe('ansi')
    expect(findTheme('Terminal Native')?.id).toBe('ansi')
    expect(findTheme('ansi')?.id).toBe('ansi')
    // Every catalog entry is reachable by its own id and display name.
    for (const theme of BUILTIN_THEMES) {
      expect(findTheme(theme.id)?.id, theme.id).toBe(theme.id)
      expect(findTheme(theme.name)?.id, theme.name).toBe(theme.id)
    }
    // Unknown or empty queries resolve to nothing rather than guessing.
    expect(findTheme('')).toBeUndefined()
    expect(findTheme('   ')).toBeUndefined()
    expect(findTheme('solarized')).toBeUndefined()
    // A caller-supplied registry narrows the search.
    const custom: ThemeMeta[] = [{ ...BUILTIN_THEMES[2]!, id: 'my-theme', name: 'My Theme' }]
    expect(findTheme('my_theme', custom)?.id).toBe('my-theme')
    expect(findTheme('tokyo-night', custom)).toBeUndefined()
  })

  it('resolves auto, explicit and paired preferences to a concrete entry', () => {
    // Explicit themes pin regardless of the terminal background.
    expect(resolveThemeEntry('tokyo-night', 'light').id).toBe('tokyo-night')
    expect(resolveThemeEntry('catppuccin-mocha', 'light').id).toBe('catppuccin-mocha')
    expect(resolveThemeEntry('terminal', 'dark').id).toBe('ansi')
    expect(resolveThemeEntry('Tokyo Night', 'dark').id).toBe('tokyo-night')
    // `auto` without a pairing follows the built-in dark/light palettes.
    expect(resolveThemeEntry('auto', 'dark').id).toBe('dark')
    expect(resolveThemeEntry('auto', 'light').id).toBe('light')
    expect(resolveThemeEntry(undefined, 'light').id).toBe('light')
    // `auto` with a pairing switches between the user's chosen dark and light themes.
    const pair = { darkTheme: 'catppuccin-mocha', lightTheme: 'catppuccin-latte' }
    expect(resolveThemeEntry('auto', 'dark', BUILTIN_THEMES, pair).id).toBe('catppuccin-mocha')
    expect(resolveThemeEntry('auto', 'light', BUILTIN_THEMES, pair).id).toBe('catppuccin-latte')
    // An explicit preference still wins over the pairing.
    expect(resolveThemeEntry('nord', 'light', BUILTIN_THEMES, pair).id).toBe('nord')
    // A pairing that names an unknown theme falls back to the built-in dark/light palette.
    expect(resolveThemeEntry('auto', 'dark', BUILTIN_THEMES, { darkTheme: 'nope' }).id).toBe('dark')
    // An unknown or deleted custom theme id resolves like `auto` instead of failing.
    expect(resolveThemeEntry('my-deleted-theme', 'dark').id).toBe('dark')
    expect(resolveThemeEntry('my-deleted-theme', 'light').id).toBe('light')
    expect(resolveThemeEntry('my-deleted-theme', 'light', BUILTIN_THEMES, pair).id).toBe('catppuccin-latte')
    // Without a detected background the resolution falls back to COLORFGBG (`dark` when unset).
    const previous = process.env.COLORFGBG
    try {
      delete process.env.COLORFGBG
      expect(resolveThemeEntry('auto', undefined).id).toBe('dark')
      process.env.COLORFGBG = '0;15'
      expect(resolveThemeEntry('auto', undefined).id).toBe('light')
    } finally {
      if (previous === undefined) delete process.env.COLORFGBG
      else process.env.COLORFGBG = previous
    }
    // A custom registry entry resolves by id like any built-in.
    const custom: ThemeMeta[] = [
      ...BUILTIN_THEMES,
      { ...findTheme('tokyo-night')!, id: 'my-tokyo', name: 'My Tokyo', polarity: 'dark' },
    ]
    expect(resolveThemeEntry('my-tokyo', 'light', custom).id).toBe('my-tokyo')
  })

  it('maps layout styles to rails and exposes the allowed value lists', () => {
    expect(turnRailById('freehand')).toBe(FREEHAND_RAIL)
    expect(turnRailById('spineless')).toBe(SPINELESS_RAIL)
    expect(turnRailById(undefined)).toBe(FREEHAND_RAIL)
    expect(turnRailById('bogus')).toBe(FREEHAND_RAIL)
    expect(TURN_RAIL_STYLES).toEqual(['freehand', 'spineless'])
    expect(TIMELINE_RAIL_MODES).toEqual(['auto', 'off'])
    expect(BANNER_STYLES).toEqual(['full', 'compact', 'hidden'])
    expect(DENSITY_STYLES).toEqual(['comfortable', 'compact'])
    expect(FOOTER_STYLES).toEqual(['full', 'minimal'])
  })
})
