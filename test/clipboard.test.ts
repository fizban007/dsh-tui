import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  CLIPBOARD_IMAGE_MAX_BUFFER,
  CLIPBOARD_IMAGE_TIMEOUT_MS,
  detectClipboardTool,
  readClipboardImage,
  readClipboardImageAsync,
  type ClipboardExec,
  type ClipboardExecAsync,
  type ClipboardExecOptions,
  type ClipboardExecResult,
} from '../src/core/clipboard.js'
import { MAX_IMAGE_BYTES } from '../src/core/images.js'

const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d])
const JPEG_BYTES = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10])

interface RecordedCall {
  command: string
  args: readonly string[]
  options: ClipboardExecOptions
}

function ok(stdout: Buffer | string, stderr = ''): ClipboardExecResult {
  return {
    ok: true,
    stdout: Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout),
    stderr,
  }
}

function failed(status: number, stderr = ''): ClipboardExecResult {
  return { ok: false, status, stdout: Buffer.alloc(0), stderr }
}

describe('detectClipboardTool', () => {
  it('reports the first native clipboard tool on PATH, or the OSC 52 fallback', () => {
    expect(detectClipboardTool(command => command === 'wl-copy' ? '/usr/bin/wl-copy' : undefined))
      .toEqual({ kind: 'native', command: 'wl-copy', path: '/usr/bin/wl-copy' })
    expect(detectClipboardTool(command => command === 'xclip' ? '/usr/bin/xclip' : undefined))
      .toEqual({ kind: 'native', command: 'xclip', path: '/usr/bin/xclip' })
    expect(detectClipboardTool(command => command === 'xsel' ? '/usr/bin/xsel' : undefined))
      .toEqual({ kind: 'native', command: 'xsel', path: '/usr/bin/xsel' })
    expect(detectClipboardTool(command => command === 'pbcopy' ? '/usr/bin/pbcopy' : undefined))
      .toEqual({ kind: 'native', command: 'pbcopy', path: '/usr/bin/pbcopy' })
    expect(detectClipboardTool(() => undefined)).toEqual({ kind: 'osc52' })
    expect(detectClipboardTool(() => { throw new Error('boom') })).toEqual({ kind: 'osc52' })
  })
})

