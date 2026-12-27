/**
 * TUI-owned persistence in `~/.config/dsh-tui/config.toml` (`$XDG_CONFIG_HOME` respected).
 *
 * `config.toml` is primarily human-edited (`default`, `[targets.*]`, `[ui]`, `[themes.*]`).
 * This module owns the one key the TUI itself writes — `[ui] notify` — with strict
 * validation and a conservative text edit that preserves comments, ordering, targets and
 * custom themes (falling back to a full TOML rewrite only for an inline `ui = { … }`
 * table that cannot be edited line-wise). Like the preferences store, a read never
 * throws and a write is atomic and reports failures instead of throwing.
 */
import {
  chmodSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync,
} from 'node:fs'
import { dirname, join } from 'node:path'
import { parse as parseToml, stringify as stringifyToml } from 'smol-toml'
import { configPath } from '../config.js'
import {
  DEFAULT_NOTIFY_MODE, NOTIFY_MODES, isNotifyMode, parseNotifyMode, type NotifyMode,
} from '../core/notify.js'

export { DEFAULT_NOTIFY_MODE, NOTIFY_MODES, isNotifyMode, parseNotifyMode } from '../core/notify.js'
export type { NotifyMode } from '../core/notify.js'

/** Largest `config.toml` this loader reads (256 KiB, matching the theme loader). */
const MAX_CONFIG_BYTES = 256 * 1024
const DIR_MODE = 0o700
const FILE_MODE = 0o600

/** Monotonic counter so two saves in the same millisecond never collide on a temp name. */
let saveSequence = 0

export interface NotifyConfigResult {
  /** The validated `[ui] notify` mode (`auto` when missing or invalid). */
  notify: NotifyMode
  /** True when the file carried a `notify` key at all (valid or invalid). */
  configured: boolean
  /** Non-fatal read/parse/validation warnings (empty on a clean config). */
  warnings: string[]
}

