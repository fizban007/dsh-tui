import { mkdtempSync, mkdirSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { configPath, loadConfigDefault, loadProfiles, resolveAddDirs, resolveProfile } from '../src/config.js'
import { loadThemeConfig } from '../src/ui/custom-themes.js'

describe('profiles', () => {
  it('has the two built-ins and a default profile', () => {
    const env = { HOME: '/home/nobody', XDG_CONFIG_HOME: '/nonexistent/xdg' } as NodeJS.ProcessEnv
    const profiles = loadProfiles(env)
    expect(Object.keys(profiles).sort()).toEqual(['dsh-tui', 'flare'])
    expect(profiles['dsh-tui']).toEqual({ dshProfile: 'dsh-tui' })
    expect(profiles.flare).toEqual({ dshProfile: 'flare' })
    expect(resolveProfile({}, env)).toMatchObject({ name: 'dsh-tui', dshProfile: 'dsh-tui', dshHome: '/home/nobody/.dsh', cwd: process.cwd() })
    expect(resolveProfile({ profile: 'flare' }, env)).toMatchObject({ name: 'flare', dshProfile: 'flare' })
  })

  it('treats --profile as an ad-hoc profile and applies overrides', () => {
    const env = { HOME: '/home/nobody', XDG_CONFIG_HOME: '/nonexistent/xdg' } as NodeJS.ProcessEnv
    const profile = resolveProfile({ profile: 'web', provider: 'p', model: 'm', effort: 'low', cwd: '/tmp', dshHome: '~/custom' }, env)
    expect(profile).toMatchObject({ name: 'web', dshProfile: 'web', provider: 'p', model: 'm', effort: 'low', cwd: '/tmp', dshHome: '/home/nobody/custom' })
  })

  it('reads and merges user config over built-ins', () => {
    const home = mkdtempSync(join(tmpdir(), 'dsh-tui-config-'))
    const dir = join(home, '.config', 'dsh-tui')
    mkdirSync(dir, { recursive: true })
    mkdirSync(join(home, 'work'), { recursive: true })
    writeFileSync(join(dir, 'config.toml'), '[profiles.flare]\nmodel = "other"\ncwd = "~/work"\n[profiles.extra]\ndshProfile = "web"\n')
    const env = { HOME: home, XDG_CONFIG_HOME: join(home, '.config') } as NodeJS.ProcessEnv
    expect(configPath(env)).toBe(join(dir, 'config.toml'))
    const profiles = loadProfiles(env)
    expect(profiles.flare).toMatchObject({ dshProfile: 'flare', model: 'other' })
    expect(profiles.extra).toMatchObject({ dshProfile: 'web' })
    expect(resolveProfile({ profile: 'flare' }, env)).toMatchObject({ dshProfile: 'flare', model: 'other', cwd: join(home, 'work') })
    expect(resolveProfile({ profile: 'flare', model: 'flag-model', cwd: '/tmp' }, env)).toMatchObject({ model: 'flag-model', cwd: '/tmp' })
  })

  it('defaults dshProfile to the profile name and supports explicit aliasing', () => {
    const home = mkdtempSync(join(tmpdir(), 'dsh-tui-config-alias-'))
    const dir = join(home, '.config', 'dsh-tui')
    mkdirSync(dir, { recursive: true })
    writeFileSync(
      join(dir, 'config.toml'),
      '[profiles.plain]\nmodel = "m"\n[profiles.quick]\ndshProfile = "flare"\nmodel = "fast"\n',
    )
    const env = { HOME: home, XDG_CONFIG_HOME: join(home, '.config') } as NodeJS.ProcessEnv
    // Omitted dshProfile defaults to the profile's own name.
    expect(loadProfiles(env).plain).toEqual({ dshProfile: 'plain', model: 'm' })
    expect(resolveProfile({ profile: 'plain' }, env)).toMatchObject({ name: 'plain', dshProfile: 'plain', model: 'm' })
    // Explicit dshProfile aliases another dsh profile, including a built-in one like flare.
    expect(loadProfiles(env).quick).toMatchObject({ dshProfile: 'flare', model: 'fast' })
    expect(resolveProfile({ profile: 'quick' }, env)).toMatchObject({ name: 'quick', dshProfile: 'flare', model: 'fast' })
  })

  it('falls back to an ad-hoc profile when no configured profile has that name', () => {
    const env = { HOME: '/home/nobody', XDG_CONFIG_HOME: '/nonexistent/xdg' } as NodeJS.ProcessEnv
    expect(resolveProfile({ profile: 'nope' }, env)).toMatchObject({ name: 'nope', dshProfile: 'nope' })
  })

  it('prefers a configured profile and its dshProfile alias over an ad-hoc profile', () => {
    const home = mkdtempSync(join(tmpdir(), 'dsh-tui-config-alias-override-'))
    const dir = join(home, '.config', 'dsh-tui')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'config.toml'), '[profiles.quick]\ndshProfile = "custom"\nmodel = "fast"\n')
    const env = { HOME: home, XDG_CONFIG_HOME: join(home, '.config') } as NodeJS.ProcessEnv
    expect(resolveProfile({ profile: 'quick' }, env)).toMatchObject({ name: 'quick', dshProfile: 'custom', model: 'fast' })
  })

  it('rejects legacy [targets.<name>] tables with a clear migration error', () => {
    const home = mkdtempSync(join(tmpdir(), 'dsh-tui-config-legacy-'))
    const dir = join(home, '.config', 'dsh-tui')
    mkdirSync(dir, { recursive: true })
    const env = { HOME: home, XDG_CONFIG_HOME: join(home, '.config') } as NodeJS.ProcessEnv
    const write = (body: string): void => { writeFileSync(join(dir, 'config.toml'), body) }

    write('[targets.flare]\nprofile = "flare"\n')
    expect(() => loadProfiles(env)).toThrow(/\[targets\.<name>\] was renamed to \[profiles\.<name>\]/)
    expect(() => loadProfiles(env)).toThrow(/rename \[targets\.\*\] to \[profiles\.\*\]/)
    expect(() => loadProfiles(env)).toThrow(/use "dshProfile" inside a profile table/)
    expect(() => resolveProfile({ profile: 'flare' }, env)).toThrow(/\[targets\.<name>\] was renamed to \[profiles\.<name>\]/)
    // A non-table top-level `targets` still triggers the rename error, never a silent fallback.
    write('targets = "not a table"\n')
    expect(() => loadProfiles(env)).toThrow(/\[targets\.<name>\] was renamed to \[profiles\.<name>\]/)
  })

  it('rejects an inner profile key inside [profiles.<name>] and points to dshProfile', () => {
    const home = mkdtempSync(join(tmpdir(), 'dsh-tui-config-inner-profile-'))
    const dir = join(home, '.config', 'dsh-tui')
    mkdirSync(dir, { recursive: true })
    const env = { HOME: home, XDG_CONFIG_HOME: join(home, '.config') } as NodeJS.ProcessEnv
    const write = (body: string): void => { writeFileSync(join(dir, 'config.toml'), body) }

    write('[profiles.quick]\nprofile = "custom"\nmodel = "fast"\n')
    expect(() => loadProfiles(env)).toThrow(/config .*config\.toml: profiles\.quick\.profile was renamed to dshProfile/)
    expect(() => loadProfiles(env)).toThrow(/dshProfile/)
    expect(() => resolveProfile({ profile: 'quick' }, env)).toThrow(/profiles\.quick\.profile was renamed to dshProfile/)
  })

  it('validates profile entries and paths with actionable errors', () => {
    const home = mkdtempSync(join(tmpdir(), 'dsh-tui-config-bad-'))
    const dir = join(home, '.config', 'dsh-tui')
    mkdirSync(dir, { recursive: true })
    const env = { HOME: home, XDG_CONFIG_HOME: join(home, '.config') } as NodeJS.ProcessEnv
    const write = (body: string): void => { writeFileSync(join(dir, 'config.toml'), body) }
    write('[profiles.flare]\nmodel = "x"\nbogus = 1\n')
    expect(() => loadProfiles(env)).toThrow(/profiles\.flare: unknown key "bogus"/)
    write('[profiles.flare]\npatches = "one.yml"\n')
    expect(() => loadProfiles(env)).toThrow(/patches must be an array of strings/)
    write('[profiles.flare]\nenv = { KEY = 1 }\n')
    expect(() => loadProfiles(env)).toThrow(/env must be a table of string values/)
    write('[profiles.flare]\ncwd = 42\n')
    expect(() => loadProfiles(env)).toThrow(/cwd must be a string/)
    write('[profiles.flare]\ndshProfile = "  "\n')
    expect(() => loadProfiles(env)).toThrow(/dshProfile must be a non-empty string/)
    write('[profiles.flare]\ndshProfile = 42\n')
    expect(() => loadProfiles(env)).toThrow(/dshProfile must be a string/)
    write('not = [valid')
    expect(() => loadProfiles(env)).toThrow(new RegExp(`config .*config\.toml`))
    write('[profiles.extra]\ndshProfile = "web"\n')
    expect(() => resolveProfile({ cwd: join(home, 'missing') }, env)).toThrow(/does not exist or is not a directory/)
    write(`[profiles.extra]\ndshProfile = "web"\npatches = ["${join(home, 'missing.yml')}"]\n`)
    expect(() => resolveProfile({ profile: 'extra' }, env)).toThrow(/patch .* does not exist/)
  })
})

