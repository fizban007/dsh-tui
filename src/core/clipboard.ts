/**
 * Native clipboard helpers: tool detection for `dst doctor` and image reading for the TUI.
 *
 * The TUI copies selected text and `/copy` replies through the OSC 52 terminal escape,
 * which works over SSH and tmux without a local clipboard binary. Image paste still needs a
 * native reader (`wl-paste` on Wayland, `xclip` on X11, `pngpaste` or JXA `osascript` on
 * macOS); detection and command execution are injectable so tests never touch the host
 * PATH or clipboard.
 */
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  loadImageBuffer,
  loadImageFile,
  MAX_IMAGE_BYTES,
  type ImageMediaType,
  type InlineImage,
} from './images.js'

/** Native clipboard tools checked in order, covering Wayland, X11 and macOS. */
export const CLIPBOARD_TOOLS = ['wl-copy', 'xclip', 'xsel', 'pbcopy'] as const

/** One clipboard capability result. */
export type ClipboardDetection =
  | { kind: 'native'; command: string; path: string }
  | { kind: 'osc52' }

/**
 * Detect the first native clipboard tool on PATH, or report the OSC 52 fallback.
 *
 * @param findExecutable lookup for a command name, returning its absolute path or undefined
 */
export function detectClipboardTool(
  findExecutable: (command: string) => string | undefined,
): ClipboardDetection {
  for (const command of CLIPBOARD_TOOLS) {
    let found: string | undefined
    try {
      found = findExecutable(command)
    } catch {
      found = undefined
    }
    if (typeof found === 'string' && found.length > 0) return { kind: 'native', command, path: found }
  }
  return { kind: 'osc52' }
}

/** Hard timeout for one clipboard command so a wedged helper never hangs the UI. */
export const CLIPBOARD_IMAGE_TIMEOUT_MS = 5000

/** Cap on one clipboard command's stdout: the image cap plus headroom for probe text. */
export const CLIPBOARD_IMAGE_MAX_BUFFER = MAX_IMAGE_BYTES + 64 * 1024

/** Supported clipboard image MIME types, in preference order. */
export const CLIPBOARD_IMAGE_MIME_TYPES: readonly ImageMediaType[] = [
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
]

/** Why the clipboard yielded no image. */
export type ClipboardImageFailureReason = 'no-image' | 'tool-missing' | 'too-large' | 'invalid' | 'error'

/** Outcome of reading an image from the system clipboard. */
export type ClipboardImageResult =
  | { ok: true; image: InlineImage }
  | { ok: false; reason: ClipboardImageFailureReason; message: string }

/** Result of one clipboard command invocation. */
export interface ClipboardExecResult {
  ok: boolean
  stdout: Buffer
  stderr: string
  status?: number | null
  error?: string
  code?: string
  timedOut?: boolean
}

/** Limits passed to every clipboard command execution. */
export interface ClipboardExecOptions {
  timeoutMs: number
  maxBuffer: number
}

/** Injectable process runner for clipboard commands. */
export type ClipboardExec = (
  command: string,
  args: readonly string[],
  options: ClipboardExecOptions,
) => ClipboardExecResult

/** Injectable options for {@link readClipboardImage}; every platform input is overridable. */
export interface ClipboardReadOptions {
  platform?: NodeJS.Platform
  env?: NodeJS.ProcessEnv
  findExecutable?: (command: string) => string | undefined
  exec?: ClipboardExec
  timeoutMs?: number
  maxBuffer?: number
}

interface ClipboardContext {
  findExecutable: (command: string) => string | undefined
  exec: ClipboardExec
  timeoutMs: number
  maxBuffer: number
}

/**
 * JXA script for the macOS `osascript` fallback: reads the PNG representation on the
 * general pasteboard, converting TIFF from `NSPasteboard.generalPasteboard` when needed,
 * and writes the bytes to the temp file path passed as argv[0].
 */
