/**
 * Shared inline-image types, validation and safe file loading for the TUI attachment layer
 * and `dst exec --image`.
 *
 * A file's extension is never trusted: only its magic bytes can prove one of the four raster
 * MIME types the SDK content-block admission accepts. File reads go through a bounded,
 * non-blocking descriptor so a FIFO, directory, socket or device path can never stall the
 * UI waiting for bytes, and an oversized file is rejected without loading it whole.
 */
import { closeSync, constants, fstatSync, openSync, readSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, join, resolve as resolvePath } from 'node:path'
import { fileURLToPath } from 'node:url'

/** The raster MIME types accepted for inline image content blocks. */
export type ImageMediaType = 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif'

/** One validated inline image: wire-ready base64 bytes plus display metadata. */
export interface InlineImage {
  mediaType: ImageMediaType
  /** Base64-encoded image bytes, ready for an inline content block. */
  data: string
  /** Decoded byte length of the image. */
  bytes: number
  /** Optional human-facing label (a file basename or caller-supplied name). */
  label?: string
}

/** An inline image attached to an interactive prompt, optionally carrying its pill id. */
export interface PromptImage extends InlineImage {
  /** Composer pill id (`[Image #id]`), when attached in the TUI. */
  id?: number
}

/** One wire image block, in the shape `session/query` `contentBlocks` accepts (matches exec). */
export interface WireImageBlock {
  type: 'image'
  data: string
  mimeType: ImageMediaType
  name: string
}

/** One `session/query` content block: a text block beside inline image blocks. */
export type PromptContentBlock = { type: 'text'; text: string } | WireImageBlock

/**
 * Size cap for one image (16 MiB): the same ceiling the Flare worker applies to image pins
 * by default (`capabilities.max_image_bytes`).
 */
export const MAX_IMAGE_BYTES = 16 * 1024 * 1024

/** Per-turn cap on images attached to one interactive prompt. */
export const MAX_ATTACHED_IMAGES = 8

/** Why an image load was rejected. */
export type ImageLoadFailureReason =
  | 'not-found'
  | 'not-file'
  | 'empty'
  | 'too-large'
  | 'invalid'
  | 'io-error'

/** Outcome of validating or loading one image. */
export type ImageLoadResult =
  | { ok: true; image: InlineImage }
  | { ok: false; reason: ImageLoadFailureReason; message: string }

const MAGIC_MISMATCH = 'is not a PNG, JPEG, WebP or GIF image (magic bytes did not match)'

const IMAGE_MEDIA_LABELS: Record<ImageMediaType, string> = {
  'image/png': 'PNG',
  'image/jpeg': 'JPEG',
  'image/webp': 'WebP',
  'image/gif': 'GIF',
}

const IMAGE_EXTENSIONS: Record<ImageMediaType, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
}

const PNG_MAGIC = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] as const
const JPEG_MAGIC = [0xff, 0xd8, 0xff] as const
const GIF_MAGIC = [0x47, 0x49, 0x46, 0x38] as const
const WEBP_RIFF = [0x52, 0x49, 0x46, 0x46] as const
const WEBP_MAGIC = [0x57, 0x45, 0x42, 0x50] as const

/** How many bytes one bounded read requests from the descriptor. */
const READ_CHUNK_BYTES = 64 * 1024
/** Image file extensions accepted for a dropped path once the file itself is confirmed. */
const IMAGE_EXTENSION = /\.(?:png|jpe?g|webp|gif)$/i

