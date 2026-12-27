/**
 * Persistent TUI preferences (Wave 1A / 1B / v0.6.3).
 *
 * A small, strictly validated JSON file under the user's state directory: the
 * theme preference, reasoning-summary verbosity, mouse capture, expanded tool
 * output, the five layout knobs (`rail`, `timelineRail`, `banner`, `density`,
 * `footer`), opt-in per-turn timestamps (`timestamps`), the terminal notification
 * mode (`notify`), and the remembered server endpoints (saved servers plus the
 * last one selected). Like prompt history
 * (`src/state/history.ts`) this is a convenience, never a requirement: every
 * failure is reported instead of thrown, so a read-only or corrupt state path can
 * never stop the TUI from starting.
 *
 * `theme` is validated structurally — `auto`, or any id matching
 * {@link THEME_ID_PATTERN} — because a theme may be a built-in palette or a custom
 * `[themes.<name>]` entry from `config.toml`; the TUI resolves the id against the
 * live registry when it loads. The layout knobs are validated against their fixed
 * enums (mirrored from `src/ui/theme.ts` as local constants).
 *
 * The only imports from `src/ui/` and `src/core/` are type-only — no runtime
 * dependency, and therefore no import cycle.
 */
import {
  chmodSync, closeSync, constants as fsConstants, existsSync, fstatSync, mkdirSync, openSync, readSync, renameSync, statSync,
  unlinkSync, writeFileSync,
} from 'node:fs'
import { dirname, join } from 'node:path'
import type { NotifyMode } from '../core/notify.js'
import type { ThinkingMode } from '../core/session.js'
import type { BannerStyle, DensityStyle, FooterStyle, ThemeName, TimelineRailMode, TurnRailStyle } from '../ui/theme.js'
import { stateDir } from './paths.js'

/** Private directory mode for the preferences folder (owner only). */
const DIR_MODE = 0o700
/** Private file mode for the preferences file. */
const FILE_MODE = 0o600
/** Format version written next to the preferences; a later server may read it. */
const FORMAT_VERSION = 1
/** Hard cap on the bytes a preferences file may hold; larger files are rejected unread. */
export const MAX_PREFERENCES_BYTES = 1024 * 1024

/**
 * Flags for a bounded, non-blocking preferences read: read-only, never follow a symlink at
 * the final path component, and never block when the path is a FIFO. A platform without a
 * flag leaves it out.
 */
const PREFERENCES_OPEN_FLAGS = fsConstants.O_RDONLY
  | (fsConstants.O_NONBLOCK ?? 0)
  | (fsConstants.O_NOFOLLOW ?? 0)

type PreferencesReadResult =
  | { ok: true; bytes: Buffer }
  | { ok: false; code: 'missing' | 'not-regular' | 'too-large' | 'symlink' | 'unreadable'; error: string }

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Read a preferences file through one bounded, non-blocking descriptor.
 *
 * The path is opened with {@link PREFERENCES_OPEN_FLAGS} and `fstat`-ed on that same
 * descriptor: symlinks (ELOOP under `O_NOFOLLOW`), FIFOs (opened without a writer thanks to
 * `O_NONBLOCK`), directories, sockets and devices are rejected without blocking, and the
 * size check plus chunked read stop at one byte past {@link MAX_PREFERENCES_BYTES} so a
 * giant file cannot exhaust memory or hang startup. The descriptor is always closed.
 */
function readPreferencesFileBounded(file: string): PreferencesReadResult {
  let fd: number
  try {
    fd = openSync(file, PREFERENCES_OPEN_FLAGS)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code
    if (code === 'ENOENT' || code === 'ENOTDIR') return { ok: false, code: 'missing', error: errorText(error) }
    if (code === 'ELOOP') return { ok: false, code: 'symlink', error: `preferences file is a symlink: ${errorText(error)}` }
    return { ok: false, code: 'unreadable', error: errorText(error) }
  }
  try {
    const stat = fstatSync(fd)
    if (!stat.isFile()) {
      const kind = stat.isDirectory()
        ? 'directory'
        : stat.isFIFO()
          ? 'FIFO'
          : stat.isSymbolicLink()
            ? 'symlink'
            : stat.isSocket()
              ? 'socket'
              : 'special file'
      return { ok: false, code: stat.isSymbolicLink() ? 'symlink' : 'not-regular', error: `preferences file is a ${kind}, not a regular file` }
    }
    if (!Number.isFinite(stat.size) || stat.size > MAX_PREFERENCES_BYTES) {
      return { ok: false, code: 'too-large', error: `preferences file is too large (${stat.size} bytes; limit ${MAX_PREFERENCES_BYTES})` }
    }
    const chunks: Buffer[] = []
    let total = 0
    const chunkBytes = 64 * 1024
    while (total <= MAX_PREFERENCES_BYTES) {
      const limit = Math.min(chunkBytes, MAX_PREFERENCES_BYTES + 1 - total)
      const buffer = Buffer.allocUnsafe(limit)
      let bytesRead = 0
      try {
        bytesRead = readSync(fd, buffer, 0, limit, null)
      } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code === 'EINTR') continue
        return { ok: false, code: 'unreadable', error: errorText(error) }
      }
      if (bytesRead <= 0) break
      total += bytesRead
      if (total > MAX_PREFERENCES_BYTES) {
        return { ok: false, code: 'too-large', error: `preferences file is too large (over ${MAX_PREFERENCES_BYTES} bytes)` }
      }
      chunks.push(bytesRead === buffer.length ? buffer : buffer.subarray(0, bytesRead))
    }
    return { ok: true, bytes: Buffer.concat(chunks, total) }
  } catch (error) {
    return { ok: false, code: 'unreadable', error: errorText(error) }
  } finally {
    try {
      closeSync(fd)
    } catch { /* closing an already-closed descriptor is harmless */ }
  }
}