const JXA_CLIPBOARD_IMAGE_SCRIPT = [
  "ObjC.import('AppKit');",
  "ObjC.import('Foundation');",
  'function isNil(value) {',
  "  return !value || (typeof value.isNil === 'function' && value.isNil());",
  '}',
  'function run(argv) {',
  '  const target = argv[0];',
  '  const pasteboard = $.NSPasteboard.generalPasteboard;',
  "  let data = pasteboard.dataForType('public.png');",
  '  if (isNil(data)) {',
  "    const tiff = pasteboard.dataForType('public.tiff');",
  "    if (isNil(tiff)) return 'no-image';",
  '    const bitmap = $.NSBitmapImageRep.imageRepWithData(tiff);',
  "    if (isNil(bitmap)) return 'no-image';",
  "    const pngType = typeof $.NSBitmapImageFileTypePNG === 'number' ? $.NSBitmapImageFileTypePNG : 4;",
  '    data = bitmap.representationUsingTypeProperties(pngType, $());',
  "    if (isNil(data)) return 'no-image';",
  '  }',
  "  return data.writeToFileAtomically(target, true) ? 'ok' : 'write-failed';",
  '}',
].join('\n')

function failure(reason: ClipboardImageFailureReason, message: string): ClipboardImageResult {
  return { ok: false, reason, message }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function errorCode(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null || !('code' in error)) return undefined
  const code = error.code
  return typeof code === 'string' ? code : undefined
}

function isRegularFile(path: string): boolean {
  try {
    return statSync(path).isFile()
  } catch {
    return false
  }
}

function findExecutableOnPath(
  command: string,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
): string | undefined {
  if (command.length === 0) return undefined
  if (command.includes('/') || command.includes('\\')) return isRegularFile(command) ? command : undefined
  const rawPath = env.PATH ?? env.Path ?? ''
  if (rawPath.length === 0) return undefined
  const separator = platform === 'win32' ? ';' : ':'
  const extensions = platform === 'win32'
    ? (env.PATHEXT ?? '.EXE;.CMD;.BAT;.COM').split(';').filter(extension => extension.length > 0)
    : ['']
  for (const dir of rawPath.split(separator)) {
    if (dir.length === 0) continue
    for (const extension of extensions) {
      const candidate = join(dir, `${command}${extension}`)
      if (isRegularFile(candidate)) return candidate
    }
  }
  return undefined
}

function defaultClipboardExec(
  command: string,
  args: readonly string[],
  options: ClipboardExecOptions,
  env: NodeJS.ProcessEnv,
): ClipboardExecResult {
  let result: ReturnType<typeof spawnSync>
  try {
    result = spawnSync(command, [...args], {
      timeout: options.timeoutMs,
      killSignal: 'SIGKILL',
      maxBuffer: options.maxBuffer,
      windowsHide: true,
      env,
    })
  } catch (error) {
    const code = errorCode(error)
    return {
      ok: false,
      stdout: Buffer.alloc(0),
      stderr: '',
      error: errorMessage(error),
      ...(code === undefined ? {} : { code }),
    }
  }
  const rawStdout = result.stdout
  const stdout = rawStdout === undefined || rawStdout === null
    ? Buffer.alloc(0)
    : Buffer.isBuffer(rawStdout) ? rawStdout : Buffer.from(rawStdout)
  const rawStderr = result.stderr
  const stderr = rawStderr === undefined || rawStderr === null
    ? ''
    : Buffer.isBuffer(rawStderr) ? rawStderr.toString('utf8') : String(rawStderr)
  const output: ClipboardExecResult = {
    ok: result.error === undefined && result.status === 0,
    stdout,
    stderr,
    status: result.status,
  }
  if (result.error !== undefined) {
    const code = errorCode(result.error)
    output.error = result.error.message
    if (code !== undefined) output.code = code
    if (code === 'ETIMEDOUT' || /timed?\s*out/i.test(result.error.message)) output.timedOut = true
  } else if (result.signal !== null && result.status === null) {
    output.error = `terminated by signal ${result.signal}`
  }
  return output
}

