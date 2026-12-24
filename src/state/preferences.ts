/**
 * Persistent TUI preferences (Wave 1A).
 *
 * A small, strictly validated JSON file under the user's state directory: the
 * theme preference, reasoning-summary verbosity, mouse capture and expanded tool
 * output. Like prompt history (`src/state/history.ts`) this is a convenience,
 * never a requirement: every failure is reported instead of thrown, so a
 * read-only or corrupt state path can never stop the TUI from starting.
 *
 * The only imports are type-only (`ThinkingMode`, `ThemeName`) — no runtime
 * dependency on `src/ui/` or `src/core/`, and therefore no import cycle.
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import type { ThinkingMode } from '../core/session.js'
import type { ThemeName } from '../ui/theme.js'

/** Private directory mode for the preferences folder (owner only). */
const DIR_MODE = 0o700
/** Private file mode for the preferences file. */
const FILE_MODE = 0o600
/** Format version written next to the preferences; a later server may read it. */
const FORMAT_VERSION = 1

/** The theme preference: follow the terminal (`auto`) or pin a palette. */
export type ThemePreference = 'auto' | ThemeName

export interface TuiPreferences {
  theme?: ThemePreference
  thinking?: ThinkingMode
  mouse?: boolean
  expanded?: boolean
}

export interface LoadedPreferences {
  prefs: TuiPreferences
  /** True when the file existed but could not be read or parsed as a preferences object. */
  corrupt?: boolean
}

export interface SavePreferencesResult {
  ok: boolean
  error?: string
}

/** Keys this version owns; anything else in the file is preserved verbatim on save. */
const KNOWN_KEYS = ['version', 'theme', 'thinking', 'mouse', 'expanded'] as const

/** Monotonic counter so two saves in the same millisecond never collide on a temp name. */
let saveSequence = 0

export function preferencesPath(env: NodeJS.ProcessEnv = process.env): string {
  const base = env.XDG_STATE_HOME ?? join(env.HOME ?? homedir(), '.local', 'state')
  return join(base, 'dsh-tui', 'preferences.json')
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** Keep only the known fields whose values are valid; ignore everything else. */
function normalizePreferences(input: Record<string, unknown>): TuiPreferences {
  const prefs: TuiPreferences = {}
  const theme = input.theme
  if (theme === 'auto' || theme === 'dark' || theme === 'light') prefs.theme = theme
  const thinking = input.thinking
  if (thinking === 'titles' || thinking === 'full' || thinking === 'off') prefs.thinking = thinking
  if (typeof input.mouse === 'boolean') prefs.mouse = input.mouse
  if (typeof input.expanded === 'boolean') prefs.expanded = input.expanded
  return prefs
}

/**
 * Read the user's preferences. Never throws: a missing file yields `{}`, and an
 * unreadable, malformed or non-object file yields `{ prefs: {}, corrupt: true }`
 * so the caller knows the file will be backed up before it is rewritten.
 */
export function loadPreferences(env: NodeJS.ProcessEnv = process.env): LoadedPreferences {
  try {
    const file = preferencesPath(env)
    if (!existsSync(file)) return { prefs: {} }
    const raw = readFileSync(file, 'utf8')
    let parsed: unknown
    try {
      parsed = JSON.parse(raw)
    } catch {
      return { prefs: {}, corrupt: true }
    }
    if (!isPlainObject(parsed)) return { prefs: {}, corrupt: true }
    return { prefs: normalizePreferences(parsed) }
  } catch {
    return { prefs: {}, corrupt: true }
  }
}

/** `preferences.json.corrupt-<iso-safe>`: a timestamp safe on every filesystem. */
function corruptBackupPath(file: string): string {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  return `${file}.corrupt-${stamp}`
}

/**
 * Copy a corrupt file's original bytes aside before the rewrite. Returns the
 * backup path, or throws when the backup could not be written (`wx` will not
 * clobber an existing backup; a same-millisecond second backup gets a counter).
 */
function backupCorrupt(file: string, bytes: Buffer): string {
  const base = corruptBackupPath(file)
  for (let attempt = 0; attempt < 16; attempt += 1) {
    const candidate = attempt === 0 ? base : `${base}.${attempt}`
    try {
      writeFileSync(candidate, bytes, { flag: 'wx', mode: FILE_MODE })
      try {
        if ((statSync(candidate).mode & 0o077) !== 0) chmodSync(candidate, FILE_MODE)
      } catch { /* best effort */ }
      return candidate
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== 'EEXIST') throw error
    }
  }
  throw new Error(`could not find a free backup name for ${file}`)
}

/**
 * Write the user's preferences. Never throws.
 *
 * The write is atomic (temp file in the same directory, then rename), the file
 * is `0600` inside a `0700` directory, unknown top-level keys from an existing
 * valid file are preserved for forward compatibility, and a corrupt file's
 * original bytes are backed up first — if that backup fails the save is
 * abandoned without clobbering the file.
 */
export function savePreferences(prefs: TuiPreferences, env: NodeJS.ProcessEnv = process.env): SavePreferencesResult {
  const file = preferencesPath(env)
  const dir = dirname(file)
  let temp: string | undefined
  try {
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: DIR_MODE })

    // Preserve unrecognized keys from a valid existing file; back up anything else.
    let preserved: Record<string, unknown> = {}
    let existing: Buffer | undefined
    try {
      existing = existsSync(file) ? readFileSync(file) : undefined
    } catch (error) {
      // Unreadable file: we can neither preserve keys nor back it up, so refuse.
      return { ok: false, error: error instanceof Error ? error.message : String(error) }
    }
    if (existing !== undefined) {
      let parsed: unknown
      let valid = true
      try {
        parsed = JSON.parse(existing.toString('utf8'))
      } catch {
        valid = false
      }
      if (valid && isPlainObject(parsed)) {
        for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
          if (!(KNOWN_KEYS as readonly string[]).includes(key)) preserved[key] = value
        }
      } else {
        try {
          backupCorrupt(file, existing)
        } catch (error) {
          return { ok: false, error: error instanceof Error ? error.message : String(error) }
        }
      }
    }

    const payload: Record<string, unknown> = { version: FORMAT_VERSION, ...preserved }
    const clean = normalizePreferences(prefs as Record<string, unknown>)
    for (const key of ['theme', 'thinking', 'mouse', 'expanded'] as const) {
      const value = clean[key]
      if (value !== undefined) payload[key] = value
    }

    saveSequence += 1
    const next = join(dir, `.preferences.${process.pid}.${Date.now()}.${saveSequence}.tmp`)
    temp = next
    writeFileSync(next, JSON.stringify(payload, null, 2) + '\n', { encoding: 'utf8', flag: 'wx', mode: FILE_MODE })
    renameSync(next, file)
    temp = undefined
    // `mode` only applies when a file is created, so tighten an existing file that
    // an older build may have left world-readable; best effort.
    try {
      if ((statSync(file).mode & 0o077) !== 0) chmodSync(file, FILE_MODE)
    } catch { /* best effort */ }
    return { ok: true }
  } catch (error) {
    if (temp !== undefined) {
      try {
        unlinkSync(temp)
      } catch { /* best effort */ }
    }
    return { ok: false, error: error instanceof Error ? error.message : String(error) }
  }
}
