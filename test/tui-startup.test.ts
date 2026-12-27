import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import React from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { LAYOUT_DEFAULTS, resolveStartupPreferences, runTui, type TuiRenderHandle } from '../src/tui.js'
import { footerLine } from '../src/ui/chrome.js'
import { SessionController } from '../src/ui/controller.js'
import { plain } from '../src/ui/lines.js'
import { resetTuiExiting } from '../src/ui/shutdown.js'
import { BUILTIN_THEMES, PALETTES, type ThemeMeta } from '../src/ui/theme.js'
import { savePreferences, type TuiPreferences } from '../src/state/preferences.js'
import type { Connection } from '../src/dsh/connection.js'
import type { ResolvedProfile } from '../src/types.js'
import { makeFakeConnection } from './support/fixtures.js'

/**
 * Startup overlap and the connecting shell (v0.6.2 Pass 2 P2 + P4).
 *
 * `runTui` starts `connect()` in parallel with the theme probe, mounts `<App />` on a
 * `SessionController.pending` shell before the connection resolves, queues any early prompt
 * until `attach()`, hydrates the banner in place, and tears everything down cleanly on a
 * signal or a failed connect.
 */

const profile: ResolvedProfile = {
  name: 'flare',
  dshProfile: 'flare',
  cwd: '/tmp',
  dshHome: '/tmp/.dsh',
  patches: [],
  env: { FLARE_API_KEY: 'sk-connect-secret-12345678' },
}

const tick = (): Promise<void> => new Promise(resolve => { setTimeout(resolve, 20) })

