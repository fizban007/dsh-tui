import { describe, expect, it } from 'vitest'
import { isNativeCommand, menuMatches, parseSlash, resolveCommand, shownCommands } from '../src/core/commands.js'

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
  it('offers slash-menu matches for an unfinished token only', () => {
    expect(menuMatches('/').map(command => command.name)).toContain('/model')
    expect(menuMatches('/mo').map(command => command.name)).toEqual(['/model', '/mouse'])
    expect(menuMatches('/fork').map(command => command.name)).toEqual(['/fork'])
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
})
