/**
 * Pure formatting and grouping for the `/plugins` picker.
 *
 * The module turns the bridge's `plugins/list` payload (`PluginsListResult`) into
 * picker rows and user-facing status/hint strings without touching React, Ink or any
 * controller state. Everything displayed is sanitized and length-bounded defensively
 * (the bridge already sanitizes, but the TUI never trusts a payload blindly), and every
 * row carries searchable `keywords` covering id, patchId, title, module name, source,
 * phase, description and error so local filtering is predictable.
 */
import type {
  PluginBundleRow,
  PluginChangeApplication,
  PluginRow,
  PluginsListResult,
} from '../bridge/plugins.js'

/** Visual tone for a picker hint line. */
export type PluginHintTone = 'accent' | 'dim' | 'warn' | 'err'

/** One contextual hint shown inside the `/plugins` picker. */
export interface PluginHint {
  text: string
  tone: PluginHintTone
}

/** A picker row structurally compatible with `PickerRow` (label/detail/value/keywords). */
export interface PluginPickerRow {
  label: string
  detail?: string
  value: string
  keywords?: string
}

/** Options controlling the `/plugins` row list. */
export interface PluginPickerOptions {
  /** Expand the Tier 0 core (locked) group inline. Collapsed by default. */
  showCore?: boolean
  /** Pin the `↻ Restart & resume session` action row at the top. */
  restartPending?: boolean
}

/** Row values for the non-plugin actions in the picker. */
export const PLUGIN_PICKER_VALUES = {
  restart: 'restart',
  coreToggle: 'core-toggle',
} as const

/** Parsed `/plugins` picker row value. */
export type ParsedPluginPickerValue =
  | { kind: 'restart' }
  | { kind: 'core-toggle' }
  | { kind: 'section'; section: string }
  | { kind: 'plugin'; id: string }
  | { kind: 'bundle'; name: string }
  | { kind: 'unknown' }

export const PLUGIN_RECONNECT_RESUMED_NOTICE = 'Reconnected and resumed session'
export const PLUGIN_RECONNECT_NEW_NOTICE = 'Reconnected (new session)'
export const PLUGIN_RESTART_REMINDER =
  'Saved plugin changes take effect after restarting or choosing Restart & resume session in /plugins'

