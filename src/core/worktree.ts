/**
 * Thin, zero-daemon git-worktree wrapper for `dst -w/--worktree [name]` and
 * `dst exec -w/--worktree [name]`, with optional `--worktree-ref <ref>` as the start point
 * of a newly created worktree.
 *
 * Worktrees live under `$XDG_STATE_HOME/dsh-tui/worktrees/<repoSlug>/<name>` on branch
 * `dst/<name>`. An existing registered worktree is reused; a branch or path collision is
 * a clear error rather than an overwrite. The wrapper never removes a worktree: edits and
 * commits made inside it survive after the session exits.
 *
 * Core module: no profile imports and no state outside git and the XDG state directory.
 */
import { execFile } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { mkdirSync, realpathSync, statSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import {
  BASE_NEUTRAL_CONFIG,
  checkRepoLocalGitFilters,
  cleanGitEnv,
  inspectGitRepoRoot,
  withGitCeilingForCwd,
  withNeutralConfig,
} from '../state/checkpoints.js'
import { stateDir } from '../state/paths.js'

/** Worktree names: 1–64 safe branch/path characters, no leading dot/dash and no `..`. */
export const WORKTREE_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/

const GIT_TIMEOUT_MS = 20_000
const GIT_MAX_BUFFER = 4 * 1024 * 1024
const GENERATE_ATTEMPTS = 5

/** A worktree input/creation failure the CLI reports as a clean usage error. */
export class WorktreeError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'WorktreeError'
  }
}

export interface WorktreeSelection {
  /** Explicit name, or undefined to generate a concise unique slug. */
  name?: string
  /** Base ref/start point for a newly created worktree (validated; ignored on reuse). */
  ref?: string
  /** Alias for {@link ref}: the start point for a newly created worktree. */
  startPoint?: string
}

export interface WorktreeInfo {
  path: string
  branch: string
  name: string
  repoRoot: string
  /** True when an existing registered worktree was reused instead of created. */
  reused: boolean
  /** Base ref the new branch started from (`HEAD` by default); absent when reused. */
  startPoint?: string
  /** Explicit base ref requested for a newly created worktree; absent when default/reused. */
  ref?: string
  /** Explicit base ref that was ignored because an existing worktree was reused. */
  ignoredRef?: string
}

export interface ResolveWorktreeOptions {
  env?: NodeJS.ProcessEnv
  signal?: AbortSignal
  /** Test seams for deterministic generated names. */
  now?: Date
  randomHex?: () => string
  timeoutMs?: number
}

/** Validate an explicit worktree name strictly (no trimming, no path traversal). */
export function validateWorktreeName(name: unknown): string {
  if (typeof name !== 'string' || name.length === 0) {
    throw new WorktreeError('worktree name must not be empty')
  }
  if (name.includes('..')) {
    throw new WorktreeError(`invalid worktree name ${JSON.stringify(name)}: ".." is not allowed`)
  }
  if (!WORKTREE_NAME_PATTERN.test(name)) {
    throw new WorktreeError(
      `invalid worktree name ${JSON.stringify(name)}: use 1-64 characters from A-Z a-z 0-9 . _ -, starting with a letter or digit, with no "/" or ".."`,
    )
  }
  return name
}

/**
 * Validate an explicit `--worktree-ref <ref>` before any `git` call: non-empty, no NUL or
 * other control characters, and no leading `-` (so a flag-like ref can never be parsed as
 * an option even before the `--` separator).
 */
export function validateWorktreeRef(ref: unknown): string {
  if (typeof ref !== 'string' || ref.length === 0) {
    throw new WorktreeError('worktree ref must not be empty')
  }
  if (ref.includes('\0')) {
    throw new WorktreeError(`invalid worktree ref ${JSON.stringify(ref)}: NUL byte is not allowed`)
  }
  if (/[\x00-\x1f\x7f]/.test(ref)) {
    throw new WorktreeError(`invalid worktree ref ${JSON.stringify(ref)}: control characters are not allowed`)
  }
  if (ref.trim().length === 0) {
    throw new WorktreeError('worktree ref must not be empty')
  }
  if (/\s/.test(ref)) {
    throw new WorktreeError(`invalid worktree ref ${JSON.stringify(ref)}: whitespace is not allowed`)
  }
  if (ref.startsWith('-')) {
    throw new WorktreeError(`invalid worktree ref ${JSON.stringify(ref)}: must not start with "-"`)
  }
  return ref
}

function two(n: number): string {
  return String(n).padStart(2, '0')
}

/**
 * Generate a concise unique worktree slug: `wt-<yyyymmdd-hhmmss>-<4hex>` (UTC timestamp
 * plus two random bytes). The timestamp is UTC so the name is stable across time zones.
 */
