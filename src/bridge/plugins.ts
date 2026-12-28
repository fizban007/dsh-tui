/**
 * Plugin and bundle management for the dsh-tui bridge.
 *
 * The module is pure and unit-testable: every DSH service is read through the small
 * structural helpers below, so tests can drive it with plain fake contexts while the
 * bridge plugin passes the real Cordis context. It provides the three-tier protection
 * guard (`BRIDGE_PROTECTED_PLUGINS`), the read-only fallback over the Cordis loader,
 * the `plugins/list` collector, and the two mutation RPCs.
 *
 * Security properties:
 * - Matching uses BOTH entry/patch ids and resolved module/package specifiers,
 *   normalized case-safely, so a renamed id or aliased module path cannot bypass the
 *   guard.
 * - Every output string is sanitized (ANSI/OSC/ESC/C0/C1/bidi controls stripped) and
 *   length-bounded; list sizes and row arrays are capped defensively.
 * - Plugin `config`, environment values and secrets are never copied onto output rows:
 *   each row is assembled from an explicit allowlist of fields.
 */
import { BRIDGE_METHODS } from '../core/bridge-contract.js'
import {
  bridgeCapabilities,
  type BridgeCapabilities,
} from './capabilities.js'

/** Protection tier a plugin row (or bundle row) falls into. */
export type PluginTier = 'locked' | 'confirm' | 'optional'

/** Lifecycle phase exposed for one plugin row. */
export type PluginPhase =
  | 'active'
  | 'disabled'
  | 'pending'
  | 'loading'
  | 'failed'
  | 'unloading'
  | 'unknown'

/** Why a row/bundle cannot be changed. `tui-required` is this bridge's own lock. */
export type PluginReadOnlyReason = 'tui-required' | 'management-required' | 'unaddressable'

/** Outcome shape DSH's plugin manager reports for one change. */
export type PluginChangeApplication = 'applied' | 'restart-required' | 'overridden' | 'failed' | 'cancelled'

/** One plugin row returned by `plugins/list`. */
export interface PluginRow {
  id: string
  patchId?: string
  name: string
  title?: string
  description?: string
  enabled: boolean
  phase: PluginPhase
  tier: PluginTier
  readOnlyReason?: PluginReadOnlyReason
  confirmReason?: string
  source?: string
  error?: string
}

/** One bundle row returned by `plugins/list`. */
export interface PluginBundleRow {
  name: string
  title?: string
  description?: string
  version?: string
  enabled: boolean
  installed: boolean
  official: boolean
  availability?: string
  tier: 'locked' | 'optional'
  readOnlyReason?: PluginReadOnlyReason
  rowIds: string[]
  overrides: string[]
  error?: string
}

/** The complete `plugins/list` response. */
export interface PluginsListResult {
  writable: boolean
  hmrActive: boolean
  profileName?: string
  bundles: PluginBundleRow[]
  plugins: PluginRow[]
  truncated?: { bundles?: boolean; plugins?: boolean }
}

/** The complete `plugins/set-enabled` / `plugins/set-bundle-enabled` response. */
export interface PluginMutationResult {
  ok: true
  changed: boolean
  application: PluginChangeApplication
  restartReason?: string
  warnings?: string[]
  error?: string
  capabilities: BridgeCapabilities
}

/** What the guard matches for a plugin row. */
export interface PluginProtectionInput {
  id?: unknown
  patchId?: unknown
  moduleName?: unknown
  readOnlyReason?: unknown
}

/** What the guard matches for a bundle row. */
export interface BundleProtectionInput {
  name?: unknown
  readOnlyReason?: unknown
}

interface ConfirmRule {
  readonly reason: string
  readonly ids?: readonly string[]
  readonly idPrefixes?: readonly string[]
  readonly packages?: readonly string[]
  readonly packagePrefixes?: readonly string[]
  readonly pathSuffixes?: readonly string[]
}

/**
 * The protection table. Tier 0 (`locked`) is hard-refused at the RPC boundary; tier 1
 * (`confirm`) requires `confirm: true` to disable; everything else is `optional`.
 *
 * Locked ids cover the dsh-tui bridge/runtime essentials plus DSH's own protected
 * management plugins. The matching module/package lists repeat each item so an entry
 * renamed in the profile still matches by the module it imports.
 */
