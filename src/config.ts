import { existsSync, readFileSync } from 'node:fs'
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

export function loadTargets(env: NodeJS.ProcessEnv = process.env): Record<string, TargetSpec> {
  const targets: Record<string, TargetSpec> = {}
  for (const [name, spec] of Object.entries(BUILTIN_TARGETS)) targets[name] = { ...spec }
  const file = configPath(env)
  if (existsSync(file)) {
    const doc = parseToml(readFileSync(file, 'utf8')) as { targets?: Record<string, TargetSpec> }
    for (const [name, spec] of Object.entries(doc.targets ?? {})) {
      targets[name] = { ...(targets[name] ?? {}), ...spec }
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
