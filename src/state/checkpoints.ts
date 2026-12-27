import { execFile, spawn, spawnSync } from 'node:child_process'
import { chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, rmdirSync, statSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'

// Per-turn rewind checkpoints.

// Directory mode for the checkpoint folder (owner only).
const DIR_MODE = 0o700
// File mode for a session's checkpoint store (tree ids and turn numbers are private).
const FILE_MODE = 0o600
// Store format version: a store above this is newer than this build and left untouched.
export const CHECKPOINT_STORE_VERSION = 2
// Checkpoints kept per session; older ones are dropped.
export const MAX_CHECKPOINTS_PER_SESSION = 50
const GIT_TIMEOUT_MS = 15_000
// Output cap for a `git ls-tree` path listing.
export const GIT_LISTING_MAX_BYTES = 256 * 1024 * 1024
const GIT_DEFAULT_MAX_BYTES = 16 * 1024 * 1024
const GIT_DETAIL_MAX_CHARS = 200
const ABORTED_CAPTURE = 'the capture was aborted before it finished'

function isAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true
}

// A directory in the form comparisons use: the real path when it exists, else resolved.
function canonicalRoot(value: string): string {
  const resolved = resolve(value)
  try {
    return realpathSync(resolved)
  } catch {
    return resolved
  }
}

function lstatOrUndefined(target: string) {
  try {
    return lstatSync(target)
  } catch {
    return undefined
  }
}

// One turn boundary: the tree the repository had when turn `turn` finished.
export interface TurnCheckpoint {
  sessionId: string
  turn: number
  seq?: number
  tree: string
  createdAt: number
  repoRoot?: string
  rewind?: RewindState
}

// The pre-rewind working tree recorded on a turn's checkpoint.
export interface RewindState {
  tree: string
  createdAt: number
  repoRoot?: string
}

// A capture that failed, recorded so `/rewind` can say why a turn has no checkpoint.
export interface CaptureFailure {
  turn: number
  error: string
  at: number
}

export interface CaptureInput {
  sessionId: string
  turn: number
  seq?: number
  cwd: string
  env?: NodeJS.ProcessEnv
  now?: () => number
  signal?: AbortSignal
}

export interface CheckpointResult {
  ok: boolean
  checkpoint?: TurnCheckpoint
  error?: string
  aborted?: boolean
  skipped?: boolean
}

// Why a turn has no checkpoint.
export type CheckpointMiss =
  | { reason: 'capture-failed'; error: string }
  | { reason: 'dropped-by-cap'; kept: number }
  | { reason: 'not-recorded' }

// `$XDG_STATE_HOME` when absolute and non-empty, else `$HOME/.local/state`.
function stateBase(env: NodeJS.ProcessEnv): string {
  const xdg = env.XDG_STATE_HOME
  if (typeof xdg === 'string' && xdg.length > 0 && isAbsolute(xdg)) return xdg
  const home = typeof env.HOME === 'string' && env.HOME.length > 0 ? env.HOME : homedir()
  return join(home, '.local', 'state')
}

// Directory holding every session's checkpoint store.
export function checkpointsDir(env: NodeJS.ProcessEnv = process.env): string {
  return join(stateBase(env), 'dsh-tui', 'checkpoints')
}

// One session's checkpoint store: `<state>/dsh-tui/checkpoints/<session>.json`.
export function checkpointsPath(sessionId: string, env: NodeJS.ProcessEnv = process.env): string {
  return join(checkpointsDir(env), `${sessionId.replace(/[^A-Za-z0-9._-]/g, '_')}.json`)
}

// The sidecar that remembers turns the cap dropped and captures that failed.
export function checkpointMetaPath(sessionId: string, env: NodeJS.ProcessEnv = process.env): string {
  const file = checkpointsPath(sessionId, env)
  return file.endsWith('.json') ? `${file.slice(0, -'.json'.length)}.meta.json` : `${file}.meta.json`
}

/** Outcome of removing one session's local checkpoint artifacts. */
export interface RemoveSessionCheckpointsResult {
  ok: boolean
  /** Number of checkpoint files (store + sidecar) actually removed. */
  removed: number
  error?: string
}

/**
 * Best-effort cleanup of one deleted session's local checkpoint store: release its
 * pinned git refs in every repository the stored entries name, then remove the checkpoint
 * store and its `.meta.json` sidecar. Missing files are fine; a filesystem failure is
 * returned rather than thrown so a confirmed session deletion can still report success.
 */
export function removeSessionCheckpoints(
  sessionId: string,
  env: NodeJS.ProcessEnv = process.env,
): RemoveSessionCheckpointsResult {
  if (typeof sessionId !== 'string' || sessionId.trim().length === 0) {
    return { ok: false, removed: 0, error: 'a session id is required' }
  }
  const id = sessionId.trim()
  memoryFailures.delete(id)
  const repos = new Set<string>()
  try {
    for (const entry of loadCheckpoints(id, env)) {
      if (typeof entry.repoRoot === 'string' && entry.repoRoot.length > 0) repos.add(entry.repoRoot)
    }
  } catch { /* unreadable store still gets removed */ }
  for (const repo of repos) {
    try { unpinSessionCheckpointTrees(repo, id, env) } catch { /* best effort */ }
  }
  let removed = 0
  try {
    for (const file of [checkpointsPath(id, env), checkpointMetaPath(id, env)]) {
      if (!existsSync(file)) continue
      rmSync(file, { force: true })
      removed += 1
    }
    return { ok: true, removed }
  } catch (error) {
    return { ok: false, removed, error: error instanceof Error ? error.message : String(error) }
  }
}

interface StoreMeta {
  droppedThrough?: number
  failures: CaptureFailure[]
}

function parseMeta(parsed: unknown): StoreMeta {
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return { failures: [] }
  const candidate = parsed as Record<string, unknown>
  const droppedThrough = typeof candidate.droppedThrough === 'number' && Number.isFinite(candidate.droppedThrough)
    ? Math.trunc(candidate.droppedThrough)
    : undefined
  const failures: CaptureFailure[] = []
  for (const raw of Array.isArray(candidate.failures) ? candidate.failures : []) {
    if (raw === null || typeof raw !== 'object') continue
    const entry = raw as Record<string, unknown>
    const turn = typeof entry.turn === 'number' && Number.isFinite(entry.turn) ? Math.trunc(entry.turn) : undefined
    const error = typeof entry.error === 'string' && entry.error.length > 0 ? entry.error : undefined
    if (turn === undefined || turn < 1 || error === undefined) continue
    const at = typeof entry.at === 'number' && Number.isFinite(entry.at) ? Math.trunc(entry.at) : 0
    failures.push({ turn, error, at })
  }
  failures.sort((left, right) => left.turn - right.turn)
  return { ...(droppedThrough === undefined ? {} : { droppedThrough }), failures }
}

// Read the sidecar; a missing or unreadable file says nothing (it is only a hint).
function readMeta(sessionId: string, env: NodeJS.ProcessEnv): StoreMeta {
  try {
    return parseMeta(JSON.parse(readFileSync(checkpointMetaPath(sessionId, env), 'utf8')))
  } catch {
    return { failures: [] }
  }
}

function sameMeta(left: StoreMeta, right: StoreMeta): boolean {
  if ((left.droppedThrough ?? 0) !== (right.droppedThrough ?? 0)) return false
  if (left.failures.length !== right.failures.length) return false
  return left.failures.every((entry, index) => {
    const other = right.failures[index]
    return other !== undefined && other.turn === entry.turn && other.error === entry.error && other.at === entry.at
  })
}

// Write the sidecar atomically, or remove it once it has nothing left to record.
function writeMeta(sessionId: string, env: NodeJS.ProcessEnv, meta: StoreMeta): void {
  const file = checkpointMetaPath(sessionId, env)
  try {
    if (meta.droppedThrough === undefined && meta.failures.length === 0) {
      rmSync(file, { force: true })
      return
    }
    mkdirSync(dirname(file), { recursive: true, mode: DIR_MODE })
    const payload: Record<string, unknown> = { version: 1 }
    if (meta.droppedThrough !== undefined) payload.droppedThrough = meta.droppedThrough
    if (meta.failures.length > 0) payload.failures = meta.failures
    writeAtomic(file, `${JSON.stringify(payload, null, 2)}\n`)
  } catch { /* a missing reason is better than a broken rewind */ }
}

// Captures that failed in this process, keyed by session then turn.
const memoryFailures = new Map<string, Map<number, CaptureFailure>>()

// Drop the in-memory capture-failure records (tests).
export function resetCaptureFailures(): void {
  memoryFailures.clear()
}

// Record that a turn's capture failed so a later `/rewind` can name the reason.
export function recordCaptureFailure(sessionId: string, turn: number, error: string, env: NodeJS.ProcessEnv = process.env, now: () => number = Date.now): void {
  if (typeof sessionId !== 'string' || sessionId.length === 0) return
  const at = Math.trunc(turn)
  if (!Number.isFinite(at) || at < 1) return
  const failure: CaptureFailure = { turn: at, error: error.length > 0 ? error : 'unknown error', at: now() }
  let perSession = memoryFailures.get(sessionId)
  if (perSession === undefined) { perSession = new Map(); memoryFailures.set(sessionId, perSession) }
  perSession.set(at, failure)
  try {
    const meta = readMeta(sessionId, env)
    const existing = meta.failures.find(entry => entry.turn === at)
    if (existing !== undefined && existing.error === failure.error) return
    const failures = meta.failures.filter(entry => entry.turn !== at)
    failures.push(failure)
    failures.sort((left, right) => left.turn - right.turn)
    writeMeta(sessionId, env, { ...meta, failures })
  } catch { /* the in-memory record still names it */ }
}

function forgetFailure(sessionId: string, turn: number): void {
  const perSession = memoryFailures.get(sessionId)
  if (perSession === undefined) return
  perSession.delete(turn)
  if (perSession.size === 0) memoryFailures.delete(sessionId)
}

function forgetFailuresAbove(sessionId: string, maxTurn: number): void {
  const perSession = memoryFailures.get(sessionId)
  if (perSession === undefined) return
  for (const turn of [...perSession.keys()]) if (turn > maxTurn) perSession.delete(turn)
  if (perSession.size === 0) memoryFailures.delete(sessionId)
}

// The recorded capture failure for a turn, from this process or the sidecar.
export function captureFailureFor(sessionId: string, turn: number, env: NodeJS.ProcessEnv = process.env): CaptureFailure | undefined {
  const at = Math.trunc(turn)
  if (!Number.isFinite(at)) return undefined
  return memoryFailures.get(sessionId)?.get(at) ?? readMeta(sessionId, env).failures.find(entry => entry.turn === at)
}

