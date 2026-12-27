import { chmodSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import {
  BUILTIN_THEMES,
  PALETTE_TOKEN_KEYS,
  findTheme,
  isDark,
  isHexColor,
  resolveThemeEntry,
} from '../src/ui/theme.js'
import {
  MAX_CUSTOM_THEMES,
  MAX_THEME_CONFIG_BYTES,
  loadThemeConfig,
} from '../src/ui/custom-themes.js'
import { loadPreferences, preferencesPath, savePreferences } from '../src/state/preferences.js'

/** A scratch HOME with XDG dirs and the config path inside it. */
function scratch(): { home: string; env: NodeJS.ProcessEnv; dir: string; file: string } {
  const home = mkdtempSync(join(tmpdir(), 'dsh-tui-themes-'))
  const env: NodeJS.ProcessEnv = {
    HOME: home,
    XDG_CONFIG_HOME: join(home, '.config'),
    XDG_STATE_HOME: join(home, 'state'),
  }
  const dir = join(home, '.config', 'dsh-tui')
  return { home, env, dir, file: join(dir, 'config.toml') }
}

function writeConfig(dir: string, file: string, body: string): void {
  mkdirSync(dir, { recursive: true })
  writeFileSync(file, body, 'utf8')
}

const BUILTIN_IDS = BUILTIN_THEMES.map(theme => theme.id)

describe('lazy config.toml theme loader (v0.6.3)', () => {
  it('returns the built-in registry alone when no config file exists', () => {
    const { env } = scratch()
    const result = loadThemeConfig(env)
    expect(result.registry.map(theme => theme.id)).toEqual(BUILTIN_IDS)
    expect(result.registry).toHaveLength(14)
    expect(result.custom.size).toBe(0)
    expect(result.ui).toEqual({})
    expect(result.autoPair).toEqual({})
    expect(result.warnings).toEqual([])
  })

  it('extends a built-in theme, overriding only the tokens the entry names', () => {
    const { env, dir, file } = scratch()
    writeConfig(dir, file, [
      '[themes.my-tokyo]',
      'name = "My Tokyo"',
      'description = "Tokyo Night with warmer accent"',
      'extends = "tokyo-night"',
      'accent = "#FF9E64"',
      'band = "#24283B"',
      '',
    ].join('\n'))
    const result = loadThemeConfig(env)
    expect(result.warnings).toEqual([])
    const base = findTheme('tokyo-night', BUILTIN_THEMES)!
    const custom = result.custom.get('my-tokyo')
    expect(custom).toBeDefined()
    expect(custom?.name).toBe('My Tokyo')
    expect(custom?.description).toBe('Tokyo Night with warmer accent')
    expect(custom?.polarity).toBe('dark')
    expect(custom?.palette.accent).toBe('#FF9E64')
    expect(custom?.palette.band).toBe('#24283B')
    // Every other token is the base palette's, unchanged.
    for (const token of PALETTE_TOKEN_KEYS) {
      if (token === 'accent' || token === 'band') continue
      expect(custom?.palette[token], token).toBe(base.palette[token])
    }
    // The registry is the built-ins followed by the validated custom themes.
    expect(result.registry.map(theme => theme.id)).toEqual([...BUILTIN_IDS, 'my-tokyo'])
    // The custom theme is resolvable by the same fuzzy lookup a built-in is.
    expect(findTheme('My-Tokyo', result.registry)?.id).toBe('my-tokyo')
  })

  it('defaults the description, name and base palette from the polarity', () => {
    const { env, dir, file } = scratch()
    writeConfig(dir, file, [
      '[themes.dim]',
      's1 = "#101010"',
      '',
      '[themes.paper]',
      'polarity = "light"',
      's1 = "#202020"',
      '',
      '[themes.plain]',
      'accent = "#123456"',
      '',
    ].join('\n'))
    const result = loadThemeConfig(env)
    expect(result.warnings).toEqual([])
    const dark = result.custom.get('dim')!
    const light = result.custom.get('paper')!
    const plain = result.custom.get('plain')!
    // No `extends`: the polarity selects the built-in base (FreeHand Dark / Light).
    expect(dark.polarity).toBe('dark')
    expect(dark.palette.text).toBe(findTheme('dark', BUILTIN_THEMES)!.palette.text)
    expect(dark.name).toBe('dim')
    expect(dark.description).toBe('Custom theme based on FreeHand Dark')
    expect(light.polarity).toBe('light')
    expect(light.palette.text).toBe(findTheme('light', BUILTIN_THEMES)!.palette.text)
    expect(light.description).toBe('Custom theme based on FreeHand Light')
    expect(plain.polarity).toBe('dark')
    expect(plain.palette.text).toBe(findTheme('dark', BUILTIN_THEMES)!.palette.text)
  })

  it('allows one custom theme to extend another and keeps the chain acyclic', () => {
    const { env, dir, file } = scratch()
    writeConfig(dir, file, [
      '[themes.child]',
      'extends = "parent"',
      'warn = "#ABCDEF"',
      '',
      '[themes.parent]',
      'extends = "nord"',
      'polarity = "light"',
      'accent = "#FF0000"',
      '',
      '[themes.loop-a]',
      'extends = "loop-b"',
      '',
      '[themes.loop-b]',
      'extends = "loop-a"',
      '',
      '[themes.self]',
      'extends = "self"',
      '',
    ].join('\n'))
    const result = loadThemeConfig(env)
    const child = result.custom.get('child')
    const parent = result.custom.get('parent')
    expect(parent).toBeDefined()
    expect(child).toBeDefined()
    // The parent's overrides (accent + polarity) reach the child through the chain.
    expect(parent?.polarity).toBe('light')
    expect(child?.polarity).toBe('light')
    expect(child?.palette.accent).toBe('#FF0000')
    expect(child?.palette.warn).toBe('#ABCDEF')
    expect(child?.palette.text).toBe(findTheme('nord', BUILTIN_THEMES)!.palette.text)
    // Cycles are refused non-fatally: neither theme loads and each is named in a warning.
    expect(result.custom.has('loop-a')).toBe(false)
    expect(result.custom.has('loop-b')).toBe(false)
    expect(result.custom.has('self')).toBe(false)
    expect(result.warnings.filter(line => line.includes('themes.loop-'))).toHaveLength(2)
    expect(result.warnings.some(line => line.includes('themes.loop-a') && /extends cycle/.test(line))).toBe(true)
    expect(result.warnings.some(line => line.includes('themes.self') && /extends cycle/.test(line))).toBe(true)
  })

  it('rejects non-hex tokens and other invalid entries with one warning each, keeping valid ones', () => {
    const { env, dir, file } = scratch()
    writeConfig(dir, file, [
      '[themes]',
      'not-a-table = "text"',
      '',
      '[themes.good]',
      'accent = "#00FF00"',
      '',
      '[themes.short-hex]',
      'accent = "#FFF"',
      '',
      '[themes.named]',
      'accent = "red"',
      '',
      '[themes.number]',
      'accent = 42',
      '',
      '[themes.unknown-token]',
      'accent = "#00FF00"',
      'accentt = "#00FF00"',
      '',
      '[themes.bad-polarity]',
      'polarity = "sideways"',
      '',
      '[themes.bad-name]',
      'name = ""',
      '',
      '[themes.bad-description]',
      'description = 5',
      '',
      '[themes.bad-extends]',
      'extends = "does-not-exist"',
      '',
    ].join('\n'))
    const result = loadThemeConfig(env)
    expect(result.custom.has('good')).toBe(true)
    expect(result.registry.map(theme => theme.id)).toEqual([...BUILTIN_IDS, 'good'])
    const reasonFor = (id: string): string => result.warnings.find(line => line.includes(`themes.${id}:`)) ?? ''
    expect(reasonFor('short-hex')).toMatch(/"accent" must be a #RRGGBB hex colour/)
    expect(reasonFor('named')).toMatch(/"accent" must be a #RRGGBB hex colour/)
    expect(reasonFor('number')).toMatch(/"accent" must be a #RRGGBB hex colour/)
    expect(reasonFor('unknown-token')).toMatch(/unknown key "accentt"/)
    expect(reasonFor('bad-polarity')).toMatch(/"polarity" must be one of/)
    expect(reasonFor('bad-name')).toMatch(/"name" must be a non-empty string/)
    expect(reasonFor('bad-description')).toMatch(/"description" must be a string/)
    expect(reasonFor('bad-extends')).toMatch(/extends "does-not-exist" does not name a built-in or custom theme/)
    expect(reasonFor('not-a-table')).toMatch(/must be a table/)
    for (const id of ['short-hex', 'named', 'number', 'unknown-token', 'bad-polarity', 'bad-name', 'bad-description', 'bad-extends', 'not-a-table']) {
      expect(result.custom.has(id), id).toBe(false)
    }
  })

  it('rejects malformed ids, reserved names and built-in collisions', () => {
    const { env, dir, file } = scratch()
    writeConfig(dir, file, [
      '[themes."my tokyo"]',
      'accent = "#00FF00"',
      '',
      '[themes.auto]',
      'accent = "#00FF00"',
      '',
      '[themes.dark]',
      'accent = "#00FF00"',
      '',
      '[themes.terminal]',
      'accent = "#00FF00"',
      '',
      '[themes.unique]',
      'accent = "#00FF00"',
      '',
      '[themes.Unique]',
      'accent = "#00FF00"',
      '',
    ].join('\n'))
    const result = loadThemeConfig(env)
    expect(result.registry.map(theme => theme.id)).toEqual([...BUILTIN_IDS, 'unique'])
    expect(result.warnings.some(line => line.includes('themes.my tokyo') && /not a valid theme id/.test(line))).toBe(true)
    expect(result.warnings.some(line => line.includes('themes.auto') && /reserved/.test(line))).toBe(true)
    expect(result.warnings.some(line => line.includes('themes.dark') && /reuses the built-in theme "dark"/.test(line))).toBe(true)
    expect(result.warnings.some(line => line.includes('themes.terminal') && /reuses the built-in theme "ansi"/.test(line))).toBe(true)
    expect(result.warnings.some(line => line.includes('themes.Unique') && /duplicates/.test(line))).toBe(true)
  })

  it('caps the number of custom themes at 64 and warns about the rest', () => {
    const { env, dir, file } = scratch()
    const blocks: string[] = []
    for (let index = 0; index < MAX_CUSTOM_THEMES + 6; index += 1) {
      blocks.push(`[themes.c${index}]`, 'accent = "#112233"', '')
    }
    writeConfig(dir, file, blocks.join('\n'))
    const result = loadThemeConfig(env)
    expect(result.custom.size).toBe(MAX_CUSTOM_THEMES)
    expect(result.registry).toHaveLength(14 + MAX_CUSTOM_THEMES)
    expect(result.registry.some(theme => theme.id === 'c63')).toBe(true)
    expect(result.registry.some(theme => theme.id === 'c64')).toBe(false)
    expect(result.warnings).toHaveLength(1)
    expect(result.warnings[0]).toMatch(new RegExp(`at most ${MAX_CUSTOM_THEMES} custom themes`))
  })

  it('skips an oversized config file whole and reads one just under the cap', () => {
    const { env, dir, file } = scratch()
    const table = '[themes.big]\naccent = "#00FF00"\n'
    const padding = `# ${'x'.repeat(MAX_THEME_CONFIG_BYTES)}\n`
    writeConfig(dir, file, padding + table)
    const skipped = loadThemeConfig(env)
    expect(skipped.custom.size).toBe(0)
    expect(skipped.registry.map(theme => theme.id)).toEqual(BUILTIN_IDS)
    expect(skipped.warnings).toHaveLength(1)
    expect(skipped.warnings[0]).toMatch(/larger than 256 KiB/)

    // A file at exactly the cap (comments are ignored by the parser) loads normally.
    const room = MAX_THEME_CONFIG_BYTES - table.length - 3
    const atCap = `# ${'x'.repeat(room)}\n${table}`
    expect(Buffer.byteLength(atCap, 'utf8')).toBe(MAX_THEME_CONFIG_BYTES)
    writeConfig(dir, file, atCap)
    const loaded = loadThemeConfig(env)
    expect(loaded.custom.has('big')).toBe(true)
    expect(loaded.warnings).toEqual([])
  })

  it('tolerates a malformed or unreadable config file with a single warning', () => {
    const { env, dir, file } = scratch()
    writeConfig(dir, file, 'not = [valid\n')
    const malformed = loadThemeConfig(env)
    expect(malformed.registry.map(theme => theme.id)).toEqual(BUILTIN_IDS)
    expect(malformed.warnings).toHaveLength(1)
    expect(malformed.warnings[0]).toMatch(/could not be parsed/)

    // A config.toml that is a directory cannot be read: still non-fatal, built-ins intact.
    const other = scratch()
    mkdirSync(join(other.dir, 'config.toml'), { recursive: true })
    const unreadable = loadThemeConfig(other.env)
    expect(unreadable.registry.map(theme => theme.id)).toEqual(BUILTIN_IDS)
    expect(unreadable.warnings).toHaveLength(1)
    expect(unreadable.warnings[0]).toMatch(/could not be parsed|could not be read/)
  })

  it('parses valid [ui] defaults beside default/profiles tables and ignores invalid keys', () => {
    const { env, dir, file } = scratch()
    writeConfig(dir, file, [
      'default = "flare"',
      '',
      '[profiles.flare]',
      'model = "other"',
      '',
      '[ui]',
      'theme = "Tokyo Night"',
      'darkTheme = "catppuccin-mocha"',
      'lightTheme = "Catppuccin Latte"',
      'rail = "spineless"',
      'timelineRail = "off"',
      'banner = "compact"',
      'density = "compact"',
      'footer = "minimal"',
      '',
    ].join('\n'))
    const result = loadThemeConfig(env)
    expect(result.warnings).toEqual([])
    expect(result.ui).toEqual({
      theme: 'tokyo-night',
      darkTheme: 'catppuccin-mocha',
      lightTheme: 'catppuccin-latte',
      rail: 'spineless',
      timelineRail: 'off',
      banner: 'compact',
      density: 'compact',
      footer: 'minimal',
    })
    expect(result.autoPair).toEqual({ darkTheme: 'catppuccin-mocha', lightTheme: 'catppuccin-latte' })
    // `auto` keeps the terminal-following preference.
    writeConfig(dir, file, '[ui]\ntheme = "auto"\n')
    expect(loadThemeConfig(env).ui.theme).toBe('auto')
  })

  it('can pair a custom theme in [ui] and warns about unknown or invalid [ui] values', () => {
    const { env, dir, file } = scratch()
    writeConfig(dir, file, [
      '[ui]',
      'theme = "mine"',
      'darkTheme = "My Custom"',
      'lightTheme = "ghost"',
      'rail = "spidery"',
      'banner = 3',
      'watermark = "on"',
      '',
      '[themes.mine]',
      'name = "My Custom"',
      'extends = "nord"',
      'accent = "#CCCCCC"',
      '',
    ].join('\n'))
    const result = loadThemeConfig(env)
    // A custom theme is a valid [ui] target, by id or display name.
    expect(result.ui.theme).toBe('mine')
    expect(result.ui.darkTheme).toBe('mine')
    expect(result.ui.lightTheme).toBeUndefined()
    expect(result.ui.rail).toBeUndefined()
    expect(result.ui.banner).toBeUndefined()
    expect(result.autoPair).toEqual({ darkTheme: 'mine' })
    expect(result.warnings.some(line => line.includes('ui.lightTheme') && /unknown theme "ghost"/.test(line))).toBe(true)
    expect(result.warnings.some(line => line.includes('ui.rail') && /must be one of freehand, spineless/.test(line))).toBe(true)
    expect(result.warnings.some(line => line.includes('ui.banner') && /must be one of full, compact, hidden/.test(line))).toBe(true)
    expect(result.warnings.some(line => line.includes('ui.watermark') && /unknown key/.test(line))).toBe(true)
  })

  it('warns once when "themes" or "ui" is not a table', () => {
    const { env, dir, file } = scratch()
    writeConfig(dir, file, 'themes = "nope"\nui = 7\n')
    const result = loadThemeConfig(env)
    expect(result.registry.map(theme => theme.id)).toEqual(BUILTIN_IDS)
    expect(result.ui).toEqual({})
    expect(result.warnings.some(line => /"themes" must be a table/.test(line))).toBe(true)
    expect(result.warnings.some(line => /"ui" must be a table/.test(line))).toBe(true)
  })

  it('lets a custom theme extend the terminal-native ansi palette', () => {
    const { env, dir, file } = scratch()
    writeConfig(dir, file, [
      '[themes.my-ansi]',
      'extends = "terminal"',
      'accent = "#FF00AA"',
      '',
    ].join('\n'))
    const result = loadThemeConfig(env)
    expect(result.warnings).toEqual([])
    const custom = result.custom.get('my-ansi')!
    expect(custom.polarity).toBe('adaptive')
    expect(custom.ansi).toBe(true)
    expect(custom.palette.accent).toBe('#FF00AA')
    // The inherited ANSI tokens stay non-hex; overridden tokens are hex.
    expect(isHexColor(custom.palette.code)).toBe(false)
    expect(custom.palette.code).toBe(findTheme('ansi', BUILTIN_THEMES)!.palette.code)
  })

  it('resolves a deleted custom theme id to auto without touching preferences.json', () => {
    const { env, dir, file } = scratch()
    writeConfig(dir, file, [
      '[ui]',
      'darkTheme = "tokyo-night"',
      '',
      '[themes.temporary]',
      'extends = "nord"',
      'accent = "#00FF00"',
      '',
    ].join('\n'))
    expect(savePreferences({ theme: 'temporary' }, env)).toEqual({ ok: true })
    const before = readFileSync(preferencesPath(env), 'utf8')
    // While the custom theme exists, the saved preference pins it.
    const withTheme = loadThemeConfig(env)
    expect(resolveThemeEntry('temporary', 'dark', withTheme.registry, withTheme.autoPair).id).toBe('temporary')

    // The user later deletes the custom theme from config.toml.
    writeConfig(dir, file, '[ui]\ndarkTheme = "tokyo-night"\n')
    const without = loadThemeConfig(env)
    expect(without.custom.has('temporary')).toBe(false)
    expect(without.warnings).toEqual([])
    // The stale id falls back exactly like `auto` — the configured dark pairing, or light.
    expect(resolveThemeEntry('temporary', 'dark', without.registry, without.autoPair).id).toBe('tokyo-night')
    expect(resolveThemeEntry('temporary', 'light', without.registry, without.autoPair).id).toBe('light')
    // preferences.json keeps the saved id until the user saves a new choice.
    expect(readFileSync(preferencesPath(env), 'utf8')).toBe(before)
    expect(loadPreferences(env).prefs.theme).toBe('temporary')
  })

  it('keeps the loader out of the CLI fast paths (dst --version, exec, probe, raw)', () => {
    const sources = ['src/cli.ts', 'src/commands/exec.ts', 'src/commands/probe.ts', 'src/commands/raw.ts']
    for (const relative of sources) {
      const source = readFileSync(fileURLToPath(new URL(`../${relative}`, import.meta.url)), 'utf8')
      // No static or dynamic edge from any non-TUI entry point into the theme loader or
      // the theme registry: only `src/tui.tsx` (the interactive startup) may load them.
      expect(source, `${relative} imports ui/custom-themes`).not.toMatch(/from ['"][^'"]*ui\/custom-themes\.js['"]/)
      expect(source, `${relative} imports ui/theme`).not.toMatch(/from ['"][^'"]*ui\/theme\.js['"]/)
    }
  })

  it('registers a custom theme polarity so isDark answers for ANSI-token palettes (M4)', () => {
    const { env, dir, file } = scratch()
    writeConfig(dir, file, '[themes.my-ansi-light]\nextends = "ansi"\npolarity = "light"\n')
    const result = loadThemeConfig(env)
    const custom = result.custom.get('my-ansi-light')
    expect(custom).toBeDefined()
    // The extended palette still carries the ANSI theme's empty (terminal default) foreground.
    expect(isHexColor(custom!.palette.text)).toBe(false)
    const previous = process.env.COLORFGBG
    try {
      process.env.COLORFGBG = '0;0' // a dark terminal background
      // Without the polarity registration this fell back to the terminal and said `true`.
      expect(isDark(custom!.palette)).toBe(false)
      process.env.COLORFGBG = '0;15' // a light terminal background
      const darkResult = loadThemeConfig(env)
      writeConfig(dir, file, '[themes.my-ansi-dark]\nextends = "ansi"\npolarity = "dark"\n')
      const darkCustom = loadThemeConfig(env).custom.get('my-ansi-dark')
      expect(darkCustom).toBeDefined()
      expect(darkResult.custom.get('my-ansi-light')).toBeDefined()
      expect(isDark(darkCustom!.palette)).toBe(true)
    } finally {
      if (previous === undefined) delete process.env.COLORFGBG
      else process.env.COLORFGBG = previous
    }
  })

  it('does not throw on a config file the process may not read', () => {
    const { env, dir, file } = scratch()
    writeConfig(dir, file, '[themes.nope]\naccent = "#00FF00"\n')
    chmodSync(file, 0o000)
    try {
      const result = loadThemeConfig(env)
      // Root ignores the mode bits and reads the file; either way nothing throws and the
      // built-ins are always present.
      expect(result.registry.slice(0, BUILTIN_IDS.length).map(theme => theme.id)).toEqual(BUILTIN_IDS)
      if (result.custom.size === 0) {
        expect(result.warnings).toHaveLength(1)
        expect(result.warnings[0]).toMatch(/could not be parsed|could not be read/)
      }
    } finally {
      chmodSync(file, 0o600)
    }
  })
})
