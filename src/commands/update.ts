/**
 * `dst update`: self-upgrade to the latest release tag (or an explicit `--ref`).
 *
 * - **Linked checkout**: refuse a dirty tree, fetch the ref, move with
 *   `--no-overwrite-ignore` (Git refuses to overwrite untracked/ignored files at write
 *   time), then install and build in place; a failed install, build or interrupt rolls the
 *   checkout and a backed-up `dist/` back.
 * - **Global npm install**: clone into a temp dir, install/build/pack there with every
 *   `npm_config_prefix` stripped, then install the tarball globally with the user's env.
 */
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { cpSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { redactUrlCredentials } from '../core/redact.js'
import { VERSION } from '../version.js'

/** Where releases live when nothing else names a repository. */
export const DEFAULT_UPDATE_REPO = 'https://github.com/fizban007/dsh-tui.git'

/** Bad `dst update` input (`--repo` with credentials, flag-like `--ref`): exit 2. */
export class UpdateInputError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'UpdateInputError'
  }
}

/** A parsed `X.Y.Z` version. */
export type Semver = readonly [number, number, number]

/** Parse `v?X.Y.Z`; pre-releases and build metadata are rejected (stable tags only). */
export function parseSemver(raw: string): Semver | undefined {
  const match = /^v?(\d+)\.(\d+)\.(\d+)$/.exec(String(raw ?? '').trim())
  if (match === null) return undefined
  const major = Number.parseInt(match[1] ?? '', 10)
  const minor = Number.parseInt(match[2] ?? '', 10)
  const patch = Number.parseInt(match[3] ?? '', 10)
  if (!Number.isFinite(major) || !Number.isFinite(minor) || !Number.isFinite(patch)) return undefined
  return [major, minor, patch]
}

/** Parse the `major.minor.patch` base of a LOCAL version, tolerating a `-rc.1` suffix. */
export function parseBaseSemver(raw: string): Semver | undefined {
  const match = /^v?(\d+)\.(\d+)\.(\d+)(?:[-+][0-9A-Za-z.+-]+)?$/.exec(String(raw ?? '').trim())
  if (match === null) return undefined
  const major = Number.parseInt(match[1] ?? '', 10)
  const minor = Number.parseInt(match[2] ?? '', 10)
  const patch = Number.parseInt(match[3] ?? '', 10)
  if (!Number.isFinite(major) || !Number.isFinite(minor) || !Number.isFinite(patch)) return undefined
  return [major, minor, patch]
}

/** Standard major/minor/patch comparison: negative when `a < b`, 0 when equal. */
export function compareSemver(a: Semver, b: Semver): number {
  if (a[0] !== b[0]) return a[0] - b[0]
  if (a[1] !== b[1]) return a[1] - b[1]
  return a[2] - b[2]
}

const formatSemver = (version: Semver): string => `${version[0]}.${version[1]}.${version[2]}`

/** Highest stable semver tag in `git ls-remote --tags --refs` output, or `undefined`. */
export function pickLatestSemverTag(lsRemoteOutput: string): { tag: string; version: string } | undefined {
  let best: { tag: string; semver: Semver; version: string } | undefined
  for (const rawLine of String(lsRemoteOutput ?? '').split('\n')) {
    const parts = rawLine.trim().split(/\s+/)
    const ref = parts[1]
    if (ref === undefined || !ref.startsWith('refs/tags/')) continue
    const tag = ref.slice('refs/tags/'.length)
    const semver = parseSemver(tag)
    if (semver === undefined) continue
    if (best === undefined || compareSemver(semver, best.semver) > 0) {
      best = { tag, semver, version: formatSemver(semver) }
    }
  }
  return best === undefined ? undefined : { tag: best.tag, version: best.version }
}

/** One field of a package.json, or `undefined` when the file or field is unusable. */
function readPackageField<T>(root: string, pick: (pkg: Record<string, unknown>) => T | undefined): T | undefined {
  try {
    return pick(JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as Record<string, unknown>)
  } catch {
    return undefined
  }
}

/** `repository.url` from a package.json, when it is a non-empty string. */
function packageRepositoryUrl(root: string): string | undefined {
  return readPackageField(root, pkg => {
    const repository = pkg.repository
    const url = typeof repository === 'string'
      ? repository
      : (repository !== null && typeof repository === 'object' ? (repository as { url?: unknown }).url : undefined)
    return typeof url === 'string' && url.trim().length > 0 ? url.trim() : undefined
  })
}

/** `version` from a package.json, when it is a non-empty string. */
function readPackageVersion(root: string): string | undefined {
  return readPackageField(root, pkg => typeof pkg.version === 'string' && pkg.version.length > 0 ? pkg.version : undefined)
}

/** `name` from a package.json, when it is a non-empty string. */
function readPackageName(root: string): string | undefined {
  return readPackageField(root, pkg => typeof pkg.name === 'string' && pkg.name.length > 0 ? pkg.name : undefined)
}