// Why a turn has no checkpoint (so `/rewind` can name the true reason).
export function checkpointMissReason(sessionId: string, turn: number, env: NodeJS.ProcessEnv = process.env): CheckpointMiss {
  const at = Math.trunc(turn)
  if (Number.isFinite(at)) {
    const failure = captureFailureFor(sessionId, at, env)
    if (failure !== undefined) return { reason: 'capture-failed', error: failure.error }
  }
  const meta = readMeta(sessionId, env)
  if (Number.isFinite(at) && meta.droppedThrough !== undefined && at <= meta.droppedThrough) {
    return { reason: 'dropped-by-cap', kept: MAX_CHECKPOINTS_PER_SESSION }
  }
  const entries = loadCheckpoints(sessionId, env)
  const oldest = entries[0]?.turn
  if (Number.isFinite(at) && entries.length >= MAX_CHECKPOINTS_PER_SESSION && oldest !== undefined && at < oldest) {
    return { reason: 'dropped-by-cap', kept: MAX_CHECKPOINTS_PER_SESSION }
  }
  return { reason: 'not-recorded' }
}

// Environment variables that would point `git` at a different repository, index or driver.
export const GIT_ENV_KEYS = [
  'GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR',
  'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_EXTERNAL_DIFF',
] as const

// Environment variable prefixes that inject git configuration (`GIT_CONFIG_PARAMETERS`, …).
export const GIT_ENV_PREFIXES = ['GIT_CONFIG'] as const

// One git configuration entry: a key and a value, kept apart (`GIT_CONFIG_COUNT`).
export interface GitConfigEntry {
  key: string
  value: string
}

// Config entries every neutralised git call carries: `core.fsmonitor=false`, `diff.external=`,
// `core.pager=cat`, `core.hooksPath=/dev/null`, and `core.sparseCheckout=false` so a
// repository with sparse-checkout enabled never makes private-index snapshot/restore
// commands skip or mis-handle out-of-cone files.
export const BASE_NEUTRAL_CONFIG: readonly GitConfigEntry[] = [
  { key: 'core.fsmonitor', value: 'false' },
  { key: 'diff.external', value: '' },
  { key: 'core.pager', value: 'cat' },
  { key: 'core.hooksPath', value: '/dev/null' },
  { key: 'core.sparseCheckout', value: 'false' },
]

export interface CleanGitEnvOptions {
  env?: NodeJS.ProcessEnv
  indexPath?: string
  terminalPrompt?: boolean
}

// A clean environment for a background `git` call: no inherited repository pointers
// (`GIT_DIR`, `GIT_WORK_TREE`, `GIT_INDEX_FILE`, …), no injected `GIT_CONFIG*` variables,
// replace refs and lazy fetches disabled, and a non-interactive terminal prompt.
export function cleanGitEnv(options: CleanGitEnvOptions = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...(options.env ?? process.env) }
  for (const key of GIT_ENV_KEYS) delete env[key]
  for (const key of Object.keys(env)) {
    if (GIT_ENV_PREFIXES.some(prefix => key.startsWith(prefix))) delete env[key]
  }
  env.GIT_NO_LAZY_FETCH = '1'
  env.GIT_NO_REPLACE_OBJECTS = '1'
  if (options.terminalPrompt !== false) env.GIT_TERMINAL_PROMPT = '0'
  if (options.indexPath !== undefined) env.GIT_INDEX_FILE = options.indexPath
  return env
}

/** Whether `ancestor` is a strict ancestor directory of `descendant` (both absolute). */
function isStrictAncestorPath(ancestor: string, descendant: string): boolean {
  const rel = relative(ancestor, descendant)
  return rel.length > 0 && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)
}

/**
 * A `GIT_CEILING_DIRECTORIES` value for `cwd` when the home directory is a strict ancestor
 * of it, or `undefined` when no ceiling is needed / the caller already configured one.
 *
 * An accidental `$HOME/.git` would otherwise hijack a non-git scratch directory (or a
 * multi-repo workspace) beneath `$HOME` into snapshotting/rewinding `$HOME` itself or showing
 * `$HOME`'s diff. A repository *inside* `$HOME` and launching directly in `$HOME` itself keep
 * working because Git stops only after checking the working directory itself.
 */
function gitCeilingForCwd(cwd: string): string | undefined {
  if (typeof cwd !== 'string' || cwd.length === 0) return undefined
  const rawHome = homedir()
  if (typeof rawHome !== 'string' || rawHome.length === 0) return undefined
  const rawHomeAbs = resolve(rawHome)
  const canonicalHome = canonicalRoot(rawHome)
  const homes = rawHomeAbs === canonicalHome ? [rawHomeAbs] : [rawHomeAbs, canonicalHome]
  const rawCwd = resolve(cwd)
  const canonicalCwd = canonicalRoot(cwd)
  const cwds = rawCwd === canonicalCwd ? [canonicalCwd] : [canonicalCwd, rawCwd]
  if (!homes.some(home => cwds.some(candidate => isStrictAncestorPath(home, candidate)))) return undefined
  return homes.join(':')
}

/**
 * Attach a home-directory `GIT_CEILING_DIRECTORIES` to `env` for a top-level `rev-parse`
 * issued from `cwd`, unless the caller already set `GIT_CEILING_DIRECTORIES` in
 * `process.env` (or in `env` itself).
 */
export function withGitCeilingForCwd(cwd: string, env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  if (process.env.GIT_CEILING_DIRECTORIES !== undefined) return env
  if (env.GIT_CEILING_DIRECTORIES !== undefined) return env
  const ceiling = gitCeilingForCwd(cwd)
  if (ceiling === undefined) return env
  return { ...env, GIT_CEILING_DIRECTORIES: ceiling }
}

// Carry `entries` through `GIT_CONFIG_COUNT`/`GIT_CONFIG_KEY_<n>`/`GIT_CONFIG_VALUE_<n>`.
export function withNeutralConfig(env: NodeJS.ProcessEnv, entries: readonly GitConfigEntry[]): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = { ...env }
  for (const key of Object.keys(out)) {
    if (key.startsWith('GIT_CONFIG')) delete out[key]
  }
  entries.forEach((entry, index) => {
    out[`GIT_CONFIG_KEY_${index}`] = entry.key
    out[`GIT_CONFIG_VALUE_${index}`] = entry.value
  })
  out.GIT_CONFIG_COUNT = String(entries.length)
  return out
}

// Options accepted for compatibility by {@link neutralGitEnv}.
export interface NeutralConfigOptions {
  signal?: AbortSignal
  timeoutMs?: number
  maxBuffer?: number
}

// The environment a neutralised git call runs with: the fixed {@link BASE_NEUTRAL_CONFIG}
// entries carried through `GIT_CONFIG_COUNT`, with no subprocess needed to read git config.
export async function neutralGitEnv(_cwd: string, env: NodeJS.ProcessEnv, _options: NeutralConfigOptions = {}): Promise<NodeJS.ProcessEnv> {
  return withNeutralConfig(env, BASE_NEUTRAL_CONFIG)
}

interface GitRunCode {
  ok: boolean
  code: number | null
  stdout: string
  stderr: string
  overflow?: boolean
  aborted?: boolean
  enoent?: boolean
}

interface GitRunOptions {
  maxBuffer?: number
  signal?: AbortSignal
}

// Run `git -C <cwd> …` asynchronously with the given (already neutralised) environment.
function gitRun(args: string[], cwd: string, env: NodeJS.ProcessEnv, options: GitRunOptions = {}): Promise<GitRunCode> {
  const maxBuffer = options.maxBuffer !== undefined && options.maxBuffer > 0 ? options.maxBuffer : GIT_DEFAULT_MAX_BYTES
  const signal = options.signal
  if (signal?.aborted === true) return Promise.resolve({ ok: false, code: null, stdout: '', stderr: ABORTED_CAPTURE, aborted: true })
  return new Promise((done) => {
    execFile('git', ['-C', cwd, ...args], { cwd, env, timeout: GIT_TIMEOUT_MS, maxBuffer, ...(signal === undefined ? {} : { signal }) }, (error, stdout, stderr) => {
      const out = String(stdout ?? '')
      const text = String(stderr ?? '')
      if (error === null) { done({ ok: true, code: 0, stdout: out, stderr: text }); return }
      const raw = (error as { code?: unknown; killed?: boolean }).code
      if (raw === 'AbortError' || raw === 'ABORT_ERR' || signal?.aborted === true) done({ ok: false, code: null, stdout: out, stderr: ABORTED_CAPTURE, aborted: true })
      else if (raw === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' || /maxBuffer/i.test(error.message)) done({ ok: false, code: null, stdout: out, stderr: text, overflow: true })
      else if (raw === 'ENOENT') done({ ok: false, code: null, stdout: out, stderr: text || error.message, enoent: true })
      else if (raw === 'ETIMEDOUT' || (error as { killed?: boolean }).killed === true) done({ ok: false, code: null, stdout: out, stderr: text || 'git timed out' })
      else done({ ok: false, code: typeof raw === 'number' ? raw : null, stdout: out, stderr: text || error.message })
    })
  })
}

// Async git call that pipes `input` to stdin: used for index-info, check-ignore and
// checkout-index so the TUI event loop is never blocked and `signal` can cancel the child.
function gitWithInput(args: string[], cwd: string, env: NodeJS.ProcessEnv, input: string, signal?: AbortSignal): Promise<GitRunCode> {
  if (signal?.aborted === true) return Promise.resolve({ ok: false, code: null, stdout: '', stderr: ABORTED_CAPTURE, aborted: true })
  const neutral = withNeutralConfig(env, BASE_NEUTRAL_CONFIG)
  return new Promise((done) => {
    let settled = false
    let overflow = false
    const stdout: Buffer[] = []
    const stderr: Buffer[] = []
    const finish = (value: GitRunCode): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      done(value)
    }
    const child = spawn('git', ['-C', cwd, ...args], { cwd, env: neutral, stdio: ['pipe', 'pipe', 'pipe'] })
    const onAbort = (): void => {
      try { child.kill('SIGKILL') } catch { /* already gone */ }
      finish({ ok: false, code: null, stdout: '', stderr: ABORTED_CAPTURE, aborted: true })
    }
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL') } catch { /* already gone */ }
      finish({ ok: false, code: null, stdout: Buffer.concat(stdout).toString('utf8'), stderr: 'git timed out' })
    }, GIT_TIMEOUT_MS)
    signal?.addEventListener('abort', onAbort, { once: true })
    let received = 0
    child.stdout.on('data', (chunk: Buffer) => {
      received += chunk.length
      if (received > GIT_DEFAULT_MAX_BYTES) {
        overflow = true
        try { child.kill('SIGKILL') } catch { /* already gone */ }
        return
      }
      stdout.push(chunk)
    })
    child.stderr.on('data', (chunk: Buffer) => { stderr.push(chunk) })
    child.on('error', (error: Error & { code?: unknown }) => {
      const out = Buffer.concat(stdout).toString('utf8')
      const text = Buffer.concat(stderr).toString('utf8')
      if (error.code === 'ENOENT') {
        finish({ ok: false, code: null, stdout: out, stderr: text || error.message, enoent: true })
        return
      }
      finish({ ok: false, code: typeof error.code === 'number' ? error.code : null, stdout: out, stderr: text || error.message })
    })
    child.on('close', (code) => {
      const out = Buffer.concat(stdout).toString('utf8')
      const text = Buffer.concat(stderr).toString('utf8')
      if (overflow) {
        finish({ ok: false, code: null, stdout: out, stderr: text, overflow: true })
        return
      }
      if (code === 0) {
        finish({ ok: true, code: 0, stdout: out, stderr: text })
        return
      }
      finish({ ok: false, code: typeof code === 'number' ? code : null, stdout: out, stderr: text })
    })
    // Git may exit before consuming stdin (an error, or nothing to match): ignore the EPIPE.
    child.stdin.on('error', () => { /* git closed stdin early */ })
    child.stdin.end(input)
  })
}

