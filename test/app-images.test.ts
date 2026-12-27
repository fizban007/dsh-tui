import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough, Writable } from 'node:stream'
import React from 'react'
import { render } from 'ink'
import { afterEach, describe, expect, it } from 'vitest'
import { App } from '../src/ui/App.js'
import type { SessionController, SessionState } from '../src/ui/controller.js'
import type { ClipboardImageResult } from '../src/core/clipboard.js'
import type { PromptImage } from '../src/core/images.js'

const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d])
const PNG_DATA = PNG_BYTES.toString('base64')
const CLIPBOARD_IMAGE = { mediaType: 'image/png' as const, data: PNG_DATA, bytes: PNG_BYTES.length }

class Capture extends Writable {
  isTTY = false
  columns = 100
  rows = 30
  private readonly chunks: string[] = []
  override _write(chunk: unknown, _encoding: BufferEncoding, callback: (error?: Error | null) => void): void {
    this.chunks.push(String(chunk))
    callback()
  }
  text(): string {
    return this.chunks.join('')
  }
  frames(): string[] {
    return this.chunks.filter(chunk => chunk.trim().length > 0)
  }
  lastFrame(): string {
    return this.frames().at(-1) ?? ''
  }
}

function fakeStdin(): PassThrough {
  const stdin = new PassThrough() as PassThrough & {
    isTTY?: boolean
    setRawMode?: (mode: boolean) => unknown
    ref?: () => unknown
    unref?: () => unknown
  }
  stdin.isTTY = true
  stdin.setRawMode = () => stdin
  stdin.ref = () => stdin
  stdin.unref = () => stdin
  return stdin
}

const tick = (): Promise<void> => new Promise(resolve => { setTimeout(resolve, 25) })

interface SubmitRecord {
  text: string
  images?: readonly PromptImage[]
}

function idleState(cwd: string, extra: Partial<SessionState> = {}): SessionState {
  return {
    sessionId: 's', profile: 'test', dshProfile: 'test', cwd, title: '',
    route: { provider: 'flare', model: 'local-model' },
    status: 'idle', inFlight: false, switching: false, items: [],
    live: { reasoning: '', text: '', tools: {} }, hint: '',
    thinking: 'titles', bridgeMethods: [], stepChars: 0, streamChars: 0, stopping: false,
    ...extra,
  }
}

function makeController(cwd: string, extra: Partial<SessionState> = {}) {
  let snapshot = idleState(cwd, extra)
  const listeners = new Set<() => void>()
  const notify = (): void => { for (const listener of [...listeners]) listener() }
  const submits: SubmitRecord[] = []
  const steers: SubmitRecord[] = []
  const notices: Array<[string, string | undefined]> = []
  const enqueued: SubmitRecord[] = []
  const noop = (): void => {}
  const stub = {
    subscribe: (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener) } },
    getSnapshot: () => snapshot,
    nativeCommandNames: () => undefined,
    addNotice: (text: string, style?: string) => { notices.push([text, style]) },
    addInfo: noop,
    addCommand: noop,
    stderrTail: () => [],
    close: async () => {},
    redactText: (text: string) => text,
    setHint: (hint: string) => { snapshot = { ...snapshot, hint }; notify() },
    answerApproval: noop,
    answerQuestion: noop,
    cancelQuestion: noop,
    submit: async (text: string, _echo = true, _display?: string, images?: readonly PromptImage[]) => {
      submits.push({ text, ...(images === undefined ? {} : { images }) })
    },
    steer: async (text: string, images?: readonly PromptImage[]) => {
      steers.push({ text, ...(images === undefined ? {} : { images }) })
    },
    setThinking: (mode: SessionState['thinking']) => { snapshot = { ...snapshot, thinking: mode }; notify() },
    awaitCaptureAdmission: async () => true,
    awaitShellAdmission: async () => true,
    releaseShell: noop,
    appendShell: () => 900,
    updateShell: noop,
    enqueuePrompt: (text: string, images?: readonly PromptImage[]) => {
      const clean = text.trim()
      if (clean.length === 0 && (images === undefined || images.length === 0)) return false
      enqueued.push({ text: clean, ...(images === undefined ? {} : { images }) })
      snapshot = { ...snapshot, queuedPrompts: [...(snapshot.queuedPrompts ?? []), clean] }
      notify()
      return true
    },
    popQueuedPromptEntry: () => undefined,
    popQueuedPrompt: () => undefined,
    clearQueuedPrompts: () => 0,
    newSession: async () => {
      snapshot = { ...snapshot, sessionId: `new-${Date.now()}`, items: [] }
      notify()
    },
  }
  return {
    controller: stub as unknown as SessionController,
    submits,
    steers,
    notices,
    enqueued,
    set: (next: SessionState) => { snapshot = next; notify() },
  }
}