async function waitFor(condition: () => boolean, attempts = 800): Promise<void> {
  for (let attempt = 0; attempt < attempts && !condition(); attempt += 1) {
    await new Promise(resolve => { setTimeout(resolve, 5) })
  }
  if (!condition()) throw new Error('condition was not met in time')
}

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void; reject: (error: unknown) => void } {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

interface MountedApp {
  controller: SessionController
  options: { exitOnCtrlC?: boolean; maxFps?: number }
  unmounts: number
  handle: TuiRenderHandle
}

/** A `renderApp` stand-in: records every mount so remounts are visible, unmount resolves. */
function fakeRenderApp(): { mounts: MountedApp[]; renderApp: (element: React.ReactElement, options: { exitOnCtrlC: boolean; maxFps: number }) => TuiRenderHandle } {
  const mounts: MountedApp[] = []
  return {
    mounts,
    renderApp: (element, options) => {
      const props = element.props as { controller: SessionController }
      let finish: () => void = () => {}
      const exit = new Promise<unknown>((resolve) => { finish = () => resolve(undefined) })
      const entry: MountedApp = {
        controller: props.controller,
        options,
        unmounts: 0,
        handle: {
          waitUntilExit: () => exit,
          unmount: () => {
            entry.unmounts += 1
            finish()
          },
        },
      }
      mounts.push(entry)
      return entry.handle
    },
  }
}

/** Pretend stdin/stdout are a TTY for one test, restoring the real values afterwards. */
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

let configHome = ''
let savedConfigHome: string | undefined
let savedProgramStatus: string | undefined

beforeEach(() => {
  configHome = mkdtempSync(join(tmpdir(), 'dsh-tui-startup-'))
  savedConfigHome = process.env.XDG_CONFIG_HOME
  savedProgramStatus = process.env.DSH_TUI_PROGRAM_STATUS
  process.env.XDG_CONFIG_HOME = configHome
  process.env.DSH_TUI_PROGRAM_STATUS = '0'
  resetTuiExiting()
})

afterEach(() => {
  if (savedConfigHome === undefined) delete process.env.XDG_CONFIG_HOME
  else process.env.XDG_CONFIG_HOME = savedConfigHome
  if (savedProgramStatus === undefined) delete process.env.DSH_TUI_PROGRAM_STATUS
  else process.env.DSH_TUI_PROGRAM_STATUS = savedProgramStatus
  resetTuiExiting()
  vi.restoreAllMocks()
  rmSync(configHome, { recursive: true, force: true })
})

describe('runTui parallel startup and the connecting shell (v0.6.2 Pass 2 P2 + P4)', () => {
  it('mounts the Connecting… shell before connect resolves, queues an early prompt and hydrates in place', async () => {
    const restoreTty = stubTty()
    const connection = deferred<Connection>()
    const { mounts, renderApp } = fakeRenderApp()
    const run = runTui({
      profile,
      mode: 'stock',
      pendingConnection: connection.promise,
      probeTheme: async () => 'dark',
      renderApp,
    })
    try {
      await waitFor(() => mounts.length === 1)
      const mount = mounts[0]!
      const controller = mount.controller
      // The shell is up while `connect()` is still pending.
      expect(controller.getSnapshot().connecting).toBe(true)
      expect(mounts).toHaveLength(1)
      // 60 fps, Ctrl+C handled by the app (unchanged Ink options).
      expect(mount.options).toEqual({ exitOnCtrlC: false, maxFps: 60 })

      // The footer carries the connecting status instead of the idle hint.
      const footer = plain(footerLine(
        controller.getSnapshot(), PALETTES.dark, 120, { text: '? for shortcuts', flash: false },
      ).spans)
      expect(footer).toContain('Connecting to flare…')
      expect(footer).not.toContain('? for shortcuts')

      // A provisional banner is on screen, and its id is the one hydration must keep.
      const banner = controller.getSnapshot().items[0]
      expect(banner?.kind).toBe('banner')
      const bannerId = banner?.id

      // The composer is live: a prompt submitted while connecting is held, not sent.
      const queries: Array<Record<string, any>> = []
      await controller.submit('early prompt')
      expect(queries).toHaveLength(0)
      expect(mount.unmounts).toBe(0)

      // `connect()` resolves: the prompt dispatches, the state stops connecting, and the
      // banner is hydrated IN PLACE (same item id, same mount — no Ink remount).
      const fake = makeFakeConnection({
        'session/query': (params) => { queries.push(params); return { kind: 'prompt', messageId: 'm1' } },
      }, { profile })
      connection.resolve(fake.connection)
      await waitFor(() => controller.getSnapshot().connecting !== true && queries.length === 1)
      expect(queries[0]?.contentBlocks?.[0]).toEqual({ type: 'text', text: 'early prompt' })
      const hydrated = controller.getSnapshot().items[0]
      expect(hydrated?.kind).toBe('banner')
      expect(hydrated?.id).toBe(bannerId)
      expect(mounts).toHaveLength(1)
      expect(mount.unmounts).toBe(0)

      mount.handle.unmount?.()
      await expect(run).resolves.toBe(0)
    } finally {
      restoreTty()
    }
  })

  it('shows the resolved worktree path and branch as a startup notice', async () => {
    const restoreTty = stubTty()
    const connection = deferred<Connection>()
    const { mounts, renderApp } = fakeRenderApp()
    const worktree = {
      path: '/state/dsh-tui/worktrees/repo/ci', branch: 'dst/ci', name: 'ci', repoRoot: '/repo', reused: false,
    }
    const run = runTui({
      profile,
      mode: 'stock',
      pendingConnection: connection.promise,
      probeTheme: async () => 'dark',
      renderApp,
      worktree,
    })
    try {
      await waitFor(() => mounts.length === 1)
      const controller = mounts[0]!.controller
      const notices = controller.getSnapshot().items.filter(item => item.kind === 'notice')
      expect(notices.some(item => (item as { text?: string }).text?.includes(`Worktree created: ${worktree.path} (branch dst/ci)`))).toBe(true)
      const fake = makeFakeConnection({}, { profile })
      connection.resolve(fake.connection)
      await waitFor(() => controller.getSnapshot().connecting !== true)
      mounts[0]!.handle.unmount?.()
      await expect(run).resolves.toBe(0)
    } finally {
      restoreTty()
    }
  })

  it('starts the connection itself before the theme probe when cli.ts passed none', async () => {
    const restoreTty = stubTty()
    const order: string[] = []
    const connection = deferred<Connection>()
    const { mounts, renderApp } = fakeRenderApp()
    const run = runTui({
      profile,
      mode: 'stock',
      connect: (() => {
        order.push('connect')
        return connection.promise
      }) as unknown as Parameters<typeof runTui>[0]['connect'],
      probeTheme: async () => {
        order.push('probe')
        return 'dark'
      },
      renderApp,
    })
    try {
      await waitFor(() => mounts.length === 1)
      // The connection started before the probe ran: they overlapped instead of serialising.
      expect(order).toEqual(['connect', 'probe'])
      const fake = makeFakeConnection({}, { profile })
      connection.resolve(fake.connection)
      await waitFor(() => mounts[0]!.controller.getSnapshot().connecting !== true)
      mounts[0]!.handle.unmount?.()
      await expect(run).resolves.toBe(0)
    } finally {
      restoreTty()
    }
  })

  it('tears the shell down, prints a redacted error and exits 1 when connect rejects', async () => {
    const restoreTty = stubTty()
    const { mounts, renderApp } = fakeRenderApp()
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    const connection = deferred<Connection>()
    const run = runTui({
      profile,
      mode: 'stock',
      pendingConnection: connection.promise,
      probeTheme: async () => 'dark',
      renderApp,
    })
    try {
      await waitFor(() => mounts.length === 1)
      connection.reject(new Error('bridge refused: FLARE_API_KEY=sk-connect-secret-12345678 rejected'))
      await waitFor(() => mounts[0]!.unmounts === 1)
      await expect(run).resolves.toBe(1)
      const printed = error.mock.calls.flat().map(part => String(part)).join('\n')
      expect(printed).toContain('could not connect to flare:')
      expect(printed).toContain('[redacted]')
      expect(printed).not.toContain('sk-connect-secret-12345678')
    } finally {
      restoreTty()
    }
  })

  it('never mounts the shell when connect already failed during the theme probe', async () => {
    const restoreTty = stubTty()
    const { mounts, renderApp } = fakeRenderApp()
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    const connection = deferred<Connection>()
    const run = runTui({
      profile,
      mode: 'stock',
      pendingConnection: connection.promise,
      probeTheme: async () => {
        connection.reject(new Error('no such profile'))
        await tick()
        return 'dark'
      },
      renderApp,
    })
    try {
      await expect(run).resolves.toBe(1)
      expect(mounts).toHaveLength(0)
      expect(error.mock.calls.flat().join('\n')).toContain('could not connect to flare: no such profile')
    } finally {
      restoreTty()
    }
  })

  it('closes a pending connection and exits when a signal lands while connecting', async () => {
    const restoreTty = stubTty()
    const connection = deferred<Connection>()
    const { mounts, renderApp } = fakeRenderApp()
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never)
    const run = runTui({
      profile,
      mode: 'stock',
      pendingConnection: connection.promise,
      probeTheme: async () => 'dark',
      renderApp,
    })
    try {
      await waitFor(() => mounts.length === 1)
      const fake = makeFakeConnection({}, { profile })
      const closeSpy = vi.fn(async () => {})
      ;(fake.connection as unknown as { close: () => Promise<void> }).close = closeSpy
      process.emit('SIGTERM', 'SIGTERM' as never)
      // A connection that resolves AFTER the signal is closed, never attached.
      connection.resolve(fake.connection)
      await waitFor(() => closeSpy.mock.calls.length >= 1 && exit.mock.calls.length >= 1)
      expect(exit).toHaveBeenCalledWith(1)
      expect(closeSpy.mock.calls.length).toBeGreaterThanOrEqual(1)
      mounts[0]!.handle.unmount?.()
      await run
    } finally {
      restoreTty()
    }
  })

  it('aborts the pending connect as soon as the shell exits while connecting (audit H2)', async () => {
    const restoreTty = stubTty()
    const connection = deferred<Connection>()
    const { mounts, renderApp } = fakeRenderApp()
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    // The abort hook rejects the in-flight connect, exactly as `connect()` does on abort.
    const abortConnect = vi.fn(() => {
      connection.reject(Object.assign(new Error('connect was aborted'), { name: 'AbortError' }))
    })
    const run = runTui({
      profile,
      mode: 'stock',
      pendingConnection: connection.promise,
      abortConnect,
      probeTheme: async () => 'dark',
      renderApp,
    })
    try {
      await waitFor(() => mounts.length === 1)
      expect(abortConnect).not.toHaveBeenCalled()
      // `/quit`, `Ctrl+D` and `Ctrl+C` on an empty prompt all unmount the app, which resolves
      // `waitUntilExit` and enters `runTui`'s `finally`.
      const closedAt = Date.now()
      mounts[0]!.handle.unmount?.()
      await expect(run).resolves.toBe(0)
      // The abort runs in the finally block, so the process returns at once rather than
      // waiting for the connect promise (or its 60 s timeout) to settle.
      expect(abortConnect).toHaveBeenCalledTimes(1)
      expect(Date.now() - closedAt).toBeLessThan(1000)
      // The aborted connect is the expected outcome, not a connect failure to print.
      expect(error).not.toHaveBeenCalled()
    } finally {
      restoreTty()
    }
  })

  it('aborts the connection runTui started itself when the shell exits while connecting (audit H2)', async () => {
    const restoreTty = stubTty()
    const connection = deferred<Connection>()
    const { mounts, renderApp } = fakeRenderApp()
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    let captured: AbortSignal | undefined
    const run = runTui({
      profile,
      mode: 'stock',
      connect: ((options: { signal?: AbortSignal }) => {
        captured = options.signal
        return connection.promise
      }) as unknown as Parameters<typeof runTui>[0]['connect'],
      probeTheme: async () => 'dark',
      renderApp,
    })
    try {
      await waitFor(() => mounts.length === 1)
      expect(captured).toBeDefined()
      expect(captured?.aborted).toBe(false)
      mounts[0]!.handle.unmount?.()
      await expect(run).resolves.toBe(0)
      expect(captured?.aborted).toBe(true)
      expect(error).not.toHaveBeenCalled()
    } finally {
      restoreTty()
    }
  })
})

