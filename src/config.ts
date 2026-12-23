import { existsSync, readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
import { parse as parseToml } from 'smol-toml'
import type { ResolvedTarget, TargetSpec } from './types.js'

/** Built-in targets: a name maps to a dsh profile. User config extends or overrides them. */
export const BUILTIN_TARGETS: Record<string, TargetSpec> = {
  'dsh-tui': { profile: 'dsh-tui' },
  freehand: { profile: 'freehand' },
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

export function loadTargets(env: NodeJS.ProcessEnv = process.env): Record<string, TargetSpec> {
  const targets: Record<string, TargetSpec> = {}
  for (const [name, spec] of Object.entries(BUILTIN_TARGETS)) targets[name] = { ...spec }
  const file = configPath(env)
  if (existsSync(file)) {
    let doc: unknown
    try {
      doc = parseToml(readFileSync(file, 'utf8'))
    } catch (error) {
      throw new Error(`config ${file}: ${error instanceof Error ? error.message : String(error)}`)
    }
    if (!isRecord(doc)) throw new Error(`config ${file}: expected a TOML table`)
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
  }
  return targets
}

export interface TargetArgs {
  target?: string
  profile?: string
  provider?: string
  model?: string
  effort?: string
  cwd?: string
  dshHome?: string
}

/** Resolve a target name (or an ad-hoc --profile) plus CLI overrides into one concrete target. */
export function resolveTarget(args: TargetArgs, env: NodeJS.ProcessEnv = process.env): ResolvedTarget {
  const targets = loadTargets(env)
  let name: string
  let spec: TargetSpec
  if (args.profile !== undefined) {
    // --profile names a dsh profile directly; a same-named target contributes its extra settings.
    name = args.profile
    spec = { ...(targets[args.profile] ?? {}), profile: args.profile }
  } else {
    name = args.target ?? 'dsh-tui'
    const found = targets[name]
    if (found === undefined) {
      const known = Object.keys(targets).sort().join(', ')
      throw new Error(`unknown target "${name}" (known targets: ${known})`)
    }
    spec = found
  }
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