/** Repository URL safe to print: passwords/tokens redacted, `ssh://git@host` readable. */
export function displayRepoUrl(url: string): string {
  if (looksLikeFilesystemPath(url.trim())) return url
  const kept: string[] = []
  const shielded = url.replace(
    /(?<![a-z0-9+.-])((?:[a-z][a-z0-9.-]*\+)*[a-z][a-z0-9.-]*:\/\/)([^\s/?#]+)@/gi,
    (match, scheme: string, userinfo: string) => {
      const base = scheme.replace(/^(?:git\+)+/i, '').toLowerCase()
      if (base === 'http://' || base === 'https://' || userinfo.includes(':')) return match
      kept.push(`${userinfo}@`)
      return `${scheme}\u0000${kept.length - 1}\u0000`
    },
  )
  if (kept.length === 0) return redactUrlCredentials(url)
  const redacted = redactUrlCredentials(shielded)
  return redacted.replace(/\u0000(\d+)\u0000/g, (match, index: string) => kept[Number(index)] ?? match)
}

/** Loose `https:user:pass@host` spellings (no literal `//`) with optional `git+` prefixes. */
const LOOSE_HTTP_CREDENTIALS = /(?<![a-z0-9+.-])(?:[a-z][a-z0-9.-]*\+)*https?:[\\/]*[^\s/?#]{1,512}@/i

/** A URL-scheme prefix: `https:`, `file:`, `ssh:`, `codecommit::`, `fakehelper::…`. */
const URL_SCHEME_PREFIX = /^[a-z][a-z0-9+.-]*:/i

/** C0 controls, DEL and every whitespace character except the plain ASCII space. */
const HARD_WHITESPACE = /[\x00-\x1f\x7f]|[^\S ]/

/** A local filesystem path (absolute, relative, drive, or existing dir) — never a URL. */
function looksLikeFilesystemPath(token: string): boolean {
  if (token.length === 0) return false
  if (/^[A-Za-z]:[\\/]/.test(token)) return true
  if (token.includes('://') || URL_SCHEME_PREFIX.test(token)) return false
  if (/^(?:\/|~\/|\.{1,2}[\\/])/.test(token)) return true
  try {
    return existsSync(token) && statSync(token).isDirectory()
  } catch {
    return false
  }
}

/** Whether any `scheme://` embeds credentials (`user:pass@`, or any http(s) userinfo). */
function hasEmbeddedUrlCredentials(url: string): boolean {
  for (const token of url.split(/\s+/)) {
    if (looksLikeFilesystemPath(token)) continue
    if (token.length > 0 && LOOSE_HTTP_CREDENTIALS.test(token)) return true
    let from = 0
    for (;;) {
      const schemeEnd = token.indexOf('://', from)
      if (schemeEnd < 0) break
      from = schemeEnd + 1
      let start = schemeEnd
      while (start > 0 && /[a-z0-9+.-]/i.test(token[start - 1] ?? '')) start -= 1
      const scheme = token.slice(start, schemeEnd).toLowerCase()
      let baseScheme = scheme
      while (baseScheme.startsWith('git+')) baseScheme = baseScheme.slice('git+'.length)
      const rest = token.slice(schemeEnd + 3)
      const authorityEnd = rest.search(/[/?#]/)
      const authority = authorityEnd < 0 ? rest : rest.slice(0, authorityEnd)
      const userinfoEnd = authority.lastIndexOf('@')
      if (userinfoEnd <= 0) continue
      const userinfo = authority.slice(0, userinfoEnd)
      if (baseScheme === 'http' || baseScheme === 'https') return true
      if (userinfo.includes(':')) return true
    }
  }
  return false
}

/** Validate a repository URL: never flag-like, never `ext::`, never whitespace/credentials. */
function validateRepoUrl(url: string): void {
  if (url.startsWith('-')) throw new UpdateInputError('repository URL must not start with "-"')
  for (const token of url.split(/\s+/)) {
    if (/^ext::/i.test(token)) throw new UpdateInputError('repository URL must not use the ext:: transport')
  }
  if (HARD_WHITESPACE.test(url) || (url.includes(' ') && !looksLikeFilesystemPath(url.trim()))) throw new UpdateInputError('repository URL must not contain whitespace or control characters')
  if (hasEmbeddedUrlCredentials(url)) throw new UpdateInputError('repository URL must not embed credentials (scheme://user:pass@host): use ssh or a credential helper instead')
}

/** Validate a `--ref` value: it names ONE tag or branch, nothing else. */
function validateRefValue(ref: string): void {
  if (ref.startsWith('-')) throw new UpdateInputError('--ref must not start with "-"')
  if (ref.startsWith('+')) throw new UpdateInputError('--ref must name a single tag or branch (a leading "+" is a forced refspec)')
  if (/[\x00-\x1f\x7f]/.test(ref) || /\s/.test(ref)) throw new UpdateInputError('--ref must not contain whitespace or control characters')
  if (ref.includes(':') || ref.includes('*') || ref.includes('..')) throw new UpdateInputError('--ref must name a single tag or branch (no ":", "*" or "..")')
}

/** `--repo` > `DSH_TUI_UPDATE_REPO` > package `repository.url` > {@link DEFAULT_UPDATE_REPO}. */
export function resolveRepoUrl(opts: { repo?: string; packageRoot: string; env?: NodeJS.ProcessEnv }): string {
  const env = opts.env ?? process.env
  const candidates = [
    opts.repo?.trim(),
    env.DSH_TUI_UPDATE_REPO?.trim(),
    packageRepositoryUrl(opts.packageRoot)?.trim(),
  ]
  const chosen = candidates.find(candidate => candidate !== undefined && candidate.length > 0)
  const url = chosen ?? DEFAULT_UPDATE_REPO
  validateRepoUrl(url)
  return url
}

/** Whether the package root is a linked git checkout (`<root>/.git` exists). */
export const isGitCheckout = (packageRoot: string): boolean => existsSync(join(packageRoot, '.git'))

/** How an install was detected, and why when it cannot be updated in place. */
export interface InstallModeDetail {
  mode: UpdateMode
  reason?: string
}

/** `checkout` (linked git checkout), `global` (npm global prefix), or `unsupported`. */
export async function detectInstallModeDetail(packageRoot: string, runner: UpdateRunner, env: NodeJS.ProcessEnv = process.env): Promise<InstallModeDetail> {
  if (isGitCheckout(packageRoot)) return { mode: 'checkout' }
  const prefix = await runner('npm', ['prefix', '-g'], { cwd: packageRoot, env, timeoutMs: 30_000 })
  const prefixDir = prefix.ok ? prefix.stdout.trim() : ''
  if (prefixDir.length === 0) {
    return {
      mode: 'unsupported',
      reason: prefix.ok
        ? 'npm prefix -g reported no global prefix'
        : 'npm prefix -g could not report the global prefix',
    }
  }
  const globalPackage = process.platform === 'win32'
    ? join(prefixDir, 'node_modules', 'dsh-tui')
    : join(prefixDir, 'lib', 'node_modules', 'dsh-tui')
  const real = (path: string): string => { try { return realpathSync(path) } catch { return path } }
  const root = real(packageRoot)
  const installed = real(globalPackage)
  return root === installed || root.startsWith(installed + sep)
    ? { mode: 'global' }
    : { mode: 'unsupported', reason: `not under the npm global prefix ${prefixDir}` }
}

/** The detected install mode alone (see {@link detectInstallModeDetail} for the reason). */
export async function detectInstallMode(packageRoot: string, runner: UpdateRunner, env: NodeJS.ProcessEnv = process.env): Promise<UpdateMode> {
  return (await detectInstallModeDetail(packageRoot, runner, env)).mode
}

/** Options for one injected command invocation. */
export interface UpdateRunnerOptions {
  cwd?: string
  env?: NodeJS.ProcessEnv
  timeoutMs?: number
  /** Aborted when the user interrupts the update (SIGINT/SIGTERM). */
  signal?: AbortSignal
}

/** What one command invocation produced. */
export interface UpdateRunnerResult {
  ok: boolean
  status: number | null
  stdout: string
  stderr: string
  error?: string
}

/** Injectable command runner (sync or async); every call site awaits the result. */
export type UpdateRunner = (cmd: string, args: string[], opts: UpdateRunnerOptions) => UpdateRunnerResult | Promise<UpdateRunnerResult>

/** Cap on captured output per command (16 MiB). */
const RUNNER_MAX_OUTPUT_CHARS = 16 * 1024 * 1024
/** How long a killed child gets between SIGTERM and the SIGKILL escalation. */
const RUNNER_KILL_GRACE_MS = 1_500

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error))

/** Local build/install children run detached; network git keeps our tty for ssh prompts. */
export function runsDetached(cmd: string, args: readonly string[]): boolean {
  if (process.platform === 'win32') return false
  const isGit = cmd === 'git' || cmd.endsWith('/git') || cmd.endsWith('\\git.exe') || cmd === 'git.exe'
  if (!isGit) return true
  return !isNetworkGitArgs(args)
}

/** Whether `args` name a git command that talks to a remote repository. */
const isNetworkGitArgs = (args: readonly string[]): boolean => args.some(arg => arg === 'ls-remote' || arg === 'fetch' || arg === 'clone')

/** `-c core.fsmonitor=false`, plus `protocol.ext.allow=never` on network git commands. */
export function gitSafetyArgs(cmd: string, args: readonly string[]): string[] {
  const isGit = cmd === 'git' || cmd.endsWith('/git') || cmd.endsWith('\\git.exe') || cmd === 'git.exe'
  if (!isGit) return []
  return isNetworkGitArgs(args)
    ? ['-c', 'core.fsmonitor=false', '-c', 'protocol.ext.allow=never']
    : ['-c', 'core.fsmonitor=false']
}

/** An inherited `GIT_ALLOW_PROTOCOL` with the `ext` transport removed. */
function withoutExtProtocol(value: string | undefined): string | undefined {
  const parts = (value ?? '').split(':').filter(part => part.length > 0 && part.toLowerCase() !== 'ext')
  return parts.length === 0 ? undefined : parts.join(':')
}

/** Async `spawn` runner with deadline, non-interactive git env and AbortSignal kill. */
export const defaultRunner: UpdateRunner = (cmd, args, opts) => {
  const finalArgs = [...gitSafetyArgs(cmd, args), ...args]
  const env: NodeJS.ProcessEnv = {
    ...(opts.env ?? process.env),
    GIT_TERMINAL_PROMPT: '0',
  }
  const allowProtocol = withoutExtProtocol(env.GIT_ALLOW_PROTOCOL)
  if (allowProtocol === undefined) delete env.GIT_ALLOW_PROTOCOL
  else env.GIT_ALLOW_PROTOCOL = allowProtocol
  const timeoutMs = opts.timeoutMs ?? 300_000
  const signal = opts.signal
  const detached = runsDetached(cmd, args)
  return new Promise<UpdateRunnerResult>((resolveResult) => {
    let settled = false
    let child: ReturnType<typeof spawn> | undefined
    let killTimer: NodeJS.Timeout | undefined
    let timeoutTimer: NodeJS.Timeout | undefined
    let stdout = ''
    let stderr = ''
    let overflowed = false
    let timedOut = false
    let killing = false
    const finish = (result: UpdateRunnerResult): void => {
      if (settled) return
      settled = true
      if (timeoutTimer !== undefined) clearTimeout(timeoutTimer)
      if (killTimer !== undefined) clearTimeout(killTimer)
      killTimer = undefined
      signal?.removeEventListener('abort', onAbort)
      resolveResult(result)
    }
    const resultFor = (code: number | null, exitSignal: NodeJS.Signals | null): UpdateRunnerResult => {
      const reason = timedOut
        ? `command timed out after ${timeoutMs}ms`
        : overflowed
          ? 'command output exceeded the buffer limit'
          : signal?.aborted === true || exitSignal === 'SIGTERM' || exitSignal === 'SIGKILL'
            ? 'interrupted'
            : exitSignal !== null ? `terminated by ${exitSignal}` : undefined
      return { ok: reason === undefined && code === 0, status: typeof code === 'number' ? code : null, stdout, stderr, ...(reason === undefined ? {} : { error: reason }) }
    }
    const signalChild = (sig: NodeJS.Signals): void => {
      if (child === undefined) return
      if (detached) {
        try {
          if (child.pid !== undefined) {
            process.kill(-child.pid, sig)
            return
          }
        } catch {
          /* fall through to the child handle */
        }
      }
      try {
        child.kill(sig)
      } catch {
        /* the child is already gone */
      }
    }
    const releaseStreams = (): void => {
      try { child?.stdout?.destroy() } catch { /* closed pipe */ }
      try { child?.stderr?.destroy() } catch { /* closed pipe */ }
      try { child?.unref?.() } catch { /* dead child */ }
    }
    const killChild = (): void => {
      if (settled || child === undefined) return
      killing = true
      signalChild('SIGTERM')
      if (killTimer !== undefined) return
      killTimer = setTimeout(() => {
        killTimer = undefined
        if (settled) return
        signalChild('SIGKILL')
        releaseStreams()
        finish(resultFor(null, 'SIGKILL'))
      }, RUNNER_KILL_GRACE_MS)
      killTimer.unref?.()
    }
    const onAbort = (): void => { killChild() }
    const collect = (chunk: string | Buffer, into: 'stdout' | 'stderr'): void => {
      if (overflowed) return
      const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8')
      if (stdout.length + stderr.length + text.length > RUNNER_MAX_OUTPUT_CHARS) {
        overflowed = true
        killChild()
        return
      }
      if (into === 'stdout') stdout += text
      else stderr += text
    }
    try {
      child = spawn(cmd, finalArgs, { ...(opts.cwd === undefined ? {} : { cwd: opts.cwd }), env, stdio: ['ignore', 'pipe', 'pipe'], detached })
    } catch (error) {
      finish({ ok: false, status: null, stdout: '', stderr: '', error: messageOf(error) })
      return
    }
    child.stdout?.on('data', (chunk: string | Buffer) => { collect(chunk, 'stdout') })
    child.stderr?.on('data', (chunk: string | Buffer) => { collect(chunk, 'stderr') })
    child.once('error', (error) => {
      finish({ ok: false, status: null, stdout, stderr, error: messageOf(error) })
    })
    child.once('exit', (code, exitSignal) => {
      if (settled || !killing) return
      releaseStreams()
      finish(resultFor(code, exitSignal))
    })
    child.once('close', (code, exitSignal) => {
      finish(resultFor(code, exitSignal))
    })
    if (signal?.aborted === true) onAbort()
    else signal?.addEventListener('abort', onAbort, { once: true })
    timeoutTimer = setTimeout(() => {
      timedOut = true
      killChild()
    }, timeoutMs)
    timeoutTimer.unref?.()
  })
}

/** Copy `env` without any npm `prefix` variable: `~/.npmrc`'s `prefix=` must not redirect devDependencies. */
function localBuildEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const next: NodeJS.ProcessEnv = { ...env }
  delete next.NPM_CONFIG_PREFIX
  delete next.npm_config_prefix
  return next
}

/** Progress chatter git prints before the line that actually explains the failure. */
const NOISY_GIT_LINE = /^(?:Cloning into |From |hint:|warning:|remote:|Receiving |Resolving |Counting |Compressing |Total )/i

/** One line describing a failed command, URL-credential redacted. */
const describeFailure = (result: UpdateRunnerResult): string => redactUrlCredentials(rawDescribeFailure(result))

/** The unredacted failure line (see {@link describeFailure}, which is what callers use). */
function rawDescribeFailure(result: UpdateRunnerResult): string {
  if (result.error !== undefined && result.error.length > 0) return result.error
  const stderr = result.stderr.trim()
  if (stderr.length > 0) {
    const lines = stderr.split('\n').map(line => line.trim()).filter(line => line.length > 0)
    const diagnostic = lines.find(line => /^(?:fatal|error):/i.test(line))
    if (diagnostic !== undefined) return diagnostic
    const useful = lines.find(line => !NOISY_GIT_LINE.test(line))
    return useful ?? lines[0] ?? stderr
  }
  const stdout = result.stdout.trim()
  if (stdout.length > 0) return stdout.split('\n').at(-1) ?? stdout
  return `exit ${result.status === null ? 'unknown' : String(result.status)}`
}

export interface UpdateOptions {
  /** This package's root (`<root>/.git` marks a linked checkout). */
  packageRoot: string
  /** Running version (defaults to this build's `VERSION`). */
  currentVersion?: string
  repo?: string
  ref?: string
  check?: boolean
  force?: boolean
  json?: boolean
  env?: NodeJS.ProcessEnv
  runner?: UpdateRunner
  stdout?: (line: string) => void
  stderr?: (line: string) => void
}

export type UpdateMode = 'checkout' | 'global' | 'unsupported'

/** The warning text for an explicit `--repo` that is not the default repository. */
function nonDefaultRepoWarning(repo: string | undefined, resolved: string): string | undefined {
  return repo === undefined || resolved === DEFAULT_UPDATE_REPO ? undefined : `using a non-default repository: ${displayRepoUrl(resolved)}`
}

/** Run `dst update`: exit 0 ok, 1 failure, 2 bad input, 129/130/143 interrupted. */
export async function runUpdate(options: UpdateOptions): Promise<number> {
  const env = options.env ?? process.env
  const baseRunner = options.runner ?? defaultRunner
  const out = options.stdout ?? ((line: string) => { console.log(line) })
  const writeError = options.stderr ?? ((line: string) => { console.error(line) })
  const current = options.currentVersion ?? VERSION
  const json = options.json === true
  /** The failure line of this run, reported once by `finish` (as JSON under `--json`). */
  let failure = ''
  /** True when `failure` came from a rollback step (see `finalize`). */
  let failureInRollback = false
  const err = (line: string): void => { failure = redactUrlCredentials(line); failureInRollback = false }
  /** Record a rollback failure: a signal arriving meanwhile must keep it (see `finalize`). */
  const rollbackErr = (line: string): void => { failure = redactUrlCredentials(line); failureInRollback = true }
  let repoWarning: string | undefined
  let updateLock: UpdateLockHandle | undefined
  const finish = (code: number): number => {
    if (code === 0) return 0
    const line = failure.length > 0 ? failure : 'update failed'
    if (json) {
      out(JSON.stringify({
        ok: false,
        error: line.replace(/^update failed: /, ''),
        ...(repoWarning === undefined ? {} : { warning: repoWarning }),
      }, null, 2))
    } else {
      writeError(line)
    }
    return code
  }

  // Interrupt plumbing: a signal aborts the active child, every later runner call resolves
  // to an interrupted result, and the flow unwinds through its own cleanup.
  const controller = new AbortController()
  let interrupted: NodeJS.Signals | undefined
  const abortedResult = (signal: NodeJS.Signals): UpdateRunnerResult => ({ ok: false, status: null, stdout: '', stderr: '', error: `interrupted by ${signal}` })
  const runner: UpdateRunner = async (cmd, args, opts) => {
    if (interrupted !== undefined) return abortedResult(interrupted)
    const result = await baseRunner(cmd, args, { ...opts, signal: controller.signal })
    if (interrupted !== undefined) return abortedResult(interrupted)
    return result
  }
  /** The raw runner: rollback and cleanup steps must finish even after an interrupt. */
  const plainRunner: UpdateRunner = (cmd, args, opts) => baseRunner(cmd, args, opts)
  const interrupt = (signal: NodeJS.Signals): void => {
    if (interrupted !== undefined) return
    interrupted = signal
    controller.abort()
  }
  const onSigint = (): void => { interrupt('SIGINT') }
  const onSigterm = (): void => { interrupt('SIGTERM') }
  const onSighup = (): void => { interrupt('SIGHUP') }
  // Map a flow result onto the interrupt exit code, keeping a recorded rollback failure.
  const finalize = (code: number): number => {
    if (interrupted === undefined) return finish(code)
    const exit = signalExitCode(interrupted)
    if (code === exit) return finish(code)
    if (failureInRollback && failure.length > 0) {
      err(`update interrupted (${interrupted}) during rollback: ${failure.replace(/^update failed: /, '')}`)
      return finish(exit)
    }
    err(`update interrupted (${interrupted})`)
    return finish(exit)
  }
  process.on('SIGINT', onSigint)
  process.on('SIGTERM', onSigterm)
  process.on('SIGHUP', onSighup)
  try {
    const repoUrl = resolveRepoUrl({
      packageRoot: options.packageRoot,
      env,
      ...(options.repo === undefined ? {} : { repo: options.repo }),
    })
    repoWarning = nonDefaultRepoWarning(options.repo, repoUrl)
    const requestedRef = options.ref === undefined ? undefined : options.ref.trim()
    if (options.ref !== undefined) {
      if (requestedRef === undefined || requestedRef.length === 0) throw new UpdateInputError('--ref needs a value: dst update --ref <tag|branch>')
      validateRefValue(requestedRef)
    }
    if (repoWarning !== undefined && !json) writeError(`warning: ${repoWarning}`)
    const refExplicit = requestedRef !== undefined
    const installMode = await detectInstallModeDetail(options.packageRoot, runner, env)
    const mode: UpdateMode = installMode.mode
    const unsupportedReason = installMode.reason
    if (options.check !== true && mode === 'unsupported') {
      const why = unsupportedReason === undefined ? '' : ` (${unsupportedReason})`
      err(`cannot self-update this installation at ${options.packageRoot}${why}; update it with the package manager that installed it`)
      return finalize(1)
    }

    // Take the per-checkout lock before anything runs (`--check` is read-only, no lock).
    if (options.check !== true && mode === 'checkout') {
      const lock = acquireUpdateLock(resolveGitDir(options.packageRoot))
      if (!lock.ok) {
        err(`update failed: ${lock.error}`)
        return finalize(1)
      }
      updateLock = { path: lock.path, token: lock.token }
    }
    let targetRef: string
    let latestVersion: string | undefined
    if (requestedRef !== undefined) {
      targetRef = requestedRef
      const parsed = parseSemver(requestedRef)
      latestVersion = parsed === undefined ? undefined : formatSemver(parsed)
    } else {
      const listed = await runner('git', ['ls-remote', '--tags', '--refs', repoUrl], { cwd: options.packageRoot, env, timeoutMs: 30_000 })
      if (!listed.ok) {
        err(`update failed: git ls-remote ${displayRepoUrl(repoUrl)} failed: ${describeFailure(listed)}`)
        return finalize(1)
      }
      const latest = pickLatestSemverTag(listed.stdout)
      if (latest === undefined) {
        targetRef = 'main'
      } else {
        targetRef = latest.tag
        latestVersion = latest.version
      }
    }
    const latestSemver = latestVersion === undefined ? undefined : parseSemver(latestVersion)
    // A pre-release local version compares on its base (`0.6.0-rc.1` is up to date only when
    // the remote release is OLDER than `0.6.0`).
    const currentStable = parseSemver(current)
    const currentBase = currentStable ?? parseBaseSemver(current)
    let upToDate = false
    if (latestSemver !== undefined && currentBase !== undefined) {
      const order = compareSemver(latestSemver, currentBase)
      upToDate = currentStable === undefined ? order < 0 : order <= 0
    }
    const checkReport = (isUpToDate: boolean): Record<string, unknown> => ({
      mode,
      ...(unsupportedReason === undefined ? {} : { reason: unsupportedReason }),
      currentVersion: current,
      targetRef,
      ...(latestVersion === undefined ? {} : { targetVersion: latestVersion }),
      upToDate: isUpToDate,
      repoUrl: displayRepoUrl(repoUrl),
      ...(repoWarning === undefined ? {} : { warning: repoWarning }),
    })
    if (options.check === true) {
      if (json) {
        out(JSON.stringify(checkReport(upToDate), null, 2))
      } else if (upToDate) {
        out(`dst ${current} is up to date`)
      } else if (latestVersion === undefined && !refExplicit) {
        out(`no release tags found; will track ${targetRef}`)
      } else {
        out(`dst ${current} -> ${latestVersion ?? targetRef} available (run \`dst update\`)`)
      }
      return finalize(0)
    }
    if (options.force !== true && !refExplicit && upToDate) {
      if (json) out(JSON.stringify(checkReport(true), null, 2))
      else out(`dst ${current} is up to date`)
      return finalize(0)
    }
    const modeContext: ModeContext = {
      ...options,
      env,
      runner,
      plainRunner,
      interrupted: () => interrupted,
      out,
      err,
      rollbackErr,
      json,
      current,
      repoUrl,
      targetRef,
      refExplicit,
      latestVersion,
      ...(repoWarning === undefined ? {} : { warning: repoWarning }),
    }
    if (mode === 'checkout') return finalize(await updateCheckout(modeContext))
    return finalize(await updateGlobal(modeContext))
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    if (error instanceof UpdateInputError) {
      err(message)
      return finish(2)
    }
    err(`update failed: ${message}`)
    return finalize(1)
  } finally {
    process.off('SIGINT', onSigint)
    process.off('SIGTERM', onSigterm)
    process.off('SIGHUP', onSighup)
    if (updateLock !== undefined) releaseUpdateLock(updateLock)
  }
}

interface ModeContext extends UpdateOptions {
  env: NodeJS.ProcessEnv
  /** Abortable runner: a call after a signal resolves to an interrupted result. */
  runner: UpdateRunner
  /** Raw runner: rollback and cleanup steps must finish even after a signal. */
  plainRunner: UpdateRunner
  interrupted: () => NodeJS.Signals | undefined
  out: (line: string) => void
  err: (line: string) => void
  rollbackErr?: (line: string) => void
  json: boolean
  current: string
  repoUrl: string
  targetRef: string
  latestVersion?: string
  refExplicit?: boolean
  warning?: string
}

/** The exit status for an interrupted run: the shell's 128+signal convention. */
const signalExitCode = (signal: NodeJS.Signals): number => (signal === 'SIGINT' ? 130 : signal === 'SIGHUP' ? 129 : 143)

/** Report a failed step: an interrupted run reports the signal, otherwise the failure. */
function failedStep(ctx: ModeContext, reason: string): number {
  const signal = ctx.interrupted()
  if (signal !== undefined) {
    ctx.err(`update interrupted (${signal})`)
    return signalExitCode(signal)
  }
  ctx.err(`update failed: ${reason}`)
  return 1
}

/** Install dependencies (pnpm frozen if available, else npm `--no-package-lock` in checkout). */
async function installDependencies(runner: UpdateRunner, cwd: string, env: NodeJS.ProcessEnv, mode: 'checkout' | 'global'): Promise<string | undefined> {
  const hasPnpmLock = existsSync(join(cwd, 'pnpm-lock.yaml'))
  const pnpmVersion = hasPnpmLock ? await runner('pnpm', ['--version'], { cwd, env, timeoutMs: 30_000 }) : undefined
  if (pnpmVersion !== undefined && pnpmVersion.ok) {
    const frozen = await runner('pnpm', ['install', '--frozen-lockfile'], { cwd, env })
    if (frozen.ok) return undefined
    return `pnpm install --frozen-lockfile failed: ${describeFailure(frozen)}`
  }
  const args = ['install', '--include=dev', '--prefix', cwd]
  if (mode === 'checkout') args.push('--no-package-lock')
  const installed = await runner('npm', args, { cwd, env })
  if (installed.ok) return undefined
  return `npm install failed: ${describeFailure(installed)}`
}

/** Dependency manifests whose change invalidates the node_modules of a previous commit. */
const DEPENDENCY_MANIFESTS = ['package.json', 'pnpm-lock.yaml', 'package-lock.json']

/** Copy `<packageRoot>/dist` aside so a rollback can restore a working build. */
function backupDist(packageRoot: string): string | undefined {
  const distDir = join(packageRoot, 'dist')
  if (!existsSync(distDir)) return undefined
  try {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-tui-dist-backup-'))
    cpSync(distDir, join(dir, 'dist'), { recursive: true })
    return dir
  } catch {
    return undefined
  }
}

/** Put a backed-up `dist/` back in place (best effort). True when it is there afterwards. */
function restoreDistBackup(packageRoot: string, backupDir: string | undefined): boolean {
  if (backupDir === undefined) return false
  const saved = join(backupDir, 'dist')
  if (!existsSync(saved)) return false
  const distDir = join(packageRoot, 'dist')
  try {
    rmSync(distDir, { recursive: true, force: true })
    cpSync(saved, distDir, { recursive: true })
    return existsSync(distDir)
  } catch {
    return false
  }
}

/** Remove a `dist/` backup directory (best effort; never fails a run). */
function removeDistBackup(backupDir: string | undefined): void {
  if (backupDir === undefined) return
  try { rmSync(backupDir, { recursive: true, force: true }) } catch { /* best effort */ }
}

/** Quote one shell word so a recovery command can be pasted verbatim. */
function shellQuote(value: string): string {
  if (process.platform === 'win32') {
    return /^[A-Za-z0-9_./\\:-]+$/.test(value) ? value : `"${value.replace(/"/g, '""')}"`
  }
  if (/^[A-Za-z0-9_./:@%+=,-]+$/.test(value)) return value
  return `'${value.replace(/'/g, "'\\''")}'`
}

/** The exact command sequence that rebuilds a broken checkout install by hand. */
function installRecoveryCommand(packageRoot: string): string {
  const install = existsSync(join(packageRoot, 'pnpm-lock.yaml'))
    ? 'pnpm install --frozen-lockfile'
    : 'npm install --include=dev --no-package-lock'
  return `cd ${shellQuote(packageRoot)} && ${install} && npm run build`
}

/**
 * Manual recovery recipe: `--no-overwrite-ignore` writes, and a `git update-ref` ONLY
 * against the commit this update itself moved `branch` to (`canResetBranchFrom`).
 *
 * A branch the user advanced (or one this update never moved, or a ref tip that could not
 * be read) is never reset by the printed command: the recipe detaches at `previousHead`
 * and leaves the branch alone, so a personal commit can never be dropped.
 */
function guardedRecovery(
  packageRoot: string,
  branch: string | null,
  previousHead: string,
  liveTip: string,
  canResetBranchFrom: string,
): string {
  const root = `cd ${shellQuote(packageRoot)}`
  const at = shellQuote(previousHead)
  const build = 'npm run build'
  const detachOnly = `${root} && git checkout --no-overwrite-ignore --detach ${at} && ${build}`
  if (branch === null) return detachOnly
  const name = shellQuote(branch)
  if (liveTip === previousHead) return `${root} && git checkout --no-overwrite-ignore ${name} && ${build}`
  // Only a branch still standing at the commit this update moved it to may be reset back.
  if (canResetBranchFrom.length > 0 && liveTip === canResetBranchFrom) {
    return `${root} && git checkout --no-overwrite-ignore --detach ${at} && git update-ref refs/heads/${name} ${at} ${shellQuote(liveTip)} && git checkout --no-overwrite-ignore ${name} && ${build}`
  }
  return detachOnly
}

/** Lock file name kept inside the checkout's git directory while an update runs. */
const UPDATE_LOCK_NAME = 'dsh-tui-update.lock'

/** `<root>/.git`, or the `gitdir:` target of a `.git` file (linked worktree/submodule). */
export function resolveGitDir(packageRoot: string): string {
  const dotGit = join(packageRoot, '.git')
  try {
    if (statSync(dotGit).isDirectory()) return dotGit
    const match = /^gitdir:\s*(.+)$/m.exec(readFileSync(dotGit, 'utf8'))
    if (match?.[1] !== undefined) return resolve(packageRoot, match[1].trim())
  } catch {
    /* fall through to the conventional path */
  }
  return dotGit
}

/** Whether a process with `pid` exists (`EPERM` still means it is alive). */
function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException | undefined)?.code === 'EPERM'
  }
}

