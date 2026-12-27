import { mkdtempSync, mkdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { configPath, loadConfigDefault, loadTargets, resolveAddDirs, resolveTarget } from '../src/config.js'
import { loadNotifyConfig, loadNotifyMode, saveNotifyMode } from '../src/state/config.js'
import { loadThemeConfig } from '../src/ui/custom-themes.js'

describe('targets', () => {
  it('has the two built-ins and a default target', () => {
    const env = { HOME: '/home/nobody', XDG_CONFIG_HOME: '/nonexistent/xdg' } as NodeJS.ProcessEnv
    const targets = loadTargets(env)
    expect(Object.keys(targets).sort()).toEqual(['dsh-tui', 'flare'])
    expect(resolveTarget({}, env)).toMatchObject({ name: 'dsh-tui', profile: 'dsh-tui', dshHome: '/home/nobody/.dsh', cwd: process.cwd() })
    expect(resolveTarget({ profile: 'flare' }, env)).toMatchObject({ name: 'flare', profile: 'flare' })
  })
  it('treats --profile as an ad-hoc target and applies overrides', () => {
    const env = { HOME: '/home/nobody', XDG_CONFIG_HOME: '/nonexistent/xdg' } as NodeJS.ProcessEnv
    const target = resolveTarget({ profile: 'web', provider: 'p', model: 'm', effort: 'low', cwd: '/tmp', dshHome: '~/custom' }, env)
    expect(target).toMatchObject({ name: 'web', profile: 'web', provider: 'p', model: 'm', effort: 'low', cwd: '/tmp', dshHome: '/home/nobody/custom' })
  })
  it('reads and merges user config over built-ins', () => {
    const home = mkdtempSync(join(tmpdir(), 'dsh-tui-config-'))
    const dir = join(home, '.config', 'dsh-tui')
    mkdirSync(dir, { recursive: true })
    mkdirSync(join(home, 'work'), { recursive: true })
    writeFileSync(join(dir, 'config.toml'), '[targets.flare]\nmodel = "other"\ncwd = "~/work"\n[targets.extra]\nprofile = "web"\n')
    const env = { HOME: home, XDG_CONFIG_HOME: join(home, '.config') } as NodeJS.ProcessEnv
    expect(configPath(env)).toBe(join(dir, 'config.toml'))
    const targets = loadTargets(env)
    expect(targets.flare).toMatchObject({ profile: 'flare', model: 'other' })
    expect(targets.extra).toMatchObject({ profile: 'web' })
    expect(resolveTarget({ profile: 'flare' }, env)).toMatchObject({ model: 'other', cwd: join(home, 'work') })
    expect(resolveTarget({ profile: 'flare', model: 'flag-model', cwd: '/tmp' }, env)).toMatchObject({ model: 'flag-model', cwd: '/tmp' })
  })
  it('falls back to an ad-hoc profile when no configured target has that name', () => {
    const env = { HOME: '/home/nobody', XDG_CONFIG_HOME: '/nonexistent/xdg' } as NodeJS.ProcessEnv
    expect(resolveTarget({ profile: 'nope' }, env)).toMatchObject({ name: 'nope', profile: 'nope' })
  })
  it('prefers a configured target and its profile alias over an ad-hoc profile', () => {
    const home = mkdtempSync(join(tmpdir(), 'dsh-tui-config-alias-'))
    const dir = join(home, '.config', 'dsh-tui')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'config.toml'), '[targets.quick]\nprofile = "custom"\nmodel = "fast"\n')
    const env = { HOME: home, XDG_CONFIG_HOME: join(home, '.config') } as NodeJS.ProcessEnv
    expect(resolveTarget({ profile: 'quick' }, env)).toMatchObject({ name: 'quick', profile: 'custom', model: 'fast' })
  })
  it('validates target entries and paths with actionable errors', () => {
    const home = mkdtempSync(join(tmpdir(), 'dsh-tui-config-bad-'))
    const dir = join(home, '.config', 'dsh-tui')
    mkdirSync(dir, { recursive: true })
    const env = { HOME: home, XDG_CONFIG_HOME: join(home, '.config') } as NodeJS.ProcessEnv
    const write = (body: string): void => { writeFileSync(join(dir, 'config.toml'), body) }
    write('[targets.flare]\nmodel = "x"\nbogus = 1\n')
    expect(() => loadTargets(env)).toThrow(/targets\.flare: unknown key "bogus"/)
    write('[targets.flare]\npatches = "one.yml"\n')
    expect(() => loadTargets(env)).toThrow(/patches must be an array of strings/)
    write('[targets.flare]\nenv = { KEY = 1 }\n')
    expect(() => loadTargets(env)).toThrow(/env must be a table of string values/)
    write('[targets.flare]\ncwd = 42\n')
    expect(() => loadTargets(env)).toThrow(/cwd must be a string/)
    write('not = [valid')
    expect(() => loadTargets(env)).toThrow(new RegExp(`config .*config\.toml`))
    write('[targets.extra]\nprofile = "web"\n')
    expect(() => resolveTarget({ cwd: join(home, 'missing') }, env)).toThrow(/does not exist or is not a directory/)
    write(`[targets.extra]\nprofile = "web"\npatches = ["${join(home, 'missing.yml')}"]\n`)
    expect(() => resolveTarget({ profile: 'extra' }, env)).toThrow(/patch .* does not exist/)
  })
})