function mount(
  controller: SessionController,
  readClipboardImage?: () => Promise<ClipboardImageResult>,
): { app: ReturnType<typeof render>; stdin: PassThrough; stdout: Capture } {
  const stdin = fakeStdin()
  const stdout = new Capture()
  const stderr = new Capture()
  const app = render(React.createElement(App, {
    controller,
    profileName: 'test',
    fullscreen: true,
    ...(readClipboardImage === undefined ? {} : { readClipboardImage }),
  }), {
    stdout: stdout as unknown as NodeJS.WritableStream,
    stdin: stdin as unknown as NodeJS.ReadableStream,
    stderr: stderr as unknown as NodeJS.WritableStream,
    exitOnCtrlC: false,
    interactive: false,
    patchConsole: false,
    debug: true,
  })
  return { app, stdin, stdout }
}

/** Strip ANSI sequences from one debug frame, leaving the screen's rows as text. */
function screenOf(frame: string): string {
  return frame
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '')
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '')
    .trimEnd()
}

function lastScreen(stdout: Capture): string {
  return screenOf(stdout.frames().at(-1) ?? '')
}

const press = async (stdin: PassThrough, keys: string): Promise<void> => {
  stdin.write(keys)
  await tick()
}

const paste = async (stdin: PassThrough, text: string): Promise<void> => {
  await press(stdin, `\x1b[200~${text}\x1b[201~`)
}

