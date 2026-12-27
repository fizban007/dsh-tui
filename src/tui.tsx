import React from 'react'
import { writeSync } from 'node:fs'
import { render } from 'ink'
import { connect } from './dsh/connection.js'
import { tuiClientContext } from './dsh/client-context.js'
import type { Connection, ConnectionMode } from './dsh/connection.js'
import { SessionController } from './ui/controller.js'
import { App } from './ui/App.js'
import { plainTranscript } from './ui/lines.js'
import { BUILTIN_THEMES, envThemeOverride, findTheme, probeTerminalTheme, resolveThemeEntry, turnRailById } from './ui/theme.js'
import type { BannerStyle, DensityStyle, FooterStyle, Palette, ThemeMeta, TimelineRailMode, TurnRail, TurnRailStyle } from './ui/theme.js'
import { loadThemeConfig } from './ui/custom-themes.js'
import type { UiDefaults } from './ui/custom-themes.js'
import { cleanupExternalEditorTempDirs, isExternalEditorOpen, terminateExternalEditors } from './core/editor.js'
import { markTuiExiting } from './ui/shutdown.js'
import { loadPreferences } from './state/preferences.js'
import type { ThemePreference, TuiPreferences } from './state/preferences.js'
import { ProgramStatusReporter, deriveSessionProgramStatus } from './core/programStatus.js'
import { DEFAULT_NOTIFY_MODE } from './core/notify.js'
import { effectiveSecretValues, redactSecrets } from './core/redact.js'
import type { WorktreeInfo } from './core/worktree.js'
import type { ConfigOverrides, ResolvedProfile } from './types.js'

/** What a rendered TUI app exposes: Ink's `Instance`, or a test stand-in. */
export interface TuiRenderHandle {
  waitUntilExit(): Promise<unknown>
  /** Tear the app down from outside (a failed `connect()` while the connecting shell is up). */
  unmount?: () => void
}