function failure(reason: ImageLoadFailureReason, message: string): ImageLoadResult {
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

function startsWithBytes(bytes: Uint8Array, expected: readonly number[], offset = 0): boolean {
  if (bytes.length < offset + expected.length) return false
  for (let index = 0; index < expected.length; index += 1) {
    if (bytes[offset + index] !== expected[index]) return false
  }
  return true
}

/**
 * The raster MIME type the bytes' own magic numbers prove, or `undefined` when they name
 * none of the four accepted types.
 */
export function detectImageMediaType(bytes: Uint8Array): ImageMediaType | undefined {
  if (startsWithBytes(bytes, PNG_MAGIC)) return 'image/png'
  if (startsWithBytes(bytes, JPEG_MAGIC)) return 'image/jpeg'
  // GIF87a / GIF89a
  if (startsWithBytes(bytes, GIF_MAGIC)
    && (bytes[4] === 0x37 || bytes[4] === 0x39) && bytes[5] === 0x61) return 'image/gif'
  // RIFF....WEBP
  if (startsWithBytes(bytes, WEBP_RIFF) && startsWithBytes(bytes, WEBP_MAGIC, 8)) return 'image/webp'
  return undefined
}

/**
 * Validate one image buffer and encode it as an inline image. Shared by the file loader
 * and the clipboard reader so both enforce the same 16 MiB cap and magic-byte check.
 */
export function loadImageBuffer(bytes: Buffer, label?: string): ImageLoadResult {
  const shown = label !== undefined && label.length > 0 ? JSON.stringify(label) : 'image'
  if (bytes.length > MAX_IMAGE_BYTES) {
    return failure('too-large', `${shown} is ${bytes.length} bytes (limit ${MAX_IMAGE_BYTES})`)
  }
  if (bytes.length === 0) return failure('empty', `${shown} is empty`)
  const mediaType = detectImageMediaType(bytes)
  if (mediaType === undefined) return failure('invalid', `${shown} ${MAGIC_MISMATCH}`)
  return {
    ok: true,
    image: {
      mediaType,
      data: bytes.toString('base64'),
      bytes: bytes.length,
      ...(label !== undefined && label.length > 0 ? { label } : {}),
    },
  }
}

/**
 * Load and validate one image file.
 *
 * The path is resolved against `cwd` when given (otherwise the current working directory).
 * The file is opened without `O_NOFOLLOW` (a symlink on a desktop is an ordinary user image)
 * but with `O_NONBLOCK`, then `fstatSync(fd).isFile()` rejects FIFOs, directories, sockets
 * and devices before any read can block. Regular files are read in bounded chunks up to
 * `MAX_IMAGE_BYTES + 1`, so growth during the read is caught too.
 */
export function loadImageFile(filePath: string, cwd?: string): ImageLoadResult {
  const shown = JSON.stringify(filePath)
  const resolved = resolvePath(cwd ?? process.cwd(), filePath)
  const openFlags = constants.O_RDONLY | (constants.O_NONBLOCK ?? 0)
  let fd: number | undefined
  try {
    fd = openSync(resolved, openFlags)
    const stats = fstatSync(fd)
    if (!stats.isFile()) return failure('not-file', `${shown} is not a regular file`)
    if (stats.size > MAX_IMAGE_BYTES) {
      return failure('too-large', `${shown} is ${stats.size} bytes (limit ${MAX_IMAGE_BYTES})`)
    }
    const chunks: Buffer[] = []
    let total = 0
    while (total <= MAX_IMAGE_BYTES) {
      const want = Math.min(READ_CHUNK_BYTES, MAX_IMAGE_BYTES + 1 - total)
      const chunk = Buffer.allocUnsafe(want)
      const read = readSync(fd, chunk, 0, want, null)
      if (read === 0) break
      chunks.push(read === want ? chunk : chunk.subarray(0, read))
      total += read
    }
    if (total > MAX_IMAGE_BYTES) {
      return failure('too-large', `${shown} is ${total} bytes (limit ${MAX_IMAGE_BYTES})`)
    }
    if (total === 0) return failure('empty', `${shown} is empty`)
    const bytes = Buffer.concat(chunks, total)
    const mediaType = detectImageMediaType(bytes)
    if (mediaType === undefined) return failure('invalid', `${shown} ${MAGIC_MISMATCH}`)
    return {
      ok: true,
      image: {
        mediaType,
        data: bytes.toString('base64'),
        bytes: total,
        label: basename(filePath),
      },
    }
  } catch (error) {
    const reason: ImageLoadFailureReason = errorCode(error) === 'ENOENT' ? 'not-found' : 'io-error'
    return failure(reason, `${shown} cannot be read: ${errorMessage(error)}`)
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd)
      } catch {
        /* best effort: a failed close must never mask the load result */
      }
    }
  }
}

/** Optional seams for {@link resolveDroppedImagePath} (tests never touch the host home). */
export interface ResolveDroppedImageOptions {
  /** Home directory used for a leading `~/` (defaults to `os.homedir()`). */
  homeDir?: string
  /** Regular-file predicate used to confirm the path (defaults to `statSync().isFile()`). */
  isRegularFile?: (path: string) => boolean
}

function defaultIsRegularFile(path: string): boolean {
  try {
    return statSync(path).isFile()
  } catch {
    return false
  }
}

/** Decode a local `file://` URL (empty host or `localhost` only) to a filesystem path. */
function decodeFileUrl(text: string): string | undefined {
  let url: URL
  try {
    url = new URL(text)
  } catch {
    return undefined
  }
  if (url.protocol !== 'file:') return undefined
  if (url.username.length > 0 || url.password.length > 0 || url.port.length > 0) return undefined
  const host = url.hostname.toLowerCase()
  if (host !== '' && host !== 'localhost') return undefined
  // Normalise `file://localhost/...` to an empty host so `fileURLToPath` accepts it on
  // every platform, then decode percent escapes (including `%20` for spaces).
  const normalized = new URL(url.href)
  normalized.hostname = ''
  try {
    return fileURLToPath(normalized)
  } catch {
    return undefined
  }
}

/** Strip matching surrounding shell quotes; `undefined` for an unterminated or trailing token. */
function unquotePath(text: string): string | undefined {
  const quote = text[0]
  if (quote !== "'" && quote !== '"') return undefined
  let out = ''
  for (let index = 1; index < text.length; index += 1) {
    const ch = text[index] ?? ''
    if (ch === quote) return index === text.length - 1 ? out : undefined
    if (quote === '"' && ch === '\\' && index + 1 < text.length) {
      const next = text[index + 1] ?? ''
      if (next === '"' || next === '\\' || next === ' ') {
        out += next
        index += 1
        continue
      }
    }
    out += ch
  }
  return undefined
}