// Blocking git call (`spawnSync`) for the fast pin helpers, with a scrubbed environment so a
// parent `GIT_DIR`/`GIT_WORK_TREE` can never redirect the pin ref into another repository.
function gitSync(args: string[], cwd: string, env: NodeJS.ProcessEnv): GitRunCode {
  const result = spawnSync('git', ['-C', cwd, ...args], {
    cwd, env: withNeutralConfig(cleanGitEnv({ env }), BASE_NEUTRAL_CONFIG), timeout: GIT_TIMEOUT_MS,
    maxBuffer: GIT_DEFAULT_MAX_BYTES, encoding: 'utf8',
  })
  const stdout = String(result.stdout ?? '')
  const stderr = String(result.stderr ?? '')
  const error = result.error as (Error & { code?: unknown; killed?: boolean }) | undefined
  if (error !== undefined && error !== null) {
    if (error.code === 'ENOENT') return { ok: false, code: null, stdout, stderr: stderr || error.message, enoent: true }
    if (error.code === 'ETIMEDOUT' || error.killed === true) return { ok: false, code: null, stdout, stderr: stderr || 'git timed out' }
    return { ok: false, code: typeof error.code === 'number' ? error.code : null, stdout, stderr: gitDetail(stderr, error.message) }
  }
  if (result.status === 0) return { ok: true, code: 0, stdout, stderr }
  return { ok: false, code: typeof result.status === 'number' ? result.status : null, stdout, stderr: gitDetail(stderr, `git exited ${String(result.status ?? 'without a status')}`) }
}

// Run a git command with the neutral environment ({@link BASE_NEUTRAL_CONFIG}).
function gitChecked(args: string[], cwd: string, env: NodeJS.ProcessEnv, options: GitRunOptions = {}): Promise<GitRunCode> {
  return gitRun(args, cwd, withNeutralConfig(env, BASE_NEUTRAL_CONFIG), options)
}

// Stdout of a neutralised git command (trimmed), or `undefined` when it failed.
async function gitStdout(args: string[], cwd: string, env: NodeJS.ProcessEnv, signal?: AbortSignal): Promise<string | undefined> {
  const result = await gitChecked(args, cwd, env, signal === undefined ? {} : { signal })
  return result.ok ? result.stdout.trim() : undefined
}

// One git failure as a single readable line: first non-empty line, collapsed and capped.
export function gitDetail(text: string | undefined, fallback: string): string {
  for (const raw of String(text ?? '').split(/\r?\n/)) {
    const line = raw.replace(/\s+/g, ' ').trim()
    if (line.length === 0) continue
    return line.length > GIT_DETAIL_MAX_CHARS ? `${line.slice(0, GIT_DETAIL_MAX_CHARS - 1).trimEnd()}…` : line
  }
  return fallback
}

// One-line failure text for a git step: `label: <detail>`.
function gitStepError(label: string, result: GitRunCode, fallback = 'failed'): string {
  return `${label}: ${gitDetail(result.stderr, fallback)}`
}

export interface RepoLocalGitFilterCheck {
  ok: boolean
  error?: string
  aborted?: boolean
}

export interface RepoLocalGitFilterOptions extends GitRunOptions {
  /** Index file to inspect instead of the repository's own index (e.g. a seeded snapshot index). */
  indexPath?: string
  /** Maximum nested gitlink depth before failing closed (default 4). */
  maxDepth?: number
}

/** Maximum depth of checked-out `160000` gitlinks inspected for repo-local filters. */
export const MAX_GITLINK_FILTER_DEPTH = 4

/**
 * Exact stock git-lfs commands trusted in repo-local `filter.*` configuration, including
 * the `--skip-smudge` variants written by `git lfs install --local --skip-smudge`
 * (`smudge = git-lfs smudge --skip -- %f`, `process = git-lfs filter-process --skip`).
 */
const STOCK_GIT_LFS_FILTERS = new Map<string, readonly string[]>([
  ['clean', ['git-lfs clean -- %f']],
  ['smudge', ['git-lfs smudge -- %f', 'git-lfs smudge --skip -- %f']],
  ['process', ['git-lfs filter-process', 'git-lfs filter-process --skip']],
])

/** Whether a lowercase repo-local `lfs.*` config key can execute a command or extension. */
function isUnsafeLfsConfigKey(lowerKey: string): boolean {
  return lowerKey === 'lfs.standalonetransferagent'
    || lowerKey.endsWith('.standalonetransferagent')
    || lowerKey.startsWith('lfs.extension.')
    || lowerKey.startsWith('lfs.customtransfer.')
}

/**
 * Reject repo-local/worktree `filter.*` commands and unsafe `lfs.*` command keys in
 * `repoRoot` (including entries pulled in via `include.path`).
 */
async function checkRepoLocalFilterConfig(
  repoRoot: string,
  env: NodeJS.ProcessEnv,
  options: RepoLocalGitFilterOptions,
): Promise<RepoLocalGitFilterCheck> {
  // git config's key regex is POSIX ERE (which rejects `(?:...)`), so the capturing-group
  // alternation is the equivalent pattern; `\\.` is double-escaped so git receives `\.`.
  const listed = await gitRun(
    ['config', '--show-scope', '--includes', '--null', '--get-regexp', '^(filter|lfs)\\.'],
    repoRoot,
    cleanGitEnv({ env }),
    options,
  )
  if (listed.aborted === true || options.signal?.aborted === true) {
    return { ok: false, aborted: true, error: ABORTED_CAPTURE }
  }
  if (listed.code === 1) return { ok: true }
  if (!listed.ok) {
    const detail = gitDetail(listed.stderr, listed.code === null ? 'git config failed' : `git config exited ${listed.code}`)
    return { ok: false, error: `could not inspect repo-local git filters: ${detail}` }
  }
  // `--show-scope --null` emits NUL-delimited pairs `scope\0key\nvalue\0`.
  const records = listed.stdout.split('\0')
  for (let index = 0; index + 1 < records.length; index += 2) {
    const scope = records[index] ?? ''
    const entry = records[index + 1] ?? ''
    if (scope.length === 0) continue
    if (scope !== 'local' && scope !== 'worktree' && scope !== 'global' && scope !== 'system' && scope !== 'command') {
      return { ok: false, error: 'could not inspect repo-local git filters: unexpected git config scope' }
    }
    if (scope !== 'local' && scope !== 'worktree') continue
    const newline = entry.indexOf('\n')
    const key = newline === -1 ? entry : entry.slice(0, newline)
    const value = newline === -1 ? '' : entry.slice(newline + 1)
    const lowerKey = key.toLowerCase()
    if (lowerKey.startsWith('filter.')) {
      const variable = key.slice(key.lastIndexOf('.') + 1).toLowerCase()
      // `required` is boolean metadata and never executes; exact stock git-lfs commands
      // (including the `--skip-smudge` variants) are safe.
      if (variable === 'required') continue
      if (STOCK_GIT_LFS_FILTERS.get(variable)?.includes(value.trim()) === true) continue
      return { ok: false, error: `untrusted repo-local git filter (${key}) configured in .git/config` }
    }
    if (lowerKey.startsWith('lfs.')) {
      if (isUnsafeLfsConfigKey(lowerKey)) {
        return { ok: false, error: `untrusted repo-local git filter (${key}) configured in .git/config` }
      }
      // Benign LFS settings (`lfs.url`, `lfs.fetchinclude`, `lfs.locksverify`, …) never execute.
      continue
    }
    return { ok: false, error: `unexpected repo-local git config key (${key})` }
  }
  return { ok: true }
}

/**
 * Recursively reject repo-local/worktree `filter.*` and unsafe `lfs.*` keys in the root
 * repository, then in every checked-out `160000` gitlink it records in its index (bounded by
 * `maxDepth`, fail-closed when the depth is exceeded). An uninitialized gitlink (no `.git`
 * entry) is skipped so git never walks up to the parent repository.
 */
async function checkRepoAndGitlinkFilters(
  currentRoot: string,
  env: NodeJS.ProcessEnv,
  options: RepoLocalGitFilterOptions,
  depth: number,
  prefix: string,
): Promise<RepoLocalGitFilterCheck> {
  const configCheck = await checkRepoLocalFilterConfig(currentRoot, env, options)
  if (!configCheck.ok) return configCheck
  const maxDepth = options.maxDepth ?? MAX_GITLINK_FILTER_DEPTH
  const listingOptions: GitRunOptions = {
    maxBuffer: GIT_LISTING_MAX_BYTES,
    ...(options.signal === undefined ? {} : { signal: options.signal }),
  }
  const listEnv = cleanGitEnv({
    env,
    ...(options.indexPath === undefined ? {} : { indexPath: options.indexPath }),
  })
  const listed = await gitChecked(['ls-files', '-s', '-z'], currentRoot, listEnv, listingOptions)
  if (listed.aborted === true || options.signal?.aborted === true) {
    return { ok: false, aborted: true, error: ABORTED_CAPTURE }
  }
  if (!listed.ok) {
    const detail = listed.overflow === true
      ? 'git ls-files output exceeded the listing limit'
      : gitDetail(listed.stderr, listed.code === null ? 'git ls-files failed' : `git ls-files exited ${listed.code}`)
    return { ok: false, error: `could not inspect nested gitlink filters: ${detail}` }
  }
  const gitlinks: string[] = []
  const seen = new Set<string>()
  for (const entry of listed.stdout.split('\0')) {
    if (entry.length === 0) continue
    const tab = entry.indexOf('\t')
    if (tab === -1) continue
    const meta = entry.slice(0, tab)
    if (!meta.startsWith('160000 ')) continue
    const rel = entry.slice(tab + 1)
    if (rel.length === 0 || seen.has(rel)) continue
    seen.add(rel)
    gitlinks.push(rel)
  }
  for (const rel of gitlinks) {
    if (isAborted(options.signal)) return { ok: false, aborted: true, error: ABORTED_CAPTURE }
    const childRoot = join(currentRoot, rel)
    if (lstatOrUndefined(join(childRoot, '.git')) === undefined) continue
    const shown = prefix.length === 0 ? rel : `${prefix}/${rel}`
    if (depth >= maxDepth) {
      return { ok: false, error: `refusing git operation: nested submodule depth exceeded limit at ${shown}` }
    }
    // Recurse with the nested repository's own index: never pass the outer `indexPath` in.
    const nested = await checkRepoAndGitlinkFilters(
      childRoot,
      env,
      { ...(options.signal === undefined ? {} : { signal: options.signal }), maxDepth },
      depth + 1,
      shown,
    )
    if (!nested.ok) return nested
  }
  return { ok: true }
}

