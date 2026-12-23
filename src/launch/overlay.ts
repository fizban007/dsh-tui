import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { appRunnerRows, hasBridgeRow, hasSdkStartup, presetRegistryRowsWithoutPresets, sdkServerRows } from '../dsh/profile.js'
import type { DshRow, ResolvedTarget } from '../types.js'

export type OverlayMode = 'bridge' | 'stock'

function quote(value: string): string {
  return `'${value.replaceAll("'", "''")}'`
}

export const PROGRESS_PRESET_ID = 'dsh-tui-progress'

export interface OverlayOptions {
  mode: OverlayMode
  /** Absolute path to the built bridge plugin (bridge mode only). */
  bridgePath?: string
  /** Absolute path to the built progress preset plugin; installs the custom preset on preset-less profiles. */
  progressPath?: string
}

function hasEnabledProfilePresets(rows: DshRow[]): boolean {
  return rows.some(row => !row.disabled && row.name === '@deepseek-ai/dsh-agent-preset')
}

export interface OverlaySummary {
  disabled: string[]
  inserted: string[]
}

/** The rows an overlay disables and inserts, for diagnostics (`/status`, `/diag`, `probe`). */
export function summarizeOverlay(rows: DshRow[], options: OverlayOptions): OverlaySummary {
  const installPreset = options.progressPath !== undefined && !hasEnabledProfilePresets(rows)
  const disabled: DshRow[] = [...appRunnerRows(rows), ...(installPreset ? [] : presetRegistryRowsWithoutPresets(rows))]
  if (options.mode === 'bridge') disabled.push(...sdkServerRows(rows))
  const inserted: string[] = []
  if (installPreset) {
    if (!rows.some(row => row.name === '@deepseek-ai/dsh-agent-preset-registry' || row.id === 'agent-preset-registry')) inserted.push('agent-preset-registry')
    inserted.push(`preset-dsh-tui-progress (${PROGRESS_PRESET_ID}, default)`)
  }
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
  const installPreset = options.progressPath !== undefined && !hasEnabledProfilePresets(rows)
  const disabled: DshRow[] = [...appRunnerRows(rows), ...(installPreset ? [] : presetRegistryRowsWithoutPresets(rows))]
  if (options.mode === 'bridge') disabled.push(...sdkServerRows(rows))
  for (const row of disabled) {
    lines.push(`- id: ${quote(row.id)}`, '  disabled: true')
  }
  const registryRow = rows.find(row => row.name === '@deepseek-ai/dsh-agent-preset-registry' || row.id === 'agent-preset-registry')
  if (installPreset && registryRow !== undefined) {
    lines.push(
      `- id: ${quote(registryRow.id)}`,
      '  disabled: false',
      '  config:',
      `    default: ${quote(PROGRESS_PRESET_ID)}`,
    )
  }
  lines.push('', '- insert:')
  if (installPreset && registryRow === undefined) {
    lines.push(
      '    - id: agent-preset-registry',
      '      name: \'@deepseek-ai/dsh-agent-preset-registry\'',
      '      config:',
      `        default: ${quote(PROGRESS_PRESET_ID)}`,
    )
  }
  if (installPreset && options.progressPath !== undefined) {
    lines.push(
      '    - id: preset-dsh-tui-progress',
      '      name: \'@deepseek-ai/dsh-agent-preset\'',
      '      config:',
      `        id: ${quote(PROGRESS_PRESET_ID)}`,
      "        name: 'Progress updates'",
      "        description: 'Adds freehand-style progress updates before and during tool work'",
      '        order: 50',
      '        plugins:',
      '          - id: dsh-tui-progress',
      `            name: ${quote(`file://${options.progressPath}`)}`,
    )
  }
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