export function generateWorktreeName(now: Date = new Date(), hex?: string): string {
  const date = now instanceof Date && !Number.isNaN(now.getTime()) ? now : new Date()
  const stamp = `${date.getUTCFullYear()}${two(date.getUTCMonth() + 1)}${two(date.getUTCDate())}-${two(date.getUTCHours())}${two(date.getUTCMinutes())}${two(date.getUTCSeconds())}`
  const rawHex = hex === undefined ? randomBytes(2).toString('hex') : String(hex).toLowerCase()
  const suffix = /^[0-9a-f]{4}$/.test(rawHex) ? rawHex : randomBytes(2).toString('hex')
  return `wt-${stamp}-${suffix}`
}

/** Turn a repository root's basename into one safe state-directory path segment. */
export function worktreeRepoSlug(repoRoot: string): string {
  const raw = basename(resolve(repoRoot))
  const cleaned = raw
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/^[^A-Za-z0-9]+/, '')
    .replace(/[^A-Za-z0-9]+$/, '')
  return cleaned.length > 0 ? cleaned.slice(0, 64) : 'repo'
}

interface GitResult {
  ok: boolean
  code: number | null
  stdout: string
  stderr: string
  error?: string
  aborted?: boolean
  timedOut?: boolean
}

function gitEnv(cwd: string, env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return withNeutralConfig(withGitCeilingForCwd(cwd, cleanGitEnv({ env })), BASE_NEUTRAL_CONFIG)
}

