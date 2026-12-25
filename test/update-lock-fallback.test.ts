import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

/**
 * Filesystems without hard links (vfat, exFAT, SMB shares, a few FUSE mounts) answer
 * `link(2)` with `EPERM`/`ENOTSUP`/`EXDEV`/`ENOSYS`. The update lock installs itself by
 * hard-linking a fully written temp file into place, so that failure has to fall back to an
 * exclusive `O_EXCL` create rather than failing every update on such a checkout.
 *
 * The failure cannot be produced on a normal Linux/macOS temp dir, so `node:fs`'s `linkSync`
 * is wrapped here to fail for the update lock paths only — everything else (including the
 * real `open`, `write`, `read`, `unlink`) is the genuine implementation.
 */
const linkFailure = vi.hoisted(() => ({ code: undefined as string | undefined, calls: 0 }))

vi.mock('node:fs', async importOriginal => {
  const actual = await importOriginal<typeof import('node:fs')>()
  return {
    ...actual,
    linkSync: (existingPath: Parameters<typeof actual.linkSync>[0], newPath: Parameters<typeof actual.linkSync>[1]) => {
      linkFailure.calls += 1
      const target = String(newPath)
      if (linkFailure.code !== undefined && target.includes('dsh-tui-update.lock')) {
        const error = Object.assign(new Error(`${linkFailure.code}: simulated link failure, link '${String(existingPath)}' -> '${target}'`), {
          code: linkFailure.code,
          syscall: 'link',
        })
        throw error
      }
      return actual.linkSync(existingPath, newPath)
    },
  }
})

const { acquireUpdateLock, releaseUpdateLock } = await import('../src/commands/update.js')

const LOCK_NAME = 'dsh-tui-update.lock'
const dirs: string[] = []

function temp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  dirs.push(dir)
  return dir
}

afterEach(() => {
  linkFailure.code = undefined
  linkFailure.calls = 0
  vi.restoreAllMocks()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('update lock: hard-link fallback on filesystems without links (L3)', () => {
  const LOCK_CONTENT = new RegExp(`^${process.pid}\\n[0-9a-f]{8}-[0-9a-f-]{27}\\n$`)

  for (const code of ['EPERM', 'ENOTSUP', 'EXDEV', 'ENOSYS']) {
    it(`falls back to an exclusive create when linkSync answers ${code}`, () => {
      linkFailure.code = code
      const gitDir = temp(`dsh-tui-lock-${code}-`)
      const path = join(gitDir, LOCK_NAME)
      const first = acquireUpdateLock(gitDir)
      expect(first.ok).toBe(true)
      if (!first.ok) return
      // `link` was really attempted (and failed) before the fallback ran.
      expect(linkFailure.calls).toBeGreaterThan(0)
      // The lock holds the same `<pid>\n<token>\n` bytes, with 0600 permissions, and the
      // temp file the failed link left behind is cleaned up.
      expect(readFileSync(path, 'utf8')).toMatch(LOCK_CONTENT)
      expect(statSync(path).mode & 0o777).toBe(0o600)
      expect(readdirSync(gitDir)).toEqual([LOCK_NAME])
      // The fallback is still exclusive: a second acquire is refused by pid rather than
      // overwriting the first run's bytes.
      const second = acquireUpdateLock(gitDir)
      expect(second.ok).toBe(false)
      if (!second.ok) {
        expect(second.error).toBe(`Another update (PID ${process.pid}) holds ${path}; if stale after PID reuse, remove ${path}`)
      }
      // Release is content-matched as usual and removes the lock.
      releaseUpdateLock(first)
      expect(existsSync(path)).toBe(false)
    })
  }

  it('still breaks a stale lock through the fallback create', () => {
    linkFailure.code = 'EPERM'
    const gitDir = temp('dsh-tui-lock-fallback-stale-')
    const path = join(gitDir, LOCK_NAME)
    // A dead pid on line 1: the lock is stale, and both the `.break` helper and the new lock
    // are installed through the fallback path.
    const dead = execFileSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], { encoding: 'utf8' }).trim()
    writeFileSync(path, `${dead}\nlegacy-stale\n`)
    const lock = acquireUpdateLock(gitDir)
    expect(lock.ok).toBe(true)
    expect(readFileSync(path, 'utf8')).toMatch(LOCK_CONTENT)
    expect(readdirSync(gitDir)).toEqual([LOCK_NAME])
  })
})
