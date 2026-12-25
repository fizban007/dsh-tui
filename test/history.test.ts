import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { appendHistory, historyPath, loadHistory } from '../src/state/history.js'

const previousUmask = process.umask(0o022)

afterEach(() => {
  process.umask(previousUmask)
})

describe('input history', () => {
  it('round-trips entries per target and skips blanks', () => {
    const home = mkdtempSync(join(tmpdir(), 'dsh-tui-history-'))
    const env = { HOME: home, XDG_STATE_HOME: join(home, 'state') } as NodeJS.ProcessEnv
    expect(loadHistory('flare', 200, env)).toEqual([])
    expect(appendHistory('first prompt', 'flare', env)).toEqual({ ok: true })
    expect(appendHistory('   ', 'flare', env)).toEqual({ ok: true })
    expect(appendHistory('second prompt', 'freehand', env)).toEqual({ ok: true })
    expect(loadHistory('flare', 200, env)).toEqual(['first prompt'])
    expect(loadHistory('freehand', 200, env)).toEqual(['second prompt'])
    expect(historyPath('flare', env)).toContain('history-flare.jsonl')
  })

  it('falls back to ~/.local/state when XDG_STATE_HOME is empty or relative', () => {
    const home = mkdtempSync(join(tmpdir(), 'dsh-tui-history-'))
    for (const xdg of ['', 'relative/state']) {
      expect(historyPath('flare', { HOME: home, XDG_STATE_HOME: xdg } as NodeJS.ProcessEnv))
        .toBe(join(home, '.local', 'state', 'dsh-tui', 'history-flare.jsonl'))
    }
  })

  it('creates a private directory and file under umask 022', () => {
    process.umask(0o022)
    const home = mkdtempSync(join(tmpdir(), 'dsh-tui-history-'))
    const env = { HOME: home, XDG_STATE_HOME: join(home, 'state') } as NodeJS.ProcessEnv
    expect(appendHistory('secret plan', 'flare', env).ok).toBe(true)
    const file = historyPath('flare', env)
    const dir = join(home, 'state', 'dsh-tui')
    expect(statSync(dir).mode & 0o777).toBe(0o700)
    expect(statSync(file).mode & 0o777).toBe(0o600)
  })

  it('tightens a history file an older build left world-readable', () => {
    process.umask(0o022)
    const home = mkdtempSync(join(tmpdir(), 'dsh-tui-history-'))
    const env = { HOME: home, XDG_STATE_HOME: join(home, 'state') } as NodeJS.ProcessEnv
    const file = historyPath('flare', env)
    expect(appendHistory('first', 'flare', env).ok).toBe(true)
    chmodSync(file, 0o644)
    expect(statSync(file).mode & 0o777).toBe(0o644)
    expect(appendHistory('second', 'flare', env).ok).toBe(true)
    expect(statSync(file).mode & 0o777).toBe(0o600)
    expect(loadHistory('flare', 200, env)).toEqual(['first', 'second'])
  })

  it('reports a write failure instead of throwing, and reads nothing back', () => {
    const home = mkdtempSync(join(tmpdir(), 'dsh-tui-history-'))
    // XDG_STATE_HOME pointing at a regular file: `dsh-tui/` cannot be created (ENOTDIR).
    const notADir = join(home, 'state-is-a-file')
    writeFileSync(notADir, 'not a directory', 'utf8')
    const env = { HOME: home, XDG_STATE_HOME: notADir } as NodeJS.ProcessEnv
    const result = appendHistory('prompt', 'flare', env)
    expect(result.ok).toBe(false)
    expect(typeof result.error).toBe('string')
    expect(result.error?.length ?? 0).toBeGreaterThan(0)
    expect(existsSync(join(notADir, 'dsh-tui'))).toBe(false)
    expect(loadHistory('flare', 200, env)).toEqual([])
  })

  it('reads an unreadable history file as empty rather than crashing', () => {
    const home = mkdtempSync(join(tmpdir(), 'dsh-tui-history-'))
    const env = { HOME: home, XDG_STATE_HOME: join(home, 'state') } as NodeJS.ProcessEnv
    expect(appendHistory('prompt', 'flare', env).ok).toBe(true)
    // A directory where the history file should be: reading throws EISDIR and
    // appending throws EISDIR, and neither may escape as an exception.
    const file = historyPath('flare', env)
    rmSync(file, { force: true })
    mkdirSync(file)
    expect(loadHistory('flare', 200, env)).toEqual([])
    expect(appendHistory('another', 'flare', env).ok).toBe(false)
  })
})
