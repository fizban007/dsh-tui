import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * Signals arriving before `runTui` takes ownership (v0.6.2 startup audit H1).
 *
 * `cli.ts` starts `connect()` before `import('./tui.js')`; while that module graph loads, no
 * TUI handler exists yet. The boot handler it installs now aborts the in-flight connect,
 * restores raw mode and exits with the POSIX signal code (130/143/129) instead of a listener
 * that swallowed the signal and kept booting into the alternate screen.
 */

const probe = vi.hoisted(() => ({
  connectCalls: 0,
  connectSignal: undefined as AbortSignal | undefined,
  runTuiCalls: 0,
  /** Resolves the stubbed `runTui` (kept pending so `main` stays in the TUI run). */
  finishRunTui: undefined as ((code: number) => void) | undefined,
}))

vi.mock('../src/dsh/connection.js', () => ({
  connect: (options: { signal?: AbortSignal }) => {
    probe.connectCalls += 1
    probe.connectSignal = options?.signal
    return new Promise((_, reject) => {
      options?.signal?.addEventListener('abort', () => {
        reject(Object.assign(new Error('connect was aborted'), { name: 'AbortError' }))
      }, { once: true })
    })
  },
}))

vi.mock('../src/tui.js', () => ({
  // Kept pending (like the real TUI run) so `main` stays in the TUI branch, with its
  // pre-runTui boot handlers installed, until the test resolves it.
  runTui: () => {
    probe.runTuiCalls += 1
    return new Promise<number>((resolve) => { probe.finishRunTui = resolve })
  },
}))

import { main } from '../src/cli.js'

/** Pretend stdin/stdout are a TTY, restoring the real values afterwards. */
function stubTty(): () => void {
  const undo: Array<() => void> = []
  for (const stream of [process.stdin, process.stdout] as unknown as Array<Record<string, unknown>>) {
    const had = Object.prototype.hasOwnProperty.call(stream, 'isTTY')
    const before = stream.isTTY
    Object.defineProperty(stream, 'isTTY', { value: true, configurable: true, writable: true })
    undo.push(() => {
      if (had) Object.defineProperty(stream, 'isTTY', { value: before, configurable: true, writable: true })
      else delete stream.isTTY
    })
  }
  return () => { for (const step of undo.reverse()) step() }
}

/** A scratch DSH_HOME so profile resolution never reads the developer's real profiles. */
function scratchHome(): string {
  return mkdtempSync(join(tmpdir(), 'dsh-tui-bootsig-'))
}

async function waitFor(condition: () => boolean, attempts = 800): Promise<void> {
  for (let attempt = 0; attempt < attempts && !condition(); attempt += 1) {
    await new Promise(resolve => { setTimeout(resolve, 5) })
  }
  if (!condition()) throw new Error('condition was not met in time')
}

let homes: string[] = []
let restoreTty: (() => void) | undefined
let previousRaw: boolean | undefined
let setRawMode: ReturnType<typeof vi.fn> | undefined

beforeEach(() => {
  probe.connectCalls = 0
  probe.connectSignal = undefined
  probe.runTuiCalls = 0
  probe.finishRunTui = undefined
  homes = []
  restoreTty = stubTty()
  // Track raw-mode restoration: the boot handler must put the terminal back to cooked mode.
  const stdin = process.stdin as unknown as { isRaw?: boolean; setRawMode?: unknown }
  previousRaw = stdin.isRaw
  stdin.isRaw = true
  setRawMode = vi.fn()
  stdin.setRawMode = setRawMode
})

afterEach(() => {
  restoreTty?.()
  const stdin = process.stdin as unknown as { isRaw?: boolean; setRawMode?: unknown }
  if (previousRaw === undefined) delete stdin.isRaw
  else stdin.isRaw = previousRaw
  delete stdin.setRawMode
  for (const home of homes) rmSync(home, { recursive: true, force: true })
  vi.restoreAllMocks()
})

describe('pre-runTui boot signals (v0.6.2 startup audit H1)', () => {
  for (const [signal, code] of [['SIGINT', 130], ['SIGTERM', 143], ['SIGHUP', 129]] as const) {
    it(`${signal} while the connection is booting aborts connect and exits ${code}`, async () => {
      const home = scratchHome()
      homes.push(home)
      const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never)
      const error = vi.spyOn(console, 'error').mockImplementation(() => {})
      const running = main(['tui', '--profile', 'dsh-tui', '--dsh-home', home])
      running.catch(() => {})
      await waitFor(() => probe.connectCalls === 1 && probe.connectSignal !== undefined)
      expect(probe.connectSignal?.aborted).toBe(false)
      process.emit(signal as never, signal as never)
      await waitFor(() => exit.mock.calls.length > 0)
      expect(exit).toHaveBeenCalledWith(code)
      expect(probe.connectSignal?.aborted).toBe(true)
      expect(setRawMode).toHaveBeenCalledWith(false)
      expect(error).not.toHaveBeenCalled()
      probe.finishRunTui?.(0)
      await running
    })
  }
})