describe('default target selection (DSH_TUI_PROFILE, config default)', () => {
  /** A hermetic config home holding one config.toml body. */
  const withConfig = (body: string): { env: NodeJS.ProcessEnv; home: string } => {
    const home = mkdtempSync(join(tmpdir(), 'dsh-tui-default-'))
    const dir = join(home, '.config', 'dsh-tui')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'config.toml'), body)
    return { env: { HOME: home, XDG_CONFIG_HOME: join(home, '.config') } as NodeJS.ProcessEnv, home }
  }
  const bare = { HOME: '/home/nobody', XDG_CONFIG_HOME: '/nonexistent/xdg' } as NodeJS.ProcessEnv

  it('falls back to dsh-tui when no flag, env var or config default names a target', () => {
    expect(loadConfigDefault(bare)).toBeUndefined()
    expect(resolveTarget({}, bare)).toMatchObject({ name: 'dsh-tui', profile: 'dsh-tui' })
    // A config with targets but no `default` keeps the built-in fallback.
    expect(resolveTarget({}, withConfig('[targets.quick]\nprofile = "custom"\n').env)).toMatchObject({ name: 'dsh-tui', profile: 'dsh-tui' })
  })

  it('uses the config top-level default when the flag and env var are absent or blank', () => {
    const { env } = withConfig('default = "flare"\n')
    expect(loadConfigDefault(env)).toBe('flare')
    expect(resolveTarget({}, env)).toMatchObject({ name: 'flare', profile: 'flare' })
    // Blank values at the higher tiers fall through instead of naming a "" target.
    expect(resolveTarget({ profile: '   ' }, { ...env, DSH_TUI_PROFILE: '  ' })).toMatchObject({ name: 'flare', profile: 'flare' })
  })

  it('prefers DSH_TUI_PROFILE over the config default, and the CLI flag over both', () => {
    const { env } = withConfig('default = "flare"\n[targets.quick]\nprofile = "custom"\nmodel = "fast"\n')
    const envWithVar = { ...env, DSH_TUI_PROFILE: 'quick' }
    expect(resolveTarget({}, envWithVar)).toMatchObject({ name: 'quick', profile: 'custom', model: 'fast' })
    expect(resolveTarget({ profile: 'flare' }, envWithVar)).toMatchObject({ name: 'flare', profile: 'flare' })
    // The flag is trimmed like the other tiers: `-p "  flare  "` names flare.
    expect(resolveTarget({ profile: '  flare  ' }, envWithVar)).toMatchObject({ name: 'flare', profile: 'flare' })
  })

  it('resolves a default naming a configured target or a direct dsh profile', () => {
    const custom = withConfig('default = "quick"\n[targets.quick]\nprofile = "custom"\nmodel = "fast"\n')
    expect(resolveTarget({}, custom.env)).toMatchObject({ name: 'quick', profile: 'custom', model: 'fast' })
    const direct = withConfig('default = "headless"\n')
    expect(resolveTarget({}, direct.env)).toMatchObject({ name: 'headless', profile: 'headless' })
  })

  it('rejects a non-string or blank default with a clear error', () => {
    const numeric = withConfig('default = 42\n')
    expect(() => loadConfigDefault(numeric.env)).toThrow(/"default" must be a non-empty string/)
    expect(() => loadTargets(numeric.env)).toThrow(/"default" must be a non-empty string/)
    expect(() => resolveTarget({}, numeric.env)).toThrow(/"default" must be a non-empty string/)
    const blank = withConfig('default = "   "\n')
    expect(() => resolveTarget({}, blank.env)).toThrow(/"default" must be a non-empty string/)
  })
})