/**
 * The shape a stored theme id must have: a letter or digit followed by up to 63 of
 * `[A-Za-z0-9_-]`. It accepts every built-in palette id and any custom
 * `[themes.<name>]` id from `config.toml`, and rejects paths, whitespace, quotes
 * and anything over 64 characters — checked structurally, without importing the
 * theme registry.
 */
const THEME_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/i

/**
 * The theme preference: follow the terminal (`auto`), pin a built-in palette, or name
 * a custom theme from `config.toml`. Any other string reaching the TUI is resolved
 * against the live registry by the caller (an unknown id falls back to `auto`).
 */
export type ThemePreference = 'auto' | ThemeName | (string & {})

/** One endpoint the user saved from the server picker (`name` is an optional label). */
export interface SavedServer {
  url: string
  name?: string
}

/** The endpoint (and model) in use last time, so a fresh session can re-select it. */
export interface LastServerSelection {
  url: string
  name?: string
  model?: string
}

export interface TuiPreferences {
  theme?: ThemePreference
  thinking?: ThinkingMode
  mouse?: boolean
  expanded?: boolean
  /** Turn-rail geometry: the FreeHand threaded spine or a spineless layout. */
  rail?: TurnRailStyle
  /** Whether the right-edge timeline rail is drawn when the terminal has room. */
  timelineRail?: TimelineRailMode
  /** Startup banner size (`full` wordmark, one-line `compact`, or `hidden`). */
  banner?: BannerStyle
  /** Transcript density (`comfortable` keeps spacer rows, `compact` omits them). */
  density?: DensityStyle
  /** Footer chrome (`full` telemetry or `minimal`). */
  footer?: FooterStyle
  /** Render a compact local HH:MM label on each user turn (default off). */
  timestamps?: boolean
  /** Terminal notification mode (`auto`, `off`, `bel`, `osc9` or `osc777`). */
  notify?: NotifyMode
  servers?: SavedServer[]
  lastServer?: LastServerSelection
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

/** Preference fields this version writes; each is validated before it reaches disk. */
const FIELD_KEYS = [
  'theme', 'thinking', 'mouse', 'expanded', 'rail', 'timelineRail', 'banner', 'density', 'footer', 'timestamps', 'notify', 'servers', 'lastServer',
] as const

/** Keys this version owns; anything else in the file is preserved verbatim on save. */
const KNOWN_KEYS = ['version', ...FIELD_KEYS] as const

/** Monotonic counter so two saves in the same millisecond never collide on a temp name. */
let saveSequence = 0

export function preferencesPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(stateDir(env), 'preferences.json')
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * A stored endpoint URL, or `undefined` when the value is not a usable http(s)
 * endpoint. Embedded credentials are rejected: preferences.json is a plain file
 * a profile-agnostic module writes, and a token must never end up in it (or be
 * echoed back by an error).
 */
function cleanEndpointUrl(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined
  const trimmed = raw.trim().replace(/\/+$/, '')
  if (trimmed.length === 0) return undefined
  let url: URL
  try {
    url = new URL(trimmed)
  } catch {
    return undefined
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return undefined
  if (url.username.length > 0 || url.password.length > 0) return undefined
  if (url.hostname.length === 0) return undefined
  return trimmed
}

/** A trimmed optional label (`name`, `model`); an empty or non-string value is dropped. */
function cleanLabel(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined
  const trimmed = raw.trim()
  return trimmed.length === 0 ? undefined : trimmed
}

/** Saved endpoints: only credential-free http(s) entries, deduplicated by URL. */
function normalizeServers(raw: unknown): SavedServer[] | undefined {
  if (!Array.isArray(raw)) return undefined
  const servers: SavedServer[] = []
  const byUrl = new Map<string, SavedServer>()
  for (const entry of raw) {
    if (!isPlainObject(entry)) continue
    const url = cleanEndpointUrl(entry.url)
    if (url === undefined) continue
    const name = cleanLabel(entry.name)
    const existing = byUrl.get(url)
    if (existing !== undefined) {
      // First entry wins; a later duplicate may still supply a missing label.
      if (existing.name === undefined && name !== undefined) existing.name = name
      continue
    }
    const saved: SavedServer = name === undefined ? { url } : { url, name }
    byUrl.set(url, saved)
    servers.push(saved)
  }
  return servers.length === 0 ? undefined : servers
}

/** The last selected endpoint: a credential-free http(s) URL with optional labels. */
function normalizeLastServer(raw: unknown): LastServerSelection | undefined {
  if (!isPlainObject(raw)) return undefined
  const url = cleanEndpointUrl(raw.url)
  if (url === undefined) return undefined
  const last: LastServerSelection = { url }
  const name = cleanLabel(raw.name)
  if (name !== undefined) last.name = name
  const model = cleanLabel(raw.model)
  if (model !== undefined) last.model = model
  return last
}

/** Every allowed value of each layout knob, mirroring `src/ui/theme.ts` (no runtime import). */
const RAIL_VALUES: readonly TurnRailStyle[] = ['freehand', 'spineless']
const TIMELINE_RAIL_VALUES: readonly TimelineRailMode[] = ['auto', 'off']
const BANNER_VALUES: readonly BannerStyle[] = ['full', 'compact', 'hidden']
const DENSITY_VALUES: readonly DensityStyle[] = ['comfortable', 'compact']
const FOOTER_VALUES: readonly FooterStyle[] = ['full', 'minimal']
const NOTIFY_VALUES: readonly NotifyMode[] = ['auto', 'off', 'bel', 'osc9', 'osc777']

/** The allowed enum value `raw` names, or `undefined` when it is absent or anything else. */
function oneOf<T extends string>(raw: unknown, allowed: readonly T[]): T | undefined {
  if (typeof raw !== 'string') return undefined
  return (allowed as readonly string[]).includes(raw) ? (raw as T) : undefined
}

/**
 * A stored theme preference, or `undefined` when it is unusable: `auto`, or any id
 * matching {@link THEME_ID_PATTERN} (a built-in palette id or a custom theme id).
 * Surrounding whitespace is trimmed; the value is not resolved against a registry
 * here — an id naming a since-deleted custom theme is still stored and falls back
 * when the TUI resolves it.
 */
function cleanThemePreference(raw: unknown): ThemePreference | undefined {
  if (typeof raw !== 'string') return undefined
  const trimmed = raw.trim()
  if (trimmed.length === 0) return undefined
  if (trimmed === 'auto') return 'auto'
  return THEME_ID_PATTERN.test(trimmed) ? trimmed : undefined
}

/** Keep only the known fields whose values are valid; ignore everything else. */
function normalizePreferences(input: Record<string, unknown>): TuiPreferences {
  const prefs: TuiPreferences = {}
  const theme = cleanThemePreference(input.theme)
  if (theme !== undefined) prefs.theme = theme
  const thinking = input.thinking
  if (thinking === 'titles' || thinking === 'full' || thinking === 'off') prefs.thinking = thinking
  if (typeof input.mouse === 'boolean') prefs.mouse = input.mouse
  if (typeof input.expanded === 'boolean') prefs.expanded = input.expanded
  const rail = oneOf(input.rail, RAIL_VALUES)
  if (rail !== undefined) prefs.rail = rail
  const timelineRail = oneOf(input.timelineRail, TIMELINE_RAIL_VALUES)
  if (timelineRail !== undefined) prefs.timelineRail = timelineRail
  const banner = oneOf(input.banner, BANNER_VALUES)
  if (banner !== undefined) prefs.banner = banner
  const density = oneOf(input.density, DENSITY_VALUES)
  if (density !== undefined) prefs.density = density
  const footer = oneOf(input.footer, FOOTER_VALUES)
  if (footer !== undefined) prefs.footer = footer
  if (typeof input.timestamps === 'boolean') prefs.timestamps = input.timestamps
  const notify = oneOf(input.notify, NOTIFY_VALUES)
  if (notify !== undefined) prefs.notify = notify
  const servers = normalizeServers(input.servers)
  if (servers !== undefined) prefs.servers = servers
  const lastServer = normalizeLastServer(input.lastServer)
  if (lastServer !== undefined) prefs.lastServer = lastServer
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
    const read = readPreferencesFileBounded(file)
    if (!read.ok) return read.code === 'missing' ? { prefs: {} } : { prefs: {}, corrupt: true }
    let parsed: unknown
    try {
      parsed = JSON.parse(read.bytes.toString('utf8'))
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
    const read = readPreferencesFileBounded(file)
    if (read.ok) existing = read.bytes
    else if (read.code !== 'missing') return { ok: false, error: read.error }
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
    for (const key of FIELD_KEYS) {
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

/**
 * Merge a patch into the preferences already on disk and save the result. Never
 * throws. Callers change one or two fields (`servers`, `lastServer`, a `/theme`
 * toggle) without having to carry the rest, so an update can never wipe a field
 * another feature owns.
 */
export function updatePreferences(patch: Partial<TuiPreferences>, env: NodeJS.ProcessEnv = process.env): SavePreferencesResult {
  const { prefs } = loadPreferences(env)
  const merged: TuiPreferences = { ...prefs }
  const target = merged as Record<string, unknown>
  for (const [key, value] of Object.entries(patch ?? {})) {
    // An explicit `undefined` means "leave it as stored", never "erase it".
    if (value === undefined) continue
    target[key] = value
  }
  return savePreferences(merged, env)
}