describe('resolveStartupPreferences', () => {
  const empty = {} as NodeJS.ProcessEnv

  it('falls back to the built-in layout defaults when nothing is set anywhere', () => {
    const merged = resolveStartupPreferences({}, {}, empty)
    expect(merged.theme).toBe('auto')
    expect(merged.timestamps).toBe(false)
    expect(merged.rail).toBe(LAYOUT_DEFAULTS.rail)
    expect(merged.timelineRail).toBe(LAYOUT_DEFAULTS.timelineRail)
    expect(merged.banner).toBe(LAYOUT_DEFAULTS.banner)
    expect(merged.density).toBe(LAYOUT_DEFAULTS.density)
    expect(merged.footer).toBe(LAYOUT_DEFAULTS.footer)
    expect(LAYOUT_DEFAULTS).toEqual({
      rail: 'freehand', timelineRail: 'auto', banner: 'full', density: 'comfortable', footer: 'full',
    })
  })

  it('fills missing knobs from config.toml [ui] defaults and lets preferences.json win', () => {
    const ui = { theme: 'tokyo-night', rail: 'spineless', timelineRail: 'off', banner: 'compact', density: 'compact', footer: 'minimal', timestamps: true } as const
    const fromConfig = resolveStartupPreferences({}, ui, empty)
    expect(fromConfig).toMatchObject(ui)
    const fromPrefs = resolveStartupPreferences(
      { theme: 'light', rail: 'freehand', banner: 'hidden', density: 'comfortable', footer: 'full', timestamps: false },
      ui,
      empty,
    )
    expect(fromPrefs.theme).toBe('light')
    expect(fromPrefs.rail).toBe('freehand')
    expect(fromPrefs.banner).toBe('hidden')
    expect(fromPrefs.density).toBe('comfortable')
    expect(fromPrefs.footer).toBe('full')
    expect(fromPrefs.timestamps).toBe(false)
    // The knob preferences.json omits still falls back to the config default.
    expect(fromPrefs.timelineRail).toBe('off')
  })

  it('lets DSH_TUI_THEME win over both the saved file and the config default', () => {
    const merged = resolveStartupPreferences(
      { theme: 'dark', rail: 'spineless' },
      { theme: 'tokyo-night', rail: 'freehand' },
      { DSH_TUI_THEME: ' Light ' } as NodeJS.ProcessEnv,
    )
    expect(merged.theme).toBe('light')
    // The env override only covers the theme: layout knobs stay saved/config choices.
    expect(merged.rail).toBe('spineless')
    // An env value the theme registry does not accept is ignored.
    expect(resolveStartupPreferences({ theme: 'dark' }, {}, { DSH_TUI_THEME: 'solarized' } as NodeJS.ProcessEnv).theme).toBe('dark')
  })
})

