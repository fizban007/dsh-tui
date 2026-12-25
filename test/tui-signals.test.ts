import { existsSync } from 'node:fs'
import { dirname } from 'node:path'
import { describe, expect, it } from 'vitest'
import { applyTuiSignal } from '../src/tui.js'
import { editInExternalEditor, type EditorRunResult } from '../src/core/editor.js'

interface OpenEditor {
  /** The draft file the editor was handed. */
  readonly file: () => string
  /** The private temp directory holding that draft. */
  readonly dir: () => string
  /** Finish the edit (the editor exits cleanly). */
  readonly close: () => Promise<void>
}

/**
 * Start a real `editInExternalEditor` call whose editor stays open until `close()`: the
 * draft directory exists and `isExternalEditorOpen()` is true while the test drives the TUI's
 * signal handling, exactly as it is while `code --wait` owns the terminal.
 */
async function openEditor(): Promise<OpenEditor> {
  let file = ''
  let release: (() => void) | undefined
  const pending = editInExternalEditor('draft', {
    env: { EDITOR: 'vi' },
    run: (_command, args): Promise<EditorRunResult> => {
      file = args[args.length - 1] ?? ''
      return new Promise<EditorRunResult>((resolve) => {
        release = () => { resolve({ status: 0, signal: null }) }
      })
    },
  })
  // The edit runs up to the awaited editor call synchronously.
  await new Promise<void>(resolve => { setImmediate(resolve) })
  return {
    file: () => file,
    dir: () => dirname(file),
    close: async () => {
      release?.()
      await pending
    },
  }
}

describe('TUI fatal signals around the external editor (M7)', () => {
  it('ignores SIGINT while an ISIG editor owns the terminal', async () => {
    const editor = await openEditor()
    const events: string[] = []
    const actions = {
      shutdown: () => { events.push('shutdown') },
      hardExit: () => { events.push('hard') },
    }
    try {
      // An ISIG editor (`code --wait`, `sublime -w`) shares this foreground process group,
      // so a Ctrl+C inside it reaches the TUI as SIGINT: the TUI must stay alive and let the
      // editor decide what the key means.
      expect(applyTuiSignal('SIGINT', { exiting: false }, actions)).toBe('ignored')
      expect(events).toEqual([])
    } finally {
      await editor.close()
    }
    // With no editor open, SIGINT is the TUI's own Ctrl+C: it shuts down once.
    expect(applyTuiSignal('SIGINT', { exiting: false }, actions)).toBe('shutdown')
    expect(events).toEqual(['shutdown'])
  })

  it('shuts down on SIGTERM/SIGHUP mid-edit after removing the editor temp draft dir', async () => {
    for (const signal of ['SIGTERM', 'SIGHUP'] as const) {
      const editor = await openEditor()
      const dir = editor.dir()
      expect(existsSync(dir)).toBe(true)
      const events: string[] = []
      const actions = {
        // Observed at the moment shutdown begins: the draft dir must already be gone, so a
        // terminated TUI never strands the user's text in /tmp.
        shutdown: () => { events.push(existsSync(dir) ? 'dir-still-there' : 'cleaned') },
        hardExit: () => { events.push('hard') },
      }
      try {
        expect(applyTuiSignal(signal, { exiting: false }, actions)).toBe('shutdown')
        expect(events).toEqual(['cleaned'])
        expect(existsSync(dir)).toBe(false)
      } finally {
        await editor.close()
      }
    }
  })

  it('exits hard on a second signal once shutdown is in flight', () => {
    const events: string[] = []
    const actions = {
      shutdown: () => { events.push('shutdown') },
      hardExit: () => { events.push('hard') },
    }
    expect(applyTuiSignal('SIGTERM', { exiting: true }, actions)).toBe('hard')
    expect(events).toEqual(['hard'])
  })
})
