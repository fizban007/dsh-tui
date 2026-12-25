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
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, sep } from 'node:path'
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
 * Whether any `scheme://` segment of a repository URL embeds credentials.
 *
 * Only the segment after the LAST `://` of each token is inspected, so git remote helpers
 * (`https::https://token@host/repo.git`) are caught as well as plain URLs
 * (`https://user:pass@host`, `ssh://user:pass@host`). For `http`/`https` any userinfo is a
 * credential (a token or `user:pass@`); for every other scheme a `user:pass@` password is
 * rejected while the normal `ssh://git@host` user name stays allowed. A scp-like
 * `git@host:path` has no `://` and is the ordinary ssh form, never a credential.
 */
function hasEmbeddedUrlCredentials(url: string): boolean {
  for (const token of url.split(/\s+/)) {
    const schemeEnd = token.lastIndexOf('://')
    if (schemeEnd < 0) continue
    let start = schemeEnd
    while (start > 0 && /[a-z0-9+.-]/i.test(token[start - 1] ?? '')) start -= 1
    const scheme = token.slice(start, schemeEnd).toLowerCase()
    const rest = token.slice(schemeEnd + 3)
    const userinfoEnd = rest.indexOf('@')
    if (userinfoEnd <= 0) continue
    // An `@` inside the path/query (`https://host/a@b`) is not userinfo.
    const authorityEnd = rest.search(/[/?#]/)
    if (authorityEnd >= 0 && userinfoEnd > authorityEnd) continue
    const userinfo = rest.slice(0, userinfoEnd)
    if (scheme === 'http' || scheme === 'https') return true
    if (userinfo.includes(':')) return true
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

/**
 * How this copy of dsh-tui was installed, which decides how it may be updated:
 *
 * - `checkout` — a linked git checkout (`<packageRoot>/.git`), updated in place;
 * - `global` — the package npm installed globally under its configured prefix
 *   (`npm prefix -g`), updated by installing a freshly packed tarball;
 * - `unsupported` — anything else (a pnpm/yarn global, a project's `node_modules`, an
 *   exported tree): self-updating would install into some other prefix (or nowhere the
 *   user runs it from) while claiming success, so the caller refuses instead.
 *
 * When `npm prefix -g` cannot answer (no npm on PATH, empty output) the copy is treated as
 * `global`: the probe cannot prove it is foreign, and the global flow itself needs npm.
 */
export function detectInstallMode(
  packageRoot: string,
  runner: UpdateRunner,
  env: NodeJS.ProcessEnv = process.env,
): UpdateMode {
  if (isGitCheckout(packageRoot)) return 'checkout'
  const prefix = runner('npm', ['prefix', '-g'], { cwd: packageRoot, env, timeoutMs: 30_000 })
  const prefixDir = prefix.ok ? prefix.stdout.trim() : ''
  if (prefixDir.length === 0) return 'global'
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
  return root === installed || root.startsWith(installed + sep) ? 'global' : 'unsupported'
}

/** Options for one injected command invocation. */
export interface UpdateRunnerOptions {
  cwd?: string
  env?: NodeJS.ProcessEnv
  timeoutMs?: number
}

/** What one command invocation produced. */
export interface UpdateRunnerResult {
  ok: boolean
  status: number | null
  stdout: string
  stderr: string
  error?: string
}

/** Injectable command runner: the seam every test uses instead of spawning git/npm. */
export type UpdateRunner = (cmd: string, args: string[], opts: UpdateRunnerOptions) => UpdateRunnerResult

/** Default runner: synchronous spawn with a deadline and non-interactive git env. */
const defaultRunner: UpdateRunner = (cmd, args, opts) => {
  const isGit = cmd === 'git' || cmd.endsWith('/git') || cmd.endsWith('\\git.exe') || cmd === 'git.exe'
  const finalArgs = isGit ? ['-c', 'core.fsmonitor=false', ...args] : args
  const env: NodeJS.ProcessEnv = { ...(opts.env ?? process.env), GIT_TERMINAL_PROMPT: '0' }
  const result = spawnSync(cmd, finalArgs, {
    encoding: 'utf8',
    ...(opts.cwd === undefined ? {} : { cwd: opts.cwd }),
    env,
    timeout: opts.timeoutMs ?? 120_000,
    maxBuffer: 16 * 1024 * 1024,
  })
  const error = result.error === undefined ? undefined : (result.error instanceof Error ? result.error.message : String(result.error))
  return {
    ok: error === undefined && result.status === 0,
    status: typeof result.status === 'number' ? result.status : null,
    stdout: typeof result.stdout === 'string' ? result.stdout : '',
    stderr: typeof result.stderr === 'string' ? result.stderr : '',
    ...(error === undefined ? {} : { error }),
  }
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
  currentVersion: string
  targetRef: string
  targetVersion?: string
  upToDate: boolean
  repoUrl: string
}

interface UpdateReport {
  ok: true
  mode: UpdateMode
  previousVersion: string
  version: string
  ref: string
  repoUrl: string
}

/**
 * Run `dsh-tui update`. Returns the process exit code: 0 on success (including "already up
 * to date" and `--check`), 1 on a failed step, 2 on bad input.
 */
export async function runUpdate(options: UpdateOptions): Promise<number> {
  const env = options.env ?? process.env
  const runner = options.runner ?? defaultRunner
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
  const finish = (code: number): number => {
    if (code === 0) return 0
    const line = failure.length > 0 ? failure : 'update failed'
    if (json) out(JSON.stringify({ ok: false, error: line.replace(/^update failed: /, '') }, null, 2))
    else writeError(line)
    return code
  }

  try {
    const repoUrl = resolveRepoUrl({
      packageRoot: options.packageRoot,
      env,
      ...(options.repo === undefined ? {} : { repo: options.repo }),
    })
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
    const refExplicit = requestedRef !== undefined

    // `--check` is read-only, so it never has to prove which installer owns the tree: it
    // keeps the cheap `.git` test (no `npm prefix -g` call) and always reports a mode.
    // A real update asks npm where the global prefix is and refuses a copy it cannot
    // update safely instead of installing the tarball somewhere the user never runs from.
    const mode: UpdateMode = options.check === true
      ? (isGitCheckout(options.packageRoot) ? 'checkout' : 'global')
      : detectInstallMode(options.packageRoot, runner, env)
    if (mode === 'unsupported') {
      err(`cannot self-update this installation at ${options.packageRoot}; update it with the package manager that installed it`)
      return finish(1)
    }

    // ---- Step 1: which ref to move to ------------------------------------------------ //
    let targetRef: string
    let latestVersion: string | undefined
    if (requestedRef !== undefined) {
      targetRef = requestedRef
      const parsed = parseSemver(requestedRef)
      latestVersion = parsed === undefined ? undefined : formatSemver(parsed)
    } else {
      const listed = runner('git', ['ls-remote', '--tags', '--refs', repoUrl], { cwd: options.packageRoot, env, timeoutMs: 30_000 })
      if (!listed.ok) {
        err(`update failed: git ls-remote ${repoUrl} failed: ${describeFailure(listed)}`)
        return finish(1)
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
        currentVersion: current,
        targetRef,
        ...(latestVersion === undefined ? {} : { targetVersion: latestVersion }),
        upToDate,
        repoUrl,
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
      return 0
    }

    // ---- Step 3: already up to date --------------------------------------------------- //
    if (options.force !== true && !refExplicit && upToDate) {
      const report: CheckReport = {
        mode,
        currentVersion: current,
        targetRef,
        ...(latestVersion === undefined ? {} : { targetVersion: latestVersion }),
        upToDate: true,
        repoUrl,
      }
      if (json) out(JSON.stringify(report, null, 2))
      else out(`dsh-tui ${current} is up to date`)
      return 0
    }

    // ---- Step 4A: linked git checkout --------------------------------------------------- //
    if (mode === 'checkout') {
      return finish(updateCheckout({
        ...options,
        env,
        runner,
        out,
        err,
        json,
        current,
        repoUrl,
        targetRef,
        refExplicit,
        latestVersion,
      }))
    }

    // ---- Step 4B: global npm install ---------------------------------------------------- //
    return finish(updateGlobal({
      ...options,
      env,
      runner,
      out,
      err,
      json,
      current,
      repoUrl,
      targetRef,
      latestVersion,
    }))
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    err(error instanceof UpdateInputError ? message : `update failed: ${message}`)
    return finish(error instanceof UpdateInputError ? 2 : 1)
  }
}

interface ModeContext {
  packageRoot: string
  env: NodeJS.ProcessEnv
  runner: UpdateRunner
  out: (line: string) => void
  err: (line: string) => void
  json: boolean
  current: string
  repoUrl: string
  targetRef: string
  latestVersion?: string
  force?: boolean
  refExplicit?: boolean
}

/**
 * Install dependencies in `cwd`: pnpm when the lockfile and binary are there, else npm.
 * Returns `undefined` on success, or a one-line failure reason the caller reports.
 *
 * In `checkout` mode the linked working tree must stay clean: an unfrozen `pnpm install`
 * would rewrite `pnpm-lock.yaml`, and npm would create a `package-lock.json` — either one
 * dirties the tree the update just checked out. So a failed frozen install fails outright
 * there and the npm fallback is told `--no-package-lock`. A temp clone (`global` mode) is
 * discarded afterwards, so it keeps the forgiving fallback.
 */
function installDependencies(
  runner: UpdateRunner,
  cwd: string,
  env: NodeJS.ProcessEnv,
  mode: 'checkout' | 'global',
): string | undefined {
  const hasPnpmLock = existsSync(join(cwd, 'pnpm-lock.yaml'))
  const pnpmVersion = hasPnpmLock ? runner('pnpm', ['--version'], { cwd, env, timeoutMs: 30_000 }) : undefined
  if (pnpmVersion !== undefined && pnpmVersion.ok) {
    const frozen = runner('pnpm', ['install', '--frozen-lockfile'], { cwd, env })
    if (frozen.ok) return undefined
    if (mode === 'checkout') return `pnpm install --frozen-lockfile failed: ${describeFailure(frozen)}`
    const plain = runner('pnpm', ['install'], { cwd, env })
    if (plain.ok) return undefined
    return `pnpm install failed: ${describeFailure(plain)}`
  }
  const args = ['install', '--include=dev', '--prefix', cwd]
  if (mode === 'checkout') args.push('--no-package-lock')
  const installed = runner('npm', args, { cwd, env })
  if (installed.ok) return undefined
  return `npm install failed: ${describeFailure(installed)}`
}

/** Step 4A: fast-forward the linked checkout in place, then install and build. */
function updateCheckout(ctx: ModeContext): number {
  const { packageRoot, env, runner, out, err, json, current, repoUrl, targetRef } = ctx

  const status = runner('git', ['status', '--porcelain'], { cwd: packageRoot, env, timeoutMs: 30_000 })
  if (!status.ok) {
    err(`update failed: git status failed: ${describeFailure(status)}`)
    return 1
  }
  if (status.stdout.trim().length > 0) {
    err('working tree has uncommitted changes; commit or stash them before updating')
    return 1
  }

  // Remember where HEAD is before anything moves it: a failed install or build after the
  // merge/checkout rolls back to this commit instead of leaving a broken install behind.
  const headBefore = runner('git', ['rev-parse', 'HEAD'], { cwd: packageRoot, env, timeoutMs: 30_000 })
  const previousHead = headBefore.ok ? headBefore.stdout.trim() : ''
  if (previousHead.length === 0) {
    err(`update failed: cannot read the current HEAD: ${describeFailure(headBefore)}`)
    return 1
  }

  // Fetch from the repository this run resolved (never a hardcoded `origin`: `--repo` and
  // DSH_TUI_UPDATE_REPO must be honoured) and ask for the exact ref being installed, so
  // the checkout lands on the commit `"ref"` names — not on whatever `origin/main` holds.
  const fetched = runner('git', ['fetch', '--tags', '--', repoUrl, targetRef], { cwd: packageRoot, env })
  if (!fetched.ok) {
    err(`update failed: git fetch ${targetRef} from ${repoUrl} failed: ${describeFailure(fetched)}`)
    return 1
  }

  if (ctx.refExplicit === true) {
    // A tag is checked out detached; a branch is checked out and fast-forwarded to
    // FETCH_HEAD (or created at it when it does not exist locally) — never merged with a
    // clobbering reset.
    const tagProbe = runner('git', ['rev-parse', '--verify', '--quiet', `refs/tags/${targetRef}`], { cwd: packageRoot, env, timeoutMs: 30_000 })
    if (tagProbe.ok && tagProbe.stdout.trim().length > 0) {
      const checkedOut = runner('git', ['checkout', targetRef], { cwd: packageRoot, env })
      if (!checkedOut.ok) {
        err(`update failed: git checkout ${targetRef} failed: ${describeFailure(checkedOut)}`)
        return 1
      }
    } else {
      const branchProbe = runner('git', ['rev-parse', '--verify', '--quiet', `refs/heads/${targetRef}`], { cwd: packageRoot, env, timeoutMs: 30_000 })
      if (branchProbe.ok && branchProbe.stdout.trim().length > 0) {
        const checkedOut = runner('git', ['checkout', targetRef], { cwd: packageRoot, env })
        if (!checkedOut.ok) {
          err(`update failed: git checkout ${targetRef} failed: ${describeFailure(checkedOut)}`)
          return 1
        }
        const merged = runner('git', ['merge', '--ff-only', 'FETCH_HEAD'], { cwd: packageRoot, env })
        if (!merged.ok) {
          err(`update failed: cannot fast-forward ${targetRef}: ${describeFailure(merged)}`)
          return 1
        }
      } else {
        const created = runner('git', ['checkout', '-b', targetRef, 'FETCH_HEAD'], { cwd: packageRoot, env })
        if (!created.ok) {
          err(`update failed: git checkout -b ${targetRef} failed: ${describeFailure(created)}`)
          return 1
        }
      }
    }
  } else {
    const head = runner('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: packageRoot, env, timeoutMs: 30_000 })
    if (!head.ok) {
      err(`update failed: git rev-parse failed: ${describeFailure(head)}`)
      return 1
    }
    const branch = head.stdout.trim()
    if (branch !== 'main') {
      err(`update failed: checkout is on branch "${branch}" — switch to main or pass --ref <tag|branch>`)
      return 1
    }
    const merged = runner('git', ['merge', '--ff-only', 'FETCH_HEAD'], { cwd: packageRoot, env })
    if (!merged.ok) {
      err(`update failed: cannot fast-forward main to ${targetRef}: ${describeFailure(merged)}`)
      return 1
    }
  }

  // From here HEAD has moved: an install or build failure must roll the checkout back so
  // the user is never left with a broken install (missing or foreign `dist/cli.js`).
  const buildEnv = localBuildEnv(env)
  const rollback = (reason: string): number => {
    const reset = runner('git', ['reset', '--hard', previousHead], { cwd: packageRoot, env })
    if (!reset.ok) {
      err(`update failed: ${reason}; rollback failed (${describeFailure(reset)}) — recover with: git reset --hard ${previousHead} && npm run build`)
      return 1
    }
    const rebuilt = runner('npm', ['run', 'build'], { cwd: packageRoot, env: buildEnv })
    if (rebuilt.ok) {
      err(`update failed: ${reason}; rolled back to ${previousHead.slice(0, 12)} and rebuilt`)
    } else {
      err(`update failed: ${reason}; rolled back to ${previousHead.slice(0, 12)} but the rebuild failed: ${describeFailure(rebuilt)}`)
    }
    return 1
  }

  const installError = installDependencies(runner, packageRoot, buildEnv, 'checkout')
  if (installError !== undefined) return rollback(installError)
  const built = runner('npm', ['run', 'build'], { cwd: packageRoot, env: buildEnv })
  if (!built.ok) return rollback(`npm run build failed: ${describeFailure(built)}`)

  const next = readPackageVersion(packageRoot) ?? ctx.latestVersion ?? current
  const report: UpdateReport = {
    ok: true, mode: 'checkout', previousVersion: current, version: next, ref: targetRef, repoUrl,
  }
  if (json) out(JSON.stringify(report, null, 2))
  else out(`Updated dsh-tui (checkout): ${current} -> ${next}`)
  return 0
}

/** Step 4B: clone into a temp dir, install/build/pack there, install the tarball globally. */
function updateGlobal(ctx: ModeContext): number {
  const { env, runner, out, err, json, current, repoUrl, targetRef } = ctx
  const tmpDir = mkdtempSync(join(tmpdir(), 'dsh-tui-update-'))
  const cloneDir = join(tmpDir, 'repo')
  // A Ctrl-C (or an external SIGTERM) while git/npm run must not leave the temp clone and
  // its node_modules behind: the temporary handler removes it and exits by the shell's
  // signal convention (130 for SIGINT, 143 for SIGTERM). Detached again in `finally`.
  const removeTempDir = (): void => {
    try {
      rmSync(tmpDir, { recursive: true, force: true })
    } catch {
      /* best effort cleanup */
    }
  }
  const onSigint = (): void => {
    removeTempDir()
    process.exit(130)
  }
  const onSigterm = (): void => {
    removeTempDir()
    process.exit(143)
  }
  process.on('SIGINT', onSigint)
  process.on('SIGTERM', onSigterm)
  try {
    // `--` keeps a repository path or URL from ever being read as an option.
    const cloned = runner('git', ['clone', '--depth', '1', '--branch', targetRef, '--', repoUrl, cloneDir], {
      cwd: tmpDir,
      env,
    })
    if (!cloned.ok) {
      err(`update failed: git clone ${targetRef} failed: ${describeFailure(cloned)}`)
      return 1
    }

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
    const installError = installDependencies(runner, cloneDir, buildEnv, 'global')
    if (installError !== undefined) {
      err(`update failed: ${installError}`)
      return 1
    }

    const built = runner('npm', ['run', 'build'], { cwd: cloneDir, env: buildEnv })
    if (!built.ok) {
      err(`update failed: npm run build failed: ${describeFailure(built)}`)
      return 1
    }

    const packed = runner('npm', ['pack', '--ignore-scripts'], { cwd: cloneDir, env: buildEnv })
    if (!packed.ok) {
      err(`update failed: npm pack failed: ${describeFailure(packed)}`)
      return 1
    }
    const tarballName = packed.stdout.split('\n').map(line => line.trim()).filter(line => line.length > 0).at(-1)
    if (tarballName === undefined || !tarballName.endsWith('.tgz')) {
      err(`update failed: npm pack produced no tarball (${describeFailure(packed)})`)
      return 1
    }

    // The global install uses the user's own environment: it lands in their configured prefix.
    const installed = runner('npm', ['install', '-g', '--ignore-scripts', join(cloneDir, tarballName)], {
      cwd: cloneDir,
      env,
    })
    if (!installed.ok) {
      err(`update failed: npm install -g failed: ${describeFailure(installed)}`)
      return 1
    }

    const next = readPackageVersion(cloneDir) ?? ctx.latestVersion ?? current
    const report: UpdateReport = {
      ok: true, mode: 'global', previousVersion: current, version: next, ref: targetRef, repoUrl,
    }
    if (json) {
      out(JSON.stringify(report, null, 2))
    } else {
      out(`Updated dsh-tui: ${current} -> ${next}`)
      out('Restart any running dsh-tui session to use the new version.')
    }
    return 0
  } finally {
    // The signal handlers belong to this run only, and the temp clone (and its
    // node_modules) never outlives the update, even on failure.
    process.off('SIGINT', onSigint)
    process.off('SIGTERM', onSigterm)
    removeTempDir()
  }
}
