import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
import { parse as parseToml } from 'smol-toml'
import type { ResolvedTarget, TargetSpec } from './types.js'

/** Built-in targets: a name maps to a dsh profile. User config extends or overrides them. */
export const BUILTIN_TARGETS: Record<string, TargetSpec> = {
  'dsh-tui': { profile: 'dsh-tui' },
  flare: { profile: 'flare' },
}

export function envHome(env: NodeJS.ProcessEnv): string {
  return env.HOME ?? homedir()
}

export function configPath(env: NodeJS.ProcessEnv = process.env): string {
  const base = env.XDG_CONFIG_HOME ?? join(envHome(env), '.config')
  return join(base, 'dsh-tui', 'config.toml')
}

export function expandHome(path: string, env: NodeJS.ProcessEnv = process.env): string {
  if (path === '~') return envHome(env)
  if (path.startsWith('~/')) return join(envHome(env), path.slice(2))
  return path
}

const TARGET_KEYS = ['profile', 'cwd', 'dshHome', 'provider', 'model', 'effort', 'patches', 'env'] as const
const STRING_KEYS = ['profile', 'cwd', 'dshHome', 'provider', 'model', 'effort'] as const

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function validateTargetSpec(name: string, raw: Record<string, unknown>, file: string): TargetSpec {
  const where = `config ${file}: targets.${name}`
  for (const key of Object.keys(raw)) {
    if (!(TARGET_KEYS as readonly string[]).includes(key)) {
      throw new Error(`${where}: unknown key "${key}" (allowed: ${TARGET_KEYS.join(', ')})`)
    }
  }
  for (const key of STRING_KEYS) {
    if (raw[key] !== undefined && typeof raw[key] !== 'string') throw new Error(`${where}.${key} must be a string`)
  }
  if (raw.patches !== undefined && (!Array.isArray(raw.patches) || !raw.patches.every(entry => typeof entry === 'string'))) {
    throw new Error(`${where}.patches must be an array of strings`)
  }
  if (raw.env !== undefined) {
    if (!isRecord(raw.env) || !Object.values(raw.env).every(value => typeof value === 'string')) {
      throw new Error(`${where}.env must be a table of string values`)
    }
  }
  return raw as unknown as TargetSpec
}

/** The trimmed string, or `undefined` when it is absent or blank. */
function nonEmpty(value: string | undefined): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed.length === 0 ? undefined : trimmed
}

interface LoadedConfig {
  targets: Record<string, TargetSpec>
  /** The top-level `default` target name, when the config names one. */
  defaultName?: string
}

/**
 * Parse and validate one config.toml body: the built-in plus user targets, and the
 * top-level `default` target name (`default = "flare"`).
 */
function parseConfigText(text: string, file: string): LoadedConfig {
  const targets: Record<string, TargetSpec> = {}
  for (const [name, spec] of Object.entries(BUILTIN_TARGETS)) targets[name] = { ...spec }
  let doc: unknown
  try {
    doc = parseToml(text)
  } catch (error) {
    throw new Error(`config ${file}: ${error instanceof Error ? error.message : String(error)}`)
  }
  if (!isRecord(doc)) throw new Error(`config ${file}: expected a TOML table`)
  let defaultName: string | undefined
  if (doc.default !== undefined) {
    if (typeof doc.default !== 'string' || doc.default.trim().length === 0) {
      throw new Error(`config ${file}: "default" must be a non-empty string`)
    }
    defaultName = doc.default.trim()
  }
  const rawTargets = doc.targets
  if (rawTargets !== undefined) {
    if (!isRecord(rawTargets)) throw new Error(`config ${file}: "targets" must be a table`)
    for (const [name, rawSpec] of Object.entries(rawTargets)) {
      if (name.trim().length === 0) throw new Error(`config ${file}: target names must be non-empty`)
      if (!isRecord(rawSpec)) throw new Error(`config ${file}: targets.${name} must be a table`)
      const spec = validateTargetSpec(name, rawSpec, file)
      targets[name] = { ...(targets[name] ?? {}), ...spec }
    }
  }
  return defaultName === undefined ? { targets } : { targets, defaultName }
}

/**
 * Read the user config once: the built-in plus user targets, and the top-level `default`
 * target name (`default = "flare"`).
 *
 * A missing file is an empty config (the built-ins alone). A malformed file, an invalid
 * target entry or a non-string / blank `default` throws with the config path, so a typo in
 * the file is reported before `dsh` is spawned instead of being silently ignored.
 */
function loadConfig(env: NodeJS.ProcessEnv): LoadedConfig {
  const file = configPath(env)
  if (!existsSync(file)) {
    const targets: Record<string, TargetSpec> = {}
    for (const [name, spec] of Object.entries(BUILTIN_TARGETS)) targets[name] = { ...spec }
    return { targets }
  }
  return parseConfigText(readFileSync(file, 'utf8'), file)
}