/** A lock this process holds: its file path plus the token identifying our own install. */
export interface UpdateLockHandle {
  path: string
  token: string
}

/** The exact bytes a lock file carries for one acquisition: `<pid>\n<token>\n`. */
const updateLockContent = (token: string): string => `${process.pid}\n${token}\n`

/** The PID a lock file names (first line of `<pid>\n<token>\n` or a bare `<pid>\n`). */
function updateLockPid(content: string): number | undefined {
  const first = content.split('\n', 1)[0]?.trim() ?? ''
  if (!/^[0-9]+$/.test(first)) return undefined
  const pid = Number.parseInt(first, 10)
  return Number.isSafeInteger(pid) && pid > 0 ? pid : undefined
}

/** `O_EXCL` (`wx`, `0o600`) lock file `<pid>\n<token>\n`: live holder refuses, stale retried once. */
export function acquireUpdateLock(gitDir: string): ({ ok: true } & UpdateLockHandle) | { ok: false; path: string; error: string } {
  const path = join(gitDir, UPDATE_LOCK_NAME)
  const token = randomUUID()
  const content = updateLockContent(token)
  const create = (): 'ok' | 'exists' | { error: string } => {
    try {
      writeFileSync(path, content, { flag: 'wx', mode: 0o600 })
      return 'ok'
    } catch (error) {
      if ((error as NodeJS.ErrnoException | undefined)?.code === 'EEXIST') return 'exists'
      return { error: `could not create the update lock: ${messageOf(error)}` }
    }
  }
  const first = create()
  if (first === 'ok') return { ok: true, path, token }
  if (typeof first === 'object') return { ok: false, path, error: first.error }
  let holderText = ''
  try {
    holderText = readFileSync(path, 'utf8')
  } catch {
    /* vanished or unreadable: treated as stale below */
  }
  const holder = updateLockPid(holderText)
  if (holder !== undefined && processAlive(holder)) {
    return {
      ok: false,
      path,
      error: `Another update (PID ${holder}) holds ${path}; if stale after PID reuse, remove ${path}`,
    }
  }
  // `writeFileSync(..., { flag: 'wx' })` is `open(O_EXCL)` followed by `write()`: a reader
  // arriving between the two sees an empty file that is a LIVE holder, not a stale one. An
  // empty lock younger than five seconds is therefore left alone; an older empty file (or
  // non-empty corrupt content) still reclaims as stale.
  if (holder === undefined && holderText.length === 0) {
    try {
      if (Date.now() - statSync(path).mtimeMs < 5_000) {
        return { ok: false, path, error: `Another update holds ${path}` }
      }
    } catch {
      /* vanished: the retry below reports whatever is still in the way */
    }
  }
  // Stale (dead holder, or unreadable/corrupt content): remove it once and retry the create.
  try {
    rmSync(path, { force: true })
  } catch {
    /* best effort; the retry below reports whatever is still in the way */
  }
  const retry = create()
  if (retry === 'ok') return { ok: true, path, token }
  if (retry === 'exists') return { ok: false, path, error: `Another update holds ${path}` }
  return { ok: false, path, error: retry.error }
}

