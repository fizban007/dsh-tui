import { describe, expect, it } from 'vitest'
import {
  commandGroups, isNativeCommand, menuMatches, mergeProfileCommands, parseSlash, resolveCommand,
  shownCommands, type CommandSpec,
} from '../src/core/commands.js'

const BTW: CommandSpec = { name: '/btw', about: 'side question', group: 'Conversation', kind: 'local' }

describe('slash commands', () => {
  it('parses a command and its arguments', () => {
    expect(parseSlash('/model')).toEqual({ name: '/model', args: '' })
    expect(parseSlash('  /permission danger-full-access ')).toEqual({ name: '/permission', args: 'danger-full-access' })
    expect(parseSlash('/plan write the tests')).toEqual({ name: '/plan', args: 'write the tests' })
    expect(parseSlash('hello')).toBeUndefined()
    expect(parseSlash('/')).toBeUndefined()
  })
  it('resolves aliases and native commands', () => {
    expect(resolveCommand('/exit')?.name).toBe('/quit')
    expect(resolveCommand('/clear')?.name).toBe('/new')
    expect(resolveCommand('/cd')?.name).toBe('/cwd')
    expect(resolveCommand('/fork')?.name).toBe('/fork')
    expect(resolveCommand('/branch')?.name).toBe('/fork')
    expect(isNativeCommand('/fork')).toBe(false)
    expect(isNativeCommand('/branch')).toBe(false)
    expect(resolveCommand('/resume')?.name).toBe('/resume')
    expect(resolveCommand('/sessions')?.name).toBe('/sessions')
    expect(resolveCommand('/preset')?.name).toBe('/preset')
    expect(resolveCommand('/nope')).toBeUndefined()
    expect(isNativeCommand('/plan')).toBe(true)
    expect(isNativeCommand('/permission')).toBe(true)
    expect(isNativeCommand('/model')).toBe(false)
  })
  it('parses mixed-case and CJK dsh command tokens (M1)', () => {
    // dsh resolves its builtin commands by canonical lowercase name, so a mixed-case
    // spelling must parse to the lowercase slash.
    expect(parseSlash('/Permission danger-full-access')).toEqual({ name: '/permission', args: 'danger-full-access' })
    expect(parseSlash('/Compact')).toEqual({ name: '/compact', args: '' })
    expect(parseSlash('/Plan make a plan')).toEqual({ name: '/plan', args: 'make a plan' })
    const mixedPermission = parseSlash('/Permission danger-full-access')
    expect(mixedPermission === undefined ? undefined : isNativeCommand(mixedPermission.name)).toBe(true)

    // The Chinese command tokens dsh itself accepts parse as commands and resolve through
    // `ALIASES` to the canonical slash, so the profile rows and per-command rules apply.
    expect(parseSlash('/权限 danger-full-access')).toEqual({ name: '/权限', args: 'danger-full-access' })
    expect(resolveCommand('/权限')?.name).toBe('/permission')
    expect(resolveCommand('/压缩')?.name).toBe('/compact')
    expect(resolveCommand('/计划')?.name).toBe('/plan')
    expect(resolveCommand('/目标')?.name).toBe('/goal')
    expect(resolveCommand('/导出')?.name).toBe('/export')
    for (const alias of ['/权限', '/压缩', '/计划', '/目标']) {
      expect(isNativeCommand(alias), alias).toBe(true)
    }
    // `/export` is a local command, so its Chinese token is not a native command.
    expect(resolveCommand('/导出')?.kind).toBe('local')
    expect(isNativeCommand('/导出')).toBe(false)
    // An unknown CJK token still parses as a command token but resolves to nothing.
    expect(parseSlash('/未知 x')).toEqual({ name: '/未知', args: 'x' })
    expect(resolveCommand('/未知')).toBeUndefined()
    // A bare slash and ordinary text stay non-commands.
    expect(parseSlash('/')).toBeUndefined()
    expect(parseSlash('压缩')).toBeUndefined()
  })
  it('offers slash-menu matches for an unfinished token only', () => {
    expect(menuMatches('/').map(command => command.name)).toContain('/model')
    expect(menuMatches('/mo').map(command => command.name)).toEqual(['/model', '/mouse'])
    expect(menuMatches('/fork').map(command => command.name)).toEqual(['/fork'])
    expect(menuMatches('/rew').map(command => command.name)).toEqual(['/rewind'])
    expect(resolveCommand('/rewind')?.kind).toBe('local')
    expect(isNativeCommand('/rewind')).toBe(false)
    expect(menuMatches('/mod').map(command => command.name)).toEqual(['/model'])
    expect(menuMatches('/model ')).toEqual([])
    expect(menuMatches('hello /model')).toEqual([])
  })
  it('hides native commands the attached profile cannot serve', () => {
    const available = new Set(['/compact', '/permission'])
    expect(menuMatches('/pl', available).map(command => command.name)).not.toContain('/plan')
    expect(menuMatches('/go', available)).toEqual([])
    expect(menuMatches('/pl').map(command => command.name)).toContain('/plan')
    expect(shownCommands(available).filter(command => command.kind === 'native').map(command => command.name)).toEqual(['/compact', '/permission'])
    expect(shownCommands(available).some(command => command.name === '/sessions')).toBe(true)
  })
  it('knows no profile-owned commands of its own', () => {
    // `/btw` belongs to the Flare profile now: the core only sees it through `extraCommands`.
    expect(resolveCommand('/btw')).toBeUndefined()
    expect(shownCommands().some(command => command.name === '/btw')).toBe(false)
    expect(menuMatches('/bt').map(command => command.name)).toEqual([])
  })
  it('threads a profile\'s own commands through resolve, shown, menu and help groups', () => {
    expect(resolveCommand('/btw', [BTW])?.name).toBe('/btw')
    expect(shownCommands(undefined, [BTW]).some(command => command.name === '/btw')).toBe(true)
    expect(menuMatches('/bt', undefined, [BTW]).map(command => command.name)).toEqual(['/btw'])
    // An extra command joins the group it names, so `/help` shows it under Conversation.
    const conversation = commandGroups([BTW]).find(group => group.group === 'Conversation')
    expect(conversation?.commands.map(command => command.name)).toEqual(['/copy', '/thinking', '/btw'])
    // Unknown group: appended as its own section.
    const extra: CommandSpec = { name: '/servers', about: 'pick a server', group: 'Servers', kind: 'local' }
    expect(commandGroups([extra]).at(-1)).toEqual({ group: 'Servers', commands: [extra] })
  })
  it('offers /theme and /config in the Setup group', () => {
    const setup = commandGroups().find(group => group.group === 'Setup')
    const names = setup?.commands.map(command => command.name) ?? []
    expect(names).toContain('/theme')
    expect(names).toContain('/config')
    expect(resolveCommand('/theme')?.kind).toBe('local')
    expect(resolveCommand('/config')?.kind).toBe('local')
    expect(isNativeCommand('/theme')).toBe(false)
    expect(isNativeCommand('/config')).toBe(false)
    // Both are reachable from the slash menu on their own prefixes.
    expect(menuMatches('/the').map(command => command.name)).toEqual(['/theme'])
    expect(menuMatches('/con').map(command => command.name)).toEqual(['/context', '/config'])
    expect(shownCommands().some(command => command.name === '/config')).toBe(true)
    expect(shownCommands().some(command => command.name === '/context')).toBe(true)
    expect(resolveCommand('/context')?.group).toBe('Session')
    expect(resolveCommand('/context')?.kind).toBe('local')
  })
  it('offers /timestamps as a local Setup command', () => {
    const setup = commandGroups().find(group => group.group === 'Setup')
    expect(setup?.commands.map(command => command.name)).toContain('/timestamps')
    expect(resolveCommand('/timestamps')).toMatchObject({ name: '/timestamps', group: 'Setup', kind: 'local' })
    expect(resolveCommand('/timestamps')?.about).toContain('/timestamps [on|off]')
    expect(parseSlash('/timestamps on')).toEqual({ name: '/timestamps', args: 'on' })
    expect(parseSlash('/timestamps off')).toEqual({ name: '/timestamps', args: 'off' })
    expect(isNativeCommand('/timestamps')).toBe(false)
    expect(menuMatches('/time').map(command => command.name)).toEqual(['/timestamps'])
    expect(shownCommands().some(command => command.name === '/timestamps')).toBe(true)
  })
  it('offers /diff in the Session group', () => {
    const session = commandGroups().find(group => group.group === 'Session')
    expect(session?.commands.map(command => command.name)).toContain('/diff')
    expect(resolveCommand('/diff')?.group).toBe('Session')
    expect(resolveCommand('/diff')?.kind).toBe('local')
    expect(isNativeCommand('/diff')).toBe(false)
    // `/di` matches `/diag` too, so `/diff` only has to appear among the menu rows.
    expect(menuMatches('/di').map(command => command.name)).toContain('/diff')
    expect(shownCommands().some(command => command.name === '/diff')).toBe(true)
  })
  it('offers /export in the Session group', () => {
    const session = commandGroups().find(group => group.group === 'Session')
    expect(session?.commands.map(command => command.name)).toContain('/export')
    expect(resolveCommand('/export')?.group).toBe('Session')
    expect(resolveCommand('/export')?.kind).toBe('local')
    expect(resolveCommand('/export')?.about).toContain('/export [path]')
    expect(isNativeCommand('/export')).toBe(false)
    // `/ex` matches `/export` and the inside match in `/context`.
    expect(menuMatches('/ex').map(command => command.name)).toEqual(['/export', '/context'])
    expect(shownCommands().some(command => command.name === '/export')).toBe(true)
  })
  it('offers /doctor in the Setup group as a local diagnostic', () => {
    const setup = commandGroups().find(group => group.group === 'Setup')
    expect(setup?.commands.map(command => command.name)).toContain('/doctor')
    expect(resolveCommand('/doctor')).toMatchObject({ group: 'Setup', kind: 'local' })
    expect(resolveCommand('/doctor')?.about).toContain('clipboard')
    expect(isNativeCommand('/doctor')).toBe(false)
    expect(menuMatches('/doc').map(command => command.name)).toEqual(['/doctor'])
    expect(shownCommands().some(command => command.name === '/doctor')).toBe(true)
  })
  it('merges dynamic profile commands with built-ins, aliases and native commands winning', () => {
    const staticCommand: CommandSpec = { name: '/deploy', about: 'static deploy', group: 'Setup', kind: 'local' }
    const dynamic: CommandSpec[] = [
      { name: '/deploy', about: 'dynamic deploy', group: 'Skills', kind: 'local' },
      { name: '/new', about: 'shadow built-in', group: 'Skills', kind: 'local' },
      { name: '/exit', about: 'shadow alias', group: 'Skills', kind: 'local' },
      { name: '/compact', about: 'shadow native', group: 'Skills', kind: 'local' },
      { name: '/native-only', about: 'shadow profile native', group: 'Skills', kind: 'local' },
      { name: '/review', about: 'review code', group: 'Skills', kind: 'local' },
    ]
    const merged = mergeProfileCommands([staticCommand], dynamic, new Set(['/compact', '/native-only']))
    expect(merged.map(command => command.name)).toEqual(['/deploy', '/review'])
    expect(merged[0]?.about).toBe('static deploy')
    // A static command colliding with a built-in is also hidden in favour of the built-in.
    expect(mergeProfileCommands([{ name: '/new', about: 'shadow', group: 'Setup', kind: 'local' }], [])).toEqual([])
    expect(menuMatches('/review', undefined, merged).map(command => command.name)).toEqual(['/review'])
    expect(menuMatches('/deploy', undefined, merged).map(command => command.name)).toEqual(['/deploy'])
  })
  it('gates /preset on the preset/list capability when capabilities are known', () => {
    const withPresets = shownCommands(undefined, undefined, ['preset/list']).map(command => command.name)
    const withoutPresets = shownCommands(undefined, undefined, ['session/list']).map(command => command.name)
    expect(withPresets).toContain('/preset')
    expect(withoutPresets).not.toContain('/preset')
    expect(menuMatches('/pre', undefined, undefined, ['session/list'])).toEqual([])
    expect(menuMatches('/pre', undefined, undefined, ['preset/list']).map(command => command.name)).toEqual(['/preset'])
    // Unknown capabilities (undefined) never hide anything.
    expect(shownCommands().map(command => command.name)).toContain('/preset')
  })
  it('offers /rename only when session/rename is advertised', () => {
    const withRename = shownCommands(undefined, undefined, ['session/rename']).map(command => command.name)
    const withoutRename = shownCommands(undefined, undefined, ['session/cancel']).map(command => command.name)
    expect(withRename).toContain('/rename')
    expect(withoutRename).not.toContain('/rename')
    expect(resolveCommand('/rename')?.group).toBe('Session')
    expect(resolveCommand('/rename')?.requires).toBe('session/rename')
    expect(menuMatches('/ren', undefined, undefined, ['session/cancel'])).toEqual([])
    expect(menuMatches('/ren', undefined, undefined, ['session/rename']).map(command => command.name)).toEqual(['/rename'])
    // Unknown capabilities (undefined) never hide anything.
    expect(shownCommands().map(command => command.name)).toContain('/rename')
  })
  it('offers /delete only when session/delete is advertised', () => {
    const withDelete = shownCommands(undefined, undefined, ['session/delete']).map(command => command.name)
    const withoutDelete = shownCommands(undefined, undefined, ['session/cancel']).map(command => command.name)
    expect(withDelete).toContain('/delete')
    expect(withoutDelete).not.toContain('/delete')
    expect(resolveCommand('/delete')).toMatchObject({
      name: '/delete',
      group: 'Session',
      kind: 'local',
      requires: 'session/delete',
    })
    expect(isNativeCommand('/delete')).toBe(false)
    expect(menuMatches('/del', undefined, undefined, ['session/cancel']).map(command => command.name)).not.toContain('/delete')
    expect(menuMatches('/del', undefined, undefined, ['session/delete']).map(command => command.name)).toContain('/delete')
    // Unknown capabilities (undefined) never hide the command.
    expect(shownCommands().map(command => command.name)).toContain('/delete')
  })
})