const OSC_SEQUENCE = /(?:\u001B\]|\u009D)[\s\S]*?(?:\u0007|\u001B\\|\u009C|$)/gu
const CSI_SEQUENCE = /(?:\u001B\[|\u009B)[0-?]*[ -/]*[@-~]/gu
const ESC_SEQUENCE = /\u001B[@-_]/gu
const C0_C1_CONTROLS = /[\u0000-\u001f\u007f-\u009f]/gu
const BIDI_CONTROLS = /[\u061c\u200e\u200f\u202a-\u202e\u2060\u200b\u2066-\u2069\ufeff]/gu

/** Strip ANSI/control/bidi sequences, collapse whitespace and bound the text length. */
export function sanitizePluginText(value: unknown, max = 200): string {
  const raw = value === undefined || value === null ? '' : String(value)
  const cleaned = raw
    .replace(OSC_SEQUENCE, ' ')
    .replace(CSI_SEQUENCE, ' ')
    .replace(ESC_SEQUENCE, ' ')
    .replace(C0_C1_CONTROLS, ' ')
    .replace(BIDI_CONTROLS, '')
    .replace(/\s+/g, ' ')
    .trim()
  if (cleaned.length <= max) return cleaned
  return `${cleaned.slice(0, Math.max(0, max - 1)).trimEnd()}…`
}

function optional(value: unknown, max: number): string | undefined {
  const text = sanitizePluginText(value, max)
  return text.length > 0 ? text : undefined
}

/** Picker value for one plugin row (keyed by entry id, falling back to patch id). */
export function pluginPickerValueForPlugin(id: string): string {
  return `plugin:${id}`
}

/** Picker value for one bundle row. */
export function pluginPickerValueForBundle(name: string): string {
  return `bundle:${name}`
}

/** Decode one `/plugins` picker row value. */
export function parsePluginPickerValue(value: string): ParsedPluginPickerValue {
  if (value === PLUGIN_PICKER_VALUES.restart) return { kind: 'restart' }
  if (value === PLUGIN_PICKER_VALUES.coreToggle) return { kind: 'core-toggle' }
  if (value.startsWith('section:')) return { kind: 'section', section: value.slice('section:'.length) }
  if (value.startsWith('plugin:')) return { kind: 'plugin', id: value.slice('plugin:'.length) }
  if (value.startsWith('bundle:')) return { kind: 'bundle', name: value.slice('bundle:'.length) }
  return { kind: 'unknown' }
}

/** The user-facing identifier for a plugin row: profile row id when present, else entry id. */
export function pluginDisplayId(plugin: Pick<PluginRow, 'id' | 'patchId'>): string {
  return sanitizePluginText(plugin.patchId ?? plugin.id, 120)
}

/** Status badge for a plugin row. */
export function pluginStatusBadge(plugin: Pick<PluginRow, 'enabled' | 'phase' | 'error'>): string {
  if (plugin.error !== undefined || plugin.phase === 'failed') return '[!]'
  if (plugin.phase === 'pending' || plugin.phase === 'loading' || plugin.phase === 'unloading') return '[~]'
  if (plugin.enabled || plugin.phase === 'active') return '[●]'
  return '[○]'
}

/** Status badge for a bundle row. */
export function pluginBundleStatusBadge(
  bundle: Pick<PluginBundleRow, 'enabled' | 'installed' | 'error'>,
): string {
  if (bundle.error !== undefined) return '[!]'
  if (bundle.installed !== true) return '[↗]'
  if (bundle.enabled) return '[●]'
  return '[○]'
}

/** Source badge: bundle-provided rows vs profile/overlay rows. */
export function pluginSourceBadge(source: string | undefined): string | undefined {
  if (source === undefined || source.length === 0) return undefined
  if (source === 'profile' || source === 'overlay') return '[profile]'
  return '[bundle]'
}

function pluginRow(
  plugin: PluginRow,
  coreRow: boolean,
): PluginPickerRow {
  const badges: string[] = [pluginStatusBadge(plugin)]
  if (plugin.tier === 'confirm') badges.push('[⚠]')
  if (coreRow || plugin.tier === 'locked') badges.push('[locked]')
  const sourceBadge = pluginSourceBadge(plugin.source)
  if (sourceBadge !== undefined) badges.push(sourceBadge)
  const primary = pluginDisplayId(plugin)
  const label = `${badges.join(' ')} ${primary}`.trim()
  const details: string[] = []
  if (plugin.error !== undefined) {
    details.push(`error: ${sanitizePluginText(plugin.error, 150)}`)
  }
  if (plugin.source !== undefined && plugin.source.length > 0) {
    details.push(sanitizePluginText(plugin.source, 80))
  }
  if (plugin.description !== undefined && plugin.description.length > 0) {
    details.push(sanitizePluginText(plugin.description, 160))
  }
  const detail = details.length > 0 ? sanitizePluginText(details.join(' · '), 280) : undefined
  const keywords = [
    plugin.id, plugin.patchId ?? '', primary, plugin.name ?? '',
    plugin.title ?? '', plugin.description ?? '', plugin.source ?? '',
    plugin.phase, plugin.tier, plugin.readOnlyReason ?? '', plugin.confirmReason ?? '',
    plugin.error ?? '', coreRow ? 'core locked' : '', plugin.tier === 'confirm' ? 'confirm warn' : '',
    plugin.enabled ? 'enabled active' : 'disabled',
    plugin.source === 'profile' || plugin.source === 'overlay' ? 'profile' : 'bundle',
  ].map(part => sanitizePluginText(part, 200)).filter(part => part.length > 0).join(' ')
  return {
    label,
    ...(detail === undefined ? {} : { detail }),
    value: pluginPickerValueForPlugin(plugin.id),
    keywords,
  }
}

function bundleRow(bundle: PluginBundleRow): PluginPickerRow {
  const badge = pluginBundleStatusBadge(bundle)
  const name = sanitizePluginText(bundle.name, 200)
  const locked = bundle.tier === 'locked'
  const label = `${badge} ${name}${locked ? ' [locked]' : ''}`
  const details: string[] = []
  if (bundle.error !== undefined) details.push(`error: ${sanitizePluginText(bundle.error, 150)}`)
  if (bundle.version !== undefined && bundle.version.length > 0) {
    const version = sanitizePluginText(bundle.version, 40)
    details.push(version.startsWith('v') ? version : `v${version}`)
  }
  if (!bundle.installed) details.push('not installed')
  if (bundle.description !== undefined && bundle.description.length > 0) {
    details.push(sanitizePluginText(bundle.description, 160))
  }
  if (details.length === 0 && bundle.availability !== undefined) {
    details.push(sanitizePluginText(bundle.availability, 40))
  }
  const detail = details.length > 0 ? sanitizePluginText(details.join(' · '), 280) : undefined
  const keywords = [
    bundle.name, bundle.title ?? '', bundle.description ?? '', bundle.version ?? '',
    bundle.availability ?? '', bundle.tier, bundle.readOnlyReason ?? '', bundle.error ?? '',
    bundle.installed ? 'installed' : 'not installed available',
    badge, locked ? 'locked core' : 'optional', 'bundle',
  ].map(part => sanitizePluginText(part, 200)).filter(part => part.length > 0).join(' ')
  return {
    label,
    ...(detail === undefined ? {} : { detail }),
    value: pluginPickerValueForBundle(bundle.name),
    keywords,
  }
}

/**
 * Shape a `plugins/list` result into picker rows in fixed section order:
 * 1. `↻ Restart & resume session` (only when `restartPending`),
 * 2. Bundles (when any),
 * 3. Optional Plugins & Tools (Tier 2 + Tier 1),
 * 4. the Core (locked) collapse/expand toggle plus its inline Tier 0 rows when opened.
 */
export function pluginPickerRows(
  list: PluginsListResult,
  options: PluginPickerOptions = {},
): PluginPickerRow[] {
  const rows: PluginPickerRow[] = []
  if (options.restartPending === true) {
    rows.push({
      label: '↻ Restart & resume session',
      detail: 'saved changes await restart · reconnect and resume this session',
      value: PLUGIN_PICKER_VALUES.restart,
      keywords: 'restart reconnect resume apply saved changes pending',
    })
  }
  const bundles = Array.isArray(list.bundles) ? list.bundles : []
  for (const bundle of bundles) {
    if (bundle !== null && typeof bundle === 'object' && typeof bundle.name === 'string' && bundle.name.length > 0) {
      rows.push(bundleRow(bundle))
    }
  }
  const plugins = Array.isArray(list.plugins) ? list.plugins : []
  const optional: PluginRow[] = []
  const core: PluginRow[] = []
  for (const plugin of plugins) {
    if (plugin === null || typeof plugin !== 'object') continue
    if (plugin.tier === 'locked') core.push(plugin)
    else optional.push(plugin)
  }
  for (const plugin of optional) rows.push(pluginRow(plugin, false))
  const showCore = options.showCore === true
  rows.push({
    label: `${showCore ? '▾ Hide' : '▸ Show'} Core (locked) plugins (${core.length})`,
    detail: showCore
      ? 'locked runtime and management rows · cannot be toggled'
      : 'collapsed by default · locked rows cannot be toggled',
    value: PLUGIN_PICKER_VALUES.coreToggle,
    keywords: `core locked show hide collapse expand ${core.length} plugins`,
  })
  if (showCore) {
    for (const plugin of core) rows.push(pluginRow(plugin, true))
  }
  return rows
}

/** Picker subtitle summarizing the listing and whether saved changes await restart. */
export function pluginsPickerSubtitle(
  list: PluginsListResult,
  options: { restartPending?: boolean } = {},
): string {
  const scope = sanitizePluginText(list.profileName ?? 'profile', 80)
  const mode = list.writable === true
    ? (list.hmrActive === true ? 'live HMR' : 'restart required')
    : 'read-only'
  const parts = [
    scope,
    `${Array.isArray(list.plugins) ? list.plugins.length : 0} plugins`,
    `${Array.isArray(list.bundles) ? list.bundles.length : 0} bundles`,
    mode,
  ]
  if (list.truncated?.plugins === true || list.truncated?.bundles === true) parts.push('truncated')
  if (options.restartPending === true) parts.push('saved changes await restart')
  return sanitizePluginText(parts.join(' · '), 240)
}

/** Case-insensitive local filter across a row's painted and keyword fields. */
export function pluginPickerRowMatches(row: PluginPickerRow, query: string): boolean {
  const needle = query.trim().toLowerCase()
  if (needle.length === 0) return true
  return row.label.toLowerCase().includes(needle)
    || (row.detail ?? '').toLowerCase().includes(needle)
    || (row.keywords ?? '').toLowerCase().includes(needle)
}

/** Filter picker rows with the same field rules `/plugins` uses in the UI. */
export function filterPluginPickerRows(rows: readonly PluginPickerRow[], query: string): PluginPickerRow[] {
  const needle = query.trim()
  if (needle.length === 0) return [...rows]
  return rows.filter(row => pluginPickerRowMatches(row, needle))
}

/** Hint after a live (HMR-applied) toggle. */
export function pluginEnabledHint(id: string, enabled: boolean): string {
  return `${enabled ? 'Enabled' : 'Disabled'} ${sanitizePluginText(id, 120)} (live)`
}

/** Hint after a restart-required toggle. */
export function pluginRestartHint(id: string): string {
  return `Saved ${sanitizePluginText(id, 120)} — select "Restart & resume session" to apply`
}

/** Hint after a toggle overridden by a higher-priority patch layer. */
export function pluginOverriddenHint(id: string): string {
  return `Higher-priority patch overrides ${sanitizePluginText(id, 120)} (~/.dsh/cordis.patch.yml or config.toml patches)`
}

/** Hint for a discoverable optional bundle that is not installed yet. */
export function pluginNotInstalledHint(name: string): string {
  return `Not installed — run: dsh plugin add ${sanitizePluginText(name, 160)}`
}

/** Calm hint for a locked Tier 0 row/bundle. */
export function pluginLockedHint(name: string, readOnlyReason?: string): string {
  const label = sanitizePluginText(name, 120)
  const reason = readOnlyReason === undefined || readOnlyReason.length === 0
    ? 'required by dsh-tui'
    : sanitizePluginText(readOnlyReason, 60)
  return `${label} is locked (${reason}) — cannot be toggled`
}

/** Calm hint when the profile only offers the read-only loader listing. */
export function pluginReadOnlyHint(): string {
  return 'Read-only list (no plugin manager in this profile) — toggling is unavailable'
}

/** Hint while a turn is running. */
export function pluginBusyHint(): string {
  return 'A turn is running — wait for it to finish before changing plugins'
}

/** Concise sanitized error hint shown without closing the picker. */
export function pluginFailureHint(message: unknown): string {
  const text = sanitizePluginText(message instanceof Error ? message.message : String(message ?? ''), 180)
  return text.length > 0 ? text : 'plugin change failed'
}

/** Map a mutation response to the picker's status hint. */
export function pluginMutationHint(input: {
  id: string
  enabled: boolean
  application: PluginChangeApplication | string
  restartReason?: string
  error?: string
}): PluginHint {
  switch (input.application) {
    case 'applied':
      return { text: pluginEnabledHint(input.id, input.enabled), tone: 'accent' }
    case 'restart-required':
      return { text: pluginRestartHint(input.id), tone: 'warn' }
    case 'overridden':
      return { text: pluginOverriddenHint(input.id), tone: 'warn' }
    case 'failed':
      return { text: `Change failed: ${pluginFailureHint(input.error ?? 'unknown error')}`, tone: 'err' }
    case 'cancelled':
      return { text: 'Change cancelled', tone: 'dim' }
    default:
      return { text: `Change ${sanitizePluginText(input.application, 40)}: ${pluginFailureHint(input.error ?? 'unknown result')}`, tone: 'warn' }
  }
}

/** Notice text after a successful reconnect from the restart action row. */
export function pluginReconnectNotice(resumedSessionId?: string): string {
  return resumedSessionId === undefined ? PLUGIN_RECONNECT_NEW_NOTICE : PLUGIN_RECONNECT_RESUMED_NOTICE
}

/** The Cancel-default/disabling-explicit confirmation step for a Tier 1 plugin. */
export interface PluginDisableConfirm {
  title: string
  subtitle: string
  rows: PluginPickerRow[]
  target: {
    entryId: string
    displayId: string
    confirmReason: string
  }
}

export function pluginDisableConfirm(
  plugin: Pick<PluginRow, 'id' | 'patchId' | 'confirmReason'>,
): PluginDisableConfirm {
  const entryId = sanitizePluginText(plugin.id, 160)
  const patchId = plugin.patchId === undefined ? undefined : sanitizePluginText(plugin.patchId, 160)
  const displayId = patchId !== undefined && patchId.length > 0 ? patchId : entryId
  const idLabel = patchId !== undefined && patchId.length > 0 && patchId !== entryId
    ? `${entryId} (${patchId})`
    : entryId
  const confirmReason = sanitizePluginText(plugin.confirmReason ?? 'protected plugin', 200)
  return {
    title: 'Disable plugin?',
    subtitle: `${idLabel}\n${confirmReason}`,
    rows: [
      { label: 'Cancel', detail: 'keep enabled', value: 'cancel' },
      { label: 'Disable', detail: confirmReason, value: 'disable' },
    ],
    target: { entryId: entryId.length > 0 ? entryId : displayId, displayId, confirmReason },
  }
}
