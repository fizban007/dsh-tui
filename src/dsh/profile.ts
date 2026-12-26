import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { delimiter, dirname, join } from 'node:path'
import { environmentSecretValues, redactSecrets } from '../core/redact.js'
import type { DshRow, ModelRoute, ResolvedTarget } from '../types.js'
import { dshProcessEnv, dshBin, userCacheHome } from './spawn.js'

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

// ---- profile-dump cache ------------------------------------------------------------------ //
//
// `dsh --profile <name> --dump-config` boots the whole Cordis graph to print the composed
// profile, which is the single most expensive step of a launch. Its output only changes
// when one of its inputs changes, so it is cached under the user cache root keyed by a
// fingerprint over every such input: the `dsh` binary, its own `package.json`, every config
// file the profile mounts plus the home-level patches (by content hash, so the profile
// `cordis.yml` the dump itself rewrites does not invalidate the entry), every explicit
// target patch, and the config-affecting environment. Any mismatch, missing file, stat
// error or unreadable/corrupt cache falls back to running `dsh` — a cache directory problem
// must never fail a launch.

/** Version of the cache envelope; bump it to discard every stored entry. */
const PROFILE_DUMP_CACHE_VERSION = 1
/** How deep the walk under `$DSH_HOME/profiles/<profile>` descends. */
const PROFILE_DUMP_WALK_MAX_DEPTH = 4
/** Cap on files stamped per dump (a runaway directory must not stall a launch). */
const PROFILE_DUMP_WALK_MAX_FILES = 2_000
/** `dsh --dump-config` timeout, matching the synchronous call. */
const PROFILE_DUMP_TIMEOUT_MS = 30_000
/** Output cap for `--dump-config`, matching the synchronous `maxBuffer`. */
const PROFILE_DUMP_MAX_BYTES = 32 * 1024 * 1024
/**
 * Largest config input fingerprinted by content. Profile and patch files are tiny YAML/JSON
 * documents, so hashing them costs well under a millisecond; anything bigger than this cap
 * falls back to its stat identity instead of reading it into memory on every launch.
 */
const PROFILE_DUMP_HASH_MAX_BYTES = 256 * 1024

/** One file's identity: its resolved path, content hash, stat identity (or that it is gone). */
interface FileStamp {
  path: string
  realpath?: string
  mtimeMs?: number
  size?: number
  sha256?: string
  missing?: true
}

function stampFile(filePath: string): FileStamp {
  try {
    const real = realpathSync(filePath)
    const stat = statSync(real)
    return { path: filePath, realpath: real, mtimeMs: stat.mtimeMs, size: stat.size }
  } catch {
    return { path: filePath, missing: true }
  }
}

/**
 * Identity of one config input by content.
 *
 * `dsh --dump-config` rewrites the profile's generated `cordis.yml` (and the profile
 * directory's mtime) on every launch, even when the bytes are identical. Hashing the
 * content means a rewrite with the same bytes is the same input — an edit, by contrast,
 * invalidates immediately even inside one filesystem timestamp tick.
 */
function stampContentFile(filePath: string): FileStamp {
  try {
    const real = realpathSync(filePath)
    const stat = statSync(real)
    if (stat.isFile() && stat.size <= PROFILE_DUMP_HASH_MAX_BYTES) {
      const digest = createHash('sha256').update(readFileSync(real)).digest('hex')
      return { path: filePath, realpath: real, size: stat.size, sha256: digest }
    }
    return { path: filePath, realpath: real, mtimeMs: stat.mtimeMs, size: stat.size }
  } catch {
    return { path: filePath, missing: true }
  }
}

