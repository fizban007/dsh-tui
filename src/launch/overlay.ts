import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { appRunnerRows, hasBridgeRow, hasSdkStartup, presetRegistryRowsWithoutPresets, sdkServerRows } from '../dsh/profile.js'
import type { DshRow, ResolvedTarget } from '../types.js'

export type OverlayMode = 'bridge' | 'stock'

function quote(value: string): string {
  return `'${value.replaceAll("'", "''")}'`
}

export interface OverlayOptions {
  mode: OverlayMode
  /** Absolute path to the built bridge plugin (bridge mode only). */
  bridgePath?: string
}

export interface OverlaySummary {
  disabled: string[]
  inserted: string[]
}

/** The rows an overlay disables and inserts, for diagnostics (`/status`, `/diag`, `probe`). */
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
  return {
    disabled: disabled.map(row => row.name.length > 0 ? `${row.id} (${row.name})` : row.id),
    inserted,
  }
}

/** The generated patch: disable app runners, add the SDK startup provider and our server/bridge row. */
export function buildOverlayText(target: ResolvedTarget, rows: DshRow[], options: OverlayOptions): string {
  const lines: string[] = ['# dsh-tui overlay — generated per launch, do not edit.']
  const disabled: DshRow[] = [...appRunnerRows(rows), ...presetRegistryRowsWithoutPresets(rows)]
  if (options.mode === 'bridge') disabled.push(...sdkServerRows(rows))
  for (const row of disabled) {
    lines.push(`- id: ${quote(row.id)}`, '  disabled: true')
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