describe('readClipboardImage on Linux Wayland (wl-paste)', () => {
  it('probes types, reads PNG bytes and validates them with the shared loader', () => {
    const calls: RecordedCall[] = []
    const result = readClipboardImage({
      platform: 'linux',
      env: { WAYLAND_DISPLAY: 'wayland-0' },
      findExecutable: command => command === 'wl-paste' ? '/usr/bin/wl-paste' : undefined,
      exec: (command, args, options) => {
        calls.push({ command, args, options })
        if (args[0] === '--list-types') return ok('text/plain\ntext/html\nimage/png\nimage/jpeg\n')
        if (args[0] === '--no-newline') return ok(PNG_BYTES)
        throw new Error(`unexpected arguments: ${args.join(' ')}`)
      },
    })
    expect(result).toEqual({
      ok: true,
      image: {
        mediaType: 'image/png',
        data: PNG_BYTES.toString('base64'),
        bytes: PNG_BYTES.length,
      },
    })
    expect(calls.map(call => call.command)).toEqual(['/usr/bin/wl-paste', '/usr/bin/wl-paste'])
    expect(calls.map(call => call.args)).toEqual([
      ['--list-types'],
      ['--no-newline', '--type', 'image/png'],
    ])
    expect(calls[0]?.options).toEqual({
      timeoutMs: CLIPBOARD_IMAGE_TIMEOUT_MS,
      maxBuffer: CLIPBOARD_IMAGE_MAX_BUFFER,
    })
    expect(CLIPBOARD_IMAGE_TIMEOUT_MS).toBe(5000)
    expect(CLIPBOARD_IMAGE_MAX_BUFFER).toBe(MAX_IMAGE_BYTES + 64 * 1024)
  })

  it('prefers the shared MIME preference order over the clipboard listing order', () => {
    const reads: string[][] = []
    const result = readClipboardImage({
      platform: 'linux',
      env: { WAYLAND_DISPLAY: 'wayland-0' },
      findExecutable: command => command === 'wl-paste' ? '/usr/bin/wl-paste' : undefined,
      exec: (_command, args) => {
        if (args[0] === '--list-types') return ok('image/gif\nimage/webp\n')
        reads.push([...args])
        return ok(PNG_BYTES)
      },
    })
    expect(result.ok).toBe(true)
    expect(reads).toEqual([['--no-newline', '--type', 'image/webp']])
  })

  it('reports no-image when the clipboard advertises no supported image MIME', () => {
    const calls: RecordedCall[] = []
    const result = readClipboardImage({
      platform: 'linux',
      env: { WAYLAND_DISPLAY: 'wayland-0' },
      findExecutable: command => command === 'wl-paste' ? '/usr/bin/wl-paste' : undefined,
      exec: (command, args, options) => {
        calls.push({ command, args, options })
        return ok('text/plain\nUTF8_STRING\n')
      },
    })
    expect(result).toMatchObject({ ok: false, reason: 'no-image' })
    if (!result.ok) expect(result.message).toMatch(/no PNG, JPEG, WebP or GIF image/)
    expect(calls).toHaveLength(1)
  })

  it('reports no-image when the probe fails with an empty clipboard', () => {
    const result = readClipboardImage({
      platform: 'linux',
      env: { WAYLAND_DISPLAY: 'wayland-0' },
      findExecutable: command => command === 'wl-paste' ? '/usr/bin/wl-paste' : undefined,
      exec: () => failed(1, 'Nothing is copied'),
    })
    expect(result).toMatchObject({ ok: false, reason: 'no-image' })
    if (!result.ok) expect(result.message).toContain('Nothing is copied')
  })

  it('reports tool-missing when wl-paste is not installed', () => {
    let called = false
    const result = readClipboardImage({
      platform: 'linux',
      env: { WAYLAND_DISPLAY: 'wayland-0' },
      findExecutable: () => undefined,
      exec: () => {
        called = true
        return ok('image/png\n')
      },
    })
    expect(result).toMatchObject({ ok: false, reason: 'tool-missing' })
    if (!result.ok) expect(result.message).toMatch(/wl-paste/)
    expect(called).toBe(false)
  })
})

describe('readClipboardImage on Linux X11 (xclip)', () => {
  it('probes TARGETS, picks the preferred MIME and reads raw bytes', () => {
    const calls: RecordedCall[] = []
    const result = readClipboardImage({
      platform: 'linux',
      env: { DISPLAY: ':0' },
      findExecutable: command => command === 'xclip' ? '/usr/bin/xclip' : undefined,
      exec: (command, args, options) => {
        calls.push({ command, args, options })
        const probe = ['-selection', 'clipboard', '-t', 'TARGETS', '-o']
        if (args.join(' ') === probe.join(' ')) return ok('TARGETS\nUTF8_STRING\nimage/jpeg\nimage/png\n')
        if (args.includes('image/png')) return ok(PNG_BYTES)
        throw new Error(`unexpected arguments: ${args.join(' ')}`)
      },
    })
    expect(result).toEqual({
      ok: true,
      image: {
        mediaType: 'image/png',
        data: PNG_BYTES.toString('base64'),
        bytes: PNG_BYTES.length,
      },
    })
    expect(calls.map(call => call.command)).toEqual(['/usr/bin/xclip', '/usr/bin/xclip'])
    expect(calls.map(call => call.args)).toEqual([
      ['-selection', 'clipboard', '-t', 'TARGETS', '-o'],
      ['-selection', 'clipboard', '-t', 'image/png', '-o'],
    ])
  })

  it('reports no-image when TARGETS has no supported image MIME', () => {
    const calls: RecordedCall[] = []
    const result = readClipboardImage({
      platform: 'linux',
      env: { DISPLAY: ':0' },
      findExecutable: command => command === 'xclip' ? '/usr/bin/xclip' : undefined,
      exec: (command, args, options) => {
        calls.push({ command, args, options })
        return ok('TARGETS\nUTF8_STRING\ntext/plain;charset=utf-8\n')
      },
    })
    expect(result).toMatchObject({ ok: false, reason: 'no-image' })
    expect(calls).toHaveLength(1)
  })

  it('reports tool-missing when xclip is not installed', () => {
    const result = readClipboardImage({
      platform: 'linux',
      env: { DISPLAY: ':0' },
      findExecutable: () => undefined,
      exec: () => ok('image/png\n'),
    })
    expect(result).toMatchObject({ ok: false, reason: 'tool-missing' })
    if (!result.ok) expect(result.message).toMatch(/xclip/)
  })

  it('reports tool-missing when no clipboard backend is available at all', () => {
    const result = readClipboardImage({
      platform: 'linux',
      env: {},
      findExecutable: () => undefined,
      exec: () => ok(''),
    })
    expect(result).toMatchObject({ ok: false, reason: 'tool-missing' })
  })
})

