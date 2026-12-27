import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { appRunnerRows, hasBridgeRow, hasSdkStartup, presetRegistryRowsWithoutPresets, sdkServerRows } from '../dsh/profile.js'
import { redactSecrets, urlHasCredentials } from '../core/redact.js'
import type { ConfigOverrides, DshRow, ResolvedProfile } from '../types.js'

export type OverlayMode = 'bridge' | 'stock'

function quote(value: string): string {
  return `'${value.replaceAll("'", "''")}'`
}

const PLAIN_KEY = /^[A-Za-z_][A-Za-z0-9_]*$/

/** A YAML scalar for a config value: strings quoted, numbers and booleans bare. */
function scalar(value: unknown): string {
  if (typeof value === 'string') return quote(value)
  if (typeof value === 'boolean') return value ? 'true' : 'false'
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  if (value === null) return 'null'
  return quote(JSON.stringify(value) ?? String(value))
}

function unquote(value: string): string {
  const trimmed = value.trim()
  if ((trimmed.startsWith("'") && trimmed.endsWith("'")) || (trimmed.startsWith('"') && trimmed.endsWith('"'))) {
    return trimmed.slice(1, -1).replaceAll("''", "'")
  }
  return trimmed
}

interface RawConfigEntry {
  key: string
  /** The entry's lines with the block's base indent stripped (key line first). */
  lines: string[]
}

/** Drop the blank lines that trail an entry: only blanks *inside* a value are kept. */
function trimTrailingBlank(entries: readonly RawConfigEntry[]): void {
  const last = entries[entries.length - 1]
  if (last === undefined) return
  while (last.lines.length > 0 && (last.lines[last.lines.length - 1] ?? '').length === 0) last.lines.pop()
}

/**
 * Split a dumped config block into per-key entries, keeping nested maps/lists and
 * typed scalars verbatim (only the base indent is stripped). Entries start at the
 * block's first-line indent; anything deeper belongs to the entry above it.
 *
 * Blank lines are kept when they sit *inside* an entry (a block scalar such as `|` may
 * contain them and they are part of the value); leading blanks before the first entry and
 * the blanks that separate entries are dropped, so joining the block does not gain rows.
 */
function rawConfigEntries(block: readonly string[] | undefined): RawConfigEntry[] {
  const entries: RawConfigEntry[] = []
  let base: number | undefined
  for (const line of block ?? []) {
    if (line.trim().length === 0) {
      const last = entries[entries.length - 1]
      if (last !== undefined) last.lines.push('')
      continue
    }
    const indent = /^ */.exec(line)?.[0].length ?? 0
    base ??= indent
    if (indent === base) {
      const match = /^ *([^:]+):(.*)$/.exec(line)
      if (match !== null) {
        trimTrailingBlank(entries)
        entries.push({ key: unquote(match[1] ?? ''), lines: [line.slice(base)] })
        continue
      }
    }
    const last = entries[entries.length - 1]
    if (last !== undefined) last.lines.push(line.slice(base))
  }
  trimTrailingBlank(entries)
  return entries
}

/**
 * The complete config for an overridden row: the row's own config from the profile
 * dump, verbatim (nested maps, lists, booleans and `!!js` values intact), with the
 * override's keys replaced and any new keys appended. A dsh row patch replaces the
 * whole config — emitting only the changed keys would silently drop the rest
 * (`--url` would drop `catalog: flare`, `--no-agents-md` would drop
 * `progressUpdates: false`). An override value of `undefined` removes the key.
 */
/** One overridden config key as YAML lines: scalars inline, a list of scalars as a block sequence. */
function overrideEntryLines(key: string, value: unknown, indent: string): string[] {
  const name = PLAIN_KEY.test(key) ? key : quote(key)
  if (Array.isArray(value)) {
    const items = value.filter(item => item !== undefined)
    if (items.length === 0) return [`${indent}${name}: []`]
    if (items.every(item => typeof item === 'string' || typeof item === 'boolean' || (typeof item === 'number' && Number.isFinite(item)))) {
      return [`${indent}${name}:`, ...items.map(item => `${indent}  - ${scalar(item)}`)]
    }
  }
  return [`${indent}${name}: ${scalar(value)}`]
}

