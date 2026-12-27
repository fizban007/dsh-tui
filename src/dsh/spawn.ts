import { mkdirSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { enableCompileCache as nodeEnableCompileCache } from 'node:module'
import { homedir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import type { ResolvedProfile } from '../types.js'

export function dshBin(env: NodeJS.ProcessEnv = process.env): string {
  return env.DSH_TUI_DSH_BIN ?? 'dsh'
}

/** A bare binary name resolved against PATH; an explicit path is returned as given. */
export function resolveBinaryPath(bin: string, env: NodeJS.ProcessEnv): string | undefined {
  if (bin.includes('/') || bin.includes('\\')) return bin
  const pathValue = env.PATH ?? env.Path ?? ''
  for (const dir of pathValue.split(delimiter)) {
    if (dir.length === 0) continue
    const candidate = join(dir, bin)
    try {
      if (statSync(candidate).isFile()) return candidate
    } catch { /* not in this directory */ }
  }
  return undefined
}

/** The `package.json` nearest a resolved dsh binary (a few levels up), when one exists. */
export function nearestPackageJson(realBin: string): string | undefined {
  let dir = dirname(realBin)
  for (let depth = 0; depth < 5; depth += 1) {
    const candidate = join(dir, 'package.json')
    try {
      if (statSync(candidate).isFile()) return candidate
    } catch { /* keep walking up */ }
    const parent = dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  return undefined
}

/**
 * The installed `@deepseek-ai/dsh` CLI version, read from its package metadata beside the
 * resolved binary. dsh's JSON-RPC `initialize` advertises a hardcoded `serverInfo.version`
 * (`0.0.1`), so it is not the CLI version the banner wants. Returns `undefined` when the
 * binary or its package metadata cannot be resolved (custom wrapper scripts, missing dsh).
 */
export function dshCliVersion(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const resolved = resolveBinaryPath(dshBin(env), env)
  if (resolved === undefined) return undefined
  let real: string
  try {
    real = realpathSync(resolved)
  } catch {
    return undefined
  }
  const packageJson = nearestPackageJson(real)
  if (packageJson === undefined) return undefined
  try {
    const parsed = JSON.parse(readFileSync(packageJson, 'utf8')) as { name?: unknown; version?: unknown }
    if (parsed.name !== '@deepseek-ai/dsh' || typeof parsed.version !== 'string') return undefined
    const version = parsed.version.trim()
    return version.length > 0 ? version : undefined
  } catch {
    return undefined
  }
}

/**
 * Base directory of this tool's own user caches: `$XDG_CACHE_HOME` when set (non-blank),
 * otherwise `~/.cache`. The same rule applies to the compile cache and the profile-dump
 * cache, so both follow whatever cache root the environment names.
 */
export function userCacheHome(env: NodeJS.ProcessEnv = process.env): string {
  const xdg = env.XDG_CACHE_HOME?.trim()
  if (xdg !== undefined && xdg.length > 0) return xdg
  const home = env.HOME?.trim()
  return join(home !== undefined && home.length > 0 ? home : homedir(), '.cache')
}

/** Directory of the V8 compile cache shared by `dst` and the `dsh` children it spawns. */
export function compileCacheDir(env: NodeJS.ProcessEnv = process.env): string {
  return join(userCacheHome(env), 'dsh-tui', 'v8-compile-cache')
}

/**
 * Whether V8 compile caching is switched off for this environment.
 *
 * Node disables the cache whenever `NODE_DISABLE_COMPILE_CACHE` is present at all (even an
 * empty value), so presence — not truthiness — is what counts here too.
 */
export function compileCacheDisabled(env: NodeJS.ProcessEnv): boolean {
  return env.NODE_DISABLE_COMPILE_CACHE !== undefined
}

/**
 * The `NODE_COMPILE_CACHE` directory this process and its `dsh` children should use, or
 * `undefined` when compile caching is disabled or the directory cannot be created.
 *
 * A user-set `NODE_COMPILE_CACHE` is honoured as-is; otherwise the shared default lives
 * under the user cache root (mode `0700`). Every filesystem failure — a read-only home, a
 * sandboxed `/tmp`, a path that is a file — yields `undefined` instead of an error, because
 * a cache is an optimisation and must never break a launch.
 */
export function resolveCompileCache(env: NodeJS.ProcessEnv = process.env): string | undefined {
  if (compileCacheDisabled(env)) return undefined
  const configured = env.NODE_COMPILE_CACHE?.trim()
  if (configured !== undefined && configured.length > 0) return configured
  const dir = compileCacheDir(env)
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 })
  } catch {
    return undefined
  }
  return dir
}

/**
 * Enable Node's V8 compile cache for this process (no-op when disabled, unavailable or the
 * cache directory cannot be created). Returns the directory used, if any.
 */
export function enableCompileCache(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const dir = resolveCompileCache(env)
  if (dir === undefined) return undefined
  if (typeof nodeEnableCompileCache === 'function') {
    try {
      nodeEnableCompileCache(dir)
    } catch {
      /* an unwritable cache directory never fails the process */
    }
  }
  return dir
}

export function dshProcessEnv(profile: ResolvedProfile, env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const child: NodeJS.ProcessEnv = { ...env, ...profile.env, DSH_HOME: profile.dshHome }
  // The spawned `dsh` shares `dst`'s V8 bytecode cache, so its modules load from compiled
  // code across runs (measured at -115 ms per launch). Never inject when the caller disabled
  // compile caching or already named a directory.
  const configured = child.NODE_COMPILE_CACHE?.trim()
  if (!compileCacheDisabled(child) && (configured === undefined || configured.length === 0)) {
    const dir = resolveCompileCache(child)
    if (dir !== undefined) child.NODE_COMPILE_CACHE = dir
  }
  return child
}
