/**
 * Declarative theme configuration from `~/.config/dsh-tui/config.toml` (v0.6.3).
 *
 * The TUI's human-edited config file may carry two optional tables beside `default` and
 * `profiles`:
 *
 * ```toml
 * [ui]
 * theme = "auto"            # or any theme id / display name / `auto`
 * darkTheme = "catppuccin-mocha"   # the pair `auto` uses on a dark terminal
 * lightTheme = "catppuccin-latte"  # …and on a light one
 * rail = "freehand"         # freehand | spineless
 * timelineRail = "auto"     # auto | off
 * banner = "full"           # full | compact | hidden
 * density = "comfortable"   # comfortable | compact
 * footer = "full"           # full | minimal
 * timestamps = false        # show local HH:MM on user turns (true | false)
 * notify = "auto"           # auto | off | bel | osc9 | osc777
 *
 * [themes.my-tokyo]
 * name = "My Tokyo"
 * description = "Tokyo Night with warmer accent"
 * extends = "tokyo-night"   # built-in base (default: "dark" or "light" per polarity)
 * polarity = "dark"         # dark | light | adaptive
 * accent = "#FF9E64"
 * ```
 *
 * This module is loaded ONLY by the interactive TUI startup: the CLI fast paths
 * (`dst --version`, `dst exec`, `probe`, `raw`) never import it, so reading and validating
 * the declarative config costs nothing on those paths.
 *
 * Nothing here throws: a malformed file, an oversized file, an unknown key or an invalid
 * colour is collected as a plain warning string for the TUI to surface as a notice, and
 * only the offending custom theme (or `[ui]` key) is skipped. A deleted custom theme simply
 * disappears from the registry — `resolveThemeEntry` then resolves the stale saved id the
 * same way it resolves `auto`, without touching `preferences.json`.
 */
import { existsSync, readFileSync, statSync } from 'node:fs'
import { parse as parseToml } from 'smol-toml'
import { configPath } from '../config.js'
import { NOTIFY_MODES, isNotifyMode, type NotifyMode } from '../core/notify.js'
import {
  BUILTIN_THEMES,
  PALETTE_TOKEN_KEYS,
  findTheme,
  isHexColor,
  registerPalettePolarity,
  type AutoThemePair,
  type BannerStyle,
  type DensityStyle,
  type FooterStyle,
  type Palette,
  type ThemeMeta,
  type ThemePolarity,
  type TimelineRailMode,
  type TurnRailStyle,
} from './theme.js'

/** Most custom themes one config file may declare; entries beyond this are ignored. */
export const MAX_CUSTOM_THEMES = 64
/** Largest `config.toml` the theme loader reads (256 KiB): a bigger file is skipped whole. */
export const MAX_THEME_CONFIG_BYTES = 256 * 1024

/** A custom theme id has the same shape a stored theme id may take in `preferences.json`. */
const THEME_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/i

/** Every key a `[themes.<name>]` table may carry: metadata plus the 26 palette tokens. */
const THEME_META_KEYS = ['name', 'description', 'extends', 'polarity'] as const

const POLARITIES: readonly ThemePolarity[] = ['dark', 'light', 'adaptive']

/** The layout knobs `[ui]` may set, with their allowed values. */
const LAYOUT_ENUMS: Record<'rail' | 'timelineRail' | 'banner' | 'density' | 'footer', readonly string[]> = {
  rail: ['freehand', 'spineless'],
  timelineRail: ['auto', 'off'],
  banner: ['full', 'compact', 'hidden'],
  density: ['comfortable', 'compact'],
  footer: ['full', 'minimal'],
}

const UI_THEME_KEYS = ['theme', 'darkTheme', 'lightTheme'] as const
const UI_KEYS: readonly string[] = [...UI_THEME_KEYS, 'timestamps', 'notify', ...Object.keys(LAYOUT_ENUMS)]

/**
 * The validated `[ui]` defaults of one config file. Theme values are canonical theme ids
 * (resolved against the registry this load produced); `theme` may also be `auto`.
 */
export interface UiDefaults {
  theme?: string
  darkTheme?: string
  lightTheme?: string
  rail?: TurnRailStyle
  timelineRail?: TimelineRailMode
  banner?: BannerStyle
  density?: DensityStyle
  footer?: FooterStyle
  /** Optional per-turn local timestamp labels (`false` when missing). */
  timestamps?: boolean
  /** Terminal notification mode (`auto` when missing or invalid). */
  notify?: NotifyMode
}