function mergedConfigLines(row: DshRow | undefined, override: Record<string, unknown>, indent: string): string[] {
  const pending = new Map(Object.entries(override))
  const out: string[] = []
  for (const entry of rawConfigEntries(row?.configBlock)) {
    if (!pending.has(entry.key)) {
      // A blank line inside a block scalar stays blank (no indentation of its own).
      for (const line of entry.lines) out.push(line.length === 0 ? '' : `${indent}${line}`)
      continue
    }
    const value = pending.get(entry.key)
    pending.delete(entry.key)
    if (value === undefined) continue
    out.push(...overrideEntryLines(entry.key, value, indent))
  }
  for (const [key, value] of pending) {
    if (value === undefined) continue
    out.push(...overrideEntryLines(key, value, indent))
  }
  return out
}

export interface OverlayOptions {
  mode: OverlayMode
  /** Absolute path to the built bridge plugin (bridge mode only). */
  bridgePath?: string
  /** Per-row config overrides keyed by row id; only rows the profile has are applied. */
  configOverrides?: ConfigOverrides
  /**
   * Extra writable roots from repeatable `--add-dir <dir>` flags, merged into the
   * `sandbox-policy` row's `additionalWritableRoots` (see {@link resolveConfigOverrides}).
   */
  additionalWritableRoots?: readonly string[]
}

/** The row that owns the sandbox's writable roots (`@deepseek-ai/dsh-sandbox-policy`). */
export const SANDBOX_POLICY_ROW_ID = 'sandbox-policy'
/** The policy config key holding the granted directories. */
const WRITABLE_ROOTS_KEY = 'additionalWritableRoots'

/**
 * The writable roots a row's own dumped config already names, as plain strings.
 *
 * A profile (or an earlier `--patch`) may list `additionalWritableRoots` as a block sequence
 * or a flow sequence; those literals are merged with `--add-dir` so neither set is lost. A
 * `!!js` expression (the headless profile passes `ctx.headlessStartup.additionalWritableRoots`,
 * which only reflects `dsh --add-dir` flags that `dst` never passes) is not statically
 * mergeable and contributes no literals — the override replaces it with the explicit list.
 */
function existingWritableRoots(row: DshRow | undefined): string[] {
  const entry = rawConfigEntries(row?.configBlock).find(candidate => candidate.key === WRITABLE_ROOTS_KEY)
  if (entry === undefined) return []
  const first = entry.lines[0] ?? ''
  const rest = first.slice(first.indexOf(':') + 1).trim()
  if (rest.length > 0) {
    if (!(rest.startsWith('[') && rest.endsWith(']'))) return []
    const inner = rest.slice(1, -1).trim()
    if (inner.length === 0) return []
    return inner.split(',').map(item => unquote(item.trim())).filter(item => item.length > 0)
  }
  const roots: string[] = []
  for (const line of entry.lines.slice(1)) {
    const match = /^\s*-\s+(.*)$/.exec(line)
    if (match === null) continue
    const raw = (match[1] ?? '').trim()
    if (raw.length === 0 || raw.startsWith('!!js')) continue
    const value = unquote(raw)
    if (value.length > 0) roots.push(value)
  }
  return roots
}

/**
 * Fold `additionalWritableRoots` overrides (and `--add-dir` grants) into the sandbox-policy
 * row's config, merged with the row's own literal roots.
 *
 * A profile that does not mount the `sandbox-policy` row cannot honour the grant, so the
 * override is refused rather than silently dropped (the generic row-missing path would only
 * report it as ignored). An inline `additionalWritableRoots` override that is not an array of
 * strings is refused for the same reason: it must not corrupt the row's config.
 */
