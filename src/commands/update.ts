/**
 * `dsh-tui update`: self-upgrade to the latest release tag (or an explicit `--ref`).
 *
 * Two install shapes, decided by whether the running package is a linked git checkout:
 *
 * - **Linked checkout** (`<packageRoot>/.git` exists): refuse a dirty tree, fetch tags,
 *   fast-forward `main` (or check out `--ref`), then install and build in place.
 * - **Global npm install**: npm 11's global `prefix` breaks plain `npm install` in place,
 *   so the release is cloned into a temp dir, installed and built *there* with every
 *   `npm_config_prefix` stripped from the environment (`~/.npmrc`'s `prefix=` would
 *   otherwise redirect `devDependencies`), packed, and the tarball installed globally
 *   with the user's own environment so it lands in their configured prefix.
 *
 * Every external command goes through an injectable runner, so the whole flow — including
 * the exact git/npm argument lists and the temp-dir cleanup — is unit-testable without
 * touching the network or the real global prefix.
 */
import { spawn } from 'node:child_process'
import { cpSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, sep } from 'node:path'
import { redactUrlCredentials } from '../core/redact.js'
import { VERSION } from '../version.js'

/** Where releases live when nothing else names a repository. */
export const DEFAULT_UPDATE_REPO = 'git@github.com:fizban007/dsh-tui.git'

/** Bad `dsh-tui update` input (`--repo` with credentials, flag-like `--ref`): exit 2. */
export class UpdateInputError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'UpdateInputError'
  }
}

/** A parsed `X.Y.Z` version. */
export type Semver = readonly [number, number, number]

/**
 * Parse `v?X.Y.Z`. Pre-releases and build metadata are deliberately rejected: only a
 * stable release tag is a default upgrade target.
 */
export function parseSemver(raw: string): Semver | undefined {
  const match = /^v?(\d+)\.(\d+)\.(\d+)$/.exec(String(raw ?? '').trim())
  if (match === null) return undefined
  const major = Number.parseInt(match[1] ?? '', 10)
  const minor = Number.parseInt(match[2] ?? '', 10)
  const patch = Number.parseInt(match[3] ?? '', 10)
  if (!Number.isFinite(major) || !Number.isFinite(minor) || !Number.isFinite(patch)) return undefined
  return [major, minor, patch]
}

/**
 * Parse the `major.minor.patch` base of a version, tolerating a pre-release or build suffix
 * (`0.6.0-rc.1` → `[0, 6, 0]`).
 *
 * Remote release tags are still matched with the strict {@link parseSemver} (only a stable
 * tag is a default upgrade target). This relaxed form exists for the LOCAL running version
 * only: a pre-release like `0.6.0-rc.1` must compare on its `0.6.0` base so an older stable
 * release (`0.5.0`) is never treated as an upgrade that would silently downgrade it.
 */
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

function formatSemver(version: Semver): string {
  return `${version[0]}.${version[1]}.${version[2]}`
}

/**
 * Pick the highest stable semver tag from `git ls-remote --tags --refs` output
 * (`<sha>\trefs/tags/<tag>` per line). Pre-release tags and non-version tags are ignored.
 */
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

/** `repository.url` from a package.json, when it is a non-empty string. */
function packageRepositoryUrl(packageRoot: string): string | undefined {
  try {
    const pkg = JSON.parse(readFileSync(join(packageRoot, 'package.json'), 'utf8')) as { repository?: unknown }
    const repository = pkg.repository
    const url = typeof repository === 'string'
      ? repository
      : (repository !== null && typeof repository === 'object' ? (repository as { url?: unknown }).url : undefined)
    return typeof url === 'string' && url.trim().length > 0 ? url.trim() : undefined
  } catch {
    return undefined
  }
}

/** `version` from a package.json, when it is a non-empty string. */
function readPackageVersion(packageRoot: string): string | undefined {
  try {
    const pkg = JSON.parse(readFileSync(join(packageRoot, 'package.json'), 'utf8')) as { version?: unknown }
    return typeof pkg.version === 'string' && pkg.version.length > 0 ? pkg.version : undefined
  } catch {
    return undefined
  }
}

/** `name` from a package.json, when it is a non-empty string. */
function readPackageName(root: string): string | undefined {
  try {
    const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { name?: unknown }
    return typeof pkg.name === 'string' && pkg.name.length > 0 ? pkg.name : undefined
  } catch {
    return undefined
  }
}

/**
 * A repository URL safe to print: any embedded userinfo is replaced with `[redacted]`.
 *
 * `resolveRepoUrl` already refuses credentialed URLs, so this is defence in depth for
 * warnings, error lines and JSON reports alike — a token or password must never reach the
 * terminal even if a URL carrying one slips through some other path.
 */
function displayRepoUrl(url: string): string {
  return redactUrlCredentials(url)
}

/**
 * Whether ANY `scheme://` segment of a repository URL embeds credentials.
 *
 * Every `://` occurrence in each whitespace token is inspected (not just the last one): a
 * credential can hide before a fragment or query that itself contains a scheme
 * (`https://TOKEN@evil.com/r.git#http://x`, `https://TOKEN@evil.com/r.git?next=https://ok`),
 * and git remote helpers (`https::https://token@host/repo.git`) work the same way. Any
 * number of leading `git+` prefixes (npm's git-host shorthand: `git+https://TOKEN@host`,
 * `git+git+https://TOKEN@host`, `git+ssh://user:pass@host`) is stripped before the scheme
 * is judged. For `http`/`https` any userinfo is a credential (a token or `user:pass@`); for
 * every other scheme a `user:pass@` password is rejected while the normal `ssh://git@host`
 * user name stays allowed. A scp-like `git@host:path` has no `://` and is the ordinary ssh
 * form, never a credential.
 *
 * Only the authority — the text before the first `/`, `?` or `#` — can hold userinfo, and a
 * userinfo can itself contain an `@` (`ssh://user@foo:SECRET@evil.com/r.git`), so the
 * credential separator is the LAST `@` of the authority rather than the first.
 */
