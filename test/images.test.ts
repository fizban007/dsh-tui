import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { describe, expect, it } from 'vitest'
import {
  detectImageMediaType,
  formatImageSize,
  loadImageBuffer,
  loadImageFile,
  MAX_ATTACHED_IMAGES,
  MAX_IMAGE_BYTES,
  resolveDroppedImagePath,
} from '../src/core/images.js'

const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d])
const JPEG_BYTES = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10])
const GIF_BYTES = Buffer.from('GIF89a\x01\x00\x01\x00', 'latin1')
const WEBP_BYTES = Buffer.concat([
  Buffer.from('RIFF', 'latin1'),
  Buffer.from([0x10, 0, 0, 0]),
  Buffer.from('WEBP', 'latin1'),
])

const hasMkfifo = process.platform !== 'win32' && spawnSync('mkfifo', ['--help']).error === undefined

function scratch(prefix = 'dsh-tui-images-'): string {
  return mkdtempSync(join(tmpdir(), prefix))
}

describe('core image validation helpers', () => {
  it('publishes the shared size and attachment caps', () => {
    expect(MAX_IMAGE_BYTES).toBe(16 * 1024 * 1024)
    expect(MAX_ATTACHED_IMAGES).toBe(8)
  })

  it('detects PNG, JPEG, WebP and GIF magic bytes and rejects everything else', () => {
    expect(detectImageMediaType(PNG_BYTES)).toBe('image/png')
    expect(detectImageMediaType(JPEG_BYTES)).toBe('image/jpeg')
    expect(detectImageMediaType(GIF_BYTES)).toBe('image/gif')
    expect(detectImageMediaType(Buffer.from('GIF87a\x01\x00', 'latin1'))).toBe('image/gif')
    expect(detectImageMediaType(WEBP_BYTES)).toBe('image/webp')

    expect(detectImageMediaType(Buffer.from('<html>not an image</html>'))).toBeUndefined()
    expect(detectImageMediaType(Buffer.alloc(0))).toBeUndefined()
    expect(detectImageMediaType(PNG_BYTES.subarray(0, 4))).toBeUndefined()
    expect(detectImageMediaType(Buffer.from('GIF88a\x01\x00', 'latin1'))).toBeUndefined()
    // RIFF container that is not WebP (e.g. a WAV).
    expect(detectImageMediaType(Buffer.concat([
      Buffer.from('RIFF', 'latin1'),
      Buffer.from([0, 0, 0, 0]),
      Buffer.from('WAVE', 'latin1'),
    ]))).toBeUndefined()
  })

  it('formats byte sizes compactly for image pills', () => {
    expect(formatImageSize(0)).toBe('0 B')
    expect(formatImageSize(512)).toBe('512 B')
    expect(formatImageSize(1024)).toBe('1 KB')
    expect(formatImageSize(1536)).toBe('1.5 KB')
    expect(formatImageSize(42 * 1024)).toBe('42 KB')
    expect(formatImageSize(Math.round(1.4 * 1024 * 1024))).toBe('1.4 MB')
    expect(formatImageSize(MAX_IMAGE_BYTES)).toBe('16 MB')
  })

  it('validates buffers through loadImageBuffer with the shared cap and magic-byte check', () => {
    const ok = loadImageBuffer(PNG_BYTES, 'shot.png')
    expect(ok).toEqual({
      ok: true,
      image: {
        mediaType: 'image/png',
        data: PNG_BYTES.toString('base64'),
        bytes: PNG_BYTES.length,
        label: 'shot.png',
      },
    })
    const unlabeled = loadImageBuffer(WEBP_BYTES)
    expect(unlabeled.ok).toBe(true)
    if (unlabeled.ok) {
      expect(unlabeled.image.mediaType).toBe('image/webp')
      expect('label' in unlabeled.image).toBe(false)
    }
    expect(loadImageBuffer(JPEG_BYTES).ok).toBe(true)

    const empty = loadImageBuffer(Buffer.alloc(0))
    expect(empty).toMatchObject({ ok: false, reason: 'empty' })
    if (!empty.ok) expect(empty.message).toMatch(/is empty/)

    const invalid = loadImageBuffer(Buffer.from('plain text pretending to be a png, shot.png'))
    expect(invalid).toMatchObject({ ok: false, reason: 'invalid' })
    if (!invalid.ok) expect(invalid.message).toMatch(/magic bytes did not match/)

    const oversized = Buffer.allocUnsafe(MAX_IMAGE_BYTES + 1)
    PNG_BYTES.copy(oversized)
    const tooLarge = loadImageBuffer(oversized, 'huge.png')
    expect(tooLarge).toMatchObject({ ok: false, reason: 'too-large' })
    if (!tooLarge.ok) {
      expect(tooLarge.message).toContain(String(MAX_IMAGE_BYTES + 1))
      expect(tooLarge.message).toContain(String(MAX_IMAGE_BYTES))
    }
  })
})

