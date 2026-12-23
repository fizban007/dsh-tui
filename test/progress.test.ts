import { describe, expect, it } from 'vitest'
import { PROGRESS_SECTION, SECTION_NAME, apply, inject, name } from '../src/progress/plugin.js'

describe('progress preset plugin', () => {
  it('registers the freehand progress section in the preset scope', () => {
    expect(name).toBe('dsh-tui-progress')
    expect(inject).toEqual(['systemPrompt'])
    expect(PROGRESS_SECTION).toContain('Before your first tool call, state in one sentence what you are about to do.')
    const calls: Array<Record<string, unknown>> = []
    apply({ systemPrompt: { section: (section: Record<string, unknown>) => { calls.push(section); return () => {} } } })
    expect(calls).toHaveLength(1)
    expect(calls[0]).toMatchObject({ name: SECTION_NAME, order: 3200, text: PROGRESS_SECTION })
  })
  it('accepts text, order and interpolation overrides', () => {
    const calls: Array<Record<string, unknown>> = []
    apply({ systemPrompt: { section: (section: Record<string, unknown>) => { calls.push(section) } } }, { text: 'custom', order: 10, interpolate: false })
    expect(calls[0]).toMatchObject({ name: SECTION_NAME, text: 'custom', order: 10, interpolate: false })
  })
})