/** The result of one lazy theme-config load. */
export interface ThemeConfigResult {
  /**
   * The registry themes resolve against: every built-in in `/theme` menu order, then the
   * custom themes that validated, in the order the config declares them.
   */
  registry: ThemeMeta[]
  /** Validated `[ui]` defaults; absent keys keep their built-in defaults. */
  ui: UiDefaults
  /** The `auto` dark/light pairing from `[ui]`, ready for `resolveThemeEntry`. */
  autoPair: AutoThemePair
  /** The custom themes that loaded, keyed by id. */
  custom: Map<string, ThemeMeta>
  /** Non-fatal warnings for skipped entries and invalid keys (empty on a clean config). */
  warnings: string[]
}

/** What {@link loadThemeConfig} needs from the filesystem (injectable for offline diagnostics). */
export interface ThemeConfigIo {
  exists(path: string): boolean
  size(path: string): number
  read(path: string): string
}

const DEFAULT_THEME_CONFIG_IO: ThemeConfigIo = {
  exists: path => existsSync(path),
  size: path => statSync(path).size,
  read: path => readFileSync(path, 'utf8'),
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** Normalise a theme lookup key the way `findTheme` does: lowercase, alphanumerics only. */
function lookupKey(raw: string): string {
  return String(raw ?? '').trim().toLowerCase().replace(/[^a-z0-9]/g, '')
}

/** A trimmed non-empty string, or `undefined` when the value is absent or blank. */
function trimmedString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed.length === 0 ? undefined : trimmed
}

interface CustomThemeSpec {
  id: string
  /** The table as declared, for error messages and field validation. */
  raw: Record<string, unknown>
  name?: string
  description?: string
  extends?: string
  polarity?: ThemePolarity
  paletteOverrides: Partial<Record<keyof Palette, string>>
}

/**
 * Validate one `[themes.<name>]` table's own shape (id, keys, field types, hex tokens).
 * Returns a warning reason instead of the spec when the entry cannot be built.
 */
function readCustomThemeSpec(rawId: string, raw: unknown): { spec?: CustomThemeSpec; reason?: string } {
  const id = rawId.trim()
  if (!THEME_ID_PATTERN.test(id)) {
    return { reason: `"${id}" is not a valid theme id (letters, digits, - and _ only, up to 64 chars)` }
  }
  if (id.toLowerCase() === 'auto') return { reason: '"auto" is reserved for terminal-following mode' }
  if (findTheme(id, BUILTIN_THEMES) !== undefined) {
    return { reason: `reuses the built-in theme "${findTheme(id, BUILTIN_THEMES)?.id ?? id}"` }
  }
  if (!isRecord(raw)) return { reason: 'must be a table' }
  const allowed = new Set<string>([...THEME_META_KEYS, ...PALETTE_TOKEN_KEYS])
  for (const key of Object.keys(raw)) {
    if (!allowed.has(key)) {
      const list = `${THEME_META_KEYS.join(', ')} or a palette token`
      return { reason: `unknown key "${key}" (allowed: ${list})` }
    }
  }
  const spec: CustomThemeSpec = { id, raw, paletteOverrides: {} }
  if (raw.name !== undefined) {
    const name = trimmedString(raw.name)
    if (name === undefined) return { reason: '"name" must be a non-empty string' }
    spec.name = name
  }
  if (raw.description !== undefined) {
    if (typeof raw.description !== 'string') return { reason: '"description" must be a string' }
    spec.description = raw.description
  }
  if (raw.extends !== undefined) {
    const base = trimmedString(raw.extends)
    if (base === undefined) return { reason: '"extends" must be a non-empty string' }
    spec.extends = base
  }
  if (raw.polarity !== undefined) {
    const polarity = trimmedString(raw.polarity)
    if (polarity === undefined || !(POLARITIES as readonly string[]).includes(polarity)) {
      return { reason: `"polarity" must be one of ${POLARITIES.join(', ')}` }
    }
    spec.polarity = polarity as ThemePolarity
  }
  for (const token of PALETTE_TOKEN_KEYS) {
    const value = raw[token]
    if (value === undefined) continue
    if (typeof value !== 'string' || !isHexColor(value)) {
      return { reason: `"${token}" must be a #RRGGBB hex colour (got ${JSON.stringify(value)})` }
    }
    spec.paletteOverrides[token] = value
  }
  return { spec }
}

/**
 * Build the custom themes of one config file, resolving `extends` (against built-ins or
 * another custom theme) with cycle detection.
 *
 * Returns the validated themes in declaration order plus one warning per skipped entry.
 */