describe('default profile selection (DSH_TUI_PROFILE, config default)', () => {
  /** A hermetic config home holding one config.toml body. */
  const withConfig = (body: string): { env: NodeJS.ProcessEnv; home: string } => {
    const home = mkdtempSync(join(tmpdir(), 'dsh-tui-default-'))
    const dir = join(home, '.config', 'dsh-tui')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'config.toml'), body)
    return { env: { HOME: home, XDG_CONFIG_HOME: join(home, '.config') } as NodeJS.ProcessEnv, home }
  }
  const bare = { HOME: '/home/nobody', XDG_CONFIG_HOME: '/nonexistent/xdg' } as NodeJS.ProcessEnv

  it('falls back to dsh-tui when no flag, env var or config default names a profile', () => {
    expect(loadConfigDefault(bare)).toBeUndefined()
    expect(resolveProfile({}, bare)).toMatchObject({ name: 'dsh-tui', dshProfile: 'dsh-tui' })
    // A config with profiles but no `default` keeps the built-in fallback.
    expect(resolveProfile({}, withConfig('[profiles.quick]\ndshProfile = "custom"\n').env)).toMatchObject({ name: 'dsh-tui', dshProfile: 'dsh-tui' })
  })

  it('uses the config top-level default when the flag and env var are absent or blank', () => {
    const { env } = withConfig('default = "flare"\n')
    expect(loadConfigDefault(env)).toBe('flare')
    expect(resolveProfile({}, env)).toMatchObject({ name: 'flare', dshProfile: 'flare' })
    // Blank values at the higher tiers fall through instead of naming a "" profile.
    expect(resolveProfile({ profile: '   ' }, { ...env, DSH_TUI_PROFILE: '  ' })).toMatchObject({ name: 'flare', dshProfile: 'flare' })
  })

  it('prefers DSH_TUI_PROFILE over the config default, and the CLI flag over both', () => {
    const { env } = withConfig('default = "flare"\n[profiles.quick]\ndshProfile = "custom"\nmodel = "fast"\n')
    const envWithVar = { ...env, DSH_TUI_PROFILE: 'quick' }
    expect(resolveProfile({}, envWithVar)).toMatchObject({ name: 'quick', dshProfile: 'custom', model: 'fast' })
    expect(resolveProfile({ profile: 'flare' }, envWithVar)).toMatchObject({ name: 'flare', dshProfile: 'flare' })
    // The flag is trimmed like the other tiers: `-p "  flare  "` names flare.
    expect(resolveProfile({ profile: '  flare  ' }, envWithVar)).toMatchObject({ name: 'flare', dshProfile: 'flare' })
  })

  it('resolves a default naming a configured profile or a direct dsh profile', () => {
    const custom = withConfig('default = "quick"\n[profiles.quick]\ndshProfile = "custom"\nmodel = "fast"\n')
    expect(resolveProfile({}, custom.env)).toMatchObject({ name: 'quick', dshProfile: 'custom', model: 'fast' })
    const direct = withConfig('default = "headless"\n')
    expect(resolveProfile({}, direct.env)).toMatchObject({ name: 'headless', dshProfile: 'headless' })
  })

  it('rejects a non-string or blank default with a clear error', () => {
    const numeric = withConfig('default = 42\n')
    expect(() => loadConfigDefault(numeric.env)).toThrow(/"default" must be a non-empty string/)
    expect(() => loadProfiles(numeric.env)).toThrow(/"default" must be a non-empty string/)
    expect(() => resolveProfile({}, numeric.env)).toThrow(/"default" must be a non-empty string/)
    const blank = withConfig('default = "   "\n')
    expect(() => resolveProfile({}, blank.env)).toThrow(/"default" must be a non-empty string/)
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

  it('reads [ui] notify as a validated read-only default beside the other UI knobs', () => {
    const { env } = withConfig('default = "flare"\n# keep\n[ui]\ntheme = "dark"\nnotify = "osc777"\n')
    const loaded = loadThemeConfig(env)
    expect(loaded.ui.theme).toBe('dark')
    expect(loaded.ui.notify).toBe('osc777')
    expect(loaded.warnings).toEqual([])
  })

  it('falls back to auto on an invalid value with a warning and ignores a top-level notify key', () => {
    const { env } = withConfig('[ui]\nnotify = "loud"\n')
    const loaded = loadThemeConfig(env)
    expect(loaded.ui.notify).toBe('auto')
    expect(loaded.warnings.some(line => line.includes('ui.notify'))).toBe(true)

    const topLevel = withConfig('notify = "osc9"\n')
    expect(loadThemeConfig(topLevel.env).ui.notify).toBeUndefined()
    expect(loadThemeConfig(topLevel.env).warnings).toEqual([])
  })

  it('reads [ui] timestamps as a validated read-only boolean default', () => {
    const valid = withConfig('[ui]\ntimestamps = true\n')
    const loaded = loadThemeConfig(valid.env)
    expect(loaded.ui.timestamps).toBe(true)
    expect(loaded.warnings).toEqual([])
    const off = withConfig('[ui]\ntimestamps = false\n')
    expect(loadThemeConfig(off.env).ui.timestamps).toBe(false)

    for (const bad of ['"yes"', '1', '3.5', '[]', '{}']) {
      const invalid = withConfig(`[ui]\ntimestamps = ${bad}\n`)
      const result = loadThemeConfig(invalid.env)
      expect(result.ui.timestamps, bad).toBeUndefined()
      expect(result.warnings.some(line => line.includes('ui.timestamps')), bad).toBe(true)
    }
    // A top-level timestamps key is not a [ui] default and is ignored silently.
    const topLevel = withConfig('timestamps = true\n')
    expect(loadThemeConfig(topLevel.env).ui.timestamps).toBeUndefined()
    expect(loadThemeConfig(topLevel.env).warnings).toEqual([])
  })
})