describe('readClipboardImage on macOS', () => {
  it('prefers pngpaste - when available and validates its PNG output', () => {
    const calls: RecordedCall[] = []
    const result = readClipboardImage({
      platform: 'darwin',
      env: {},
      findExecutable: command => {
        if (command === 'pngpaste') return '/opt/homebrew/bin/pngpaste'
        if (command === 'osascript') return '/usr/bin/osascript'
        return undefined
      },
      exec: (command, args, options) => {
        calls.push({ command, args, options })
        return ok(PNG_BYTES)
      },
    })
    expect(result).toEqual({
      ok: true,
      image: {
        mediaType: 'image/png',
        data: PNG_BYTES.toString('base64'),
        bytes: PNG_BYTES.length,
      },
    })
    expect(calls).toHaveLength(1)
    expect(calls[0]?.command).toBe('/opt/homebrew/bin/pngpaste')
    expect(calls[0]?.args).toEqual(['-'])
  })

  it('reports no-image from pngpaste without falling through to osascript', () => {
    const calls: RecordedCall[] = []
    const result = readClipboardImage({
      platform: 'darwin',
      env: {},
      findExecutable: command => command === 'pngpaste'
        ? '/opt/homebrew/bin/pngpaste'
        : command === 'osascript' ? '/usr/bin/osascript' : undefined,
      exec: (command, args, options) => {
        calls.push({ command, args, options })
        return failed(1, 'No image data found on the clipboard')
      },
    })
    expect(result).toMatchObject({ ok: false, reason: 'no-image' })
    expect(calls).toHaveLength(1)
    expect(calls[0]?.command).toBe('/opt/homebrew/bin/pngpaste')
  })

  it('falls back to JXA osascript, reads the temp file, and cleans it up immediately', () => {
    const calls: RecordedCall[] = []
    let tempTarget = ''
    const result = readClipboardImage({
      platform: 'darwin',
      env: {},
      findExecutable: command => command === 'osascript' ? '/usr/bin/osascript' : undefined,
      exec: (command, args, options) => {
        calls.push({ command, args, options })
        expect(command).toBe('/usr/bin/osascript')
        expect(args.slice(0, 3)).toEqual(['-l', 'JavaScript', '-e'])
        const script = args[3] ?? ''
        expect(script).toContain("ObjC.import('AppKit')")
        expect(script).toContain('NSPasteboard.generalPasteboard')
        expect(script).toContain('public.png')
        expect(script).toContain('public.tiff')
        tempTarget = args[args.length - 1] ?? ''
        expect(tempTarget.endsWith('clipboard.png')).toBe(true)
        writeFileSync(tempTarget, PNG_BYTES)
        return ok('ok\n')
      },
    })
    expect(result).toEqual({
      ok: true,
      image: {
        mediaType: 'image/png',
        data: PNG_BYTES.toString('base64'),
        bytes: PNG_BYTES.length,
      },
    })
    expect(calls).toHaveLength(1)
    expect(tempTarget).not.toBe('')
    expect(existsSync(tempTarget)).toBe(false)
    expect(existsSync(dirname(tempTarget))).toBe(false)
  })

  it('accepts raw image bytes written to stdout by the osascript helper', () => {
    let tempTarget = ''
    const result = readClipboardImage({
      platform: 'darwin',
      env: {},
      findExecutable: command => command === 'osascript' ? '/usr/bin/osascript' : undefined,
      exec: (_command, args) => {
        tempTarget = args[args.length - 1] ?? ''
        return ok(PNG_BYTES)
      },
    })
    expect(result.ok).toBe(true)
    if (result.ok) expect(result.image.mediaType).toBe('image/png')
    expect(existsSync(dirname(tempTarget))).toBe(false)
  })

  it('reports no-image when the JXA helper finds no pasteboard image', () => {
    let tempTarget = ''
    const result = readClipboardImage({
      platform: 'darwin',
      env: {},
      findExecutable: command => command === 'osascript' ? '/usr/bin/osascript' : undefined,
      exec: (_command, args) => {
        tempTarget = args[args.length - 1] ?? ''
        return ok('no-image\n')
      },
    })
    expect(result).toMatchObject({ ok: false, reason: 'no-image' })
    expect(existsSync(dirname(tempTarget))).toBe(false)
  })

  it('reports tool-missing when neither pngpaste nor osascript exists', () => {
    const result = readClipboardImage({
      platform: 'darwin',
      env: {},
      findExecutable: () => undefined,
      exec: () => ok(PNG_BYTES),
    })
    expect(result).toMatchObject({ ok: false, reason: 'tool-missing' })
  })
})