/**
 * Validate one config.toml body without touching the filesystem: returns the same error
 * `dst` would report for a malformed file/target table, or `undefined` when it is clean.
 */
export function validateConfigText(text: string, file: string): string | undefined {
  try {
    parseConfigText(text, file)
    return undefined
  } catch (error) {
    return error instanceof Error ? error.message : String(error)
  }
}

export function loadTargets(env: NodeJS.ProcessEnv = process.env): Record<string, TargetSpec> {
  return loadConfig(env).targets
}

/**
 * The target name the user config's top-level `default` names, or `undefined` when the
 * config sets none (or has no config file at all).
 */
export function loadConfigDefault(env: NodeJS.ProcessEnv = process.env): string | undefined {
  return loadConfig(env).defaultName
}

/**
 * Validate the repeatable `--add-dir <path>` values into canonical physical directories.
 *
 * Each value is expanded (`~`), resolved and checked to be an existing directory, then
 * canonicalised with `realpathSync`: the sandbox policy compares roots as physical paths, so
 * a symlinked checkout must be granted by its real path (and the user sees the same path the
 * policy stores). Duplicates collapse onto the first occurrence, preserving order. Any bad
 * value throws — `dst` turns that into a usage error (exit 2) before `dsh` is spawned, so a
 * mistyped grant never silently narrows or widens the sandbox.
 *
 * @param values raw `--add-dir` values, in the order given
 * @param env environment for `~` expansion
 * @returns the canonical directory paths, deduplicated, in the order given
 */
export function resolveAddDirs(values: readonly string[], env: NodeJS.ProcessEnv = process.env): string[] {
  const out: string[] = []
  for (const value of values) {
    const raw = String(value ?? '').trim()
    if (raw.length === 0) throw new Error('--add-dir needs a directory path')
    const expanded = resolve(expandHome(raw, env))
    if (!existsSync(expanded) || !statSync(expanded).isDirectory()) {
      throw new Error(`--add-dir ${JSON.stringify(raw)} does not exist or is not a directory`)
    }
    let real: string
    try {
      real = realpathSync(expanded)
    } catch {
      throw new Error(`--add-dir ${JSON.stringify(raw)} could not be resolved to a real path`)
    }
    if (!out.includes(real)) out.push(real)
  }
  return out
}

export interface TargetArgs {
  /** Configured target name or ad-hoc dsh profile, from the single -p/--profile flag. */
  profile?: string
  provider?: string
  model?: string
  effort?: string
  cwd?: string
  dshHome?: string
}

/**
 * Resolve `-p/--profile` plus CLI overrides into one concrete target.
 *
 * The target name comes from, in order: the CLI `-p/--profile` flag, the `DSH_TUI_PROFILE`
 * environment variable, the config file's top-level `default`, and finally `dsh-tui`. A
 * blank value at any tier falls through to the next one. A configured target of the chosen
 * name wins (with its own settings); otherwise the name is used as a dsh profile directly.
 */
export function resolveTarget(args: TargetArgs, env: NodeJS.ProcessEnv = process.env): ResolvedTarget {
  const config = loadConfig(env)
  const targets = config.targets
  const name = nonEmpty(args.profile) ?? nonEmpty(env.DSH_TUI_PROFILE) ?? config.defaultName ?? 'dsh-tui'
  const found = targets[name]
  const spec: TargetSpec = found !== undefined ? found : { profile: name }
  const profile = spec.profile ?? name
  const cwd = resolve(expandHome(args.cwd ?? spec.cwd ?? process.cwd(), env))
  const dshHome = resolve(expandHome(args.dshHome ?? spec.dshHome ?? env.DSH_HOME ?? join(envHome(env), '.dsh'), env))
  const patches = (spec.patches ?? []).map(p => resolve(expandHome(p, env))).filter(p => isAbsolute(p))
  if (!existsSync(cwd) || !statSync(cwd).isDirectory()) {
    throw new Error(`target "${name}": cwd ${JSON.stringify(cwd)} does not exist or is not a directory (create it or pass --cwd)`)
  }
  for (const patch of patches) {
    if (!existsSync(patch) || !statSync(patch).isFile()) {
      throw new Error(`target "${name}": patch ${JSON.stringify(patch)} does not exist (check patches in config or pass a valid path)`)
    }
  }
  return {
    name,
    profile,
    dshHome,
    cwd,
    ...(args.provider ?? spec.provider) === undefined ? {} : { provider: args.provider ?? spec.provider },
    ...(args.model ?? spec.model) === undefined ? {} : { model: args.model ?? spec.model },
    ...(args.effort ?? spec.effort) === undefined ? {} : { effort: args.effort ?? spec.effort },
    patches,
    env: { ...(spec.env ?? {}) },
  }
}
