import { spawnSync } from 'node:child_process'
import { environmentSecretValues, redactSecrets } from '../core/redact.js'
import type { DshRow, ModelRoute, ResolvedTarget } from '../types.js'
import { dshProcessEnv, dshBin } from './spawn.js'

export interface ProfileDump {
  rows: DshRow[]
  raw: string
  stderr: string
}

function stripQuotes(value: string): string {
  const v = value.trim()
  if ((v.startsWith("'") && v.endsWith("'")) || (v.startsWith('"') && v.endsWith('"'))) return v.slice(1, -1)
  return v
}

/** Parse the composed profile tree printed by `dsh --profile X --dump-config`. */
export function parseDump(text: string): DshRow[] {
  const rows: DshRow[] = []
  let current: DshRow | undefined
  let inConfig = false
  for (const rawLine of text.split('\n')) {
    const line = rawLine.replace(/\s+$/, '')
    const idMatch = /^- id:\s*(.+)$/.exec(line)
    if (idMatch !== null) {
      current = { id: stripQuotes(idMatch[1] ?? ''), name: '', disabled: false, config: {}, configBlock: [] }
      rows.push(current)
      inConfig = false
      continue
    }
    if (current === undefined) continue
    if (/^[^\s]/.test(line)) { inConfig = false; continue }
    if (/^  name:\s*/.test(line)) {
      current.name = stripQuotes(line.replace(/^  name:\s*/, ''))
      inConfig = false
      continue
    }
    if (/^  disabled:\s*true\s*$/.test(line)) {
      current.disabled = true
      inConfig = false
      continue
    }
    if (/^  config:\s*$/.test(line)) {
      inConfig = true
      continue
    }
    // Another 2-space row field (`inject:`, `name:`, …) ends the config block, so its
    // children are not mistaken for config entries.
    if (/^ {0,2}\S/.test(line)) { inConfig = false; continue }
    if (inConfig) {
      // Keep the block verbatim (nested maps, lists, typed scalars) so an overlay
      // override can re-emit the row's complete config — a dsh row patch replaces
      // the whole config, so the keys we do not override must survive too. Blank lines
      // are kept as well: a block scalar (`|`) may contain them and they are part of the
      // value (`rawConfigEntries` drops the ones that only separate entries).
      if (line.length === 0) {
        current.configBlock?.push('')
        continue
      }
      if (/^ {4,}\S/.test(line)) current.configBlock?.push(line)
      const m = /^    ([A-Za-z0-9_.-]+):\s*(.*)$/.exec(line)
      if (m !== null && m[2] !== undefined && m[2].length > 0 && !m[2].startsWith('!!')) {
        current.config[m[1] ?? ''] = stripQuotes(m[2])
      }
    }
  }
  return rows
}

/**
 * The `dsh` arguments that print a target's composed profile. The user's own
 * `--patch` overlays are passed exactly as the launch passes them (in order, before
 * our generated overlay), so inspection sees the profile that will actually boot —
 * a target patch that changes the route or disables a row shows up here too.
 */
export function profileDumpArgs(target: ResolvedTarget, patches: readonly string[] = target.patches): string[] {
  const args = ['--profile', target.profile]
  for (const patch of patches) args.push('--patch', patch)
  args.push('--dump-config')
  return args
}