describe('resolveAddDirs (--add-dir)', () => {
  it('resolves existing directories to canonical physical paths and dedupes in order', () => {
    const root = mkdtempSync(join(tmpdir(), 'dsh-tui-adddir-'))
    const a = join(root, 'a')
    const b = join(root, 'b')
    mkdirSync(a)
    mkdirSync(b)
    expect(resolveAddDirs([a, b, `${a}/.`])).toEqual([realpathSync(a), realpathSync(b)])
  })

  it('canonicalises a symlinked directory to its real path', () => {
    const root = mkdtempSync(join(tmpdir(), 'dsh-tui-adddir-link-'))
    const real = join(root, 'real')
    mkdirSync(real)
    const link = join(root, 'link')
    symlinkSync(real, link)
    expect(resolveAddDirs([link])).toEqual([realpathSync(real)])
  })

  it('expands ~ against the given environment', () => {
    const home = mkdtempSync(join(tmpdir(), 'dsh-tui-adddir-home-'))
    const work = join(home, 'work')
    mkdirSync(work)
    const env = { HOME: home } as NodeJS.ProcessEnv
    expect(resolveAddDirs(['~/work'], env)).toEqual([realpathSync(work)])
  })

  it('rejects a missing path, a plain file and an empty value with clear errors', () => {
    const root = mkdtempSync(join(tmpdir(), 'dsh-tui-adddir-bad-'))
    const file = join(root, 'file.txt')
    writeFileSync(file, 'not a directory\n')
    expect(() => resolveAddDirs([join(root, 'missing')])).toThrow(/--add-dir .* does not exist or is not a directory/)
    expect(() => resolveAddDirs([file])).toThrow(/--add-dir .* does not exist or is not a directory/)
    expect(() => resolveAddDirs(['   '])).toThrow(/--add-dir needs a directory path/)
  })

  it('yields an empty list when nothing was asked for', () => {
    expect(resolveAddDirs([])).toEqual([])
  })
})

describe('config.toml notify setting', () => {
  const withConfig = (body: string): { env: NodeJS.ProcessEnv; file: string } => {
    const home = mkdtempSync(join(tmpdir(), 'dsh-tui-notify-toml-'))
    const dir = join(home, '.config', 'dsh-tui')
    mkdirSync(dir, { recursive: true })
    const file = join(dir, 'config.toml')
    writeFileSync(file, body)
    return { env: { HOME: home, XDG_CONFIG_HOME: join(home, '.config') } as NodeJS.ProcessEnv, file }
  }

  it('round-trips a saved notify mode while preserving the rest of config.toml', () => {
    const { env, file } = withConfig('default = "flare"\n# keep\n[ui]\ntheme = "dark"\n')
    expect(loadNotifyMode(env)).toBe('auto')
    expect(saveNotifyMode('osc777', env)).toEqual({ ok: true })
    expect(loadNotifyConfig(env)).toEqual({ notify: 'osc777', configured: true, warnings: [] })
    expect(loadThemeConfig(env).ui.notify).toBe('osc777')
    const stored = readFileSync(file, 'utf8')
    expect(stored).toContain('# keep')
    expect(stored).toContain('theme = "dark"')
    expect(stored).toContain('notify = "osc777"')
  })

  it('falls back to auto on an invalid value with a warning', () => {
    const { env } = withConfig('[ui]\nnotify = "loud"\n')
    const loaded = loadNotifyConfig(env)
    expect(loaded.notify).toBe('auto')
    expect(loaded.warnings.some(line => line.includes('ui.notify'))).toBe(true)
    expect(loadThemeConfig(env).ui.notify).toBe('auto')
  })
})
