import { describe, expect, it } from 'vitest'
import { createUiStore, type UiStoreState } from '../src/ui/ui-store.js'

function initialState(): UiStoreState {
  return {
    input: '',
    cursor: 0,
    popupChoice: { menu: 0, mention: 0 },
    historyIndex: null,
    picker: undefined,
    pickerGen: 0,
    pendingPickerToken: null,
    pendingPickerSeq: 0,
    previewTheme: undefined,
    question: undefined,
    approvalChoice: { id: undefined, index: 0 },
    approvalInspect: { id: undefined, open: false, scroll: 0 },
    rewindChoice: undefined,
    search: { open: false, query: '', index: 0 },
    prefs: {
      theme: 'auto',
      thinking: 'titles',
      mouse: true,
      expanded: false,
      rail: 'freehand',
      timelineRail: 'auto',
      banner: 'full',
      density: 'comfortable',
      footer: 'full',
      timestamps: false,
      notify: 'auto',
    },
  }
}

describe('createUiStore', () => {
  it('reads a write synchronously and notifies subscribers with the new snapshot', () => {
    const store = createUiStore(initialState())
    const seen: UiStoreState[] = []
    const unsubscribe = store.subscribe(() => { seen.push(store.get()) })
    store.patch({ input: 'hello', cursor: 5 })
    expect(store.get().input).toBe('hello')
    expect(store.get().cursor).toBe(5)
    expect(seen).toHaveLength(1)
    expect(seen[0]?.input).toBe('hello')
    unsubscribe()
    store.patch({ input: 'ignored' })
    expect(seen).toHaveLength(1)
  })

  it('skips notifications when a write returns the same snapshot reference', () => {
    const store = createUiStore(initialState())
    let calls = 0
    store.subscribe(() => { calls += 1 })
    const before = store.get()
    expect(store.set(prev => prev)).toBe(before)
    expect(store.set(before)).toBe(before)
    expect(calls).toBe(0)
    const after = store.patch({ historyIndex: 2 })
    expect(after).not.toBe(before)
    expect(calls).toBe(1)
  })

  it('keeps the bottom-panel write outside the snapshot without notifying', () => {
    const store = createUiStore(initialState())
    let calls = 0
    store.subscribe(() => { calls += 1 })
    const before = store.get()
    expect(store.getPanel()).toBeUndefined()
    store.setPanel('picker')
    expect(store.getPanel()).toBe('picker')
    // The snapshot reference and its identity are untouched by a panel write, so a render
    // can record the painted panel without perturbing `useSyncExternalStore`.
    expect(store.get()).toBe(before)
    expect(calls).toBe(0)
    store.setPanel(undefined)
    expect(store.getPanel()).toBeUndefined()
    expect(store.get()).toBe(before)
    expect(calls).toBe(0)
  })
})