/**
 * Reject repo-local `filter.*` commands outside stock `git-lfs` before git can run them.
 *
 * Runs `git config --show-scope --includes --null --get-regexp '^(filter|lfs)\.'` in
 * `repoRoot` with a scrubbed environment. Exit 1 (no matching entries) is the fast path. Exit
 * 0 inspects only `local` and `worktree` scope (which also covers `include.path` pulled in
 * from `.git/config`); `global`/`system` entries (where `git lfs install` writes) are
 * trusted. Local/worktree `filter.<name>.required` and exact stock `git-lfs` commands are
 * allowed; `lfs.extension.*`, `lfs.customtransfer.*` and `*.standalonetransferagent` are
 * refused while benign `lfs.*` settings stay allowed. Every other local/worktree entry
 * fails closed naming its key, as does any git config failure other than exit 1.
 *
 * Checked-out `160000` gitlinks recorded in the index are inspected recursively (using
 * `options.indexPath` for the root listing when provided, and each nested repository's own
 * index below it), bounded by `options.maxDepth` (default
 * {@link MAX_GITLINK_FILTER_DEPTH}); exceeding the depth fails closed. A `git ls-files`
 * failure or overflow also fails closed.
 */
export async function checkRepoLocalGitFilters(
  repoRoot: string,
  env: NodeJS.ProcessEnv = process.env,
  options: RepoLocalGitFilterOptions = {},
): Promise<RepoLocalGitFilterCheck> {
  return await checkRepoAndGitlinkFilters(repoRoot, env, options, 0, '')
}

function isTreeId(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{40,64}$/.test(value)
}

// Whether `cwd` is inside a git work tree.
export async function isGitWorkTree(cwd: string, signal?: AbortSignal): Promise<boolean> {
  if (typeof cwd !== 'string' || cwd.length === 0) return false
  const env = withGitCeilingForCwd(cwd, cleanGitEnv())
  return (await gitStdout(['rev-parse', '--is-inside-work-tree'], cwd, env, signal)) === 'true'
}

// What `git rev-parse --show-toplevel` actually said about a directory.
export type GitRepoInspection =
  | { kind: 'repo'; root: string }
  | { kind: 'not-repo' }
  | { kind: 'aborted' }
  | { kind: 'error'; error: string }

// Git's own wording when a directory really holds no work tree.
const NOT_A_REPO_MESSAGES = [/not a git repository/i, /must be run in a work tree/i, /bare repository/i]

// Classify `cwd` for a snapshot or restore: a work tree with its root, a directory that is not one
// (or a plain `rev-parse` failure), an aborted probe, or a real git error.
export async function inspectGitRepoRoot(cwd: string, signal?: AbortSignal): Promise<GitRepoInspection> {
  if (typeof cwd !== 'string' || cwd.length === 0) return { kind: 'not-repo' }
  const env = withGitCeilingForCwd(cwd, cleanGitEnv())
  const result = await gitChecked(['rev-parse', '--show-toplevel'], cwd, env, signal === undefined ? {} : { signal })
  if (result.aborted === true || isAborted(signal)) return { kind: 'aborted' }
  if (result.ok) {
    const root = result.stdout.trim()
    return root.length > 0 ? { kind: 'repo', root: resolve(root) } : { kind: 'error', error: 'git rev-parse --show-toplevel: returned no repository root' }
  }
  if (result.enoent === true) return { kind: 'not-repo' }
  if (result.code === 128 && NOT_A_REPO_MESSAGES.some(pattern => pattern.test(result.stderr))) return { kind: 'not-repo' }
  return { kind: 'error', error: gitStepError('git rev-parse --show-toplevel', result) }
}

// The repository root of `cwd`, or `undefined` when it is not in a git work tree.
export async function gitRepoRoot(cwd: string, signal?: AbortSignal): Promise<string | undefined> {
  const inspected = await inspectGitRepoRoot(cwd, signal)
  return inspected.kind === 'repo' ? inspected.root : undefined
}

// Why a checkpoint's recorded work tree cannot be restored into the directory being rewound.
export type CheckpointRepoRootReason = 'missing' | 'not-repo' | 'mismatch'

export interface CheckpointRepoRootCheck {
  ok: boolean
  repoRoot?: string
  reason?: CheckpointRepoRootReason
  error?: string
}

// Whether a checkpoint's recorded work tree is the work tree a restore would run in (worktrees share
// the same commit store but have distinct roots, so the canonical root must match exactly).
export async function verifyCheckpointRepoRoot(cwd: string, checkpointRepoRoot: string | undefined): Promise<CheckpointRepoRootCheck> {
  if (typeof checkpointRepoRoot !== 'string' || checkpointRepoRoot.length === 0) {
    return { ok: false, reason: 'missing', error: 'the checkpoint records no worktree root (older store format)' }
  }
  const root = await gitRepoRoot(cwd)
  if (root === undefined) return { ok: false, reason: 'not-repo', error: `${cwd} is not a git work tree` }
  const expected = canonicalRoot(checkpointRepoRoot)
  const actual = canonicalRoot(root)
  if (expected !== actual) return { ok: false, reason: 'mismatch', error: `checkpoint belongs to worktree ${expected}, not ${actual}` }
  return { ok: true, repoRoot: expected }
}

export interface SnapshotResult {
  ok: boolean
  tree?: string
  repoRoot?: string
  error?: string
  aborted?: boolean
  notGitWorkTree?: boolean
}

export interface SnapshotOptions {
  signal?: AbortSignal
}

function abortedSnapshot(): SnapshotResult {
  return { ok: false, aborted: true, error: ABORTED_CAPTURE }
}

function snapshotFailure(cwd: string, snapshot: SnapshotResult): string {
  const detail = snapshot.error ?? 'the snapshot failed'
  return detail.endsWith('is not a git work tree') ? `${cwd} is not a git work tree: no snapshot taken` : detail
}

// Re-enter the temporary index's entries without any stat cache (`ls-files -s -z` piped into
// `update-index -z --index-info`), so tracked files matching `.gitignore` still reach the
// snapshot while git has to re-hash their working-tree content.
async function clearStatCache(root: string, env: NodeJS.ProcessEnv, signal?: AbortSignal): Promise<void> {
  const listed = await gitChecked(['ls-files', '-s', '-z'], root, env, signal === undefined ? {} : { signal })
  if (!listed.ok || listed.stdout.length === 0) return
  await gitWithInput(['update-index', '-z', '--index-info'], root, env, listed.stdout, signal)
}

// Seed the temporary index from the repository's own index (so tracked files matching `.gitignore`
// still reach the snapshot), falling back to `read-tree HEAD` when no index exists.
async function seedTemporaryIndex(root: string, indexPath: string, env: NodeJS.ProcessEnv, signal?: AbortSignal): Promise<void> {
  const gitPath = await gitStdout(['rev-parse', '--git-path', 'index'], root, cleanGitEnv(), signal)
  const repoIndex = gitPath === undefined ? undefined : resolve(root, gitPath.trim())
  if (repoIndex !== undefined && existsSync(repoIndex)) {
    try {
      copyFileSync(repoIndex, indexPath)
      await clearStatCache(root, env, signal)
      return
    } catch { /* fall back to HEAD below */ }
  }
  // `read-tree HEAD` fails on an unborn branch (nothing to seed), which is fine.
  await gitChecked(['read-tree', 'HEAD'], root, env, signal === undefined ? {} : { signal })
}

/**
 * Untracked nested git repositories under `root` whose HEAD is unborn (no valid commit), so
 * `git add -A` exits 128 with `does not have a commit checked out`. Only invoked on that
 * failure path: the happy path pays no extra tree walk.
 */
async function unbornNestedRepoPaths(root: string, addFailure: GitRunCode, signal?: AbortSignal): Promise<string[]> {
  const runOptions = signal === undefined ? {} : { signal }
  const candidates = new Set<string>()
  const addCandidate = (raw: string | undefined): void => {
    if (raw === undefined) return
    const rel = raw.replace(/\\/g, '/').replace(/\/+$/, '')
    if (rel.length === 0 || rel.startsWith('/') || rel.split('/').includes('..')) return
    candidates.add(rel)
  }
  // Paths named in the add failure itself (the most precise answer, even when a whole
  // untracked parent directory would hide the nested repo in `git status`).
  for (const match of addFailure.stderr.matchAll(/'([^'\n]+)' does not have a commit checked out/g)) {
    addCandidate(match[1])
  }
  for (const match of addFailure.stderr.matchAll(/unable to index file '([^'\n]+)'/g)) {
    addCandidate(match[1])
  }
  // Untracked directories from status cover any failure wording that does not name paths.
  const status = await gitChecked(
    ['status', '--porcelain=v1', '-z', '--untracked-files=normal'],
    root,
    cleanGitEnv(),
    runOptions,
  )
  if (status.ok) {
    for (const entry of status.stdout.split('\0')) {
      if (entry.length < 4 || entry.slice(0, 2) !== '??') continue
      const rawPath = entry.slice(3)
      if (rawPath.endsWith('/')) addCandidate(rawPath)
    }
  }
  const out: string[] = []
  for (const rel of [...candidates].sort()) {
    const absolute = join(root, rel)
    if (lstatOrUndefined(join(absolute, '.git')) === undefined) continue
    const head = await gitChecked(['rev-parse', '--verify', '--quiet', 'HEAD'], absolute, cleanGitEnv(), runOptions)
    if (!head.ok) out.push(rel)
  }
  return out
}