/** Remove the lock file only while it still holds our exact `<pid>\n<token>` bytes. */
export function releaseUpdateLock(handle: UpdateLockHandle): void {
  try {
    if (readFileSync(handle.path, 'utf8') !== updateLockContent(handle.token)) return
    rmSync(handle.path, { force: true })
  } catch {
    /* already gone, or not ours to remove: best effort cleanup */
  }
}

/** Whether this git accepts `--no-overwrite-ignore` on `merge`/`checkout` (Git 2.14+). */
async function supportsNoOverwriteIgnore(plainRunner: UpdateRunner, packageRoot: string, env: NodeJS.ProcessEnv): Promise<boolean> {
  const version = await plainRunner('git', ['--version'], { cwd: packageRoot, env, timeoutMs: 10_000 })
  if (!version.ok) return false
  const match = /(\d+)\.(\d+)/.exec(version.stdout)
  if (match === null) return false
  const major = Number(match[1])
  const minor = Number(match[2])
  return major > 2 || (major === 2 && minor >= 14)
}

/** The live `refs/heads/<branch>` tip, or `''` when it does not exist. */
async function readLiveRefTip(plainRunner: UpdateRunner, packageRoot: string, env: NodeJS.ProcessEnv, branch: string): Promise<string> {
  const opts = { cwd: packageRoot, env, timeoutMs: 30_000 }
  const tip = await plainRunner('git', ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`], opts)
  return tip.ok ? tip.stdout.trim() : ''
}

/** Linked checkout: fetch, move with `--no-overwrite-ignore`, install and build, with rollback. */
async function updateCheckout(ctx: ModeContext): Promise<number> {
  const { packageRoot, env, runner, plainRunner, out, err, json, current, repoUrl, targetRef } = ctx
  const signalNow = (): NodeJS.Signals | undefined => ctx.interrupted()
  const reportRollback = ctx.rollbackErr ?? err
  const failed = (reason: string): number => failedStep(ctx, reason)
  const gitOpts = { cwd: packageRoot, env, timeoutMs: 30_000 }
  const readCheckoutState = async (): Promise<{ head: string; branch: string | null }> => {
    const head = await plainRunner('git', ['rev-parse', 'HEAD'], gitOpts)
    const branch = await plainRunner('git', ['symbolic-ref', '--quiet', '--short', 'HEAD'], gitOpts)
    return { head: head.ok ? head.stdout.trim() : '', branch: branch.ok && branch.stdout.trim().length > 0 ? branch.stdout.trim() : null }
  }
  const describeHead = (state: { head: string; branch: string | null }): string =>
    `${state.head.length > 0 ? state.head.slice(0, 12) : 'an unknown commit'}${state.branch === null ? ' (detached HEAD)' : ` on ${state.branch}`}`
  const liveTipOf = async (branch: string | null): Promise<string> =>
    branch === null ? '' : readLiveRefTip(plainRunner, packageRoot, env, branch)
  const detachTo = async (rev: string): Promise<UpdateRunnerResult> =>
    await plainRunner('git', ['checkout', '--detach', '--no-overwrite-ignore', '--quiet', rev], gitOpts)
  const attachTo = async (branch: string): Promise<UpdateRunnerResult> =>
    await plainRunner('git', ['checkout', '--no-overwrite-ignore', '--quiet', branch], gitOpts)
  const status = await runner('git', ['status', '--porcelain'], gitOpts)
  if (!status.ok) return failed(`git status failed: ${describeFailure(status)}`)
  if (status.stdout.trim().length > 0) {
    err('working tree has uncommitted changes; commit or stash them before updating')
    return 1
  }

  // Only the branch the user is on may ever be moved by this update (null when detached).
  const symbolic = await runner('git', ['symbolic-ref', '--quiet', '--short', 'HEAD'], gitOpts)
  const previousBranch = symbolic.ok && symbolic.stdout.trim().length > 0 ? symbolic.stdout.trim() : null
  if (ctx.refExplicit !== true && previousBranch !== 'main') {
    err(previousBranch === null
      ? 'update failed: checkout is detached — switch to main or pass --ref <tag|branch>'
      : `update failed: checkout is on branch "${previousBranch}" — switch to main or pass --ref <tag|branch>`)
    return 1
  }
  const headBefore = await runner('git', ['rev-parse', 'HEAD'], gitOpts)
  const previousHead = headBefore.ok ? headBefore.stdout.trim() : ''
  if (previousHead.length === 0) return failed(`cannot read the current HEAD: ${describeFailure(headBefore)}`)
  const restoreLabel = previousHead.slice(0, 12)
  const buildEnv = localBuildEnv(env)
  const recovery = installRecoveryCommand(packageRoot)

  // Keep a working `dist/` from before the update so a rollback can put it back.
  const backupDir = backupDist(packageRoot)
  let buildStarted = false
  let depsTouched = false
  let retainDistBackup = false
  const installRunner: UpdateRunner = (cmd, args, opts) => {
    if ((cmd === 'pnpm' || cmd === 'npm') && args[0] === 'install') depsTouched = true
    return runner(cmd, args, opts)
  }

  // Where the forward move put the checkout, and whether this run moved the branch.
  let movedTo = ''
  let moveDetached = false
  let branchMovedByUpdate = false

  /** Undo this run's move: live git state, changed checkout untouched, `dist/` restored. */
  const rollback = async (reason: string): Promise<number> => {
    const signal = signalNow()
    const label = signal === undefined ? `update failed: ${reason}` : `update interrupted (${signal})`
    const at = restoreLabel
    const code = signal === undefined ? 1 : signalExitCode(signal)
    const report = (message: string): number => {
      reportRollback(message)
      return code
    }
    const distNote = (): string => {
      if (backupDir === undefined) return ''
      if (!buildStarted && existsSync(join(packageRoot, 'dist'))) return ''
      if (restoreDistBackup(packageRoot, backupDir)) return ' Restored the previous dist/ so dst stays runnable.'
      retainDistBackup = true
      return ` The previous dist/ could not be restored; the backup is at ${shellQuote(backupDir)}.`
    }
    const state = await readCheckoutState()
    const movedHead = state.head.length > 0 && state.head !== previousHead
    const branchChanged = state.branch !== previousBranch
    if (!movedHead && !branchChanged) {
      if (!buildStarted && existsSync(join(packageRoot, 'dist'))) return report(`${label}; the checkout was already at ${at}`)
      return report(`${label}; the checkout was already at ${at}.${distNote()}`)
    }
    // Stop before touching Git when the checkout is no longer where the forward move left
    // it (a concurrent commit, branch switch, or tracked edits during the install/build).
    const expectedBranch = moveDetached ? null : previousBranch
    const reasons: string[] = []
    if (state.branch !== expectedBranch) {
      reasons.push(`the checkout moved to ${state.branch === null ? 'a detached HEAD' : `branch ${state.branch}`} instead of ${expectedBranch === null ? 'the detached checkout the update moved to' : `branch ${expectedBranch}`}`)
    }
    if (movedTo.length > 0 && state.head !== movedTo && state.head !== previousHead) {
      reasons.push(`HEAD is now at ${state.head.length > 0 ? state.head.slice(0, 12) : 'an unknown commit'} instead of ${movedTo.slice(0, 12)}`)
    }
    const liveStatus = await plainRunner('git', ['status', '--porcelain', '--untracked-files=no'], gitOpts)
    if (!liveStatus.ok) reasons.push(`git status failed: ${describeFailure(liveStatus)}`)
    else {
      const changes = liveStatus.stdout.split('\n').map(line => line.trim()).filter(line => line.length > 0)
      if (changes.length > 0) {
        const more = changes.length > 5 ? `, +${changes.length - 5} more` : ''
        reasons.push(`the checkout has changes made after the fast-forward (${changes.slice(0, 5).join(', ')}${more})`)
      }
    }
    const tipNote = (tip: string): string =>
      tip.length > 0 && tip !== previousHead ? ` and refs/heads/${previousBranch} is at ${tip.slice(0, 12)}` : ''
    if (reasons.length > 0) {
      const tip = await liveTipOf(previousBranch)
      return report(`${label}; rollback stopped before touching git: ${reasons.join('; ')} — your changes were kept. HEAD is at ${describeHead(state)}${tipNote(tip)} and the previous commit is ${at}; reconcile the checkout, then recover with: ${guardedRecovery(packageRoot, previousBranch, previousHead, tip, branchMovedByUpdate ? movedTo : '')}${distNote()}`)
    }
    // Roll Git back: one protected checkout for a detached update, or a protected detach +
    // CAS branch move + protected re-attach when this run fast-forwarded the branch.
    let failure = ''
    if (moveDetached) {
      if (previousBranch === null) {
        const detached = await detachTo(previousHead)
        if (!detached.ok) failure = `git checkout --detach --no-overwrite-ignore ${at} failed: ${describeFailure(detached)}`
      } else {
        // A branch this run never moved is only verified and re-attached, never reset.
        const tip = await liveTipOf(previousBranch)
        if (tip !== previousHead) {
          failure = `branch ${previousBranch} is at ${tip.length > 0 ? tip.slice(0, 12) : 'an unknown commit'} instead of ${at}, so it was left untouched`
        } else {
          const attached = await attachTo(previousBranch)
          if (!attached.ok) failure = `git checkout --no-overwrite-ignore ${previousBranch} failed: ${describeFailure(attached)}`
        }
      }
    } else if (branchMovedByUpdate && previousBranch !== null) {
      const detached = await detachTo(previousHead)
      if (!detached.ok) failure = `git checkout --detach --no-overwrite-ignore ${at} failed: ${describeFailure(detached)}`
      else {
        const cas = await plainRunner('git', ['update-ref', '-m', 'dst update rollback', `refs/heads/${previousBranch}`, previousHead, movedTo], gitOpts)
        const tip = await liveTipOf(previousBranch)
        if (!cas.ok) {
          failure = tip.length > 0 && tip !== movedTo
            ? `branch ${previousBranch} moved concurrently away from ${movedTo.slice(0, 12)} to ${tip.slice(0, 12)}`
            : `could not update refs/heads/${previousBranch} from ${movedTo.slice(0, 12)} to ${at} (${describeFailure(cas)}); refs/heads/${previousBranch} is still at ${tip.length > 0 ? tip.slice(0, 12) : 'an unreadable commit'}`
        } else if (tip !== previousHead) {
          failure = `refs/heads/${previousBranch} is at ${tip.length > 0 ? tip.slice(0, 12) : 'an unknown commit'} instead of ${at}`
        } else {
          const attached = await attachTo(previousBranch)
          if (!attached.ok) failure = `worktree detached at ${at} and refs/heads/${previousBranch} already moved to ${at}, but re-attaching HEAD to branch ${previousBranch} failed: ${describeFailure(attached)}`
        }
      }
    }
    if (failure === '') {
      const final = await readCheckoutState()
      if (final.head === '' || final.head !== previousHead) failure = `HEAD is at ${describeHead(final)} instead of ${at}`
      else if (previousBranch !== null && final.branch !== previousBranch) failure = `HEAD is not on branch ${previousBranch}`
    }
    if (failure !== '') {
      const live = await readCheckoutState()
      const tip = await liveTipOf(previousBranch)
      return report(`${label}; rollback failed (${failure}) — HEAD is at ${describeHead(live)}${tipNote(tip)} and the previous commit is ${at}; recover with: ${guardedRecovery(packageRoot, previousBranch, previousHead, tip, branchMovedByUpdate ? movedTo : '')}${distNote()}`)
    }
    const moved = movedHead || branchChanged
    const atLabel = moved ? `rolled back to ${at}` : `the checkout was already at ${at}`
    if (!depsTouched && !buildStarted) return report(`${label}; ${atLabel}; dependencies and build untouched`)
    let manifestsChanged = false
    if (moved) {
      const forwardHead = movedTo.length > 0 ? movedTo : state.head
      const changed = await plainRunner('git', ['diff', '--name-only', previousHead, forwardHead, '--', ...DEPENDENCY_MANIFESTS], gitOpts)
      manifestsChanged = changed.ok && changed.stdout.trim().length > 0
    }
    const restoreDistOrRetain = (): boolean => {
      if (restoreDistBackup(packageRoot, backupDir)) return true
      if (backupDir !== undefined && existsSync(join(backupDir, 'dist'))) retainDistBackup = true
      return false
    }
    if (manifestsChanged) {
      const reinstallError = await installDependencies(plainRunner, packageRoot, buildEnv, 'checkout')
      if (reinstallError !== undefined) {
        const restored = restoreDistOrRetain() ? ' — restored the previous dist/' : ' and dist/ is missing or unusable'
        return report(`${label}; ${atLabel} but reinstalling dependencies failed (${reinstallError})${restored}; recover with: ${recovery}`)
      }
    }
    const rebuilt = await plainRunner('npm', ['run', 'build'], { cwd: packageRoot, env: buildEnv })
    if (rebuilt.ok && existsSync(join(packageRoot, 'dist'))) return report(`${label}; ${atLabel} and rebuilt`)
    const rebuildNote = rebuilt.ok ? 'the rebuild left no dist/' : `the rebuild failed (${describeFailure(rebuilt)})`
    if (restoreDistOrRetain()) return report(`${label}; ${atLabel}; ${rebuildNote} — restored the previous dist/`)
    return report(`${label}; ${atLabel} but the install is broken (dist/ is missing or unusable) — recover with: ${recovery}`)
  }
  try {
    // `--no-tags`: fetch only the requested ref (a diverged local tag would abort it).
    const fetched = await runner('git', ['fetch', '--no-tags', '--', repoUrl, targetRef], { cwd: packageRoot, env })
    if (!fetched.ok) return failed(`git fetch ${targetRef} from ${displayRepoUrl(repoUrl)} failed: ${describeFailure(fetched)}`)
    if (signalNow() !== undefined) return await rollback('interrupted')

    // `--no-overwrite-ignore` (Git 2.14+) makes git refuse to overwrite ignored/untracked files.
    if (!(await supportsNoOverwriteIgnore(plainRunner, packageRoot, env))) return failed('safe update needs Git 2.14+ (--no-overwrite-ignore is not supported by this git) — nothing was moved')
    // Resolve the expected commit BEFORE Git moves: a concurrent user commit right after the
    // merge then reads as an unexpected HEAD and the rollback refuses to touch the branch.
    const expectedForwardProbe = await plainRunner('git', ['rev-parse', '--verify', '--quiet', 'FETCH_HEAD^{commit}'], gitOpts)
    const expectedForwardHead = expectedForwardProbe.ok ? expectedForwardProbe.stdout.trim() : ''

    // Only a fast-forward of the current branch moves a branch; other targets detach at
    // FETCH_HEAD. Short LOCAL git steps run on the non-abortable runner.
    const mergeForward = async (what: string): Promise<string> => {
      const merged = await plainRunner('git', ['merge', '--ff-only', '--no-overwrite-ignore', 'FETCH_HEAD'], { cwd: packageRoot, env })
      return merged.ok ? '' : `cannot fast-forward ${what}: ${describeFailure(merged)}`
    }
    const detachForward = async (what: string): Promise<string> => {
      const checkedOut = await detachTo('FETCH_HEAD')
      if (checkedOut.ok) {
        moveDetached = true
        return ''
      }
      return `git checkout --detach ${what} failed: ${describeFailure(checkedOut)}`
    }
    let moveFailure = ''
    if (ctx.refExplicit === true) {
      const tagProbe = await plainRunner('git', ['rev-parse', '--verify', '--quiet', `refs/tags/${targetRef}`], gitOpts)
      if (tagProbe.ok && tagProbe.stdout.trim().length > 0) moveFailure = await detachForward(targetRef)
      else if (previousBranch !== null && targetRef === previousBranch) moveFailure = await mergeForward(targetRef)
      else moveFailure = await detachForward(targetRef)
    } else {
      moveFailure = await mergeForward(`main to ${targetRef}`)
    }
    if (moveFailure !== '') return await rollback(moveFailure)
    const movedHeadProbe = await plainRunner('git', ['rev-parse', 'HEAD'], gitOpts)
    const observedHead = movedHeadProbe.ok ? movedHeadProbe.stdout.trim() : ''
    movedTo = expectedForwardHead.length > 0 ? expectedForwardHead : observedHead
    const forwardConfirmed = expectedForwardHead.length > 0
      ? observedHead === expectedForwardHead
      : observedHead.length > 0
    branchMovedByUpdate = !moveDetached && previousBranch !== null && movedTo.length > 0 && movedTo !== previousHead && forwardConfirmed
    if (signalNow() !== undefined) return await rollback('interrupted')
    const installError = await installDependencies(installRunner, packageRoot, buildEnv, 'checkout')
    if (installError !== undefined) return await rollback(installError)
    buildStarted = true
    const built = await runner('npm', ['run', 'build'], { cwd: packageRoot, env: buildEnv })
    if (!built.ok) return await rollback(`npm run build failed: ${describeFailure(built)}`)
    if (signalNow() !== undefined) return await rollback('interrupted')
    const next = readPackageVersion(packageRoot) ?? ctx.latestVersion ?? current
    const report = {
      ok: true, mode: 'checkout', previousVersion: current, version: next, ref: targetRef,
      repoUrl: displayRepoUrl(repoUrl),
      ...(ctx.warning === undefined ? {} : { warning: ctx.warning }),
    }
    if (json) out(JSON.stringify(report, null, 2))
    else out(`Updated dst (checkout): ${current} -> ${next}`)
    return 0
  } finally {
    if (!retainDistBackup) removeDistBackup(backupDir)
  }
}

/** Step 4B: clone into a temp dir, install/build/pack there, install the tarball globally. */
async function updateGlobal(ctx: ModeContext): Promise<number> {
  const { env, runner, out, err, json, current, repoUrl, targetRef } = ctx
  const tmpDir = mkdtempSync(join(tmpdir(), 'dsh-tui-update-'))
  const cloneDir = join(tmpDir, 'repo')
  const signalNow = (): NodeJS.Signals | undefined => ctx.interrupted()
  const failed = (reason: string): number => failedStep(ctx, reason)
  try {
    const cloned = await runner('git', ['clone', '--depth', '1', '--branch', targetRef, '--', repoUrl, cloneDir], { cwd: tmpDir, env })
    if (!cloned.ok) return failed(`git clone ${targetRef} failed: ${describeFailure(cloned)}`)

    // The clone must really be dsh-tui: never replace another package's global install.
    const pkgName = readPackageName(cloneDir)
    if (pkgName !== 'dsh-tui') {
      err(`refusing to install package "${pkgName ?? 'unknown'}": expected "dsh-tui"`)
      return 1
    }
    const buildEnv = localBuildEnv(env)
    const installError = await installDependencies(runner, cloneDir, buildEnv, 'global')
    if (installError !== undefined) return failed(installError)
    const built = await runner('npm', ['run', 'build'], { cwd: cloneDir, env: buildEnv })
    if (!built.ok) return failed(`npm run build failed: ${describeFailure(built)}`)
    const packed = await runner('npm', ['pack', '--ignore-scripts'], { cwd: cloneDir, env: buildEnv })
    if (!packed.ok) return failed(`npm pack failed: ${describeFailure(packed)}`)
    const tarballName = packed.stdout.split('\n').map(line => line.trim()).filter(line => line.length > 0).at(-1)
    if (tarballName === undefined || !tarballName.endsWith('.tgz')) {
      return failed(`npm pack produced no tarball (${describeFailure(packed)})`)
    }

    // The global install uses the user's own environment: it lands in their configured prefix.
    const installed = await runner('npm', ['install', '-g', '--ignore-scripts', join(cloneDir, tarballName)], { cwd: cloneDir, env })
    if (!installed.ok) return failed(`npm install -g failed: ${describeFailure(installed)}`)
    const signal = signalNow()
    if (signal !== undefined) {
      err(`update interrupted (${signal})`)
      return signalExitCode(signal)
    }
    const next = readPackageVersion(cloneDir) ?? ctx.latestVersion ?? current
    const report = {
      ok: true, mode: 'global', previousVersion: current, version: next, ref: targetRef,
      repoUrl: displayRepoUrl(repoUrl),
      ...(ctx.warning === undefined ? {} : { warning: ctx.warning }),
    }
    if (json) out(JSON.stringify(report, null, 2))
    else {
      out(`Updated dst: ${current} -> ${next}`)
      out('Restart any running dst session to use the new version.')
    }
    return 0
  } finally {
    try {
      rmSync(tmpDir, { recursive: true, force: true })
    } catch {
      /* best effort cleanup */
    }
  }
}