function toBuffer(value: unknown): Buffer {
  if (Buffer.isBuffer(value)) return value
  if (value instanceof Uint8Array) return Buffer.from(value)
  if (typeof value === 'string') return Buffer.from(value)
  return Buffer.alloc(0)
}

function toText(value: unknown): string {
  if (typeof value === 'string') return value
  if (Buffer.isBuffer(value)) return value.toString('utf8')
  if (value instanceof Uint8Array) return Buffer.from(value).toString('utf8')
  return ''
}

/** Coerce an injected runner's result into the normalised shape, tolerating string stdout. */
function normalizeExecResult(raw: unknown): ClipboardExecResult {
  if (typeof raw !== 'object' || raw === null) {
    return { ok: false, stdout: Buffer.alloc(0), stderr: '', error: 'clipboard command returned no result' }
  }
  const rawStdout = 'stdout' in raw ? raw.stdout : undefined
  const rawStderr = 'stderr' in raw ? raw.stderr : undefined
  const rawOk = 'ok' in raw ? raw.ok : undefined
  const rawStatus = 'status' in raw ? raw.status : undefined
  const status = typeof rawStatus === 'number' || rawStatus === null ? rawStatus : null
  const error = 'error' in raw && typeof raw.error === 'string' ? raw.error : undefined
  const code = 'code' in raw && typeof raw.code === 'string' ? raw.code : undefined
  const timedOut = 'timedOut' in raw && raw.timedOut === true
  const ok = typeof rawOk === 'boolean' ? rawOk : error === undefined && status === 0
  return {
    ok,
    stdout: toBuffer(rawStdout),
    stderr: toText(rawStderr),
    status,
    ...(error === undefined ? {} : { error }),
    ...(code === undefined ? {} : { code }),
    ...(timedOut ? { timedOut: true } : {}),
  }
}

function withoutLabel(image: InlineImage): InlineImage {
  return { mediaType: image.mediaType, data: image.data, bytes: image.bytes }
}

function validateClipboardImage(bytes: Buffer): ClipboardImageResult {
  const loaded = loadImageBuffer(bytes)
  if (loaded.ok) return { ok: true, image: withoutLabel(loaded.image) }
  const message = loaded.message.replace(/^image /, 'clipboard image ')
  if (loaded.reason === 'too-large') return failure('too-large', message)
  return failure('invalid', message)
}

function flattenDetail(text: string): string {
  const flat = text.replace(/\s+/g, ' ').trim()
  return flat.length > 200 ? `${flat.slice(0, 200)}…` : flat
}

function commandFailureMessage(tool: string, result: ClipboardExecResult): string {
  const detail = flattenDetail(result.stderr)
  if (result.error !== undefined && result.error.length > 0) {
    return detail.length > 0 ? `${tool}: ${result.error} (${detail})` : `${tool}: ${result.error}`
  }
  if (detail.length > 0) return `${tool}: ${detail}`
  if (result.status !== undefined && result.status !== null) return `${tool} exited with status ${result.status}`
  return `${tool} failed`
}

function pickImageMime(raw: Buffer): ImageMediaType | undefined {
  const advertised = new Set<string>()
  for (const line of raw.toString('utf8').split(/\r?\n/)) {
    const type = line.trim().toLowerCase().split(';')[0]?.trim() ?? ''
    if (type.length > 0) advertised.add(type)
  }
  return CLIPBOARD_IMAGE_MIME_TYPES.find(mime => advertised.has(mime))
}

type ProbeOutcome = { ok: true; mime: ImageMediaType } | { ok: false; result: ClipboardImageResult }

