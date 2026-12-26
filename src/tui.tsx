import React from 'react'
import { writeSync } from 'node:fs'
import { render } from 'ink'
import { connect } from './dsh/connection.js'
import type { ConnectionMode } from './dsh/connection.js'
import { SessionController } from './ui/controller.js'
import { App } from './ui/App.js'
import { plainTranscript } from './ui/lines.js'
import { PALETTES, envThemeOverride, probeTerminalTheme, resolveTheme } from './ui/theme.js'
import type { ThemeName } from './ui/theme.js'
import { cleanupExternalEditorTempDirs, isExternalEditorOpen, terminateExternalEditors } from './core/editor.js'
import { markTuiExiting } from './ui/shutdown.js'
import { loadPreferences } from './state/preferences.js'
import { ProgramStatusReporter, deriveSessionProgramStatus } from './core/programStatus.js'
import type { ConfigOverrides, ResolvedTarget } from './types.js'

export interface TuiOptions {
  target: ResolvedTarget
  mode: ConnectionMode
  bridgePath?: string
  configOverrides?: ConfigOverrides
  /** Extra writable roots (`--add-dir`) merged into the overlay's sandbox policy. */
  additionalWritableRoots?: readonly string[]
  /** Generation budget forwarded to `initialize` (`--max-tokens`). */
  maxTokens?: number
  fullscreen?: boolean
  continueSession?: boolean
  resumeSessionId?: string
  /** Open the resume picker on mount (`--resume` without an id). */
  resumePicker?: boolean
}

/** Enter the alternate screen; mouse reporting is a separate, persisted choice. */
const ENTER_ALT_SCREEN = '\x1b[?1049h'
/** Click/drag (1000), drag motion (1002), SGR coordinates (1006). */
const MOUSE_TRACKING_ON = '\x1b[?1000h\x1b[?1002h\x1b[?1006h'
/** Leaving the screen always releases mouse reporting, whether or not it was ever on. */
const LEAVE_ALT_SCREEN = '\x1b[?1006l\x1b[?1002l\x1b[?1000l\x1b[?1049l\x1b[?25h'

/**
 * The fullscreen alt-screen bookkeeping: enter once, `leave` once for an ordinary teardown,
 * and `leaveOnExit` for the process `exit` hook, which writes the final `\x1b[?1049l`
 * UNCONDITIONALLY once the alt screen was ever entered.
 *
 * The distinction is what a fatal signal during `Ctrl+G` needs: shutdown writes its own
 * `1049l`, but the resumed editor handover (`1049h`) can land after that. A "currently in alt
 * screen" flag is already false by then, so a conditional exit hook would skip the last
 * `1049l` and leave the terminal on the alternate screen. Exported as a small state machine
 * so the guarantee is testable without a TTY.
 */
export function createAltScreenSession(write: (sequence: string) => void): {
  /** Enter the alternate screen, with mouse reporting when `withMouse`. No-op once entered. */
  enter: (withMouse: boolean) => void
  /** Leave the alternate screen when it is still held; idempotent. */
  leave: () => void
  /** Unconditional final leave for the `exit` hook once `enter` ever ran. */
  leaveOnExit: () => void
} {
  let entered = false
  let holding = false
  return {
    enter: (withMouse) => {
      if (entered) return
      entered = true
      holding = true
      write(withMouse ? ENTER_ALT_SCREEN + MOUSE_TRACKING_ON : ENTER_ALT_SCREEN)
    },
    leave: () => {
      if (!holding) return
      holding = false
      write(LEAVE_ALT_SCREEN)
    },
    leaveOnExit: () => {
      if (!entered) return
      holding = false
      write(LEAVE_ALT_SCREEN)
    },
  }
}

/** What a fatal signal does to the running TUI: ignored, a clean shutdown, or a hard exit. */
export type TuiSignalOutcome = 'ignored' | 'shutdown' | 'hard'

/**
 * Decide — and apply — what a fatal signal does to a running TUI.
 *
 * `SIGINT` is what an ISIG editor (`code --wait`, `sublime -w`) relays when the user presses
 * Ctrl+C inside it: the terminal sends the signal to the whole foreground process group, so
 * the TUI receives it too while an external editor owns the terminal. It is ignored then —
 * shutting down would kill the TUI mid-edit and take the editor with it (and the user's
 * draft), when all they meant was to cancel something inside the editor. Once the editor is
 * gone, or for `SIGTERM`/`SIGHUP`, the TUI shuts down once: the second signal exits hard,
 * and the first terminates any editor child still running and removes its draft temp dirs
 * before tearing the screen down (a PID-only `SIGTERM` must not orphan `vim` on the tty).
 *
 * A plain function so the TUI-level signal behaviour is testable without a TTY.
 */