function runGit(
  repoRoot: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv,
  options: { signal?: AbortSignal; timeoutMs: number },
): Promise<GitResult> {
  return new Promise(resolvePromise => {
    let timedOut = false
    let settled = false
    const finish = (result: GitResult): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolvePromise(result)
    }
    const child = execFile('git', ['-C', repoRoot, ...args], {
      cwd: repoRoot,
      env: gitEnv(repoRoot, env),
      encoding: 'utf8',
      timeout: options.timeoutMs,
      maxBuffer: GIT_MAX_BUFFER,
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    }, (error, stdout, stderr) => {
      if (error === null) {
        finish({ ok: true, code: 0, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') })
        return
      }
      const err = error as NodeJS.ErrnoException & { code?: number | string; killed?: boolean; signal?: string | null; stdout?: string; stderr?: string }
      const aborted = options.signal?.aborted === true || err.name === 'AbortError' || err.code === 'ABORT_ERR'
      const code = typeof err.code === 'number' ? err.code : null
      finish({
        ok: false,
        code,
        stdout: String(stdout ?? err.stdout ?? ''),
        stderr: String(stderr ?? err.stderr ?? ''),
        ...(aborted ? { aborted: true } : {}),
        ...(timedOut || err.killed === true ? { timedOut: true } : {}),
        error: error.message,
      })
    })
    const timer = setTimeout(() => {
      timedOut = true
      try { child.kill('SIGKILL') } catch { /* already exited */ }
    }, options.timeoutMs + 1000)
    const onAbort = (): void => {
      try { child.kill('SIGKILL') } catch { /* already exited */ }
      finish({ ok: false, code: null, stdout: '', stderr: '', aborted: true, error: 'aborted' })
    }
    if (options.signal !== undefined) {
      if (options.signal.aborted) onAbort()
      else options.signal.addEventListener('abort', onAbort, { once: true })
    }
    // Do not leave the abort listener behind once the child settles.
    const cleanup = (): void => {
      if (options.signal !== undefined) options.signal.removeEventListener('abort', onAbort)
    }
    child.once('close', cleanup)
    child.once('error', cleanup)
  })
}

const GIT_DETAIL_MAX_CHARS = 300

function gitDetail(result: GitResult): string {
  const source = (result.stderr || result.stdout || result.error || '').trim()
  const lines = source
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(line => line.length > 0)
  // `git worktree add` prints progress such as `Preparing worktree (new branch ...)` before
  // the actual failure. Drop that noise and surface error/fatal lines first so the real
  // cause is never truncated away behind a progress line.
  const meaningful = lines.filter(line => !/^Preparing worktree\b/i.test(line))
  const errors = meaningful.filter(line => /^(?:fatal|error):/i.test(line))
  const ordered = [...new Set([...errors, ...meaningful])]
  const chosen = ordered.length > 0 ? ordered : lines
  const detail = (chosen.length > 0 ? chosen : ['git failed']).join('; ')
  return detail.length > GIT_DETAIL_MAX_CHARS
    ? `${detail.slice(0, GIT_DETAIL_MAX_CHARS - 3)}...`
    : detail
}

function canonicalPath(path: string): string {
  try { return realpathSync(path) } catch { return resolve(path) }
}

interface RegisteredWorktree {
  path: string
  branch?: string
}

function parseWorktreeList(stdout: string): RegisteredWorktree[] {
  const entries: RegisteredWorktree[] = []
  let current: RegisteredWorktree | undefined
  const flush = (): void => {
    if (current !== undefined && current.path.length > 0) entries.push(current)
    current = undefined
  }
  for (const line of stdout.split('\n')) {
    if (line.startsWith('worktree ')) {
      flush()
      current = { path: line.slice('worktree '.length) }
      continue
    }
    if (current === undefined) continue
    if (line.startsWith('branch ')) {
      const ref = line.slice('branch '.length).trim()
      current.branch = ref.startsWith('refs/heads/') ? ref.slice('refs/heads/'.length) : ref
    } else if (line.trim().length === 0) {
      flush()
    }
  }
  flush()
  return entries
}

function inspectFs(path: string): { exists: boolean; directory: boolean } {
  try {
    const stat = statSync(path)
    return { exists: true, directory: stat.isDirectory() }
  } catch {
    return { exists: false, directory: false }
  }
}

interface AttemptResult {
  info?: WorktreeInfo
  collision?: string
}

async function tryResolveName(
  repoRoot: string,
  name: string,
  startPoint: string | undefined,
  env: NodeJS.ProcessEnv,
  options: { signal?: AbortSignal; timeoutMs: number },
): Promise<AttemptResult> {
  const branch = `dst/${name}`
  const slug = worktreeRepoSlug(repoRoot)
  const worktreePath = join(stateDir(env), 'worktrees', slug, name)

  const listed = await runGit(repoRoot, ['worktree', 'list', '--porcelain'], env, options)
  if (listed.aborted === true) throw new WorktreeError('worktree resolution aborted')
  if (!listed.ok) throw new WorktreeError(`cannot list worktrees in ${repoRoot}: ${gitDetail(listed)}`)

  const targetCanonical = canonicalPath(worktreePath)
  const registered = parseWorktreeList(listed.stdout).find(entry => canonicalPath(entry.path) === targetCanonical)
  const fsState = inspectFs(worktreePath)

  if (registered !== undefined) {
    if (!fsState.exists) {
      throw new WorktreeError(
        `worktree ${worktreePath} is registered with ${repoRoot} but the directory is missing; run "git worktree prune" or choose another name`,
      )
    }
    if (!fsState.directory) {
      throw new WorktreeError(`worktree path ${worktreePath} exists but is not a directory`)
    }
    return {
      info: {
        path: registered.path.length > 0 ? resolve(registered.path) : worktreePath,
        branch: registered.branch ?? branch,
        name,
        repoRoot,
        reused: true,
        ...(startPoint === undefined ? {} : { ignoredRef: startPoint }),
      },
    }
  }
  if (fsState.exists) {
    throw new WorktreeError(`worktree path ${worktreePath} already exists but is not registered with this repository; refusing to overwrite it`)
  }

  const branchRef = await runGit(repoRoot, ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`], env, options)
  if (branchRef.aborted === true) throw new WorktreeError('worktree resolution aborted')
  if (branchRef.ok) return { collision: `branch ${branch} already exists in ${repoRoot}` }
  if (branchRef.code !== 1) throw new WorktreeError(`cannot inspect branch ${branch} in ${repoRoot}: ${gitDetail(branchRef)}`)

  // Creating a worktree checks out HEAD, which can run a repo-local smudge/filter command.
  // Run the same allowlist guard checkpoints use before `git worktree add` can execute one;
  // reuse is exempt because it checks out nothing.
  const filterCheck = await checkRepoLocalGitFilters(repoRoot, env, {
    ...(options.signal === undefined ? {} : { signal: options.signal }),
  })
  if (!filterCheck.ok) {
    if (filterCheck.aborted === true) throw new WorktreeError('worktree creation aborted')
    throw new WorktreeError(filterCheck.error ?? 'untrusted repo-local git filter configured in .git/config')
  }

  try {
    mkdirSync(dirname(worktreePath), { recursive: true })
  } catch (error) {
    throw new WorktreeError(`cannot create worktree directory ${dirname(worktreePath)}: ${error instanceof Error ? error.message : String(error)}`)
  }
  // Place the validated start point after `--` so no ref (even `--foo`) can be parsed as an
  // option; defaults to the repository's HEAD when `--worktree-ref` was not given.
  const baseRef = startPoint ?? 'HEAD'
  const added = await runGit(repoRoot, ['worktree', 'add', '-b', branch, worktreePath, '--', baseRef], env, options)
  if (added.aborted === true) throw new WorktreeError('worktree creation aborted')
  if (!added.ok) {
    throw new WorktreeError(`git worktree add failed for ${worktreePath} (branch ${branch}): ${gitDetail(added)}`)
  }
  const afterState = inspectFs(worktreePath)
  if (!afterState.exists || !afterState.directory) {
    throw new WorktreeError(`git worktree add reported success but ${worktreePath} is missing`)
  }
  return {
    info: {
      path: worktreePath,
      branch,
      name,
      repoRoot,
      reused: false,
      startPoint: baseRef,
      ...(startPoint === undefined ? {} : { ref: startPoint }),
    },
  }
}

/**
 * Resolve (and create or reuse) the worktree for `baseCwd`.
 *
 * - Not inside a git work tree: {@link WorktreeError}.
 * - Explicit invalid name: {@link WorktreeError} before touching git.
 * - Explicit invalid `--worktree-ref` (`ref` / `startPoint`): {@link WorktreeError} before
 *   touching git; a flag-like ref, NUL, control character or blank ref is rejected.
 * - Existing registered worktree at the state path: reused (`reused: true`).
 * - Branch `dst/<name>` already exists without a registered worktree: clear error/hint.
 * - Repo-local git filters outside stock `git-lfs`: {@link WorktreeError} before checkout.
 * - Otherwise `git worktree add -b dst/<name> <path> -- <ref|HEAD>`; a requested ref only
 *   applies to creation and is reported as `ignoredRef` (never resetting the branch) on reuse.
 * - A generated name (no explicit name) retries up to five random slugs on collision.
 * - Never removes a worktree.
 */
export async function resolveWorktree(
  baseCwd: string,
  selection: WorktreeSelection = {},
  options: ResolveWorktreeOptions = {},
): Promise<WorktreeInfo> {
  const env = options.env ?? process.env
  const signal = options.signal
  const timeoutMs = options.timeoutMs !== undefined && options.timeoutMs > 0 ? options.timeoutMs : GIT_TIMEOUT_MS
  const explicitName = selection.name !== undefined
  if (explicitName) validateWorktreeName(selection.name)
  if (selection.ref !== undefined && selection.startPoint !== undefined && selection.ref !== selection.startPoint) {
    throw new WorktreeError('choose either ref or startPoint for the worktree base ref (they name the same start point)')
  }
  const requestedRef = selection.ref ?? selection.startPoint
  const startPoint = requestedRef === undefined ? undefined : validateWorktreeRef(requestedRef)

  const isAborted = (): boolean => signal?.aborted === true
  if (isAborted()) throw new WorktreeError('worktree resolution aborted')
  const inspected = await inspectGitRepoRoot(baseCwd, signal)
  if (inspected.kind === 'aborted' || isAborted()) throw new WorktreeError('worktree resolution aborted')
  if (inspected.kind === 'not-repo') {
    throw new WorktreeError(`${baseCwd} is not inside a git work tree; -w/--worktree needs a git repository`)
  }
  if (inspected.kind === 'error') throw new WorktreeError(`cannot inspect git repository at ${baseCwd}: ${inspected.error}`)
  const repoRoot = inspected.root

  if (explicitName) {
    const result = await tryResolveName(repoRoot, selection.name as string, startPoint, env, { ...(signal === undefined ? {} : { signal }), timeoutMs })
    if (result.info !== undefined) return result.info
    throw new WorktreeError(`${result.collision ?? `cannot create worktree ${selection.name}`}; choose another name or delete the branch`)
  }

  let lastCollision = 'generated worktree name collided'
  for (let attempt = 0; attempt < GENERATE_ATTEMPTS; attempt++) {
    const name = generateWorktreeName(options.now, attempt === 0 ? options.randomHex?.() : undefined)
    try {
      validateWorktreeName(name)
      const result = await tryResolveName(repoRoot, name, startPoint, env, { ...(signal === undefined ? {} : { signal }), timeoutMs })
      if (result.info !== undefined) {
        // A generated slug must be fresh: if its random path already names a registered
        // worktree, pick another slug rather than silently reusing it.
        if (!result.info.reused) return result.info
        lastCollision = `generated worktree ${name} already exists`
        continue
      }
      lastCollision = result.collision ?? lastCollision
    } catch (error) {
      // A generated-name collision must retry; a real git/fs failure is reported at once.
      if (!(error instanceof WorktreeError) || !/already exists|already registered/.test(error.message)) throw error
      lastCollision = error.message
    }
  }
  throw new WorktreeError(`could not generate a unique worktree name after ${GENERATE_ATTEMPTS} attempts (${lastCollision})`)
}