function probeMime(
  tool: string,
  probe: ClipboardExecResult,
  timeoutMs: number,
  maxBuffer: number,
): ProbeOutcome {
  if (probe.timedOut === true) {
    return { ok: false, result: failure('error', `${tool} timed out after ${timeoutMs} ms`) }
  }
  if (probe.code === 'ENOENT') {
    return { ok: false, result: failure('tool-missing', `${tool} not found on PATH`) }
  }
  if (probe.code === 'ENOBUFS' || probe.stdout.length > maxBuffer) {
    return { ok: false, result: failure('error', `${tool} type probe exceeded the buffer limit`) }
  }
  if (probe.error !== undefined && probe.stdout.length === 0) {
    return { ok: false, result: failure('error', commandFailureMessage(tool, probe)) }
  }
  const mime = pickImageMime(probe.stdout)
  if (mime === undefined) {
    if (!probe.ok) {
      return {
        ok: false,
        result: failure('no-image', `clipboard has no image (${commandFailureMessage(tool, probe)})`),
      }
    }
    return {
      ok: false,
      result: failure('no-image', `clipboard has no PNG, JPEG, WebP or GIF image (${tool})`),
    }
  }
  return { ok: true, mime }
}

function interpretImageRead(
  tool: string,
  result: ClipboardExecResult,
  timeoutMs: number,
  maxBuffer: number,
): ClipboardImageResult {
  if (result.timedOut === true) return failure('error', `${tool} timed out after ${timeoutMs} ms`)
  if (result.code === 'ENOENT') return failure('tool-missing', `${tool} not found on PATH`)
  if (result.code === 'ENOBUFS' || result.stdout.length > maxBuffer) {
    return failure('too-large', `clipboard image is too large (limit ${MAX_IMAGE_BYTES} bytes)`)
  }
  if (result.error !== undefined) return failure('error', commandFailureMessage(tool, result))
  if (result.stdout.length === 0) {
    if (!result.ok) {
      return failure('no-image', `clipboard has no image (${commandFailureMessage(tool, result)})`)
    }
    return failure('no-image', `${tool} returned no image data`)
  }
  return validateClipboardImage(result.stdout)
}

function lookupExecutable(
  findExecutable: (command: string) => string | undefined,
  command: string,
): string | undefined {
  let found: string | undefined
  try {
    found = findExecutable(command)
  } catch {
    return undefined
  }
  return typeof found === 'string' && found.length > 0 ? found : undefined
}

function readWaylandImage(wlPaste: string, ctx: ClipboardContext): ClipboardImageResult {
  const probe = ctx.exec(wlPaste, ['--list-types'], { timeoutMs: ctx.timeoutMs, maxBuffer: ctx.maxBuffer })
  const probed = probeMime('wl-paste', probe, ctx.timeoutMs, ctx.maxBuffer)
  if (!probed.ok) return probed.result
  const read = ctx.exec(
    wlPaste,
    ['--no-newline', '--type', probed.mime],
    { timeoutMs: ctx.timeoutMs, maxBuffer: ctx.maxBuffer },
  )
  return interpretImageRead('wl-paste', read, ctx.timeoutMs, ctx.maxBuffer)
}

function readX11Image(xclip: string, ctx: ClipboardContext): ClipboardImageResult {
  const probe = ctx.exec(
    xclip,
    ['-selection', 'clipboard', '-t', 'TARGETS', '-o'],
    { timeoutMs: ctx.timeoutMs, maxBuffer: ctx.maxBuffer },
  )
  const probed = probeMime('xclip', probe, ctx.timeoutMs, ctx.maxBuffer)
  if (!probed.ok) return probed.result
  const read = ctx.exec(
    xclip,
    ['-selection', 'clipboard', '-t', probed.mime, '-o'],
    { timeoutMs: ctx.timeoutMs, maxBuffer: ctx.maxBuffer },
  )
  return interpretImageRead('xclip', read, ctx.timeoutMs, ctx.maxBuffer)
}