export const BRIDGE_PROTECTED_PLUGINS = Object.freeze({
  locked: Object.freeze({
    ids: Object.freeze([
      'dsh-tui-bridge',
      'sdk-app-startup',
      'sdk-jsonrpc-server',
      'agent',
      'agent-loop',
      'llm',
      'session',
      'session-persistence-jsonl',
      'session-persistence-sqlite',
      'session-data-persisted',
      'system-prompt',
      'working-directory',
      'tool-registry-native',
      'sandbox',
      'sandbox-policy',
      'approval',
      'subprocess',
      'fs-sandbox',
      'bash-sandbox',
      'pwsh-sandbox',
      // DSH's protected management plugins and their row ids.
      'plugin-manager',
      'hmr',
      'loader',
      'include',
      'timer',
      'typert',
      'typert-loader',
      'typert-gateway',
      'remote-access',
      'tools',
      'plugin-inventory',
      'webserver',
      'modules',
      'connection',
      'ui-plugin-manager',
      'api-remotes',
      'host-frontend-static',
    ]),
    packages: Object.freeze([
      '@deepseek-ai/dsh-sdk-app',
      '@deepseek-ai/dsh-sdk-jsonrpc-server',
      '@deepseek-ai/dsh-agent',
      '@deepseek-ai/dsh-agent-loop',
      '@deepseek-ai/dsh-llm',
      '@deepseek-ai/dsh-session-store',
      '@deepseek-ai/dsh-session-persistence-jsonl',
      '@deepseek-ai/dsh-session-persistence-sqlite',
      '@deepseek-ai/dsh-session-data-persisted',
      '@deepseek-ai/dsh-system-prompt',
      '@deepseek-ai/dsh-working-directory',
      '@deepseek-ai/dsh-tool-registry-native',
      '@deepseek-ai/dsh-sandbox',
      '@deepseek-ai/dsh-sandbox-local',
      '@deepseek-ai/dsh-sandbox-policy',
      '@deepseek-ai/dsh-user-approval',
      '@deepseek-ai/dsh-subprocess',
      '@deepseek-ai/dsh-subprocess-local',
      '@deepseek-ai/dsh-fs-sandbox',
      '@deepseek-ai/dsh-bash-sandbox',
      '@deepseek-ai/dsh-pwsh-sandbox',
      '@deepseek-ai/dsh-plugin-manager',
      '@deepseek-ai/cordis-plugin-loader',
      '@deepseek-ai/cordis-plugin-include',
      '@deepseek-ai/dsh-api-gateway',
      '@deepseek-ai/dsh-host-webserver',
      '@deepseek-ai/dsh-client-modules',
      '@deepseek-ai/cordis-plugin-timer',
      '@deepseek-ai/dsh-host-frontend-static',
      '@deepseek-ai/dsh-client-ui-plugin-manager',
      '@deepseek-ai/dsh-host-plugin-inventory',
      '@deepseek-ai/dsh-typert-registry',
      '@deepseek-ai/dsh-typert-loader',
      '@deepseek-ai/dsh-api-remotes',
      '@deepseek-ai/dsh-api-remote-access',
      '@deepseek-ai/dsh-client-connection',
      '@deepseek-ai/dsh-tools',
      '@deepseek-ai/dsh-hmr',
    ]),
    // Path/URL markers for the bundled bridge plugin itself.
    moduleMarkers: Object.freeze(['dsh-tui-bridge']),
    bundles: Object.freeze([
      '@deepseek-ai/dsh-base',
      '@deepseek-ai/dsh-headless',
      '@deepseek-ai/dsh-sdk-app',
      '@deepseek-ai/dsh-web-app',
    ]),
  }),
  confirm: Object.freeze({
    rules: Object.freeze<ConfirmRule[]>([
      {
        reason: 'disabling this changes the active model route or LLM adapter',
        ids: ['agent-default-model', 'flare-agent-default-model', 'llm-pi-ai', 'llm-flare', 'flare-agent'],
        idPrefixes: ['llm-deepseek'],
        packages: [
          '@deepseek-ai/dsh-agent-default-model',
          '@deepseek-ai/dsh-llm-pi-ai',
          '@deepseek-ai/dsh-deepseek-llm-api-extensions',
        ],
        packagePrefixes: ['@deepseek-ai/dsh-llm-deepseek'],
        pathSuffixes: ['plugins/flare/index.js', 'plugins/flare/agent.js'],
      },
      {
        reason: 'disabling this changes how session history is compacted',
        ids: ['compaction-basic', 'flare-compaction'],
        packages: ['@deepseek-ai/dsh-compaction-basic'],
        pathSuffixes: ['plugins/flare/compaction.js'],
      },
      {
        reason: 'disabling this removes permission preset controls',
        ids: ['permission'],
        packages: ['@deepseek-ai/dsh-permission-presets'],
      },
      {
        reason: 'disabling this breaks interactive user questions',
        ids: ['user-questions'],
        packages: ['@deepseek-ai/dsh-user-questions'],
      },
      {
        reason: 'disabling this may break stored credentials',
        ids: ['credentials'],
        packagePrefixes: ['@deepseek-ai/dsh-credentials'],
      },
      {
        reason: 'disabling this may break authorization checks',
        ids: ['authorization'],
        packages: ['@deepseek-ai/dsh-authorization'],
      },
      {
        reason: 'disabling this breaks DeepSeek authentication',
        ids: ['deepseek-auth', 'deepseek-account'],
        packagePrefixes: ['@deepseek-ai/dsh-deepseek-auth', '@deepseek-ai/dsh-deepseek-account'],
      },
      {
        reason: 'disabling this may detach persisted session storage',
        idPrefixes: ['storage'],
        packagePrefixes: ['@deepseek-ai/dsh-storage'],
      },
    ]),
  }),
})

const MAX_PLUGINS = 256
const MAX_BUNDLES = 64
const MAX_ROW_IDS = 128
const MAX_WARNINGS = 20