describe('v0.6.3 audit fixes: DSH_TUI_THEME registry and OSC 11 probe gating', () => {
  const custom: ThemeMeta = {
    id: 'my-custom', name: 'My Custom', description: 'custom test palette', polarity: 'dark',
    palette: BUILTIN_THEMES[0]!.palette,
  }

  it('accepts curated ids, the terminal alias and custom registry themes in DSH_TUI_THEME', () => {
    // Curated ids beat the saved preference.
    expect(resolveStartupPreferences(
      { theme: 'dark' }, {}, { DSH_TUI_THEME: 'tokyo-night' } as NodeJS.ProcessEnv,
    ).theme).toBe('tokyo-night')
    // The `terminal` alias normalises to the ANSI theme id.
    expect(resolveStartupPreferences(
      { theme: 'dark' }, {}, { DSH_TUI_THEME: 'terminal' } as NodeJS.ProcessEnv,
    ).theme).toBe('ansi')
    // A custom theme resolves against the registry the TUI loaded from config.toml.
    expect(resolveStartupPreferences(
      { theme: 'dark' }, {}, { DSH_TUI_THEME: 'my-custom' } as NodeJS.ProcessEnv, [...BUILTIN_THEMES, custom],
    ).theme).toBe('my-custom')
    // Without that registry the same id is still ignored.
    expect(resolveStartupPreferences(
      { theme: 'dark' }, {}, { DSH_TUI_THEME: 'my-custom' } as NodeJS.ProcessEnv,
    ).theme).toBe('dark')
  })

  /** Write `preferences.json` into the temp state dir `runTui` reads, returning a restore hook. */
  function writePrefs(prefs: TuiPreferences): () => void {
    const previous = process.env.XDG_STATE_HOME
    process.env.XDG_STATE_HOME = join(configHome, 'state')
    savePreferences(prefs, process.env)
    return () => {
      if (previous === undefined) delete process.env.XDG_STATE_HOME
      else process.env.XDG_STATE_HOME = previous
    }
  }

  /** Mount `runTui` once against a fake connection, recording the probe and the App props. */
  async function bootOnce(probe: ReturnType<typeof vi.fn>): Promise<{
    probeCalls: number
    props: Record<string, unknown>
  }> {
    const connection = deferred<Connection>()
    const props: Array<Record<string, unknown>> = []
    let finish: () => void = () => {}
    let unmount: (() => void) | undefined
    const run = runTui({
      profile,
      mode: 'stock',
      pendingConnection: connection.promise,
      probeTheme: probe as unknown as Parameters<typeof runTui>[0]['probeTheme'],
      renderApp: (element) => {
        props.push(element.props as Record<string, unknown>)
        const exit = new Promise<unknown>((resolve) => { finish = () => resolve(undefined) })
        unmount = () => { finish() }
        return { waitUntilExit: () => exit, unmount }
      },
    })
    await waitFor(() => props.length === 1)
    const fake = makeFakeConnection({}, { profile })
    connection.resolve(fake.connection)
    const controller = props[0]!.controller as SessionController
    await waitFor(() => controller.getSnapshot().connecting !== true)
    unmount?.()
    await expect(run).resolves.toBe(0)
    return { probeCalls: probe.mock.calls.length, props: props[0]! }
  }

  it('probes the terminal background when preferences.json names a deleted custom theme', async () => {
    const restoreTty = stubTty()
    const restoreState = writePrefs({ theme: 'deleted-custom-theme' })
    try {
      const probe = vi.fn(async () => 'light' as const)
      const { probeCalls } = await bootOnce(probe)
      // The unknown id falls back to `auto`, which needs the terminal background.
      expect(probeCalls).toBe(1)
    } finally {
      restoreState()
      restoreTty()
    }
  })

  it('probes the terminal background for the adaptive ansi palette and passes the detection to the app', async () => {
    const restoreTty = stubTty()
    const restoreState = writePrefs({ theme: 'ansi' })
    try {
      const probe = vi.fn(async () => 'light' as const)
      const { probeCalls, props } = await bootOnce(probe)
      // `ansi` is adaptive: its polarity is whatever the terminal reports.
      expect(probeCalls).toBe(1)
      expect(props.initialDetectedTheme).toBe('light')
    } finally {
      restoreState()
      restoreTty()
    }
  })

  it('skips the terminal probe for a theme with a fixed polarity', async () => {
    const restoreTty = stubTty()
    const restoreState = writePrefs({ theme: 'tokyo-night' })
    try {
      const probe = vi.fn(async () => 'light' as const)
      const { probeCalls, props } = await bootOnce(probe)
      expect(probeCalls).toBe(0)
      expect(props.initialDetectedTheme).toBeUndefined()
    } finally {
      restoreState()
      restoreTty()
    }
  })
})

/**
 * A failed startup session selection (v0.6.4 H03): when `--resume <id>` or `-c` cannot
 * select the session the user asked for, an early prompt typed while connecting must not
 * be dispatched onto the fresh session nobody chose — it is handed back as a draft.
 */