function readMacPngpaste(pngpaste: string, ctx: ClipboardContext): ClipboardImageResult {
  const result = ctx.exec(pngpaste, ['-'], { timeoutMs: ctx.timeoutMs, maxBuffer: ctx.maxBuffer })
  return interpretImageRead('pngpaste', result, ctx.timeoutMs, ctx.maxBuffer)
}

function readMacJxa(osascript: string, ctx: ClipboardContext): ClipboardImageResult {
  let dir: string | undefined
  try {
    dir = mkdtempSync(join(tmpdir(), 'dsh-tui-clipboard-'))
    const target = join(dir, 'clipboard.png')
    const result = ctx.exec(
      osascript,
      ['-l', 'JavaScript', '-e', JXA_CLIPBOARD_IMAGE_SCRIPT, target],
      { timeoutMs: ctx.timeoutMs, maxBuffer: ctx.maxBuffer },
    )
    if (result.timedOut === true) return failure('error', `osascript timed out after ${ctx.timeoutMs} ms`)
    if (result.code === 'ENOENT') return failure('tool-missing', 'osascript not found on PATH')
    if (result.code === 'ENOBUFS' || result.stdout.length > ctx.maxBuffer) {
      return failure('too-large', `clipboard image is too large (limit ${MAX_IMAGE_BYTES} bytes)`)
    }
    if (result.error !== undefined) return failure('error', commandFailureMessage('osascript', result))
    if (isRegularFile(target)) {
      const loaded = loadImageFile(target)
      if (loaded.ok) return { ok: true, image: withoutLabel(loaded.image) }
      if (loaded.reason === 'too-large') {
        return failure('too-large', `clipboard image is too large (limit ${MAX_IMAGE_BYTES} bytes)`)
      }
      if (loaded.reason === 'empty') return failure('invalid', 'clipboard image is empty')
      return failure('invalid', 'clipboard image is not a PNG, JPEG, WebP or GIF image (magic bytes did not match)')
    }
    const statusText = result.stdout.toString('utf8').trim()
    const normalized = statusText.toLowerCase()
    if (result.stdout.length > 0) {
      const loaded = loadImageBuffer(result.stdout)
      if (loaded.ok) return { ok: true, image: withoutLabel(loaded.image) }
      if (loaded.reason === 'too-large') {
        return failure('too-large', `clipboard image is too large (limit ${MAX_IMAGE_BYTES} bytes)`)
      }
      if (normalized === '' || normalized === 'ok') {
        return result.ok
          ? failure('no-image', 'clipboard has no image')
          : failure('error', commandFailureMessage('osascript', result))
      }
      if (normalized.includes('no-image')) return failure('no-image', 'clipboard has no image')
      if (normalized.includes('write-failed')) return failure('error', 'osascript could not write the clipboard image')
      if (!result.ok) return failure('error', commandFailureMessage('osascript', result))
      return failure('invalid', 'clipboard image is not a PNG, JPEG, WebP or GIF image (magic bytes did not match)')
    }
    if (!result.ok) return failure('error', commandFailureMessage('osascript', result))
    if (normalized.includes('no-image')) return failure('no-image', 'clipboard has no image')
    if (normalized.includes('write-failed')) return failure('error', 'osascript could not write the clipboard image')
    return failure('no-image', 'clipboard has no image')
  } catch (error) {
    return failure('error', `clipboard image read failed: ${errorMessage(error)}`)
  } finally {
    if (dir !== undefined) {
      try {
        rmSync(dir, { recursive: true, force: true })
      } catch {
        /* best effort: a temp dir removal failure never blocks the result */
      }
    }
  }
}

function readMacClipboardImage(ctx: ClipboardContext): ClipboardImageResult {
  const pngpaste = lookupExecutable(ctx.findExecutable, 'pngpaste')
  if (pngpaste !== undefined) return readMacPngpaste(pngpaste, ctx)
  const osascript = lookupExecutable(ctx.findExecutable, 'osascript')
  if (osascript === undefined) return failure('tool-missing', 'neither pngpaste nor osascript found on PATH')
  return readMacJxa(osascript, ctx)
}

