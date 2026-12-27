import { execFileSync, spawnSync } from 'node:child_process'
import {
  chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, symlinkSync, writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { MAX_PREFERENCES_BYTES, loadPreferences, preferencesPath, savePreferences, updatePreferences } from '../src/state/preferences.js'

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

  it('ignores an empty or relative XDG_STATE_HOME and falls back to ~/.local/state', () => {
    const { home } = fakeEnv()
    for (const xdg of ['', '   ', 'relative/state']) {
      expect(preferencesPath({ HOME: home, XDG_STATE_HOME: xdg } as NodeJS.ProcessEnv))
        .toBe(join(home, '.local', 'state', 'dsh-tui', 'preferences.json'))
    }
  })

  it('reads a missing file as empty preferences and never as corrupt', () => {
    const { env } = fakeEnv()
    expect(loadPreferences(env)).toEqual({ prefs: {} })
  })

  it('round-trips every known field and preserves unknown top-level keys', () => {
    const { home, env } = fakeEnv()
    const file = preferencesPath(env)
    mkdirSync(join(home, 'state', 'dsh-tui'), { recursive: true })
    writeFileSync(file, JSON.stringify({ version: 1, theme: 'dark', futureWave: { id: 'a' }, futureFlag: true }), 'utf8')
    expect(savePreferences({ theme: 'light', thinking: 'full', mouse: false, expanded: true }, env)).toEqual({ ok: true })
    const stored = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>
    expect(stored).toEqual({
      version: 1,
      futureWave: { id: 'a' },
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
    // A theme id is validated structurally (any `[A-Za-z0-9_-]` id up to 64 chars), so
    // whitespace, punctuation and an over-long id are what fail here.
    writeFileSync(preferencesPath(env), JSON.stringify({
      theme: 'bad theme!', thinking: 'summary', mouse: 'yes', expanded: 1, extra: 'kept',
    }), 'utf8')
    expect(loadPreferences(env)).toEqual({ prefs: {} })
    // A mix: the valid theme survives, the invalid thinking does not.
    writeFileSync(preferencesPath(env), JSON.stringify({ theme: 'auto', thinking: 'loud' }), 'utf8')
    expect(loadPreferences(env)).toEqual({ prefs: { theme: 'auto' } })
  })

  it('accepts built-in and custom theme ids structurally and rejects malformed ones', () => {
    const { home, env } = fakeEnv()
    mkdirSync(join(home, 'state', 'dsh-tui'), { recursive: true })
    const longest = 'a'.repeat(64)
    const accept: Array<[unknown, string]> = [
      ['auto', 'auto'],
      ['dark', 'dark'],
      ['light', 'light'],
      ['my-tokyo', 'my-tokyo'],
      ['Solarized_Dark2', 'Solarized_Dark2'],
      ['x', 'x'],
      [longest, longest],
      // Surrounding whitespace is trimmed before the shape is checked.
      ['  my-tokyo  ', 'my-tokyo'],
    ]
    for (const [stored, expected] of accept) {
      writeFileSync(preferencesPath(env), JSON.stringify({ theme: stored }), 'utf8')
      expect(loadPreferences(env), JSON.stringify(stored)).toEqual({ prefs: { theme: expected } })
    }
    const reject: unknown[] = ['', '   ', 'bad theme', '-leading', 'under_score!', 'a/b', 'a'.repeat(65), 12, null, ['dark']]
    for (const stored of reject) {
      writeFileSync(preferencesPath(env), JSON.stringify({ theme: stored }), 'utf8')
      expect(loadPreferences(env), JSON.stringify(stored)).toEqual({ prefs: {} })
    }
  })

  it('round-trips the five layout knobs beside a custom theme id with a private atomic write', () => {
    process.umask(0o022)
    const { home, env } = fakeEnv()
    const prefs = {
      theme: 'my-tokyo',
      rail: 'spineless',
      timelineRail: 'off',
      banner: 'compact',
      density: 'compact',
      footer: 'minimal',
    } as const
    expect(savePreferences(prefs, env)).toEqual({ ok: true })
    const file = preferencesPath(env)
    expect(statSync(join(home, 'state', 'dsh-tui')).mode & 0o777).toBe(0o700)
    expect(statSync(file).mode & 0o777).toBe(0o600)
    expect(readdirSync(join(home, 'state', 'dsh-tui'))).toEqual(['preferences.json'])
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ version: 1, ...prefs })
    expect(loadPreferences(env)).toEqual({ prefs })
  })

  it('drops invalid layout knob values and keeps the valid siblings', () => {
    const { home, env } = fakeEnv()
    mkdirSync(join(home, 'state', 'dsh-tui'), { recursive: true })
    writeFileSync(preferencesPath(env), JSON.stringify({
      rail: 'spidery',
      timelineRail: 'always',
      banner: 'huge',
      density: 'dense',
      footer: 'tiny',
      theme: 'tokyo-night',
    }), 'utf8')
    expect(loadPreferences(env)).toEqual({ prefs: { theme: 'tokyo-night' } })
    // Only the invalid knobs are dropped; each valid one survives on its own.
    writeFileSync(preferencesPath(env), JSON.stringify({
      rail: 'spineless',
      timelineRail: 'bogus',
      banner: 'hidden',
      density: 1,
      footer: 'full',
    }), 'utf8')
    expect(loadPreferences(env)).toEqual({ prefs: { rail: 'spineless', banner: 'hidden', footer: 'full' } })
    // Non-string knob values are ignored rather than fatal.
    writeFileSync(preferencesPath(env), JSON.stringify({ rail: null, banner: ['full'], density: {} }), 'utf8')
    expect(loadPreferences(env)).toEqual({ prefs: {} })
  })

  it('round-trips the opt-in timestamps boolean and drops non-boolean values', () => {
    const { home, env } = fakeEnv()
    expect(savePreferences({ timestamps: true }, env)).toEqual({ ok: true })
    expect(loadPreferences(env)).toEqual({ prefs: { timestamps: true } })
    // Partial patches preserve other stored preferences and only touch timestamps.
    expect(updatePreferences({ theme: 'dark' }, env)).toEqual({ ok: true })
    expect(updatePreferences({ timestamps: false }, env)).toEqual({ ok: true })
    expect(loadPreferences(env)).toEqual({ prefs: { theme: 'dark', timestamps: false } })
    expect(updatePreferences({ timestamps: true }, env)).toEqual({ ok: true })
    expect(loadPreferences(env).prefs.timestamps).toBe(true)

    mkdirSync(join(home, 'state', 'dsh-tui'), { recursive: true })
    for (const bad of ['yes', 1, null, [], {}]) {
      writeFileSync(preferencesPath(env), JSON.stringify({ timestamps: bad, theme: 'light' }), 'utf8')
      expect(loadPreferences(env), JSON.stringify(bad)).toEqual({ prefs: { theme: 'light' } })
    }
  })

  it('updatePreferences merges one layout knob without wiping the others or unknown keys', () => {
    const { home, env } = fakeEnv()
    mkdirSync(join(home, 'state', 'dsh-tui'), { recursive: true })
    writeFileSync(preferencesPath(env), JSON.stringify({ version: 1, futureWave: 'kept' }), 'utf8')
    expect(updatePreferences({ rail: 'spineless', banner: 'compact', theme: 'custom-theme' }, env)).toEqual({ ok: true })
    expect(updatePreferences({ density: 'compact', footer: 'minimal' }, env)).toEqual({ ok: true })
    // A patch value that is not an allowed enum is normalised away on save (never written
    // verbatim); the other knobs the patch carried still land.
    expect(updatePreferences({ rail: 'not-a-rail' as never, timelineRail: 'off' }, env)).toEqual({ ok: true })
    const stored = JSON.parse(readFileSync(preferencesPath(env), 'utf8')) as Record<string, unknown>
    expect(stored).toEqual({
      version: 1,
      futureWave: 'kept',
      theme: 'custom-theme',
      timelineRail: 'off',
      banner: 'compact',
      density: 'compact',
      footer: 'minimal',
    })
    expect('rail' in stored).toBe(false)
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

  it('keeps valid saved servers, rejects credentials and non-http URLs, and dedupes by url', () => {
    const { home, env } = fakeEnv()
    mkdirSync(join(home, 'state', 'dsh-tui'), { recursive: true })
    writeFileSync(preferencesPath(env), JSON.stringify({
      servers: [
        { url: '  http://127.0.0.1:8001/  ', name: '  local  ' },
        { url: 'https://flar.example:8443/api' },
        { url: 'http://user:secret@flar.example:8001', name: 'creds' },
        { url: 'ftp://flar.example', name: 'ftp' },
        { url: 'not a url' },
        'http://string-only',
        { url: 'http://127.0.0.1:8001', name: 'duplicate' },
        { url: 'http://127.0.0.1:8002', name: '   ' },
        { url: 'file:///etc/passwd' },
      ],
    }), 'utf8')
    expect(loadPreferences(env)).toEqual({
      prefs: {
        servers: [
          { url: 'http://127.0.0.1:8001', name: 'local' },
          { url: 'https://flar.example:8443/api' },
          { url: 'http://127.0.0.1:8002' },
        ],
      },
    })
  })

  it('drops servers entirely when nothing in the list is usable', () => {
    const { home, env } = fakeEnv()
    mkdirSync(join(home, 'state', 'dsh-tui'), { recursive: true })
    writeFileSync(preferencesPath(env), JSON.stringify({
      servers: [{ url: 'http://a:b@host:1' }, { nope: true }],
      lastServer: { url: 'ws://host:1' },
      theme: 'dark',
    }), 'utf8')
    expect(loadPreferences(env)).toEqual({ prefs: { theme: 'dark' } })
    // A non-array `servers` and a non-object `lastServer` are ignored, not fatal.
    writeFileSync(preferencesPath(env), JSON.stringify({ servers: { url: 'http://x:1' }, lastServer: 'http://x:1' }), 'utf8')
    expect(loadPreferences(env)).toEqual({ prefs: {} })
  })

  it('normalizes the last server selection and rejects credentials there too', () => {
    const { home, env } = fakeEnv()
    mkdirSync(join(home, 'state', 'dsh-tui'), { recursive: true })
    writeFileSync(preferencesPath(env), JSON.stringify({
      lastServer: { url: ' http://127.0.0.1:8001/ ', name: '  gateway ', model: ' flare-1m ' },
    }), 'utf8')
    expect(loadPreferences(env)).toEqual({
      prefs: { lastServer: { url: 'http://127.0.0.1:8001', name: 'gateway', model: 'flare-1m' } },
    })
    writeFileSync(preferencesPath(env), JSON.stringify({
      lastServer: { url: 'http://token@127.0.0.1:8001', name: 'gateway', model: 'flare-1m' },
    }), 'utf8')
    expect(loadPreferences(env)).toEqual({ prefs: {} })
  })

  it('round-trips servers and the last server through the file', () => {
    const { env } = fakeEnv()
    const prefs = {
      theme: 'dark' as const,
      servers: [{ url: 'http://127.0.0.1:8001', name: 'local' }, { url: 'https://flar.example' }],
      lastServer: { url: 'http://127.0.0.1:8001', name: 'local', model: 'flare-1m' },
    }
    expect(savePreferences(prefs, env)).toEqual({ ok: true })
    const stored = JSON.parse(readFileSync(preferencesPath(env), 'utf8')) as Record<string, unknown>
    expect(stored).toEqual({ version: 1, ...prefs })
    expect(loadPreferences(env)).toEqual({ prefs })
  })

  it('updatePreferences merges with the stored file instead of replacing it', () => {
    const { env } = fakeEnv()
    expect(updatePreferences({ theme: 'dark', thinking: 'full', mouse: false, expanded: true }, env)).toEqual({ ok: true })
    // Updating servers never wipes the other fields.
    expect(updatePreferences({ servers: [{ url: 'http://127.0.0.1:8001', name: 'local' }] }, env)).toEqual({ ok: true })
    expect(loadPreferences(env)).toEqual({
      prefs: {
        theme: 'dark',
        thinking: 'full',
        mouse: false,
        expanded: true,
        servers: [{ url: 'http://127.0.0.1:8001', name: 'local' }],
      },
    })
    // ... and a later theme/thinking toggle never wipes the saved servers.
    expect(updatePreferences({ theme: 'light' }, env)).toEqual({ ok: true })
    expect(updatePreferences({ lastServer: { url: 'http://127.0.0.1:8001', name: 'local', model: 'flare-1m' } }, env)).toEqual({ ok: true })
    expect(loadPreferences(env)).toEqual({
      prefs: {
        theme: 'light',
        thinking: 'full',
        mouse: false,
        expanded: true,
        servers: [{ url: 'http://127.0.0.1:8001', name: 'local' }],
        lastServer: { url: 'http://127.0.0.1:8001', name: 'local', model: 'flare-1m' },
      },
    })
    // An explicit undefined patch value leaves the stored field alone.
    expect(updatePreferences({ theme: undefined, expanded: false }, env)).toEqual({ ok: true })
    expect(loadPreferences(env).prefs.theme).toBe('light')
    expect(loadPreferences(env).prefs.expanded).toBe(false)
  })

  it('updatePreferences reports a write failure instead of throwing and validates its patch', () => {
    const { home } = fakeEnv()
    const notADir = join(home, 'state-is-a-file')
    writeFileSync(notADir, 'not a directory', 'utf8')
    const env = { HOME: home, XDG_STATE_HOME: notADir } as NodeJS.ProcessEnv
    const failed = updatePreferences({ servers: [{ url: 'http://127.0.0.1:8001' }] }, env)
    expect(failed.ok).toBe(false)
    expect(failed.error?.length ?? 0).toBeGreaterThan(0)

    const good = fakeEnv()
    expect(updatePreferences({ servers: [{ url: 'http://u:p@host:1' }], theme: 'light' }, good.env)).toEqual({ ok: true })
    // The credential-bearing entry is dropped before it ever reaches disk.
    expect(loadPreferences(good.env)).toEqual({ prefs: { theme: 'light' } })
  })

  it('rejects a symlinked preferences file without following or overwriting its target', () => {
    const { home, env } = fakeEnv()
    const dir = join(home, 'state', 'dsh-tui')
    mkdirSync(dir, { recursive: true })
    const target = join(home, 'elsewhere.json')
    const original = JSON.stringify({ theme: 'dark' })
    writeFileSync(target, original, 'utf8')
    const file = preferencesPath(env)
    symlinkSync(target, file)

    // `O_NOFOLLOW` rejects the link (ELOOP): the target's preferences are never read.
    expect(loadPreferences(env)).toEqual({ prefs: {}, corrupt: true })
    const saved = savePreferences({ theme: 'light' }, env)
    expect(saved.ok).toBe(false)
    expect(readFileSync(target, 'utf8')).toBe(original)
    expect(lstatSync(file).isSymbolicLink()).toBe(true)
    expect(backupFiles(home)).toEqual([])
  })

  it('rejects a preferences file larger than 1 MiB without reading or clobbering it', () => {
    const { home, env } = fakeEnv()
    const dir = join(home, 'state', 'dsh-tui')
    mkdirSync(dir, { recursive: true })
    const file = preferencesPath(env)
    const prefix = '{"theme":"dark","pad":"'
    const suffix = '"}'
    const oversized = `${prefix}${'x'.repeat(MAX_PREFERENCES_BYTES - prefix.length - suffix.length + 1)}${suffix}`
    expect(Buffer.byteLength(oversized)).toBe(MAX_PREFERENCES_BYTES + 1)
    writeFileSync(file, oversized, 'utf8')

    expect(loadPreferences(env)).toEqual({ prefs: {}, corrupt: true })
    const saved = savePreferences({ theme: 'light' }, env)
    expect(saved.ok).toBe(false)
    expect(saved.error).toMatch(/too large/i)
    expect(readFileSync(file, 'utf8')).toBe(oversized)
    expect(backupFiles(home)).toEqual([])

    // The cap itself is inclusive: a valid file of exactly 1 MiB still loads.
    const exact = `${prefix}${'x'.repeat(MAX_PREFERENCES_BYTES - prefix.length - suffix.length)}${suffix}`
    expect(Buffer.byteLength(exact)).toBe(MAX_PREFERENCES_BYTES)
    writeFileSync(file, exact, 'utf8')
    expect(loadPreferences(env)).toEqual({ prefs: { theme: 'dark' } })
  })

  it('rejects a FIFO preferences path without blocking (POSIX)', () => {
    const hasMkfifo = process.platform !== 'win32'
      && spawnSync('sh', ['-c', 'command -v mkfifo'], { stdio: 'ignore' }).status === 0
    if (!hasMkfifo) return
    const { home, env } = fakeEnv()
    const dir = join(home, 'state', 'dsh-tui')
    mkdirSync(dir, { recursive: true })
    const file = preferencesPath(env)
    execFileSync('mkfifo', [file])

    // Opening a writer-less FIFO with O_NONBLOCK returns immediately; `fstat` then rejects
    // it as a non-regular file before any read can block.
    const loadStarted = Date.now()
    expect(loadPreferences(env)).toEqual({ prefs: {}, corrupt: true })
    expect(Date.now() - loadStarted).toBeLessThan(1000)

    const saveStarted = Date.now()
    const saved = savePreferences({ theme: 'light' }, env)
    expect(saved.ok).toBe(false)
    expect(saved.error).toMatch(/not a regular file|FIFO/i)
    expect(Date.now() - saveStarted).toBeLessThan(1000)
    expect(statSync(file).isFIFO()).toBe(true)
    expect(backupFiles(home)).toEqual([])
  })
})