const OSC_SEQUENCE = /(?:\u001B\]|\u009D)[\s\S]*?(?:\u0007|\u001B\\|\u009C|$)/gu
const CSI_SEQUENCE = /(?:\u001B\[|\u009B)[0-?]*[ -/]*[@-~]/gu
const ESC_SEQUENCE = /\u001B[@-_]/gu
const C0_C1_CONTROLS = /[\u0000-\u001f\u007f-\u009f]/gu
const BIDI_CONTROLS = /[\u061c\u200e\u200f\u202a-\u202e\u2060\u200b\u2066-\u2069\ufeff]/gu

const PLUGIN_PHASES = new Set<PluginPhase>([
  'active', 'disabled', 'pending', 'loading', 'failed', 'unloading', 'unknown',
])
const APPLICATIONS = new Set<PluginChangeApplication>([
  'applied', 'restart-required', 'overridden', 'failed', 'cancelled',
])

/** Strip terminal/control/bidi payloads and collapse whitespace to one bounded line. */
function cleanText(value: unknown, max: number): string {
  const raw = value === undefined || value === null ? '' : String(value)
  const text = raw
    .replace(OSC_SEQUENCE, ' ')
    .replace(CSI_SEQUENCE, ' ')
    .replace(ESC_SEQUENCE, ' ')
    .replace(C0_C1_CONTROLS, ' ')
    .replace(BIDI_CONTROLS, '')
    .replace(/\s+/g, ' ')
    .trim()
  if (text.length <= max) return text
  return `${text.slice(0, Math.max(0, max - 1)).trimEnd()}…`
}

function optionalText(value: unknown, max: number): string | undefined {
  if (typeof value !== 'string' && typeof value !== 'number') return undefined
  const text = cleanText(value, max)
  return text.length > 0 ? text : undefined
}

/** Pick the English/localized display text without ever serializing the whole object. */
function localizedText(value: unknown): string | undefined {
  if (typeof value === 'string') return value
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined
  const record = value as Record<string, unknown>
  if (typeof record.en === 'string') return record.en
  for (const candidate of Object.values(record)) {
    if (typeof candidate === 'string') return candidate
  }
  return undefined
}

function normalizeIdValue(value: unknown): string {
  if (typeof value !== 'string') return ''
  let text = value.trim()
  if ((text.startsWith("'") && text.endsWith("'")) || (text.startsWith('"') && text.endsWith('"'))) {
    text = text.slice(1, -1)
  }
  return text.trim().toLowerCase()
}

function idCandidates(input: { id?: unknown; patchId?: unknown; entryId?: unknown }): string[] {
  const out = new Set<string>()
  for (const raw of [input.id, input.patchId, input.entryId]) {
    const normalized = normalizeIdValue(raw)
    if (normalized.length === 0) continue
    out.add(normalized)
    // Loader-tree ids can be prefixed (`include:agent-loop`); the row id is the tail.
    const tail = normalized.split(':').pop()
    if (tail !== undefined && tail.length > 0) out.add(tail)
  }
  return [...out]
}

interface NormalizedModule {
  full: string
  packageName?: string
}

function extractPackageName(path: string): string | undefined {
  const nodeModules = path.lastIndexOf('node_modules/')
  let rest = nodeModules >= 0 ? path.slice(nodeModules + 'node_modules/'.length) : path
  if (rest.startsWith('@')) {
    const parts = rest.split('/')
    return parts.length >= 2 && parts[0] !== undefined && parts[1] !== undefined
      ? `${parts[0]}/${parts[1]}`
      : undefined
  }
  if (rest.startsWith('/') || rest.startsWith('.') || rest.includes('://')) return undefined
  const first = rest.split('/')[0]
  return first !== undefined && first.length > 0 ? first : undefined
}

function normalizeModule(value: unknown): NormalizedModule {
  if (typeof value !== 'string') return { full: '' }
  let text = value.trim()
  if ((text.startsWith("'") && text.endsWith("'")) || (text.startsWith('"') && text.endsWith('"'))) {
    text = text.slice(1, -1)
  }
  if (/^file:\/\//i.test(text)) {
    text = text.replace(/^file:\/\//i, '')
    try { text = decodeURIComponent(text) } catch { /* keep the encoded path */ }
  }
  const full = (text.split(/[?#]/)[0] ?? text).replace(/\\/g, '/').toLowerCase()
  if (full.length === 0) return { full: '' }
  const packageName = extractPackageName(full)
  return packageName === undefined ? { full } : { full, packageName }
}

function moduleMatches(
  module: NormalizedModule,
  rule: {
    packages?: ReadonlySet<string>
    packagePrefixes?: readonly string[]
    moduleMarkers?: readonly string[]
    pathSuffixes?: readonly string[]
  },
): boolean {
  if (module.full.length === 0) return false
  // The plugin manager's `/tools` subpath export is the optional agent tool row
  // (`tool-plugin-manager`, disabled by default), NOT the management service itself
  // (`plugin-manager` root package). Keep the root package locked without locking the
  // optional subpath export through package-name matching.
  const toolSubpath = module.full === '@deepseek-ai/dsh-plugin-manager/tools'
    || module.full.startsWith('@deepseek-ai/dsh-plugin-manager/tools/')
    || module.full.endsWith('/@deepseek-ai/dsh-plugin-manager/tools')
    || module.full.includes('/@deepseek-ai/dsh-plugin-manager/tools/')
  if (module.packageName !== undefined) {
    if (rule.packages?.has(module.packageName) === true
      && !(toolSubpath && module.packageName === '@deepseek-ai/dsh-plugin-manager')) return true
    if (rule.packagePrefixes?.some(prefix => module.packageName?.startsWith(prefix) === true) === true) return true
  }
  if (rule.packages?.has(module.full) === true) return true
  if (rule.moduleMarkers?.some(marker => module.full.includes(marker)) === true) return true
  if (rule.pathSuffixes?.some(suffix => module.full.endsWith(suffix)) === true) return true
  return false
}

function normalizedReadOnlyReason(raw: unknown): PluginReadOnlyReason | undefined {
  if (typeof raw === 'string') {
    const value = cleanText(raw, 80).toLowerCase()
    if (value === 'management-required' || value === 'unaddressable' || value === 'tui-required') return value
    if (value.length > 0) return 'tui-required'
    return undefined
  }
  return raw === true ? 'tui-required' : undefined
}

/** Classify one plugin row (exported for direct guard tests). */
export function classifyPluginProtection(input: PluginProtectionInput): {
  tier: PluginTier
  readOnlyReason?: PluginReadOnlyReason
  confirmReason?: string
} {
  const readOnlyReason = normalizedReadOnlyReason(input.readOnlyReason)
  if (readOnlyReason !== undefined) return { tier: 'locked', readOnlyReason }
  const ids = idCandidates(input)
  const module = normalizeModule(input.moduleName)
  const locked = BRIDGE_PROTECTED_PLUGINS.locked
  if (
    ids.some(id => (locked.ids as readonly string[]).includes(id))
    || moduleMatches(module, { packages: new Set(locked.packages), moduleMarkers: locked.moduleMarkers })
  ) {
    return { tier: 'locked', readOnlyReason: 'tui-required' }
  }
  for (const rule of BRIDGE_PROTECTED_PLUGINS.confirm.rules) {
    const idHit = ids.some(id =>
      (rule.ids?.includes(id) === true)
      || (rule.idPrefixes?.some(prefix => id.startsWith(prefix)) === true))
    if (idHit || moduleMatches(module, {
      ...(rule.packages === undefined ? {} : { packages: new Set(rule.packages) }),
      ...(rule.packagePrefixes === undefined ? {} : { packagePrefixes: rule.packagePrefixes }),
      ...(rule.pathSuffixes === undefined ? {} : { pathSuffixes: rule.pathSuffixes }),
    })) {
      return { tier: 'confirm', confirmReason: rule.reason }
    }
  }
  return { tier: 'optional' }
}

/** Classify one bundle row (exported for direct guard tests). */
export function classifyBundleProtection(input: BundleProtectionInput): {
  tier: 'locked' | 'optional'
  readOnlyReason?: PluginReadOnlyReason
} {
  const readOnlyReason = normalizedReadOnlyReason(input.readOnlyReason)
  if (readOnlyReason !== undefined) return { tier: 'locked', readOnlyReason }
  const name = normalizeIdValue(input.name)
  if ((BRIDGE_PROTECTED_PLUGINS.locked.bundles as readonly string[]).includes(name)) {
    return { tier: 'locked', readOnlyReason: 'tui-required' }
  }
  return { tier: 'optional' }
}

function hasFunction(service: unknown, name: string): boolean {
  if (service === undefined || service === null) return false
  try {
    return typeof (service as Record<string, unknown>)[name] === 'function'
  } catch {
    return false
  }
}

function serviceOf(ctx: unknown, name: string): unknown {
  if (ctx === undefined || ctx === null) return undefined
  if (typeof ctx === 'function') {
    try { return (ctx as (key: string) => unknown)(name) } catch { return undefined }
  }
  const record = ctx as Record<string, unknown>
  try {
    if (typeof record.get === 'function') {
      const value = (record.get as (key: string) => unknown)(name)
      if (value !== undefined) return value
    }
  } catch { /* absent service get() can throw an inject guard */ }
  try { return record[name] } catch { return undefined }
}

function phaseFromFiber(fiber: unknown): PluginPhase | undefined {
  if (fiber === null || fiber === undefined || typeof fiber !== 'object') return undefined
  const record = fiber as Record<string, unknown>
  const raw = record.state ?? record.phase ?? record.fiberPhase ?? record.status
  if (typeof raw === 'string') {
    const value = raw.toLowerCase()
    if (PLUGIN_PHASES.has(value as PluginPhase)) return value as PluginPhase
    if (value === 'disposed' || value === 'inactive') return 'disabled'
    if (value === 'running' || value === 'ready') return 'active'
    return undefined
  }
  if (typeof raw === 'number') {
    switch (raw) {
      case 0: return 'pending'
      case 1: return 'loading'
      case 2: return 'active'
      case 3: return 'failed'
      case 4: return 'disabled'
      case 5: return 'unloading'
      default: return undefined
    }
  }
  return undefined
}

function normalizePhase(raw: unknown, enabled: boolean, fiber?: unknown): PluginPhase {
  if (raw === 'disabled' || !enabled) return 'disabled'
  if (typeof raw === 'string' && PLUGIN_PHASES.has(raw as PluginPhase)) return raw as PluginPhase
  const fromFiber = phaseFromFiber(fiber)
  if (fromFiber !== undefined) return fromFiber
  if (typeof raw === 'number') {
    const fromNumeric = phaseFromFiber({ state: raw })
    if (fromNumeric !== undefined) return fromNumeric
  }
  return enabled ? 'unknown' : 'disabled'
}

function formatError(raw: unknown): string | undefined {
  if (raw === undefined || raw === null) return undefined
  if (typeof raw === 'string') return optionalText(raw, 500)
  if (raw instanceof Error) return optionalText(raw.message, 500)
  if (typeof raw === 'object') {
    const record = raw as Record<string, unknown>
    const code = optionalText(record.code, 80)
    const diagnostic = optionalText(record.diagnostic, 400) ?? optionalText(record.message, 400)
    if (code !== undefined && diagnostic !== undefined) return optionalText(`${code}: ${diagnostic}`, 500)
    if (diagnostic !== undefined) return diagnostic
    if (code !== undefined) return code
  }
  const fallback = optionalText(String(raw), 500)
  return fallback
}

function safeArray(value: unknown, max: number): string[] {
  if (!Array.isArray(value)) return []
  const out: string[] = []
  for (const item of value) {
    if (out.length >= max) break
    const raw = typeof item === 'string'
      ? item
      : item !== null && typeof item === 'object' && typeof (item as Record<string, unknown>).rowId === 'string'
        ? (item as Record<string, unknown>).rowId as string
        : undefined
    if (raw === undefined) continue
    const text = optionalText(raw, 200)
    if (text !== undefined) out.push(text)
  }
  return out
}

function probeHmrActive(ctx: unknown): boolean {
  const hmr = serviceOf(ctx, 'hmr')
  if (hmr === undefined || hmr === null || hmr === false) return false
  if (hmr === true) return true
  if (typeof hmr === 'object') {
    const record = hmr as Record<string, unknown>
    if (typeof record.active === 'boolean') return record.active
    if (typeof record.enabled === 'boolean') return record.enabled
    if (record.closing === true) return false
    const state = record.state
    if (typeof state === 'string') {
      const value = state.toLowerCase()
      if (value === 'active' || value === 'running' || value === 'ready') return true
      if (value === 'disabled' || value === 'disposed' || value === 'failed' || value === 'closed') return false
    }
    if (typeof state === 'number') return state === 2
    const fiberState = (record.ctx as Record<string, any> | undefined)?.fiber?.state
      ?? (record.fiber as Record<string, unknown> | undefined)?.state
    if (typeof fiberState === 'number') return fiberState === 2
    return true
  }
  return true
}

function probeProfileName(ctx: unknown): string | undefined {
  const profileContext = serviceOf(ctx, 'profileContext')
  if (profileContext !== null && typeof profileContext === 'object') {
    const name = optionalText((profileContext as Record<string, unknown>).name, 120)
    if (name !== undefined) return name
  }
  const direct = ctx !== null && typeof ctx === 'object'
    ? optionalText((ctx as Record<string, unknown>).profileName, 120)
    : undefined
  if (direct !== undefined) return direct
  const profile = serviceOf(ctx, 'profile')
  if (profile !== null && typeof profile === 'object') {
    return optionalText((profile as Record<string, unknown>).name, 120)
  }
  return undefined
}

function looksLikeBridgeModule(moduleName: unknown): boolean {
  const module = normalizeModule(moduleName)
  return module.full.includes('dsh-tui-bridge')
}

function buildBundleMaps(rawBundles: readonly unknown[]): {
  byEntry: Map<string, string>
  byModule: Map<string, string>
} {
  const byEntry = new Map<string, string>()
  const byModule = new Map<string, string>()
  for (const raw of rawBundles) {
    if (raw === null || typeof raw !== 'object') continue
    const bundle = raw as Record<string, unknown>
    const name = optionalText(bundle.name, 200)
    if (name === undefined) continue
    const rows = Array.isArray(bundle.rows) ? bundle.rows : []
    for (const rowRaw of rows) {
      if (rowRaw === null || typeof rowRaw !== 'object') continue
      const row = rowRaw as Record<string, unknown>
      if (typeof row.entryId === 'string' && row.entryId.length > 0) {
        const keys = idCandidates({ id: row.entryId })
        for (const key of keys) if (!byEntry.has(key)) byEntry.set(key, name)
      }
      if (typeof row.moduleName === 'string') {
        const module = normalizeModule(row.moduleName)
        if (module.full.length > 0 && !byModule.has(module.full)) byModule.set(module.full, name)
        if (module.packageName !== undefined && !byModule.has(module.packageName)) byModule.set(module.packageName, name)
      }
    }
  }
  return { byEntry, byModule }
}

function sourceForPlugin(
  idRaw: string,
  patchIdRaw: string | undefined,
  moduleRaw: string,
  maps: { byEntry: Map<string, string>; byModule: Map<string, string> },
): string {
  for (const key of idCandidates({ id: idRaw, ...(patchIdRaw === undefined ? {} : { patchId: patchIdRaw }) })) {
    const bundleName = maps.byEntry.get(key)
    if (bundleName !== undefined) return bundleName
  }
  const module = normalizeModule(moduleRaw)
  if (module.full.length > 0) {
    const bundleName = maps.byModule.get(module.full)
      ?? (module.packageName === undefined ? undefined : maps.byModule.get(module.packageName))
    if (bundleName !== undefined) return bundleName
  }
  if (looksLikeBridgeModule(moduleRaw)) return 'overlay'
  const ids = idCandidates({ id: idRaw })
  if (ids.some(id => id === 'dsh-tui-bridge' || id === 'sdk-app-startup' || id === 'sdk-jsonrpc-server')) {
    return 'overlay'
  }
  return 'profile'
}

function mapPluginRow(
  raw: unknown,
  maps: { byEntry: Map<string, string>; byModule: Map<string, string> },
  fallback: boolean,
): PluginRow | undefined {
  if (raw === null || typeof raw !== 'object') return undefined
  const record = raw as Record<string, unknown>
  const rawId = typeof record.entryId === 'string'
    ? record.entryId
    : typeof record.id === 'string'
      ? record.id
      : typeof record.options === 'object' && record.options !== null && typeof (record.options as Record<string, unknown>).id === 'string'
        ? (record.options as Record<string, unknown>).id as string
        : ''
  const rawModule = typeof record.moduleName === 'string'
    ? record.moduleName
    : typeof record.name === 'string'
      ? record.name
      : typeof record.options === 'object' && record.options !== null && typeof (record.options as Record<string, unknown>).name === 'string'
        ? (record.options as Record<string, unknown>).name as string
        : ''
  const id = cleanText(rawId, 200)
  const name = cleanText(rawModule, 200)
  if (id.length === 0 || name.length === 0) return undefined
  const patchIdRaw = !fallback && typeof record.patchId === 'string' ? record.patchId : undefined
  const patchId = patchIdRaw === undefined ? undefined : optionalText(patchIdRaw, 200)
  const meta = record.meta !== null && typeof record.meta === 'object' && !Array.isArray(record.meta)
    ? record.meta as Record<string, unknown>
    : undefined
  const title = optionalText(localizedText(meta?.title), 160)
  const description = optionalText(localizedText(meta?.description), 500)
  const enabled = typeof record.enabled === 'boolean'
    ? record.enabled
    : record.disabled !== true
  const fiber = record.fiber ?? (record.options as Record<string, unknown> | undefined)?.fiber
  const phase = normalizePhase(record.fiberPhase ?? record.phase, enabled, fiber)
  const protection = classifyPluginProtection({
    id: rawId,
    ...(patchIdRaw === undefined ? {} : { patchId: patchIdRaw }),
    moduleName: rawModule,
    readOnlyReason: record.readOnlyReason,
  })
  const fiberRecord = fiber !== null && typeof fiber === 'object' ? fiber as Record<string, unknown> : undefined
  const error = formatError(record.diagnostic ?? record.error ?? fiberRecord?.error)
    ?? optionalText(meta?.error, 500)
  const source = sourceForPlugin(rawId, patchIdRaw, rawModule, maps)
  return {
    id,
    ...(patchId === undefined ? {} : { patchId }),
    name,
    ...(title === undefined ? {} : { title }),
    ...(description === undefined ? {} : { description }),
    enabled,
    phase,
    tier: protection.tier,
    ...(protection.readOnlyReason === undefined ? {} : { readOnlyReason: protection.readOnlyReason }),
    ...(protection.confirmReason === undefined ? {} : { confirmReason: protection.confirmReason }),
    source,
    ...(error === undefined ? {} : { error }),
  }
}

function mapBundleRow(raw: unknown): PluginBundleRow | undefined {
  if (raw === null || typeof raw !== 'object') return undefined
  const record = raw as Record<string, unknown>
  const name = cleanText(record.name, 200)
  if (name.length === 0) return undefined
  const meta = record.meta !== null && typeof record.meta === 'object' && !Array.isArray(record.meta)
    ? record.meta as Record<string, unknown>
    : undefined
  const title = optionalText(localizedText(meta?.title), 160)
  const description = optionalText(localizedText(meta?.description), 500)
    ?? optionalText(record.description, 500)
  const version = optionalText(record.version, 80)
  const availability = optionalText(record.availability, 40)
  // A bundle shipped inside the DSH installation is already on disk for the profile to
  // enable: `installed` only means "declared as a profile dependency", so normalize the
  // installation-shipped case to installed/available for the picker and its callers.
  const installed = record.installed === true || availability === 'installation'
  const protection = classifyBundleProtection({ name: record.name, readOnlyReason: record.readOnlyReason })
  const rowIds = safeArray(record.rows ?? record.rowIds, MAX_ROW_IDS)
  const overrides = safeArray(record.overrides, MAX_ROW_IDS)
  const error = formatError(record.error) ?? optionalText(meta?.error, 500)
  return {
    name,
    ...(title === undefined ? {} : { title }),
    ...(description === undefined ? {} : { description }),
    ...(version === undefined ? {} : { version }),
    enabled: record.enabled === true,
    installed,
    official: record.official === true,
    ...(availability === undefined ? {} : { availability }),
    tier: protection.tier,
    ...(protection.readOnlyReason === undefined ? {} : { readOnlyReason: protection.readOnlyReason }),
    rowIds,
    overrides,
    ...(error === undefined ? {} : { error }),
  }
}

/**
 * `plugins/list`: collect sanitized plugin and bundle rows.
 *
 * The plugin manager's `listPlugins()` (and `listBundles()` when the bundle callables
 * are present) is the primary path; without it, the Cordis loader's `entries()` yields
 * a read-only row set (`writable: false`). Every DSH service read is defensive so a
 * profile without these services yields an empty, non-writable list instead of failing.
 */
export async function collectPlugins(ctx: unknown): Promise<PluginsListResult> {
  const pluginManager = serviceOf(ctx, 'pluginManager')
  const canListPlugins = hasFunction(pluginManager, 'listPlugins')
  const canSetPlugin = hasFunction(pluginManager, 'setPluginEnabled')
  const canListBundles = hasFunction(pluginManager, 'listBundles') && hasFunction(pluginManager, 'setBundleEnabled')
  const writable = canListPlugins && canSetPlugin
  const hmrActive = probeHmrActive(ctx)
  const profileName = probeProfileName(ctx)

  let rawPlugins: unknown[] = []
  let rawBundles: unknown[] = []
  let truncatedPlugins = false
  let truncatedBundles = false
  let fallback = false

  if (canListPlugins) {
    const listed = await Promise.resolve((pluginManager as { listPlugins: () => unknown }).listPlugins())
    const rows = Array.isArray(listed) ? listed : []
    if (rows.length > MAX_PLUGINS) {
      truncatedPlugins = true
      rawPlugins = rows.slice(0, MAX_PLUGINS)
    } else {
      rawPlugins = rows
    }
    if (canListBundles) {
      const listedBundles = await Promise.resolve((pluginManager as { listBundles: () => unknown }).listBundles())
      const bundles = Array.isArray(listedBundles) ? listedBundles : []
      if (bundles.length > MAX_BUNDLES) {
        truncatedBundles = true
        rawBundles = bundles
      } else {
        rawBundles = bundles
      }
    }
  } else {
    fallback = true
    const loader = serviceOf(ctx, 'loader')
    if (hasFunction(loader, 'entries')) {
      const iterable = await Promise.resolve((loader as { entries: () => unknown }).entries())
      if (iterable !== null && iterable !== undefined
        && (typeof (iterable as Iterable<unknown>)[Symbol.iterator] === 'function'
          || typeof (iterable as AsyncIterable<unknown>)[Symbol.asyncIterator] === 'function')) {
        for await (const entry of iterable as AsyncIterable<unknown>) {
          if (entry === null || typeof entry !== 'object') continue
          const record = entry as Record<string, unknown>
          const options = record.options !== null && typeof record.options === 'object'
            ? record.options as Record<string, unknown>
            : undefined
          if (options?.group === true || record.group === true) continue
          if (rawPlugins.length >= MAX_PLUGINS) {
            truncatedPlugins = true
            break
          }
          const entryId = typeof record.id === 'string' && record.id.length > 0
            ? record.id
            : typeof options?.id === 'string' ? options.id : ''
          const moduleName = typeof options?.name === 'string'
            ? options.name
            : typeof record.name === 'string' ? record.name : ''
          if (entryId.length === 0 || moduleName.length === 0) continue
          let disabled = options?.disabled === true
          try {
            if (typeof record.disabled === 'boolean') disabled = record.disabled || options?.disabled === true
          } catch { /* keep the options value */ }
          rawPlugins.push({
            entryId,
            moduleName,
            enabled: !disabled,
            ...(record.fiber === undefined ? {} : { fiber: record.fiber }),
            ...(typeof record.fiberPhase === 'string' ? { fiberPhase: record.fiberPhase } : {}),
            ...(record.diagnostic === undefined ? {} : { diagnostic: record.diagnostic }),
            ...(record.error === undefined ? {} : { error: record.error }),
            ...(record.readOnlyReason === undefined ? {} : { readOnlyReason: record.readOnlyReason }),
          })
        }
      }
    }
  }

  const maps = buildBundleMaps(rawBundles)
  const bundles: PluginBundleRow[] = []
  const bundleRows = rawBundles.length > MAX_BUNDLES ? rawBundles.slice(0, MAX_BUNDLES) : rawBundles
  for (const raw of bundleRows) {
    const row = mapBundleRow(raw)
    if (row !== undefined) bundles.push(row)
  }
  const plugins: PluginRow[] = []
  for (const raw of rawPlugins) {
    const row = mapPluginRow(raw, maps, fallback)
    if (row !== undefined) plugins.push(row)
  }

  const truncated: { bundles?: boolean; plugins?: boolean } = {}
  if (truncatedBundles) truncated.bundles = true
  if (truncatedPlugins) truncated.plugins = true
  return {
    writable,
    hmrActive,
    ...(profileName === undefined ? {} : { profileName }),
    bundles,
    plugins,
    ...(Object.keys(truncated).length === 0 ? {} : { truncated }),
  }
}

interface ValidatedMutationParams {
  target: string
  enabled: boolean
  confirm?: boolean
}

function validateMutationParams(
  params: unknown,
  targetKey: 'entryId' | 'name',
  method: string,
): ValidatedMutationParams {
  if (params === null || typeof params !== 'object' || Array.isArray(params)) {
    throw new TypeError(`${method} needs a params object`)
  }
  const record = params as Record<string, unknown>
  const targetRaw = record[targetKey]
  if (typeof targetRaw !== 'string' || targetRaw.trim().length === 0) {
    throw new TypeError(`${method} needs a non-empty ${targetKey} string`)
  }
  if (typeof record.enabled !== 'boolean') {
    throw new TypeError(`${method} needs an enabled boolean`)
  }
  if (record.confirm !== undefined && typeof record.confirm !== 'boolean') {
    throw new TypeError(`${method} confirm must be a boolean`)
  }
  return {
    target: targetRaw.trim(),
    enabled: record.enabled,
    ...(record.confirm === undefined ? {} : { confirm: record.confirm }),
  }
}

function mutationResult(rawResult: unknown, capabilities: BridgeCapabilities): PluginMutationResult {
  const record = rawResult !== null && typeof rawResult === 'object' && !Array.isArray(rawResult)
    ? rawResult as Record<string, unknown>
    : {}
  const changed = record.changed === true
  const rawApplication = record.application
  const restartReason = optionalText(record.restartReason, 80)
  const warnings = Array.isArray(record.warnings)
    ? record.warnings
      .map(item => optionalText(item, 300))
      .filter((item): item is string => item !== undefined)
      .slice(0, MAX_WARNINGS)
    : []
  const error = formatError(record.error)
  const application: PluginChangeApplication = typeof rawApplication === 'string'
    && APPLICATIONS.has(rawApplication as PluginChangeApplication)
    ? rawApplication as PluginChangeApplication
    : error !== undefined ? 'failed' : 'applied'
  return {
    ok: true,
    changed,
    application,
    ...(restartReason === undefined ? {} : { restartReason }),
    ...(warnings.length === 0 ? {} : { warnings }),
    ...(error === undefined ? {} : { error }),
    capabilities,
  }
}

/**
 * `plugins/set-enabled`: validate, enforce the protection guard on the current row, then
 * delegate persistence/application to the plugin manager and return fresh capabilities.
 */
export async function setPluginEnabled(ctx: unknown, params: unknown): Promise<PluginMutationResult> {
  const { target, enabled, confirm } = validateMutationParams(params, 'entryId', BRIDGE_METHODS.pluginsSetEnabled)
  const pluginManager = serviceOf(ctx, 'pluginManager')
  if (!hasFunction(pluginManager, 'listPlugins') || !hasFunction(pluginManager, 'setPluginEnabled')) {
    throw new Error(`${BRIDGE_METHODS.pluginsSetEnabled} needs the pluginManager service in this profile`)
  }
  const listed = await Promise.resolve((pluginManager as { listPlugins: () => unknown }).listPlugins())
  const rows = Array.isArray(listed) ? listed : []
  let rawRow: Record<string, unknown> | undefined
  for (const raw of rows) {
    if (raw === null || typeof raw !== 'object') continue
    const record = raw as Record<string, unknown>
    const entryId = typeof record.entryId === 'string' ? record.entryId : typeof record.id === 'string' ? record.id : ''
    const patchId = typeof record.patchId === 'string' ? record.patchId : ''
    if (entryId === target || patchId === target) {
      rawRow = record
      break
    }
  }
  if (rawRow === undefined) throw new Error(`unknown plugin entry ${cleanText(target, 200)}`)
  const rawId = typeof rawRow.entryId === 'string' && rawRow.entryId.length > 0
    ? rawRow.entryId
    : typeof rawRow.id === 'string' && rawRow.id.length > 0
      ? rawRow.id
      : target
  const rawModule = typeof rawRow.moduleName === 'string'
    ? rawRow.moduleName
    : typeof rawRow.name === 'string' ? rawRow.name : ''
  const protection = classifyPluginProtection({
    id: rawId,
    ...(typeof rawRow.patchId === 'string' ? { patchId: rawRow.patchId } : {}),
    moduleName: rawModule,
    readOnlyReason: rawRow.readOnlyReason,
  })
  const label = `${cleanText(rawId, 120)}${rawModule.length > 0 ? ` (${cleanText(rawModule, 160)})` : ''}`
  if (protection.tier === 'locked') {
    const reason = protection.readOnlyReason === undefined ? '' : ` [${protection.readOnlyReason}]`
    throw new Error(`plugin ${label} is locked${reason} and cannot be changed`)
  }
  if (protection.tier === 'confirm' && enabled === false && confirm !== true) {
    throw new Error(`disabling plugin ${label} requires confirmation; pass confirm: true (${protection.confirmReason ?? 'protected plugin'})`)
  }
  const result = await Promise.resolve(
    (pluginManager as { setPluginEnabled: (id: string, enabled: boolean) => unknown }).setPluginEnabled(rawId, enabled),
  )
  return mutationResult(result, bridgeCapabilities(ctx))
}

/**
 * `plugins/set-bundle-enabled`: validate, refuse locked core/read-only bundles, then
 * delegate persistence/application to the plugin manager and return fresh capabilities.
 */
export async function setBundleEnabled(ctx: unknown, params: unknown): Promise<PluginMutationResult> {
  const { target, enabled } = validateMutationParams(params, 'name', BRIDGE_METHODS.pluginsSetBundleEnabled)
  const pluginManager = serviceOf(ctx, 'pluginManager')
  if (!hasFunction(pluginManager, 'listBundles') || !hasFunction(pluginManager, 'setBundleEnabled')) {
    throw new Error(`${BRIDGE_METHODS.pluginsSetBundleEnabled} needs the pluginManager service with bundle support in this profile`)
  }
  const listed = await Promise.resolve((pluginManager as { listBundles: () => unknown }).listBundles())
  const rows = Array.isArray(listed) ? listed : []
  let rawRow: Record<string, unknown> | undefined
  for (const raw of rows) {
    if (raw === null || typeof raw !== 'object') continue
    const record = raw as Record<string, unknown>
    if (typeof record.name === 'string' && record.name === target) {
      rawRow = record
      break
    }
  }
  if (rawRow === undefined) throw new Error(`unknown bundle ${cleanText(target, 200)}`)
  const rawName = typeof rawRow.name === 'string' && rawRow.name.length > 0 ? rawRow.name : target
  const protection = classifyBundleProtection({ name: rawName, readOnlyReason: rawRow.readOnlyReason })
  if (protection.tier === 'locked') {
    const reason = protection.readOnlyReason === undefined ? '' : ` [${protection.readOnlyReason}]`
    throw new Error(`bundle ${cleanText(rawName, 200)} is locked${reason} and cannot be changed`)
  }
  const result = await Promise.resolve(
    (pluginManager as { setBundleEnabled: (name: string, enabled: boolean) => unknown }).setBundleEnabled(rawName, enabled),
  )
  return mutationResult(result, bridgeCapabilities(ctx))
}