function buildCustomThemes(
  rawThemes: Record<string, unknown>,
  file: string,
): { themes: ThemeMeta[]; warnings: string[] } {
  const warnings: string[] = []
  const specs: CustomThemeSpec[] = []
  const specByKey = new Map<string, CustomThemeSpec>()
  let truncated = false
  let accepted = 0
  for (const [rawId, raw] of Object.entries(rawThemes)) {
    if (accepted >= MAX_CUSTOM_THEMES) {
      truncated = true
      break
    }
    const { spec, reason } = readCustomThemeSpec(rawId, raw)
    if (spec === undefined) {
      warnings.push(`config ${file}: themes.${rawId.trim()}: ${reason ?? 'invalid entry'} — skipped`)
      continue
    }
    const key = lookupKey(spec.id)
    const duplicate = specByKey.get(key)
    if (duplicate !== undefined) {
      warnings.push(`config ${file}: themes.${spec.id}: duplicates themes.${duplicate.id} — skipped`)
      continue
    }
    specByKey.set(key, spec)
    specs.push(spec)
    accepted += 1
  }
  if (truncated) {
    warnings.push(`config ${file}: at most ${MAX_CUSTOM_THEMES} custom themes are loaded; later entries were ignored`)
  }

  const built: ThemeMeta[] = []
  const resolved = new Map<string, ThemeMeta | { error: string }>()
  const visiting = new Set<string>()

  /** Build one custom theme (or the reason it could not be built), resolving its base. */
  const build = (spec: CustomThemeSpec): ThemeMeta | { error: string } => {
    const key = lookupKey(spec.id)
    const seen = resolved.get(key)
    if (seen !== undefined) return seen
    if (visiting.has(key)) return { error: 'extends cycle' }
    visiting.add(key)
    let base: ThemeMeta | undefined
    if (spec.extends !== undefined) {
      base = findTheme(spec.extends, BUILTIN_THEMES)
      if (base === undefined) {
        const customKey = lookupKey(spec.extends)
        const target = specByKey.get(customKey)
        if (target === undefined) {
          visiting.delete(key)
          const missing: { error: string } = { error: `extends "${spec.extends}" does not name a built-in or custom theme` }
          resolved.set(key, missing)
          return missing
        }
        const builtBase = build(target)
        if ('error' in builtBase) {
          visiting.delete(key)
          const failed: { error: string } = {
            error: builtBase.error === 'extends cycle'
              ? `extends cycle through "${target.id}"`
              : `extends "${target.id}": ${builtBase.error}`,
          }
          resolved.set(key, failed)
          return failed
        }
        base = builtBase
      }
    } else {
      // No explicit base: the polarity picks the default FreeHand palette to extend.
      const fallbackId = spec.polarity === 'light' ? 'light' : 'dark'
      base = findTheme(fallbackId, BUILTIN_THEMES)
    }
    visiting.delete(key)
    const polarity: ThemePolarity = spec.polarity ?? base?.polarity ?? 'dark'
    const palette = { ...(base?.palette as Palette) }
    for (const token of PALETTE_TOKEN_KEYS) {
      const override = spec.paletteOverrides[token]
      if (override !== undefined) palette[token] = override
    }
    const ansi = !PALETTE_TOKEN_KEYS.every(token => isHexColor(palette[token]))
    const meta: ThemeMeta = {
      id: spec.id,
      name: spec.name ?? spec.id,
      description: spec.description ?? `Custom theme based on ${base?.name ?? 'FreeHand Dark'}`,
      polarity,
      palette,
      ...(ansi ? { ansi: true } : {}),
    }
    // A custom theme extending `ansi` carries ANSI tokens (and `''` for terminal default), so
    // `isDark` cannot grade it by luma: declare its polarity the way BUILTIN_THEMES does.
    registerPalettePolarity(meta.palette, meta.polarity)
    resolved.set(key, meta)
    return meta
  }

  for (const spec of specs) {
    const result = build(spec)
    if ('error' in result) {
      warnings.push(`config ${file}: themes.${spec.id}: ${result.error} — skipped`)
      continue
    }
    built.push(result)
  }
  return { themes: built, warnings }
}

