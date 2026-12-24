import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { appRunnerRows, hasBridgeRow, hasSdkStartup, presetRegistryRowsWithoutPresets, sdkServerRows } from '../dsh/profile.js'
import { redactSecrets, urlHasCredentials } from '../core/redact.js'
import type { ConfigOverrides, DshRow, ResolvedTarget } from '../types.js'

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

function configLines(config: Record<string, unknown>, indent: string): string[] {
  return Object.entries(config).map(([key, value]) =>
    `${indent}${PLAIN_KEY.test(key) ? key : quote(key)}: ${scalar(value)}`)
}

export interface OverlayOptions {
  mode: OverlayMode
  /** Absolute path to the built bridge plugin (bridge mode only). */
  bridgePath?: string
  /** Per-row config overrides keyed by row id; only rows the profile has are applied. */
  configOverrides?: ConfigOverrides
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
  const requested = options.configOverrides ?? {}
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
        throw new Error(`config override ${id}.${key} must not embed credentials in a URL: pass them through the target environment instead`)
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
export function buildOverlayText(target: ResolvedTarget, rows: DshRow[], options: OverlayOptions): string {
  const lines: string[] = ['# dsh-tui overlay — generated per launch, do not edit.']
  const disabled: DshRow[] = [...appRunnerRows(rows), ...presetRegistryRowsWithoutPresets(rows)]
  if (options.mode === 'bridge') disabled.push(...sdkServerRows(rows))
  const { applied } = resolveConfigOverrides(rows, options)
  const pending = new Map(applied.map(entry => [entry.id, entry.config]))
  for (const row of disabled) {
    lines.push(`- id: ${quote(row.id)}`, '  disabled: true')
    const config = pending.get(row.id)
    if (config !== undefined) {
      // A row we disable anyway keeps its override in the same entry (one entry per id).
      lines.push('  config:', ...configLines(config, '    '))
      pending.delete(row.id)
    }
  }
  for (const entry of applied) {
    const config = pending.get(entry.id)
    if (config === undefined) continue
    pending.delete(entry.id)
    lines.push(`- id: ${quote(entry.id)}`, '  config:', ...configLines(config, '    '))
  }
  lines.push('', '- insert:')
  if (!hasSdkStartup(rows)) {
    lines.push(
      '    - id: sdk-app-startup',
      "      name: '@deepseek-ai/dsh-sdk-app'",
      '      config:',
      `        profile: ${quote(target.profile)}`,
    )
  }
  if (options.mode === 'bridge') {
    if (!hasBridgeRow(rows)) {
      if (options.bridgePath === undefined) throw new Error('bridge mode needs a bridge plugin path')
      lines.push(
        '    - id: dsh-tui-bridge',
        `      name: ${quote(`file://${options.bridgePath}`)}`,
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

export function writeOverlay(target: ResolvedTarget, rows: DshRow[], options: OverlayOptions): { path: string; dir: string; text: string } {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-tui-'))
  const text = buildOverlayText(target, rows, options)
  const path = join(dir, 'overlay.yml')
  writeFileSync(path, text, 'utf8')
  return { path, dir, text }
}