describe('startup resume/continue selection failures hold early prompts back (v0.6.4 H03)', () => {
  /** Boot `runTui` against a fake connection with the given startup options and handlers. */
  async function bootWithEarlyPrompt(
    options: { resumeSessionId?: string; continueSession?: boolean; fork?: { target?: string }; methods?: string[] },
    handlers: Record<string, (params: any) => unknown>,
  ): Promise<{ controller: SessionController; queries: unknown[]; finish: () => Promise<number> }> {
    const connection = deferred<Connection>()
    const { mounts, renderApp } = fakeRenderApp()
    const run = runTui({
      profile,
      mode: 'stock',
      pendingConnection: connection.promise,
      probeTheme: async () => 'dark',
      renderApp,
      ...options,
    })
    await waitFor(() => mounts.length === 1)
    const controller = mounts[0]!.controller
    // The user submits a prompt while the shell is still connecting.
    await controller.submit('early prompt')
    const queries: unknown[] = []
    const fake = makeFakeConnection({
      ...handlers,
      'session/query': (params: unknown) => {
        queries.push(params)
        return { kind: 'prompt', messageId: 'm1' }
      },
    }, { profile, ...(options.methods === undefined ? {} : { methods: options.methods }) })
    connection.resolve(fake.connection)
    await waitFor(() => controller.getSnapshot().connecting !== true)
    await tick()
    return {
      controller,
      queries,
      finish: async () => {
        mounts[0]!.handle.unmount?.()
        return await run
      },
    }
  }

  it('dispatches nothing and restores the draft when --resume fails', async () => {
    const restoreTty = stubTty()
    try {
      const { controller, queries, finish } = await bootWithEarlyPrompt(
        { resumeSessionId: 'missing-session' },
        { 'session/resume': () => { throw new Error('missing') } },
      )
      expect(queries).toEqual([])
      const state = controller.getSnapshot()
      expect(state.items.some(item => item.kind === 'notice' && item.text.includes('resume failed: missing'))).toBe(true)
      expect(state.restoredDraft).toBe('early prompt')
      expect(state.queuedPrompts ?? []).toEqual([])
      expect(state.items.some(item => item.kind === 'user')).toBe(false)
      expect(state.pendingEchoIds ?? []).toEqual([])
      await expect(finish()).resolves.toBe(0)
    } finally {
      restoreTty()
    }
  })

  it('dispatches nothing when -c finds no session to continue', async () => {
    const restoreTty = stubTty()
    try {
      const { controller, queries, finish } = await bootWithEarlyPrompt(
        { continueSession: true },
        { 'session/list': () => ({ sessions: [] }) },
      )
      expect(queries).toEqual([])
      const state = controller.getSnapshot()
      expect(state.items.some(item => item.kind === 'notice' && item.text.includes('no session to continue'))).toBe(true)
      expect(state.restoredDraft).toBe('early prompt')
      await expect(finish()).resolves.toBe(0)
    } finally {
      restoreTty()
    }
  })

  it('dispatches nothing when -c cannot list sessions', async () => {
    const restoreTty = stubTty()
    try {
      const { controller, queries, finish } = await bootWithEarlyPrompt(
        { continueSession: true },
        { 'session/list': () => { throw new Error('list boom') } },
      )
      expect(queries).toEqual([])
      const state = controller.getSnapshot()
      expect(state.items.some(item => item.kind === 'notice' && item.text.includes('continue failed: list boom'))).toBe(true)
      expect(state.restoredDraft).toBe('early prompt')
      await expect(finish()).resolves.toBe(0)
    } finally {
      restoreTty()
    }
  })

  it('resolves --resume <title> through session/list before resuming the matched id', async () => {
    const restoreTty = stubTty()
    try {
      const resumes: unknown[] = []
      const { controller, queries, finish } = await bootWithEarlyPrompt(
        { resumeSessionId: 'fix-login-bug' },
        {
          'session/list': () => ({
            sessions: [
              { sessionId: 'abc12345-1111-2222-3333-444455556666', title: 'Fix login bug' },
              { sessionId: 'abc12345-9999-8888-7777-666655554444', title: 'Fix login tests' },
            ],
          }),
          'session/resume': (params: unknown) => {
            resumes.push(params)
            return {}
          },
        },
      )
      await waitFor(() => queries.length === 1)
      expect(resumes).toEqual([{ sessionId: 'abc12345-1111-2222-3333-444455556666' }])
      expect(queries[0]).toMatchObject({ sessionId: 'abc12345-1111-2222-3333-444455556666' })
      expect(controller.getSnapshot().items.some(item => item.kind === 'notice' && item.text.includes('resume failed'))).toBe(false)
      await expect(finish()).resolves.toBe(0)
    } finally {
      restoreTty()
    }
  })

  it('forks --fork <title> once attached, resumes only the child and dispatches early prompts to it', async () => {
    const restoreTty = stubTty()
    try {
      const forks: unknown[] = []
      const resumes: unknown[] = []
      const { controller, queries, finish } = await bootWithEarlyPrompt(
        { fork: { target: 'fix-login-bug' }, methods: ['session/fork', 'session/history', 'session/set-config', 'session/close'] },
        {
          'session/list': (params: any) => {
            expect(params).toEqual({ limit: 1000 })
            return {
              sessions: [
                { sessionId: 'abc12345-1111-2222-3333-444455556666', title: 'Fix login bug' },
                { sessionId: 'abc12345-9999-8888-7777-666655554444', title: 'Fix login tests' },
              ],
            }
          },
          'session/fork': (params: unknown) => {
            forks.push(params)
            return { sessionId: 'child-fork-1', at: 12 }
          },
          'session/resume': (params: any) => {
            resumes.push(params)
            if (params.sessionId === 'child-fork-1') return {}
            throw new Error('the original session was opened')
          },
          'session/history': () => ({ sessionId: 'child-fork-1', header: { cwd: '/tmp' }, total: 0, events: [], nextCursor: null }),
          'session/set-config': () => ({ selection: { provider: 'flare', model: 'local-model' } }),
        },
      )
      await waitFor(() => queries.length === 1)
      expect(forks).toEqual([{ sessionId: 'abc12345-1111-2222-3333-444455556666' }])
      expect(resumes).toEqual([{ sessionId: 'child-fork-1' }])
      expect(queries[0]).toMatchObject({ sessionId: 'child-fork-1' })
      expect(controller.getSnapshot().sessionId).toBe('child-fork-1')
      expect(controller.getSnapshot().items.some(item => item.kind === 'notice' && item.text.includes('fork failed'))).toBe(false)
      await expect(finish()).resolves.toBe(0)
    } finally {
      restoreTty()
    }
  })

  it('bare --fork forks the most recent session in cwd, and --resume <id> --fork forks that session', async () => {
    const restoreTty = stubTty()
    try {
      const latestForks: unknown[] = []
      const latest = await bootWithEarlyPrompt(
        { fork: {}, methods: ['session/fork', 'session/history', 'session/set-config', 'session/close'] },
        {
          'session/list': (params: any) => {
            expect(params).toEqual({ cwd: '/tmp', limit: 1 })
            return { sessions: [{ sessionId: 'latest-session', cwd: '/tmp', title: 'Latest' }] }
          },
          'session/fork': (params: unknown) => {
            latestForks.push(params)
            return { sessionId: 'child-latest', at: 3 }
          },
          'session/resume': () => ({}),
          'session/history': () => ({ sessionId: 'child-latest', header: { cwd: '/tmp' }, total: 0, events: [], nextCursor: null }),
          'session/set-config': () => ({ selection: { provider: 'flare', model: 'local-model' } }),
        },
      )
      await waitFor(() => latest.queries.length === 1)
      expect(latestForks).toEqual([{ sessionId: 'latest-session' }])
      expect(latest.controller.getSnapshot().sessionId).toBe('child-latest')
      await expect(latest.finish()).resolves.toBe(0)

      const combinedForks: unknown[] = []
      const combinedResumes: unknown[] = []
      const combined = await bootWithEarlyPrompt(
        { resumeSessionId: 'resume-target-1234', fork: {}, methods: ['session/fork', 'session/history', 'session/set-config', 'session/close'] },
        {
          'session/list': () => ({ sessions: [{ sessionId: 'resume-target-1234', title: 'Resume target' }] }),
          'session/fork': (params: unknown) => {
            combinedForks.push(params)
            return { sessionId: 'child-combined', at: 4 }
          },
          'session/resume': (params: unknown) => { combinedResumes.push(params); return {} },
          'session/history': () => ({ sessionId: 'child-combined', header: { cwd: '/tmp' }, total: 0, events: [], nextCursor: null }),
          'session/set-config': () => ({ selection: { provider: 'flare', model: 'local-model' } }),
        },
      )
      await waitFor(() => combined.queries.length === 1)
      expect(combinedForks).toEqual([{ sessionId: 'resume-target-1234' }])
      expect(combinedResumes).toEqual([{ sessionId: 'child-combined' }])
      await expect(combined.finish()).resolves.toBe(0)
    } finally {
      restoreTty()
    }
  })

  it('fails --fork clearly when session/fork is unadvertised or there is no session to fork', async () => {
    const restoreTty = stubTty()
    try {
      const resumes: unknown[] = []
      const unsupported = await bootWithEarlyPrompt(
        { fork: { target: 'stored-session' }, methods: ['session/list', 'session/history'] },
        {
          'session/list': () => ({ sessions: [{ sessionId: 'stored-session', title: 'Stored' }] }),
          'session/resume': (params: unknown) => { resumes.push(params); return {} },
        },
      )
      expect(resumes).toEqual([])
      expect(unsupported.queries).toEqual([])
      const unsupportedState = unsupported.controller.getSnapshot()
      expect(unsupportedState.items.some(item => item.kind === 'notice' && item.text.includes('fork failed: fork needs the sessionData service'))).toBe(true)
      expect(unsupportedState.restoredDraft).toBe('early prompt')
      await expect(unsupported.finish()).resolves.toBe(0)

      const empty = await bootWithEarlyPrompt(
        { fork: {}, methods: ['session/fork'] },
        { 'session/list': () => ({ sessions: [] }) },
      )
      expect(empty.queries).toEqual([])
      const emptyState = empty.controller.getSnapshot()
      expect(emptyState.items.some(item => item.kind === 'notice' && item.text.includes('no session to fork'))).toBe(true)
      expect(emptyState.restoredDraft).toBe('early prompt')
      await expect(empty.finish()).resolves.toBe(0)
    } finally {
      restoreTty()
    }
  })
})

