import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { hasReasoningEffort, resolveSessionConfigChange } from '../src/bridge/session-config.js'

/**
 * B02: an interactive `/effort` selection only sends `{ sessionId, reasoningEffort }`.
 * The bridge treated any request without `provider`/`model` as a read-back, so the
 * effort never reached the agent's model control and the next request kept the old one.
 */
describe('session/set-config request resolution (B02)', () => {
  const current = { provider: 'flare', model: 'local-model', reasoningEffort: 'high' }

  it('reads the current selection back when the request names neither a route nor an effort', () => {
    expect(resolveSessionConfigChange({ sessionId: 's1' }, current)).toEqual({ kind: 'read-back' })
    // `sessionId` alone is the only read-back shape; a missing/unknown current selection
    // is the caller's "no model selection to read back" error.
    expect(resolveSessionConfigChange({ sessionId: 's1' }, undefined)).toEqual({ kind: 'read-back' })
    expect(hasReasoningEffort({ sessionId: 's1' })).toBe(false)
    expect(hasReasoningEffort(undefined)).toBe(false)
    expect(hasReasoningEffort(null)).toBe(false)
  })

  it('treats { sessionId, reasoningEffort } as a mutation, keeping the current route', () => {
    expect(hasReasoningEffort({ sessionId: 's1', reasoningEffort: 'low' })).toBe(true)
    expect(resolveSessionConfigChange({ sessionId: 's1', reasoningEffort: 'low' }, current)).toEqual({
      kind: 'select',
      selection: { provider: 'flare', model: 'local-model', reasoningEffort: 'low' },
    })
    // Any other effort value is installed the same way.
    expect(resolveSessionConfigChange({ sessionId: 's1', reasoningEffort: 'max' }, current)).toEqual({
      kind: 'select',
      selection: { provider: 'flare', model: 'local-model', reasoningEffort: 'max' },
    })
  })

  it('treats an explicit null reasoningEffort as a reset that omits the effort key', () => {
    const change = resolveSessionConfigChange({ sessionId: 's1', reasoningEffort: null }, current)
    expect(change).toEqual({
      kind: 'select',
      selection: { provider: 'flare', model: 'local-model' },
    })
    // The selection passed to `model.select` carries no `reasoningEffort` key at all: the
    // host installs the complete selection, so an omitted effort clears the previous one
    // (adapter default) instead of inheriting it.
    if (change.kind !== 'select') throw new Error('expected a select change')
    expect(Object.prototype.hasOwnProperty.call(change.selection, 'reasoningEffort')).toBe(false)
    // An explicit `undefined` resets it the same way.
    const cleared = resolveSessionConfigChange({ sessionId: 's1', reasoningEffort: undefined }, current)
    expect(cleared).toEqual({ kind: 'select', selection: { provider: 'flare', model: 'local-model' } })
  })

  it('keeps the current effort when a route is named without one, and replaces it when named', () => {
    expect(resolveSessionConfigChange({ sessionId: 's1', provider: 'deepseek', model: 'chat' }, current)).toEqual({
      kind: 'select',
      selection: { provider: 'deepseek', model: 'chat', reasoningEffort: 'high' },
    })
    expect(resolveSessionConfigChange(
      { sessionId: 's1', provider: 'deepseek', model: 'chat', reasoningEffort: 'low' },
      current,
    )).toEqual({
      kind: 'select',
      selection: { provider: 'deepseek', model: 'chat', reasoningEffort: 'low' },
    })
    // A route with an effort the agent has not set yet installs just the route.
    expect(resolveSessionConfigChange(
      { sessionId: 's1', provider: 'deepseek', model: 'chat' },
      { provider: 'flare', model: 'local-model' },
    )).toEqual({
      kind: 'select',
      selection: { provider: 'deepseek', model: 'chat' },
    })
  })

  it('reports a missing route when an effort-named request has no current selection to complete it', () => {
    expect(resolveSessionConfigChange({ sessionId: 's1', reasoningEffort: 'low' }, undefined)).toEqual({ kind: 'missing-route' })
    expect(resolveSessionConfigChange({ sessionId: 's1', reasoningEffort: 'low' }, { provider: 'flare' })).toEqual({ kind: 'missing-route' })
  })

  it('is the decision the bridge server applies (source guard)', () => {
    // The bridge resolves every `session/set-config` through this helper and hands the
    // complete selection to the model control; a regression that reintroduced the
    // provider/model-only read-back shortcut would bypass both.
    const source = readFileSync(new URL('../src/bridge/plugin.ts', import.meta.url), 'utf8')
    expect(source).toContain('resolveSessionConfigChange(params, current)')
    expect(source).toContain('modelControl.select(selection)')
    expect(source).not.toContain("if (typeof params?.provider !== 'string' && typeof params?.model !== 'string')")
  })
})
