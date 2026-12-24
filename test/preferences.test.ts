import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { loadPreferences, preferencesPath, savePreferences } from '../src/state/preferences.js'

const previousUmask = process.umask(0o022)

afterEach(() => {
  process.umask(previousUmask)
})

function fakeEnv(): { home: string; env: NodeJS.ProcessEnv } {
  const home = mkdtempSync(join(tmpdir(), 'dsh-tui-preferences-'))
  return { home, env: { HOME: home, XDG_STATE_HOME: join(home, 'state') } as NodeJS.ProcessEnv }
}

function backupFiles(home: string): string[] {
  const dir = join(home, 'state', 'dsh-tui')
  if (!existsSync(dir)) return []
  return readdirSync(dir).filter(name => name.includes('.corrupt-'))
}

describe('preferences file', () => {
  it('resolves the path under XDG_STATE_HOME with a HOME fallback', () => {
    const { home, env } = fakeEnv()
    expect(preferencesPath(env)).toBe(join(home, 'state', 'dsh-tui', 'preferences.json'))
    expect(preferencesPath({ HOME: home } as NodeJS.ProcessEnv)).toBe(join(home, '.local', 'state', 'dsh-tui', 'preferences.json'))
  })

  it('reads a missing file as empty preferences and never as corrupt', () => {
    const { env } = fakeEnv()
    expect(loadPreferences(env)).toEqual({ prefs: {} })
  })

  it('round-trips every known field and preserves unknown top-level keys', () => {
    const { home, env } = fakeEnv()
    const file = preferencesPath(env)
    mkdirSync(join(home, 'state', 'dsh-tui'), { recursive: true })
    writeFileSync(file, JSON.stringify({ version: 1, theme: 'dark', servers: [{ id: 'a' }], futureFlag: true }), 'utf8')
    expect(savePreferences({ theme: 'light', thinking: 'full', mouse: false, expanded: true }, env)).toEqual({ ok: true })
    const stored = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>
    expect(stored).toEqual({
      version: 1,
      servers: [{ id: 'a' }],
      futureFlag: true,
      theme: 'light',
      thinking: 'full',
      mouse: false,
      expanded: true,
    })
    expect(loadPreferences(env)).toEqual({ prefs: { theme: 'light', thinking: 'full', mouse: false, expanded: true } })
  })

  it('drops invalid field values but keeps the valid ones', () => {
    const { home, env } = fakeEnv()
    const dir = join(home, 'state', 'dsh-tui')
    mkdirSync(dir, { recursive: true })
    writeFileSync(preferencesPath(env), JSON.stringify({
      theme: 'neon', thinking: 'summary', mouse: 'yes', expanded: 1, extra: 'kept',
    }), 'utf8')
    expect(loadPreferences(env)).toEqual({ prefs: {} })
    // A mix: the valid theme survives, the invalid thinking does not.
    writeFileSync(preferencesPath(env), JSON.stringify({ theme: 'auto', thinking: 'loud' }), 'utf8')
    expect(loadPreferences(env)).toEqual({ prefs: { theme: 'auto' } })
  })

  it('writes atomically with a private directory and file under umask 022', () => {
    process.umask(0o022)
    const { home, env } = fakeEnv()
    expect(savePreferences({ theme: 'dark' }, env)).toEqual({ ok: true })
    const file = preferencesPath(env)
    expect(statSync(join(home, 'state', 'dsh-tui')).mode & 0o777).toBe(0o700)
    expect(statSync(file).mode & 0o777).toBe(0o600)
    // No temp file is left behind by the atomic write.
    expect(readdirSync(join(home, 'state', 'dsh-tui'))).toEqual(['preferences.json'])
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ version: 1, theme: 'dark' })
  })

  it('tightens a preferences file an older build left world-readable', () => {
    process.umask(0o022)
    const { env } = fakeEnv()
    expect(savePreferences({ theme: 'dark' }, env).ok).toBe(true)
    const file = preferencesPath(env)
    chmodSync(file, 0o644)
    expect(savePreferences({ theme: 'light' }, env).ok).toBe(true)
    expect(statSync(file).mode & 0o777).toBe(0o600)
    expect(loadPreferences(env)).toEqual({ prefs: { theme: 'light' } })
  })

  it('backed up corrupt JSON and recovers with a fresh valid file', () => {
    const { home, env } = fakeEnv()
    const dir = join(home, 'state', 'dsh-tui')
    mkdirSync(dir, { recursive: true })
    const file = preferencesPath(env)
    const original = '{"theme": "dark", this is not json'
    writeFileSync(file, original, 'utf8')
    expect(loadPreferences(env)).toEqual({ prefs: {}, corrupt: true })
    expect(savePreferences({ theme: 'light' }, env)).toEqual({ ok: true })
    const backups = backupFiles(home)
    expect(backups).toHaveLength(1)
    const backup = join(dir, backups[0] as string)
    expect(backups[0]).toMatch(/^preferences\.json\.corrupt-[0-9TZ-]+$/)
    expect(readFileSync(backup, 'utf8')).toBe(original)
    expect(statSync(backup).mode & 0o777).toBe(0o600)
    expect(loadPreferences(env)).toEqual({ prefs: { theme: 'light' } })
  })

  it('treats a non-object JSON file as corrupt and backs it up too', () => {
    const { home, env } = fakeEnv()
    mkdirSync(join(home, 'state', 'dsh-tui'), { recursive: true })
    writeFileSync(preferencesPath(env), '[1, 2, 3]', 'utf8')
    expect(loadPreferences(env)).toEqual({ prefs: {}, corrupt: true })
    expect(savePreferences({ mouse: true }, env)).toEqual({ ok: true })
    expect(backupFiles(home)).toHaveLength(1)
    expect(loadPreferences(env)).toEqual({ prefs: { mouse: true } })
  })

  it('reports a write failure instead of throwing, and never clobbers', () => {
    const { home } = fakeEnv()
    // XDG_STATE_HOME pointing at a regular file: `dsh-tui/` cannot be created (ENOTDIR).
    const notADir = join(home, 'state-is-a-file')
    writeFileSync(notADir, 'not a directory', 'utf8')
    const env = { HOME: home, XDG_STATE_HOME: notADir } as NodeJS.ProcessEnv
    const result = savePreferences({ theme: 'dark' }, env)
    expect(result.ok).toBe(false)
    expect(result.error?.length ?? 0).toBeGreaterThan(0)
    expect(existsSync(join(notADir, 'dsh-tui'))).toBe(false)
    expect(loadPreferences(env)).toEqual({ prefs: {} })
  })

  it('refuses to overwrite an unreadable preferences path without pretending it saved', () => {
    const { home, env } = fakeEnv()
    const file = preferencesPath(env)
    // A directory where the file should be: reading it throws EISDIR, so the save
    // must report failure and leave the path untouched (no backup can be made).
    mkdirSync(file, { recursive: true })
    const result = savePreferences({ theme: 'dark' }, env)
    expect(result.ok).toBe(false)
    expect(existsSync(file) && statSync(file).isDirectory()).toBe(true)
    expect(backupFiles(home)).toEqual([])
  })
})
