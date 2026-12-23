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
    expect(resolveTarget({}, env)).toMatchObject({ name: 'flare', profile: 'flare', dshHome: '/home/nobody/.dsh', cwd: process.cwd() })
    expect(resolveTarget({ target: 'dsh-tui' }, env)).toMatchObject({ profile: 'dsh-tui' })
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
    writeFileSync(join(dir, 'config.toml'), '[targets.flare]\nmodel = "other"\ncwd = "~/work"\n[targets.extra]\nprofile = "web"\n')
    const env = { HOME: home, XDG_CONFIG_HOME: join(home, '.config') } as NodeJS.ProcessEnv
    expect(configPath(env)).toBe(join(dir, 'config.toml'))
    const targets = loadTargets(env)
    expect(targets.flare).toMatchObject({ profile: 'flare', model: 'other' })
    expect(targets.extra).toMatchObject({ profile: 'web' })
    expect(resolveTarget({ target: 'flare' }, env)).toMatchObject({ model: 'other', cwd: join(home, 'work') })
  })
  it('rejects unknown target names', () => {
    const env = { HOME: '/home/nobody', XDG_CONFIG_HOME: '/nonexistent/xdg' } as NodeJS.ProcessEnv
    expect(() => resolveTarget({ target: 'nope' }, env)).toThrow(/unknown target/)
  })
})