export function applyTuiSignal(
  signal: NodeJS.Signals,
  state: { readonly exiting: boolean },
  actions: { shutdown: () => void; hardExit: () => void },
): TuiSignalOutcome {
  if (signal === 'SIGINT' && isExternalEditorOpen()) return 'ignored'
  if (state.exiting) {
    actions.hardExit()
    return 'hard'
  }
  // Mark the TUI exiting BEFORE the editor child is killed: the killed editor's exit resolves
  // its `$EDITOR` handover, and every step of that teardown (`resume()` re-entering the alt
  // screen, re-enabling mouse/paste reporting, Ink's `endSuspend()` repaint) reads this flag
  // and must observe `true` the moment the signal lands.
  markTuiExiting()
  // The editor child first, then its draft directory: a child that outlived the delete would
  // recreate and keep writing the file we just removed, and would hold the tty in raw mode.
  terminateExternalEditors()
  cleanupExternalEditorTempDirs()
  actions.shutdown()
  return 'shutdown'
}

export async function runTui(options: TuiOptions): Promise<number> {
  if (process.stdin.isTTY !== true || process.stdout.isTTY !== true) {
    console.error('the interactive UI needs a TTY (try `dst raw <prompt>`)')
    return 2
  }
  // Preferences are a convenience like history: a missing, corrupt or unwritable
  // file yields defaults here and is reported only when the user changes something.
  const { prefs } = loadPreferences()
  // Theme: `DSH_TUI_THEME` > saved preference > auto. An `auto` theme probes the
  // terminal's background with OSC 11 (plus a DA1 sentinel), which takes raw mode and
  // reads stdin. It runs BEFORE `connect()`: a signal arriving during the probe then finds
  // no dsh child or overlay temp dir to leak (the probe restores raw mode itself and
  // re-raises), and the terminal is still untouched when the first frame paints.
  const themePreference = envThemeOverride() ?? prefs.theme ?? 'auto'
  const detected = themePreference === 'auto'
    ? await probeTerminalTheme({ timeoutMs: 400 })
    : undefined
  let connection
  try {
    connection = await connect({
      target: options.target,
      mode: options.mode,
      ...(options.bridgePath === undefined ? {} : { bridgePath: options.bridgePath }),
      ...(options.configOverrides === undefined ? {} : { configOverrides: options.configOverrides }),
      ...(options.additionalWritableRoots === undefined ? {} : { additionalWritableRoots: options.additionalWritableRoots }),
      ...(options.maxTokens === undefined ? {} : { maxTokens: options.maxTokens }),
    })
  } catch (error) {
    console.error(`could not connect to ${options.target.name}: ${error instanceof Error ? error.message : String(error)}`)
    return 1
  }
  const controller = new SessionController(connection)
  // The saved reasoning-summary verbosity applies from the first frame, so a resumed
  // session and a fresh one start folded the way the user left them.
  if (prefs.thinking !== undefined) controller.setThinking(prefs.thinking)
  if (options.resumeSessionId !== undefined) {
    try {
      await controller.resumeSession(options.resumeSessionId)
    } catch (error) {
      controller.addNotice(`resume failed: ${error instanceof Error ? error.message : String(error)}`, 'err')
    }
  } else if (options.continueSession === true) {
    try {
      const sessions = await controller.listSessions({ cwd: options.target.cwd, limit: 1 })
      const latest = sessions[0]
      if (latest === undefined) controller.addNotice(`no session to continue in ${options.target.cwd} — starting a new one`, 'dim')
      else await controller.resumeSession(latest.sessionId)
    } catch (error) {
      controller.addNotice(`continue failed: ${error instanceof Error ? error.message : String(error)}`, 'err')
    }
  }
  // Config overrides only apply to rows the composed profile actually mounts: a flag
  // naming a row this target does not have (say `--url` on a profile without `llm-flare`)
  // is ignored rather than written as a stray row, so say so once instead of staying silent.
  const ignoredOverrides = connection.overlaySummary?.ignoredOverrides ?? []
  if (ignoredOverrides.length > 0) {
    controller.addNotice(
      `ignored config override${ignoredOverrides.length === 1 ? '' : 's'} for profile ${options.target.profile} (no such row): ${ignoredOverrides.join(', ')}`,
      'warn',
    )
  }
  const programStatus = new ProgramStatusReporter({
    enabled: process.stdout.isTTY === true && process.env.DSH_TUI_PROGRAM_STATUS !== '0',
    write: sequence => { process.stdout.write(sequence) },
    clearWrite: sequence => {
      try { writeSync(process.stdout.fd ?? 1, sequence) } catch { /* terminal closed */ }
    },
  })
  const syncProgramStatus = (): void => { programStatus.sync(deriveSessionProgramStatus(controller.getSnapshot())) }
  syncProgramStatus()
  const stopProgramStatus = controller.subscribe(syncProgramStatus)
  const clearOnExit = (): void => { programStatus.clear() }
  process.once('exit', clearOnExit)
  const fullscreen = options.fullscreen === true
  // The palette the app is showing right now, so the exiting transcript matches it.
  let activeTheme: ThemeName = resolveTheme(themePreference, detected).resolved
  const altScreen = createAltScreenSession(sequence => { process.stdout.write(sequence) })
  if (fullscreen) {
    // Mouse reporting is a persisted choice (`/mouse`, `/config`): the alternate screen
    // is entered either way, so leaving still restores the terminal.
    altScreen.enter(prefs.mouse !== false)
    // The exit hook is unconditional: the final `\x1b[?1049l` is written whenever the alt
    // screen was ever entered, even if shutdown's own leave was already spent and something
    // (a resumed Ctrl+G editor handover) re-entered the screen afterwards.
    process.once('exit', altScreen.leaveOnExit)
  }
  let exiting = false
  /** What a fatal signal does once it is not ignored: tear the screen down and close. */
  const shutdownActions = {
    hardExit: (): void => {
      markTuiExiting()
      process.exit(1)
    },
    shutdown: (): void => {
      exiting = true
      // The terminal is being handed back to the shell: from here on nothing may re-enter
      // the alternate screen, re-enable mouse/paste reporting or repaint — a `Ctrl+G`
      // editor handover still in flight reads this in its `resume()`.
      markTuiExiting()
      programStatus.clear()
      altScreen.leave()
      const timer = setTimeout(() => { process.exit(1) }, 5000)
      timer.unref?.()
      void controller.close().finally(() => { clearTimeout(timer); process.exit(1) })
    },
  }
  const onSigint = (): void => {
    // Ignored while an ISIG editor (`code --wait`, `sublime -w`) owns the terminal: that
    // SIGINT was the user's Ctrl+C inside the editor, relayed to the whole foreground group.
    applyTuiSignal('SIGINT', { exiting }, shutdownActions)
  }
  const onSigterm = (): void => { applyTuiSignal('SIGTERM', { exiting }, shutdownActions) }
  const onSighup = (): void => { applyTuiSignal('SIGHUP', { exiting }, shutdownActions) }
  // `on` rather than `once`: a `once` listener removes itself before it runs, which makes
  // Ink's `signal-exit` see itself as the only remaining listener and re-raise the signal —
  // killing the process before the handler can close the controller and remove the overlay.
  // All three are detached again with `process.off` in the `finally` below.
  process.on('SIGTERM', onSigterm)
  process.on('SIGHUP', onSighup)
  process.on('SIGINT', onSigint)
  const app = render(React.createElement(App, {
    controller, targetName: options.target.name, fullscreen,
    startResumePicker: options.resumePicker === true,
    initialPreferences: prefs,
    ...(detected === undefined ? {} : { initialDetectedTheme: detected }),
    // `/theme` and `/config` change the live palette; the exit transcript follows it.
    onThemeChange: (theme: ThemeName) => { activeTheme = theme },
    // 60 fps (`maxFps: 60`): Ink's default 30 fps throttles a click to a fresh frame ~34 ms
    // later, which a click-to-fold on a long transcript pays on every toggle (v0.5.6
    // Phase 1, deliverable 5). The activity tick still runs at 50 ms — this only removes
    // the extra frame-queue delay around input.
  }), { exitOnCtrlC: false, maxFps: 60 })
  try {
    await app.waitUntilExit()
  } finally {
    // The TUI is over: a late editor `resume()` must not touch the terminal either.
    markTuiExiting()
    stopProgramStatus()
    await controller.close()
    process.off('exit', clearOnExit)
    programStatus.clear()
    process.off('SIGTERM', onSigterm)
    process.off('SIGHUP', onSighup)
    process.off('SIGINT', onSigint)
    if (fullscreen) {
      process.off('exit', altScreen.leaveOnExit)
      altScreen.leave()
      const dump = plainTranscript(controller.getSnapshot(), process.stdout.columns ?? 100, PALETTES[activeTheme])
      if (dump.length > 0) process.stdout.write(dump + '\n')
    }
  }
  return 0
}