/**
 * The startup queue across `runTui` (v0.6.5 N03 and N11): a `/permission ...` command
 * submitted between two early prompts runs in its own place after attach, and a failed
 * resume keeps the whole parked sequence until the restored head prompt is submitted.
 */
describe('v0.6.5 startup queue ordering and parked restore (N03, N11)', () => {
  it('drains a /permission command queued between early prompts in exact order after attach (N03)', async () => {
    const restoreTty = stubTty()
    try {
      const connection = deferred<Connection>()
      const { mounts, renderApp } = fakeRenderApp()
      const run = runTui({
        profile, mode: 'stock', pendingConnection: connection.promise, probeTheme: async () => 'dark', renderApp,
      })
      await waitFor(() => mounts.length === 1)
      const controller = mounts[0]!.controller
      await controller.submit('first prompt')
      await controller.submit('/permission read-only', false)
      await controller.submit('second prompt')
      expect(controller.getSnapshot().queuedPrompts).toEqual(['/permission read-only', 'second prompt'])
      const queries: string[] = []
      const fake = makeFakeConnection({
        'session/query': (params: any) => {
          const text = String(params?.contentBlocks?.[0]?.text ?? '')
          queries.push(text)
          return text === '/permission read-only'
            ? { kind: 'command', execution: { commandId: 'cmd-perm' } }
            : { kind: 'prompt', messageId: 'm1' }
        },
      }, { profile })
      connection.resolve(fake.connection)
      await waitFor(() => controller.getSnapshot().connecting !== true)
      const sessionId = controller.getSnapshot().sessionId
      await waitFor(() => queries.length === 1)
      expect(queries).toEqual(['first prompt'])
      fake.notify('session.status', { sessionId, status: 'running' })
      fake.notify('session.event', { sessionId, event: { type: 'turn/end', data: { reason: { kind: 'completed' } } } })
      fake.notify('session.status', { sessionId, status: 'idle' })
      fake.notify('session.query.completed', { sessionId })
      await waitFor(() => queries.length === 2)
      expect(queries).toEqual(['first prompt', '/permission read-only'])
      expect(controller.getSnapshot().queuedPrompts).toEqual(['second prompt'])
      // The native command's own completion releases the next queued prompt.
      fake.notify('session.query.completed', { sessionId, commandId: 'cmd-perm' })
      await waitFor(() => queries.length === 3)
      expect(queries).toEqual(['first prompt', '/permission read-only', 'second prompt'])
      mounts[0]!.handle.unmount?.()
      await expect(run).resolves.toBe(0)
    } finally {
      restoreTty()
    }
  })

  it('keeps a failed-resume sequence parked until the restored head prompt is submitted (N11)', async () => {
    const restoreTty = stubTty()
    try {
      const connection = deferred<Connection>()
      const { mounts, renderApp } = fakeRenderApp()
      const run = runTui({
        profile, mode: 'stock', pendingConnection: connection.promise, probeTheme: async () => 'dark', renderApp,
        resumeSessionId: 'missing-session',
      })
      await waitFor(() => mounts.length === 1)
      const controller = mounts[0]!.controller
      await controller.submit('first prompt')
      await controller.submit('second prompt')
      const queries: string[] = []
      const fake = makeFakeConnection({
        'session/resume': () => { throw new Error('missing') },
        'session/query': (params: any) => {
          queries.push(String(params?.contentBlocks?.[0]?.text ?? ''))
          return { kind: 'prompt', messageId: 'm1' }
        },
      }, { profile })
      connection.resolve(fake.connection)
      await waitFor(() => controller.getSnapshot().connecting !== true)
      await tick()
      expect(queries).toEqual([])
      const state = controller.getSnapshot()
      expect(state.restoredDraft).toBe('first prompt')
      expect(state.queuedPrompts).toEqual(['second prompt'])
      const sessionId = state.sessionId

      // An unrelated draft (`three`) does not release the parked follow-up.
      await controller.submit('three')
      fake.notify('session.status', { sessionId, status: 'running' })
      fake.notify('session.event', { sessionId, event: { type: 'turn/end', data: { reason: { kind: 'completed' } } } })
      fake.notify('session.status', { sessionId, status: 'idle' })
      await tick()
      expect(queries).toEqual(['three'])
      expect(controller.getSnapshot().queuedPrompts).toEqual(['second prompt'])

      // The restored head prompt runs first and only then drains the follow-up.
      expect(controller.takeRestoredDraft()).toBe('first prompt')
      await controller.submit('first prompt')
      fake.notify('session.status', { sessionId, status: 'running' })
      fake.notify('session.event', { sessionId, event: { type: 'turn/end', data: { reason: { kind: 'completed' } } } })
      fake.notify('session.status', { sessionId, status: 'idle' })
      await waitFor(() => queries.length === 3)
      expect(queries).toEqual(['three', 'first prompt', 'second prompt'])
      expect(controller.getSnapshot().queuedPrompts).toEqual([])
      mounts[0]!.handle.unmount?.()
      await expect(run).resolves.toBe(0)
    } finally {
      restoreTty()
    }
  })
})