/** A bare binary name resolved against `PATH`; an explicit path is returned as given. */
function resolveBinaryPath(bin: string, env: NodeJS.ProcessEnv): string | undefined {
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
function nearestPackageJson(realBin: string): string | undefined {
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

/** Collect every file under one directory, bounded in depth and count, cycle-safe. */
function collectProfileFiles(root: string, out: string[], seen: Set<string>, depth: number): void {
  if (depth > PROFILE_DUMP_WALK_MAX_DEPTH || out.length >= PROFILE_DUMP_WALK_MAX_FILES) return
  let names: string[]
  try {
    names = readdirSync(root).sort()
  } catch {
    return
  }
  for (const name of names) {
    if (out.length >= PROFILE_DUMP_WALK_MAX_FILES) return
    const full = join(root, name)
    let real: string
    try {
      real = realpathSync(full)
    } catch {
      out.push(full)
      continue
    }
    if (seen.has(real)) continue
    seen.add(real)
    let stat: ReturnType<typeof statSync>
    try {
      stat = statSync(real)
    } catch {
      out.push(full)
      continue
    }
    if (stat.isDirectory()) collectProfileFiles(full, out, seen, depth + 1)
    else out.push(full)
  }
}

/** Every input file a profile dump reads: the profile tree, home-level patches, target patches. */
function profileDumpInputFiles(target: ResolvedTarget): string[] {
  const files: string[] = []
  const seen = new Set<string>()
  collectProfileFiles(join(target.dshHome, 'profiles', target.profile), files, seen, 0)
  try {
    for (const name of readdirSync(target.dshHome).sort()) {
      if (/^cordis.*\.ya?ml$/.test(name)) files.push(join(target.dshHome, name))
    }
  } catch { /* no DSH home yet */ }
  files.push(join(target.dshHome, 'package.json'))
  for (const patch of target.patches) files.push(patch)
  return [...new Set(files)].sort()
}

/** Digest of the config-affecting environment: inherited `DSH_*` values plus the target env. */
function profileDumpEnvDigest(env: NodeJS.ProcessEnv, targetEnv: Record<string, string>): string {
  const entries: Array<[string, string]> = []
  for (const key of Object.keys(env)) {
    const value = env[key]
    if (value === undefined || !key.startsWith('DSH_')) continue
    entries.push([key, value])
  }
  for (const [key, value] of Object.entries(targetEnv)) entries.push([`target:${key}`, value])
  entries.sort((left, right) => (left[0] < right[0] ? -1 : left[0] > right[0] ? 1 : 0))
  return sha256Hex(JSON.stringify(entries))
}

function sha256Hex(text: string): string {
  return createHash('sha256').update(text).digest('hex')
}

/**
 * The profile config file `dsh --dump-config` rewrites in place: it is an OUTPUT of the
 * dump, not a user input, so its own rewrite never invalidates a cache entry.
 */
function generatedProfileConfig(target: ResolvedTarget): string {
  return join(target.dshHome, 'profiles', target.profile, 'cordis.yml')
}

/**
 * Fingerprint of every input the dump output depends on. Equal fingerprints mean the cached
 * dump is still the one `dsh` would print; any change (or any missing file) yields a new one.
 *
 * Config inputs are keyed by content hash (see {@link stampContentFile}) and the profile
 * directory's own mtime is not part of the fingerprint: `dsh` touches both on every run.
 * `userOnly` drops the generated profile `cordis.yml` so a mid-dump user edit can be told
 * apart from the dump's own rewrite.
 */
function profileDumpFingerprint(target: ResolvedTarget, env: NodeJS.ProcessEnv, userOnly = false): string {
  const bin = dshBin(env)
  const resolved = resolveBinaryPath(bin, env)
  const binary: FileStamp & { bin: string } = resolved === undefined
    ? { bin, path: bin, missing: true }
    : { bin, ...stampFile(resolved) }
  const dshPackage = binary.missing === true || binary.realpath === undefined
    ? undefined
    : nearestPackageJson(binary.realpath)
  const generated = generatedProfileConfig(target)
  const files = profileDumpInputFiles(target)
    .filter(file => !userOnly || file !== generated)
    .map(stampContentFile)
  const input = {
    version: PROFILE_DUMP_CACHE_VERSION,
    profile: target.profile,
    dshHome: target.dshHome,
    patches: [...target.patches],
    binary,
    dshPackage: dshPackage === undefined ? undefined : stampFile(dshPackage),
    files,
    env: profileDumpEnvDigest(env, target.env),
  }
  return sha256Hex(JSON.stringify(input))
}

/** Directory holding the cached dumps under the user cache root. */
function profileDumpCacheDir(env: NodeJS.ProcessEnv): string {
  return join(userCacheHome(env), 'dsh-tui', 'profile-dump-cache')
}

/** One cache file per target identity (home, profile, patch list). */
function profileDumpCacheFile(target: ResolvedTarget, cacheDir: string): string {
  const identity = sha256Hex(JSON.stringify([target.dshHome, target.profile, target.patches])).slice(0, 32)
  return join(cacheDir, `${identity}.json`)
}

interface ProfileDumpCacheEntry {
  version: number
  fingerprint: string
  raw: string
  stderr: string
}

/** Read a cached dump when its envelope is intact and its fingerprint still matches. */
function readCachedProfileDump(cacheFile: string, fingerprint: string): ProfileDump | undefined {
  let text: string
  try {
    text = readFileSync(cacheFile, 'utf8')
  } catch {
    return undefined
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return undefined
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined
  const entry = parsed as Partial<ProfileDumpCacheEntry>
  if (entry.version !== PROFILE_DUMP_CACHE_VERSION) return undefined
  if (entry.fingerprint !== fingerprint) return undefined
  if (typeof entry.raw !== 'string') return undefined
  const raw = entry.raw
  const stderr = typeof entry.stderr === 'string' ? entry.stderr : ''
  return { rows: parseDump(raw), raw, stderr }
}

/** Store one dump atomically (temp file + rename, mode `0600`); failures are ignored. */
function writeCachedProfileDump(cacheDir: string, cacheFile: string, fingerprint: string, dump: ProfileDump): void {
  const tmp = `${cacheFile}.${process.pid}.${Date.now().toString(36)}.tmp`
  const entry: ProfileDumpCacheEntry = {
    version: PROFILE_DUMP_CACHE_VERSION,
    fingerprint,
    raw: dump.raw,
    stderr: dump.stderr,
  }
  try {
    mkdirSync(cacheDir, { recursive: true, mode: 0o700 })
    writeFileSync(tmp, JSON.stringify(entry), { encoding: 'utf8', mode: 0o600 })
    renameSync(tmp, cacheFile)
  } catch {
    try {
      unlinkSync(tmp)
    } catch { /* never created */ }
  }
}

/** The failure message for a `dsh --dump-config` that ran and exited non-zero (or by signal). */
function profileDumpFailure(target: ResolvedTarget, status: number | null, stderr: string): Error {
  const detail = stderr.trim()
  if (/does not exist/i.test(detail)) {
    return new Error(`target "${target.name}" needs the dsh profile "${target.profile}", which does not exist in ${target.dshHome}/profiles (create it or choose another target)\n${detail}`)
  }
  return new Error(`dsh --profile ${target.profile} --dump-config exited ${status ?? 'signal'}\n${detail}`)
}

/** Run `dsh --dump-config` synchronously (the cache-miss path of {@link readProfileDump}). */
function spawnProfileDumpSync(target: ResolvedTarget, env: NodeJS.ProcessEnv): ProfileDump {
  // The child's environment is what its own diagnostics can echo back: redact those
  // credential values (and token shapes) out of stderr before it is thrown or reported,
  // so a failing `dsh --dump-config` never prints an API key to the terminal.
  const result = spawnSync(dshBin(env), profileDumpArgs(target), {
    encoding: 'utf8',
    env,
    timeout: PROFILE_DUMP_TIMEOUT_MS,
    maxBuffer: PROFILE_DUMP_MAX_BYTES,
  })
  const secrets = environmentSecretValues(env)
  if (result.error !== undefined) {
    throw new Error(`dsh --dump-config failed: ${redactSecrets(result.error.message, secrets)}`)
  }
  const stderr = redactSecrets(result.stderr ?? '', secrets)
  if (result.status !== 0) throw profileDumpFailure(target, result.status, stderr)
  return { rows: parseDump(result.stdout ?? ''), raw: result.stdout ?? '', stderr }
}

/** The error an aborted profile dump rejects with (`code: 'ABORTED'`, like the rest of dst). */
export function profileDumpAbortedError(): Error {
  const error = new Error('dsh --dump-config was aborted')
  error.name = 'AbortError'
  ;(error as Error & { code?: string }).code = 'ABORTED'
  return error
}

/**
 * Run `dsh --dump-config` without blocking the event loop (spawn, not spawnSync).
 *
 * `signal` (v0.6.2 startup audit H1) aborts the dump immediately: the spawned `dsh` is
 * `SIGKILL`ed — a hard kill, because an aborted startup cannot wait for a graceful exit —
 * and the call rejects with {@link profileDumpAbortedError} instead of blocking the exit
 * until the dump times out.
 */
function spawnProfileDumpAsync(target: ResolvedTarget, env: NodeJS.ProcessEnv, signal?: AbortSignal): Promise<ProfileDump> {
  if (signal?.aborted === true) return Promise.reject(profileDumpAbortedError())
  const secrets = environmentSecretValues(env)
  return new Promise((resolvePromise, reject) => {
    let child: ReturnType<typeof spawn>
    try {
      child = spawn(dshBin(env), profileDumpArgs(target), {
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
        // Own process group on POSIX (v0.6.5 Residual M04): a shell wrapper around `dsh`
        // leaves its grandchildren (`sleep`, node) holding the inherited stdout/stderr pipes
        // open after the wrapper is killed, which kept the CLI alive past `--timeout` until
        // they exited on their own. A process group lets the whole tree be reaped at once.
        detached: process.platform !== 'win32',
      })
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      reject(new Error(`dsh --dump-config failed: ${redactSecrets(message, secrets)}`))
      return
    }
    const stdout: Buffer[] = []
    const stderr: Buffer[] = []
    let received = 0
    let settled = false
    let timedOut = false
    /** Reap the dump's whole process tree: its group on POSIX, plus the child itself. */
    const killDumpProcessTree = (sig: NodeJS.Signals): void => {
      const pid = child.pid
      if (process.platform !== 'win32' && typeof pid === 'number' && pid > 0) {
        try { process.kill(-pid, sig) } catch { /* group already gone */ }
      }
      try { child.kill(sig) } catch { /* already gone */ }
    }
    /**
     * Release every parent-side handle the child holds (v0.6.5 Residual M04): destroying the
     * pipes and unref-ing the child means a lingering grandchild that inherited them can no
     * longer keep the Node event loop (and the CLI process) alive past the deadline.
     */
    const releaseChildHandles = (): void => {
      try { child.stdout?.destroy() } catch { /* already destroyed */ }
      try { child.stderr?.destroy() } catch { /* already destroyed */ }
      try { child.unref() } catch { /* already unrefed */ }
    }
    const onAbort = (): void => {
      killDumpProcessTree('SIGKILL')
      releaseChildHandles()
      finish(() => { reject(profileDumpAbortedError()) })
    }
    const finish = (settle: () => void): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      settle()
    }
    signal?.addEventListener('abort', onAbort, { once: true })
    const timer = setTimeout(() => {
      timedOut = true
      killDumpProcessTree('SIGTERM')
      // A wrapper that ignores SIGTERM is killed hard shortly after; unref'd so the fallback
      // never keeps the process alive on its own.
      const hard = setTimeout(() => { killDumpProcessTree('SIGKILL') }, 50)
      hard.unref?.()
      releaseChildHandles()
      finish(() => { reject(new Error(`dsh --dump-config failed: timed out after ${PROFILE_DUMP_TIMEOUT_MS}ms`)) })
    }, PROFILE_DUMP_TIMEOUT_MS)
    child.stdout?.on('data', (chunk: Buffer) => {
      received += chunk.length
      if (received > PROFILE_DUMP_MAX_BYTES) {
        killDumpProcessTree('SIGKILL')
        releaseChildHandles()
        finish(() => { reject(new Error(`dsh --dump-config failed: output exceeded ${PROFILE_DUMP_MAX_BYTES} bytes`)) })
        return
      }
      stdout.push(chunk)
    })
    child.stderr?.on('data', (chunk: Buffer) => { stderr.push(chunk) })
    child.on('error', (error) => {
      finish(() => { reject(new Error(`dsh --dump-config failed: ${redactSecrets(error.message, secrets)}`)) })
    })
    child.on('close', (code) => {
      if (timedOut) {
        finish(() => { reject(new Error(`dsh --dump-config failed: timed out after ${PROFILE_DUMP_TIMEOUT_MS}ms`)) })
        return
      }
      const raw = Buffer.concat(stdout).toString('utf8')
      const detail = redactSecrets(Buffer.concat(stderr).toString('utf8'), secrets)
      if (code !== 0) {
        finish(() => { reject(profileDumpFailure(target, code, detail)) })
        return
      }
      finish(() => { resolvePromise({ rows: parseDump(raw), raw, stderr: detail }) })
    })
  })
}

/** The profile dump's cache location and the fingerprint that decides whether it is current. */
function profileDumpCacheLookup(target: ResolvedTarget, env: NodeJS.ProcessEnv): {
  cacheDir: string
  cacheFile: string
  fingerprint: string
} {
  const cacheDir = profileDumpCacheDir(env)
  return {
    cacheDir,
    cacheFile: profileDumpCacheFile(target, cacheDir),
    fingerprint: profileDumpFingerprint(target, env),
  }
}

/**
 * Store a dump under the fingerprint measured AFTER it ran.
 *
 * `dsh --dump-config` rewrites the profile's generated `cordis.yml` (and the profile
 * directory's mtime) while it runs, so the fingerprint taken before the spawn is already
 * stale. Keying the entry on the post-run inputs makes the very next launch a cache hit.
 * When a user-owned input changed during the run, the printed rows may describe a config
 * that no longer exists, so nothing is cached at all.
 */
function cacheProfileDumpAfterRun(
  target: ResolvedTarget,
  env: NodeJS.ProcessEnv,
  cacheDir: string,
  cacheFile: string,
  userDigestBefore: string,
  dump: ProfileDump,
): void {
  if (profileDumpFingerprint(target, env, true) !== userDigestBefore) return
  writeCachedProfileDump(cacheDir, cacheFile, profileDumpFingerprint(target, env), dump)
}

export function readProfileDump(target: ResolvedTarget): ProfileDump {
  const env = dshProcessEnv(target)
  const { cacheDir, cacheFile, fingerprint } = profileDumpCacheLookup(target, env)
  const cached = readCachedProfileDump(cacheFile, fingerprint)
  if (cached !== undefined) return cached
  const userDigestBefore = profileDumpFingerprint(target, env, true)
  const dump = spawnProfileDumpSync(target, env)
  cacheProfileDumpAfterRun(target, env, cacheDir, cacheFile, userDigestBefore, dump)
  return dump
}

/**
 * {@link readProfileDump} without blocking the event loop: the cache is consulted first and
 * a miss runs `dsh --dump-config` through `spawn`, so a caller can overlap the dump with
 * loading the TUI and probing the terminal theme.
 *
 * `signal` (v0.6.2 startup audit H1) aborts an in-flight dump: the spawned `dsh` is killed
 * and the read rejects at once instead of blocking an aborted launch.
 */
export async function readProfileDumpAsync(target: ResolvedTarget, signal?: AbortSignal): Promise<ProfileDump> {
  const aborted = (): boolean => signal?.aborted === true
  if (aborted()) throw profileDumpAbortedError()
  const env = dshProcessEnv(target)
  const { cacheDir, cacheFile, fingerprint } = profileDumpCacheLookup(target, env)
  const cached = readCachedProfileDump(cacheFile, fingerprint)
  if (cached !== undefined) return cached
  const userDigestBefore = profileDumpFingerprint(target, env, true)
  const dump = await spawnProfileDumpAsync(target, env, signal)
  if (aborted()) throw profileDumpAbortedError()
  cacheProfileDumpAfterRun(target, env, cacheDir, cacheFile, userDigestBefore, dump)
  return dump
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