export interface SaveNotifyResult {
  ok: boolean
  error?: string
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

interface RawNotify {
  present: boolean
  value: unknown
}

/** Read `notify` from `[ui]` first, then a top-level key, without validating yet. */
function readRawNotify(doc: unknown): RawNotify {
  if (!isRecord(doc)) return { present: false, value: undefined }
  if (isRecord(doc.ui) && Object.prototype.hasOwnProperty.call(doc.ui, 'notify')) {
    return { present: true, value: doc.ui.notify }
  }
  if (Object.prototype.hasOwnProperty.call(doc, 'notify')) {
    return { present: true, value: doc.notify }
  }
  return { present: false, value: undefined }
}

function invalidNotifyWarning(file: string, key: string, value: unknown): string {
  return `config ${file}: ${key}: must be one of ${NOTIFY_MODES.join(', ')} (got ${JSON.stringify(value)}) — falling back to auto`
}

/**
 * Read and validate the notification mode from `config.toml`.
 *
 * Never throws: a missing, unreadable, oversized or malformed file yields `auto` plus a
 * warning; an invalid `notify` value (wrong type, unknown string, typo) yields `auto` plus
 * a warning naming the key.
 */
export function loadNotifyConfig(env: NodeJS.ProcessEnv = process.env): NotifyConfigResult {
  const file = configPath(env)
  if (!existsSync(file)) return { notify: DEFAULT_NOTIFY_MODE, configured: false, warnings: [] }
  let raw: string
  try {
    if (statSync(file).size > MAX_CONFIG_BYTES) {
      return {
        notify: DEFAULT_NOTIFY_MODE,
        configured: false,
        warnings: [`config ${file}: larger than ${MAX_CONFIG_BYTES / 1024} KiB — notification settings ignored`],
      }
    }
    raw = readFileSync(file, 'utf8')
  } catch (error) {
    return {
      notify: DEFAULT_NOTIFY_MODE,
      configured: false,
      warnings: [`config ${file}: could not be read (${error instanceof Error ? error.message : String(error)}) — notification settings ignored`],
    }
  }
  let doc: unknown
  try {
    doc = parseToml(raw)
  } catch (error) {
    return {
      notify: DEFAULT_NOTIFY_MODE,
      configured: false,
      warnings: [`config ${file}: could not be parsed (${error instanceof Error ? error.message : String(error)}) — notification settings ignored`],
    }
  }
  if (!isRecord(doc)) {
    return {
      notify: DEFAULT_NOTIFY_MODE,
      configured: false,
      warnings: [`config ${file}: expected a TOML table — notification settings ignored`],
    }
  }
  const found = readRawNotify(doc)
  if (!found.present) return { notify: DEFAULT_NOTIFY_MODE, configured: false, warnings: [] }
  if (!isNotifyMode(found.value)) {
    const key = isRecord(doc.ui) && Object.prototype.hasOwnProperty.call(doc.ui, 'notify') ? 'ui.notify' : 'notify'
    return {
      notify: DEFAULT_NOTIFY_MODE,
      configured: true,
      warnings: [invalidNotifyWarning(file, key, found.value)],
    }
  }
  return { notify: found.value, configured: true, warnings: [] }
}

/** Convenience wrapper returning only the validated mode (`auto` on any failure). */
export function loadNotifyMode(env: NodeJS.ProcessEnv = process.env): NotifyMode {
  return loadNotifyConfig(env).notify
}

const KEY_LINE = /^[ \t]*(?:notify|"notify"|'notify')[ \t]*=/
const UI_HEADER_LINE = /^[ \t]*\[[ \t]*ui[ \t]*\][ \t]*(?:#.*)?$/
const ANY_HEADER_LINE = /^[ \t]*\[{1,2}[^\]\n]*\]{1,2}[ \t]*(?:#.*)?$/

/** Conservative line-wise edit of the normalized (LF) config text. Returns undefined when no safe edit fits. */
function editNotifyLines(source: string, mode: NotifyMode): string | undefined {
  const lines = source.split('\n')
  const uiHeader = lines.findIndex(line => UI_HEADER_LINE.test(line))
  if (uiHeader !== -1) {
    let sectionEnd = lines.length
    for (let index = uiHeader + 1; index < lines.length; index += 1) {
      if (ANY_HEADER_LINE.test(lines[index] ?? '')) { sectionEnd = index; break }
    }
    let keyLine = -1
    for (let index = uiHeader + 1; index < sectionEnd; index += 1) {
      if (KEY_LINE.test(lines[index] ?? '')) { keyLine = index; break }
    }
    const next = [...lines]
    if (keyLine !== -1) next[keyLine] = `notify = "${mode}"`
    else next.splice(uiHeader + 1, 0, `notify = "${mode}"`)
    return next.join('\n')
  }
  // No [ui] table: update a top-level `notify = ...` key when one exists, else append [ui].
  const firstHeader = lines.findIndex(line => ANY_HEADER_LINE.test(line))
  const topLimit = firstHeader === -1 ? lines.length : firstHeader
  let topKey = -1
  for (let index = 0; index < topLimit; index += 1) {
    if (KEY_LINE.test(lines[index] ?? '')) { topKey = index; break }
  }
  if (topKey !== -1) {
    const next = [...lines]
    next[topKey] = `notify = "${mode}"`
    return next.join('\n')
  }
  let base = source
  if (base.length > 0 && !base.endsWith('\n')) base += '\n'
  if (base.length > 0 && !base.endsWith('\n\n')) base += '\n'
  return `${base}[ui]\nnotify = "${mode}"\n`
}

/**
 * Return `body` with `[ui] notify` set to `mode`, preserving every other line/comment when
 * possible. Throws when `body` is not valid TOML or carries a non-table `ui` value.
 * An invalid mode is normalized to `auto` by the strict parser.
 */
export function updateConfigTomlNotify(body: string, mode: NotifyMode): string {
  const nextMode = parseNotifyMode(mode)
  let doc: unknown
  try {
    doc = parseToml(body)
  } catch (error) {
    throw new Error(`config could not be parsed: ${error instanceof Error ? error.message : String(error)}`)
  }
  if (!isRecord(doc)) throw new Error('config: expected a TOML table')
  if (doc.ui !== undefined && !isRecord(doc.ui)) throw new Error('config: "ui" must be a table')
  const newline = body.includes('\r\n') ? '\r\n' : '\n'
  const source = body.replace(/\r\n/g, '\n')
  const ensureVerified = (candidate: string): string => {
    const restored = newline === '\r\n' ? candidate.replace(/\n/g, '\r\n') : candidate
    const parsed = parseToml(restored) as unknown
    const effective = readRawNotify(parsed)
    if (!effective.present || effective.value !== nextMode) {
      throw new Error('config: notify update did not round-trip')
    }
    return restored
  }
  try {
    const edited = editNotifyLines(source, nextMode)
    if (edited !== undefined) return ensureVerified(edited)
  } catch {
    // Fall through to a full rewrite (e.g. an inline `ui = { … }` table).
  }
  const rewrite = { ...doc }
  const ui = isRecord(doc.ui) ? { ...doc.ui } : {}
  ui.notify = nextMode
  rewrite.ui = ui
  try {
    return ensureVerified(stringifyToml(rewrite))
  } catch (error) {
    throw new Error(`config: could not update notify (${error instanceof Error ? error.message : String(error)})`)
  }
}

/**
 * Persist `[ui] notify` into `config.toml` atomically. Never throws; returns
 * `{ ok: false, error }` when the existing file is unreadable/malformed or the write fails.
 */
export function saveNotifyMode(mode: NotifyMode, env: NodeJS.ProcessEnv = process.env): SaveNotifyResult {
  const file = configPath(env)
  const dir = dirname(file)
  let temp: string | undefined
  try {
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: DIR_MODE })
    let existing = ''
    if (existsSync(file)) existing = readFileSync(file, 'utf8')
    const updated = updateConfigTomlNotify(existing, mode)
    saveSequence += 1
    const next = join(dir, `.config.toml.${process.pid}.${Date.now()}.${saveSequence}.tmp`)
    temp = next
    writeFileSync(next, updated, { encoding: 'utf8', flag: 'wx', mode: FILE_MODE })
    renameSync(next, file)
    temp = undefined
    // `mode` only applies when a file is created; tighten one an older build left readable
    // (config.toml can carry target env secrets). Best effort.
    try {
      if ((statSync(file).mode & 0o077) !== 0) chmodSync(file, FILE_MODE)
    } catch { /* best effort */ }
    return { ok: true }
  } catch (error) {
    if (temp !== undefined) {
      try { unlinkSync(temp) } catch { /* best effort */ }
    }
    return { ok: false, error: error instanceof Error ? error.message : String(error) }
  }
}