/**
 * Interactive initial prompt (Piece #7): `-i/--initial-prompt` or `dst tui <prompt>`
 * rides the connecting queue, dispatches only after the startup session selection
 * (`--resume`/`-c`/`--fork`) completes, and is handed back as a draft (never submitted
 * into the wrong session) when that selection fails.
 */
describe('interactive initial prompt dispatch (Piece #7)', () => {
  it('dispatches the initial prompt once the connection attaches', async () => {
    const restoreTty = stubTty()
    const connection = deferred<Connection>()
    const { mounts, renderApp } = fakeRenderApp()
    const run = runTui({
      profile,
      mode: 'stock',
      pendingConnection: connection.promise,
      probeTheme: async () => 'dark',
      renderApp,
      initialPrompt: 'fix the failing tests',
    })
    try {
      await waitFor(() => mounts.length === 1)
      const controller = mounts[0]!.controller
      expect(controller.getSnapshot().connecting).toBe(true)
      const queries: Array<Record<string, any>> = []
      const fake = makeFakeConnection({
        'session/query': (params: any) => {
          queries.push(params)
          return { kind: 'prompt', messageId: 'm1' }
        },
      }, { profile })
      connection.resolve(fake.connection)
      await waitFor(() => queries.length === 1)
      expect(queries[0]?.contentBlocks?.[0]).toEqual({ type: 'text', text: 'fix the failing tests' })
      expect(controller.getSnapshot().items.some(item => item.kind === 'user')).toBe(true)
      mounts[0]!.handle.unmount?.()
      await expect(run).resolves.toBe(0)
    } finally {
      restoreTty()
    }
  })

  it('resumes --resume <id> before dispatching the initial prompt into that session', async () => {
    const restoreTty = stubTty()
    const connection = deferred<Connection>()
    const { mounts, renderApp } = fakeRenderApp()
    const order: string[] = []
    const resumes: unknown[] = []
    const queries: Array<Record<string, any>> = []
    const run = runTui({
      profile,
      mode: 'stock',
      pendingConnection: connection.promise,
      probeTheme: async () => 'dark',
      renderApp,
      resumeSessionId: 'stored-session-id',
      initialPrompt: 'continue the refactor',
    })
    try {
      await waitFor(() => mounts.length === 1)
      const controller = mounts[0]!.controller
      const fake = makeFakeConnection({
        'session/resume': (params: any) => {
          order.push('resume')
          resumes.push(params)
          return {}
        },
        'session/history': () => ({ sessionId: 'stored-session-id', header: { cwd: '/tmp' }, total: 0, events: [], nextCursor: null }),
        'session/query': (params: any) => {
          order.push('query')
          queries.push(params)
          return { kind: 'prompt', messageId: 'm1' }
        },
      }, { profile })
      connection.resolve(fake.connection)
      await waitFor(() => queries.length === 1)
      expect(resumes).toEqual([{ sessionId: 'stored-session-id' }])
      expect(order).toEqual(['resume', 'query'])
      expect(queries[0]).toMatchObject({ sessionId: 'stored-session-id' })
      expect(queries[0]?.contentBlocks?.[0]).toEqual({ type: 'text', text: 'continue the refactor' })
      mounts[0]!.handle.unmount?.()
      await expect(run).resolves.toBe(0)
    } finally {
      restoreTty()
    }
  })

  it('continues the latest session (-c) before dispatching the initial prompt', async () => {
    const restoreTty = stubTty()
    const connection = deferred<Connection>()
    const { mounts, renderApp } = fakeRenderApp()
    const resumes: unknown[] = []
    const queries: Array<Record<string, any>> = []
    const run = runTui({
      profile,
      mode: 'stock',
      pendingConnection: connection.promise,
      probeTheme: async () => 'dark',
      renderApp,
      continueSession: true,
      initialPrompt: 'keep going',
    })
    try {
      await waitFor(() => mounts.length === 1)
      const controller = mounts[0]!.controller
      const fake = makeFakeConnection({
        'session/list': () => ({ sessions: [{ sessionId: 'latest-session', cwd: '/tmp', title: 'Latest' }] }),
        'session/resume': (params: any) => {
          resumes.push(params)
          return {}
        },
        'session/history': () => ({ sessionId: 'latest-session', header: { cwd: '/tmp' }, total: 0, events: [], nextCursor: null }),
        'session/query': (params: any) => {
          queries.push(params)
          return { kind: 'prompt', messageId: 'm1' }
        },
      }, { profile })
      connection.resolve(fake.connection)
      await waitFor(() => queries.length === 1)
      expect(resumes).toEqual([{ sessionId: 'latest-session' }])
      expect(queries[0]).toMatchObject({ sessionId: 'latest-session' })
      expect(queries[0]?.contentBlocks?.[0]).toEqual({ type: 'text', text: 'keep going' })
      mounts[0]!.handle.unmount?.()
      await expect(run).resolves.toBe(0)
    } finally {
      restoreTty()
    }
  })

  it('forks --fork before dispatching the initial prompt into the child session', async () => {
    const restoreTty = stubTty()
    const connection = deferred<Connection>()
    const { mounts, renderApp } = fakeRenderApp()
    const forks: unknown[] = []
    const resumes: unknown[] = []
    const queries: Array<Record<string, any>> = []
    const run = runTui({
      profile,
      mode: 'stock',
      pendingConnection: connection.promise,
      probeTheme: async () => 'dark',
      renderApp,
      fork: { target: 'source-session' },
      initialPrompt: 'continue on the child',
    })
    try {
      await waitFor(() => mounts.length === 1)
      const controller = mounts[0]!.controller
      const fake = makeFakeConnection({
        'session/fork': (params: any) => {
          forks.push(params)
          return { sessionId: 'child-fork-1', at: 12 }
        },
        'session/resume': (params: any) => {
          resumes.push(params)
          if (params.sessionId === 'child-fork-1') return {}
          throw new Error('the original session was opened')
        },
        'session/history': () => ({ sessionId: 'child-fork-1', header: { cwd: '/tmp' }, total: 0, events: [], nextCursor: null }),
        'session/query': (params: any) => {
          queries.push(params)
          return { kind: 'prompt', messageId: 'm1' }
        },
      }, { profile, methods: ['session/fork', 'session/history', 'session/set-config', 'session/close', 'session/list'] })
      connection.resolve(fake.connection)
      await waitFor(() => queries.length === 1)
      expect(forks).toEqual([{ sessionId: 'source-session' }])
      expect(resumes).toEqual([{ sessionId: 'child-fork-1' }])
      expect(queries[0]).toMatchObject({ sessionId: 'child-fork-1' })
      expect(queries[0]?.contentBlocks?.[0]).toEqual({ type: 'text', text: 'continue on the child' })
      mounts[0]!.handle.unmount?.()
      await expect(run).resolves.toBe(0)
    } finally {
      restoreTty()
    }
  })

  it('hands the initial prompt back as a draft without submitting when the startup selection fails', async () => {
    const restoreTty = stubTty()
    const connection = deferred<Connection>()
    const { mounts, renderApp } = fakeRenderApp()
    const queries: unknown[] = []
    const run = runTui({
      profile,
      mode: 'stock',
      pendingConnection: connection.promise,
      probeTheme: async () => 'dark',
      renderApp,
      resumeSessionId: 'missing-session',
      initialPrompt: 'continue',
    })
    try {
      await waitFor(() => mounts.length === 1)
      const controller = mounts[0]!.controller
      const fake = makeFakeConnection({
        'session/resume': () => { throw new Error('missing') },
        'session/query': (params: any) => {
          queries.push(params)
          return { kind: 'prompt', messageId: 'm1' }
        },
      }, { profile })
      connection.resolve(fake.connection)
      await waitFor(() => controller.getSnapshot().connecting !== true)
      await tick()
      expect(queries).toEqual([])
      const state = controller.getSnapshot()
      expect(state.restoredDraft).toBe('continue')
      expect(state.queuedPrompts ?? []).toEqual([])
      expect(state.items.some(item => item.kind === 'user')).toBe(false)
      expect(state.items.some(item => item.kind === 'notice' && item.text.includes('resume failed: missing'))).toBe(true)
      mounts[0]!.handle.unmount?.()
      await expect(run).resolves.toBe(0)
    } finally {
      restoreTty()
    }
  })
})