function withWritableRoots(rows: DshRow[], options: OverlayOptions): ConfigOverrides | undefined {
  const requested: ConfigOverrides = { ...(options.configOverrides ?? {}) }
  const extra = options.additionalWritableRoots ?? []
  const sandboxRequested = requested[SANDBOX_POLICY_ROW_ID]
  const inlineRoots = sandboxRequested?.[WRITABLE_ROOTS_KEY]
  const hasInline = inlineRoots !== undefined
  if (extra.length === 0 && !hasInline) return options.configOverrides
  if (hasInline && (!Array.isArray(inlineRoots) || !inlineRoots.every(item => typeof item === 'string' && item.length > 0))) {
    throw new Error(`config override ${SANDBOX_POLICY_ROW_ID}.${WRITABLE_ROOTS_KEY} must be an array of directory paths`)
  }
  const subject = extra.length > 0 ? '--add-dir' : `${SANDBOX_POLICY_ROW_ID}.${WRITABLE_ROOTS_KEY}`
  // A disabled row is not mounted: the config patch carries no `disabled: false`, so the
  // grant would be reported as applied while the sandbox ignores it (kahawai audit M3).
  // Matching `appRunnerRows` / `hasSdkStartup` in `src/dsh/profile.ts`, only an enabled
  // row can honour the grant.
  const row = rows.find(candidate => candidate.id === SANDBOX_POLICY_ROW_ID && !candidate.disabled)
  if (row === undefined) {
    const disabled = rows.some(candidate => candidate.id === SANDBOX_POLICY_ROW_ID && candidate.disabled)
    throw new Error(disabled
      ? `${subject} needs the ${SANDBOX_POLICY_ROW_ID} row, and the profile has it disabled`
      : `${subject} needs the ${SANDBOX_POLICY_ROW_ID} row in this profile, and the profile does not mount it`)
  }
  const roots: string[] = []
  for (const value of [...existingWritableRoots(row), ...(hasInline ? inlineRoots as string[] : []), ...extra]) {
    if (typeof value !== 'string' || value.length === 0) continue
    if (!roots.includes(value)) roots.push(value)
  }
  requested[SANDBOX_POLICY_ROW_ID] = { ...(sandboxRequested ?? {}), [WRITABLE_ROOTS_KEY]: roots }
  return requested
}

export interface OverlaySummary {
  disabled: string[]
  inserted: string[]
  /** Rows whose config the overlay overrides, as `id (key=value, …)`. */
  overridden: string[]
  /** Requested override row ids the profile does not have (nothing was written for them). */
  ignoredOverrides: string[]
}

export interface ResolvedConfigOverride {
  id: string
  config: Record<string, unknown>
}

/**
 * Split the requested config overrides into the ones the profile can serve (the row
 * id exists in its composed rows) and the ids it does not have. Overriding a row a
 * profile never mounted would write a stray entry into the patch, so those are
 * dropped and reported instead.
 */
export function resolveConfigOverrides(rows: DshRow[], options: OverlayOptions): { applied: ResolvedConfigOverride[]; ignored: string[] } {
  const requested = withWritableRoots(rows, options) ?? {}
  const ids = new Set(rows.map(row => row.id))
  const applied: ResolvedConfigOverride[] = []
  const ignored: string[] = []
  for (const id of Object.keys(requested).sort()) {
    const config = requested[id] ?? {}
    if (Object.keys(config).length === 0) continue
    // The override lands in a temporary overlay file and in the `/diag` + `probe`
    // summary, so a password embedded in an endpoint URL has to go via the env.
    for (const [key, value] of Object.entries(config)) {
      if (typeof value === 'string' && urlHasCredentials(value)) {
        throw new Error(`config override ${id}.${key} must not embed credentials in a URL: pass them through the profile environment instead`)
      }
    }
    if (!ids.has(id)) {
      ignored.push(id)
      continue
    }
    applied.push({ id, config })
  }
  return { applied, ignored }
}