describe('clipboard image size, corruption and failure handling', () => {
  it('rejects oversized clipboard bytes as too-large', () => {
    const oversized = Buffer.allocUnsafe(MAX_IMAGE_BYTES + 1)
    PNG_BYTES.copy(oversized)
    const result = readClipboardImage({
      platform: 'linux',
      env: { WAYLAND_DISPLAY: 'wayland-0' },
      findExecutable: command => command === 'wl-paste' ? '/usr/bin/wl-paste' : undefined,
      exec: (_command, args) => {
        if (args[0] === '--list-types') return ok('image/png\n')
        return ok(oversized)
      },
    })
    expect(result).toMatchObject({ ok: false, reason: 'too-large' })
    if (!result.ok) expect(result.message).toContain(String(MAX_IMAGE_BYTES))
  })

  it('maps a maxBuffer overflow (ENOBUFS) to too-large', () => {
    const result = readClipboardImage({
      platform: 'linux',
      env: { WAYLAND_DISPLAY: 'wayland-0' },
      findExecutable: command => command === 'wl-paste' ? '/usr/bin/wl-paste' : undefined,
      exec: (_command, args) => {
        if (args[0] === '--list-types') return ok('image/png\n')
        return { ok: false, code: 'ENOBUFS', stdout: Buffer.alloc(0), stderr: '' }
      },
    })
    expect(result).toMatchObject({ ok: false, reason: 'too-large' })
  })

  it('rejects corrupt clipboard bytes as invalid', () => {
    const result = readClipboardImage({
      platform: 'linux',
      env: { DISPLAY: ':0' },
      findExecutable: command => command === 'xclip' ? '/usr/bin/xclip' : undefined,
      exec: (_command, args) => {
        if (args.includes('TARGETS')) return ok('TARGETS\nimage/png\n')
        return ok(Buffer.from('<html>corrupt clipboard bytes</html>'))
      },
    })
    expect(result).toMatchObject({ ok: false, reason: 'invalid' })
    if (!result.ok) expect(result.message).toMatch(/magic bytes did not match/)
  })

  it('rejects an empty image read cleanly', () => {
    const result = readClipboardImage({
      platform: 'linux',
      env: { WAYLAND_DISPLAY: 'wayland-0' },
      findExecutable: command => command === 'wl-paste' ? '/usr/bin/wl-paste' : undefined,
      exec: (_command, args) => {
        if (args[0] === '--list-types') return ok('image/png\n')
        return ok(Buffer.alloc(0))
      },
    })
    expect(result).toMatchObject({ ok: false, reason: 'no-image' })
  })

  it('never throws on timeouts, tool failures or an exec that throws', () => {
    const timedOut = readClipboardImage({
      platform: 'linux',
      env: { WAYLAND_DISPLAY: 'wayland-0' },
      findExecutable: command => command === 'wl-paste' ? '/usr/bin/wl-paste' : undefined,
      exec: () => ({ ok: false, timedOut: true, stdout: Buffer.alloc(0), stderr: '' }),
    })
    expect(timedOut).toMatchObject({ ok: false, reason: 'error' })
    if (!timedOut.ok) expect(timedOut.message).toMatch(/timed out after 5000 ms/)

    const thrown: ClipboardExec = () => { throw new Error('spawn exploded') }
    const threw = readClipboardImage({
      platform: 'linux',
      env: { WAYLAND_DISPLAY: 'wayland-0' },
      findExecutable: command => command === 'wl-paste' ? '/usr/bin/wl-paste' : undefined,
      exec: thrown,
    })
    expect(threw).toMatchObject({ ok: false, reason: 'error' })
    if (!threw.ok) expect(threw.message).toContain('spawn exploded')

    const readTimedOut = readClipboardImage({
      platform: 'linux',
      env: { DISPLAY: ':0' },
      findExecutable: command => command === 'xclip' ? '/usr/bin/xclip' : undefined,
      exec: (_command, args) => {
        if (args.includes('TARGETS')) return ok('TARGETS\nimage/png\n')
        return { ok: false, timedOut: true, stdout: Buffer.alloc(0), stderr: '' }
      },
    })
    expect(readTimedOut).toMatchObject({ ok: false, reason: 'error' })
    if (!readTimedOut.ok) expect(readTimedOut.message).toMatch(/timed out/)
  })

  it('uses real spawnSync with a bounded timeout for the default runner', () => {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-tui-clipboard-bin-'))
    try {
      const script = join(dir, 'wl-paste')
      // A hanging "wl-paste": the default runner must time out instead of blocking. Shell
      // builtins only, so no child process outlives the timeout kill.
      writeFileSync(script, '#!/bin/sh\nwhile :; do :; done\n', { mode: 0o755 })
      const started = Date.now()
      const result = readClipboardImage({
        platform: 'linux',
        env: { WAYLAND_DISPLAY: 'wayland-0', PATH: dir },
        timeoutMs: 150,
      })
      const elapsed = Date.now() - started
      expect(result).toMatchObject({ ok: false, reason: 'error' })
      if (!result.ok) expect(result.message).toMatch(/timed out after 150 ms/)
      expect(elapsed).toBeLessThan(2000)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('readClipboardImageAsync', () => {
  it('reads and validates Wayland clipboard image bytes through the async runner', async () => {
    const calls: RecordedCall[] = []
    const exec: ClipboardExecAsync = async (command, args, options) => {
      calls.push({ command, args, options })
      if (args[0] === '--list-types') return ok('text/plain\nimage/png\n')
      if (args[0] === '--no-newline') return ok(PNG_BYTES)
      throw new Error(`unexpected arguments: ${args.join(' ')}`)
    }
    const result = await readClipboardImageAsync({
      platform: 'linux',
      env: { WAYLAND_DISPLAY: 'wayland-0' },
      findExecutable: command => command === 'wl-paste' ? '/usr/bin/wl-paste' : undefined,
      exec,
    })
    expect(result).toEqual({
      ok: true,
      image: {
        mediaType: 'image/png',
        data: PNG_BYTES.toString('base64'),
        bytes: PNG_BYTES.length,
      },
    })
    expect(calls.map(call => call.args)).toEqual([
      ['--list-types'],
      ['--no-newline', '--type', 'image/png'],
    ])
    expect(calls[0]?.options).toEqual({
      timeoutMs: CLIPBOARD_IMAGE_TIMEOUT_MS,
      maxBuffer: CLIPBOARD_IMAGE_MAX_BUFFER,
    })
  })

  it('shares X11 MIME preference, no-image and tool-missing routing', async () => {
    const result = await readClipboardImageAsync({
      platform: 'linux',
      env: { DISPLAY: ':0' },
      findExecutable: command => command === 'xclip' ? '/usr/bin/xclip' : undefined,
      exec: async (_command, args) => {
        if (args.includes('TARGETS')) return ok('TARGETS\nUTF8_STRING\nimage/webp\nimage/jpeg\n')
        if (args.includes('image/jpeg')) return ok(JPEG_BYTES)
        throw new Error(`unexpected arguments: ${args.join(' ')}`)
      },
    })
    expect(result.ok).toBe(true)
    if (result.ok) expect(result.image.mediaType).toBe('image/jpeg')

    const noImage = await readClipboardImageAsync({
      platform: 'linux',
      env: { DISPLAY: ':0' },
      findExecutable: command => command === 'xclip' ? '/usr/bin/xclip' : undefined,
      exec: async () => ok('TARGETS\ntext/plain\n'),
    })
    expect(noImage).toMatchObject({ ok: false, reason: 'no-image' })

    const missing = await readClipboardImageAsync({
      platform: 'linux',
      env: { WAYLAND_DISPLAY: 'wayland-0' },
      findExecutable: () => undefined,
      exec: async () => ok('image/png\n'),
    })
    expect(missing).toMatchObject({ ok: false, reason: 'tool-missing' })
  })

  it('prefers async pngpaste on macOS and falls back to JXA with temp cleanup', async () => {
    const pngpaste = await readClipboardImageAsync({
      platform: 'darwin',
      env: {},
      findExecutable: command => command === 'pngpaste' ? '/usr/bin/pngpaste' : undefined,
      exec: async (_command, args) => {
        expect(args).toEqual(['-'])
        return ok(PNG_BYTES)
      },
    })
    expect(pngpaste.ok).toBe(true)

    let target = ''
    const jxa = await readClipboardImageAsync({
      platform: 'darwin',
      env: {},
      findExecutable: command => command === 'osascript' ? '/usr/bin/osascript' : undefined,
      exec: async (_command, args) => {
        expect(args.slice(0, 3)).toEqual(['-l', 'JavaScript', '-e'])
        expect(args[3]).toContain("ObjC.import('AppKit')")
        target = args[args.length - 1] ?? ''
        writeFileSync(target, PNG_BYTES)
        return ok('ok\n')
      },
    })
    expect(jxa.ok).toBe(true)
    expect(existsSync(target)).toBe(false)
    expect(existsSync(dirname(target))).toBe(false)
  })

  it('rejects oversized, corrupt and failing async clipboard reads cleanly', async () => {
    const oversized = Buffer.allocUnsafe(MAX_IMAGE_BYTES + 1)
    PNG_BYTES.copy(oversized)
    const tooLarge = await readClipboardImageAsync({
      platform: 'linux',
      env: { WAYLAND_DISPLAY: 'wayland-0' },
      findExecutable: command => command === 'wl-paste' ? '/usr/bin/wl-paste' : undefined,
      exec: async (_command, args) => args[0] === '--list-types' ? ok('image/png\n') : ok(oversized),
    })
    expect(tooLarge).toMatchObject({ ok: false, reason: 'too-large' })

    const corrupt = await readClipboardImageAsync({
      platform: 'linux',
      env: { DISPLAY: ':0' },
      findExecutable: command => command === 'xclip' ? '/usr/bin/xclip' : undefined,
      exec: async (_command, args) => args.includes('TARGETS') ? ok('TARGETS\nimage/png\n') : ok('<html>corrupt</html>'),
    })
    expect(corrupt).toMatchObject({ ok: false, reason: 'invalid' })

    const rejected = await readClipboardImageAsync({
      platform: 'linux',
      env: { WAYLAND_DISPLAY: 'wayland-0' },
      findExecutable: command => command === 'wl-paste' ? '/usr/bin/wl-paste' : undefined,
      exec: async () => { throw new Error('async spawn exploded') },
    })
    expect(rejected).toMatchObject({ ok: false, reason: 'error' })
    if (!rejected.ok) expect(rejected.message).toContain('async spawn exploded')
  })

  it('uses async spawn without blocking the event loop and bounds a hanging helper', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-tui-clipboard-async-'))
    try {
      const script = join(dir, 'wl-paste')
      writeFileSync(script, '#!/bin/sh\nwhile :; do :; done\n', { mode: 0o755 })
      let ticks = 0
      const interval = setInterval(() => { ticks += 1 }, 5)
      const started = Date.now()
      try {
        const result = await readClipboardImageAsync({
          platform: 'linux',
          env: { WAYLAND_DISPLAY: 'wayland-0', PATH: dir },
          timeoutMs: 150,
        })
        const elapsed = Date.now() - started
        expect(result).toMatchObject({ ok: false, reason: 'error' })
        if (!result.ok) expect(result.message).toMatch(/timed out after 150 ms/)
        expect(elapsed).toBeLessThan(2000)
        // The event loop kept ticking while the helper hung: the render loop is not blocked.
        expect(ticks).toBeGreaterThan(2)
      } finally {
        clearInterval(interval)
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }, 10_000)
})
