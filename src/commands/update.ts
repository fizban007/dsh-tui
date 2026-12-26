/**
 * `dst update`: self-upgrade to the latest release tag (or an explicit `--ref`).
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
import { spawn, spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import {
  closeSync,
  cpSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from 'node:fs'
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
 * A repository URL safe to print: any embedded password or token is replaced with
 * `[redacted]`, while the ordinary passwordless ssh user name stays readable.
 *
 * `resolveRepoUrl` already refuses credentialed URLs, so this is defence in depth for
 * warnings, error lines and JSON reports alike — a token or password must never reach the
 * terminal even if a URL carrying one slips through some other path.
 *
 * `ssh://git@host/…` carries a user NAME, not a secret, and it is the ordinary ssh clone URL:
 * redacting it would make every warning and JSON report name a repository nobody can
 * recognise. A colon in the userinfo (`ssh://user:pass@host`), any HTTP(S) userinfo
 * (`https://TOKEN@host`) and every sensitive query value (`?access_token=…`) are still
 * redacted — the shared redactor does the work; this only shields the colon-free,
 * non-HTTP(S) userinfo it would otherwise wipe out.
 */
export function displayRepoUrl(url: string): string {
  // A local filesystem path is not a URL: `/tmp/https:foo@/repo` or `./https:user:pass@/x`
  // names a directory on this machine. Redacting it would mangle a perfectly ordinary path
  // into `https:[redacted]@`, hiding a repository nobody could recognise while protecting
  // nothing — and `hasEmbeddedUrlCredentials` already treats such a value as a path, not a
  // credential. The same check decides both, so the two can never disagree.
  if (looksLikeFilesystemPath(url.trim())) return url
  const kept: string[] = []
  // The userinfo run excludes whitespace and the authority delimiters and is greedy, so a
  // userinfo that itself contains an `@` (`ssh://user@foo:pass@evil.com`) is matched whole —
  // it holds a `:` and is therefore never shielded.
  const shielded = url.replace(
    /(?<![a-z0-9+.-])((?:[a-z][a-z0-9.-]*\+)*[a-z][a-z0-9.-]*:\/\/)([^\s/?#]+)@/gi,
    (match, scheme: string, userinfo: string) => {
      const base = scheme.replace(/^(?:git\+)+/i, '').toLowerCase()
      if (base === 'http://' || base === 'https://' || userinfo.includes(':')) return match
      // Only the `user@` part is shielded, never the scheme: the shared redactor scopes its
      // query/fragment pass to URL tokens (`scheme://…`), so a placeholder that ate the
      // `ssh://` prefix would leave `?access_token=…` unredacted.
      kept.push(`${userinfo}@`)
      return `${scheme}\u0000${kept.length - 1}\u0000`
    },
  )
  if (kept.length === 0) return redactUrlCredentials(url)
  const redacted = redactUrlCredentials(shielded)
  return redacted.replace(/\u0000(\d+)\u0000/g, (match, index: string) => kept[Number(index)] ?? match)
}

/**
 * An `http:`/`https:` URL with embedded userinfo but no literal `//`: `https:user:pass@host`,
 * `https:/\user:pass@host`, `https:\\user:pass@host` (special schemes treat `\` as `/`), and
 * any npm `git+` prefixes in front. The userinfo run stops at whitespace or a path/query/
 * fragment delimiter and is bounded, so a long string of unrelated text stays linear.
 *
 * The inner scheme class deliberately omits `+`, exactly like `URL_USERINFO_LOOSE_SOURCE` in
 * `src/core/redact.ts` (the same rule, kept in one shape): a repeated `git+` prefix is
 * `[a-z][a-z0-9.-]*\+`, and allowing `+` inside that run too let every `+` in a token like
 * `a+a+a+…@` be consumed either inside the class or as the prefix separator, which made a
 * non-matching token backtrack exponentially (7.8 s for `'a+'.repeat(30) + '@'`).
 */
const LOOSE_HTTP_CREDENTIALS = /(?<![a-z0-9+.-])(?:[a-z][a-z0-9.-]*\+)*https?:[\\/]*[^\s/?#]{1,512}@/i

/** A URL-scheme prefix: `https:`, `file:`, `ssh:`, `codecommit::`, `fakehelper::…`. */
const URL_SCHEME_PREFIX = /^[a-z][a-z0-9+.-]*:/i

/**
 * Whitespace or control characters that are refused EVERYWHERE in a repository value, even
 * in a local path: C0 controls and DEL, plus every whitespace character except the plain
 * ASCII space (`[^\S ]` = `\s` minus ` `: tab, newline, CR, VT, FF, NBSP, U+2028, …).
 */
const HARD_WHITESPACE = /[\x00-\x1f\x7f]|[^\S ]/

/**
 * Whether a repository argument is a local filesystem path rather than a URL: absolute
 * (`/srv/repo`), explicitly relative (`./repo`, `../repo`, `~/repo`), a Windows drive path,
 * or a relative name that is an existing directory on disk. Such a value can contain an `@`
 * or a `scheme:` fragment (`/tmp/https:foo@/repo`) without embedding any credential — git
 * reads it as a path.
 *
 * A value carrying a URL scheme is NEVER a path, not even when a directory with exactly that
 * name exists in the current directory: `mkdir -p 'https:/TOK@h.invalid/r.git'` followed by
 * `--repo https://TOK@h.invalid/r.git` must not be able to skip the credential rejection, and
 * a remote helper URL (`fakehelper::x`) names a transport, not a directory. `://` is refused
 * outright; a `<scheme>:` prefix is refused too, except the single-letter Windows drive form
 * (`C:\repo`, `C:/repo`), which is checked first.
 */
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
 *
 * A `scheme://` scan never sees the loose HTTP(S) spellings WHATWG `new URL` also accepts
 * (`https:user:pass@host`, `https:/\user:pass@host`, `https:\\user:pass@host`, with any npm
 * `git+` prefixes): they carry a userinfo without a literal `//`, so they are matched
 * separately — for `http`/`https` any userinfo is a credential.
 */
function hasEmbeddedUrlCredentials(url: string): boolean {
  for (const token of url.split(/\s+/)) {
    // A local filesystem path is not a URL: `/tmp/https:foo@/repo` or `./https:user:pass@/x`
    // names a directory on this machine, so it carries no credential to reject (and git
    // treats it as a path, never dialling anything).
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

/**
 * Validate a repository URL: never flag-like, never an `ext::` transport (which runs an
 * arbitrary local command: `ext::sh -c …`), never containing whitespace or control
 * characters, never carrying embedded credentials.
 */
function validateRepoUrl(url: string): void {
  if (url.startsWith('-')) {
    throw new UpdateInputError('repository URL must not start with "-"')
  }
  // `ext::` (and any remote helper whose transport is `ext`) hands its address to a local
  // command, and git itself refuses `protocol.ext.allow=never` on network commands — but
  // this repository is a user-facing input, so refuse it before anything runs at all.
  for (const token of url.split(/\s+/)) {
    if (/^ext::/i.test(token)) {
      throw new UpdateInputError('repository URL must not use the ext:: transport')
    }
  }
  // Whitespace and control characters have no business in a repository URL, and WHATWG
  // `new URL` (and git) silently strip tabs and newlines: `https://u:SE\tCRET@host` or
  // `https:\t//u:SECRET@host` would otherwise slip past the credential check. Refused
  // outright, and never echoed (the value may carry a password).
  //
  // A plain ASCII space is the one exception, and only inside a real local filesystem path
  // (`/tmp/My Repos/dsh-tui`), which is not a URL at all. `looksLikeFilesystemPath` refuses
  // every scheme-prefixed / `://` value (L1), so `https://host/a b` is still rejected, and
  // every other whitespace character (tab, newline, NBSP, U+2028 …) or control character is
  // refused everywhere, path or not.
  if (HARD_WHITESPACE.test(url) || (url.includes(' ') && !looksLikeFilesystemPath(url.trim()))) {
    throw new UpdateInputError('repository URL must not contain whitespace or control characters')
  }
  if (hasEmbeddedUrlCredentials(url)) {
    // Never echo the value: it carries a password or token.
    throw new UpdateInputError('repository URL must not embed credentials (scheme://user:pass@host): use ssh or a credential helper instead')
  }
}

/**
 * Validate a `--ref` value: it names ONE tag or branch, nothing else.
 *
 * The value is handed to `git fetch`/`git checkout`, so any refspec syntax would let a ref
 * pick another ref or destination (`+refs/tags/v0.6.0:refs/heads/feature`), a glob would
 * match several, `..` names a range, and whitespace or control bytes have no business in a
 * ref name. All of those are bad input (exit 2) rather than something git gets to interpret.
 */
function validateRefValue(ref: string): void {
  // A ref is handed to `git checkout`/`git clone --branch`: never let it be read as a flag.
  if (ref.startsWith('-')) {
    throw new UpdateInputError('--ref must not start with "-"')
  }
  if (ref.startsWith('+')) {
    throw new UpdateInputError('--ref must name a single tag or branch (a leading "+" is a forced refspec)')
  }
  if (/[\x00-\x1f\x7f]/.test(ref) || /\s/.test(ref)) {
    throw new UpdateInputError('--ref must not contain whitespace or control characters')
  }
  if (ref.includes(':') || ref.includes('*') || ref.includes('..')) {
    throw new UpdateInputError('--ref must name a single tag or branch (no ":", "*" or "..")')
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
 * Whether a command runs in its own session / process group (`detached: true`).
 *
 * Local build and install children run detached so an abort can kill the whole tree they
 * spawn (npm → node → esbuild, …). Network git (`ls-remote`, `fetch`, `clone`) must NOT be
 * detached: a new session has no controlling terminal, so an SSH passphrase prompt or an
 * unknown-host-key question could not open `/dev/tty` and would hang on a pipe nobody can
 * answer. Those children keep the parent's session and are signalled directly by PID.
 */
export function runsDetached(cmd: string, args: readonly string[]): boolean {
  if (process.platform === 'win32') return false
  const isGit = cmd === 'git' || cmd.endsWith('/git') || cmd.endsWith('\\git.exe') || cmd === 'git.exe'
  if (!isGit) return true
  return !isNetworkGitArgs(args)
}

/** Whether `args` name a git command that talks to a remote repository. */
function isNetworkGitArgs(args: readonly string[]): boolean {
  return args.some(arg => arg === 'ls-remote' || arg === 'fetch' || arg === 'clone')
}

/**
 * The `-c` flags every git invocation carries: no repository fsmonitor hook, and — for the
 * commands that reach a remote (`ls-remote`, `fetch`, `clone`) — `protocol.ext.allow=never`
 * so an `ext::` URL can never run a local command even when the user's git config sets
 * `protocol.allow=always`. (The URL validator also refuses `ext::` up front.)
 */
export function gitSafetyArgs(cmd: string, args: readonly string[]): string[] {
  const isGit = cmd === 'git' || cmd.endsWith('/git') || cmd.endsWith('\\git.exe') || cmd === 'git.exe'
  if (!isGit) return []
  return isNetworkGitArgs(args)
    ? ['-c', 'core.fsmonitor=false', '-c', 'protocol.ext.allow=never']
    : ['-c', 'core.fsmonitor=false']
}

/**
 * An inherited `GIT_ALLOW_PROTOCOL` with the `ext` transport removed.
 *
 * Git's allow-list is a colon-separated set of transports, and `ext::` is the only one that
 * hands its address to a local command. `-c protocol.ext.allow=never` on every network git
 * command already refuses it, so the list only needs `ext` stripped — a hardcoded allow-list
 * would break remote helpers a user's git install legitimately uses (`codecommit::`,
 * `gcrypt::`, `persistent-https`, custom `helper::`). `undefined` means "leave unset": the
 * variable was unset, or named nothing but `ext`.
 */
function withoutExtProtocol(value: string | undefined): string | undefined {
  if (value === undefined) return undefined
  const parts = value.split(':').filter(part => part.length > 0 && part.toLowerCase() !== 'ext')
  return parts.length === 0 ? undefined : parts.join(':')
}

/**
 * Direct child PIDs of `pid`, best effort: Linux exposes them in
 * `/proc/<pid>/task/<tid>/children` (one list per thread), other POSIX systems get
 * `pgrep -P`. Never throws — a missing `/proc`, a vanished task or an absent `pgrep` all
 * simply mean "no descendants found".
 */
function directChildPids(pid: number): number[] {
  const pids = new Set<number>()
  const add = (text: string): void => {
    for (const part of text.split(/\s+/)) {
      if (!/^[0-9]+$/.test(part)) continue
      const child = Number.parseInt(part, 10)
      if (Number.isSafeInteger(child) && child > 0) pids.add(child)
    }
  }
  if (process.platform === 'linux') {
    try {
      for (const task of readdirSync(`/proc/${pid}/task`)) {
        try {
          add(readFileSync(`/proc/${pid}/task/${task}/children`, 'utf8'))
        } catch {
          /* the task exited between readdir and read */
        }
      }
      return [...pids]
    } catch {
      /* no /proc here, or the child already exited: try pgrep below */
    }
  }
  if (process.platform !== 'win32') {
    try {
      const found = spawnSync('pgrep', ['-P', String(pid)], { encoding: 'utf8', timeout: 1_000 })
      if (typeof found.stdout === 'string') add(found.stdout)
    } catch {
      /* pgrep missing, or the child already exited */
    }
  }
  return [...pids]
}

/**
 * A token identifying ONE process across PID reuse: its start time, from `/proc/<pid>/stat`
 * field 22 (clock ticks since boot). A remembered descendant is only ever signalled while
 * the PID still reports the same start time, so a helper that exited and whose PID was
 * handed to an unrelated process is dropped from the sweep instead of being killed. Returns
 * `undefined` where `/proc` is unavailable (the sweep then falls back to plain liveness).
 */
function processStartTime(pid: number): string | undefined {
  if (process.platform !== 'linux') return undefined
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8')
    // Field 2 (`comm`) is the only one that may contain spaces or parentheses: resume after
    // the LAST `)` so the remaining fields line up from field 3 (`state`).
    const after = stat.slice(stat.lastIndexOf(')') + 2).split(' ')
    const start = after[19]
    return start !== undefined && /^[0-9]+$/.test(start) ? start : undefined
  } catch {
    return undefined
  }
}

/**
 * Default runner: an async `spawn` with a deadline and a non-interactive git environment.
 *
 * The child is tracked through the call's `AbortSignal`: aborting it kills the child with
 * SIGTERM (escalating to SIGKILL after a grace period) and the promise settles when the
 * child exits. That is what lets a SIGINT/SIGTERM/SIGHUP delivered to this process alone
 * interrupt a running git/pnpm/npm child instead of waiting for it to finish.
 *
 * Exported for tests that inspect the exact argv a real child receives.
 */
export const defaultRunner: UpdateRunner = (cmd, args, opts) => {
  const finalArgs = [...gitSafetyArgs(cmd, args), ...args]
  const env: NodeJS.ProcessEnv = {
    ...(opts.env ?? process.env),
    GIT_TERMINAL_PROMPT: '0',
  }
  // `ext::` is blocked by `-c protocol.ext.allow=never` on every network git command, so
  // only the `ext` transport is stripped from an inherited allow-list instead of pinning a
  // hardcoded list: `GIT_ALLOW_PROTOCOL=file:git:ssh:http:https` would break the legitimate
  // remote helpers an install may rely on (`codecommit::`, `gcrypt::`, `persistent-https`,
  // `fakehelper::…`). A list holding only `ext` (or none at all) leaves the variable unset.
  const allowProtocol = withoutExtProtocol(env.GIT_ALLOW_PROTOCOL)
  if (allowProtocol === undefined) delete env.GIT_ALLOW_PROTOCOL
  else env.GIT_ALLOW_PROTOCOL = allowProtocol
  // Clone + full install + build on a slow network/laptop can take minutes; a shorter default
  // kills a healthy update halfway through its build.
  const timeoutMs = opts.timeoutMs ?? 300_000
  const signal = opts.signal
  const detached = runsDetached(cmd, args)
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
    /**
     * Direct children of a killed non-detached child (a prompt-blocked `ssh` helper), by
     * PID, with the process start time recorded when it was first seen: a bare PID can be
     * reused by an unrelated process once the helper exits, and this sweep must never kill
     * a stranger. `undefined` (no `/proc`, e.g. macOS) falls back to plain liveness.
     */
    const descendants = new Map<number, string | undefined>()
    /** Remember a direct child of the child we are about to signal (never overwrites). */
    const trackDescendant = (pid: number): void => {
      if (!descendants.has(pid)) descendants.set(pid, processStartTime(pid))
    }
    /** Whether a remembered PID is still the process we saw: alive AND the same start time. */
    const descendantAlive = (pid: number): boolean => {
      if (!processAlive(pid)) return false
      const recorded = descendants.get(pid)
      if (recorded === undefined) return true
      const current = processStartTime(pid)
      return current === undefined || current === recorded
    }
    /** Drop remembered PIDs that exited (or were reused), so the sweep never signals them. */
    const pruneDescendants = (): void => {
      for (const pid of [...descendants.keys()]) {
        if (!descendantAlive(pid)) descendants.delete(pid)
      }
    }
    /** Signal every remembered descendant of a non-detached child (best effort). */
    const signalDescendants = (sig: NodeJS.Signals): void => {
      pruneDescendants()
      for (const pid of [...descendants.keys()]) {
        try {
          process.kill(pid, sig)
        } catch {
          // ESRCH: the descendant is already gone (EPERM is left for the next sweep).
          if (sig !== 'SIGKILL') descendants.delete(pid)
        }
      }
      if (sig === 'SIGKILL') descendants.clear()
    }
    /**
     * Wait out the kill grace for a surviving helper (an `ssh` sitting on a passphrase
     * prompt that traps SIGTERM), pruning PIDs that already exited, then SIGKILL whatever is
     * left — synchronously before this call settles, so the caller returning (or exiting)
     * can never orphan it.
     */
    const sweepDescendants = async (): Promise<void> => {
      const deadline = Date.now() + RUNNER_KILL_GRACE_MS
      pruneDescendants()
      while (descendants.size > 0 && Date.now() < deadline) {
        await new Promise<void>(done => { setTimeout(done, 10) })
        pruneDescendants()
      }
      signalDescendants('SIGKILL')
    }
    const finish = (result: UpdateRunnerResult): void => {
      if (settled) return
      settled = true
      if (timeoutTimer !== undefined) clearTimeout(timeoutTimer)
      if (killTimer !== undefined) {
        clearTimeout(killTimer)
        killTimer = undefined
      }
      signal?.removeEventListener('abort', onAbort)
      // A killed non-detached child may have left a helper behind (the `ssh` that ignored
      // SIGTERM and was re-parented to init). Finish it off BEFORE settling: settling first
      // and relying on a timer would let a caller that exits (an aborted `update`, a test
      // process) drop the pending SIGKILL and orphan it.
      if (killing && descendants.size > 0) {
        void sweepDescendants().then(() => { resolve(result) })
        return
      }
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
    /**
     * Signal the child. A detached child leads its own process group, so the group kill
     * reaches its whole tree; a non-detached (network git) child shares ours and must be
     * signalled by PID alone — `kill(-pid)` would signal our own group. Its direct children
     * (the `ssh` that is probably sitting on a passphrase prompt) are signalled first: git
     * dies on SIGTERM and they would be re-parented to init and outlive the aborted update.
     */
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
      } else if (child.pid !== undefined) {
        for (const pid of directChildPids(child.pid)) trackDescendant(pid)
        signalDescendants(sig)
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
        if (settled) {
          // The direct child already exited, but a remembered descendant (the re-parented
          // `ssh` that ignored SIGTERM) may still be alive: finish it off.
          signalDescendants('SIGKILL')
          return
        }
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
        // A new process group for local build/install children, so a kill reaches their
        // whole tree (sh → git/npm → children). Network git keeps our controlling terminal.
        detached,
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

/** Progress chatter git prints before the line that actually explains the failure. */
const NOISY_GIT_LINE = /^(?:Cloning into |From |hint:|warning:|remote:|Receiving |Resolving |Counting |Compressing |Total )/i

/**
 * One line describing a failed command, preferring the child's own message.
 *
 * A git failure usually prints progress chatter first (`Cloning into '…'`, `From https://…`,
 * `hint: …`) and the real diagnostic — `fatal: …` or `error: …` — somewhere below it, so
 * stderr is scanned for those lines first; a single-line stderr behaves exactly as before.
 *
 * Git quotes the URL it failed on — `fatal: unable to access 'https://host/r.git?access_token=…'`
 * — and that URL can carry a token even when the repository this run was given did not (a
 * redirect, a credential in `.git/config`, a `--repo` in the environment). Every failure line
 * therefore goes through {@link redactUrlCredentials} before it is printed or put in a JSON
 * report.
 */
function describeFailure(result: UpdateRunnerResult): string {
  return redactUrlCredentials(rawDescribeFailure(result))
}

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
  /**
   * Put the linked checkout back on this commit or ref (`--rollback <rev>`): the guarded
   * rollback retry a stopped rollback prints (Round-4 T07). It re-runs the same
   * incoming-path collision preflight immediately before Git moves and rebuilds afterwards.
   */
  rollback?: string
  /**
   * Branch to restore and re-attach `HEAD` to during `--rollback`, even when the checkout
   * is currently detached (v0.6.6 A09).
   */
  branch?: string
  /**
   * The expected current tip of `--branch` for the rollback's compare-and-swap (v0.6.6 A09):
   * the guarded retry a stopped rollback prints when the branch moved or a worktree occupies it.
   */
  expectedTip?: string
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
 * Run `dst update`. Returns the process exit code: 0 on success (including "already up
 * to date" and `--check`), 1 on a failed step, 2 on bad input, 130 when interrupted by
 * SIGINT, 143 when interrupted by SIGTERM and 129 when interrupted by SIGHUP.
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
  /** True when `failure` came from a rollback step (see `finalize`). */
  let failureInRollback = false
  // Both failure sinks redact URL credentials: every message — a `describeFailure` string, a
  // git diagnostic, a lock path — ends up here and is what the terminal or the `--json`
  // report prints, so this is the one place that guarantees no token or password escapes.
  const err = (line: string): void => { failure = redactUrlCredentials(line); failureInRollback = false }
  /** Record a rollback failure: a signal arriving meanwhile must keep it (see `finalize`). */
  const rollbackErr = (line: string): void => { failure = redactUrlCredentials(line); failureInRollback = true }
  /** Set when an explicit `--repo` is not the default repository (see `nonDefaultRepoWarning`). */
  let repoWarning: string | undefined
  /** The per-checkout update lock held by this run, when it took one. */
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

  // ---- Interrupt plumbing ------------------------------------------------------------- //
  //
  // Subprocesses are asynchronous (see `defaultRunner`), so a SIGINT/SIGTERM/SIGHUP
  // delivered to this process — even to its PID alone, not the whole process group — is
  // handled while git/pnpm/npm is still running: the abort signal kills the active child,
  // every later runner call resolves to an interrupted result instead of starting anything
  // new, and the flow unwinds through its own cleanup (rollback in checkout mode, temp-dir
  // removal in global mode) before returning 130 (SIGINT), 143 (SIGTERM) or 129 (SIGHUP).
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
  const onSighup = (): void => { interrupt('SIGHUP') }
  /**
   * Map a flow result onto the interrupt exit code when a signal arrived during the run.
   *
   * A signal that lands while a rollback failure is already recorded must NOT flatten that
   * failure (and its recovery command) into a bare "update interrupted": the user needs to
   * know the install is broken and how to repair it.
   */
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
    // An explicit `--repo` that is not the default repository is honoured, but said out
    // loud: the tarball/checkout then comes from somewhere the user named rather than from
    // the project's own releases. Text mode warns on stderr; `--json` carries a `warning`
    // field in every report (success, check and failure alike).
    repoWarning = nonDefaultRepoWarning(options.repo, repoUrl)
    const requestedRef = options.ref === undefined ? undefined : options.ref.trim()
    if (options.ref !== undefined) {
      if (requestedRef === undefined || requestedRef.length === 0) {
        throw new UpdateInputError('--ref needs a value: dst update --ref <tag|branch>')
      }
      validateRefValue(requestedRef)
    }
    // `--rollback <rev>`: the guarded rollback retry (Round-4 T07). Validated before any
    // probe so a flag-like or empty value is a clean usage error.
    const rollbackRev = options.rollback === undefined ? undefined : options.rollback.trim()
    if (options.rollback !== undefined) {
      if (rollbackRev === undefined || rollbackRev.length === 0) {
        throw new UpdateInputError('--rollback needs a commit: dst update --rollback <commit|tag>')
      }
      if (rollbackRev.startsWith('-')) {
        throw new UpdateInputError(`--rollback must not start with "-": ${rollbackRev}`)
      }
      if (options.check === true) {
        throw new UpdateInputError('choose either --check or --rollback')
      }
    }
    // `--branch` / `--expected-tip` refine `--rollback` (v0.6.6 A09): they name the branch a
    // detached checkout was meant to land on and the tip the compare-and-swap must protect.
    const rollbackBranch = options.branch === undefined ? undefined : options.branch.trim()
    const rollbackExpectedTip = options.expectedTip === undefined ? undefined : options.expectedTip.trim()
    if (options.branch !== undefined) {
      if (rollbackBranch === undefined || rollbackBranch.length === 0) {
        throw new UpdateInputError('--branch needs a branch name: dst update --rollback <rev> --branch <name>')
      }
      if (rollbackBranch.startsWith('-')) {
        throw new UpdateInputError(`--branch must not start with "-": ${rollbackBranch}`)
      }
      if (rollbackRev === undefined) {
        throw new UpdateInputError('--branch requires --rollback: dst update --rollback <rev> --branch <name>')
      }
    }
    if (options.expectedTip !== undefined) {
      if (rollbackExpectedTip === undefined || rollbackExpectedTip.length === 0) {
        throw new UpdateInputError('--expected-tip needs a commit: dst update --rollback <rev> --expected-tip <commit>')
      }
      if (rollbackExpectedTip.startsWith('-')) {
        throw new UpdateInputError(`--expected-tip must not start with "-": ${rollbackExpectedTip}`)
      }
      if (rollbackRev === undefined) {
        throw new UpdateInputError('--expected-tip requires --rollback: dst update --rollback <rev> --expected-tip <commit>')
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

    // A checkout update takes the per-checkout lock BEFORE anything else runs (no network
    // call either): two concurrent updates against the same checkout would race on the git
    // move, the install and the `dist/` backup. `--check` is read-only and takes no lock.
    // The lock is released in the `finally` below on every exit path (success, failure,
    // rollback and signal alike).
    if (options.check !== true && mode === 'checkout') {
      const lock = acquireUpdateLock(resolveGitDir(options.packageRoot))
      if (!lock.ok) {
        err(`update failed: ${lock.error}`)
        return finalize(1)
      }
      updateLock = { path: lock.path, token: lock.token }
    }

    // ---- Guarded rollback retry (`--rollback <rev>`) ---------------------------------- //
    // The retry a stopped rollback prints (Round-4 T07): it re-runs the incoming-path
    // collision preflight immediately before Git moves and rebuilds afterwards, so no manual
    // checkout/reset recipe is needed while a collision remains. Needs no fetch or tag probe.
    if (rollbackRev !== undefined) {
      if (mode !== 'checkout') {
        err(`--rollback needs a linked git checkout (this install is ${mode === 'global' ? 'a global npm install' : 'unsupported'})`)
        return finalize(1)
      }
      return finalize(await updateRollbackTo({
        packageRoot: options.packageRoot,
        env,
        plainRunner,
        out,
        err,
        json,
        rev: rollbackRev,
        ...(rollbackBranch === undefined ? {} : { explicitBranch: rollbackBranch }),
        ...(rollbackExpectedTip === undefined ? {} : { explicitExpectedTip: rollbackExpectedTip }),
      }))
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
        out(`dst ${current} is up to date`)
      } else if (latestVersion === undefined && !refExplicit) {
        // No release tag to compare against: say so plainly rather than calling a branch a
        // newer version number.
        out(`no release tags found; will track ${targetRef}`)
      } else {
        out(`dst ${current} -> ${latestVersion ?? targetRef} available (run \`dst update\`)`)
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
    process.off('SIGHUP', onSighup)
    // Every exit path (success, failure, rollback, interrupt) hands the checkout lock back.
    if (updateLock !== undefined) releaseUpdateLock(updateLock)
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
  /** Report a rollback failure: a signal arriving meanwhile must not overwrite it. */
  rollbackErr?: (line: string) => void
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
  if (signal === 'SIGINT') return 130
  if (signal === 'SIGHUP') return 129
  return 143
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

/**
 * Quote one shell word so a recovery command can be pasted verbatim even when the package
 * root contains spaces or other shell metacharacters.
 */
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
 * How to put the checkout back on `previousHead` by hand without discarding work
 * (Round-3 R08, v0.6.4 H15, v0.6.5 N09).
 *
 * Every worktree write goes through `git checkout --no-overwrite-ignore`, so an ignored file
 * written since the update made git refuse instead of silently replacing it — the recipe
 * never needs `git stash --include-untracked` (which misses ignored files) or
 * `git reset --hard` (which drops whatever the working tree holds) and never pops a stash
 * this update did not create. `actualBranchTip` is the live `refs/heads/<branch>` tip read
 * after the failure: every `git update-ref` here is compare-and-swap guarded against it
 * (never unconditional, so a commit the user made is never dropped), and when the branch
 * already stands at `previousHead` the recipe only re-attaches `HEAD`. A detached checkout
 * simply detaches at `previousHead`.
 */
function manualRollbackCommand(
  packageRoot: string,
  previousBranch: string | null,
  previousHead: string,
  actualBranchTip?: string,
): string {
  const build = 'npm run build'
  const root = `cd ${shellQuote(packageRoot)}`
  if (previousBranch === null) {
    return `${root} && git checkout --no-overwrite-ignore --detach ${shellQuote(previousHead)} && ${build}`
  }
  const branch = shellQuote(previousBranch)
  if (actualBranchTip === previousHead) {
    return `${root} && git checkout --no-overwrite-ignore ${branch} && ${build}`
  }
  // Without a live tip there is nothing to compare-and-swap against: point at the guarded
  // rollback retry instead of printing an unconditional `git update-ref` (v0.6.5 N09).
  if (actualBranchTip === undefined || actualBranchTip.length === 0) {
    return `${root} && dst update --rollback ${shellQuote(previousHead)}`
  }
  return `${root} && git checkout --no-overwrite-ignore --detach ${shellQuote(previousHead)} && git update-ref refs/heads/${branch} ${shellQuote(previousHead)} ${shellQuote(actualBranchTip)} && git checkout --no-overwrite-ignore ${branch} && ${build}`
}

/**
 * The guarded `dst update --rollback` retry command a failed rollback prints (v0.6.6 A09).
 *
 * When the checkout was left detached while the user meant to restore `branch`, the retry
 * names the branch explicitly (`--branch <name>`) so it re-attaches `HEAD` from the detached
 * state, and pins the expected branch tip with `--expected-tip <tip>` whenever the live tip
 * is known and differs from the rollback target — so the retry's compare-and-swap protects
 * that exact commit instead of an unconditional move. A checkout already on a branch keeps
 * the plain retry command.
 */
function rollbackRetryCommand(
  target: string,
  branch: string | null,
  liveBranch: string | null,
  liveTip: string | undefined,
): string {
  const base = `dst update --rollback ${shellQuote(target)}`
  if (branch === null || liveBranch !== null) return base
  const parts = [base, `--branch ${shellQuote(branch)}`]
  if (liveTip !== undefined && liveTip.length > 0 && liveTip !== target) {
    parts.push(`--expected-tip ${shellQuote(liveTip)}`)
  }
  return parts.join(' ')
}

/** Lock file name kept inside the checkout's git directory while an update runs. */
const UPDATE_LOCK_NAME = 'dsh-tui-update.lock'

/** Suffix of the one-shot helper lock that serialises breaking a stale update lock. */
const UPDATE_LOCK_BREAK_SUFFIX = '.break'

/** How long another updater waits for a live `.break` holder before reporting it. */
const UPDATE_LOCK_BREAK_WAIT_MS = 1_000

/** How long the loser of the `.break` helper waits before retrying the atomic install. */
const UPDATE_LOCK_RETRY_MS = 15

/** How many times the `.break` helper loop may spin while a helper comes and goes. */
const UPDATE_LOCK_BREAK_ATTEMPTS = 2_000

/** How many install attempts a run makes while other updaters keep breaking the same stale lock. */
const UPDATE_LOCK_ATTEMPTS = 8

/**
 * `link(2)` failure codes that mean "this filesystem has no hard links": vfat, exFAT, SMB
 * shares and some FUSE mounts answer `EPERM`/`ENOTSUP`/`EXDEV`/`ENOSYS` instead of linking.
 * The lock then falls back to an exclusive `O_EXCL` create.
 */
const LINK_UNSUPPORTED_CODES = new Set(['EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'EXDEV', 'ENOSYS'])

/**
 * The checkout's git directory without asking git: `<root>/.git` when it is a directory, or
 * the `gitdir:` target of a `.git` file (linked worktree / submodule). Falls back to
 * `<root>/.git` so a lock attempt still happens for anything unusual.
 */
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
function updateLockContent(token: string): string {
  return `${process.pid}\n${token}\n`
}

/**
 * The PID a lock file names: the first line of the current `<pid>\n<token>\n` format, and
 * of the bare `<pid>\n` a legacy build wrote. Anything else (empty or corrupt content) is
 * undefined and is treated as stale, so a half-written lock can never wedge updates.
 */
function updateLockPid(content: string): number | undefined {
  const first = content.split('\n', 1)[0]?.trim() ?? ''
  if (!/^[0-9]+$/.test(first)) return undefined
  const pid = Number.parseInt(first, 10)
  return Number.isSafeInteger(pid) && pid > 0 ? pid : undefined
}

/** Synchronous backoff for the rare contended stale-lock path (no busy spin, no async yield). */
function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

/**
 * Publish `content` at `path` atomically: the bytes go to a unique sibling temp file first
 * and are then hard-linked into place, so no reader ever sees an empty or half-written lock
 * file (the old `writeFileSync(..., 'wx')` exposed an empty file between `open` and `write`,
 * which a second updater read as "corrupt = stale" and broke), and `link` fails with `EEXIST`
 * rather than truncating another run's lock. The temp file is always unlinked afterwards.
 *
 * Some filesystems have no hard links at all (vfat, exFAT, SMB shares, a few FUSE mounts)
 * and answer `link(2)` with `EPERM`/`ENOTSUP`/`EXDEV`/`ENOSYS`. Only in that case — never
 * for `EEXIST`, which means another run owns the path — the bytes are written through an
 * exclusive `O_EXCL` create instead, which still refuses to overwrite a live holder.
 */
function linkUpdateLock(path: string, content: string): void {
  const tmp = `${path}.tmp.${process.pid}.${randomUUID()}`
  try {
    writeFileSync(tmp, content, { encoding: 'utf8', mode: 0o600 })
    try {
      linkSync(tmp, path)
      return
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code
      if (code === 'EEXIST' || code === undefined || !LINK_UNSUPPORTED_CODES.has(code)) throw error
    }
    const fd = openSync(path, 'wx', 0o600)
    try {
      writeSync(fd, content)
    } catch (error) {
      // A half-written fallback lock is worse than none: remove it before reporting.
      try {
        rmSync(path, { force: true })
      } catch {
        /* the write error is the one worth reporting */
      }
      throw error
    } finally {
      closeSync(fd)
    }
  } finally {
    try {
      unlinkSync(tmp)
    } catch {
      /* never created, or already unlinked */
    }
  }
}

/**
 * Why a lock path cannot be used, when it is not a regular file: `a directory`, `a symlink`
 * or `not a regular file`. `undefined` means "usable" — either nothing is there yet or it is
 * an ordinary file. lstat (not stat) so a symlink is reported as the link it is instead of
 * as whatever it points at.
 */
function lockPathProblem(path: string): string | undefined {
  let stats: ReturnType<typeof lstatSync>
  try {
    stats = lstatSync(path)
  } catch {
    return undefined
  }
  if (stats.isFile()) return undefined
  if (stats.isSymbolicLink()) return 'a symlink'
  if (stats.isDirectory()) return 'a directory'
  return 'not a regular file'
}

/**
 * Remove temp files a killed updater left behind (`<lock>.tmp.<pid>.<uuid>` and the same for
 * the `.break` helper). Only files whose recorded PID is gone are removed: a live run may be
 * between its write and its `link`, and deleting its temp would fail that install for no
 * reason.
 */
function cleanupStaleLockTemps(gitDir: string): void {
  let entries: string[]
  try {
    entries = readdirSync(gitDir)
  } catch {
    return
  }
  const prefixes = [`${UPDATE_LOCK_NAME}.tmp.`, `${UPDATE_LOCK_NAME}${UPDATE_LOCK_BREAK_SUFFIX}.tmp.`]
  for (const entry of entries) {
    const prefix = prefixes.find(candidate => entry.startsWith(candidate))
    if (prefix === undefined) continue
    const pidText = entry.slice(prefix.length).split('.', 1)[0] ?? ''
    if (!/^[0-9]+$/.test(pidText)) continue
    const pid = Number.parseInt(pidText, 10)
    if (!Number.isSafeInteger(pid) || pid <= 0 || processAlive(pid)) continue
    try {
      rmSync(join(gitDir, entry), { force: true })
    } catch {
      /* another run's cleanup, or an unremovable file: harmless either way */
    }
  }
}

/**
 * Break a stale lock, serialised through the `<lock>.break` helper lock.
 *
 * The helper lock carries the same `<pid>\n<token>\n` bytes as the lock itself and is judged
 * stale by whether its recorded PID is alive — never by its age. A breaker that is merely
 * slow (SIGSTOP, a laptop suspend, NFS clock skew) must keep the helper: judging by mtime
 * let a second updater take the helper over, install its own fresh lock, and then have the
 * first one unlink that live lock on resume.
 *
 * Only the holder of the helper lock unlinks the lock, and it re-reads the lock's exact
 * bytes immediately before unlinking: if the bytes changed (a fresh lock was installed in
 * the meantime) the lock is left alone and the next install attempt reports its live holder.
 */
function breakStaleUpdateLock(
  lockPath: string,
  breakPath: string,
  content: string,
): { ok: true } | { ok: false; error: string } {
  const waitUntil = Date.now() + UPDATE_LOCK_BREAK_WAIT_MS
  let holding = false
  try {
    for (let attempt = 0; attempt < UPDATE_LOCK_BREAK_ATTEMPTS && !holding; attempt += 1) {
      const breakProblem = lockPathProblem(breakPath)
      if (breakProblem !== undefined) {
        return { ok: false, error: `Update lock helper path is ${breakProblem}: ${breakPath}` }
      }
      try {
        linkUpdateLock(breakPath, content)
        holding = true
        break
      } catch (error) {
        const code = (error as NodeJS.ErrnoException | undefined)?.code
        if (code !== 'EEXIST') {
          return { ok: false, error: `could not break the stale update lock: ${messageOf(error)}` }
        }
      }
      // Someone holds the helper: alive means "another updater is clearing the same stale
      // lock right now" (wait briefly, then say so); dead or corrupt means it was abandoned.
      let helperPid: number | undefined
      try {
        helperPid = updateLockPid(readFileSync(breakPath, 'utf8'))
      } catch {
        continue // vanished between the link and the read: try to take it again
      }
      if (helperPid !== undefined && processAlive(helperPid)) {
        if (Date.now() >= waitUntil) {
          return {
            ok: false,
            error: `Another update (PID ${helperPid}) is clearing the stale update lock ${lockPath}; if it is stuck, remove ${breakPath} and ${lockPath}`,
          }
        }
        sleepSync(UPDATE_LOCK_RETRY_MS)
        continue
      }
      // A dead breaker's helper (or corrupt content) is removed here — never the lock itself.
      try {
        rmSync(breakPath, { force: true })
      } catch {
        /* the next attempt reports whatever is left */
      }
    }
    if (!holding) {
      return { ok: false, error: `could not acquire the update lock helper ${breakPath} (another update keeps taking it)` }
    }
    // Under the helper: re-read the lock and unlink it only if it still holds the very bytes
    // that were judged stale, and its holder is still dead.
    let judged: string | undefined
    try {
      const problem = lockPathProblem(lockPath)
      if (problem !== undefined) return { ok: false, error: `Update lock path is ${problem}: ${lockPath}` }
      judged = readFileSync(lockPath, 'utf8')
    } catch {
      judged = undefined // vanished: nothing left to break
    }
    if (judged !== undefined) {
      const pid = updateLockPid(judged)
      if (pid === undefined || !processAlive(pid)) {
        let current: string | undefined
        try {
          current = readFileSync(lockPath, 'utf8')
        } catch {
          current = undefined
        }
        if (current === judged) {
          try {
            rmSync(lockPath, { force: true })
          } catch {
            /* the retry after this reports the real failure */
          }
        }
      }
    }
    return { ok: true }
  } finally {
    if (holding) {
      try {
        rmSync(breakPath, { force: true })
      } catch {
        /* best effort: an orphaned helper is judged stale by its dead pid */
      }
    }
  }
}

/**
 * Take the per-checkout update lock: a file in the git directory holding `<pid>\n<token>\n`,
 * installed atomically by hard-linking a fully written temp file.
 *
 * Two updates running against the same checkout would race on `git checkout`, `npm install`
 * and the `dist/` backup, corrupting the build; the lock makes the second one fail cleanly
 * with the exact lock path and holder PID. A lock whose PID is no longer alive (a previous
 * update killed hard) or whose content is corrupt is stale and is broken, so a crash never
 * wedges future updates. Breaking is serialised through an `O_EXCL` `.break` helper lock:
 * only its winner re-reads the lock, confirms the holder is still dead and unlinks it —
 * losers never unlink anything, they just retry the atomic install — so two updaters that
 * both see the same stale lock can never delete each other's fresh lock.
 */
export function acquireUpdateLock(
  gitDir: string,
): ({ ok: true } & UpdateLockHandle) | { ok: false; path: string; error: string } {
  const path = join(gitDir, UPDATE_LOCK_NAME)
  const token = randomUUID()
  const content = updateLockContent(token)
  const breakPath = `${path}${UPDATE_LOCK_BREAK_SUFFIX}`
  // Temp files left by an updater killed between its write and its `link` are swept first,
  // so a crashed run never accumulates `<lock>.tmp.*` debris in the git directory.
  cleanupStaleLockTemps(gitDir)
  for (let attempt = 0; attempt < UPDATE_LOCK_ATTEMPTS; attempt += 1) {
    // A directory, a symlink or anything else that is not a regular file at the lock path is
    // a broken installation, not a concurrent update: say exactly that instead of claiming
    // another update holds it forever. Checked before the link so the error is the same
    // either way.
    const problem = lockPathProblem(path)
    if (problem !== undefined) return { ok: false, path, error: `Update lock path is ${problem}: ${path}` }
    try {
      linkUpdateLock(path, content)
      return { ok: true, path, token }
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code
      if (code !== 'EEXIST') {
        return { ok: false, path, error: `could not create the update lock: ${messageOf(error)}` }
      }
    }
    // Something appeared at the lock path: read it to see whether its holder is alive.
    let holderText: string
    try {
      const appeared = lockPathProblem(path)
      if (appeared !== undefined) return { ok: false, path, error: `Update lock path is ${appeared}: ${path}` }
      holderText = readFileSync(path, 'utf8')
    } catch {
      // The lock vanished between the link and the read: try to install ours again.
      continue
    }
    const holder = updateLockPid(holderText)
    if (holder !== undefined && processAlive(holder)) {
      return {
        ok: false,
        path,
        error: `Another update (PID ${holder}) holds ${path}; if stale after PID reuse, remove ${path}`,
      }
    }
    // Stale lock (the holder is gone, or the content is corrupt). Serialise the break through
    // the `.break` helper lock: only its holder ever unlinks the lock, and only the exact
    // bytes it judged stale (see breakStaleUpdateLock).
    const broken = breakStaleUpdateLock(path, breakPath, content)
    if (!broken.ok) return { ok: false, path, error: broken.error }
  }
  return { ok: false, path, error: `could not acquire the update lock ${path} (another update keeps taking it)` }
}

/**
 * Remove the lock file, but only while it still holds our exact `<pid>\n<token>` bytes: a
 * lock another run took over after ours was broken stale is never deleted by the run that
 * lost it. Best effort; never fails a run.
 */
export function releaseUpdateLock(handle: UpdateLockHandle): void {
  try {
    if (readFileSync(handle.path, 'utf8') !== updateLockContent(handle.token)) return
    rmSync(handle.path, { force: true })
  } catch {
    /* already gone, or not ours to remove: best effort cleanup */
  }
}

/** One working-tree entry, or `undefined` when nothing is at `path`. */
function lstatSyncOrUndefined(path: string): ReturnType<typeof lstatSync> | undefined {
  try {
    return lstatSync(path)
  } catch {
    return undefined
  }
}

/** Whether `rel` or any of its ancestor components exists in the working tree. */
function existsInWorktree(packageRoot: string, rel: string): boolean {
  const parts = rel.split('/').filter(part => part.length > 0)
  for (let index = 1; index <= parts.length; index += 1) {
    if (lstatSyncOrUndefined(join(packageRoot, ...parts.slice(0, index))) !== undefined) return true
  }
  return false
}

/**
 * Every entry under `relDir` that no commit tracks, in a stable order — an empty list when
 * the whole directory tree is tracked content (Round-4 T07: the scan used to stop at the
 * first untracked entry, so only that one path was named and the rest were lost).
 */
function allUntrackedIn(packageRoot: string, relDir: string, tracked: ReadonlySet<string>): string[] {
  let entries: string[]
  try {
    entries = readdirSync(join(packageRoot, relDir)).sort()
  } catch {
    return []
  }
  const found: string[] = []
  for (const name of entries) {
    const rel = `${relDir}/${name}`
    const stat = lstatSyncOrUndefined(join(packageRoot, rel))
    if (stat === undefined) continue
    if (stat.isDirectory()) {
      found.push(...allUntrackedIn(packageRoot, rel, tracked))
      continue
    }
    if (!tracked.has(rel)) found.push(rel)
  }
  return found
}

/**
 * A revision move that would destroy untracked or ignored working-tree content: what to say
 * about it, and the exact paths standing in the way (Round-3 R08 prints those paths instead
 * of a generic stash recipe).
 */
interface IncomingObstruction {
  /** One-line reason the move is refused; every collision found, joined. */
  message: string
  /** Every colliding working-tree path, in the order they were found. */
  paths: string[]
  /**
   * Whether the scan checked every incoming path. `false` when a git probe failed, so the
   * list may be missing collisions and nothing may be moved on the strength of it
   * (Round-4 T07).
   */
  complete: boolean
}

/** One colliding path and why it collides. */
interface PathObstruction {
  message: string
  path: string
}

/**
 * Every reason writing the incoming path `rel` would destroy working-tree content no commit
 * owns (re-audit H06, Round-3 R07, Round-4 T07).
 *
 * `rel` is a path the revision move adds from the target commit; `tracked` is the checkout's
 * index. A file, symlink or directory at `rel` that git does not track — untracked *or*
 * ignored, since git refuses a plain untracked leaf but silently overwrites an ignored one —
 * would be replaced, and a non-directory at an ancestor of `rel` (besides a tracked one, a
 * type change the move itself makes) stands where the move needs a directory. A directory at
 * `rel` is an obstruction for every untracked entry it holds: an empty or all-tracked one is
 * the outgoing release's own tree, which git replaces with the file.
 *
 * Every obstruction is returned, never just the first: a rollback whose printed advice named
 * only `a.txt` lost `b.txt` when the user cleared that one path and moved Git by hand
 * (Round-4 T07).
 *
 * `label` names the move in the message: `the rollback` or `the update`.
 */
function incomingPathObstructionsAt(
  packageRoot: string,
  rel: string,
  tracked: ReadonlySet<string>,
  label: string,
): PathObstruction[] {
  const found: PathObstruction[] = []
  const parts = rel.split('/').filter(part => part.length > 0)
  for (let index = 0; index < parts.length - 1; index += 1) {
    const prefix = parts.slice(0, index + 1).join('/')
    const stat = lstatSyncOrUndefined(join(packageRoot, prefix))
    if (stat === undefined) break
    if (stat.isDirectory()) continue
    if (!tracked.has(prefix)) {
      found.push({ message: `untracked or ignored ${prefix} stands where ${label} would create ${rel}`, path: prefix })
    }
    // A non-directory ancestor stands where the move needs a directory: nothing deeper exists.
    break
  }
  const leaf = lstatSyncOrUndefined(join(packageRoot, rel))
  if (leaf === undefined) return found
  if (!leaf.isDirectory()) {
    if (!tracked.has(rel)) {
      found.push({ message: `untracked or ignored ${rel} would be overwritten by ${label}`, path: rel })
    }
    return found
  }
  for (const stray of allUntrackedIn(packageRoot, rel, tracked)) {
    found.push({ message: `untracked or ignored ${stray} would be lost when ${label} replaces ${rel}`, path: stray })
  }
  return found
}

/** Every colliding path, joined for one guidance line. */
function collidingPathsLabel(paths: readonly string[]): string {
  return paths.join(', ')
}

/**
 * Why moving the checkout from `fromRev` to `toRev` would destroy untracked or ignored
 * working-tree content, or `undefined` when it is safe (re-audit H06, Round-3 R07).
 *
 * The move writes every path `toRev` holds that `fromRev` does not: the paths
 * `--diff-filter=A` reports. `git status --untracked-files=no` cannot see content at those
 * paths — git does not track, so does not report, untracked or ignored files — and an
 * ignored file is overwritten silently by git's own merge and checkout as well. Every
 * incoming path is checked against the working tree before any revision moves, so an
 * obstruction stops the move with the content intact; `--no-overwrite-ignore` then makes git
 * itself refuse an ignored collision as a second line of defence.
 *
 * The same probe guards both directions: the forward update (`from` = the current commit,
 * `to` = the fetched commit, Round-3 R07) and the rollback (`from` = where the update moved
 * to, `to` = the previous commit, re-audit H06).
 */
async function incomingPathsObstruction(
  packageRoot: string,
  env: NodeJS.ProcessEnv,
  plainRunner: UpdateRunner,
  fromRev: string,
  toRev: string,
  label: string,
): Promise<IncomingObstruction | undefined> {
  if (fromRev.length === 0 || fromRev === toRev) return undefined
  // `diff-tree` compares the two commits directly; `--diff-filter=A` keeps only paths the
  // move creates (renames off; NUL-separated so any file name stays whole).
  const incoming = await plainRunner(
    'git',
    ['diff-tree', '-r', '--no-renames', '--name-only', '--diff-filter=A', '-z', fromRev, toRev],
    { cwd: packageRoot, env, timeoutMs: 30_000 },
  )
  if (!incoming.ok) {
    return { message: `git diff-tree failed: ${describeFailure(incoming)}`, paths: [], complete: false }
  }
  const paths = incoming.stdout.split('\0').filter(path => path.length > 0)
  const present = paths.filter(rel => existsInWorktree(packageRoot, rel))
  if (present.length === 0) return undefined
  const listed = await plainRunner('git', ['ls-files', '-z'], { cwd: packageRoot, env, timeoutMs: 30_000 })
  if (!listed.ok) {
    return { message: `git ls-files failed: ${describeFailure(listed)}`, paths: [], complete: false }
  }
  const tracked = new Set(listed.stdout.split('\0').filter(path => path.length > 0))
  // Every colliding path of every incoming path, never only the first: clearing just the path
  // a short advisory named left the rest to be overwritten (Round-4 T07).
  const obstructions: PathObstruction[] = []
  const seen = new Set<string>()
  for (const rel of present) {
    for (const blocked of incomingPathObstructionsAt(packageRoot, rel, tracked, label)) {
      if (seen.has(blocked.path)) continue
      seen.add(blocked.path)
      obstructions.push(blocked)
    }
  }
  if (obstructions.length === 0) return undefined
  return {
    message: obstructions.map(entry => entry.message).join('; '),
    paths: obstructions.map(entry => entry.path),
    complete: true,
  }
}

/**
 * Whether this git accepts `--no-overwrite-ignore` on `merge` and `checkout` (Git 2.14+,
 * Round-3 R07). An older git does not know the flag, so it is only passed when the installed
 * git reports a version that has it; the collision probe above is what refuses regardless.
 */
async function supportsNoOverwriteIgnore(
  plainRunner: UpdateRunner,
  packageRoot: string,
  env: NodeJS.ProcessEnv,
): Promise<boolean> {
  const version = await plainRunner('git', ['--version'], { cwd: packageRoot, env, timeoutMs: 10_000 })
  if (!version.ok) return false
  const match = /(\d+)\.(\d+)/.exec(version.stdout)
  if (match === null) return false
  const major = Number(match[1])
  const minor = Number(match[2])
  return major > 2 || (major === 2 && minor >= 14)
}

/** Which git mutations completed before a rollback move settled (v0.6.5 N26). */
interface RollbackPhases {
  /** The worktree was checked out detached at the target commit. */
  detached: boolean
  /** `refs/heads/<branch>` was moved to the target commit (CAS `update-ref`). */
  refUpdated: boolean
  /** `HEAD` was re-attached to the branch on the rolled-back worktree. */
  attached: boolean
}

/** Outcome of one write-time-protected worktree rollback move. */
interface RollbackMove {
  ok: boolean
  /** Why the move failed; empty when `ok`. */
  failure: string
  /** Which git mutations actually completed before the move settled (v0.6.5 N26). */
  phases: RollbackPhases
  /** HEAD commit read live after the move settled (never a stale pre-rollback value). */
  actualHead: string
  /** Symbolic branch HEAD is on after the move, or `null` when detached. */
  actualBranch: string | null
  /** Live `refs/heads/<branch>` tip after the move, when a branch was involved. */
  actualBranchTip?: string
  /** True when the branch tip the rollback expected had moved concurrently (v0.6.5 N08/N09/N27). */
  diverged?: boolean
  /** The other worktree holding the branch, when one was found (v0.6.5 N10). */
  branchOccupiedBy?: string
  /**
   * True when worktree occupancy could not be verified (`git worktree list` failed, v0.6.6 G14):
   * the caller must not print any `git update-ref` or `git checkout <branch>` recipe.
   */
  occupancyUnknown?: boolean
}

/** The canonical path of a directory: realpath when it exists, `resolve` otherwise. */
function canonicalDirectoryPath(dir: string): string {
  try {
    return realpathSync(dir)
  } catch {
    return resolve(dir)
  }
}

/** Result of one worktree-occupancy probe: fail closed when git cannot answer (v0.6.5 N10). */
type BranchOccupancy =
  | { ok: true; occupiedBy?: string }
  | { ok: false; error: string }

/**
 * Whether ANOTHER worktree has `branchRef` checked out (v0.6.5 N10).
 *
 * Moving a branch another worktree has checked out leaves that worktree's `HEAD`, index and
 * working tree describing a commit its ref no longer names. `git worktree list --porcelain`
 * is the only occupancy view Git offers without touching the branch, so both the rollback's
 * ref move and its reattachment consult it first. The checkout itself is excluded by
 * canonical path (`realpath` so a symlinked parent does not read as another worktree). When
 * the listing itself fails the probe FAILS CLOSED (`{ ok: false }`): a branch whose occupancy
 * cannot be verified is never moved.
 */
async function branchOccupiedByOtherWorktree(
  plainRunner: UpdateRunner,
  packageRoot: string,
  env: NodeJS.ProcessEnv,
  branchRef: string,
): Promise<BranchOccupancy> {
  const listed = await plainRunner('git', ['worktree', 'list', '--porcelain'], { cwd: packageRoot, env, timeoutMs: 30_000 })
  if (!listed.ok) return { ok: false, error: describeFailure(listed) }
  const self = canonicalDirectoryPath(packageRoot)
  let worktree: string | undefined
  for (const rawLine of listed.stdout.split('\n')) {
    const line = rawLine.trim()
    if (line.startsWith('worktree ')) {
      worktree = line.slice('worktree '.length).trim()
      continue
    }
    if (!line.startsWith('branch ') || worktree === undefined || worktree.length === 0) continue
    if (line.slice('branch '.length).trim() !== branchRef) continue
    if (canonicalDirectoryPath(worktree) !== self) return { ok: true, occupiedBy: worktree }
  }
  return { ok: true }
}

/** The checkout's live HEAD commit and symbolic branch, read through a runner. */
async function readCheckoutHeadState(
  plainRunner: UpdateRunner,
  packageRoot: string,
  env: NodeJS.ProcessEnv,
): Promise<{ head: string; branch: string | null }> {
  const head = await plainRunner('git', ['rev-parse', 'HEAD'], { cwd: packageRoot, env, timeoutMs: 30_000 })
  const branch = await plainRunner('git', ['symbolic-ref', '--quiet', '--short', 'HEAD'], { cwd: packageRoot, env, timeoutMs: 30_000 })
  return {
    head: head.ok ? head.stdout.trim() : '',
    branch: branch.ok && branch.stdout.trim().length > 0 ? branch.stdout.trim() : null,
  }
}

/** The live commit `ref` names, or `''` when it does not exist. */
async function readLiveRefTip(
  plainRunner: UpdateRunner,
  packageRoot: string,
  env: NodeJS.ProcessEnv,
  ref: string,
): Promise<string> {
  const tip = await plainRunner('git', ['rev-parse', '--verify', '--quiet', ref], { cwd: packageRoot, env, timeoutMs: 30_000 })
  return tip.ok ? tip.stdout.trim() : ''
}

/**
 * Move the checkout to `target` with ignored-file protection that holds at WRITE time
 * (v0.6.4 H15), shared by `dst update --rollback` and the automatic rollback.
 *
 * The collision scan runs before this and can only see the files that exist while it scans:
 * an ignored file saved between that scan and Git writing the worktree (for instance while
 * `git --version` ran) used to be silently replaced by `git reset --keep`, which has no
 * `--no-overwrite-ignore`. Every worktree write here is therefore a
 * `git checkout --no-overwrite-ignore`, which makes git itself refuse the moment an ignored
 * path is in the way and leaves both the file and `HEAD` untouched. That flag needs Git 2.14+,
 * so a git without it refuses the rollback before touching anything.
 *
 * - Detached (`branch === null`): one protected `git checkout --detach <target>`.
 * - `allowBranchReset === false` (the update checked out a tag detached and never moved the
 *   branch, v0.6.5 N08): `refs/heads/<branch>` is NEVER written. When the branch still stands
 *   at `target` HEAD re-attaches with one protected checkout; when the user committed to the
 *   branch meanwhile the move fails with `diverged: true` and the branch is left untouched.
 * - Branch already at `target`: one protected `git checkout <branch>` (after an occupancy check).
 * - Branch elsewhere: step A moves the worktree detached to `target` (protected); an occupancy
 *   check (v0.6.5 N10) refuses before step B when another worktree has acquired the branch;
 *   step B moves `refs/heads/<branch>` with a compare-and-swap against `expectedBranchHead`
 *   (`git update-ref`), so a branch tip the user moved concurrently is kept; step C re-verifies
 *   occupancy and that the branch still names `target` (v0.6.5 N27) and re-attaches `HEAD` with
 *   `git checkout --no-overwrite-ignore <branch>` — never `git symbolic-ref`, which would attach
 *   a concurrently moved branch and leave its index staged against it.
 *
 * Every failure path re-reads the live HEAD, branch and ref tip through `plainRunner`, so the
 * caller reports what git actually holds rather than a stale pre-rollback state (v0.6.5 N26).
 */
async function rollbackWorktreeProtected(params: {
  packageRoot: string
  env: NodeJS.ProcessEnv
  plainRunner: UpdateRunner
  target: string
  /** The branch to land on, or `null` for a detached checkout at `target`. */
  branch: string | null
  /**
   * The branch tip the caller expects; when omitted it is read from `refs/heads/<branch>`.
   * The CAS in step B moves the branch only when its tip is still this commit.
   */
  expectedBranchHead?: string
  /**
   * Whether this rollback may move `refs/heads/<branch>` at all (v0.6.5 N08). False for a
   * rollback of a detached update (a tag or other ref): the branch never moved, so a
   * rollback must never move it — not even back to where it started.
   */
  allowBranchReset?: boolean
}): Promise<RollbackMove> {
  const { packageRoot, env, plainRunner, target, branch } = params
  const allowBranchReset = params.allowBranchReset !== false
  const at = target.slice(0, 12)
  const phases: RollbackPhases = { detached: false, refUpdated: false, attached: false }
  const branchRef = branch === null ? undefined : `refs/heads/${branch}`
  /** Settle with the live post-move HEAD, branch and ref tip (never a stale value). */
  const settle = async (
    ok: boolean,
    failure: string,
    extra: { diverged?: boolean; branchOccupiedBy?: string; occupancyUnknown?: boolean } = {},
  ): Promise<RollbackMove> => {
    const live = await readCheckoutHeadState(plainRunner, packageRoot, env)
    const tip = branchRef === undefined ? '' : await readLiveRefTip(plainRunner, packageRoot, env, branchRef)
    return {
      ok,
      failure: ok ? '' : failure,
      phases: { ...phases },
      actualHead: live.head,
      actualBranch: live.branch,
      ...(tip.length === 0 ? {} : { actualBranchTip: tip }),
      ...(extra.diverged === true ? { diverged: true } : {}),
      ...(extra.branchOccupiedBy === undefined ? {} : { branchOccupiedBy: extra.branchOccupiedBy }),
      ...(extra.occupancyUnknown === true ? { occupancyUnknown: true } : {}),
    }
  }
  if (!(await supportsNoOverwriteIgnore(plainRunner, packageRoot, env))) {
    return settle(false, `safe rollback needs Git 2.14+ (--no-overwrite-ignore is not supported by this git) — nothing was moved`)
  }
  if (branch === null || branchRef === undefined) {
    const detached = await plainRunner('git', ['checkout', '--detach', '--no-overwrite-ignore', '--quiet', target], { cwd: packageRoot, env })
    if (!detached.ok) return settle(false, `git checkout --detach --no-overwrite-ignore ${at} failed: ${describeFailure(detached)}`)
    phases.detached = true
    return settle(true, '')
  }
  // A branch this rollback is not allowed to move (v0.6.5 N08): the update checked out a tag
  // or other ref detached and never wrote the branch, so a user commit on it is sacred.
  if (!allowBranchReset) {
    const liveTip = await readLiveRefTip(plainRunner, packageRoot, env, branchRef)
    if (liveTip.length === 0) return settle(false, `cannot read ${branchRef}`)
    if (liveTip !== target) {
      return settle(
        false,
        `branch ${branch} stands at ${liveTip.slice(0, 12)} (the user moved it while the checkout was detached) — this update never moved ${branch}, so ${branchRef} was left untouched instead of being reset to ${at}`,
        { diverged: true },
      )
    }
    const occupied = await branchOccupiedByOtherWorktree(plainRunner, packageRoot, env, branchRef)
    if (!occupied.ok) {
      return settle(
        false,
        `cannot verify worktree occupancy for branch ${branch} (git worktree list failed: ${occupied.error}) — ${branchRef} was left untouched and HEAD was left where it was rather than attached to ${branch}`,
        { occupancyUnknown: true },
      )
    }
    if (occupied.occupiedBy !== undefined) {
      return settle(
        false,
        `branch ${branch} is checked out in another worktree (${occupied.occupiedBy}) — HEAD was left where it was rather than attached to ${branch}`,
        { branchOccupiedBy: occupied.occupiedBy },
      )
    }
    const reattach = await plainRunner('git', ['checkout', '--no-overwrite-ignore', '--quiet', branch], { cwd: packageRoot, env })
    if (!reattach.ok) return settle(false, `git checkout --no-overwrite-ignore ${branch} failed: ${describeFailure(reattach)}`)
    phases.attached = true
    return settle(true, '')
  }
  let expected = params.expectedBranchHead ?? ''
  if (expected.length === 0) expected = await readLiveRefTip(plainRunner, packageRoot, env, branchRef)
  if (expected.length === 0) return settle(false, `cannot read ${branchRef}`)
  // The branch already stands at the target (a tag was checked out detached, so the branch
  // never moved): one protected checkout both moves the worktree and re-attaches HEAD.
  if (expected === target) {
    const liveTip = await readLiveRefTip(plainRunner, packageRoot, env, branchRef)
    if (liveTip.length === 0) return settle(false, `cannot read ${branchRef}`)
    if (liveTip !== target) {
      return settle(false, `branch ${branch} moved to ${liveTip.slice(0, 12)} instead of ${at}`, { diverged: true })
    }
    const occupied = await branchOccupiedByOtherWorktree(plainRunner, packageRoot, env, branchRef)
    if (!occupied.ok) {
      return settle(
        false,
        `cannot verify worktree occupancy for branch ${branch} (git worktree list failed: ${occupied.error}) — HEAD was left where it was rather than attached to ${branch}`,
        { occupancyUnknown: true },
      )
    }
    if (occupied.occupiedBy !== undefined) {
      return settle(
        false,
        `branch ${branch} is checked out in another worktree (${occupied.occupiedBy}) — HEAD was left where it was rather than attached to ${branch}`,
        { branchOccupiedBy: occupied.occupiedBy },
      )
    }
    const reattach = await plainRunner('git', ['checkout', '--no-overwrite-ignore', '--quiet', branch], { cwd: packageRoot, env })
    if (!reattach.ok) return settle(false, `git checkout --no-overwrite-ignore ${branch} failed: ${describeFailure(reattach)}`)
    phases.attached = true
    return settle(true, '')
  }
  // Step A: write the worktree at the target detached, protected by git itself. An ignored
  // file written even microseconds before git updates the files makes git refuse, leaving
  // both the file and HEAD (still on the branch at its old tip) untouched.
  const stepA = await plainRunner('git', ['checkout', '--detach', '--no-overwrite-ignore', '--quiet', target], { cwd: packageRoot, env })
  if (!stepA.ok) return settle(false, `git checkout --detach --no-overwrite-ignore ${at} failed: ${describeFailure(stepA)}`)
  phases.detached = true
  // Occupancy before the ref move (v0.6.5 N10): another worktree that acquired the branch
  // must not have it moved out from under its HEAD/index.
  const occupiedBeforeMove = await branchOccupiedByOtherWorktree(plainRunner, packageRoot, env, branchRef)
  if (!occupiedBeforeMove.ok) {
    return settle(
      false,
      `cannot verify worktree occupancy for branch ${branch} (git worktree list failed: ${occupiedBeforeMove.error}) before ${branchRef} could be moved — ${branchRef} stays at ${expected.slice(0, 12)} and HEAD is detached at ${at}`,
      { occupancyUnknown: true },
    )
  }
  if (occupiedBeforeMove.occupiedBy !== undefined) {
    return settle(
      false,
      `branch ${branch} was checked out in another worktree (${occupiedBeforeMove.occupiedBy}) before ${branchRef} could be moved — ${branchRef} stays at ${expected.slice(0, 12)} and HEAD is detached at ${at}`,
      { branchOccupiedBy: occupiedBeforeMove.occupiedBy },
    )
  }
  // Step B: move the branch to the target only when its tip is still the commit the caller
  // read. A branch the user advanced concurrently fails the CAS; the moved tip is kept and
  // HEAD goes back to the branch instead of being stranded detached.
  const update = await plainRunner('git', ['update-ref', '-m', 'dst update rollback', branchRef, target, expected], { cwd: packageRoot, env })
  if (!update.ok) {
    const liveTip = await readLiveRefTip(plainRunner, packageRoot, env, branchRef)
    const occupied = await branchOccupiedByOtherWorktree(plainRunner, packageRoot, env, branchRef)
    // Only a live tip that actually differs from the expected commit is a concurrent move:
    // a CAS that failed for another reason (a busy ref lock) leaves the branch where the
    // caller left it and must never be reported as having moved from `expected` to itself
    // (v0.6.6 L04).
    const actuallyMoved = liveTip.length > 0 && liveTip !== expected
    const restore = occupied.ok && occupied.occupiedBy === undefined
      ? await plainRunner('git', ['checkout', '--no-overwrite-ignore', '--quiet', branch], { cwd: packageRoot, env })
      : undefined
    const note = restore === undefined
      ? occupied.ok
        ? ` (HEAD stays detached at ${at}: branch ${branch} is checked out in ${occupied.occupiedBy})`
        : ` (HEAD stays detached at ${at}: could not verify worktree occupancy for ${branch}: ${occupied.error})`
      : restore.ok ? '' : ` (restoring HEAD to ${branch} also failed: ${describeFailure(restore)})`
    const occupancyExtra = occupied.ok
      ? (occupied.occupiedBy === undefined ? {} : { branchOccupiedBy: occupied.occupiedBy })
      : { occupancyUnknown: true }
    if (actuallyMoved) {
      return settle(
        false,
        `branch ${branch} moved concurrently away from ${expected.slice(0, 12)} to ${liveTip.slice(0, 12)} (git update-ref failed: ${describeFailure(update)})${note}`,
        { diverged: true, ...occupancyExtra },
      )
    }
    return settle(
      false,
      `could not update ${branchRef} from ${expected.slice(0, 12)} to ${at} (git update-ref failed: ${describeFailure(update)}); ${branchRef} is still at ${liveTip.length > 0 ? liveTip.slice(0, 12) : 'an unreadable commit'}${note}`,
      occupancyExtra,
    )
  }
  phases.refUpdated = true
  // Step C: re-verify occupancy and the branch tip before re-attaching (v0.6.5 N10, N27).
  const occupiedAfterMove = await branchOccupiedByOtherWorktree(plainRunner, packageRoot, env, branchRef)
  if (!occupiedAfterMove.ok) {
    // Occupancy could not be verified after the CAS: never revert the branch (a second
    // worktree may already be clean at the target) and never attach HEAD (v0.6.6 G13/G14).
    return settle(
      false,
      `could not verify worktree occupancy for branch ${branch} before HEAD could re-attach (git worktree list failed: ${occupiedAfterMove.error}) — ${branchRef} was left at ${at} (not reverted) and HEAD stays detached at ${at}`,
      { occupancyUnknown: true },
    )
  }
  if (occupiedAfterMove.occupiedBy !== undefined) {
    // Another worktree acquired the branch right after the CAS, so its index and worktree
    // are clean at the target: reverting the branch to the old commit would leave that
    // worktree dirty (v0.6.6 G13). Leave the branch at the target, keep this checkout
    // detached, and let the user reconcile ownership.
    return settle(
      false,
      `another worktree (${occupiedAfterMove.occupiedBy}) acquired branch ${branch} before HEAD could re-attach — ${branchRef} was left at ${at} (not reverted) and HEAD stays detached at ${at}`,
      { branchOccupiedBy: occupiedAfterMove.occupiedBy },
    )
  }
  const tipBeforeAttach = await readLiveRefTip(plainRunner, packageRoot, env, branchRef)
  if (tipBeforeAttach !== target) {
    return settle(
      false,
      `branch ${branch} moved to ${tipBeforeAttach.length > 0 ? tipBeforeAttach.slice(0, 12) : 'an unreadable commit'} after it was rolled back to ${at} — HEAD was left detached at ${at} so no staged diff is left against the moved branch; reconcile ${branch} before re-attaching`,
      { diverged: true },
    )
  }
  const reattach = await plainRunner('git', ['checkout', '--no-overwrite-ignore', '--quiet', branch], { cwd: packageRoot, env })
  if (!reattach.ok) {
    // The guarded repair command is appended ONCE by the caller's guidance
    // (`manualRollbackCommand`), so the phase summary here does not repeat it (v0.6.5 N26).
    return settle(
      false,
      `worktree detached at ${at} and ${branchRef} already moved to ${at}, but re-attaching HEAD to branch ${branch} failed (${describeFailure(reattach)}) — the dist/ for ${at} still needs rebuilding`,
    )
  }
  phases.attached = true
  const final = await readCheckoutHeadState(plainRunner, packageRoot, env)
  const finalTip = await readLiveRefTip(plainRunner, packageRoot, env, branchRef)
  if (final.head !== target || final.branch !== branch) {
    const where = `${final.head.length > 0 ? final.head.slice(0, 12) : 'an unknown commit'}${final.branch === null ? ' (detached HEAD)' : ` on ${final.branch}`}`
    // Every present-tense claim comes from the single final observation (v0.6.6 L03): the
    // branch is only said to be at the target when `finalTip` says so, and "re-attaching
    // did not land" is only said when HEAD is actually not on the branch.
    const tipNow = finalTip === target
      ? `${branchRef} is at ${at}`
      : finalTip.length > 0
        ? `${branchRef} had been rolled back to ${at}, but is now at ${finalTip.slice(0, 12)}`
        : `${branchRef} had been rolled back to ${at}, but could not be read afterwards`
    const headNow = final.branch !== branch
      ? `re-attaching HEAD to ${branch} did not land (HEAD is at ${where})`
      : `HEAD is at ${where} instead of ${at} on ${branch}`
    // A microsecond race moving the branch between the tip check and the checkout lands
    // here with HEAD off the target: flag it diverged so the caller prints reconciliation
    // guidance instead of a `git update-ref` recipe (v0.6.5 N27).
    return settle(
      false,
      `after rollback ${tipNow} and ${headNow}`,
      final.head !== target ? { diverged: true } : {},
    )
  }
  return settle(true, '')
}

/**
 * `dst update --rollback <rev>`: put a linked checkout back on `<rev>` through the same
 * collision preflight the automatic rollback runs (Round-4 T07).
 *
 * This is the guarded rollback retry a stopped rollback prints. After a failed update whose
 * rollback stopped before touching Git, the user moves the colliding paths aside and runs
 * this; it re-reads the checkout, re-runs the incoming-path collision scan immediately before
 * Git moves (listing every colliding path if any is left), then moves with the
 * write-time-protected rollback (a detached checkout plus a CAS branch ref update, v0.6.4
 * H15) and rebuilds. Nothing untracked, ignored or committed is discarded: a collision
 * refuses the retry, git itself refuses an ignored file that appears after the scan, and a
 * branch move keeps its previous tip reachable through the reflog.
 */
async function updateRollbackTo(ctx: {
  packageRoot: string
  env: NodeJS.ProcessEnv
  plainRunner: UpdateRunner
  out: (line: string) => void
  err: (line: string) => void
  json: boolean
  rev: string
  /** `--branch <name>`: the branch to restore even from a detached checkout (v0.6.6 A09). */
  explicitBranch?: string
  /** `--expected-tip <rev>`: the expected current tip of that branch for the CAS (v0.6.6 A09). */
  explicitExpectedTip?: string
}): Promise<number> {
  const { packageRoot, env, plainRunner, out, err, json, rev, explicitBranch, explicitExpectedTip } = ctx
  /** A refusal before anything moved: reported through the same `update failed:` line. */
  const failed = (reason: string): number => {
    err(`update failed: ${reason}`)
    return 1
  }
  const resolved = await plainRunner('git', ['rev-parse', '--verify', '--quiet', `${rev}^{commit}`], {
    cwd: packageRoot, env, timeoutMs: 30_000,
  })
  const target = resolved.ok ? resolved.stdout.trim() : ''
  if (target.length === 0) return failed(`--rollback ${rev} is not a commit in this checkout`)
  const headProbe = await plainRunner('git', ['rev-parse', 'HEAD'], { cwd: packageRoot, env, timeoutMs: 30_000 })
  const currentHead = headProbe.ok ? headProbe.stdout.trim() : ''
  if (currentHead.length === 0) return failed(`cannot read the current HEAD: ${describeFailure(headProbe)}`)
  const branchProbe = await plainRunner('git', ['symbolic-ref', '--quiet', '--short', 'HEAD'], {
    cwd: packageRoot, env, timeoutMs: 30_000,
  })
  const currentBranch = branchProbe.ok && branchProbe.stdout.trim().length > 0 ? branchProbe.stdout.trim() : null
  // `--branch` restores a branch the checkout was left detached from (v0.6.6 A09).
  const branch = explicitBranch ?? currentBranch
  const at = target.slice(0, 12)
  const current = currentHead.slice(0, 12)

  // `--expected-tip` pins the tip the rollback's compare-and-swap must protect (v0.6.6 A09).
  // Resolve it and verify `refs/heads/<branch>` still matches it (or already stands at the
  // target) before any Git write, so a branch that moved elsewhere fails closed.
  let explicitTipSha: string | undefined
  if (explicitExpectedTip !== undefined) {
    const tipProbe = await plainRunner('git', ['rev-parse', '--verify', '--quiet', `${explicitExpectedTip}^{commit}`], {
      cwd: packageRoot, env, timeoutMs: 30_000,
    })
    const resolvedTip = tipProbe.ok ? tipProbe.stdout.trim() : ''
    if (resolvedTip.length === 0) return failed(`--expected-tip ${explicitExpectedTip} is not a commit in this checkout`)
    explicitTipSha = resolvedTip
    if (branch !== null) {
      const liveBranchTip = await readLiveRefTip(plainRunner, packageRoot, env, `refs/heads/${branch}`)
      if (liveBranchTip.length > 0 && liveBranchTip !== resolvedTip && liveBranchTip !== target) {
        return failed(`cannot roll back to ${at}: --expected-tip is ${resolvedTip.slice(0, 12)} but refs/heads/${branch} is at ${liveBranchTip.slice(0, 12)} — reconcile ${branch} before retrying (inspect with git log, preserve the moved tip with git branch before-rollback ${liveBranchTip.slice(0, 12)})`)
      }
    }
  }

  // Tracked changes made after the update: the rollback checkout would refuse or rewrite them,
  // so the retry refuses first and names every path instead.
  const status = await plainRunner('git', ['status', '--porcelain', '--untracked-files=no'], {
    cwd: packageRoot, env, timeoutMs: 30_000,
  })
  if (!status.ok) return failed(`git status failed: ${describeFailure(status)}`)
  const changes = status.stdout.split('\n').map(line => line.trim()).filter(line => line.length > 0)
  if (changes.length > 0) {
    const paths = changes.map(change => change.replace(/^[A-Za-z?!]{1,2}\s+/, '').trim())
    return failed(`cannot roll back to ${at}: the checkout has changes made after the update — move or back up ${collidingPathsLabel(paths)} before retrying`)
  }

  // The guarded preflight: the same incoming-path scan the automatic rollback runs, repeated
  // here immediately before Git moves (Round-4 T07).
  const obstruction = await incomingPathsObstruction(packageRoot, env, plainRunner, currentHead, target, 'the rollback')
  if (obstruction !== undefined) {
    const colliding = obstruction.paths.length > 0
      ? ` Move or back up ${collidingPathsLabel(obstruction.paths)} before retrying.`
      : ''
    const incomplete = obstruction.complete === false
      ? ' The collision scan could not check every incoming path, so nothing was moved.'
      : ''
    return failed(`${obstruction.message} — ${current} was left where it was.${colliding}${incomplete}`)
  }

  // The move itself is write-time protected (v0.6.4 H15): an ignored file that appeared after
  // the scan above makes git refuse, and a branch tip the user moved concurrently fails the
  // CAS instead of being overwritten.
  //
  // The expected branch tip (v0.6.6 A09): `--expected-tip` when supplied (or the target
  // itself when the branch already stands there), `currentHead` when HEAD is on the branch,
  // and the live `refs/heads/<branch>` tip for a detached checkout restored with `--branch`.
  let expectedBranchHead: string | undefined
  if (branch !== null) {
    if (explicitTipSha !== undefined) {
      const liveBranchTip = await readLiveRefTip(plainRunner, packageRoot, env, `refs/heads/${branch}`)
      expectedBranchHead = liveBranchTip === target ? target : explicitTipSha
    } else if (currentBranch === branch) {
      expectedBranchHead = currentHead
    } else {
      expectedBranchHead = await readLiveRefTip(plainRunner, packageRoot, env, `refs/heads/${branch}`)
    }
  }
  const move = await rollbackWorktreeProtected({
    packageRoot,
    env,
    plainRunner,
    target,
    branch,
    // An explicit rollback is allowed to move the branch back.
    allowBranchReset: true,
    ...(expectedBranchHead === undefined ? {} : { expectedBranchHead }),
  })
  let failure = move.ok ? '' : move.failure
  if (move.ok) {
    const after = await plainRunner('git', ['rev-parse', 'HEAD'], { cwd: packageRoot, env, timeoutMs: 30_000 })
    if (!after.ok || after.stdout.trim() !== target) {
      failure = `HEAD is at ${after.ok ? after.stdout.trim().slice(0, 12) : 'an unknown commit'} instead of ${at}`
    } else if (branch !== null) {
      const onBranch = await plainRunner('git', ['symbolic-ref', '--quiet', '--short', 'HEAD'], { cwd: packageRoot, env, timeoutMs: 30_000 })
      if (!onBranch.ok || onBranch.stdout.trim() !== branch) failure = `HEAD is not on branch ${branch}`
    }
  }
  if (failure.length > 0) {
    // Report the LIVE post-failure state, never the stale pre-rollback `state` (v0.6.5 N09,
    // N26). When the branch diverged — a tip that is neither the target nor the commit the
    // rollback started from — no `git update-ref` advice is printed at all: it could drop the
    // user's commits (v0.6.5 N09).
    const liveState = await readCheckoutHeadState(plainRunner, packageRoot, env)
    const liveHeadRaw = liveState.head.length > 0 ? liveState.head : move.actualHead
    const liveBranchValue = liveState.head.length > 0 ? liveState.branch : move.actualBranch
    const liveHead = liveHeadRaw.length > 0 ? liveHeadRaw.slice(0, 12) : 'an unknown commit'
    const liveWhere = `${liveHead}${liveBranchValue === null ? ' (detached HEAD)' : ` on ${liveBranchValue}`}`
    const freshTip = branch === null ? '' : await readLiveRefTip(plainRunner, packageRoot, env, `refs/heads/${branch}`)
    const liveTip = branch === null ? undefined : (freshTip.length > 0 ? freshTip : move.actualBranchTip)
    const tipNote = liveTip !== undefined && liveTip.length > 0 && liveTip !== target
      ? ` and refs/heads/${branch} is at ${liveTip.slice(0, 12)}`
      : ''
    const diverged = move.diverged === true
      || (branch !== null && liveTip !== undefined && liveTip.length > 0 && liveTip !== target && liveTip !== currentHead)
    // The moved tip the user must preserve is the branch tip when one exists, else HEAD:
    // when HEAD stays detached at the target while `refs/heads/<branch>` moved, the tip to
    // preserve is the branch tip, and the retry targets the ROLLBACK TARGET, not the commit
    // being rolled back from (v0.6.5 Piece 7 review).
    const preservedRaw = liveTip !== undefined && liveTip.length > 0 ? liveTip : liveHeadRaw
    const preservedTip = preservedRaw.length > 0 ? preservedRaw.slice(0, 12) : liveHead
    // A branch another worktree holds must be switched off there first: no `git update-ref`
    // or `git checkout <branch>` recipe may run against an occupied branch (v0.6.5 N10).
    // When occupancy could not be verified at all, no Git recipe is printed either (v0.6.6
    // G14), and a detached checkout left behind while restoring `branch` gets the explicit
    // `--branch` / `--expected-tip` retry (v0.6.6 A09).
    const occupiedBy = move.branchOccupiedBy
    const retryCommand = rollbackRetryCommand(target, branch, liveBranchValue, liveTip)
    const detachedNow = branch !== null && liveBranchValue === null
      ? liveTip !== undefined && liveTip.length > 0
        ? ` HEAD is currently detached while refs/heads/${branch} is at ${liveTip.slice(0, 12)}.`
        : ` HEAD is currently detached while refs/heads/${branch} could not be read.`
      : ''
    const guidance = branch !== null && move.occupancyUnknown === true
      ? ` worktree occupancy for branch ${branch} could not be verified (git worktree list failed) — check git worktree list first, then retry: ${retryCommand}`
      : occupiedBy !== undefined && branch !== null
        ? ` branch ${branch} is checked out in another worktree (${occupiedBy}) — switch or detach ${branch} in that worktree first, then retry: ${retryCommand}`
        : diverged
          ? ` branch ${branch ?? 'HEAD'} and HEAD must be reconciled before re-attaching (inspect with git log, preserve the moved tip with git branch before-rollback ${preservedTip}, then retry: ${retryCommand})`
          : ` recover with: ${manualRollbackCommand(packageRoot, branch, target, liveTip)}`
    return failed(`cannot roll back to ${at}: ${failure}; HEAD is now at ${liveWhere}${tipNote};${detachedNow}${guidance} — the checkout's previous HEAD was ${current}`)
  }

  // Rebuild the install at the commit that was rolled back to: `dist/` for the newer commit
  // does not match `previousHead`.
  const built = await plainRunner('npm', ['run', 'build'], { cwd: packageRoot, env: localBuildEnv(env) })
  if (!built.ok || !existsSync(join(packageRoot, 'dist'))) {
    const note = built.ok ? 'the rebuild left no dist/' : `npm run build failed: ${describeFailure(built)}`
    return failed(`rolled back to ${at} but the install is broken (${note}) — recover with: ${installRecoveryCommand(packageRoot)}`)
  }
  if (json) out(JSON.stringify({ ok: true, mode: 'checkout', rollback: target, previousHead: currentHead }, null, 2))
  else if (branch === null) out(`Rolled back dst (checkout, detached HEAD) to ${at}`)
  else out(`Rolled back dst (checkout) to ${at}`)
  return 0
}

/**
 * Step 4A: move the linked checkout to the target ref, then install and build in place.
 *
 * Branch safety: the branch the user started on (`previousBranch`) is recorded first, and a
 * tag or any ref that is not that branch is checked out detached at `FETCH_HEAD` — no other
 * local branch is ever checked out, moved or reset, so unpushed commits on `dev` (or an
 * untouched `main`) survive a failed update. A rollback puts `previousBranch` back and only
 * moves a branch THIS run actually fast-forwarded, through the write-time-protected
 * checkout plus CAS ref update of {@link rollbackWorktreeProtected} — so ignored and
 * untracked content in the way is refused by git rather than discarded. `dist/` is backed up
 * before anything changes so a rollback can restore a working install even when the rollback
 * rebuild itself fails.
 *
 * `runUpdate` holds the per-checkout lock file (see {@link acquireUpdateLock}) for this flow.
 */
async function updateCheckout(ctx: ModeContext): Promise<number> {
  const { packageRoot, env, runner, plainRunner, out, err, json, current, repoUrl, targetRef } = ctx
  const signalNow = (): NodeJS.Signals | undefined => ctx.interrupted()
  /**
   * Rollback failures are recorded as rollback failures: a signal arriving during the
   * rollback must keep the failure (and its recovery command) instead of replacing it with
   * a bare "update interrupted" (see `finalize` in `runUpdate`).
   */
  const reportRollback = ctx.rollbackErr ?? err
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
  /** Where the checkout is now, for the recovery guidance: the commit and the branch. */
  const describeHead = (state: { head: string; branch: string | null }): string =>
    `${state.head.length > 0 ? state.head.slice(0, 12) : 'an unknown commit'}${state.branch === null ? ' (detached HEAD)' : ` on ${state.branch}`}`
  /**
   * The live `refs/heads/<previousBranch>` tip right now (v0.6.5 N09): recovery guidance reads
   * it after a failure so every `git update-ref` it prints is CAS-guarded against the real
   * tip, never against a stale pre-failure value.
   */
  const readLiveBranchTip = async (): Promise<string | undefined> => {
    if (previousBranch === null) return undefined
    const tip = await plainRunner('git', ['rev-parse', '--verify', '--quiet', `refs/heads/${previousBranch}`], { cwd: packageRoot, env, timeoutMs: 30_000 })
    return tip.ok ? tip.stdout.trim() : ''
  }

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

  /**
   * Where the forward move put the checkout: the commit it landed on and whether that was a
   * detached checkout (a tag or another ref) rather than a fast-forward of the branch the
   * user was on. Empty / false until the move runs, so a rollback that fires before the
   * move compares against the starting state alone.
   */
  let movedTo = ''
  let moveDetached = false
  /**
   * Whether THIS run fast-forwarded `previousBranch` (v0.6.5 N08).
   *
   * True only when a `git merge --ff-only` moved the branch the user was on and the commit
   * actually changed. A detached checkout of a tag or another ref never moved the branch, and
   * a no-op fast-forward did not either — a rollback of such an update must never write
   * `refs/heads/<branch>`, so a commit the user made on it meanwhile stays untouched.
   */
  let branchMovedByUpdate = false

  /**
   * Why the checkout can no longer be rolled back safely, or undefined when a rollback would
   * only undo this run's own fast-forward.
   *
   * The clean-tree check that let the update start predates the move and the install. A
   * tracked file edited (or a commit made, or a branch switched) while the install ran would
   * be destroyed by the checkout and ref update of a rollback, so the expected
   * branch, the expected HEAD, the index and the working tree are all verified first — and so
   * is the untracked or ignored content the rollback's own paths would overwrite (re-audit H06).
   *
   * Every obstruction is gathered, never just the first (Round-4 T07, Round-5 U05): a moved
   * branch or HEAD is an *incomplete* scan (`complete: false`) — the checkout is no longer
   * the one this run moved, so the caller may not print a hand-run `checkout`/`reset` recipe
   * on the strength of it — yet the incoming-path probe still runs from where HEAD is now, so
   * the colliding paths it can see are named alongside the branch/HEAD problem instead of
   * being replaced by it.
   */
  const rollbackObstruction = async (state: { head: string; branch: string | null }): Promise<IncomingObstruction | undefined> => {
    const expectedBranch = moveDetached ? null : previousBranch
    /** Every reason the rollback cannot move Git, in reporting order. */
    const reasons: string[] = []
    /** Every colliding path of every reason, de-duplicated, in the order they were found. */
    const paths: string[] = []
    /** Whether the scan examined the checkout this run itself left behind. */
    let complete = true
    if (state.branch !== expectedBranch) {
      complete = false
      reasons.push(`the checkout moved to ${state.branch === null ? 'a detached HEAD' : `branch ${state.branch}`} instead of ${expectedBranch === null ? 'the detached checkout the update moved to' : `branch ${expectedBranch}`}`)
    }
    if (movedTo.length > 0 && state.head !== movedTo && state.head !== previousHead) {
      complete = false
      reasons.push(`HEAD is now at ${state.head.length > 0 ? state.head.slice(0, 12) : 'an unknown commit'} instead of ${movedTo.slice(0, 12)}`)
    }
    // `--untracked-files=no`: an untracked file that no rollback path lands on is not a
    // change the rollback could discard — the paths it does land on are checked below.
    const status = await plainRunner('git', ['status', '--porcelain', '--untracked-files=no'], { cwd: packageRoot, env, timeoutMs: 30_000 })
    if (!status.ok) {
      complete = false
      reasons.push(`git status failed: ${describeFailure(status)}`)
    } else {
      const changes = status.stdout.split('\n').map(line => line.trim()).filter(line => line.length > 0)
      if (changes.length > 0) {
        const shown = changes.slice(0, 5).join(', ')
        const more = changes.length > 5 ? `, +${changes.length - 5} more` : ''
        reasons.push(`the checkout has changes made after the fast-forward (${shown}${more})`)
        // The exact paths, so the recovery guidance can name them instead of a stash recipe.
        for (const change of changes) paths.push(change.replace(/^[A-Za-z?!]{1,2}\s+/, '').trim())
      }
    }
    // Untracked or ignored content at a path the rollback itself writes: git does not report
    // it in the status above, and an unprotected checkout would overwrite an ignored file or an
    // untracked directory there silently (re-audit H06). Probed from wherever HEAD is now, so
    // a moved branch or HEAD (Round-5 U05) still enumerates the collisions the rollback would
    // hit rather than leaving the guidance without them.
    const incoming = await incomingPathsObstruction(
      packageRoot, env, plainRunner, state.head.length > 0 ? state.head : previousHead, previousHead, 'the rollback',
    )
    if (incoming !== undefined) {
      if (incoming.complete === false) complete = false
      reasons.push(incoming.message)
      for (const path of incoming.paths) {
        if (!paths.includes(path)) paths.push(path)
      }
    }
    if (reasons.length === 0) return undefined
    return { message: reasons.join('; '), paths, complete }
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
   * Whether the forward dependency install ever ran an install command. Until it does,
   * `node_modules` still matches whatever the checkout had before the move.
   */
  let depsTouched = false
  /**
   * Runner for the forward install: records the moment a real install command starts, so a
   * rollback can tell "never touched node_modules" from "installed half-way".
   */
  const installRunner: UpdateRunner = (cmd, args, opts) => {
    if ((cmd === 'pnpm' || cmd === 'npm') && args[0] === 'install') depsTouched = true
    return runner(cmd, args, opts)
  }
  /**
   * Whether the pre-update `dist/` backup has to survive this run for a manual recovery
   * (Round-5 U19). Set only when putting the backup back failed: the copy is then the one
   * remaining place the working build exists, so the `finally` must not delete it.
   */
  let retainDistBackup = false
  /**
   * Whether the rollback must put the pre-update `dist/` back before it reports (Round-5 U19).
   *
   * Both `dst` and `dsh-tui` run from `dist/cli.js`, so a rollback that stops before it can
   * rebuild — and whose failed forward build already ran `npm run clean` and removed `dist/`
   * — would leave nothing executable to run the `dst update --rollback <sha>` it advises.
   * The build is restored whenever the forward build started (its output is the incoming
   * commit's, not a working install for the tree being rolled back) or `dist/` is gone.
   * Returns a guidance suffix naming the outcome, or `''` when nothing had to be restored.
   */
  const restoreDistForGuidance = (): string => {
    if (backupDir === undefined) return ''
    if (!buildStarted && existsSync(join(packageRoot, 'dist'))) return ''
    if (restoreDistBackup(packageRoot, backupDir)) return ' Restored the previous dist/ so dst stays runnable.'
    retainDistBackup = true
    return ` The previous dist/ could not be restored; the backup is at ${shellQuote(backupDir)}.`
  }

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
      restoreDistForGuidance()
      reportRollback(label)
      return code
    }
    // Nothing moved and the build never started: the failed step was the move itself (a
    // refused merge/checkout) or an install on a no-op fast-forward, and `dist/` is still
    // the pre-update build. There is nothing to restore in git and no reason to run a full
    // clean+rebuild — the checkout was already at the right commit.
    if (!movedHead && !branchChanged && !buildStarted && existsSync(join(packageRoot, 'dist'))) {
      reportRollback(`${label}; the checkout was already at ${restoreLabel}`)
      return code
    }
    // The clean check that let the update start says nothing about what changed while it ran:
    // a tracked file edited (or a commit made) during the install would be discarded by the
    // rollback's checkout and ref update below, and untracked or ignored content at a path
    // the rollback writes would be overwritten. When the checkout is no longer where the
    // move left it, the rollback stops with the user's work intact instead of resetting it.
    const obstruction = await rollbackObstruction(state)
    if (obstruction !== undefined) {
      // Round-3 R08: no `git stash --include-untracked` / `git reset --hard` / `git stash pop`
      // recipe — it misses ignored files, discards commits on the branch tip, and a `stash pop`
      // can pick up a stash this update never created. Every colliding path and both
      // revisions are printed instead.
      //
      // Round-4 T07: while ANY collision remains — or the scan could not check every
      // incoming path — no manual checkout/ref-update recipe is printed at all. Moving
      // Git by hand after clearing only the first named path overwrote the rest, so the
      // advice points at `dst update --rollback <commit>` instead: the guarded retry that
      // re-runs this very collision scan immediately before Git moves.
      const collisions = obstruction.paths.length > 0
      const incomplete = obstruction.complete === false
      const colliding = collisions
        ? ` Move or back up ${collidingPathsLabel(obstruction.paths)} before retrying.`
        : incomplete
          ? ' The collision scan could not check every incoming path, so nothing was moved.'
          : ''
      // Both revisions are always printed when the checkout is no longer where the rollback
      // expects it, and a branch switch is named for what it is: the rollback was heading for
      // `expectedBranch` / a detached checkout of the previous commit (Round-5 U05).
      const expectedBranch = moveDetached ? null : previousBranch
      const branchMoved = state.branch !== expectedBranch
      const intended = expectedBranch === null ? `a detached checkout of ${restoreLabel}` : `branch ${expectedBranch}`
      const tipNote = state.head.length > 0 ? ` keep the moved tip with git branch before-rollback ${state.head.slice(0, 12)}.` : ''
      const revisions = movedHead || branchMoved
        ? ` HEAD is at ${describeHead(state)} and the previous commit is ${restoreLabel}${branchMoved ? ` (the rollback restores ${intended})` : ''};${tipNote}`
        : ''
      // Live tip after the failure (v0.6.5 N09): a `git update-ref` recipe is only ever
      // CAS-guarded against it, and a branch that diverged gets no `update-ref` at all.
      const liveTip = await readLiveBranchTip()
      // A checkout left detached while restoring `previousBranch` gets the explicit
      // `--branch` (and `--expected-tip` when the tip differs) retry (v0.6.6 A09).
      const guardedRetry = rollbackRetryCommand(previousHead, previousBranch, state.branch, liveTip)
      const detachedNote = previousBranch !== null && state.branch === null
        ? liveTip !== undefined && liveTip.length > 0
          ? ` HEAD is currently detached while refs/heads/${previousBranch} is at ${liveTip.slice(0, 12)}.`
          : ` HEAD is currently detached while refs/heads/${previousBranch} could not be read.`
        : ''
      const expectedTipForRollback = branchMovedByUpdate && state.branch === previousBranch && state.head.length > 0
        ? state.head
        : undefined
      const divergedTip = previousBranch !== null && liveTip !== undefined && liveTip.length > 0
        && liveTip !== previousHead && liveTip !== expectedTipForRollback
      const advice = collisions || incomplete
        ? ` Retry the rollback with: ${guardedRetry} (it repeats this collision check immediately before moving Git).`
        : divergedTip
          ? ` Reconcile branch ${previousBranch} (at ${(liveTip ?? '').slice(0, 12)}) against ${restoreLabel} before rolling back (inspect with git log, preserve the moved tip with git branch before-rollback ${(liveTip ?? '').slice(0, 12)}), then retry: ${guardedRetry}`
          : ` Roll back by hand with: ${manualRollbackCommand(packageRoot, previousBranch, previousHead, liveTip)}`
      // Round-5 U19: the previous dist/ goes back BEFORE the guidance is printed — the
      // advised `dst update --rollback` itself runs from `dist/cli.js`, which the failed
      // forward build may already have removed.
      const distNote = restoreDistForGuidance()
      reportRollback(`${label}; rollback stopped before touching git: ${obstruction.message} — your changes were kept.${colliding}${revisions}${detachedNote}${advice}${distNote}`)
      return code
    }
    // A signal that landed after the move but before the forward install or build ever
    // touched `node_modules` or `dist/`: the git state is the only thing this run changed,
    // so putting it back is the whole rollback. Reinstalling and rebuilding would only redo
    // work the checkout already has for `previousHead` (a win over a slow rebuild).
    const restoreGitOnly = signal !== undefined && !depsTouched && !buildStarted
    // Dependency manifests changed with the move? Then node_modules built for the failed
    // target does not match previousHead and must be reinstalled before the rollback build.
    let manifestsChanged = false
    if (movedHead && !restoreGitOnly) {
      const changed = await plainRunner(
        'git',
        ['diff', '--name-only', previousHead, state.head, '--', ...DEPENDENCY_MANIFESTS],
        { cwd: packageRoot, env, timeoutMs: 30_000 },
      )
      manifestsChanged = changed.ok && changed.stdout.trim().length > 0
    }
    // Restore git state: back onto the branch the user was on (a detached checkout is undone
    // by that checkout; no other branch is ever touched), moving THAT branch to `previousHead`
    // with a compare-and-swap against the tip it holds now — a branch this run never moved
    // (or a no-op merge) is already at `previousHead` and its unpushed commits stay put.
    //
    // Every worktree write is a `git checkout --no-overwrite-ignore` (v0.6.4 H15): ignored
    // files have no `--keep` protection under `git reset --keep`, so git itself refuses if one
    // appeared after `rollbackObstruction`'s scan and both the file and HEAD stay as they were.
    let restored = true
    let gitFailure = ''
    const restoreMove = await rollbackWorktreeProtected({
      packageRoot,
      env,
      plainRunner,
      target: previousHead,
      branch: previousBranch,
      // A branch this run never moved (a detached tag update, v0.6.5 N08) must never be
      // written by the rollback: only a real fast-forward of `previousBranch` may reset it.
      allowBranchReset: branchMovedByUpdate,
      // On the user's own branch the rollback state's HEAD is that branch's tip: the CAS
      // moves it only if it is still the commit this run left behind.
      ...(previousBranch !== null && state.branch === previousBranch && state.head.length > 0
        ? { expectedBranchHead: state.head }
        : {}),
    })
    if (!restoreMove.ok) {
      restored = false
      gitFailure = restoreMove.failure
    }
    // Verify the restore really landed before claiming it: a checkout or ref update that
    // reported success but left HEAD elsewhere is a failed rollback, not a rollback.
    if (restored) {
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
      // Every interpolated value that can carry shell metacharacters is quoted: the package
      // root, the branch name (`;`, `$`, quotes and backticks are legal in git refs) and the
      // commit (already hex, quoted for symmetry). Round-3 R08: both revisions are printed and
      // the recipe resets with `--keep`, never `--hard` / `stash pop`, so the working tree and
      // the moved tip survive. Round-5 U19: the working `dist/` goes back before the advice so
      // the recovery command has an executable to run.
      const distNote = restoreDistForGuidance()
      // Report the LIVE post-failure state, never the stale pre-rollback `state` (v0.6.5
      // N09/N26), and read the branch tip fresh so any printed `git update-ref` is
      // CAS-guarded against what git holds right now — and omitted entirely when the branch
      // diverged from both the rollback target and the tip this update left.
      const liveState = await readCheckoutState()
      const liveTip = await readLiveBranchTip()
      const expectedTipForRollback = branchMovedByUpdate && state.branch === previousBranch && state.head.length > 0
        ? state.head
        : undefined
      const diverged = restoreMove.diverged === true
        || (previousBranch !== null && liveTip !== undefined && liveTip.length > 0
          && liveTip !== previousHead && liveTip !== expectedTipForRollback)
      const tipNote = liveTip !== undefined && liveTip.length > 0 && liveTip !== previousHead
        ? ` and refs/heads/${previousBranch} is at ${liveTip.slice(0, 12)}`
        : ''
      // A branch another worktree holds must be switched off there first: no `git update-ref`
      // or `git checkout <branch>` recipe may run against an occupied branch (v0.6.5 N10);
      // when occupancy could not be verified at all no Git recipe is printed either (v0.6.6
      // G14). A detached checkout left behind while restoring `previousBranch` gets the
      // explicit `--branch` / `--expected-tip` retry (v0.6.6 A09).
      const occupiedBy = restoreMove.branchOccupiedBy
      const retryCommand = rollbackRetryCommand(previousHead, previousBranch, liveState.branch, liveTip)
      const detachedNote = previousBranch !== null && liveState.branch === null
        ? liveTip !== undefined && liveTip.length > 0
          ? ` HEAD is currently detached while refs/heads/${previousBranch} is at ${liveTip.slice(0, 12)}.`
          : ` HEAD is currently detached while refs/heads/${previousBranch} could not be read.`
        : ''
      const preservedTipRaw = liveTip !== undefined && liveTip.length > 0 ? liveTip : liveState.head
      const preservedTip = preservedTipRaw.length > 0 ? preservedTipRaw.slice(0, 12) : 'an unknown commit'
      const guidance = previousBranch !== null && restoreMove.occupancyUnknown === true
        ? ` worktree occupancy for branch ${previousBranch} could not be verified (git worktree list failed) — check git worktree list first, then retry: ${retryCommand}`
        : occupiedBy !== undefined && previousBranch !== null
          ? ` branch ${previousBranch} is checked out in another worktree (${occupiedBy}) — switch or detach ${previousBranch} in that worktree first, then retry: ${retryCommand}`
          : diverged
            ? ` branch ${previousBranch} and HEAD must be reconciled before rolling back (inspect with git log, preserve the moved tip with git branch before-rollback ${preservedTip}), then retry: ${retryCommand}`
            : ` recover with: ${manualRollbackCommand(packageRoot, previousBranch, previousHead, liveTip)}`
      reportRollback(`${label}; rollback failed (${gitFailure}) — HEAD is at ${describeHead(liveState)}${tipNote} and the previous commit is ${restoreLabel};${detachedNote}${guidance}${distNote}`)
      return code
    }
    const moved = movedHead || branchChanged
    const atLabel = moved ? `rolled back to ${restoreLabel}` : `the checkout was already at ${restoreLabel}`
    if (restoreGitOnly) {
      // Nothing but git moved: `node_modules` and `dist/` were never touched, so there is
      // nothing to reinstall or rebuild.
      reportRollback(`${label}; ${atLabel}; dependencies and build untouched`)
      return code
    }
    /**
     * Put the pre-update `dist/` back for a broken rollback install, keeping the backup when
     * the copy itself failed so the one remaining working build is not deleted (Round-5 U19).
     */
    const restoreDistOrRetain = (): boolean => {
      if (restoreDistBackup(packageRoot, backupDir)) return true
      if (backupDir !== undefined && existsSync(join(backupDir, 'dist'))) retainDistBackup = true
      return false
    }
    if (manifestsChanged) {
      const reinstallError = await installDependencies(plainRunner, packageRoot, buildEnv, 'checkout')
      if (reinstallError !== undefined) {
        // The rollback reinstall failed, so node_modules may not match this commit while
        // `dist/` may already be gone: put the pre-update dist/ back when there is one, and
        // always name the missing dist and the exact recovery command.
        if (restoreDistOrRetain()) {
          reportRollback(`${label}; ${atLabel} but reinstalling dependencies failed (${reinstallError}) — restored the previous dist/; recover with: ${recovery}`)
        } else {
          reportRollback(`${label}; ${atLabel} but reinstalling dependencies failed (${reinstallError}) and dist/ is missing or unusable — recover with: ${recovery}`)
        }
        return code
      }
    }
    const rebuilt = await plainRunner('npm', ['run', 'build'], { cwd: packageRoot, env: buildEnv })
    if (rebuilt.ok && existsSync(join(packageRoot, 'dist'))) {
      reportRollback(`${label}; ${atLabel} and rebuilt`)
      return code
    }
    // The rollback build did not leave a usable `dist/`: put the pre-update backup back.
    const rebuildNote = rebuilt.ok ? 'the rebuild left no dist/' : `the rebuild failed (${describeFailure(rebuilt)})`
    if (restoreDistOrRetain()) {
      reportRollback(`${label}; ${atLabel}; ${rebuildNote} — restored the previous dist/`)
      return code
    }
    reportRollback(`${label}; ${atLabel} but the install is broken (dist/ is missing or unusable) — recover with: ${recovery}`)
    return code
  }

  try {
    // Fetch from the repository this run resolved (never a hardcoded `origin`: `--repo` and
    // DSH_TUI_UPDATE_REPO must be honoured) for the exact ref being installed.
    //
    // `--no-tags`: fetch only the requested ref. `--tags` would also fetch every tag on the
    // remote, and a local tag that diverged from a remote one makes git ABORT the whole
    // fetch ("would clobber existing tag") — an unrelated local tag must never break the
    // update. The target itself is named explicitly, so a tag target is still fetched (into
    // `FETCH_HEAD`, which is what the move below uses).
    const fetched = await runner('git', ['fetch', '--no-tags', '--', repoUrl, targetRef], { cwd: packageRoot, env })
    if (!fetched.ok) return failed(`git fetch ${targetRef} from ${displayRepoUrl(repoUrl)} failed: ${describeFailure(fetched)}`)

    // A signal that landed while the fetch ran means nothing has moved yet: stop here
    // instead of starting the move.
    if (signalNow() !== undefined) return await rollback('interrupted')

    // Round-3 R07: the forward move overwrites untracked and ignored working-tree files with
    // no complaint from git — an ignored file at a path the incoming release starts tracking
    // is replaced silently by both `merge --ff-only` and `checkout --detach`. The same
    // incoming-path probe the rollback runs guards the forward move: the paths the fetched
    // commit adds over the current one are checked against the working tree before any
    // revision moves, so an obstruction refuses the update with the file's bytes intact.
    const incomingObstruction = await incomingPathsObstruction(packageRoot, env, plainRunner, previousHead, 'FETCH_HEAD', 'the update')
    if (incomingObstruction !== undefined) {
      const colliding = incomingObstruction.paths.length > 0
        ? ` Move or back up ${collidingPathsLabel(incomingObstruction.paths)} before retrying.`
        : ''
      const incomplete = incomingObstruction.complete === false
        ? ' The collision scan could not check every incoming path, so nothing was moved.'
        : ''
      // The retry is `dst update` itself, which runs this same collision scan again before
      // any revision moves (Round-4 T07): nothing is left to clear the paths out of band.
      return failed(`${incomingObstruction.message} — ${previousHead.slice(0, 12)} was left where it was.${colliding}${incomplete} Re-run dst update to retry (it repeats this collision check before moving Git).`)
    }
    // `--no-overwrite-ignore` (Git 2.14+) makes git itself refuse an ignored collision rather
    // than overwrite it; the probe above is what refuses on an older git.
    const overwriteFlag = (await supportsNoOverwriteIgnore(plainRunner, packageRoot, env)) ? ['--no-overwrite-ignore'] : []
    // The exact commit the forward move is expected to land on, resolved BEFORE Git moves
    // (v0.6.6 G12). A concurrent user commit landing right after `git merge --ff-only` then
    // reads as an unexpected `HEAD` (`observedHead !== expectedForwardHead`): the rollback
    // compares against this expected commit (never the observed one), refuses, and preserves
    // the user's commit.
    const expectedForwardProbe = await plainRunner('git', ['rev-parse', '--verify', '--quiet', 'FETCH_HEAD^{commit}'], {
      cwd: packageRoot, env, timeoutMs: 30_000,
    })
    const expectedForwardHead = expectedForwardProbe.ok ? expectedForwardProbe.stdout.trim() : ''

    // Move to the target. Only a fast-forward of the branch the user is already on moves a
    // branch; every other target (a tag, another branch, a commit) is checked out detached
    // at the fetched commit, so no local branch is ever moved or later reset by this update.
    //
    // These are short LOCAL git operations, so they run on the non-abortable `plainRunner`:
    // aborting a merge or checkout half-way would leave a half-written working tree. They
    // finish cleanly, the interrupt check below notices the signal, and `rollback` puts the
    // checkout (and `dist/`) back exactly as git reports it.
    if (ctx.refExplicit === true) {
      const tagProbe = await plainRunner('git', ['rev-parse', '--verify', '--quiet', `refs/tags/${targetRef}`], { cwd: packageRoot, env, timeoutMs: 30_000 })
      if (tagProbe.ok && tagProbe.stdout.trim().length > 0) {
        const checkedOut = await plainRunner('git', ['checkout', '--detach', ...overwriteFlag, 'FETCH_HEAD'], { cwd: packageRoot, env })
        if (!checkedOut.ok) return await rollback(`git checkout --detach ${targetRef} failed: ${describeFailure(checkedOut)}`)
        moveDetached = true
      } else if (previousBranch !== null && targetRef === previousBranch) {
        const merged = await plainRunner('git', ['merge', '--ff-only', ...overwriteFlag, 'FETCH_HEAD'], { cwd: packageRoot, env })
        if (!merged.ok) return await rollback(`cannot fast-forward ${targetRef}: ${describeFailure(merged)}`)
      } else {
        const checkedOut = await plainRunner('git', ['checkout', '--detach', ...overwriteFlag, 'FETCH_HEAD'], { cwd: packageRoot, env })
        if (!checkedOut.ok) return await rollback(`git checkout --detach ${targetRef} failed: ${describeFailure(checkedOut)}`)
        moveDetached = true
      }
    } else {
      const merged = await plainRunner('git', ['merge', '--ff-only', ...overwriteFlag, 'FETCH_HEAD'], { cwd: packageRoot, env })
      if (!merged.ok) return await rollback(`cannot fast-forward main to ${targetRef}: ${describeFailure(merged)}`)
    }

    // Where HEAD ended up, through the non-abortable runner: a signal can land as the move
    // finishes, and whether HEAD actually moved decides whether anything must be rolled
    // back (`rollback` re-reads the state itself). The commit is kept so the rollback can
    // tell this run's own move from a commit the user made while the install ran.
    const movedHeadProbe = await plainRunner('git', ['rev-parse', 'HEAD'], { cwd: packageRoot, env, timeoutMs: 30_000 })
    const observedHead = movedHeadProbe.ok ? movedHeadProbe.stdout.trim() : ''
    // The expected forward commit when it could be resolved, the observed HEAD only as a
    // fallback for a git that could not answer `FETCH_HEAD^{commit}` (v0.6.6 G12).
    movedTo = expectedForwardHead.length > 0 ? expectedForwardHead : observedHead
    // Only a fast-forward that actually moved the branch the user was on makes the branch
    // the rollback's to reset (v0.6.5 N08, v0.6.6 G12): a detached tag checkout, a no-op
    // merge, or an `observedHead` that already differs from the expected forward commit (a
    // concurrent user commit landed right after the merge) leaves it false, so the user's
    // commit on that branch is never rewritten.
    const forwardConfirmed = expectedForwardHead.length > 0
      ? observedHead === expectedForwardHead
      : observedHead.length > 0
    branchMovedByUpdate = !moveDetached && previousBranch !== null && movedTo.length > 0 && movedTo !== previousHead && forwardConfirmed
    if (signalNow() !== undefined) return await rollback('interrupted')

    // From here HEAD (or the working tree) has changed: an install or build failure must roll
    // the checkout back. The rollback uses the plain runner: it has to finish even when a
    // signal interrupted the run.
    const installError = await installDependencies(installRunner, packageRoot, buildEnv, 'checkout')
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
    else out(`Updated dst (checkout): ${current} -> ${next}`)
    return 0
  } finally {
    // A backup whose restore failed is the only remaining copy of the working build: keep it
    // for the manual recovery its guidance names (Round-5 U19).
    if (!retainDistBackup) removeDistBackup(backupDir)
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
      out(`Updated dst: ${current} -> ${next}`)
      out('Restart any running dst session to use the new version.')
    }
    return 0
  } finally {
    // The temp clone (and its node_modules) never outlives the update, even on failure or
    // an interrupt. (SIGINT/SIGTERM handlers belong to `runUpdate`, which detaches them.)
    removeTempDir()
  }
}