function readUnixClipboardImage(ctx: ClipboardContext, env: NodeJS.ProcessEnv): ClipboardImageResult {
  const waylandDisplay = (env.WAYLAND_DISPLAY ?? '').trim()
  const xDisplay = (env.DISPLAY ?? '').trim()
  if (waylandDisplay.length > 0) {
    const wlPaste = lookupExecutable(ctx.findExecutable, 'wl-paste')
    if (wlPaste !== undefined) return readWaylandImage(wlPaste, ctx)
    if (xDisplay.length > 0) {
      const xclip = lookupExecutable(ctx.findExecutable, 'xclip')
      if (xclip !== undefined) return readX11Image(xclip, ctx)
    }
    return failure(
      'tool-missing',
      'wl-paste not found on PATH (install wl-clipboard for Wayland clipboard images)',
    )
  }
  if (xDisplay.length > 0) {
    const xclip = lookupExecutable(ctx.findExecutable, 'xclip')
    if (xclip === undefined) {
      return failure('tool-missing', 'xclip not found on PATH (install xclip for X11 clipboard images)')
    }
    return readX11Image(xclip, ctx)
  }
  // No display variable: still use an installed tool so test seams and minimal environments
  // with a working selection owner can be probed, otherwise report the missing helper.
  const wlPaste = lookupExecutable(ctx.findExecutable, 'wl-paste')
  if (wlPaste !== undefined) return readWaylandImage(wlPaste, ctx)
  const xclip = lookupExecutable(ctx.findExecutable, 'xclip')
  if (xclip !== undefined) return readX11Image(xclip, ctx)
  return failure('tool-missing', 'no clipboard image tool found on PATH (need wl-paste or xclip)')
}

/**
 * Read one validated image from the system clipboard.
 *
 * Never throws: every failure is a `{ ok: false, reason, message }` result. Each command
 * runs under a bounded timeout and `maxBuffer`, so a wedged or oversized clipboard helper
 * cannot hang the UI or exhaust memory; returned bytes pass the shared `loadImageBuffer`
 * size and magic-byte validation.
 */
export function readClipboardImage(options: ClipboardReadOptions = {}): ClipboardImageResult {
  try {
    const platform = options.platform ?? process.platform
    const env = options.env ?? process.env
    const findExecutable = options.findExecutable
      ?? ((command: string) => findExecutableOnPath(command, env, platform))
    const baseExec: ClipboardExec = options.exec
      ?? ((command, args, execOptions) => defaultClipboardExec(command, args, execOptions, env))
    const exec: ClipboardExec = (command, args, execOptions) => {
      let raw: unknown
      try {
        raw = baseExec(command, args, execOptions)
      } catch (error) {
        return { ok: false, stdout: Buffer.alloc(0), stderr: '', error: errorMessage(error) }
      }
      return normalizeExecResult(raw)
    }
    const timeoutMs = options.timeoutMs !== undefined && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
      ? Math.floor(options.timeoutMs)
      : CLIPBOARD_IMAGE_TIMEOUT_MS
    const maxBuffer = options.maxBuffer !== undefined && Number.isFinite(options.maxBuffer) && options.maxBuffer > 0
      ? Math.floor(options.maxBuffer)
      : CLIPBOARD_IMAGE_MAX_BUFFER
    const ctx: ClipboardContext = { findExecutable, exec, timeoutMs, maxBuffer }
    if (platform === 'darwin') return readMacClipboardImage(ctx)
    if (platform === 'linux') return readUnixClipboardImage(ctx, env)
    return failure('tool-missing', `clipboard image reading is not supported on ${platform}`)
  } catch (error) {
    return failure('error', `clipboard image read failed: ${errorMessage(error)}`)
  }
}