export function readProfileDump(target: ResolvedTarget): ProfileDump {
  // The child's environment is what its own diagnostics can echo back: redact those
  // credential values (and token shapes) out of stderr before it is thrown or reported,
  // so a failing `dsh --dump-config` never prints an API key to the terminal.
  const env = dshProcessEnv(target)
  const result = spawnSync(dshBin(), profileDumpArgs(target), {
    encoding: 'utf8',
    env,
    timeout: 30_000,
    maxBuffer: 32 * 1024 * 1024,
  })
  const secrets = environmentSecretValues(env)
  if (result.error !== undefined) {
    throw new Error(`dsh --dump-config failed: ${redactSecrets(result.error.message, secrets)}`)
  }
  const stderr = redactSecrets(result.stderr ?? '', secrets)
  if (result.status !== 0) {
    const detail = stderr.trim()
    if (/does not exist/i.test(detail)) {
      throw new Error(`target "${target.name}" needs the dsh profile "${target.profile}", which does not exist in ${target.dshHome}/profiles (create it or choose another target)\n${detail}`)
    }
    throw new Error(`dsh --profile ${target.profile} --dump-config exited ${result.status ?? 'signal'}\n${detail}`)
  }
  return { rows: parseDump(result.stdout ?? ''), raw: result.stdout ?? '', stderr }
}

/** The profile's effective default route: the first enabled `dsh-agent-default-model` row. */
export function defaultRouteFromDump(rows: DshRow[]): ModelRoute | undefined {
  for (const row of rows) {
    if (row.disabled) continue
    if (!row.name.endsWith('dsh-agent-default-model')) continue
    const provider = row.config.provider
    const model = row.config.model
    if (provider === undefined || model === undefined) continue
    const reasoningEffort = row.config.reasoningEffort
    return reasoningEffort === undefined ? { provider, model } : { provider, model, reasoningEffort }
  }
  return undefined
}

/** App runner rows to disable when swapping the profile's app for the bridge. Startups stay. */
const APP_RUNNER_NAMES = new Set([
  '@deepseek-ai/dsh-headless',
  '@deepseek-ai/dsh-acp',
  '@deepseek-ai/dsh-web-app',
  '@deepseek-ai/dsh-host-webserver',
])

export function appRunnerRows(rows: DshRow[]): DshRow[] {
  return rows.filter(row => !row.disabled && APP_RUNNER_NAMES.has(row.name))
}

/** Profiles that enable the preset registry but define no presets cannot resolve a default for SDK-created agents. */
export function presetRegistryRowsWithoutPresets(rows: DshRow[]): DshRow[] {
  const registry = rows.filter(row => !row.disabled && row.name === '@deepseek-ai/dsh-agent-preset-registry')
  if (registry.length === 0) return []
  const hasPresets = rows.some(row => !row.disabled && row.name === '@deepseek-ai/dsh-agent-preset')
  return hasPresets ? [] : registry
}

export function sdkServerRows(rows: DshRow[]): DshRow[] {
  return rows.filter(row => !row.disabled && row.name === '@deepseek-ai/dsh-sdk-jsonrpc-server')
}

export function hasSdkStartup(rows: DshRow[]): boolean {
  return rows.some(row => !row.disabled && row.name === '@deepseek-ai/dsh-sdk-app')
}

export function hasBridgeRow(rows: DshRow[]): boolean {
  return rows.some(row => !row.disabled && (row.id === 'dsh-tui-bridge' || row.name.includes('dsh-tui-bridge')))
}

/**
 * The dsh module that provides each native slash command. A profile that
 * disables (or never mounts) the row cannot serve the command, so the TUI must
 * not advertise it (e.g. the flare profile disables plan-mode and command-goal).
 */
const NATIVE_COMMAND_MODULES: Record<string, string[]> = {
  '/compact': ['@deepseek-ai/dsh-command-compact'],
  '/goal': ['@deepseek-ai/dsh-command-goal'],
  '/permission': ['@deepseek-ai/dsh-permission-presets'],
  '/plan': ['@deepseek-ai/dsh-plan-mode'],
}

/** Native slash commands the composed profile can actually serve. */
export function availableNativeCommands(rows: DshRow[]): Set<string> {
  const enabled = new Set(rows.filter(row => !row.disabled).map(row => row.name))
  const available = new Set<string>()
  for (const [command, modules] of Object.entries(NATIVE_COMMAND_MODULES)) {
    if (modules.some(name => enabled.has(name))) available.add(command)
  }
  return available
}