export interface TuiOptions {
  profile: ResolvedProfile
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
  /** `--fork [id|title]`: fork a stored session at startup and resume the child. */
  fork?: { target?: string }
  /** Open the resume picker on mount (`--resume` without an id). */
  resumePicker?: boolean
  /** Resolved `-w/--worktree` selection; shown as a startup notice (cwd is already the worktree). */
  worktree?: WorktreeInfo
  /**
   * `-i/--initial-prompt <prompt>` or a prompt after an explicit `tui` subcommand: queued on
   * the connecting shell and dispatched once startup selection (`--fork`/`--resume`/`-c`)
   * completes; a failed startup selection hands it back as a draft instead of sending it.
   */
  initialPrompt?: string
  /**
   * The connection promise `cli.ts` already started in parallel with `import('./tui.js')`
   * (v0.6.2 Pass 2 P2). When absent, `runTui` starts `connect()` itself, before the theme
   * probe, so the dsh boot overlaps the OSC 11 round-trip.
   */
  pendingConnection?: Promise<Connection>
  /**
   * Aborts the in-flight `connect()` (`cli.ts` owns its `AbortController` when it started the
   * connection; `runTui` aborts its own otherwise). Called when the user exits while the
   * shell is still connecting (`/quit`, `Ctrl+D`, `Ctrl+C`) so the `dsh` child is killed and
   * the overlay removed at once instead of hanging the process until `connect()` resolves or
   * times out (v0.6.2 startup audit H2).
   */
  abortConnect?: () => void
  /**
   * Called once `runTui` has installed its own SIGINT/SIGTERM/SIGHUP handlers, so a caller
   * that watched those signals during module load (`cli.ts`) can detach its own handlers and
   * hand signal ownership over cleanly (v0.6.2 startup audit H1).
   */
  onSignalHandoff?: () => void
  /** Test seam replacing `connect()` (v0.6.2 Pass 2). */
  connect?: typeof connect
  /** Test seam replacing {@link probeTerminalTheme}. */
  probeTheme?: typeof probeTerminalTheme
  /** Test seam replacing Ink's `render()`. */
  renderApp?: (element: React.ReactElement, options: { exitOnCtrlC: boolean; maxFps: number }) => TuiRenderHandle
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

/** The built-in layout defaults every knob falls back to: `/config` menu order, defaults first. */
export const LAYOUT_DEFAULTS: Readonly<{
  rail: TurnRailStyle
  timelineRail: TimelineRailMode
  banner: BannerStyle
  density: DensityStyle
  footer: FooterStyle
}> = {
  rail: 'freehand',
  timelineRail: 'auto',
  banner: 'full',
  density: 'comfortable',
  footer: 'full',
}

/**
 * Merge the saved `preferences.json` with the `config.toml [ui]` defaults at TUI start.
 *
 * Precedence, highest first: `DSH_TUI_THEME` env > `preferences.json` > `config.toml [ui]`
 * > the built-in defaults (`auto`, `freehand`, `auto`, `full`, `comfortable`, `full`,
 * `timestamps: false`). The env override only covers the theme: layout knobs, `notify`
 * and `timestamps` are saved/config choices.
 */
export function resolveStartupPreferences(
  prefs: TuiPreferences,
  ui: UiDefaults,
  env: NodeJS.ProcessEnv = process.env,
  /** The registry `DSH_TUI_THEME` resolves against (built-ins, plus any custom themes). */
  registry: readonly ThemeMeta[] = BUILTIN_THEMES,
): TuiPreferences {
  return {
    ...prefs,
    theme: envThemeOverride(env, registry) ?? prefs.theme ?? ui.theme ?? 'auto',
    rail: prefs.rail ?? ui.rail ?? LAYOUT_DEFAULTS.rail,
    timelineRail: prefs.timelineRail ?? ui.timelineRail ?? LAYOUT_DEFAULTS.timelineRail,
    banner: prefs.banner ?? ui.banner ?? LAYOUT_DEFAULTS.banner,
    density: prefs.density ?? ui.density ?? LAYOUT_DEFAULTS.density,
    footer: prefs.footer ?? ui.footer ?? LAYOUT_DEFAULTS.footer,
    timestamps: prefs.timestamps ?? ui.timestamps ?? false,
    notify: prefs.notify ?? ui.notify ?? DEFAULT_NOTIFY_MODE,
  }
}

export async function runTui(options: TuiOptions): Promise<number> {
  if (process.stdin.isTTY !== true || process.stdout.isTTY !== true) {
    console.error('the interactive UI needs a TTY (try `dst raw <prompt>`)')
    return 2
  }
  // Preferences are a convenience like history: a missing, corrupt or unwritable
  // file yields defaults here and is reported only when the user changes something.
  // The config.toml theme configuration is read here, on the TUI-only path (the CLI fast
  // paths never import it), and its `[ui]` defaults fill whatever preferences.json omits.
  const { prefs: storedPrefs } = loadPreferences()
  const themeConfig = loadThemeConfig()
  const prefs = resolveStartupPreferences(storedPrefs, themeConfig.ui, process.env, themeConfig.registry)
  const fullscreen = options.fullscreen === true
  const themePreference: ThemePreference = prefs.theme ?? 'auto'
  const connectFn = options.connect ?? connect
  const probeFn = options.probeTheme ?? probeTerminalTheme
  const renderApp = options.renderApp
    ?? ((element: React.ReactElement, renderOptions: { exitOnCtrlC: boolean; maxFps: number }): TuiRenderHandle =>
      render(element, renderOptions))
  /** A connect failure's message, with the profile's own secrets redacted out of it. */
  const describeConnectError = (error: unknown): string =>
    redactSecrets(
      error instanceof Error ? error.message : String(error),
      effectiveSecretValues(options.profile.env, process.env),
    )

  // The abort controller for a connection `runTui` starts itself, plus the caller's hook for
  // a connection `cli.ts` started: aborting either kills the pending `dsh` boot at once so an
  // exit while connecting returns to the shell immediately (v0.6.2 startup audit H2).
  const ownAbort = new AbortController()
  const abortConnect = (): void => {
    try { ownAbort.abort() } catch { /* already aborted */ }
    try { options.abortConnect?.() } catch { /* already aborted */ }
  }
  // Start connecting immediately (v0.6.2 Pass 2 P2): from `cli.ts` the promise is already in
  // flight, overlapping `import('./tui.js')`; otherwise it starts here, before the theme
  // probe, so the dsh boot overlaps the OSC 11 round-trip too.
  const startConnection = (): Promise<Connection> => {
    try {
      return connectFn({
        profile: options.profile,
        mode: options.mode,
        ...(options.bridgePath === undefined ? {} : { bridgePath: options.bridgePath }),
        ...(options.configOverrides === undefined ? {} : { configOverrides: options.configOverrides }),
        ...(options.additionalWritableRoots === undefined ? {} : { additionalWritableRoots: options.additionalWritableRoots }),
        ...(options.maxTokens === undefined ? {} : { maxTokens: options.maxTokens }),
        uiControl: true,
        clientContext: tuiClientContext(options.profile.name),
        signal: ownAbort.signal,
      })
    } catch (error) {
      return Promise.reject(error)
    }
  }
  let connectionPromise: Promise<Connection>
  if (options.pendingConnection !== undefined) {
    connectionPromise = options.pendingConnection
  } else {
    connectionPromise = startConnection()
  }
  let connectOutcome: { connection: Connection } | { error: unknown } | undefined
  const connected: Promise<Connection | undefined> = connectionPromise.then(
    (connection): Connection | undefined => { connectOutcome = { connection }; return connection },
    (error: unknown): undefined => { connectOutcome = { error }; return undefined },
  )
  // Observe the promise so an aborted boot never leaves an unhandled rejection behind.
  void connected

  // ---- boot phase: before the App exists (v0.6.2 Pass 2 P2) -------------------------------
  let bootExiting = false
  let shuttingDown = false
  const restoreRawMode = (): void => {
    try {
      const stdin = process.stdin as { isRaw?: boolean; setRawMode?: (mode: boolean) => void }
      if (stdin.isRaw === true) stdin.setRawMode?.(false)
    } catch { /* the terminal is already gone */ }
  }
  /** Close the connection whether it already arrived or arrives later; never throws. */
  const closePendingConnection = async (): Promise<void> => {
    const connection = await connected
    if (connection !== undefined) await connection.close().catch(() => {})
  }
  /**
   * A signal before the App owns the terminal must restore raw mode, close a pending or late
   * connection (killing the spawned dsh child and removing its overlay temp dir) and exit.
   */
  const abortBoot = (): void => {
    if (bootExiting) return
    bootExiting = true
    shuttingDown = true
    restoreRawMode()
    // Abort a still-pending connect at once: without this the exit would wait for the whole
    // `dsh` boot (or the 60 s initialize timeout) to finish (v0.6.2 startup audit H1/H2).
    abortConnect()
    const timer = setTimeout(() => { process.exit(1) }, 5000)
    timer.unref?.()
    void closePendingConnection().finally(() => { clearTimeout(timer); process.exit(1) })
  }
  const onBootSigint = (): void => { abortBoot() }
  const onBootSigterm = (): void => { abortBoot() }
  const onBootSighup = (): void => { abortBoot() }
  const detachBootSignals = (): void => {
    process.off('SIGINT', onBootSigint)
    process.off('SIGTERM', onBootSigterm)
    process.off('SIGHUP', onBootSighup)
  }
  process.on('SIGTERM', onBootSigterm)
  process.on('SIGHUP', onBootSighup)
  process.on('SIGINT', onBootSigint)
  // `runTui` owns the signals from here: a caller's pre-startup handlers (`cli.ts`) stand
  // down now so a later signal is handled once, by the TUI's own shutdown path.
  options.onSignalHandoff?.()

  // Theme: `DSH_TUI_THEME` > saved preference > auto. The probe holds raw mode until the DA1
  // sentinel lands (or its timeout expires), so it must settle before Ink attaches stdin; it
  // runs in parallel with the connection started above.
  // The OSC 11 probe runs whenever the delivered palette depends on the terminal
  // background: `auto`, a preference the registry does not know (a deleted custom theme,
  // which falls back to `auto`), or an adaptive palette (`ansi`), which must know whether
  // the terminal is light or dark.
  const wantedEntry = findTheme(themePreference, themeConfig.registry)
  const needsProbe = themePreference.trim().toLowerCase() === 'auto'
    || wantedEntry === undefined
    || wantedEntry.polarity === 'adaptive'
  const detected = needsProbe
    ? await probeFn({ timeoutMs: 400 })
    : undefined
  if (bootExiting) {
    await closePendingConnection()
    detachBootSignals()
    return 1
  }
  // A connect that already failed while the probe ran never paints the connecting shell.
  if (connectOutcome !== undefined && 'error' in connectOutcome) {
    detachBootSignals()
    console.error(`could not connect to ${options.profile.name}: ${describeConnectError(connectOutcome.error)}`)
    return 1
  }

  // ---- the connecting shell (v0.6.2 Pass 2 P4) ---------------------------------------------
  // Mount immediately with the deferred controller: the banner, composer and footer paint at
  // once (`Connecting to <profile>…`), the composer is editable, and input submitted now is
  // queued by the controller and dispatched when `attach()` adopts the connection.
  // Reconnect reuses the exact connect options above: `connect()` runs a fresh
  // `--dump-config` whose cache fingerprint includes cordis.patch.yml/package.json, so
  // plugin/profile changes take effect on the respawned child.
  const controller = SessionController.pending(options.profile, {
    reconnectFactory: () => startConnection(),
  })
  // Non-fatal `config.toml` theme warnings (a skipped malformed custom theme, an invalid
  // `[ui]` value) surface once as startup notices instead of being swallowed silently.
  for (const warning of themeConfig.warnings) controller.addNotice(warning, 'warn')
  if (options.worktree !== undefined) {
    const info = options.worktree
    const details = [
      `branch ${info.branch}`,
      ...(info.reused && info.ignoredRef !== undefined ? [`--worktree-ref ${info.ignoredRef} ignored`] : []),
      ...(!info.reused && info.startPoint !== undefined && info.startPoint !== 'HEAD' ? [`from ${info.startPoint}`] : []),
    ]
    controller.addNotice(
      `Worktree ${info.reused ? 'reused' : 'created'}: ${info.path} (${details.join('; ')})`,
      'dim',
    )
  }
  // The saved reasoning-summary verbosity applies from the first frame, so a resumed session
  // and a fresh one start folded the way the user left them.
  if (prefs.thinking !== undefined) controller.setThinking(prefs.thinking)
  // `--resume <id>` / `-c` run once the connection is attached, BEFORE any early prompt is
  // dispatched, so a prompt typed while connecting lands in the resumed session.
  controller.registerStartupTask(async () => {
    if (options.fork !== undefined) {
      try {
        const requested = options.fork.target ?? options.resumeSessionId
        if (requested !== undefined) {
          const resolved = await controller.resolveResumeId(requested)
          await controller.forkStoredSession(resolved)
          return true
        }
        const sessions = await controller.listSessions({ cwd: options.profile.cwd, limit: 1 })
        const latest = sessions[0]
        if (latest === undefined) {
          controller.addNotice(`no session to fork in ${options.profile.cwd} — starting a new one`, 'dim')
          return false
        }
        await controller.forkStoredSession(latest.sessionId)
        return true
      } catch (error) {
        controller.addNotice(`fork failed: ${error instanceof Error ? error.message : String(error)}`, 'err')
        return false
      }
    }
    if (options.resumeSessionId !== undefined) {
      try {
        const resolved = await controller.resolveResumeId(options.resumeSessionId)
        await controller.resumeSession(resolved)
        return true
      } catch (error) {
        controller.addNotice(`resume failed: ${error instanceof Error ? error.message : String(error)}`, 'err')
        return false
      }
    }
    if (options.continueSession === true) {
      try {
        const sessions = await controller.listSessions({ cwd: options.profile.cwd, limit: 1 })
        const latest = sessions[0]
        if (latest === undefined) {
          controller.addNotice(`no session to continue in ${options.profile.cwd} — starting a new one`, 'dim')
          return false
        }
        await controller.resumeSession(latest.sessionId)
        return true
      } catch (error) {
        controller.addNotice(`continue failed: ${error instanceof Error ? error.message : String(error)}`, 'err')
        return false
      }
    }
    return true
  })
  // An initial prompt rides the connecting queue: on a successful startup selection
  // (`--fork`/`--resume`/`-c`) it dispatches into the selected session, and if that
  // selection fails `failStartupSelection` restores it as a draft instead of submitting it
  // onto the wrong session.
  const initialPrompt = options.initialPrompt?.trim()
  if (initialPrompt !== undefined && initialPrompt.length > 0) {
    void controller.submit(initialPrompt)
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
  // The palette and layout the app is showing right now, so the exiting transcript matches
  // it. The preference may name any curated built-in palette or a custom `config.toml`
  // theme: it resolves against the config's registry (`auto` follows the probed terminal,
  // an unknown or deleted id falls back to `auto`).
  const themeEntry = resolveThemeEntry(themePreference, detected, themeConfig.registry, themeConfig.autoPair)
  let activePalette: Palette = themeEntry.palette
  let activeLayout: { rail: TurnRail; banner: BannerStyle; density: DensityStyle; timestamps: boolean } = {
    rail: turnRailById(prefs.rail),
    banner: prefs.banner ?? LAYOUT_DEFAULTS.banner,
    density: prefs.density ?? LAYOUT_DEFAULTS.density,
    timestamps: prefs.timestamps ?? false,
  }
  const altScreen = createAltScreenSession(sequence => { process.stdout.write(sequence) })
  if (fullscreen) {
    // Mouse reporting is a persisted choice (`/mouse`, `/config`): the alternate screen is
    // entered either way, so leaving still restores the terminal.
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
      shuttingDown = true
      // The terminal is being handed back to the shell: from here on nothing may re-enter
      // the alternate screen, re-enable mouse/paste reporting or repaint — a `Ctrl+G`
      // editor handover still in flight reads this in its `resume()`.
      markTuiExiting()
      programStatus.clear()
      altScreen.leave()
      const timer = setTimeout(() => { process.exit(1) }, 5000)
      timer.unref?.()
      // Abort a still-booting connect immediately, then close whatever it produced: a signal
      // landing while the connecting shell is up must neither strand the dsh child / its
      // `/tmp/dsh-tui-*` overlay nor wait out the boot (v0.6.2 Pass 2 P2, audit H2).
      abortConnect()
      void closePendingConnection()
        .then(() => controller.close())
        .catch(() => {})
        .finally(() => { clearTimeout(timer); process.exit(1) })
    },
  }
  const onSigint = (): void => {
    // Ignored while an ISIG editor (`code --wait`, `sublime -w`) owns the terminal: that
    // SIGINT was the user's Ctrl+C inside the editor, relayed to the whole foreground group.
    applyTuiSignal('SIGINT', { exiting }, shutdownActions)
  }
  const onSigterm = (): void => { applyTuiSignal('SIGTERM', { exiting }, shutdownActions) }
  const onSighup = (): void => { applyTuiSignal('SIGHUP', { exiting }, shutdownActions) }
  detachBootSignals()
  // `on` rather than `once`: a `once` listener removes itself before it runs, which makes
  // Ink's `signal-exit` see itself as the only remaining listener and re-raise the signal —
  // killing the process before the handler can close the controller and remove the overlay.
  // All three are detached again with `process.off` in the `finally` below.
  process.on('SIGTERM', onSigterm)
  process.on('SIGHUP', onSighup)
  process.on('SIGINT', onSigint)
  const appHandle = renderApp(React.createElement(App, {
    controller, profileName: options.profile.name, fullscreen,
    startResumePicker: options.resumePicker === true,
    initialPreferences: prefs,
    themeRegistry: themeConfig.registry,
    themeAutoPair: themeConfig.autoPair,
    ...(detected === undefined ? {} : { initialDetectedTheme: detected }),
    // `/theme` and `/config` change the live palette; the exit transcript follows it.
    onThemeChange: (_theme, palette) => { activePalette = palette },
    // The exit transcript follows the live rail/banner/density knobs too.
    onLayoutChange: layout => { activeLayout = layout },
    // 60 fps (`maxFps: 60`): Ink's default 30 fps throttles a click to a fresh frame ~34 ms
    // later, which a click-to-fold on a long transcript pays on every toggle (v0.5.6
    // Phase 1, deliverable 5). The activity tick still runs at 50 ms — this only removes
    // the extra frame-queue delay around input.
  }), { exitOnCtrlC: false, maxFps: 60 })
  let appClosed = false
  let connectFailure: string | undefined
  /** Attach the connection once it resolves (or tear the shell down when it fails). */
  const attachFlow = (async (): Promise<void> => {
    const connection = await connected
    if (connection === undefined) {
      // The TUI already closed (or a signal aborted the boot): the aborted `connect()` is
      // the expected outcome, not a failure to report (v0.6.2 startup audit H2).
      if (shuttingDown || bootExiting) return
      const outcome = connectOutcome
      connectFailure = describeConnectError(outcome !== undefined && 'error' in outcome ? outcome.error : 'unknown error')
      if (!appClosed) {
        appClosed = true
        appHandle.unmount?.()
      }
      return
    }
    if (bootExiting || shuttingDown) {
      await connection.close().catch(() => {})
      return
    }
    await controller.attach(connection)
    if (shuttingDown) return
    // Config overrides only apply to rows the composed profile actually mounts: a flag
    // naming a row this profile does not have (say `--url` on a dsh profile without `llm-flare`)
    // is ignored rather than written as a stray row, so say so once instead of staying silent.
    const ignoredOverrides = connection.overlaySummary?.ignoredOverrides ?? []
    if (ignoredOverrides.length > 0) {
      controller.addNotice(
        `ignored config override${ignoredOverrides.length === 1 ? '' : 's'} for dsh profile ${options.profile.dshProfile} (no such row): ${ignoredOverrides.join(', ')}`,
        'warn',
      )
    }
  })().catch((error: unknown) => {
    // An error raised while the TUI is already shutting down (`controller.attach` after an
    // aborted connect) is not a connect failure to report.
    if (shuttingDown || bootExiting) return
    connectFailure = describeConnectError(error)
    if (!appClosed) {
      appClosed = true
      appHandle.unmount?.()
    }
  })
  void attachFlow
  try {
    await appHandle.waitUntilExit()
    appClosed = true
  } finally {
    // The TUI is over: a late editor `resume()` must not touch the terminal either.
    markTuiExiting()
    // Exiting while still connecting (`/quit`, `Ctrl+D`, `Ctrl+C`) aborts the pending connect
    // at once — killing the dsh child and removing its overlay — so the process returns to
    // the shell immediately instead of hanging until `connect()` resolves or times out
    // (v0.6.2 startup audit H2).
    shuttingDown = true
    abortConnect()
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
      if (connectFailure === undefined) {
        const dump = plainTranscript(
          controller.getSnapshot(), process.stdout.columns ?? 100, activePalette, 1000, activeLayout,
        )
        if (dump.length > 0) process.stdout.write(dump + '\n')
      }
    }
  }
  if (connectFailure !== undefined) {
    console.error(`could not connect to ${options.profile.name}: ${connectFailure}`)
    return 1
  }
  return 0
}