/** Unescape shell-style `\ ` dropped spaces without touching Windows path separators. */
function unescapeDroppedPath(text: string): string {
  return text.replace(/\\ /g, ' ')
}

/**
 * Resolve `rawText` to an existing local image path, or `undefined` when it is not exactly
 * one dropped/pasted image path.
 *
 * Accepted forms: a plain path, a single- or double-quoted shell path, a path with
 * backslash-escaped spaces, a local `file://` URL (percent-decoded) and a leading `~/`
 * expansion. Multi-line text, non-image extensions and anything that is not a regular file
 * on disk are rejected, so ordinary pasted prose ending in `.png` is never hijacked.
 */
export function resolveDroppedImagePath(
  rawText: string,
  cwd: string,
  options: ResolveDroppedImageOptions = {},
): string | undefined {
  if (typeof rawText !== 'string') return undefined
  const trimmed = rawText.trim()
  if (trimmed.length === 0 || /[\r\n]/.test(trimmed)) return undefined
  const tokens: string[] = []
  if (trimmed[0] === "'" || trimmed[0] === '"') {
    const unquoted = unquotePath(trimmed)
    if (unquoted === undefined) return undefined
    tokens.push(unquoted)
    // Some drag sources both quote and backslash-escape spaces; try that reading too.
    const unescaped = unescapeDroppedPath(unquoted)
    if (unescaped !== unquoted) tokens.push(unescaped)
  } else {
    tokens.push(unescapeDroppedPath(trimmed))
  }
  const isRegularFile = options.isRegularFile ?? defaultIsRegularFile
  for (const token of tokens) {
    let candidate = token
    if (/^file:/i.test(candidate)) {
      const decoded = decodeFileUrl(candidate)
      if (decoded === undefined) continue
      candidate = decoded
    }
    if (candidate.length === 0 || candidate.includes('\0')) continue
    if (candidate === '~' || candidate.startsWith('~/')) {
      const home = options.homeDir ?? homedir()
      candidate = candidate === '~' ? home : join(home, candidate.slice(2))
    }
    const resolved = resolvePath(cwd, candidate)
    if (!IMAGE_EXTENSION.test(resolved)) continue
    try {
      if (isRegularFile(resolved)) return resolved
    } catch {
      /* try the next spelling, if any */
    }
  }
  return undefined
}

/**
 * Compact human-readable byte size for image pills (`42 KB`, `1.4 MB`).
 */
export function formatImageSize(bytes: number): string {
  const value = Number.isFinite(bytes) && bytes > 0 ? bytes : 0
  if (value < 1024) return `${Math.round(value)} B`
  const units = ['KB', 'MB', 'GB', 'TB'] as const
  let scaled = value / 1024
  let unit = 0
  while (scaled >= 1024 && unit < units.length - 1) {
    scaled /= 1024
    unit += 1
  }
  const rounded = scaled >= 100 ? Math.round(scaled) : Number(scaled.toFixed(1))
  const text = Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1)
  return `${text} ${units[unit] ?? 'TB'}`
}

/** Human-facing format label (`PNG`, `JPEG`, `WebP`, `GIF`). */
export function imageMediaLabel(mediaType: ImageMediaType): string {
  return IMAGE_MEDIA_LABELS[mediaType]
}

/** File extension for an image media type, without the dot. */
export function imageExtension(mediaType: ImageMediaType): string {
  return IMAGE_EXTENSIONS[mediaType]
}

/** Whether `path` names a supported image extension (the file itself still needs validating). */
export function isImagePath(path: string): boolean {
  return IMAGE_EXTENSION.test(path)
}

/**
 * One compact badge for a composer chip or a rendered user turn:
 * `[Image #1 · PNG · 42 KB]` (with the file basename when the image came from a file).
 */
export function formatImageBadge(
  id: number,
  image: Pick<InlineImage, 'mediaType' | 'bytes' | 'label'>,
): string {
  const label = image.label?.trim()
  const parts = [`Image #${id}`]
  if (label !== undefined && label.length > 0) parts.push(label)
  parts.push(imageMediaLabel(image.mediaType), formatImageSize(image.bytes))
  return `[${parts.join(' · ')}]`
}

/** The wire `name` of an inline image block: its label, or a media-typed clipboard fallback. */
export function imageWireName(image: Pick<InlineImage, 'mediaType' | 'label'>): string {
  const label = image.label?.trim()
  if (label !== undefined && label.length > 0) return label
  return `clipboard.${imageExtension(image.mediaType)}`
}

/**
 * Build the exact `session/query` `contentBlocks` array used by `dst exec` and the TUI:
 * a non-empty text block when there is text, followed by validated inline image blocks.
 * An image-only turn carries just the image blocks.
 */
export function buildPromptContentBlocks(
  text: string,
  images?: readonly PromptImage[],
): PromptContentBlock[] {
  const blocks: PromptContentBlock[] = []
  if (text.length > 0) blocks.push({ type: 'text', text })
  for (const image of images ?? []) {
    blocks.push({
      type: 'image',
      data: image.data,
      mimeType: image.mediaType,
      name: imageWireName(image),
    })
  }
  return blocks
}