// Snapshot the working tree at `cwd`: `git add -A` + `git write-tree` through a temporary index,
// leaving the user's own `.git/index` untouched.
export async function snapshotWorkingTree(cwd: string, options: SnapshotOptions = {}): Promise<SnapshotResult> {
  if (typeof cwd !== 'string' || cwd.length === 0) return { ok: false, error: 'cwd must not be empty' }
  const signal = options.signal
  if (isAborted(signal)) return abortedSnapshot()
  const inspected = await inspectGitRepoRoot(cwd, signal)
  if (inspected.kind === 'aborted' || isAborted(signal)) return abortedSnapshot()
  if (inspected.kind === 'not-repo') return { ok: false, notGitWorkTree: true, error: `${cwd} is not a git work tree` }
  if (inspected.kind === 'error') return { ok: false, error: inspected.error }
  const root = inspected.root
  const runOptions = signal === undefined ? {} : { signal }
  let dir: string
  try {
    dir = mkdtempSync(join(tmpdir(), 'dsh-tui-checkpoint-'))
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) }
  }
  try {
    const indexPath = join(dir, 'index')
    const env = cleanGitEnv({ indexPath })
    await seedTemporaryIndex(root, indexPath, env, signal)
    if (isAborted(signal)) return abortedSnapshot()
    // Inspect repo-local filters and checked-out `160000` gitlinks against the seeded
    // temporary index BEFORE `git add -A`: even when `.git/index` was deleted on disk (so
    // `seedTemporaryIndex` fell back to `git read-tree HEAD`), the HEAD-seeded gitlinks are
    // still caught, and a nested repository's file filters never get to run.
    const filterCheck = await checkRepoLocalGitFilters(root, process.env, { ...runOptions, indexPath })
    if (filterCheck.aborted === true || isAborted(signal)) return abortedSnapshot()
    if (!filterCheck.ok) return { ok: false, error: filterCheck.error ?? 'untrusted repo-local git filter' }
    let added = await gitChecked(['add', '-A'], root, env, runOptions)
    if (added.aborted === true || isAborted(signal)) return abortedSnapshot()
    if (!added.ok && /does not have a commit checked out/i.test(added.stderr)) {
      const unborn = await unbornNestedRepoPaths(root, added, signal)
      if (isAborted(signal)) return abortedSnapshot()
      if (unborn.length > 0) {
        // Re-seed the temporary index from the repository's real index before retrying, so
        // a partially populated index from the failed add cannot leak into the snapshot.
        try { rmSync(indexPath, { force: true }) } catch { /* best effort */ }
        await seedTemporaryIndex(root, indexPath, env, signal)
        if (isAborted(signal)) return abortedSnapshot()
        const exclusions = unborn.map(rel => `:(exclude)${rel}`)
        added = await gitChecked(['add', '-A', '--', ...exclusions], root, env, runOptions)
        if (added.aborted === true || isAborted(signal)) return abortedSnapshot()
      }
    }
    if (!added.ok) return { ok: false, error: gitStepError('git add -A', added) }
    const wrote = await gitChecked(['write-tree'], root, env, runOptions)
    if (wrote.aborted === true || isAborted(signal)) return abortedSnapshot()
    if (!wrote.ok) return { ok: false, error: gitStepError('git write-tree', wrote) }
    const tree = wrote.stdout.trim()
    if (!isTreeId(tree)) return { ok: false, error: `git write-tree returned ${gitDetail(tree, 'nothing')}` }
    return { ok: true, tree, repoRoot: canonicalRoot(root) }
  } finally {
    try { rmSync(dir, { recursive: true, force: true }) } catch { /* best effort */ }
  }
}

// A git tree id of the working tree at `cwd`, or `undefined` when unavailable.
export async function gitTreeSnapshot(cwd: string, options: SnapshotOptions = {}): Promise<string | undefined> {
  return (await snapshotWorkingTree(cwd, options)).tree
}

// Turn a parsed list of entries into checkpoints (ignoring entries without a turn or tree).
function parseEntries(list: readonly unknown[], sessionId: string): TurnCheckpoint[] {
  const out: TurnCheckpoint[] = []
  const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined)
  const str = (v: unknown): string | undefined => (typeof v === 'string' && v.length > 0 ? v : undefined)
  for (const raw of list) {
    if (raw === null || typeof raw !== 'object') continue
    const e = raw as Record<string, unknown>
    if (typeof e.turn !== 'number' || !Number.isSafeInteger(e.turn) || e.turn < 1) continue
    const tree = str(e.tree)
    if (tree === undefined) continue
    const rewind = e.rewind !== null && typeof e.rewind === 'object' ? e.rewind as Record<string, unknown> : undefined
    const rewindTree = rewind === undefined ? undefined : str(rewind.tree)
    const repoRoot = str(e.repoRoot)
    const rewindRoot = rewind === undefined ? undefined : str(rewind.repoRoot)
    const seq = num(e.seq)
    out.push({
      sessionId: str(e.sessionId) ?? sessionId,
      turn: e.turn,
      ...(seq === undefined ? {} : { seq }),
      tree,
      createdAt: num(e.createdAt) ?? 0,
      ...(repoRoot === undefined ? {} : { repoRoot }),
      ...(rewind !== undefined && rewindTree !== undefined
        ? { rewind: { tree: rewindTree, createdAt: num(rewind.createdAt) ?? 0, ...(rewindRoot === undefined ? {} : { repoRoot: rewindRoot }) } }
        : {}),
    })
  }
  out.sort((left, right) => left.turn - right.turn)
  return out
}

interface ParsedStore {
  entries: TurnCheckpoint[]
  unsupportedVersion?: number
}

// Parse a store file: the versioned envelope (v2) or a legacy bare array.
function parseStore(parsed: unknown, sessionId: string): ParsedStore | undefined {
  if (Array.isArray(parsed)) return { entries: parseEntries(parsed, sessionId) }
  if (parsed === null || typeof parsed !== 'object') return undefined
  const envelope = parsed as { version?: unknown; entries?: unknown }
  if (typeof envelope.version !== 'number' || !Number.isFinite(envelope.version)) return undefined
  const version = Math.trunc(envelope.version)
  if (version > CHECKPOINT_STORE_VERSION) return { entries: [], unsupportedVersion: version }
  if (!Array.isArray(envelope.entries)) return undefined
  return { entries: parseEntries(envelope.entries, sessionId) }
}

interface StoreContents {
  entries: TurnCheckpoint[]
  corrupt: boolean
  unsupportedVersion?: number
}

// Read a session's store, saying whether the file was there and unreadable.
function readStore(sessionId: string, env: NodeJS.ProcessEnv): StoreContents {
  let text: string
  try {
    text = readFileSync(checkpointsPath(sessionId, env), 'utf8')
  } catch {
    return { entries: [], corrupt: false }
  }
  try {
    const parsed = parseStore(JSON.parse(text), sessionId)
    if (parsed === undefined) return { entries: [], corrupt: true }
    return parsed.unsupportedVersion === undefined
      ? { entries: parsed.entries, corrupt: false }
      : { entries: [], corrupt: false, unsupportedVersion: parsed.unsupportedVersion }
  } catch {
    return { entries: [], corrupt: true }
  }
}

function unsupportedStoreError(version: number): string {
  return `checkpoint store version ${version} is newer than supported (${CHECKPOINT_STORE_VERSION})`
}

// Read one session's checkpoints, oldest first.
export function loadCheckpoints(sessionId: string, env: NodeJS.ProcessEnv = process.env): TurnCheckpoint[] {
  return readStore(sessionId, env).entries
}

// The newest checkpoint in a store whose restorable tree is a git tree id.
export function latestStoredCheckpoint(checkpoints: readonly TurnCheckpoint[]): TurnCheckpoint | undefined {
  for (let index = checkpoints.length - 1; index >= 0; index -= 1) {
    const entry = checkpoints[index]
    if (entry !== undefined && isTreeId(entry.rewind?.tree ?? entry.tree)) return entry
  }
  return undefined
}

export interface SaveResult {
  ok: boolean
  error?: string
}

// The first free `<store>.bak[.n]` name to move an unreadable store to.
function corruptBackupPath(file: string): string {
  if (!existsSync(`${file}.bak`)) return `${file}.bak`
  for (let attempt = 1; attempt <= 100; attempt += 1) {
    const candidate = `${file}.bak.${attempt}`
    if (!existsSync(candidate)) return candidate
  }
  return `${file}.bak`
}

function preserveCorruptStore(file: string): void {
  try {
    if (existsSync(file)) renameSync(file, corruptBackupPath(file))
  } catch { /* the write below reports its own failure */ }
}

let storeTempSeq = 0

// Write `text` to `target` atomically: a private `0600` temp file in the same directory, then a
// rename over the target so a reader never sees a half-written store.
function writeAtomic(target: string, text: string): void {
  storeTempSeq += 1
  const temp = `${target}.tmp-${process.pid}-${storeTempSeq}`
  try {
    writeFileSync(temp, text, { encoding: 'utf8', mode: FILE_MODE, flag: 'wx' })
    try {
      if ((statSync(temp).mode & 0o077) !== 0) chmodSync(temp, FILE_MODE)
    } catch { /* best effort */ }
    renameSync(temp, target)
  } catch (error) {
    try {
      rmSync(temp, { force: true })
    } catch { /* best effort */ }
    throw error
  }
}

// Write one session's checkpoint list atomically as the versioned envelope.
function writeStore(file: string, kept: readonly TurnCheckpoint[]): SaveResult {
  try {
    mkdirSync(dirname(file), { recursive: true, mode: DIR_MODE })
    writeAtomic(file, `${JSON.stringify({ version: CHECKPOINT_STORE_VERSION, entries: kept }, null, 2)}\n`)
    return { ok: true }
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) }
  }
}

// The entries the 50-turn cap keeps, and the highest turn it dropped.
function applyCap(sorted: readonly TurnCheckpoint[]): { kept: TurnCheckpoint[]; droppedThrough?: number } {
  if (sorted.length <= MAX_CHECKPOINTS_PER_SESSION) return { kept: [...sorted] }
  const cut = sorted.length - MAX_CHECKPOINTS_PER_SESSION
  const highest = sorted.slice(0, cut).reduce((max, entry) => Math.max(max, entry.turn), 0)
  return { kept: sorted.slice(cut), ...(highest > 0 ? { droppedThrough: highest } : {}) }
}

// The private ref namespace whose refs keep stored checkpoint trees reachable: a tree id nothing
// points at can be pruned by `git gc`, so every stored tree is pinned under this namespace.
export const CHECKPOINT_PIN_REF_NAMESPACE = 'refs/dsh-tui/checkpoints'

function checkpointTurnPinKey(turn: number): string {
  return `turn-${turn}`
}

// Ref key of the pre-rewind (undo) tree recorded beside a turn.
export function checkpointRewindPinKey(turn: number): string {
  return `turn-${turn}-rewind`
}

// The pin ref for one tree of `sessionId`'s store: `refs/dsh-tui/checkpoints/<safe>/<key>`.
export function checkpointPinRef(sessionId: string, key: string): string {
  const safe = String(sessionId ?? '').replace(/[^A-Za-z0-9._-]/g, '_')
  return `${CHECKPOINT_PIN_REF_NAMESPACE}/${safe.length > 0 ? safe : '_'}/${key}`
}

// The tree-availability answer for one checkpoint tree.
export interface CheckpointTreeAvailability {
  ok: boolean
  available: boolean
  error?: string
}

// Point a pin ref at `tree` so `git gc` cannot prune it.
export function pinCheckpointTree(repoRoot: string, sessionId: string, key: string, tree: string, env: NodeJS.ProcessEnv = process.env): SaveResult {
  if (typeof repoRoot !== 'string' || repoRoot.length === 0) return { ok: false, error: 'a pin needs a repository root' }
  if (typeof sessionId !== 'string' || sessionId.length === 0) return { ok: false, error: 'a pin needs a session id' }
  if (!isTreeId(tree)) return { ok: false, error: `not a git tree id: ${String(tree)}` }
  const result = gitSync(['update-ref', checkpointPinRef(sessionId, key), tree], repoRoot, env)
  return result.ok ? { ok: true } : { ok: false, error: gitDetail(result.stderr, 'git update-ref failed') }
}

// Drop one pin ref.
export function unpinCheckpointTree(repoRoot: string, sessionId: string, key: string, env: NodeJS.ProcessEnv = process.env): SaveResult {
  if (typeof repoRoot !== 'string' || repoRoot.length === 0) return { ok: false, error: 'a pin needs a repository root' }
  if (typeof sessionId !== 'string' || sessionId.length === 0) return { ok: false, error: 'a pin needs a session id' }
  const result = gitSync(['update-ref', '-d', checkpointPinRef(sessionId, key)], repoRoot, env)
  return result.ok ? { ok: true } : { ok: false, error: gitDetail(result.stderr, 'git update-ref -d failed') }
}