const scratchDirs: string[] = []
function scratch(): string {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-tui-app-images-'))
  scratchDirs.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of scratchDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('TUI image attachments', () => {
  it('attaches a clipboard image with Ctrl+V, shows the summary line and submits text + image', async () => {
    const dir = scratch()
    const { controller, submits } = makeController(dir)
    const { app, stdin, stdout } = mount(controller, async () => ({ ok: true, image: CLIPBOARD_IMAGE }))
    await tick()
    expect(lastScreen(stdout)).not.toContain('[Image #')

    await press(stdin, 'describe ')
    await press(stdin, '\x16') // Ctrl+V
    const withImage = lastScreen(stdout)
    expect(withImage).toContain('[Image #1]')
    expect(withImage).toContain('[Image #1 · PNG · 12 B]')
    expect(withImage).toContain('Attached [Image #1]')

    await press(stdin, '\r')
    expect(submits).toHaveLength(1)
    expect(submits[0]?.text).toBe('describe')
    expect(submits[0]?.images).toEqual([{ ...CLIPBOARD_IMAGE, id: 1 }])
    // The composer cleared its pending image and summary line on submit.
    await tick()
    expect(lastScreen(stdout)).not.toContain('[Image #1 · PNG · 12 B]')
    expect(lastScreen(stdout)).toContain('Ask anything')
    app.unmount()
    await tick()
  }, 20_000)

  it('attaches and submits an image-only turn with Alt+V', async () => {
    const dir = scratch()
    const { controller, submits } = makeController(dir)
    const { app, stdin, stdout } = mount(controller, async () => ({ ok: true, image: CLIPBOARD_IMAGE }))
    await tick()
    await press(stdin, '\x1bv') // Alt+V
    expect(lastScreen(stdout)).toContain('[Image #1]')
    await press(stdin, '\r')
    expect(submits).toEqual([{ text: '', images: [{ ...CLIPBOARD_IMAGE, id: 1 }] }])
    app.unmount()
    await tick()
  }, 20_000)

  it('queues attached images while busy and passes them to the follow-up queue', async () => {
    const dir = scratch()
    const { controller, enqueued } = makeController(dir, { status: 'running', inFlight: true })
    const { app, stdin, stdout } = mount(controller, async () => ({ ok: true, image: CLIPBOARD_IMAGE }))
    await tick()
    await press(stdin, 'hello')
    await press(stdin, '\x16')
    await press(stdin, '\t')
    expect(enqueued).toEqual([{
      text: 'hello',
      images: [{ ...CLIPBOARD_IMAGE, id: 1 }],
    }])
    expect(lastScreen(stdout)).not.toContain('[Image #1 · PNG · 12 B]')
    expect(lastScreen(stdout)).toContain('Queued (1)')
    app.unmount()
    await tick()
  }, 20_000)

  it('shows a clean notice on clipboard failure without modifying the draft', async () => {
    const dir = scratch()
    const { controller, submits } = makeController(dir)
    const { app, stdin, stdout } = mount(controller, async () => ({
      ok: false, reason: 'no-image', message: 'clipboard has no image',
    }))
    await tick()
    await press(stdin, 'keep me')
    await press(stdin, '\x16')
    expect(lastScreen(stdout)).toContain('clipboard has no image')
    await press(stdin, '\r')
    expect(submits).toEqual([{ text: 'keep me' }])
    app.unmount()
    await tick()
  }, 20_000)

  it('guards against overlapping clipboard reads', async () => {
    const dir = scratch()
    const { controller } = makeController(dir)
    let calls = 0
    let resolveRead: ((result: ClipboardImageResult) => void) | undefined
    const pending = new Promise<ClipboardImageResult>(resolve => { resolveRead = resolve })
    const { app, stdin, stdout } = mount(controller, () => {
      calls += 1
      return pending
    })
    await tick()
    stdin.write('\x16')
    await tick()
    expect(calls).toBe(1)
    stdin.write('\x16')
    await tick()
    expect(calls).toBe(1)
    resolveRead?.({ ok: true, image: CLIPBOARD_IMAGE })
    await tick()
    expect(lastScreen(stdout)).toContain('[Image #1]')
    app.unmount()
    await tick()
  }, 20_000)

  it('turns a bracketed-pasted real image path into [Image #1] instead of raw text', async () => {
    const dir = scratch()
    const shot = join(dir, 'shot.png')
    writeFileSync(shot, PNG_BYTES)
    const { controller, submits } = makeController(dir)
    const { app, stdin, stdout } = mount(controller)
    await tick()
    await paste(stdin, shot)
    const output = lastScreen(stdout)
    expect(output).toContain('[Image #1]')
    expect(output).toContain('[Image #1 · shot.png · PNG · 12 B]')
    expect(output).not.toContain(shot)
    await press(stdin, '\r')
    expect(submits).toEqual([{
      text: '',
      images: [{ id: 1, mediaType: 'image/png', data: PNG_DATA, bytes: PNG_BYTES.length, label: 'shot.png' }],
    }])
    app.unmount()
    await tick()
  }, 20_000)

  it('warns and attaches nothing when a pasted image path has invalid magic bytes', async () => {
    const dir = scratch()
    const bad = join(dir, 'bad.png')
    writeFileSync(bad, '<html>not an image</html>')
    const { controller, submits } = makeController(dir)
    const { app, stdin, stdout } = mount(controller)
    await tick()
    await paste(stdin, bad)
    const output = lastScreen(stdout)
    expect(output).toContain('Could not attach image')
    expect(output).toContain('magic bytes did not match')
    expect(output).not.toContain('[Image #')
    await press(stdin, '\r')
    expect(submits).toEqual([])
    app.unmount()
    await tick()
  }, 20_000)

  it('attaches an @shot.png completion as [Image #1] replacing the mention token', async () => {
    const dir = scratch()
    writeFileSync(join(dir, 'shot.png'), PNG_BYTES)
    const { controller, submits } = makeController(dir)
    const { app, stdin, stdout } = mount(controller)
    await tick()
    await press(stdin, '@shot')
    expect(lastScreen(stdout)).toContain('shot.png')
    await press(stdin, '\r') // accept the image mention
    const output = lastScreen(stdout)
    expect(output).toContain('[Image #1]')
    expect(output).toContain('[Image #1 · shot.png · PNG · 12 B]')
    expect(output).not.toContain('@shot.png')
    await press(stdin, '\r') // image-only submit
    expect(submits).toEqual([{
      text: '',
      images: [{ id: 1, mediaType: 'image/png', data: PNG_DATA, bytes: PNG_BYTES.length, label: 'shot.png' }],
    }])
    app.unmount()
    await tick()
  }, 20_000)

  it('enforces MAX_ATTACHED_IMAGES (8) with a clear notice', async () => {
    const dir = scratch()
    const { controller, submits } = makeController(dir)
    let reads = 0
    const { app, stdin, stdout } = mount(controller, async () => {
      reads += 1
      return { ok: true, image: CLIPBOARD_IMAGE }
    })
    await tick()
    for (let index = 0; index < 8; index += 1) {
      await press(stdin, '\x16')
      await tick()
    }
    expect(reads).toBe(8)
    expect(lastScreen(stdout)).toContain('[Image #8]')
    await press(stdin, '\x16')
    await tick()
    expect(reads).toBe(9)
    expect(lastScreen(stdout)).toContain('Image limit reached (max 8 per turn)')
    await press(stdin, ' nine')
    await press(stdin, '\r')
    expect(submits).toHaveLength(1)
    expect(submits[0]?.images).toHaveLength(8)
    app.unmount()
    await tick()
  }, 20_000)

  it('skips [Image #N] with cursor arrows and drops the image on Backspace or Delete', async () => {
    const dir = scratch()
    const { controller, submits } = makeController(dir)
    const { app, stdin, stdout } = mount(controller, async () => ({ ok: true, image: CLIPBOARD_IMAGE }))
    await tick()
    await press(stdin, '\x16')
    await press(stdin, '\x1b[D') // left arrow skips over the whole pill
    await press(stdin, 'X')
    await press(stdin, '\r')
    expect(submits[0]).toEqual({
      text: 'X',
      images: [{ ...CLIPBOARD_IMAGE, id: 1 }],
    })

    await press(stdin, '\x16')
    await press(stdin, '\x7f') // Backspace removes the pill and its stored image
    await tick()
    expect(lastScreen(stdout)).not.toContain('[Image #1 · PNG · 12 B]')
    await press(stdin, 'after')
    await press(stdin, '\r')
    expect(submits[1]).toEqual({ text: 'after' })

    await press(stdin, '\x16')
    await press(stdin, '\x1b[D') // move before the pill
    await press(stdin, '\x1b[3~') // Delete forward removes it
    await press(stdin, 'still text')
    await press(stdin, '\r')
    expect(submits[2]).toEqual({ text: 'still text' })
    app.unmount()
    await tick()
  }, 20_000)

  it('Ctrl+Z restores a deleted image pill together with its image', async () => {
    const dir = scratch()
    const { controller, submits } = makeController(dir)
    const { app, stdin, stdout } = mount(controller, async () => ({ ok: true, image: CLIPBOARD_IMAGE }))
    await tick()
    await press(stdin, '\x16')
    await press(stdin, '\x7f')
    expect(lastScreen(stdout)).not.toContain('[Image #1 · PNG · 12 B]')
    await press(stdin, '\x1a') // Ctrl+Z
    expect(lastScreen(stdout)).toContain('[Image #1 · PNG · 12 B]')
    await press(stdin, '\r')
    expect(submits).toEqual([{ text: '', images: [{ ...CLIPBOARD_IMAGE, id: 1 }] }])
    app.unmount()
    await tick()
  }, 20_000)

  it('Alt+S stash/restore and auto-restore keep attached images with their draft', async () => {
    const dir = scratch()
    const { controller, submits } = makeController(dir)
    const { app, stdin, stdout } = mount(controller, async () => ({ ok: true, image: CLIPBOARD_IMAGE }))
    await tick()
    await press(stdin, '\x16')
    await press(stdin, '\x1bs') // stash the image draft
    await tick()
    expect(lastScreen(stdout)).toContain('Draft stashed')
    expect(lastScreen(stdout)).not.toContain('[Image #1 · PNG · 12 B]')
    await press(stdin, '\x1bs') // restore it
    expect(lastScreen(stdout)).toContain('[Image #1 · PNG · 12 B]')
    await press(stdin, '\r')
    expect(submits[0]).toEqual({ text: '', images: [{ ...CLIPBOARD_IMAGE, id: 1 }] })

    // Stash an image draft, submit another prompt, and the stash auto-restores with its pill.
    await press(stdin, '\x16')
    await press(stdin, '\x1bs')
    await press(stdin, 'next prompt')
    await press(stdin, '\r')
    expect(submits[1]).toEqual({ text: 'next prompt' })
    await tick()
    expect(lastScreen(stdout)).toContain('[Image #1 · PNG · 12 B]')
    await press(stdin, '\r')
    expect(submits[2]).toEqual({ text: '', images: [{ ...CLIPBOARD_IMAGE, id: 1 }] })
    app.unmount()
    await tick()
  }, 20_000)

  it('clears pending images on session switch and /clear while keeping plain draft text', async () => {
    const dir = scratch()
    const { controller, set, submits } = makeController(dir)
    const { app, stdin, stdout } = mount(controller, async () => ({ ok: true, image: CLIPBOARD_IMAGE }))
    await tick()
    await press(stdin, 'hello ')
    await press(stdin, '\x16')
    expect(lastScreen(stdout)).toContain('[Image #1 · PNG · 12 B]')
    set(idleState(dir, { sessionId: 'switched' }))
    await tick()
    const switched = lastScreen(stdout)
    expect(switched).not.toContain('[Image #1 · PNG · 12 B]')
    expect(switched).toContain('hello')
    await press(stdin, '\r')
    expect(submits[0]).toEqual({ text: 'hello' })

    // `/clear` (alias `/new`) clears any attached image with the submitted command.
    await press(stdin, '\x16')
    await press(stdin, '/clear')
    await press(stdin, '\r')
    await tick()
    expect(lastScreen(stdout)).not.toContain('[Image #1 · PNG · 12 B]')
    app.unmount()
    await tick()
  }, 20_000)
})