/** The rows an overlay disables, inserts and overrides, for diagnostics (`/status`, `/diag`, `probe`). */
export function summarizeOverlay(rows: DshRow[], options: OverlayOptions): OverlaySummary {
  const disabled: DshRow[] = [...appRunnerRows(rows), ...presetRegistryRowsWithoutPresets(rows)]
  if (options.mode === 'bridge') disabled.push(...sdkServerRows(rows))
  const inserted: string[] = []
  if (!hasSdkStartup(rows)) inserted.push('sdk-app-startup')
  if (options.mode === 'bridge') {
    if (!hasBridgeRow(rows)) inserted.push('dsh-tui-bridge')
  } else {
    inserted.push('sdk-jsonrpc-server')
  }
  const { applied, ignored } = resolveConfigOverrides(rows, options)
  return {
    disabled: disabled.map(row => row.name.length > 0 ? `${row.id} (${row.name})` : row.id),
    inserted,
    // Printed by `/diag` and `probe`, so values are scrubbed of token shapes.
    overridden: applied.map(entry => `${entry.id} (${Object.entries(entry.config).map(([key, value]) => `${key}=${redactSecrets(String(value), [])}`).join(', ')})`),
    ignoredOverrides: ignored,
  }
}

/**
 * The generated patch: disable app runners, apply row config overrides, add the SDK
 * startup provider and our server/bridge row. This patch is passed last, so its
 * entries win over the profile and over user-configured `--patch` files.
 */
export function buildOverlayText(profile: ResolvedProfile, rows: DshRow[], options: OverlayOptions): string {
  const lines: string[] = ['# dsh-tui overlay — generated per launch, do not edit.']
  const disabled: DshRow[] = [...appRunnerRows(rows), ...presetRegistryRowsWithoutPresets(rows)]
  if (options.mode === 'bridge') disabled.push(...sdkServerRows(rows))
  const { applied } = resolveConfigOverrides(rows, options)
  const pending = new Map(applied.map(entry => [entry.id, entry.config]))
  const rowById = new Map(rows.map(row => [row.id, row]))
  for (const row of disabled) {
    lines.push(`- id: ${quote(row.id)}`, '  disabled: true')
    const config = pending.get(row.id)
    if (config !== undefined) {
      // A row we disable anyway keeps its override in the same entry (one entry per id).
      lines.push('  config:', ...mergedConfigLines(row, config, '    '))
      pending.delete(row.id)
    }
  }
  for (const entry of applied) {
    const config = pending.get(entry.id)
    if (config === undefined) continue
    pending.delete(entry.id)
    lines.push(`- id: ${quote(entry.id)}`, '  config:', ...mergedConfigLines(rowById.get(entry.id), config, '    '))
  }
  lines.push('', '- insert:')
  if (!hasSdkStartup(rows)) {
    lines.push(
      '    - id: sdk-app-startup',
      "      name: '@deepseek-ai/dsh-sdk-app'",
      '      config:',
      `        profile: ${quote(profile.dshProfile)}`,
    )
  }
  if (options.mode === 'bridge') {
    if (!hasBridgeRow(rows)) {
      if (options.bridgePath === undefined) throw new Error('bridge mode needs a bridge plugin path')
      lines.push(
        '    - id: dsh-tui-bridge',
        // `pathToFileURL` percent-encodes the path (`#` -> `%23`, spaces -> `%20`), so a
        // checkout under such a directory still loads instead of truncating at the `#`.
        `      name: ${quote(pathToFileURL(options.bridgePath).href)}`,
        '      inject: [sdkAppStartup, loader]',
        '      config:',
        '        startupWaitMs: 0',
      )
    }
  } else {
    lines.push(
      '    - id: sdk-jsonrpc-server',
      "      name: '@deepseek-ai/dsh-sdk-jsonrpc-server'",
      '      inject: [sdkAppStartup, loader]',
      '      config:',
      '        startupWaitMs: 0',
    )
  }
  return lines.join('\n') + '\n'
}

export function writeOverlay(profile: ResolvedProfile, rows: DshRow[], options: OverlayOptions): { path: string; dir: string; text: string } {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-tui-'))
  const text = buildOverlayText(profile, rows, options)
  const path = join(dir, 'overlay.yml')
  writeFileSync(path, text, 'utf8')
  return { path, dir, text }
}