function hasEmbeddedUrlCredentials(url: string): boolean {
  for (const token of url.split(/\s+/)) {
    let from = 0
    for (;;) {
      const schemeEnd = token.indexOf('://', from)
      if (schemeEnd < 0) break
      from = schemeEnd + 1
      let start = schemeEnd
      while (start > 0 && /[a-z0-9+.-]/i.test(token[start - 1] ?? '')) start -= 1
      const scheme = token.slice(start, schemeEnd).toLowerCase()
      // `git+https`, `git+git+https`, … are npm/flitter git shorthands for the scheme underneath.
      let baseScheme = scheme
      while (baseScheme.startsWith('git+')) baseScheme = baseScheme.slice('git+'.length)
      const rest = token.slice(schemeEnd + 3)
      // An `@` inside the path/query (`https://host/a@b`) is not userinfo: only the authority
      // (up to the first `/`, `?` or `#`) is inspected, and within it the LAST `@` ends the
      // userinfo — `user@foo:pass@host` puts the password before the final `@`.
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

/** Validate a repository URL: never flag-like, never carrying embedded credentials. */
function validateRepoUrl(url: string): void {
  if (url.startsWith('-')) {
    throw new UpdateInputError('repository URL must not start with "-"')
  }
  if (hasEmbeddedUrlCredentials(url)) {
    // Never echo the value: it carries a password or token.
    throw new UpdateInputError('repository URL must not embed credentials (scheme://user:pass@host): use ssh or a credential helper instead')
  }
}

/**
 * The repository to update from, in precedence order: `--repo`, `DSH_TUI_UPDATE_REPO`,
 * the package's own `repository.url`, then {@link DEFAULT_UPDATE_REPO}.
 */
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
export function isGitCheckout(packageRoot: string): boolean {
  return existsSync(join(packageRoot, '.git'))
}

/** How an install was detected, and why when it cannot be updated in place. */
export interface InstallModeDetail {
  mode: UpdateMode
  /** Human-readable explanation when `mode === 'unsupported'`. */
  reason?: string
}

/**
 * How this copy of dsh-tui was installed, which decides how it may be updated:
 *
 * - `checkout` — a linked git checkout (`<packageRoot>/.git`), updated in place;
 * - `global` — the package npm installed globally under its configured prefix
 *   (`npm prefix -g`), updated by installing a freshly packed tarball;
 * - `unsupported` — anything else (a pnpm/yarn global, a project's `node_modules`, an
 *   exported tree, or a copy whose global prefix could not be probed): self-updating
 *   would install into some other prefix (or nowhere the user runs it from) while
 *   claiming success, so the caller refuses instead.
 *
 * When `npm prefix -g` fails or reports nothing there is no way to prove the copy is the
 * global npm one, and the global flow itself needs npm: that is `unsupported` (never a
 * silent fallback to `global`, which would install the tarball into some other prefix).
 */
export async function detectInstallModeDetail(
  packageRoot: string,
  runner: UpdateRunner,
  env: NodeJS.ProcessEnv = process.env,
): Promise<InstallModeDetail> {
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
  const real = (path: string): string => {
    try {
      return realpathSync(path)
    } catch {
      return path
    }
  }
  const root = real(packageRoot)
  const installed = real(globalPackage)
  return root === installed || root.startsWith(installed + sep)
    ? { mode: 'global' }
    : { mode: 'unsupported', reason: `not under the npm global prefix ${prefixDir}` }
}

/** The detected install mode alone (see {@link detectInstallModeDetail} for the reason). */
export async function detectInstallMode(
  packageRoot: string,
  runner: UpdateRunner,
  env: NodeJS.ProcessEnv = process.env,
): Promise<UpdateMode> {
  return (await detectInstallModeDetail(packageRoot, runner, env)).mode
}

/** Options for one injected command invocation. */
export interface UpdateRunnerOptions {
  cwd?: string
  env?: NodeJS.ProcessEnv
  timeoutMs?: number
  /** Aborted when the user interrupts the update (SIGINT/SIGTERM): the runner kills the child. */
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

/**
 * Injectable command runner: the seam every test uses instead of spawning git/npm.
 * May be synchronous or async; every call site awaits the result.
 */
export type UpdateRunner = (
  cmd: string,
  args: string[],
  opts: UpdateRunnerOptions,
) => UpdateRunnerResult | Promise<UpdateRunnerResult>

/** Cap on captured output per command (the same 16 MiB the old synchronous runner kept). */
const RUNNER_MAX_OUTPUT_CHARS = 16 * 1024 * 1024
/** How long a killed child gets between SIGTERM and the SIGKILL escalation. */
const RUNNER_KILL_GRACE_MS = 1_500

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Default runner: an async `spawn` with a deadline and a non-interactive git environment.
 *
 * The child is tracked through the call's `AbortSignal`: aborting it kills the child with
 * SIGTERM (escalating to SIGKILL after a grace period) and the promise settles when the
 * child exits. That is what lets a SIGINT/SIGTERM delivered to this process alone interrupt
 * a running git/pnpm/npm child instead of waiting for it to finish.
 */
const defaultRunner: UpdateRunner = (cmd, args, opts) => {
  const isGit = cmd === 'git' || cmd.endsWith('/git') || cmd.endsWith('\\git.exe') || cmd === 'git.exe'
  const finalArgs = isGit ? ['-c', 'core.fsmonitor=false', ...args] : args
  const env: NodeJS.ProcessEnv = { ...(opts.env ?? process.env), GIT_TERMINAL_PROMPT: '0' }
  const timeoutMs = opts.timeoutMs ?? 120_000
  const signal = opts.signal
  return new Promise<UpdateRunnerResult>((resolve) => {
    let settled = false
    let child: ReturnType<typeof spawn> | undefined
    let killTimer: NodeJS.Timeout | undefined
    let timeoutTimer: NodeJS.Timeout | undefined
    let stdout = ''
    let stderr = ''
    let overflowed = false
    let timedOut = false
    /** True once a kill (abort, timeout or overflow) was asked for. */
    let killing = false
    const finish = (result: UpdateRunnerResult): void => {
      if (settled) return
      settled = true
      if (killTimer !== undefined) clearTimeout(killTimer)
      if (timeoutTimer !== undefined) clearTimeout(timeoutTimer)
      signal?.removeEventListener('abort', onAbort)
      resolve(result)
    }
    const resultFor = (code: number | null, exitSignal: NodeJS.Signals | null): UpdateRunnerResult => {
      const reason = timedOut
        ? `command timed out after ${timeoutMs}ms`
        : overflowed
          ? 'command output exceeded the buffer limit'
          : signal?.aborted === true || exitSignal === 'SIGTERM' || exitSignal === 'SIGKILL'
            ? 'interrupted'
            : exitSignal !== null ? `terminated by ${exitSignal}` : undefined
      return {
        ok: reason === undefined && code === 0,
        status: typeof code === 'number' ? code : null,
        stdout,
        stderr,
        ...(reason === undefined ? {} : { error: reason }),
      }
    }
    /** Signal the child's whole process group (falling back to the child alone). */
    const signalChild = (sig: NodeJS.Signals): void => {
      if (child === undefined) return
      try {
        if (process.platform !== 'win32' && child.pid !== undefined) process.kill(-child.pid, sig)
        else child.kill(sig)
        return
      } catch {
        /* fall through to the child handle */
      }
      try {
        child.kill(sig)
      } catch {
        /* the child is already gone */
      }
    }
    /**
     * Let go of the child's pipes. A grandchild that inherited them (a `sleep` inside a
     * wrapper script, an npm postinstall) can hold `close` back long after the direct child
     * died; once we are killing anyway, settle without waiting for that.
     */
    const releaseStreams = (): void => {
      try {
        child?.stdout?.destroy()
      } catch {
        /* destroying a closed pipe is harmless */
      }
      try {
        child?.stderr?.destroy()
      } catch {
        /* destroying a closed pipe is harmless */
      }
      try {
        child?.unref?.()
      } catch {
        /* unreffing a dead child is harmless */
      }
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
      child = spawn(cmd, finalArgs, {
        ...(opts.cwd === undefined ? {} : { cwd: opts.cwd }),
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
        // A new process group, so a kill reaches the whole tree (sh → git/npm → children).
        detached: process.platform !== 'win32',
      })
    } catch (error) {
      finish({ ok: false, status: null, stdout: '', stderr: '', error: messageOf(error) })
      return
    }
    child.stdout?.on('data', (chunk: string | Buffer) => { collect(chunk, 'stdout') })
    child.stderr?.on('data', (chunk: string | Buffer) => { collect(chunk, 'stderr') })
    child.once('error', (error) => {
      finish({ ok: false, status: null, stdout, stderr, error: messageOf(error) })
    })
    // The child is gone; if it was being killed an escaped grandchild may still hold the
    // pipes, so let go of them and settle instead of waiting for `close`.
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

/** One line describing a failed command, preferring the child's own message. */
function describeFailure(result: UpdateRunnerResult): string {
  if (result.error !== undefined && result.error.length > 0) return result.error
  const stderr = result.stderr.trim()
  if (stderr.length > 0) return stderr.split('\n')[0] ?? stderr
  const stdout = result.stdout.trim()
  if (stdout.length > 0) return stdout.split('\n').at(-1) ?? stdout
  return `exit ${result.status === null ? 'unknown' : String(result.status)}`
}

export interface UpdateOptions {
  /** This package's root (`<root>/.git` marks a linked checkout). */
  packageRoot: string
  /** The version running right now (defaults to this build's `VERSION`). */
  currentVersion?: string
  /** Repository URL override (`--repo`). */
  repo?: string
  /** Explicit tag or branch (`--ref`). */
  ref?: string
  /** Report what would happen without changing anything (`--check`). */
  check?: boolean
  /** Update even when the current version is already the latest (`--force`). */
  force?: boolean
  /** Print the result as JSON. */
  json?: boolean
  env?: NodeJS.ProcessEnv
  runner?: UpdateRunner
  /** Line writers, injectable so tests capture output without console spies. */
  stdout?: (line: string) => void
  stderr?: (line: string) => void
}

export type UpdateMode = 'checkout' | 'global' | 'unsupported'

interface CheckReport {
  mode: UpdateMode
  /** Why the install is `unsupported` (only present for that mode). */
  reason?: string
  currentVersion: string
  targetRef: string
  targetVersion?: string
  upToDate: boolean
  repoUrl: string
  /** Present when an explicit `--repo` pointed somewhere other than the default. */
  warning?: string
}

interface UpdateReport {
  ok: true
  mode: UpdateMode
  previousVersion: string
  version: string
  ref: string
  repoUrl: string
  /** Present when an explicit `--repo` pointed somewhere other than the default. */
  warning?: string
}

/** The warning text for an explicit `--repo` that is not the default repository. */
function nonDefaultRepoWarning(repo: string | undefined, resolved: string): string | undefined {
  if (repo === undefined || resolved === DEFAULT_UPDATE_REPO) return undefined
  // Printed (and put in every JSON report): redact any userinfo as defence in depth.
  return `using a non-default repository: ${displayRepoUrl(resolved)}`
}

/**
 * Run `dsh-tui update`. Returns the process exit code: 0 on success (including "already up
 * to date" and `--check`), 1 on a failed step, 2 on bad input, 130 when interrupted by
 * SIGINT and 143 when interrupted by SIGTERM.
 */
export async function runUpdate(options: UpdateOptions): Promise<number> {
  const env = options.env ?? process.env
  const baseRunner = options.runner ?? defaultRunner
  const out = options.stdout ?? ((line: string) => { console.log(line) })
  const writeError = options.stderr ?? ((line: string) => { console.error(line) })
  const current = options.currentVersion ?? VERSION
  const json = options.json === true
  /**
   * The failure line of this run, collected by `err` and reported once by `finish`: with
   * `--json` a failure is machine-readable too (`{ ok: false, error }` on stdout) instead of
   * human text a JSON consumer cannot parse.
   */
  let failure = ''
  const err = (line: string): void => { failure = line }
  /** Set when an explicit `--repo` is not the default repository (see `nonDefaultRepoWarning`). */
  let repoWarning: string | undefined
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

  // ---- Interrupt plumbing ------------------------------------------------------------- //
  //
  // Subprocesses are asynchronous (see `defaultRunner`), so a SIGINT/SIGTERM delivered to
  // this process — even to its PID alone, not the whole process group — is handled while
  // git/pnpm/npm is still running: the abort signal kills the active child, every later
  // runner call resolves to an interrupted result instead of starting anything new, and the
  // flow unwinds through its own cleanup (rollback in checkout mode, temp-dir removal in
  // global mode) before returning 130 (SIGINT) or 143 (SIGTERM).
  const controller = new AbortController()
  let interrupted: NodeJS.Signals | undefined
  const abortedResult = (signal: NodeJS.Signals): UpdateRunnerResult => ({
    ok: false, status: null, stdout: '', stderr: '', error: `interrupted by ${signal}`,
  })
  /**
   * The abortable runner every flow step uses. Once a signal has arrived it never starts
   * another command, and a command that happened to finish at the same instant still counts
   * as interrupted so the flow cannot take a "successful step" after the signal.
   */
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
  /** Map a flow result onto the interrupt exit code when a signal arrived during the run. */
  const finalize = (code: number): number => {
    if (interrupted === undefined) return finish(code)
    const exit = signalExitCode(interrupted)
    if (code === exit) return finish(code)
    err(`update interrupted (${interrupted})`)
    return finish(exit)
  }
  process.on('SIGINT', onSigint)
  process.on('SIGTERM', onSigterm)

  try {
    const repoUrl = resolveRepoUrl({
      packageRoot: options.packageRoot,
      env,
      ...(options.repo === undefined ? {} : { repo: options.repo }),
    })
    // An explicit `--repo` that is not the default repository is honoured, but said out
    // loud: the tarball/checkout then comes from somewhere the user named rather than from
    // the project's own releases. Text mode warns on stderr; `--json` carries a `warning`
    // field in every report (success, check and failure alike).
    repoWarning = nonDefaultRepoWarning(options.repo, repoUrl)
    const requestedRef = options.ref === undefined ? undefined : options.ref.trim()
    if (options.ref !== undefined) {
      if (requestedRef === undefined || requestedRef.length === 0) {
        throw new UpdateInputError('--ref needs a value: dsh-tui update --ref <tag|branch>')
      }
      // A ref is handed to `git checkout`/`git clone --branch`: never let it be read as a flag.
      if (requestedRef.startsWith('-')) {
        throw new UpdateInputError('--ref must not start with "-"')
      }
    }
    if (repoWarning !== undefined && !json) writeError(`warning: ${repoWarning}`)
    const refExplicit = requestedRef !== undefined

    // Which installer owns this copy decides how — or whether — it can be updated. The probe
    // also runs for `--check`, so a JSON check reports `unsupported` accurately instead of
    // calling every non-checkout tree `global`. A real update refuses an install it cannot
    // update safely (including one whose `npm prefix -g` probe failed) rather than installing
    // the tarball into some other prefix while claiming success.
    const installMode = await detectInstallModeDetail(options.packageRoot, runner, env)
    const mode: UpdateMode = installMode.mode
    const unsupportedReason = installMode.reason
    if (options.check !== true && mode === 'unsupported') {
      const why = unsupportedReason === undefined ? '' : ` (${unsupportedReason})`
      err(`cannot self-update this installation at ${options.packageRoot}${why}; update it with the package manager that installed it`)
      return finalize(1)
    }

    // ---- Step 1: which ref to move to ------------------------------------------------ //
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
        // No stable tag to compare against: track main and let git decide.
        targetRef = 'main'
      } else {
        targetRef = latest.tag
        latestVersion = latest.version
      }
    }
    const latestSemver = latestVersion === undefined ? undefined : parseSemver(latestVersion)
    // The local version may be a pre-release (`0.6.0-rc.1`): compare on its `major.minor.patch`
    // base. A pre-release is only "up to date" when the remote release is OLDER than its base
    // (`0.5.0 < 0.6.0`), so an older stable release can never silently downgrade it; a stable
    // release of the same base (`0.6.0` vs `0.6.0-rc.1`) is still offered as an upgrade.
    const currentStable = parseSemver(current)
    const currentBase = currentStable ?? parseBaseSemver(current)
    let upToDate = false
    if (latestSemver !== undefined && currentBase !== undefined) {
      const order = compareSemver(latestSemver, currentBase)
      upToDate = currentStable === undefined ? order < 0 : order <= 0
    }

    // ---- Step 2: --check --------------------------------------------------------------- //
    if (options.check === true) {
      const report: CheckReport = {
        mode,
        ...(unsupportedReason === undefined ? {} : { reason: unsupportedReason }),
        currentVersion: current,
        targetRef,
        ...(latestVersion === undefined ? {} : { targetVersion: latestVersion }),
        upToDate,
        repoUrl: displayRepoUrl(repoUrl),
        ...(repoWarning === undefined ? {} : { warning: repoWarning }),
      }
      if (json) {
        out(JSON.stringify(report, null, 2))
      } else if (upToDate) {
        out(`dsh-tui ${current} is up to date`)
      } else if (latestVersion === undefined && !refExplicit) {
        // No release tag to compare against: say so plainly rather than calling a branch a
        // newer version number.
        out(`no release tags found; will track ${targetRef}`)
      } else {
        out(`dsh-tui ${current} -> ${latestVersion ?? targetRef} available (run \`dsh-tui update\`)`)
      }
      return finalize(0)
    }

    // ---- Step 3: already up to date --------------------------------------------------- //
    if (options.force !== true && !refExplicit && upToDate) {
      const report: CheckReport = {
        mode,
        ...(unsupportedReason === undefined ? {} : { reason: unsupportedReason }),
        currentVersion: current,
        targetRef,
        ...(latestVersion === undefined ? {} : { targetVersion: latestVersion }),
        upToDate: true,
        repoUrl: displayRepoUrl(repoUrl),
        ...(repoWarning === undefined ? {} : { warning: repoWarning }),
      }
      if (json) out(JSON.stringify(report, null, 2))
      else out(`dsh-tui ${current} is up to date`)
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
      json,
      current,
      repoUrl,
      targetRef,
      refExplicit,
      latestVersion,
      ...(repoWarning === undefined ? {} : { warning: repoWarning }),
    }

    // ---- Step 4A: linked git checkout --------------------------------------------------- //
    if (mode === 'checkout') return finalize(await updateCheckout(modeContext))

    // ---- Step 4B: global npm install ---------------------------------------------------- //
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
  }
}

interface ModeContext {
  packageRoot: string
  env: NodeJS.ProcessEnv
  /** Abortable runner: a call made after a signal resolves to an interrupted result. */
  runner: UpdateRunner
  /** Raw runner (no interrupt signal): rollback and cleanup steps must finish even after a signal. */
  plainRunner: UpdateRunner
  /** The signal that interrupted this run, or undefined while it is still running. */
  interrupted: () => NodeJS.Signals | undefined
  out: (line: string) => void
  err: (line: string) => void
  json: boolean
  current: string
  repoUrl: string
  targetRef: string
  latestVersion?: string
  force?: boolean
  refExplicit?: boolean
  /** Warning for a non-default `--repo` (repeated in the JSON success report). */
  warning?: string
}

/** The exit status for an interrupted run: the shell's 128+signal convention. */
function signalExitCode(signal: NodeJS.Signals): number {
  return signal === 'SIGINT' ? 130 : 143
}

/**
 * Install dependencies in `cwd`: pnpm when the lockfile and binary are there, else npm.
 * Returns `undefined` on success, or a one-line failure reason the caller reports.
 *
 * The install NEVER resolves or rewrites a lockfile, in either mode: a failed
 * `pnpm install --frozen-lockfile` fails outright instead of falling back to an unfrozen
 * `pnpm install` (which would silently re-resolve dependencies and dirty `pnpm-lock.yaml`),
 * and the npm fallback is always told not to create a `package-lock.json` in `checkout`
 * mode (the linked working tree must stay clean). The same frozen rule applies to a temp
 * clone in `global` mode, so both modes install exactly what the lockfile pins.
 */
async function installDependencies(
  runner: UpdateRunner,
  cwd: string,
  env: NodeJS.ProcessEnv,
  mode: 'checkout' | 'global',
): Promise<string | undefined> {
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

/**
 * Copy `<packageRoot>/dist` aside before an update touches anything: a rollback whose
 * rebuild fails can put a working `dist/` back instead of leaving a dead install. Returns
 * the temporary backup directory, or `undefined` when there is no `dist/` to keep (or the
 * copy failed — a backup is a safety net, never a reason to refuse the update).
 */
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
  try {
    rmSync(backupDir, { recursive: true, force: true })
  } catch {
    /* best effort cleanup */
  }
}

/** The exact command sequence that rebuilds a broken checkout install by hand. */
function installRecoveryCommand(packageRoot: string): string {
  const install = existsSync(join(packageRoot, 'pnpm-lock.yaml'))
    ? 'pnpm install --frozen-lockfile'
    : 'npm install --include=dev --no-package-lock'
  return `cd ${packageRoot} && ${install} && npm run build`
}

/**
 * Step 4A: move the linked checkout to the target ref, then install and build in place.
 *
 * Branch safety: the branch the user started on (`previousBranch`) is recorded first, and a
 * tag or any ref that is not that branch is checked out detached at `FETCH_HEAD` — no other
 * local branch is ever checked out, moved or reset, so unpushed commits on `dev` (or an
 * untouched `main`) survive a failed update. A rollback puts `previousBranch` back and only
 * runs `git reset --hard` on a branch THIS run actually fast-forwarded. `dist/` is backed up
 * before anything changes so a rollback can restore a working install even when the rollback
 * rebuild itself fails.
 */
async function updateCheckout(ctx: ModeContext): Promise<number> {
  const { packageRoot, env, runner, plainRunner, out, err, json, current, repoUrl, targetRef } = ctx
  const signalNow = (): NodeJS.Signals | undefined => ctx.interrupted()
  /** A failed step before anything moved: interrupted runs report the signal, others the failure. */
  const failed = (reason: string): number => {
    const signal = signalNow()
    if (signal !== undefined) {
      err(`update interrupted (${signal})`)
      return signalExitCode(signal)
    }
    err(`update failed: ${reason}`)
    return 1
  }

  const status = await runner('git', ['status', '--porcelain'], { cwd: packageRoot, env, timeoutMs: 30_000 })
  if (!status.ok) return failed(`git status failed: ${describeFailure(status)}`)
  if (status.stdout.trim().length > 0) {
    err('working tree has uncommitted changes; commit or stash them before updating')
    return 1
  }

  // Which branch the user is on (null when detached): the rollback restores this branch, and
  // only the branch the user is on may ever be moved or reset by this update.
  const symbolic = await runner('git', ['symbolic-ref', '--quiet', '--short', 'HEAD'], { cwd: packageRoot, env, timeoutMs: 30_000 })
  const previousBranch = symbolic.ok && symbolic.stdout.trim().length > 0 ? symbolic.stdout.trim() : null
  if (ctx.refExplicit !== true && previousBranch !== 'main') {
    err(previousBranch === null
      ? 'update failed: checkout is detached — switch to main or pass --ref <tag|branch>'
      : `update failed: checkout is on branch "${previousBranch}" — switch to main or pass --ref <tag|branch>`)
    return 1
  }

  // Remember exactly where the checkout was before anything moves it: a failed install or
  // build after the move rolls git and `dist/` back to this state instead of leaving a
  // broken install behind.
  const headBefore = await runner('git', ['rev-parse', 'HEAD'], { cwd: packageRoot, env, timeoutMs: 30_000 })
  const previousHead = headBefore.ok ? headBefore.stdout.trim() : ''
  if (previousHead.length === 0) return failed(`cannot read the current HEAD: ${describeFailure(headBefore)}`)

  const restoreLabel = previousHead.slice(0, 12)
  const buildEnv = localBuildEnv(env)
  const recovery = installRecoveryCommand(packageRoot)

  /**
   * Read the checkout's real HEAD and branch through the non-abortable `plainRunner`: the
   * abortable runner cannot answer once a signal stopped it, and rollback must know what
   * the run actually changed rather than trust a state captured before the move.
   */
  const readCheckoutState = async (): Promise<{ head: string; branch: string | null }> => {
    const head = await plainRunner('git', ['rev-parse', 'HEAD'], { cwd: packageRoot, env, timeoutMs: 30_000 })
    const branch = await plainRunner('git', ['symbolic-ref', '--quiet', '--short', 'HEAD'], { cwd: packageRoot, env, timeoutMs: 30_000 })
    return {
      head: head.ok ? head.stdout.trim() : '',
      branch: branch.ok && branch.stdout.trim().length > 0 ? branch.stdout.trim() : null,
    }
  }

  // Keep a working `dist/` from before the update so a rollback whose rebuild fails can put
  // it back; whichever way the run ends, the backup directory is removed.
  const backupDir = backupDist(packageRoot)
  /**
   * Whether the forward `npm run build` has begun. `npm run clean` inside it removes `dist/`
   * before compiling, so an interrupt that lands while the build runs can leave no `dist/`
   * at all — even on an up-to-date checkout whose git state never moved.
   */
  let buildStarted = false

  /**
   * Put the checkout back where it was before the move and leave a working `dist/` behind.
   *
   * `reason` names the step that failed; an interrupted run reports the signal (and its
   * 130/143 exit code) instead. Everything here runs on `plainRunner`, so it completes even
   * after an interrupt aborted the flow — and git is asked where HEAD and the branch really
   * are, so the function never claims a rollback it did not actually perform.
   */
  const rollback = async (reason: string): Promise<number> => {
    const signal = signalNow()
    const label = signal === undefined ? `update failed: ${reason}` : `update interrupted (${signal})`
    const code = signal === undefined ? 1 : signalExitCode(signal)
    const state = await readCheckoutState()
    const movedHead = state.head.length > 0 && state.head !== previousHead
    const branchChanged = state.branch !== previousBranch
    // Nothing moved (the failed step was the move itself, or the merge was a no-op). Under a
    // signal there is nothing to undo in git and no forward step ran, so report and stop —
    // but an up-to-date checkout's build may have started (`npm run clean` removes `dist/`)
    // and been interrupted, leaving no output at all: put the pre-update backup back before
    // the `finally` discards it.
    if (!movedHead && !branchChanged && signal !== undefined) {
      if (backupDir !== undefined && (buildStarted || !existsSync(join(packageRoot, 'dist')))) {
        restoreDistBackup(packageRoot, backupDir)
      }
      err(label)
      return code
    }
    // Dependency manifests changed with the move? Then node_modules built for the failed
    // target does not match previousHead and must be reinstalled before the rollback build.
    let manifestsChanged = false
    if (movedHead) {
      const changed = await plainRunner(
        'git',
        ['diff', '--name-only', previousHead, state.head, '--', ...DEPENDENCY_MANIFESTS],
        { cwd: packageRoot, env, timeoutMs: 30_000 },
      )
      manifestsChanged = changed.ok && changed.stdout.trim().length > 0
    }
    // Restore git state: back onto the branch the user was on (a detached checkout is undone
    // by that checkout; no other branch is ever touched), then reset THAT branch hard only
    // when its own HEAD still differs from `previousHead` — a branch this run never moved
    // (or a no-op merge) is already at `previousHead` and its unpushed commits stay put.
    let restored = true
    let verified = false
    let gitFailure = ''
    if (previousBranch !== null) {
      const back = await plainRunner('git', ['checkout', '--quiet', previousBranch], { cwd: packageRoot, env })
      if (!back.ok) {
        restored = false
        gitFailure = `git checkout ${previousBranch} failed: ${describeFailure(back)}`
      } else {
        const onBranch = await readCheckoutState()
        if (onBranch.branch !== previousBranch) {
          restored = false
          gitFailure = `HEAD is not on branch ${previousBranch}`
        } else if (onBranch.head !== previousHead) {
          const reset = await plainRunner('git', ['reset', '--hard', previousHead], { cwd: packageRoot, env })
          if (!reset.ok) {
            restored = false
            gitFailure = `git reset --hard ${restoreLabel} failed: ${describeFailure(reset)}`
          }
        } else {
          verified = true
        }
      }
    } else {
      const detached = await plainRunner('git', ['checkout', '--detach', '--quiet', previousHead], { cwd: packageRoot, env })
      if (!detached.ok) {
        restored = false
        gitFailure = `git checkout --detach ${restoreLabel} failed: ${describeFailure(detached)}`
      }
    }
    // Verify the restore really landed before claiming it: a checkout or reset that reported
    // success but left HEAD elsewhere is a failed rollback, not a rollback.
    if (restored && !verified) {
      const finalState = await readCheckoutState()
      if (finalState.head === '' || finalState.head !== previousHead) {
        restored = false
        gitFailure = `HEAD is at ${finalState.head.length > 0 ? finalState.head.slice(0, 12) : 'an unknown commit'} instead of ${restoreLabel}`
      } else if (previousBranch !== null && finalState.branch !== previousBranch) {
        restored = false
        gitFailure = `HEAD is not on branch ${previousBranch}`
      }
    }
    if (!restored) {
      err(`${label}; rollback failed (${gitFailure}) — recover with: cd ${packageRoot} && git checkout ${previousBranch ?? previousHead} && git reset --hard ${previousHead} && npm run build`)
      return code
    }
    const moved = movedHead || branchChanged
    const atLabel = moved ? `rolled back to ${restoreLabel}` : `the checkout was already at ${restoreLabel}`
    if (manifestsChanged) {
      const reinstallError = await installDependencies(plainRunner, packageRoot, buildEnv, 'checkout')
      if (reinstallError !== undefined) {
        // The rollback reinstall failed, so node_modules may not match this commit while
        // `dist/` may already be gone: put the pre-update dist/ back when there is one, and
        // always name the missing dist and the exact recovery command.
        if (restoreDistBackup(packageRoot, backupDir)) {
          err(`${label}; ${atLabel} but reinstalling dependencies failed (${reinstallError}) — restored the previous dist/; recover with: ${recovery}`)
        } else {
          err(`${label}; ${atLabel} but reinstalling dependencies failed (${reinstallError}) and dist/ is missing or unusable — recover with: ${recovery}`)
        }
        return code
      }
    }
    const rebuilt = await plainRunner('npm', ['run', 'build'], { cwd: packageRoot, env: buildEnv })
    if (rebuilt.ok && existsSync(join(packageRoot, 'dist'))) {
      err(`${label}; ${atLabel} and rebuilt`)
      return code
    }
    // The rollback build did not leave a usable `dist/`: put the pre-update backup back.
    const rebuildNote = rebuilt.ok ? 'the rebuild left no dist/' : `the rebuild failed (${describeFailure(rebuilt)})`
    if (restoreDistBackup(packageRoot, backupDir)) {
      err(`${label}; ${atLabel}; ${rebuildNote} — restored the previous dist/`)
      return code
    }
    err(`${label}; ${atLabel} but the install is broken (dist/ is missing or unusable) — recover with: ${recovery}`)
    return code
  }

  try {
    // Fetch from the repository this run resolved (never a hardcoded `origin`: `--repo` and
    // DSH_TUI_UPDATE_REPO must be honoured) for the exact ref being installed.
    const fetched = await runner('git', ['fetch', '--tags', '--', repoUrl, targetRef], { cwd: packageRoot, env })
    if (!fetched.ok) return failed(`git fetch ${targetRef} from ${displayRepoUrl(repoUrl)} failed: ${describeFailure(fetched)}`)

    // Move to the target. Only a fast-forward of the branch the user is already on moves a
    // branch; every other target (a tag, another branch, a commit) is checked out detached
    // at the fetched commit, so no local branch is ever moved or later reset by this update.
    // From here on every failure goes through `rollback`: the move command may have finished
    // just as a signal aborted its runner call, so only git can say whether HEAD moved.
    if (ctx.refExplicit === true) {
      const tagProbe = await runner('git', ['rev-parse', '--verify', '--quiet', `refs/tags/${targetRef}`], { cwd: packageRoot, env, timeoutMs: 30_000 })
      if (tagProbe.ok && tagProbe.stdout.trim().length > 0) {
        const checkedOut = await runner('git', ['checkout', '--detach', 'FETCH_HEAD'], { cwd: packageRoot, env })
        if (!checkedOut.ok) return await rollback(`git checkout --detach ${targetRef} failed: ${describeFailure(checkedOut)}`)
      } else if (previousBranch !== null && targetRef === previousBranch) {
        const merged = await runner('git', ['merge', '--ff-only', 'FETCH_HEAD'], { cwd: packageRoot, env })
        if (!merged.ok) return await rollback(`cannot fast-forward ${targetRef}: ${describeFailure(merged)}`)
      } else {
        const checkedOut = await runner('git', ['checkout', '--detach', 'FETCH_HEAD'], { cwd: packageRoot, env })
        if (!checkedOut.ok) return await rollback(`git checkout --detach ${targetRef} failed: ${describeFailure(checkedOut)}`)
      }
    } else {
      const merged = await runner('git', ['merge', '--ff-only', 'FETCH_HEAD'], { cwd: packageRoot, env })
      if (!merged.ok) return await rollback(`cannot fast-forward main to ${targetRef}: ${describeFailure(merged)}`)
    }

    // Where HEAD ended up, through the non-abortable runner: a signal can land as the move
    // finishes, and whether HEAD actually moved decides whether anything must be rolled
    // back (`rollback` re-reads the state itself).
    await plainRunner('git', ['rev-parse', 'HEAD'], { cwd: packageRoot, env, timeoutMs: 30_000 })
    if (signalNow() !== undefined) return await rollback('interrupted')

    // From here HEAD (or the working tree) has changed: an install or build failure must roll
    // the checkout back. The rollback uses the plain runner: it has to finish even when a
    // signal interrupted the run.
    const installError = await installDependencies(runner, packageRoot, buildEnv, 'checkout')
    if (installError !== undefined) return await rollback(installError)
    // The build may remove `dist/` (`npm run clean`) before it compiles: an interrupt from
    // here on must restore the backup even when the checkout itself never moved.
    buildStarted = true
    const built = await runner('npm', ['run', 'build'], { cwd: packageRoot, env: buildEnv })
    if (!built.ok) return await rollback(`npm run build failed: ${describeFailure(built)}`)
    // A signal that lands after the build succeeded still interrupts: roll back rather than
    // claim the update was applied.
    if (signalNow() !== undefined) return await rollback('interrupted')

    const next = readPackageVersion(packageRoot) ?? ctx.latestVersion ?? current
    const report: UpdateReport = {
      ok: true, mode: 'checkout', previousVersion: current, version: next, ref: targetRef,
      repoUrl: displayRepoUrl(repoUrl),
      ...(ctx.warning === undefined ? {} : { warning: ctx.warning }),
    }
    if (json) out(JSON.stringify(report, null, 2))
    else out(`Updated dsh-tui (checkout): ${current} -> ${next}`)
    return 0
  } finally {
    removeDistBackup(backupDir)
  }
}

/** Step 4B: clone into a temp dir, install/build/pack there, install the tarball globally. */
async function updateGlobal(ctx: ModeContext): Promise<number> {
  const { env, runner, out, err, json, current, repoUrl, targetRef } = ctx
  const tmpDir = mkdtempSync(join(tmpdir(), 'dsh-tui-update-'))
  const cloneDir = join(tmpDir, 'repo')
  const signalNow = (): NodeJS.Signals | undefined => ctx.interrupted()
  /** A failed step: interrupted runs report the signal, others the step failure. */
  const failed = (reason: string): number => {
    const signal = signalNow()
    if (signal !== undefined) {
      err(`update interrupted (${signal})`)
      return signalExitCode(signal)
    }
    err(`update failed: ${reason}`)
    return 1
  }
  const removeTempDir = (): void => {
    try {
      rmSync(tmpDir, { recursive: true, force: true })
    } catch {
      /* best effort cleanup */
    }
  }
  try {
    // `--` keeps a repository path or URL from ever being read as an option.
    const cloned = await runner('git', ['clone', '--depth', '1', '--branch', targetRef, '--', repoUrl, cloneDir], {
      cwd: tmpDir,
      env,
    })
    if (!cloned.ok) return failed(`git clone ${targetRef} failed: ${describeFailure(cloned)}`)

    // The clone must really be dsh-tui: packing and globally installing whatever a
    // hijacked repository (or a mistyped --repo) served would silently replace another
    // package's global install. Checked before any dependency is installed or packed.
    const pkgName = readPackageName(cloneDir)
    if (pkgName !== 'dsh-tui') {
      err(`refusing to install package "${pkgName ?? 'unknown'}": expected "dsh-tui"`)
      return 1
    }

    // Inside the clone everything runs with the npm prefix variables stripped, so a
    // `prefix=` in `~/.npmrc` cannot redirect dev dependencies to the global tree.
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
    const installed = await runner('npm', ['install', '-g', '--ignore-scripts', join(cloneDir, tarballName)], {
      cwd: cloneDir,
      env,
    })
    if (!installed.ok) return failed(`npm install -g failed: ${describeFailure(installed)}`)

    // A signal that lands after the last step still means the user cancelled: never print
    // "Updated" for an interrupted run.
    const signal = signalNow()
    if (signal !== undefined) {
      err(`update interrupted (${signal})`)
      return signalExitCode(signal)
    }

    const next = readPackageVersion(cloneDir) ?? ctx.latestVersion ?? current
    const report: UpdateReport = {
      ok: true, mode: 'global', previousVersion: current, version: next, ref: targetRef,
      repoUrl: displayRepoUrl(repoUrl),
      ...(ctx.warning === undefined ? {} : { warning: ctx.warning }),
    }
    if (json) {
      out(JSON.stringify(report, null, 2))
    } else {
      out(`Updated dsh-tui: ${current} -> ${next}`)
      out('Restart any running dsh-tui session to use the new version.')
    }
    return 0
  } finally {
    // The temp clone (and its node_modules) never outlives the update, even on failure or
    // an interrupt. (SIGINT/SIGTERM handlers belong to `runUpdate`, which detaches them.)
    removeTempDir()
  }
}
