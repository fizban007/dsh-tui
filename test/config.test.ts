import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { configPath, loadTargets, resolveTarget } from '../src/config.js'

describe('targets', () => {
  it('has the three built-ins and a default target', () => {
    const env = { HOME: '/home/nobody', XDG_CONFIG_HOME: '/nonexistent/xdg' } as NodeJS.ProcessEnv
    const targets = loadTargets(env)
    expect(Object.keys(targets).sort()).toEqual(['dsh-tui', 'flare', 'freehand'])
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
    writeFileSync(join(dir, 'config.toml'), '[targets.quick]\nprofile = "freehand"\nmodel = "fast"\n')
    const env = { HOME: home, XDG_CONFIG_HOME: join(home, '.config') } as NodeJS.ProcessEnv
    expect(resolveTarget({ profile: 'quick' }, env)).toMatchObject({ name: 'quick', profile: 'freehand', model: 'fast' })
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
