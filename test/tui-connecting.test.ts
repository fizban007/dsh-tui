import { PassThrough, Writable } from 'node:stream'
import React from 'react'
import { render } from 'ink'
import { afterEach, describe, expect, it } from 'vitest'
import { App } from '../src/ui/App.js'
import { SessionController } from '../src/ui/controller.js'
import { resetTuiExiting } from '../src/ui/shutdown.js'
import { makeFakeConnection } from './support/fixtures.js'

/**
 * The connecting shell (v0.6.2 Pass 2 P4): `<App />` mounted on a
 * `SessionController.pending` before `connect()` resolves.
 *
 * Ink writes its frame to a non-TTY stdout when the app unmounts (or a `<Static>` row
 * commits), so each test paints through a controlled interval and inspects the captured
 * output after `unmount()`.
 */

/** A non-TTY stdout: Ink writes its painted frame and `<Static>` rows into the buffer. */
class Capture extends Writable {
  isTTY = false
  columns = 100
  rows = 30
  private readonly chunks: string[] = []
  override _write(chunk: unknown, _e: BufferEncoding, cb: (e?: Error | null) => void): void {
    this.chunks.push(String(chunk))
    cb()
  }
  text(): string {
    return this.chunks.join('')
  }
}

function fakeStdin(): PassThrough {
  const s = new PassThrough() as unknown as PassThrough & {
    isTTY?: boolean
    setRawMode?: (mode: boolean) => unknown
    ref?: () => unknown
    unref?: () => unknown
  }
  s.isTTY = true
  s.setRawMode = () => s
  s.ref = () => s
  s.unref = () => s
  return s
}

const tick = (): Promise<void> => new Promise(resolve => { setTimeout(resolve, 20) })

function pendingProfile(): Parameters<typeof SessionController.pending>[0] {
  return {
    name: 'flare', dshProfile: 'flare', cwd: '/tmp', dshHome: '/tmp/.dsh', patches: [],
    env: { FLARE_API_KEY: 'sk-connect-secret-12345678' },
  }
}

function mount(controller: SessionController, fullscreen: boolean): {
  app: ReturnType<typeof render>
  stdin: PassThrough
  stdout: Capture
} {
  const stdin = fakeStdin()
  const stdout = new Capture()
  const app = render(React.createElement(App, { controller, profileName: 'flare', fullscreen }), {
    stdout: stdout as unknown as NodeJS.WritableStream,
    stdin: stdin as unknown as NodeJS.ReadableStream,
    stderr: new Capture() as unknown as NodeJS.WritableStream,
    exitOnCtrlC: false,
    interactive: false,
    patchConsole: false,
  })
  return { app, stdin, stdout }
}

afterEach(() => { resetTuiExiting() })

describe('connecting shell before connect resolves (v0.6.2 Pass 2 P4)', () => {
  it('fullscreen: paints the Connecting to flare… shell before any connection exists', async () => {
    const controller = SessionController.pending(pendingProfile())
    const { app, stdout } = mount(controller, true)
    await tick()
    expect(controller.getSnapshot().connecting).toBe(true)
    app.unmount()
    await tick()
    const out = stdout.text()
    // The banner and composer paint immediately, with the connecting status in the footer.
    expect(out).toContain('profile flare')
    expect(out).toContain('Connecting to flare…')
    expect(controller.getSnapshot().connecting).toBe(true)
  }, 20_000)

  it('keeps the 50 ms spinner tick alive while connecting (startup audit L1)', async () => {
    const controller = SessionController.pending(pendingProfile())
    // Count the renders: React re-reads the external store on every render, so a ticking
    // `animating` interval shows up as repeated `getSnapshot()` calls. Before the fix
    // `animating` ignored `state.connecting`, the interval never started, and the braille
    // spinner in `Connecting to flare…` stayed frozen on its first frame.
    const original = controller.getSnapshot.bind(controller)
    let renders = 0
    controller.getSnapshot = (): ReturnType<typeof original> => {
      renders += 1
      return original()
    }
    const { app, stdout } = mount(controller, true)
    await tick()
    const idleRenders = renders
    await new Promise(resolve => { setTimeout(resolve, 400) })
    app.unmount()
    await tick()
    // Half a second of connecting: several 50 ms ticks re-rendered the shell.
    expect(renders - idleRenders).toBeGreaterThanOrEqual(4)
    const out = stdout.text()
    expect(out).toContain('Connecting to flare…')
    // The painted footer carries a braille spinner glyph.
    expect(out.match(/[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]/)).not.toBeNull()
  }, 20_000)

  it('fullscreen: queues a prompt typed while connecting and dispatches it when attach resolves', async () => {
    const profile = pendingProfile()
    const controller = SessionController.pending(profile)
    const { app, stdin } = mount(controller, true)
    await tick()
    const bannerId = controller.getSnapshot().items[0]?.id

    // The composer is live while connecting: type a prompt and press Enter.
    stdin.write('queued early prompt')
    await tick()
    stdin.write('\r')
    await tick()
    expect(controller.getSnapshot().connecting).toBe(true)

    const queries: Array<Record<string, any>> = []
    const fake = makeFakeConnection({
      'session/query': (params) => { queries.push(params); return { kind: 'prompt', messageId: 'm1' } },
    }, { profile })
    await controller.attach(fake.connection)
    for (let attempt = 0; attempt < 100 && queries.length === 0; attempt += 1) await tick()
    expect(queries).toHaveLength(1)
    expect(queries[0]?.contentBlocks?.[0]).toEqual({ type: 'text', text: 'queued early prompt' })
    expect(controller.getSnapshot().connecting).toBe(false)
    // The banner hydrated in place: same item id, no second banner item.
    expect(controller.getSnapshot().items[0]?.kind).toBe('banner')
    expect(controller.getSnapshot().items[0]?.id).toBe(bannerId)
    app.unmount()
    await tick()
  }, 20_000)

  it('inline: keeps <Static> empty while connecting and commits the real banner once after attach', async () => {
    // While connecting: the connecting status is in the live region and the provisional
    // banner is NOT committed to `<Static>` (which can never take a printed row back).
    const first = SessionController.pending(pendingProfile())
    const whileConnecting = mount(first, false)
    await tick()
    await tick()
    whileConnecting.app.unmount()
    await tick()
    const connectingOut = whileConnecting.stdout.text()
    expect(connectingOut).toContain('Connecting to flare…')
    expect(connectingOut).not.toContain('profile flare')

    // After attach the hydrated banner commits to `<Static>` exactly once.
    const profile = pendingProfile()
    const second = SessionController.pending(profile)
    const afterAttach = mount(second, false)
    await tick()
    const queries: Array<Record<string, any>> = []
    const fake = makeFakeConnection({
      'session/query': (params) => { queries.push(params); return { kind: 'prompt', messageId: 'm1' } },
    }, { profile })
    await second.attach(fake.connection)
    await tick()
    await tick()
    afterAttach.app.unmount()
    await tick()
    const out = afterAttach.stdout.text()
    expect(out.split('profile flare').length - 1).toBe(1)
    expect(second.getSnapshot().connecting).toBe(false)
  }, 20_000)
})