// Drop every pin ref of `sessionId` in `repoRoot`.
export function unpinSessionCheckpointTrees(repoRoot: string, sessionId: string, env: NodeJS.ProcessEnv = process.env): SaveResult {
  if (typeof repoRoot !== 'string' || repoRoot.length === 0) return { ok: false, error: 'a pin needs a repository root' }
  if (typeof sessionId !== 'string' || sessionId.length === 0) return { ok: false, error: 'a pin needs a session id' }
  const prefix = checkpointPinRef(sessionId, '')
  const listed = gitSync(['for-each-ref', '--format=%(refname)', prefix], repoRoot, env)
  if (!listed.ok) return { ok: false, error: gitDetail(listed.stderr, 'git for-each-ref failed') }
  for (const line of listed.stdout.split('\n')) {
    const ref = line.trim()
    if (ref.length > 0 && ref.startsWith(prefix)) gitSync(['update-ref', '-d', ref], repoRoot, env)
  }
  return { ok: true }
}

// Whether `tree` is still in the repository's object store (`git cat-file -e <tree>^{tree}`).
export async function ensureCheckpointTreeAvailable(
  repoRoot: string,
  tree: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<CheckpointTreeAvailability> {
  if (typeof repoRoot !== 'string' || repoRoot.length === 0) {
    return { ok: false, available: false, error: 'cwd must not be empty' }
  }
  if (!isTreeId(tree)) return { ok: false, available: false, error: `not a git tree id: ${String(tree)}` }
  const result = await gitChecked(['cat-file', '-e', `${tree}^{tree}`], repoRoot, cleanGitEnv({ env }))
  if (result.ok) return { ok: true, available: true }
  if (result.enoent === true) return { ok: false, available: false, error: gitDetail(result.stderr, 'git is not installed on PATH') }
  return {
    ok: false,
    available: false,
    error: `git tree ${tree} is not in this repository any more (its objects were pruned) — the checkpoint cannot be restored`,
  }
}

// Pin every tree the given entries name, grouped by work tree.
function pinEntryTrees(sessionId: string, entries: readonly TurnCheckpoint[], env: NodeJS.ProcessEnv): void {
  for (const entry of entries) {
    const root = entry.repoRoot
    if (typeof root !== 'string' || root.length === 0) continue
    if (isTreeId(entry.tree)) pinCheckpointTree(root, sessionId, checkpointTurnPinKey(entry.turn), entry.tree, env)
    if (entry.rewind !== undefined && isTreeId(entry.rewind.tree)) {
      pinCheckpointTree(root, sessionId, checkpointRewindPinKey(entry.turn), entry.rewind.tree, env)
    }
  }
}

// Release the pins of entries that left the store (cap eviction, prune past a turn).
function unpinEntryTrees(sessionId: string, entries: readonly TurnCheckpoint[], fallbackRepoRoot: string | undefined, env: NodeJS.ProcessEnv): void {
  for (const entry of entries) {
    const root = typeof entry.repoRoot === 'string' && entry.repoRoot.length > 0 ? entry.repoRoot : fallbackRepoRoot
    if (typeof root !== 'string' || root.length === 0) continue
    unpinCheckpointTree(root, sessionId, checkpointTurnPinKey(entry.turn), env)
    unpinCheckpointTree(root, sessionId, checkpointRewindPinKey(entry.turn), env)
  }
}

// Add a checkpoint to its session's store: a second checkpoint for the same turn replaces its tree
// and keeps a prior seq/repoRoot/rewind when the new record omits them.
export function saveCheckpoint(checkpoint: TurnCheckpoint, env: NodeJS.ProcessEnv = process.env): SaveResult {
  try {
    const file = checkpointsPath(checkpoint.sessionId, env)
    const { entries: all, corrupt, unsupportedVersion } = readStore(checkpoint.sessionId, env)
    if (unsupportedVersion !== undefined) return { ok: false, error: unsupportedStoreError(unsupportedVersion) }
    if (corrupt) preserveCorruptStore(file)
    const prior = all.find(entry => entry.turn === checkpoint.turn)
    const merged: TurnCheckpoint = {
      ...checkpoint,
      ...(checkpoint.seq === undefined && prior?.seq !== undefined ? { seq: prior.seq } : {}),
      ...(checkpoint.repoRoot === undefined && prior?.repoRoot !== undefined ? { repoRoot: prior.repoRoot } : {}),
      ...(checkpoint.rewind === undefined && prior?.rewind !== undefined ? { rewind: prior.rewind } : {}),
    }
    const kept = all.filter(entry => entry.turn !== checkpoint.turn)
    kept.push(merged)
    kept.sort((left, right) => left.turn - right.turn)
    const { kept: trimmed, droppedThrough } = applyCap(kept)
    const result = writeStore(file, trimmed)
    if (!result.ok) return result
    pinEntryTrees(checkpoint.sessionId, [merged], env)
    const keptTurns = new Set(trimmed.map(entry => entry.turn))
    const evicted = all.filter(entry => !keptTurns.has(entry.turn))
    if (evicted.length > 0) unpinEntryTrees(checkpoint.sessionId, evicted, merged.repoRoot, env)
    forgetFailure(checkpoint.sessionId, checkpoint.turn)
    const meta = readMeta(checkpoint.sessionId, env)
    const through = Math.max(meta.droppedThrough ?? 0, droppedThrough ?? 0)
    const next: StoreMeta = { ...(through > 0 ? { droppedThrough: through } : {}), failures: meta.failures.filter(entry => entry.turn !== checkpoint.turn) }
    if (!sameMeta(meta, next)) writeMeta(checkpoint.sessionId, env, next)
    return { ok: true }
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) }
  }
}


// Record the working tree a `/rewind` left behind on the checkpoint for `turn` (its `rewind` field),
// creating the checkpoint entry when the turn has none yet.
export function saveRewindState(sessionId: string, turn: number, tree: string, env: NodeJS.ProcessEnv = process.env, now: () => number = Date.now, repoRoot?: string): SaveResult {
  try {
    if (!isTreeId(tree) || !Number.isSafeInteger(turn) || turn < 1) return { ok: false, error: 'a rewind state needs a turn and a tree id' }
    const root = typeof repoRoot === 'string' && repoRoot.length > 0 ? canonicalRoot(repoRoot) : undefined
    const file = checkpointsPath(sessionId, env)
    const { entries: all, corrupt, unsupportedVersion } = readStore(sessionId, env)
    if (unsupportedVersion !== undefined) return { ok: false, error: unsupportedStoreError(unsupportedVersion) }
    if (corrupt) preserveCorruptStore(file)
    const prior = all.find(entry => entry.turn === turn)
    const rewind: RewindState = { tree, createdAt: now(), ...(root === undefined ? {} : { repoRoot: root }) }
    const kept = all.filter(entry => entry.turn !== turn)
    kept.push(prior === undefined
      ? { sessionId, turn, tree, createdAt: rewind.createdAt, ...(root === undefined ? {} : { repoRoot: root }), rewind }
      : { ...prior, rewind })
    kept.sort((left, right) => left.turn - right.turn)
    const { kept: trimmed, droppedThrough } = applyCap(kept)
    const result = writeStore(file, trimmed)
    if (!result.ok) return result
    const updated = trimmed.find(entry => entry.turn === turn)
    if (updated !== undefined) pinEntryTrees(sessionId, [updated], env)
    const keptTurns = new Set(trimmed.map(entry => entry.turn))
    const evicted = all.filter(entry => !keptTurns.has(entry.turn))
    if (evicted.length > 0) unpinEntryTrees(sessionId, evicted, root ?? prior?.repoRoot, env)
    if (droppedThrough !== undefined) {
      const meta = readMeta(sessionId, env)
      const next: StoreMeta = { ...meta, droppedThrough: Math.max(meta.droppedThrough ?? 0, droppedThrough) }
      if (!sameMeta(meta, next)) writeMeta(sessionId, env, next)
    }
    return { ok: true }
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) }
  }
}

// Take back the undo state {@link saveRewindState} recorded on `turn`'s checkpoint (a refused
// `/rewind 0` that never touched the working tree), dropping the entry when it existed only for it.
export function clearRewindState(sessionId: string, turn: number, env: NodeJS.ProcessEnv = process.env): SaveResult {
  try {
    if (!Number.isSafeInteger(turn) || turn < 1) return { ok: false, error: 'a rewind state needs a turn' }
    const file = checkpointsPath(sessionId, env)
    const { entries: all, corrupt, unsupportedVersion } = readStore(sessionId, env)
    if (unsupportedVersion !== undefined) return { ok: false, error: unsupportedStoreError(unsupportedVersion) }
    if (corrupt) preserveCorruptStore(file)
    const prior = all.find(entry => entry.turn === turn)
    if (prior === undefined || prior.rewind === undefined) return { ok: true }
    const createdBySave = prior.tree === prior.rewind.tree && prior.createdAt === prior.rewind.createdAt
    const kept = all.filter(entry => entry.turn !== turn)
    if (!createdBySave) {
      const { rewind: _dropped, ...rest } = prior
      kept.push(rest as TurnCheckpoint)
    }
    kept.sort((left, right) => left.turn - right.turn)
    const { kept: trimmed, droppedThrough } = applyCap(kept)
    const result = writeStore(file, trimmed)
    if (!result.ok) return result
    if (createdBySave) unpinEntryTrees(sessionId, [prior], prior.repoRoot, env)
    else if (typeof prior.repoRoot === 'string' && prior.repoRoot.length > 0) unpinCheckpointTree(prior.repoRoot, sessionId, checkpointRewindPinKey(turn), env)
    if (droppedThrough !== undefined) {
      const meta = readMeta(sessionId, env)
      const next: StoreMeta = { ...meta, droppedThrough: Math.max(meta.droppedThrough ?? 0, droppedThrough) }
      if (!sameMeta(meta, next)) writeMeta(sessionId, env, next)
    }
    return { ok: true }
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) }
  }
}

// Capture a turn's working-tree snapshot and record it.
export async function captureTurnCheckpoint(input: CaptureInput): Promise<CheckpointResult> {
  const sessionId = input.sessionId
  if (typeof sessionId !== 'string' || sessionId.length === 0) return { ok: false, error: 'sessionId must not be empty' }
  const turn = input.turn
  if (!Number.isSafeInteger(turn) || turn < 1) return { ok: false, error: 'turn must be a positive integer' }
  const env = input.env ?? process.env
  const now = input.now ?? Date.now
  const snapshot = await snapshotWorkingTree(input.cwd, input.signal === undefined ? {} : { signal: input.signal })
  if (snapshot.aborted === true) {
    recordCaptureFailure(sessionId, turn, ABORTED_CAPTURE, env, now)
    return { ok: false, aborted: true, error: ABORTED_CAPTURE }
  }
  if (snapshot.notGitWorkTree === true) return { ok: false, skipped: true, error: snapshotFailure(input.cwd, snapshot) }
  if (snapshot.tree === undefined) {
    const error = snapshotFailure(input.cwd, snapshot)
    recordCaptureFailure(sessionId, turn, error, env, now)
    return { ok: false, error }
  }
  const checkpoint: TurnCheckpoint = {
    sessionId, turn, tree: snapshot.tree, createdAt: now(),
    ...(typeof input.seq === 'number' && Number.isFinite(input.seq) ? { seq: input.seq } : {}),
    ...(snapshot.repoRoot === undefined ? {} : { repoRoot: snapshot.repoRoot }),
  }
  const saved = saveCheckpoint(checkpoint, env)
  if (!saved.ok) {
    const error = saved.error ?? 'could not write the checkpoint store'
    recordCaptureFailure(sessionId, turn, error, env, now)
    return { ok: false, error }
  }
  return { ok: true, checkpoint }
}