describe('loadImageFile', () => {
  it('loads a regular image file with base64 data and a basename label', () => {
    const dir = scratch()
    try {
      const pngPath = join(dir, 'shot.png')
      writeFileSync(pngPath, PNG_BYTES)
      const result = loadImageFile(pngPath)
      expect(result).toEqual({
        ok: true,
        image: {
          mediaType: 'image/png',
          data: PNG_BYTES.toString('base64'),
          bytes: PNG_BYTES.length,
          label: 'shot.png',
        },
      })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('resolves relative paths against the provided cwd', () => {
    const dir = scratch()
    try {
      writeFileSync(join(dir, 'relative.jpg'), JPEG_BYTES)
      const result = loadImageFile('relative.jpg', dir)
      expect(result.ok).toBe(true)
      if (result.ok) {
        expect(result.image.mediaType).toBe('image/jpeg')
        expect(result.image.label).toBe('relative.jpg')
      }
      const missing = loadImageFile('missing.png', dir)
      expect(missing).toMatchObject({ ok: false, reason: 'not-found' })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('follows a symlink to a regular image file', () => {
    const dir = scratch()
    try {
      const target = join(dir, 'target.png')
      const link = join(dir, 'link.png')
      writeFileSync(target, PNG_BYTES)
      symlinkSync(target, link)
      const result = loadImageFile(link)
      expect(result.ok).toBe(true)
      if (result.ok) {
        expect(result.image.mediaType).toBe('image/png')
        expect(result.image.label).toBe('link.png')
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('rejects missing, empty, oversized, non-image and non-regular files cleanly', () => {
    const dir = scratch()
    try {
      const missing = loadImageFile(join(dir, 'missing.png'))
      expect(missing).toMatchObject({ ok: false, reason: 'not-found' })

      const dirResult = loadImageFile(dir)
      expect(dirResult).toMatchObject({ ok: false, reason: 'not-file' })
      if (!dirResult.ok) expect(dirResult.message).toMatch(/is not a regular file/)

      const empty = join(dir, 'empty.png')
      writeFileSync(empty, '')
      const emptyResult = loadImageFile(empty)
      expect(emptyResult).toMatchObject({ ok: false, reason: 'empty' })
      if (!emptyResult.ok) expect(emptyResult.message).toMatch(/is empty/)

      const liar = join(dir, 'liar.png')
      writeFileSync(liar, '<html>not an image</html>')
      const liarResult = loadImageFile(liar)
      expect(liarResult).toMatchObject({ ok: false, reason: 'invalid' })
      if (!liarResult.ok) expect(liarResult.message).toMatch(/magic bytes did not match/)

      const huge = join(dir, 'huge.png')
      writeFileSync(huge, PNG_BYTES)
      truncateSync(huge, MAX_IMAGE_BYTES + 1)
      const hugeResult = loadImageFile(huge)
      expect(hugeResult).toMatchObject({ ok: false, reason: 'too-large' })
      if (!hugeResult.ok) expect(hugeResult.message).toContain(String(MAX_IMAGE_BYTES))
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it.skipIf(!hasMkfifo)('rejects a POSIX FIFO without blocking', () => {
    const dir = scratch()
    try {
      const fifo = join(dir, 'pipe.png')
      const made = spawnSync('mkfifo', [fifo])
      expect(made.status).toBe(0)
      const started = Date.now()
      const result = loadImageFile(fifo)
      const elapsed = Date.now() - started
      expect(result).toMatchObject({ ok: false, reason: 'not-file' })
      if (!result.ok) expect(result.message).toMatch(/is not a regular file/)
      expect(elapsed).toBeLessThan(1000)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('resolveDroppedImagePath', () => {
  it('accepts plain relative and absolute paths only when the image exists', () => {
    const dir = scratch()
    try {
      const pngPath = join(dir, 'shot.png')
      writeFileSync(pngPath, PNG_BYTES)
      writeFileSync(join(dir, 'photo.JPEG'), JPEG_BYTES)
      writeFileSync(join(dir, 'notes.txt'), 'hello')
      mkdirSync(join(dir, 'dir.png'))

      expect(resolveDroppedImagePath(pngPath, dir)).toBe(pngPath)
      expect(resolveDroppedImagePath('shot.png', dir)).toBe(pngPath)
      expect(resolveDroppedImagePath('photo.JPEG', dir)).toBe(join(dir, 'photo.JPEG'))
      expect(resolveDroppedImagePath(`  ${pngPath}  `, dir)).toBe(pngPath)

      // Ordinary prose ending in .png, an existing non-image file, a directory and a
      // missing file are never treated as image attachments.
      expect(resolveDroppedImagePath('please look at shot.png', dir)).toBeUndefined()
      expect(resolveDroppedImagePath('chart.png', dir)).toBeUndefined()
      expect(resolveDroppedImagePath(join(dir, 'missing.png'), dir)).toBeUndefined()
      expect(resolveDroppedImagePath('notes.txt', dir)).toBeUndefined()
      expect(resolveDroppedImagePath('dir.png', dir)).toBeUndefined()
      expect(resolveDroppedImagePath('   ', dir)).toBeUndefined()
      expect(resolveDroppedImagePath('', dir)).toBeUndefined()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('unwraps single and double quotes and backslash-escaped spaces', () => {
    const dir = scratch()
    try {
      const spacedDir = join(dir, 'with space')
      mkdirSync(spacedDir)
      const spaced = join(spacedDir, 'shot.png')
      writeFileSync(spaced, PNG_BYTES)
      const plain = join(dir, 'plain.png')
      writeFileSync(plain, PNG_BYTES)

      expect(resolveDroppedImagePath(`'${plain}'`, dir)).toBe(plain)
      expect(resolveDroppedImagePath(`"${plain}"`, dir)).toBe(plain)
      expect(resolveDroppedImagePath(`'${spaced}'`, dir)).toBe(spaced)
      expect(resolveDroppedImagePath(`"${spaced}"`, dir)).toBe(spaced)
      expect(resolveDroppedImagePath(spaced.replaceAll(' ', '\\ '), dir)).toBe(spaced)

      // Unterminated or extra tokens after a quote are rejected.
      expect(resolveDroppedImagePath(`'${plain}`, dir)).toBeUndefined()
      expect(resolveDroppedImagePath(`'${plain}' extra`, dir)).toBeUndefined()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('decodes local file:// URLs (including localhost and percent escapes) and rejects remote hosts', () => {
    const dir = scratch()
    try {
      const spacedDir = join(dir, 'with space')
      mkdirSync(spacedDir)
      const spaced = join(spacedDir, 'shot.png')
      writeFileSync(spaced, PNG_BYTES)
      const url = pathToFileURL(spaced)
      expect(url.href).toContain('%20')

      expect(resolveDroppedImagePath(url.href, dir)).toBe(spaced)
      expect(resolveDroppedImagePath(`file://localhost${url.pathname}`, dir)).toBe(spaced)
      expect(resolveDroppedImagePath(`"${url.href}"`, dir)).toBe(spaced)
      expect(resolveDroppedImagePath(`file://remotehost${url.pathname}`, dir)).toBeUndefined()
      expect(resolveDroppedImagePath('file:///nonexistent/shot.png', dir)).toBeUndefined()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('expands a leading ~/ against the home directory', () => {
    const dir = scratch()
    const home = scratch('dsh-tui-home-')
    try {
      const pngPath = join(home, 'home-shot.png')
      writeFileSync(pngPath, PNG_BYTES)
      expect(resolveDroppedImagePath('~/home-shot.png', dir, { homeDir: home })).toBe(pngPath)
      expect(resolveDroppedImagePath("'~/home-shot.png'", dir, { homeDir: home })).toBe(pngPath)
      expect(resolveDroppedImagePath('~/missing.png', dir, { homeDir: home })).toBeUndefined()
    } finally {
      rmSync(dir, { recursive: true, force: true })
      rmSync(home, { recursive: true, force: true })
    }
  })

  it('rejects multi-line drops but tolerates one trailing newline', () => {
    const dir = scratch()
    try {
      const first = join(dir, 'one.png')
      const second = join(dir, 'two.png')
      writeFileSync(first, PNG_BYTES)
      writeFileSync(second, PNG_BYTES)
      expect(resolveDroppedImagePath(`${first}\n${second}`, dir)).toBeUndefined()
      expect(resolveDroppedImagePath(`${first}\r\n${second}`, dir)).toBeUndefined()
      expect(resolveDroppedImagePath(`${first}\n`, dir)).toBe(first)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
