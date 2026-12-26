import { mkdtempSync, mkdirSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { configPath, loadTargets, resolveAddDirs, resolveTarget } from '../src/config.js'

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