/** Validate the optional `[ui]` table against the final registry. */
function parseUiDefaults(
  rawUi: unknown,
  registry: readonly ThemeMeta[],
  file: string,
): { ui: UiDefaults; warnings: string[] } {
  const ui: UiDefaults = {}
  const warnings: string[] = []
  if (!isRecord(rawUi)) {
    warnings.push(`config ${file}: "ui" must be a table — ignored`)
    return { ui, warnings }
  }
  for (const key of Object.keys(rawUi)) {
    if (!UI_KEYS.includes(key)) {
      warnings.push(`config ${file}: ui.${key}: unknown key (allowed: ${UI_KEYS.join(', ')}) — ignored`)
    }
  }
  for (const key of UI_THEME_KEYS) {
    const value = rawUi[key]
    if (value === undefined) continue
    if (typeof value !== 'string' || value.trim().length === 0) {
      warnings.push(`config ${file}: ui.${key}: must be a theme id or name — ignored`)
      continue
    }
    if (key === 'theme' && lookupKey(value) === 'auto') {
      ui.theme = 'auto'
      continue
    }
    const found = findTheme(value, registry)
    if (found === undefined) {
      warnings.push(`config ${file}: ui.${key}: unknown theme "${value.trim()}" — ignored`)
      continue
    }
    if (key === 'theme') ui.theme = found.id
    else if (key === 'darkTheme') ui.darkTheme = found.id
    else ui.lightTheme = found.id
  }
  for (const key of Object.keys(LAYOUT_ENUMS) as Array<keyof typeof LAYOUT_ENUMS>) {
    const value = rawUi[key]
    if (value === undefined) continue
    const allowed = LAYOUT_ENUMS[key]
    if (typeof value !== 'string' || !allowed.includes(value)) {
      warnings.push(`config ${file}: ui.${key}: must be one of ${allowed.join(', ')} (got ${JSON.stringify(value)}) — ignored`)
      continue
    }
    switch (key) {
      case 'rail': ui.rail = value as TurnRailStyle; break
      case 'timelineRail': ui.timelineRail = value as TimelineRailMode; break
      case 'banner': ui.banner = value as BannerStyle; break
      case 'density': ui.density = value as DensityStyle; break
      case 'footer': ui.footer = value as FooterStyle; break
    }
  }
  if (rawUi.notify !== undefined) {
    if (isNotifyMode(rawUi.notify)) {
      ui.notify = rawUi.notify
    } else {
      warnings.push(`config ${file}: ui.notify: must be one of ${NOTIFY_MODES.join(', ')} (got ${JSON.stringify(rawUi.notify)}) — falling back to auto`)
      ui.notify = 'auto'
    }
  }
  if (rawUi.timestamps !== undefined) {
    if (typeof rawUi.timestamps === 'boolean') {
      ui.timestamps = rawUi.timestamps
    } else {
      warnings.push(`config ${file}: ui.timestamps: must be true or false (got ${JSON.stringify(rawUi.timestamps)}) — ignored`)
    }
  }
  return { ui, warnings }
}

/**
 * Load the declarative theme configuration for the TUI.
 *
 * Reads `~/.config/dsh-tui/config.toml` (the same file `src/config.ts` uses) and returns the
 * built-in registry extended with the validated `[themes.<name>]` entries, the validated
 * `[ui]` defaults and any non-fatal warnings. Never throws: a missing file yields the
 * built-ins alone, and a malformed, unreadable or oversized file yields the built-ins plus
 * one warning.
 *
 * @param env environment for the config path (`XDG_CONFIG_HOME` / `HOME`)
 */
export function loadThemeConfig(
  env: NodeJS.ProcessEnv = process.env,
  io: ThemeConfigIo = DEFAULT_THEME_CONFIG_IO,
): ThemeConfigResult {
  const registry: ThemeMeta[] = [...BUILTIN_THEMES]
  const custom = new Map<string, ThemeMeta>()
  const warnings: string[] = []
  const result = (): ThemeConfigResult => ({
    registry,
    ui: {},
    autoPair: {},
    custom,
    warnings,
  })
  const file = configPath(env)
  if (!io.exists(file)) return result()
  try {
    if (io.size(file) > MAX_THEME_CONFIG_BYTES) {
      warnings.push(`config ${file}: larger than ${MAX_THEME_CONFIG_BYTES / 1024} KiB — custom themes and [ui] defaults ignored`)
      return result()
    }
  } catch (error) {
    warnings.push(`config ${file}: could not be read (${error instanceof Error ? error.message : String(error)}) — custom themes and [ui] defaults ignored`)
    return result()
  }
  let doc: unknown
  try {
    doc = parseToml(io.read(file))
  } catch (error) {
    warnings.push(`config ${file}: could not be parsed (${error instanceof Error ? error.message : String(error)}) — using built-in themes only`)
    return result()
  }
  if (!isRecord(doc)) {
    warnings.push(`config ${file}: expected a TOML table — using built-in themes only`)
    return result()
  }
  if (doc.themes !== undefined) {
    if (!isRecord(doc.themes)) {
      warnings.push(`config ${file}: "themes" must be a table — ignored`)
    } else {
      const { themes, warnings: themeWarnings } = buildCustomThemes(doc.themes, file)
      for (const theme of themes) {
        custom.set(theme.id, theme)
        registry.push(theme)
      }
      warnings.push(...themeWarnings)
    }
  }
  let ui: UiDefaults = {}
  if (doc.ui !== undefined) {
    const parsed = parseUiDefaults(doc.ui, registry, file)
    ui = parsed.ui
    warnings.push(...parsed.warnings)
  }
  const autoPair: AutoThemePair = {
    ...(ui.darkTheme === undefined ? {} : { darkTheme: ui.darkTheme }),
    ...(ui.lightTheme === undefined ? {} : { lightTheme: ui.lightTheme }),
  }
  return { registry, ui, autoPair, custom, warnings }
}