// Record the working tree as the checkpoint of `turn` for a session whose earlier turns this TUI never saw.
export async function captureBaselineCheckpoint(input: Omit<CaptureInput, 'seq'>): Promise<CheckpointResult> {
  const turn = input.turn
  const existing = Number.isSafeInteger(turn) && turn >= 1
    ? loadCheckpoints(input.sessionId, input.env ?? process.env).find(entry => entry.turn === turn)
    : undefined
  if (existing !== undefined) return { ok: true, checkpoint: existing }
  return captureTurnCheckpoint(input)
}

// Drop every checkpoint of `sessionId` whose turn is greater than `maxTurn`.
export function pruneCheckpoints(sessionId: string, maxTurn: number, env: NodeJS.ProcessEnv = process.env): SaveResult {
  try {
    const file = checkpointsPath(sessionId, env)
    const { entries: existing, corrupt, unsupportedVersion } = readStore(sessionId, env)
    if (unsupportedVersion !== undefined) return { ok: false, error: unsupportedStoreError(unsupportedVersion) }
    if (corrupt) preserveCorruptStore(file)
    const kept = existing.filter(entry => entry.turn <= maxTurn)
    const meta = readMeta(sessionId, env)
    const failures = meta.failures.filter(entry => entry.turn <= maxTurn)
    const metaChanged = failures.length !== meta.failures.length
    forgetFailuresAbove(sessionId, maxTurn)
    if (kept.length === existing.length) {
      if (metaChanged) writeMeta(sessionId, env, { ...meta, failures })
      return { ok: true }
    }
    const removedEntries = existing.filter(entry => entry.turn > maxTurn)
    const fallbackRoot = kept.find(entry => entry.repoRoot !== undefined)?.repoRoot ?? removedEntries.find(entry => entry.repoRoot !== undefined)?.repoRoot
    if (kept.length === 0) {
      rmSync(file, { force: true })
      if (fallbackRoot !== undefined) unpinSessionCheckpointTrees(fallbackRoot, sessionId, env)
    } else {
      const result = writeStore(file, kept)
      if (!result.ok) return result
    }
    if (removedEntries.length > 0) unpinEntryTrees(sessionId, removedEntries, fallbackRoot, env)
    if (metaChanged) writeMeta(sessionId, env, { ...meta, failures })
    return { ok: true }
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) }
  }
}

export type TreePathsResult =
  | { ok: true; paths: string[] }
  | { ok: false; error: string }

// The file paths a git tree holds (gitlinks excluded), sharing one listing with
// {@link gitTreeEntriesResult}.
export async function gitTreePathsResult(cwd: string, tree: string, options: GitRunOptions = {}): Promise<TreePathsResult> {
  const entries = await gitTreeEntriesResult(cwd, tree, options)
  return entries.ok ? { ok: true, paths: entries.paths } : entries
}

// The paths a git tree holds, or `undefined` when it could not be listed.
export async function gitTreePaths(cwd: string, tree: string, options: GitRunOptions = {}): Promise<string[] | undefined> {
  const result = await gitTreePathsResult(cwd, tree, options)
  return result.ok ? result.paths : undefined
}

export type TreeEntriesResult =
  | { ok: true; paths: string[]; gitlinks: Set<string> }
  | { ok: false; error: string }

// What a git tree holds, keeping submodule gitlinks (`160000`) apart from its files.
export async function gitTreeEntriesResult(cwd: string, tree: string, options: GitRunOptions = {}): Promise<TreeEntriesResult> {
  if (typeof cwd !== 'string' || cwd.length === 0) return { ok: false, error: 'cwd must not be empty' }
  if (!isTreeId(tree)) return { ok: false, error: `not a git tree id: ${String(tree)}` }
  const root = (await gitRepoRoot(cwd)) ?? cwd
  const maxBytes = options.maxBuffer ?? GIT_LISTING_MAX_BYTES
  const result = await gitChecked(['ls-tree', '-r', '-z', '--full-tree', tree], root, cleanGitEnv(), { maxBuffer: maxBytes })
  if (!result.ok) {
    if (result.overflow === true) {
      return { ok: false, error: `listing the paths of tree ${tree} exceeded ${maxBytes} bytes — the repository is too large to list in one call` }
    }
    return { ok: false, error: gitStepError(`git ls-tree could not list tree ${tree}`, result) }
  }
  const paths: string[] = []
  const gitlinks = new Set<string>()
  for (const entry of result.stdout.split('\0')) {
    const tab = entry.indexOf('\t')
    if (tab < 0) continue
    const meta = entry.slice(0, tab).split(' ')
    const rel = entry.slice(tab + 1)
    if (rel.length === 0) continue
    if (meta[0] === '160000' || meta[1] === 'commit') gitlinks.add(rel)
    else paths.push(rel)
  }
  return { ok: true, paths, gitlinks }
}

export interface RestoreOptions {
  currentTree?: string
  listingMaxBytes?: number
  expectedRepoRoot?: string
}

export interface RestoreResult {
  ok: boolean
  restored: number
  removed: number
  error?: string
  wroteFiles?: boolean
}

// Whether some strict ancestor of `rel` is a leaf of the target tree.
function hasTargetLeafAncestor(rel: string, leaves: ReadonlySet<string>): boolean {
  let index = rel.indexOf('/')
  while (index !== -1) {
    if (leaves.has(rel.slice(0, index))) return true
    index = rel.indexOf('/', index + 1)
  }
  return false
}

// Whether every ancestor component of `rel` is a real directory (never delete through a symlink).
function removalPathIsPlain(root: string, rel: string): boolean {
  const parts = rel.split('/')
  let prefix = root
  for (let index = 0; index < parts.length - 1; index += 1) {
    const part = parts[index]
    if (part === undefined || part.length === 0) return false
    prefix = join(prefix, part)
    try {
      if (!lstatSync(prefix).isDirectory()) return false
    } catch {
      return false
    }
  }
  return true
}

// Collect every file a directory holds, as paths relative to the repository root.
function listFilesUnder(dir: string, relDir: string, out: string[]): void {
  let entries
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch {
    return
  }
  for (const entry of entries) {
    const rel = `${relDir}/${entry.name}`
    if (entry.isDirectory()) listFilesUnder(join(dir, entry.name), rel, out)
    else out.push(rel)
  }
}

// Paths of `tree` whose working-tree entry differs from it (against the temporary index).
async function changedFromTree(root: string, tree: string, env: NodeJS.ProcessEnv): Promise<{ ok: true; paths: Set<string> } | { ok: false; error: string }> {
  const result = await gitChecked(['--literal-pathspecs', 'diff', '--no-ext-diff', '--no-textconv', '--ignore-submodules=all', '--name-only', '-z', tree], root, env)
  if (!result.ok) {
    return { ok: false, error: gitStepError(`could not compare the working tree with tree ${tree}`, result, 'git diff failed') }
  }
  return { ok: true, paths: new Set(result.stdout.split('\0').filter(entry => entry.length > 0)) }
}

interface CheckIgnoredResult {
  ok: boolean
  ignored: Set<string>
  error?: string
}

// Which of `relPaths` the ignore rules on disk ignore (`git check-ignore --no-index -z --stdin`).
async function checkIgnored(root: string, relPaths: readonly string[]): Promise<CheckIgnoredResult> {
  if (relPaths.length === 0) return { ok: true, ignored: new Set<string>() }
  const requested = relPaths.map(rel => ({ sent: `./${rel}`, rel }))
  const bySpec = new Map(requested.map(entry => [entry.sent, entry.rel]))
  const run = await gitWithInput(
    ['check-ignore', '--no-index', '-z', '--stdin'],
    root, cleanGitEnv(),
    `${requested.map(entry => entry.sent).join('\0')}\0`,
  )
  // `check-ignore` exits 1 when nothing matched — that is an answer, not a failure.
  if (run.code !== 0 && run.code !== 1) {
    return {
      ok: false,
      ignored: new Set<string>(),
      error: gitDetail(run.stderr, run.code === null ? 'git check-ignore exited without a status' : `git check-ignore exited ${run.code}`),
    }
  }
  const ignored = new Set<string>()
  for (const entry of run.stdout.split('\0')) {
    if (entry.length === 0) continue
    ignored.add(bySpec.get(entry) ?? (entry.startsWith('./') ? entry.slice('./'.length) : entry))
  }
  return { ok: true, ignored }
}

// Ignored files the checkout would overwrite or delete that no checkpoint holds: a target path
// that is ignored on disk and absent from `current` would be clobbered by a forced checkout.
async function restoreHazards(root: string, tree: string, target: readonly string[], current: readonly string[] | undefined, env: NodeJS.ProcessEnv): Promise<{ ok: true } | { ok: false; error: string }> {
  const targetSet = new Set(target)
  const recovery = new Set(current ?? [])
  const candidates = new Set<string>()
  for (const rel of target) {
    const stat = lstatOrUndefined(resolve(root, rel))
    if (stat === undefined) continue // nothing on disk to lose
    if (!stat.isDirectory()) { candidates.add(rel); continue }
    const under: string[] = []
    listFilesUnder(resolve(root, rel), rel, under)
    for (const inner of under) candidates.add(inner)
  }
  if (candidates.size === 0) return { ok: true }
  const ignored = await checkIgnored(root, [...candidates])
  if (!ignored.ok) return { ok: false, error: `could not ask git which files the restore would overwrite: ${ignored.error ?? 'git check-ignore failed'}` }
  const atRisk = [...ignored.ignored].filter(rel => !recovery.has(rel)).sort()
  if (atRisk.length === 0) return { ok: true }
  const doomed = atRisk.filter(rel => !targetSet.has(rel))
  const overwritten = atRisk.filter(rel => targetSet.has(rel))
  let differing: string[] = []
  if (overwritten.length > 0) {
    const compared = await gitChecked(['--literal-pathspecs', 'diff', '--no-ext-diff', '--no-textconv', '--ignore-submodules=all', '--name-only', '-z', tree, '--', ...overwritten], root, env)
    if (!compared.ok) return { ok: false, error: gitStepError(`could not compare the working tree with tree ${tree}`, compared, 'git diff failed') }
    differing = compared.stdout.split('\0').filter(entry => entry.length > 0)
  }
  const lost = [...doomed, ...differing].sort()
  if (lost.length === 0) return { ok: true }
  const count = lost.length
  return { ok: false, error: `refusing to restore: the target tree would overwrite or delete ${count} ignored file${count === 1 ? '' : 's'} whose current content is in no checkpoint (${lost.join(', ')}) — move them aside or stop ignoring them, then rewind again` }
}

