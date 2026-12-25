import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { applyTuiSignal, createAltScreenSession } from '../src/tui.js'
import { editInExternalEditor, type EditorRunResult } from '../src/core/editor.js'
import { isTuiExiting, resetTuiExiting } from '../src/ui/shutdown.js'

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

  it('terminates a real editor child on SIGTERM/SIGHUP so it is never orphaned on the tty', async () => {
    // A PID-only SIGTERM/SIGHUP reaches this process but not the editor it spawned: the child
    // inherits the tty, so leaving it running would keep the terminal in raw/alternate-screen
    // mode with no TUI left to restore it. The signal path signs the child off first.
    for (const signal of ['SIGTERM', 'SIGHUP'] as const) {
      const dir = mkdtempSync(join(tmpdir(), 'dsh-tui-signal-editor-'))
      try {
        const pidFile = join(dir, 'editor.pid')
        const script = join(dir, 'editor.sh')
        // `exec sleep` keeps the pid the script wrote: the spawned child is the sleeper.
        writeFileSync(script, '#!/bin/sh\necho $$ > "$PID_FILE"\nexec sleep 60\n')
        chmodSync(script, 0o755)
        const pending = editInExternalEditor('draft', {
          cwd: dir,
          env: { ...process.env, EDITOR: script, PID_FILE: pidFile },
        })
        const pid = await waitForEditorPid(pidFile)
        const actions = { shutdown: () => {}, hardExit: () => {} }
        expect(applyTuiSignal(signal, { exiting: false }, actions)).toBe('shutdown')
        const result = await pending
        expect(result.ok).toBe(false)
        if (!result.ok) expect(result.error).toBe('editor terminated by SIGTERM')
        await waitForEditorGone(pid)
      } finally {
        rmSync(dir, { recursive: true, force: true })
      }
    }
  })

  it('writes the final leave-alt-screen sequence on exit even after a raced re-enter (M1)', () => {
    // The fullscreen alt-screen bookkeeping: `enter` runs once, `leave` is the ordinary
    // teardown (the shutdown path), and `leaveOnExit` is the process `exit` hook, which
    // writes the final `\x1b[?1049l` whenever the alt screen was ever entered. A `SIGTERM`
    // during `Ctrl+G` writes its `1049l` and then a resumed editor handover used to re-enter
    // the screen; the exit hook must still leave it (before the fix the "currently in alt
    // screen" flag was already false, so the last `1049l` was skipped and the terminal was
    // left on the alternate screen).
    const written: string[] = []
    const alt = createAltScreenSession(sequence => { written.push(sequence) })
    alt.enter(true)
    expect(written).toHaveLength(1)
    expect(written[0]).toContain('\x1b[?1049h')
    expect(written[0]).toContain('\x1b[?1000h')
    alt.leave() // shutdown's teardown
    alt.enter(true) // a spurious re-enter is refused (the screen was entered once)
    alt.leaveOnExit() // the process exit hook
    const joined = written.join('')
    // Exactly one enter and the very last alt-screen sequence written is a leave.
    expect(joined.split('\x1b[?1049h')).toHaveLength(2)
    expect(written.at(-1)).toContain('\x1b[?1049l')
    expect(joined.lastIndexOf('\x1b[?1049h')).toBeLessThan(joined.lastIndexOf('\x1b[?1049l'))
  })

  it('writes no alt-screen sequence when the alt screen was never entered', () => {
    const written: string[] = []
    const alt = createAltScreenSession(sequence => { written.push(sequence) })
    alt.leave()
    alt.leaveOnExit()
    expect(written).toEqual([])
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

  it('marks the TUI exiting inside applyTuiSignal, before the editor child is killed (M2)', async () => {
    // The `Ctrl+G` handover resolves the moment the editor child dies, and every step of that
    // teardown — `resume()` re-entering the alt screen, re-enabling mouse/paste reporting,
    // Ink's `endSuspend()` repaint — reads this flag. It must therefore be set by the signal
    // handler itself, not by the `shutdown` action that runs after the child is gone: the
    // stubbed actions here never touch it, so the flag can only come from `applyTuiSignal`.
    resetTuiExiting()
    const editor = await openEditor()
    const actions = { shutdown: () => {}, hardExit: () => {} }
    try {
      expect(isTuiExiting()).toBe(false)
      expect(applyTuiSignal('SIGTERM', { exiting: false }, actions)).toBe('shutdown')
      expect(isTuiExiting()).toBe(true)
      // An ignored SIGINT (the editor owns the terminal) must not arm the flag either.
      resetTuiExiting()
      const open = await openEditor()
      try {
        expect(applyTuiSignal('SIGINT', { exiting: false }, actions)).toBe('ignored')
        expect(isTuiExiting()).toBe(false)
      } finally {
        await open.close()
      }
    } finally {
      await editor.close()
      resetTuiExiting()
    }
  })
})

/** Wait for a pid file written by a spawned editor script to hold a usable pid. */
async function waitForEditorPid(pidFile: string): Promise<number> {
  for (let attempt = 0; attempt < 500; attempt += 1) {
    if (existsSync(pidFile)) {
      const pid = Number.parseInt(readFileSync(pidFile, 'utf8').trim(), 10)
      if (Number.isSafeInteger(pid) && pid > 0) return pid
    }
    await new Promise<void>(resolve => { setTimeout(resolve, 10) })
  }
  throw new Error(`editor pid file was never written: ${pidFile}`)
}

/** Wait until a pid is no longer signalable (the child exited and was reaped). */
async function waitForEditorGone(pid: number): Promise<void> {
  for (let attempt = 0; attempt < 500; attempt += 1) {
    try {
      process.kill(pid, 0)
    } catch {
      return
    }
    await new Promise<void>(resolve => { setTimeout(resolve, 10) })
  }
  throw new Error(`editor child ${pid} was not terminated`)
}