// Whether a path component names Git metadata (including `.git.`/`.git:stream`/`git~1` aliases).
function isGitMarkerName(name: string): boolean {
  const beforeColon = name.split(':')[0] ?? ''
  const trimmed = beforeColon.replace(/[. ]+$/u, '').toLowerCase()
  return trimmed === '.git' || trimmed === 'git~1'
}

// A directory collision with a top-level `target` or any `.git` component is protected.
function isProtectedWorkspacePath(rel: string): boolean {
  const parts = rel.split('/')
  for (let index = 0; index < parts.length; index += 1) {
    const part = parts[index] ?? ''
    if (isGitMarkerName(part)) return true
    if (index === 0 && part === 'target') return true
  }
  return false
}

// Recursively classify a directory that a target file would replace: a `.git` entry or a
// nested `target` directory anywhere below it must block the destructive replacement.
function dirCollisionBlocker(dir: string): 'git' | 'target' | null {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (isGitMarkerName(entry.name)) return 'git'
    if (entry.isDirectory()) {
      if (entry.name === 'target') return 'target'
      const nested = dirCollisionBlocker(join(dir, entry.name))
      if (nested !== null) return nested
    }
  }
  return null
}

// Type conflicts a forced checkout would resolve destructively: an embedded git repository
// whose `.git` database no checkpoint can recreate, a gitlink the target tree would replace,
// or a directory at a recorded file path holding nested Git metadata or a protected `target`.
// Also returns the safe colliding directories so the caller can remove them explicitly
// before checkout (mirroring flare-code #1438) instead of relying on checkout-index cleanup.
function restoreObstructions(
  root: string,
  target: readonly string[],
  currentGitlinks: ReadonlySet<string>,
): { ok: true; colliding: string[] } | { ok: false; error: string } {
  for (const link of [...currentGitlinks].sort()) {
    const clash = target.find(rel => rel === link || rel.startsWith(`${link}/`) || link.startsWith(`${rel}/`))
    if (clash === undefined) continue
    return { ok: false, error: `refusing to restore: ${link} is an embedded git repository in the pre-rewind tree (a gitlink cannot recreate its .git database) and the target tree's ${clash} would replace it — move it aside or commit its work, then rewind again` }
  }
  const colliding: string[] = []
  for (const rel of target) {
    const parts = rel.split('/')
    let prefix = root
    for (let index = 0; index < parts.length - 1; index += 1) {
      const part = parts[index]
      if (part === undefined || part.length === 0) break
      prefix = join(prefix, part)
      const ancestor = lstatOrUndefined(prefix)
      if (ancestor === undefined || !ancestor.isDirectory()) break
      if (lstatOrUndefined(join(prefix, '.git')) !== undefined) {
        return { ok: false, error: `refusing to restore: restoring ${rel} would modify a nested Git repository (${prefix} holds .git) — move it aside or commit its work, then rewind again` }
      }
    }
    const absolute = resolve(root, rel)
    const stat = lstatOrUndefined(absolute)
    if (stat === undefined || !stat.isDirectory()) continue
    if (isProtectedWorkspacePath(rel)) {
      return { ok: false, error: `refusing to restore: cannot replace protected directory ${rel} — move it aside or commit its work, then rewind again` }
    }
    let blocker: 'git' | 'target' | null
    try {
      blocker = dirCollisionBlocker(absolute)
    } catch (error) {
      return { ok: false, error: `refusing to restore: could not inspect colliding directory ${rel}: ${error instanceof Error ? error.message : String(error)}` }
    }
    if (blocker === 'git') {
      return { ok: false, error: `refusing to restore: ${rel} is an embedded git repository (its .git database is in no checkpoint) and the target tree replaces it with a file — move ${rel} aside or commit its work, then rewind again` }
    }
    if (blocker === 'target') {
      return { ok: false, error: `refusing to restore: cannot replace protected directory ${rel} (a nested target directory would be destroyed) — move it aside or commit its work, then rewind again` }
    }
    colliding.push(rel)
  }
  return { ok: true, colliding }
}

// Put the working tree at `cwd` back into the state `tree` records.
export async function restoreGitTree(cwd: string, tree: string, options: RestoreOptions = {}): Promise<RestoreResult> {
  const fail = (error: string, extra: Partial<RestoreResult> = {}): RestoreResult => ({ ok: false, restored: 0, removed: 0, error, ...extra })
  if (typeof cwd !== 'string' || cwd.length === 0) return fail('cwd must not be empty')
  if (!isTreeId(tree)) return fail(`not a git tree id: ${String(tree)}`)
  const inspected = await inspectGitRepoRoot(cwd)
  if (inspected.kind === 'not-repo') return fail(`${cwd} is not a git work tree`)
  if (inspected.kind !== 'repo') return fail(inspected.kind === 'error' ? inspected.error : 'the repository root probe was cancelled')
  const root = inspected.root
  if (typeof options.expectedRepoRoot === 'string' && options.expectedRepoRoot.length > 0) {
    const expected = canonicalRoot(options.expectedRepoRoot)
    const actual = canonicalRoot(root)
    if (expected !== actual) return fail(`refusing to restore: checkpoint belongs to worktree ${expected}, not ${actual}`)
  }
  const filterCheck = await checkRepoLocalGitFilters(root, process.env)
  if (!filterCheck.ok) return fail(filterCheck.error ?? 'untrusted repo-local git filter')
  const listing = options.listingMaxBytes === undefined ? {} : { maxBuffer: options.listingMaxBytes }
  const listed = await gitTreeEntriesResult(root, tree, listing)
  if (!listed.ok) {
    const known = await gitChecked(['cat-file', '-t', tree], root, cleanGitEnv())
    return fail(known.ok ? listed.error : `git tree ${tree} is not in this repository`)
  }
  const target = listed.paths
  const targetGitlinks = listed.gitlinks
  let current: string[] | undefined
  const currentGitlinks = new Set<string>()
  if (options.currentTree !== undefined) {
    const currentListing = await gitTreeEntriesResult(root, options.currentTree, listing)
    if (!currentListing.ok) {
      return fail(`the pre-rewind tree could not be listed, so files a later turn created would be left behind: ${currentListing.error}`)
    }
    current = currentListing.paths
    for (const link of currentListing.gitlinks) currentGitlinks.add(link)
  }
  const targetSet = new Set(target)
  let restoredCount = 0
  let dir: string
  try {
    dir = mkdtempSync(join(tmpdir(), 'dsh-tui-restore-'))
  } catch (error) {
    return fail(error instanceof Error ? error.message : String(error))
  }
  try {
    const env = cleanGitEnv({ indexPath: join(dir, 'index') })
    const read = await gitChecked(['read-tree', tree], root, env)
    if (!read.ok) return fail(gitStepError(`git read-tree ${tree}`, read))
    // A submodule is a gitlink, not a file: drop it from the temporary index so
    // `checkout-index` neither writes a file over the submodule nor empties its directory.
    if (targetGitlinks.size > 0) {
      const dropped = await gitWithInput(['update-index', '--force-remove', '-z', '--stdin'], root, env, `${[...targetGitlinks].join('\0')}\0`)
      if (!dropped.ok) return fail(gitStepError('git update-index', dropped))
    }
    const hazard = await restoreHazards(root, tree, target, current, env)
    if (!hazard.ok) return fail(hazard.error)
    const obstruction = restoreObstructions(root, target, currentGitlinks)
    if (!obstruction.ok) return fail(obstruction.error)
    // Every collision was checked above: ignored files are guarded by `restoreHazards`,
    // nested repositories/protected target directories by `restoreObstructions`. Removing
    // the safe colliding directories before checkout makes the replacement explicit and
    // avoids leaving the decision to checkout-index cleanup.
    for (const rel of obstruction.colliding) {
      const absolute = resolve(root, rel)
      try {
        rmSync(absolute, { recursive: true, force: true })
      } catch (error) {
        return fail(`could not replace directory ${rel} with the snapshot file: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    const changed = await changedFromTree(root, tree, env)
    if (!changed.ok) return fail(changed.error)
    const toCheckout = target.filter(rel => changed.paths.has(rel))
    if (toCheckout.length > 0) {
      const checkout = await gitWithInput(['checkout-index', '-f', '-z', '--stdin'], root, env, `${toCheckout.join('\0')}\0`)
      if (!checkout.ok) return fail(gitStepError('git checkout-index', checkout), { wroteFiles: true })
      restoredCount = toCheckout.length
    }
  } finally {
    try { rmSync(dir, { recursive: true, force: true }) } catch { /* best effort */ }
  }
  let removed = 0
  if (current !== undefined) {
    const keep = new Set([...target, ...targetGitlinks, ...currentGitlinks])
    const candidates = current.filter(rel => !keep.has(rel) && !hasTargetLeafAncestor(rel, targetSet) && removalPathIsPlain(root, rel))
    // The target's ignore rules are on disk now, so a file the target itself ignores survives.
    const checked = await checkIgnored(root, candidates)
    if (!checked.ok) {
      return fail(`could not ask git which paths the target tree ignores, so the files a later turn created were left in place: ${checked.error ?? 'git check-ignore failed'}`, restoredCount > 0 ? { restored: restoredCount, wroteFiles: true } : {})
    }
    const failedRemovals: string[] = []
    for (const rel of candidates) {
      if (checked.ignored.has(rel)) continue
      const absolute = resolve(root, rel)
      const within = relative(root, absolute)
      if (within.length === 0 || within === '..' || within.startsWith(`..${sep}`) || isAbsolute(within)) continue
      const stat = lstatOrUndefined(absolute)
      if (stat === undefined) continue // already gone
      try {
        if (stat.isDirectory()) {
          // The checkout replaced a file with a directory the target needs: the target's.
          if (target.some(entry => entry.startsWith(`${rel}/`))) continue
          failedRemovals.push(`${rel} (a directory, not a file)`)
          continue
        }
        rmSync(absolute, { force: true })
        removed += 1
      } catch (error) {
        failedRemovals.push(`${rel} (${error instanceof Error ? error.message : String(error)})`)
        continue
      }
      let parent = dirname(absolute)
      while (parent !== root && parent.startsWith(`${root}${sep}`)) {
        try { rmdirSync(parent) } catch { break } // not empty, already gone, or not removable
        parent = dirname(parent)
      }
    }
    if (failedRemovals.length > 0) {
      return fail(`removed ${removed} file${removed === 1 ? '' : 's'} a later turn created, but could not remove ${failedRemovals.length}: ${failedRemovals.join(', ')} — the working tree is not fully restored`, {
        restored: restoredCount, removed, ...(restoredCount > 0 || removed > 0 ? { wroteFiles: true } : {}),
      })
    }
  }
  return { ok: true, restored: restoredCount, removed }
}
